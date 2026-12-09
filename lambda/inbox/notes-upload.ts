import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { CreateNotesUploadFetchHandlerOptions, NotesUploadSettings } from "../../interfaces/inbox.ts";
import { loadMcpAuthToken } from "../../mcp/http.ts";
import { isRecord, verifyBearerToken } from "../../mcp/jsonrpc.ts";
import {
  DEFAULT_NOTES_INBOX_FOLDER,
  IMAGE_MIME_JPEG,
  IMAGE_MIME_PNG,
  MAX_IMAGE_BYTES,
  MAX_PDF_UPLOAD_BYTES,
  PDF_CONTENT_TYPE,
  TOKYO_TIME_ZONE,
} from "../../shared/const.ts";
import { sanitizeErrorMessage } from "../../shared/sanitize-error.ts";
import { settingsFromEnv } from "../../shared/settings.ts";

const SUPPORTED_MEDIA_MIME_TYPES = new Map<string, string>([
  ["image/jpeg", ".jpg"],
  ["image/jpg", ".jpg"],
  ["image/png", ".png"],
  ["image/gif", ".gif"],
  ["image/webp", ".webp"],
  [PDF_CONTENT_TYPE, ".pdf"],
]);

const EXTENSION_TO_MIME = new Map<string, string>([
  [".jpg", IMAGE_MIME_JPEG],
  [".jpeg", IMAGE_MIME_JPEG],
  [".png", IMAGE_MIME_PNG],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".pdf", PDF_CONTENT_TYPE],
]);

/**
 * 環境変数から手書きノート画像アップロード用の設定を構築する。
 * @param env 環境変数オブジェクト（デフォルトは `process.env`）
 * @returns 画像アップロード設定
 */
