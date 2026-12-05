import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { CreateCsvUploadFetchHandlerOptions, CsvUploadSettings } from "../../interfaces/csv.ts";
import { loadMcpAuthToken } from "../../mcp/http.ts";
import { isRecord, verifyBearerToken } from "../../mcp/jsonrpc.ts";
import {
  CSV_CONTENT_TYPE,
  DEFAULT_CSV_INBOX_FOLDER,
  MAX_CSV_UPLOAD_BYTES,
  TOKYO_TIME_ZONE,
} from "../../shared/const.ts";
import { decodeCsvBytes } from "../../shared/csv/csv.ts";
import { sanitizeErrorMessage } from "../../shared/sanitize-error.ts";
import { settingsFromEnv } from "../../shared/settings.ts";

/**
 * 環境変数から CSV アップロード用の設定（保存先バケット名・受信フォルダ名等）を構築する。
 * @param env 環境変数オブジェクト（デフォルトは `process.env`）
 * @returns CSV アップロード設定
 */
export function csvUploadSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): CsvUploadSettings {
  return {
    ...settingsFromEnv(env),
    csvInboxBucketName: (env.CSV_INBOX_BUCKET_NAME ?? "").trim(),
    inboxFolderName: (env.CSV_INBOX_FOLDER_NAME ?? "").trim() || DEFAULT_CSV_INBOX_FOLDER,
  };
}

function formatTokyoTimestamp(now: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TOKYO_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const pick = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? "00";
  return `${pick("year")}${pick("month")}${pick("day")}_${pick("hour")}${pick("minute")}${pick("second")}`;
}

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function stripControlCharacters(value: string): string {
  let result = "";
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f) {
      result += ch;
    }
  }
  return result;
}

/**
 * アップロードされたファイル名をサニタイズし、パストラバーサルを除去した `.csv` ファイル名を返す。
 * 未指定または不正な名前の場合は JST タイムスタンプ付きのデフォルト名を返す。
 * @param rawName クライアントから渡されたファイル名
 * @param now デフォルト名生成に使う日時
 * @returns 安全な `.csv` ファイル名
 */
export function sanitizeCsvFilename(rawName: string | null | undefined, now: Date = new Date()): string {
  const decoded = safeDecodeUriComponent(String(rawName ?? ""));
  const segments = decoded.split(/[\\/]+/).filter(Boolean);
  const lastSegment = segments.length > 0 ? segments[segments.length - 1] : "";
  const cleaned = stripControlCharacters(lastSegment).trim();

  if (!cleaned || cleaned === "." || cleaned === "..") {
    return `household_${formatTokyoTimestamp(now)}.csv`;
  }

  // S3 Event Notification の suffix: ".csv" は大文字小文字を区別するため小文字 .csv に揃える
  if (/\.csv$/i.test(cleaned)) {
    const stem = cleaned.slice(0, -4).trim();
    if (!stem || stem === "." || stem === "..") {
      return `household_${formatTokyoTimestamp(now)}.csv`;
    }
    return `${stem}.csv`;
  }
  return `${cleaned}.csv`;
}

interface NormalizedUploadRequest {
  method: string;
  headers: Record<string, string>;
  bodyBuffer: Buffer;
}

function normalizeHeaderMap(headers: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") {
      result[key.toLowerCase()] = value;
    }
  }
  return result;
}

function headersFromRequest(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key.toLowerCase()] = value;
  });
  return result;
}

function extractFromAwsEventWrapper(
  parsed: unknown,
  fallbackMethod: string,
  fallbackHeaders?: Record<string, string>,
): NormalizedUploadRequest | null {
  if (!isRecord(parsed) || typeof parsed.body !== "string") {
    return null;
  }
  const eventHeaders = isRecord(parsed.headers) ? normalizeHeaderMap(parsed.headers) : (fallbackHeaders ?? {});
  const requestContext = isRecord(parsed.requestContext) ? parsed.requestContext : undefined;
  const httpContext = requestContext && isRecord(requestContext.http) ? requestContext.http : undefined;
  const eventMethod =
    (httpContext && typeof httpContext.method === "string" && httpContext.method) ||
    (typeof parsed.httpMethod === "string" && parsed.httpMethod) ||
    fallbackMethod;
  const bodyBuffer =
    parsed.isBase64Encoded === true ? Buffer.from(parsed.body, "base64") : Buffer.from(parsed.body, "utf8");
  return {
    method: eventMethod,
    headers: eventHeaders,
    bodyBuffer,
  };
}

