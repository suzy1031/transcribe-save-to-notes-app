import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type { NotesInboxSettings, ProcessInboxSummary } from "../../interfaces/inbox.ts";
import type { S3ClientLike } from "../../interfaces/obsidian.ts";
import type { Credentials, LambdaContextLike } from "../../interfaces/shared.ts";
import { bunLambdaHandler } from "../../shared/bun-handler.ts";
import {
  DEFAULT_MCP_DOMAIN_NAME,
  DEFAULT_NOTES_INBOX_FOLDER,
  DEFAULT_NOTES_PROCESSED_FOLDER,
  IMAGE_MIME_JPEG,
  IMAGE_MIME_PNG,
  MAX_IMAGE_BYTES,
  MAX_TRANSCRIPTION_TOKENS,
  MIN_REMAINING_MS,
  TRANSCRIBE_USER_PROMPT,
} from "../../shared/const.ts";
import { runLogged } from "../../shared/job.ts";
import {
  buildMcpServerDefinitions,
  callClaudeMessages,
  imageMediaType,
  resolveAnthropicAuth,
} from "../../shared/llm.ts";
import { encodeS3CopySource, extractS3EventTargets, type S3EventTarget } from "../../shared/s3-event.ts";
import { sanitizeErrorMessage } from "../../shared/sanitize-error.ts";
import { loadCredentials, requireMcpAuthToken, settingsFromEnv } from "../../shared/settings.ts";
import { SYSTEM_PROMPT } from "../../shared/transcribe/prompt.ts";

const SUPPORTED_NOTE_IMAGE_EXTENSIONS = [".jpg", ".jpeg", ".png"] as const;

/**
 * 環境変数から手書きノート文字起こし用の設定を構築する。
 * @param env 環境変数オブジェクト（デフォルトは `process.env`）
 * @returns 手書きノート文字起こし設定
 */
export function notesInboxSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): NotesInboxSettings {
  return {
    ...settingsFromEnv(env),
    notesInboxBucketName: (env.NOTES_INBOX_BUCKET_NAME ?? "").trim(),
    inboxFolderName: (env.NOTES_INBOX_FOLDER_NAME ?? "").trim() || DEFAULT_NOTES_INBOX_FOLDER,
    processedFolderName: (env.NOTES_PROCESSED_FOLDER_NAME ?? "").trim() || DEFAULT_NOTES_PROCESSED_FOLDER,
  };
}

/**
 * S3 イベントから対象プレフィックス配下の画像レコード（`.jpg` / `.jpeg` / `.png`）を抽出する。
 * @param event Lambda イベント
 * @param inboxFolderName 受信フォルダプレフィックス（例: `notes_inbox`）
 * @returns 処理対象 S3 オブジェクト一覧
 */
export function extractNotesS3Targets(event: unknown, inboxFolderName: string): S3EventTarget[] {
  return extractS3EventTargets(event, inboxFolderName || DEFAULT_NOTES_INBOX_FOLDER, SUPPORTED_NOTE_IMAGE_EXTENSIONS);
}

function inferImageMimeType(filename: string, contentType?: string): string {
  const normalizedContentType = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (normalizedContentType === IMAGE_MIME_PNG || normalizedContentType === IMAGE_MIME_JPEG) {
    return normalizedContentType;
  }
  if (normalizedContentType === "image/jpg") {
    return IMAGE_MIME_JPEG;
  }
  const lower = filename.toLowerCase();
  if (lower.endsWith(".png")) return IMAGE_MIME_PNG;
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return IMAGE_MIME_JPEG;
  return normalizedContentType;
}