export function notesUploadSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): NotesUploadSettings {
  return {
    ...settingsFromEnv(env),
    notesInboxBucketName: (env.NOTES_INBOX_BUCKET_NAME ?? "").trim(),
    inboxFolderName: (env.NOTES_INBOX_FOLDER_NAME ?? "").trim() || DEFAULT_NOTES_INBOX_FOLDER,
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

function extractExtension(filename: string): string {
  const match = filename.match(/(\.[a-z0-9]+)$/i);
  return match ? match[1].toLowerCase() : "";
}

/**
 * `Content-Type` とファイル名拡張子から、Claude API 対応の画像または PDF の MIME タイプと正規化済み拡張子を解決する。
 * @param contentType リクエストの `Content-Type` ヘッダ値
 * @param rawFilename `x-file-name` 等のファイル名
 * @returns `{ mediaType, defaultExt }`、非対応形式の場合は `null`
 */
export function resolveImageMediaType(
  contentType: string | undefined,
  rawFilename: string | undefined,
): { mediaType: string; defaultExt: string } | null {
  const baseType = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (baseType === "image/jpg") {
    return { mediaType: IMAGE_MIME_JPEG, defaultExt: ".jpg" };
  }
  const extFromType = SUPPORTED_MEDIA_MIME_TYPES.get(baseType);
  if (extFromType) {
    return { mediaType: baseType, defaultExt: extFromType };
  }

  // `application/octet-stream` 等で渡された場合はファイル名の拡張子から補完する
  if (!baseType || baseType === "application/octet-stream" || baseType === "binary/octet-stream") {
    const decodedName = safeDecodeUriComponent(String(rawFilename ?? ""));
    const ext = extractExtension(decodedName.trim());
    const mimeFromExt = EXTENSION_TO_MIME.get(ext);
    if (mimeFromExt) {
      return { mediaType: mimeFromExt, defaultExt: ext === ".jpeg" ? ".jpg" : ext };
    }
  }
  return null;
}

/**
 * アップロードされた画像ファイル名をサニタイズし、パストラバーサルを除去した安全なファイル名を返す。
 * 未指定または不正な名前の場合は JST タイムスタンプ付きのデフォルト名を返す。
 * @param rawName クライアントから渡されたファイル名
 * @param defaultExt デフォルトまたは補完に使う拡張子（例: `.jpg`）
 * @param now デフォルト名生成に使う日時
 * @returns 安全な画像ファイル名
 */
export function sanitizeImageFilename(
  rawName: string | null | undefined,
  defaultExt: string,
  now: Date = new Date(),
): string {
  const decoded = safeDecodeUriComponent(String(rawName ?? ""));
  const segments = decoded.split(/[\\/]+/).filter(Boolean);
  const lastSegment = segments.length > 0 ? segments[segments.length - 1] : "";
  const cleaned = stripControlCharacters(lastSegment).trim();

  if (!cleaned || cleaned === "." || cleaned === "..") {
    return `note_${formatTokyoTimestamp(now)}${defaultExt}`;
  }

  const ext = extractExtension(cleaned);
  if (EXTENSION_TO_MIME.has(ext)) {
    const stem = cleaned.slice(0, -ext.length).trim();
    if (!stem || stem === "." || stem === "..") {
      return `note_${formatTokyoTimestamp(now)}${ext}`;
    }
    return `${stem}${ext}`;
  }

  return `${cleaned}${defaultExt}`;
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
 * iOS ショートカット等から手書きノート画像を受け取り、専用 S3 バケットの `notes_inbox/` へ保存して
 * 即座に `202 Accepted` を返す HTTP / Lambda Fetch ハンドラーを生成する。
 * @param options 環境変数・S3/Secrets クライアント・トークン解決関数・現在時刻プロバイダ
 * @returns `fetch(request)` を持つハンドラーオブジェクト
 */
export function createNotesUploadFetchHandler({
  env = process.env,
  s3Client,
  secretsClient,
  resolveAuthToken,
  now = () => new Date(),
}: CreateNotesUploadFetchHandlerOptions = {}): { fetch(request: Request): Promise<Response> } {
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
        return Response.json({ error: "Payload body is empty" }, { status: 400 });
      }

      const rawFilename = normalized.headers["x-file-name"];
      const resolved = resolveImageMediaType(normalized.headers["content-type"], rawFilename);
      if (!resolved) {
        return Response.json(
          { error: "Unsupported Media Type: expected JPEG, PNG, GIF, WebP image, or PDF" },
          { status: 415 },
        );
      }

      const maxBytes = resolved.mediaType === PDF_CONTENT_TYPE ? MAX_PDF_UPLOAD_BYTES : MAX_IMAGE_BYTES;
      if (normalized.bodyBuffer.byteLength > maxBytes) {
        return Response.json({ error: "Payload exceeds maximum allowed size" }, { status: 413 });
      }

      const settings = notesUploadSettingsFromEnv(env);
      if (!settings.notesInboxBucketName) {
        return Response.json({ error: "NOTES_INBOX_BUCKET_NAME is required" }, { status: 500 });
      }

      const inboxFolder = settings.inboxFolderName.replace(/^\/+|\/+$/g, "") || DEFAULT_NOTES_INBOX_FOLDER;
      const filename = sanitizeImageFilename(rawFilename, resolved.defaultExt, now());
      const key = `${inboxFolder}/${filename}`;

      try {
        await getS3Client(settings.bedrockRegion).send(
          new PutObjectCommand({
            Bucket: settings.notesInboxBucketName,
            Key: key,
            Body: normalized.bodyBuffer,
            ContentType: resolved.mediaType,
          }),
        );
      } catch (error) {
        const message = error instanceof Error ? sanitizeErrorMessage(error.message) : "Failed to upload image";
        return Response.json({ error: message }, { status: 500 });
      }

      return Response.json(
        {
          status: "accepted",
          bucket: settings.notesInboxBucketName,
          key,
        },
        { status: 202 },
      );
    },
  };
}

export default createNotesUploadFetchHandler();
