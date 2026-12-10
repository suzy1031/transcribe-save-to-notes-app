import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type { NotesInboxSettings, ProcessInboxSummary } from "../../interfaces/inbox.ts";
import type { LineClient } from "../../interfaces/line.ts";
import type { ObsidianClient, S3ClientLike } from "../../interfaces/obsidian.ts";
import type { Credentials, LambdaContextLike } from "../../interfaces/shared.ts";
import { bunLambdaHandler } from "../../shared/bun-handler.ts";
import {
  ALL_NOTES_SINCE,
  CLAUDE_PDF_FETCH_TIMEOUT_MS,
  DEFAULT_NOTES_INBOX_FOLDER,
  DEFAULT_NOTES_PROCESSED_FOLDER,
  DEFAULT_OBSIDIAN_ASSETS_FOLDER,
  IMAGE_MIME_JPEG,
  IMAGE_MIME_PNG,
  MAX_IMAGE_BYTES,
  MAX_PDF_TRANSCRIPTION_TOKENS,
  MAX_PDF_UPLOAD_BYTES,
  MAX_TRANSCRIPTION_TOKENS,
  MIN_REMAINING_MS,
  PDF_CONTENT_TYPE,
  TRANSCRIBE_PDF_USER_PROMPT,
  TRANSCRIBE_USER_PROMPT,
} from "../../shared/const.ts";
import { runLogged } from "../../shared/job.ts";
import { createLineClient } from "../../shared/line/line.ts";
import { callClaudeMessages, imageMediaType, resolveAnthropicAuth } from "../../shared/llm.ts";
import { obsidianAppNoteLink } from "../../shared/obsidian/helper.ts";
import { createObsidianClient } from "../../shared/obsidian/obsidian.ts";
import { encodeS3CopySource, extractS3EventTargets, type S3EventTarget } from "../../shared/s3-event.ts";
import { sanitizeErrorMessage } from "../../shared/sanitize-error.ts";
import { loadCredentials, settingsFromEnv } from "../../shared/settings.ts";
import { tokyoDate } from "../../shared/tokyo-date.ts";
import { type ExtractedPdfImage, extractImagesFromPdf } from "../../shared/transcribe/pdf-images.ts";
import { parseTranscriptionOutput, SYSTEM_PROMPT } from "../../shared/transcribe/prompt.ts";
import { classifyHandwrittenNoteWithJev, decideHandwrittenNoteRoute } from "../../shared/transcribe/routing.ts";

const SUPPORTED_NOTE_EXTENSIONS = [".jpg", ".jpeg", ".png", ".pdf"] as const;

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
 * S3 イベントから対象プレフィックス配下のノートファイル（`.jpg` / `.jpeg` / `.png` / `.pdf`）を抽出する。
 * @param event Lambda イベント
 * @param inboxFolderName 受信フォルダプレフィックス（例: `notes_inbox`）
 * @returns 処理対象 S3 オブジェクト一覧
 */
export function extractNotesS3Targets(event: unknown, inboxFolderName: string): S3EventTarget[] {
  return extractS3EventTargets(event, inboxFolderName || DEFAULT_NOTES_INBOX_FOLDER, SUPPORTED_NOTE_EXTENSIONS);
}

function inferNoteMimeType(filename: string, contentType?: string): string {
  const normalizedContentType = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (
    normalizedContentType === IMAGE_MIME_PNG ||
    normalizedContentType === IMAGE_MIME_JPEG ||
    normalizedContentType === PDF_CONTENT_TYPE
  ) {
    return normalizedContentType;
  }
  if (normalizedContentType === "image/jpg") {
    return IMAGE_MIME_JPEG;
  }
  const lower = filename.toLowerCase();
  if (lower.endsWith(".png")) return IMAGE_MIME_PNG;
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return IMAGE_MIME_JPEG;
  if (lower.endsWith(".pdf")) return PDF_CONTENT_TYPE;
  return normalizedContentType;
}

async function resolveUniqueNoteTitle(
  obsidian: ObsidianClient,
  folder: string,
  baseTitle: string,
  date: string,
): Promise<string> {
  const existingNotes = await obsidian.listNotes({
    folder,
    createdDateGte: ALL_NOTES_SINCE,
  });
  const titles = new Set(existingNotes.map((note) => note.title));
  if (!titles.has(baseTitle)) return baseTitle;

  const datedTitle = `${baseTitle}_${date}`;
  if (!titles.has(datedTitle)) return datedTitle;

  let suffix = 2;
  while (titles.has(`${datedTitle}_${suffix}`)) {
    suffix += 1;
  }
  return `${datedTitle}_${suffix}`;
}