export async function runInboxWithMcp({
  event,
  context,
  settings = notesInboxSettingsFromEnv(),
  credentials,
  s3Client,
  rootDomain = process.env.MCP_DOMAIN_NAME || DEFAULT_MCP_DOMAIN_NAME,
  fetchImpl = fetch,
  recordUsage,
  maxImageBytes = MAX_IMAGE_BYTES,
}: {
  event?: unknown;
  context: LambdaContextLike;
  settings?: NotesInboxSettings;
  credentials?: Credentials;
  s3Client?: S3ClientLike;
  rootDomain?: string;
  fetchImpl?: typeof fetch;
  recordUsage?: Parameters<typeof callClaudeMessages>[0]["recordUsage"];
  maxImageBytes?: number;
}): Promise<ProcessInboxSummary> {
  const summary: ProcessInboxSummary = { processed: 0, failed: 0, skipped: 0, deferred: 0 };
  const targets = extractNotesS3Targets(event, settings.inboxFolderName);
  if (targets.length === 0) {
    console.info("S3 イベントに対象画像レコードがないため終了します");
    return summary;
  }

  const creds =
    credentials ?? (await loadCredentials(settings, new SecretsManagerClient({ region: settings.bedrockRegion })));
  const mcpAuthToken = requireMcpAuthToken(creds);
  const client = s3Client ?? new S3Client({ region: settings.bedrockRegion });
  const cleanProcessed = settings.processedFolderName.replace(/^\/+|\/+$/g, "") || DEFAULT_NOTES_PROCESSED_FOLDER;

  const mcpServers = buildMcpServerDefinitions({
    domains: ["obsidian", "line"],
    authToken: mcpAuthToken,
    rootDomain,
  });
  const auth = await resolveAnthropicAuth({
    apiKey: creds.anthropicApiKey,
    wif: settings.anthropicWif,
    fetchImpl,
  });

  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index];
    if (context.getRemainingTimeInMillis() < MIN_REMAINING_MS) {
      summary.deferred += targets.length - index;
      console.info(`Deferred ${summary.deferred} file(s): remaining time is under 60 seconds`);
      break;
    }
    try {
      const getOutput = await client.send(
        new GetObjectCommand({
          Bucket: target.bucket,
          Key: target.key,
        }),
      );
      const bytes = getOutput?.Body ? await getOutput.Body.transformToByteArray() : new Uint8Array(0);
      if (bytes.byteLength === 0) {
        summary.skipped += 1;
        console.error(`Skipped ${target.filename}: image is empty`);
        continue;
      }
      if (bytes.byteLength > maxImageBytes) {
        summary.skipped += 1;
        console.error(`Skipped ${target.filename}: image exceeds the size limit`);
        continue;
      }

      const mediaType = imageMediaType(inferImageMimeType(target.filename, getOutput?.ContentType));
      const instruction = [
        TRANSCRIBE_USER_PROMPT,
        `対象ファイル: "${target.filename}"`,
        `1. 画像を文字起こしし、obsidian_save_or_append_note（folder="${settings.obsidianDailyFolder}", tags=["daily"]）で保存して key と appLink を取得してください。`,
        `2. line_send_notification でタイトルと appLink を改行区切りで LINE 通知してください。`,
      ].join("\n");

      await callClaudeMessages({
        auth,
        modelId: settings.claudeModelId,
        maxTokens: MAX_TRANSCRIPTION_TOKENS,
        system: SYSTEM_PROMPT,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: mediaType,
                  data: Buffer.from(bytes).toString("base64"),
                },
              },
              { type: "text", text: instruction },
            ],
          },
        ],
        mcpServers,
        functionName: "index",
        errorPrefix: "Claude MCP inbox transcription failed",
        fetchImpl,
        ...(recordUsage ? { recordUsage } : {}),
      });

      const processedKey = `${cleanProcessed}/${target.filename}`;
      await client.send(
        new CopyObjectCommand({
          Bucket: target.bucket,
          CopySource: encodeS3CopySource(target.bucket, target.key),
          Key: processedKey,
        }),
      );
      await client.send(
        new DeleteObjectCommand({
          Bucket: target.bucket,
          Key: target.key,
        }),
      );
      summary.processed += 1;
    } catch (error) {
      summary.failed += 1;
      console.error(`MCP文字起こし失敗 ${target.filename}: ${sanitizeErrorMessage((error as Error).message)}`);
    }
  }
  return summary;
}

/**
 * 手書きノート文字起こし Lambda のエントリポイントハンドラー（S3 Event Notification トリガー）。
 * @param event S3 Lambda イベント
 * @param context Lambda コンテキスト
 * @returns 処理サマリー
 */
export async function handler(event: unknown, context: LambdaContextLike): Promise<ProcessInboxSummary> {
  return runLogged(() => runInboxWithMcp({ event, context }));
}

export default bunLambdaHandler(handler);
