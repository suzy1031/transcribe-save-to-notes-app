import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type {
  CreateCreditCardBillUploadFetchHandlerOptions,
  CreditCardBillUploadSettings,
} from "../../interfaces/credit-card-bill.ts";
import { loadMcpAuthToken } from "../../mcp/http.ts";
import { isRecord, verifyBearerToken } from "../../mcp/jsonrpc.ts";
import {
  DEFAULT_CREDIT_CARD_BILL_INBOX_FOLDER,
  MAX_PDF_UPLOAD_BYTES,
  PDF_CONTENT_TYPE,
  TOKYO_TIME_ZONE,
} from "../../shared/const.ts";
import { sanitizeErrorMessage } from "../../shared/sanitize-error.ts";
import { settingsFromEnv } from "../../shared/settings.ts";

/**
 * 環境変数からクレジットカード明細 PDF アップロード用の設定を構築する。
 * @param env 環境変数オブジェクト（デフォルトは `process.env`）
 * @returns PDF アップロード設定
 */
export function creditCardBillUploadSettingsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): CreditCardBillUploadSettings {
  return {
    ...settingsFromEnv(env),
    creditCardBillInboxBucketName: (env.CREDIT_CARD_BILL_INBOX_BUCKET_NAME ?? "").trim(),
    inboxFolderName: (env.CREDIT_CARD_BILL_INBOX_FOLDER_NAME ?? "").trim() || DEFAULT_CREDIT_CARD_BILL_INBOX_FOLDER,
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
 * バイナリ先頭が PDF マジックバイト (`%PDF-`) かどうかを判定する。
 * @param buffer 判定対象のバイナリ
 * @returns `%PDF-` で始まっていれば `true`
 */
export function isPdfMagicBytes(buffer: Uint8Array): boolean {
  return (
    buffer.byteLength >= 5 &&
    buffer[0] === 0x25 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x44 &&
    buffer[3] === 0x46 &&
    buffer[4] === 0x2d
  );
}

/**
 * `Content-Type`、ファイル名拡張子、および PDF マジックバイトから PDF アップロードとして受け入れ可能か判定する。
 * @param contentType リクエストの `Content-Type` ヘッダ値
 * @param rawFilename `x-file-name` 等のファイル名
 * @param bodyBuffer 受信バイナリ
 * @returns PDF として受理できる場合は `true`
 */
export function isSupportedPdfUpload(
  contentType: string | undefined,
  rawFilename: string | undefined,
  bodyBuffer: Uint8Array,
): boolean {
  const baseType = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (baseType === PDF_CONTENT_TYPE) {
    return true;
  }
  if (!baseType || baseType === "application/octet-stream" || baseType === "binary/octet-stream") {
    const decodedName = safeDecodeUriComponent(String(rawFilename ?? "")).trim();
    if (/\.pdf$/i.test(decodedName) || isPdfMagicBytes(bodyBuffer)) {
      return true;
    }
  }
  return false;
}

/**
 * アップロードされた PDF ファイル名をサニタイズし、パストラバーサルを除去した小文字 `.pdf` ファイル名を返す。
 * 未指定または不正な名前の場合は JST タイムスタンプ付きのデフォルト名を返す。
 * @param rawName クライアントから渡されたファイル名
 * @param now デフォルト名生成に使う日時
 * @returns 安全な `.pdf` ファイル名
 */
export function sanitizePdfFilename(rawName: string | null | undefined, now: Date = new Date()): string {
  const decoded = safeDecodeUriComponent(String(rawName ?? ""));
  const segments = decoded.split(/[\\/]+/).filter(Boolean);
  const lastSegment = segments.length > 0 ? segments[segments.length - 1] : "";
  const cleaned = stripControlCharacters(lastSegment).trim();

  if (!cleaned || cleaned === "." || cleaned === "..") {
    return `statement_${formatTokyoTimestamp(now)}.pdf`;
  }

  // S3 Event Notification の suffix: ".pdf" は大文字小文字を区別するため小文字 .pdf に揃える
  if (/\.pdf$/i.test(cleaned)) {
    const stem = cleaned.slice(0, -4).trim();
    if (!stem || stem === "." || stem === "..") {
      return `statement_${formatTokyoTimestamp(now)}.pdf`;
    }
    return `${stem}.pdf`;
  }

  return `${cleaned}.pdf`;
}

interface NormalizedBinaryUploadRequest {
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
): NormalizedBinaryUploadRequest | null {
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

async function normalizeBinaryUploadRequest(request: Request): Promise<NormalizedBinaryUploadRequest> {
  const directHeaders = headersFromRequest(request.headers);

  // Bun Lambda レイヤーは HttpEventV2 の isBase64Encoded ボディを UTF-8 変換して破壊するため、
  // request.aws に添付された元のイベントから未変換の Base64 ボディを直接復元する
  const awsEvent = (request as Request & { aws?: unknown }).aws;
  const fromAwsProp = extractFromAwsEventWrapper(awsEvent, request.method, directHeaders);
  if (fromAwsProp) {
    return fromAwsProp;
  }

  const rawBuffer = Buffer.from(await request.arrayBuffer());

  // API Gateway HTTP API v2 イベントが JSON ラッパーとして渡された場合にバイナリを復元する
  if (!directHeaders.authorization && rawBuffer.length > 0 && rawBuffer[0] === 0x7b) {
    try {
      const parsed: unknown = JSON.parse(rawBuffer.toString("utf8"));
      const fromJsonBody = extractFromAwsEventWrapper(parsed, request.method);
      if (fromJsonBody) {
        return fromJsonBody;
      }
    } catch {
      // JSON でない通常リクエストはそのまま扱う
    }
  }

  return {
    method: request.method,
    headers: directHeaders,
    bodyBuffer: rawBuffer,
  };
}

/**
 * iOS ショートカット等からクレジットカード明細 PDF を受け取り、専用 S3 バケットの
 * `credit_card_bill_inbox/` へ保存して即座に `202 Accepted` を返す HTTP / Lambda Fetch ハンドラーを生成する。
 * @param options 環境変数・S3/Secrets クライアント・トークン解決関数・現在時刻プロバイダ
 * @returns `fetch(request)` を持つハンドラーオブジェクト
 */
export function createCreditCardBillUploadFetchHandler({
  env = process.env,
  s3Client,
  secretsClient,
  resolveAuthToken,
  now = () => new Date(),
}: CreateCreditCardBillUploadFetchHandlerOptions = {}): { fetch(request: Request): Promise<Response> } {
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
      const normalized = await normalizeBinaryUploadRequest(request);

      if (normalized.method.toUpperCase() !== "POST") {
        return Response.json({ error: "Method Not Allowed: use POST" }, { status: 405 });
      }

      const expectedToken = await getExpectedToken();
      if (!verifyBearerToken(normalized.headers.authorization, expectedToken)) {
        return Response.json({ error: "Unauthorized: invalid or missing Bearer token" }, { status: 401 });
      }

      if (normalized.bodyBuffer.byteLength === 0) {
        return Response.json({ error: "PDF body is empty" }, { status: 400 });
      }

      if (normalized.bodyBuffer.byteLength > MAX_PDF_UPLOAD_BYTES) {
        return Response.json({ error: "PDF payload exceeds maximum allowed size" }, { status: 413 });
      }

      const rawFilename = normalized.headers["x-file-name"];
      if (!isSupportedPdfUpload(normalized.headers["content-type"], rawFilename, normalized.bodyBuffer)) {
        return Response.json({ error: "Unsupported Media Type: expected PDF file" }, { status: 415 });
      }

      const settings = creditCardBillUploadSettingsFromEnv(env);
      if (!settings.creditCardBillInboxBucketName) {
        return Response.json({ error: "CREDIT_CARD_BILL_INBOX_BUCKET_NAME is required" }, { status: 500 });
      }

      const inboxFolder = settings.inboxFolderName.replace(/^\/+|\/+$/g, "") || DEFAULT_CREDIT_CARD_BILL_INBOX_FOLDER;
      const filename = sanitizePdfFilename(rawFilename, now());
      const key = `${inboxFolder}/${filename}`;

      try {
        await getS3Client(settings.bedrockRegion).send(
          new PutObjectCommand({
            Bucket: settings.creditCardBillInboxBucketName,
            Key: key,
            Body: normalized.bodyBuffer,
            ContentType: PDF_CONTENT_TYPE,
          }),
        );
      } catch (error) {
        const message = error instanceof Error ? sanitizeErrorMessage(error.message) : "Failed to upload PDF";
        return Response.json({ error: message }, { status: 500 });
      }

      return Response.json(
        {
          status: "accepted",
          bucket: settings.creditCardBillInboxBucketName,
          key,
        },
        { status: 202 },
      );
    },
  };
}

export default createCreditCardBillUploadFetchHandler();