async function normalizeUploadRequest(request: Request): Promise<NormalizedUploadRequest> {
  const directHeaders = headersFromRequest(request.headers);

  // Bun Lambda レイヤーは HttpEventV2 の isBase64Encoded ボディを UTF-8 変換して Shift_JIS 等を破壊するため、
  // request.aws に添付された元のイベントから未変換の Base64 ボディを直接復元する
  const awsEvent = (request as Request & { aws?: unknown }).aws;
  const fromAwsProp = extractFromAwsEventWrapper(awsEvent, request.method, directHeaders);
  if (fromAwsProp) {
    return fromAwsProp;
  }

  const rawBuffer = Buffer.from(await request.arrayBuffer());

  // API Gateway HTTP API v2 イベントが JSON ボディとして直接渡された場合にアンラップする
  if (!directHeaders.authorization && rawBuffer.length > 0 && rawBuffer[0] === 0x7b) {
    try {
      const parsed: unknown = JSON.parse(rawBuffer.toString("utf8"));
      const fromJsonBody = extractFromAwsEventWrapper(parsed, request.method);
      if (fromJsonBody) {
        return fromJsonBody;
      }
    } catch {
      // JSON でない通常ボディはそのまま処理する
    }
  }

  return {
    method: request.method,
    headers: directHeaders,
    bodyBuffer: rawBuffer,
  };
}

/**
 * iOS ショートカット等から CSV を受け取り、専用 S3 バケットの `csv_inbox/` へ保存して
 * 即座に `202 Accepted` を返す HTTP / Lambda Fetch ハンドラーを生成する。
 * @param options 環境変数・S3/Secrets クライアント・トークン解決関数・現在時刻プロバイダ
 * @returns `fetch(request)` を持つハンドラーオブジェクト
 */
export function createCsvUploadFetchHandler({
  env = process.env,
  s3Client,
  secretsClient,
  resolveAuthToken,
  now = () => new Date(),
}: CreateCsvUploadFetchHandlerOptions = {}): { fetch(request: Request): Promise<Response> } {
  let cachedTokenPromise: Promise<string> | undefined;
  let cachedS3Client = s3Client;

  function getExpectedToken(): Promise<string> {
    if (resolveAuthToken) return resolveAuthToken();
    if (!cachedTokenPromise) {
      cachedTokenPromise = loadMcpAuthToken({ env, secretsClient });
    }
    return cachedTokenPromise;
  }

  function getS3Client(region: string) {
    if (!cachedS3Client) {
      cachedS3Client = new S3Client({ region });
    }
    return cachedS3Client;
  }

  return {
    async fetch(request: Request): Promise<Response> {
      const normalized = await normalizeUploadRequest(request);

      if (normalized.method.toUpperCase() !== "POST") {
        return Response.json({ error: "Method Not Allowed: use POST" }, { status: 405 });
      }

      const expectedToken = await getExpectedToken();
      if (!verifyBearerToken(normalized.headers.authorization, expectedToken)) {
        return Response.json({ error: "Unauthorized: invalid or missing Bearer token" }, { status: 401 });
      }

      const contentType = (normalized.headers["content-type"] ?? "").toLowerCase();
      let csvContent: string;
      let rawFilename: string | undefined = normalized.headers["x-file-name"];

      if (contentType.includes("application/json")) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(normalized.bodyBuffer.toString("utf8"));
        } catch {
          return Response.json({ error: "Invalid JSON body" }, { status: 400 });
        }
        if (!isRecord(parsed) || typeof parsed.content !== "string") {
          return Response.json({ error: "JSON body must contain a string 'content' field" }, { status: 400 });
        }
        csvContent = parsed.content;
        if (typeof parsed.filename === "string" && parsed.filename.trim() !== "") {
          rawFilename = parsed.filename;
        }
      } else {
        csvContent = decodeCsvBytes(normalized.bodyBuffer);
      }

      if (csvContent.trim() === "") {
        return Response.json({ error: "CSV content is empty" }, { status: 400 });
      }

      if (Buffer.byteLength(csvContent, "utf8") > MAX_CSV_UPLOAD_BYTES) {
        return Response.json({ error: "CSV payload exceeds maximum allowed size" }, { status: 413 });
      }

      const settings = csvUploadSettingsFromEnv(env);
      if (!settings.csvInboxBucketName) {
        return Response.json({ error: "CSV_INBOX_BUCKET_NAME is required" }, { status: 500 });
      }

      const inboxFolder = settings.inboxFolderName.replace(/^\/+|\/+$/g, "") || DEFAULT_CSV_INBOX_FOLDER;
      const filename = sanitizeCsvFilename(rawFilename, now());
      const key = `${inboxFolder}/${filename}`;

      try {
        await getS3Client(settings.bedrockRegion).send(
          new PutObjectCommand({
            Bucket: settings.csvInboxBucketName,
            Key: key,
            Body: csvContent,
            ContentType: CSV_CONTENT_TYPE,
          }),
        );
      } catch (error) {
        const message = error instanceof Error ? sanitizeErrorMessage(error.message) : "Failed to upload CSV";
        return Response.json({ error: message }, { status: 500 });
      }

      return Response.json(
        {
          status: "accepted",
          bucket: settings.csvInboxBucketName,
          key,
        },
        { status: 202 },
      );
    },
  };
}

export default createCsvUploadFetchHandler();