function buildExtractedAssetFilename(pdfFilename: string, index: number, ext: ".jpg" | ".png"): string {
  const withoutExt = pdfFilename.replace(/\.pdf$/i, "");
  const safeStem = withoutExt
    .replace(/[\r\n]+/g, " ")
    .replace(/[\\/:*?"<>|[\]#^]/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `${safeStem || "pdf_note"}_${index}${ext}`;
}

interface CandidatePdfAsset extends ExtractedPdfImage {
  filename: string;
  embedPath: string;
}

function buildLineNotification({
  folder,
  title,
  reason,
  appLink,
}: {
  folder: string;
  title: string;
  reason: string;
  appLink: string;
}): string {
  const lines = ["手書きノートを保存しました", `保存先: ${folder}/${title}`, `判定: ${reason}`];
  if (appLink) lines.push(appLink);
  return lines.join("\n");
}

export async function runInboxWithMcp({
  event,
  context,
  settings = notesInboxSettingsFromEnv(),
  credentials,
  s3Client,
  obsidianClient,
  lineClient,
  fetchImpl = fetch,
  recordUsage,
  now = new Date(),
  maxImageBytes = MAX_IMAGE_BYTES,
  maxPdfBytes = MAX_PDF_UPLOAD_BYTES,
}: {
  event?: unknown;
  context: LambdaContextLike;
  settings?: NotesInboxSettings;
  credentials?: Credentials;
  s3Client?: S3ClientLike;
  obsidianClient?: ObsidianClient;
  lineClient?: LineClient;
  fetchImpl?: typeof fetch;
  recordUsage?: Parameters<typeof callClaudeMessages>[0]["recordUsage"];
  now?: Date;
  maxImageBytes?: number;
  maxPdfBytes?: number;
}): Promise<ProcessInboxSummary> {
  const summary: ProcessInboxSummary = { processed: 0, failed: 0, skipped: 0, deferred: 0 };
  const targets = extractNotesS3Targets(event, settings.inboxFolderName);
  if (targets.length === 0) {
    console.info("S3 イベントに対象画像レコードがないため終了します");
    return summary;
  }

  const creds =
    credentials ?? (await loadCredentials(settings, new SecretsManagerClient({ region: settings.bedrockRegion })));
  const client = s3Client ?? new S3Client({ region: settings.bedrockRegion });
  const obsidian =
    obsidianClient ??
    createObsidianClient({
      bucketName: settings.notesBucketName,
      region: settings.bedrockRegion,
      s3Client: client,
    });
  const resolvedLineClient =
    lineClient ??
    (creds.lineChannelAccessToken && creds.lineUserId
      ? createLineClient({
          channelAccessToken: creds.lineChannelAccessToken,
          userId: creds.lineUserId,
          fetchImpl,
        })
      : undefined);

  const typesafeApiKey = (creds.typesafeApiKey || settings.typesafeApiKey || "").trim();
  const cleanProcessed = settings.processedFolderName.replace(/^\/+|\/+$/g, "") || DEFAULT_NOTES_PROCESSED_FOLDER;
  const today = tokyoDate(now);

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
        console.error(`Skipped ${target.filename}: file is empty`);
        continue;
      }

      const mimeType = inferNoteMimeType(target.filename, getOutput?.ContentType);
      const isPdf = mimeType === PDF_CONTENT_TYPE;
      const maxBytes = isPdf ? maxPdfBytes : maxImageBytes;
      if (bytes.byteLength > maxBytes) {
        summary.skipped += 1;
        console.error(`Skipped ${target.filename}: file exceeds the size limit`);
        continue;
      }

      const base64Data = Buffer.from(bytes).toString("base64");
      const candidateAssets: CandidatePdfAsset[] = [];
      if (isPdf) {
        try {
          const extracted = extractImagesFromPdf(bytes);
          for (const img of extracted) {
            const filename = buildExtractedAssetFilename(target.filename, img.index, img.ext);
            candidateAssets.push({
              ...img,
              filename,
              embedPath: `${DEFAULT_OBSIDIAN_ASSETS_FOLDER}/${filename}`,
            });
          }
        } catch (extractError) {
          console.warn(
            `PDF 埋め込み画像の抽出に失敗したためテキスト文字起こしのみ継続します (${target.filename}): ${sanitizeErrorMessage((extractError as Error).message)}`,
          );
        }
      }

      const contentBlocks: Array<Record<string, unknown>> = [
        isPdf
          ? {
              type: "document",
              source: {
                type: "base64",
                media_type: PDF_CONTENT_TYPE,
                data: base64Data,
              },
            }
          : {
              type: "image",
              source: {
                type: "base64",
                media_type: imageMediaType(mimeType),
                data: base64Data,
              },
            },
      ];

      for (const asset of candidateAssets) {
        contentBlocks.push(
          { type: "text", text: `抽出画像 ${asset.index}: 埋め込み記法 \`![[${asset.embedPath}]]\`` },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: asset.mediaType,
              data: Buffer.from(asset.bytes).toString("base64"),
            },
          },
        );
      }

      const userPrompt = isPdf ? TRANSCRIBE_PDF_USER_PROMPT : TRANSCRIBE_USER_PROMPT;
      const assetInstruction =
        candidateAssets.length > 0
          ? "\n上記の抽出画像のうち、スクリーンショット・写真・複雑な図解など元画像として残す価値があるものだけを、指定された `![[assets/...]]` 記法で本文の適切な位置に埋め込んでください。"
          : "";
      contentBlocks.push({
        type: "text",
        text: `${userPrompt}\n対象ファイル: "${target.filename}"${assetInstruction}`,
      });

      const transcribedText = await callClaudeMessages({
        auth,
        modelId: settings.claudeModelId,
        maxTokens: isPdf ? MAX_PDF_TRANSCRIPTION_TOKENS : MAX_TRANSCRIPTION_TOKENS,
        system: SYSTEM_PROMPT,
        messages: [
          {
            role: "user",
            content: contentBlocks,
          },
        ],
        ...(isPdf ? { timeoutMs: CLAUDE_PDF_FETCH_TIMEOUT_MS } : {}),
        functionName: "index",
        errorPrefix: "Claude inbox transcription failed",
        fetchImpl,
        ...(recordUsage ? { recordUsage } : {}),
      });

      const transcribed = parseTranscriptionOutput(transcribedText, today);

      const referencedAssets = candidateAssets.filter(
        (asset) =>
          transcribed.markdown.includes(asset.embedPath) || transcribed.markdown.includes(`![[${asset.filename}]]`),
      );
      for (const asset of referencedAssets) {
        await client.send(
          new PutObjectCommand({
            Bucket: settings.notesBucketName,
            Key: asset.embedPath,
            Body: asset.bytes,
            ContentType: asset.mediaType,
          }),
        );
      }
      if (referencedAssets.length > 0) {
        console.info(
          `PDF 埋め込み画像を Vault へ保存しました (${target.filename}): ${referencedAssets.map((a) => a.embedPath).join(", ")}`,
        );
      }
      const jevResult = await classifyHandwrittenNoteWithJev({
        apiKey: typesafeApiKey,
        title: transcribed.topicTitle,
        body: transcribed.markdown,
        sourceFolder: settings.inboxFolderName,
        model: settings.typesafeModel,
        fetchImpl,
      });
      const route = decideHandwrittenNoteRoute({
        noulProbability: jevResult.noulProbability,
        choiceLabel: jevResult.choiceLabel,
        choiceProbabilities: jevResult.choiceProbabilities,
        topicTitle: transcribed.topicTitle,
        date: transcribed.date,
        dailyFolder: settings.obsidianDailyFolder,
        inboxFolder: settings.obsidianInboxFolder,
      });

      console.info(`Jev 振り分け判定 ${target.filename} -> ${route.folder}/ (${route.saveMode}) | ${route.reason}`);

      let finalTitle = route.title;
      let noteKey: string;
      if (route.saveMode === "append") {
        noteKey = await obsidian.saveOrAppendNote({
          folder: route.folder,
          title: finalTitle,
          markdown: transcribed.markdown,
          date: transcribed.date,
          tags: route.tags,
        });
      } else {
        finalTitle = await resolveUniqueNoteTitle(obsidian, route.folder, route.title, transcribed.date);
        noteKey = await obsidian.createNote({
          folder: route.folder,
          title: finalTitle,
          markdown: transcribed.markdown,
          date: transcribed.date,
          tags: route.tags,
        });
      }

      if (resolvedLineClient) {
        const appLink = obsidianAppNoteLink(settings.obsidianVaultName, noteKey);
        await resolvedLineClient.push(
          buildLineNotification({
            folder: route.folder,
            title: finalTitle,
            reason: route.reason,
            appLink,
          }),
        );
      }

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
      console.error(`手書き文字起こし処理失敗 ${target.filename}: ${sanitizeErrorMessage((error as Error).message)}`);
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
