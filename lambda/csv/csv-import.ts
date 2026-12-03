import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type { CsvImportSettings } from "../../interfaces/csv.ts";
import type { LineClient } from "../../interfaces/line.ts";
import type { ObsidianClient, S3ClientLike } from "../../interfaces/obsidian.ts";
import type { Credentials } from "../../interfaces/shared.ts";
import { bunLambdaHandler } from "../../shared/bun-handler.ts";
import {
  ALL_NOTES_SINCE,
  DEFAULT_CSV_INBOX_FOLDER,
  DEFAULT_CSV_PROCESSED_FOLDER,
  DEFAULT_OBSIDIAN_HOUSEHOLD_BUDGET_FOLDER,
} from "../../shared/const.ts";
import {
  appendCashTotalRow,
  appendDebitTotalRow,
  appendTotalRow,
  parseCsv,
  parseMarkdownTable,
  rowsToMarkdownTable,
} from "../../shared/csv/csv.ts";
import { rowsWithCumulative } from "../../shared/csv/helper.ts";
import { runLogged } from "../../shared/job.ts";
import { createLineClient } from "../../shared/line/line.ts";
import { obsidianAppNoteLink } from "../../shared/obsidian/helper.ts";
import { createObsidianClient } from "../../shared/obsidian/obsidian.ts";
import {
  decodeS3ObjectKey,
  encodeS3CopySource,
  extractS3EventTargets,
  type S3EventTarget,
} from "../../shared/s3-event.ts";
import { sanitizeErrorMessage } from "../../shared/sanitize-error.ts";
import { loadCredentials, settingsFromEnv } from "../../shared/settings.ts";
import { tokyoDate } from "../../shared/tokyo-date.ts";

export { decodeS3ObjectKey, encodeS3CopySource };
export type CsvS3Target = S3EventTarget;

export interface CsvImportFileResult {
  bucket: string;
  sourceKey: string;
  processedKey: string;
  title: string;
  noteKey: string;
  skipped: boolean;
  rowCount?: number;
}

export interface CsvImportRunResult {
  processed: number;
  results: CsvImportFileResult[];
}

/**
 * 環境変数から CSV 取り込み用の設定（受信バケット名・受信フォルダ名・処理済みフォルダ名・保存先フォルダ等）を構築する。
 * @param env 環境変数オブジェクト（デフォルトは `process.env`）
 * @returns CSV 取り込み設定
 */
export function csvImportSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): CsvImportSettings {
  return {
    ...settingsFromEnv(env),
    csvInboxBucketName: (env.CSV_INBOX_BUCKET_NAME ?? "").trim(),
    inboxFolderName: (env.CSV_INBOX_FOLDER_NAME ?? "").trim() || DEFAULT_CSV_INBOX_FOLDER,
    processedFolderName: (env.CSV_PROCESSED_FOLDER_NAME ?? "").trim() || DEFAULT_CSV_PROCESSED_FOLDER,
    householdBudgetFolder: env.OBSIDIAN_HOUSEHOLD_BUDGET_FOLDER || DEFAULT_OBSIDIAN_HOUSEHOLD_BUDGET_FOLDER,
  };
}

/**
 * S3 イベントから対象プレフィックス配下の `.csv` レコードを抽出する。
 * @param event Lambda イベント
 * @param inboxFolderName 受信フォルダプレフィックス（例: `csv_inbox`）
 * @returns 処理対象 S3 オブジェクト一覧
 */
export function extractCsvS3Targets(event: unknown, inboxFolderName: string): CsvS3Target[] {
  return extractS3EventTargets(event, inboxFolderName || DEFAULT_CSV_INBOX_FOLDER, [".csv"]);
}

function buildSuccessNotification({
  filename,
  title,
  rowCount,
  appLink,
}: {
  filename: string;
  title: string;
  rowCount: number;
  appLink: string;
}): string {
  const lines = [`家計簿 CSV「${filename}」を取り込みました`, `ノート: ${title}（${rowCount}行）`];
  if (appLink) lines.push(appLink);
  return lines.join("\n");
}

function buildSkippedNotification({
  filename,
  title,
  appLink,
}: {
  filename: string;
  title: string;
  appLink: string;
}): string {
  const lines = [`家計簿 CSV「${filename}」は同名ノート（${title}）が既に存在するためスキップしました`];
  if (appLink) lines.push(appLink);
  return lines.join("\n");
}

export async function runCsvImport({
  event,
  settings = csvImportSettingsFromEnv(),
  credentials,
  s3Client,
  obsidianClient,
  lineClient,
  now = new Date(),
  fetchImpl = fetch,
}: {
  event?: unknown;
  settings?: CsvImportSettings;
  credentials?: Credentials;
  s3Client?: S3ClientLike;
  obsidianClient?: ObsidianClient;
  lineClient?: LineClient;
  now?: Date;
  fetchImpl?: typeof fetch;
} = {}): Promise<CsvImportRunResult> {
  const targets = extractCsvS3Targets(event, settings.inboxFolderName);
  if (targets.length === 0) {
    console.log("S3 イベントに対象 CSV レコードがないため終了します");
    return { processed: 0, results: [] };
  }

  const client = s3Client ?? new S3Client({ region: settings.bedrockRegion });
  const obsidian =
    obsidianClient ??
    createObsidianClient({
      bucketName: settings.notesBucketName,
      region: settings.bedrockRegion,
      s3Client: client,
    });

  let resolvedLineClient = lineClient;
  if (!resolvedLineClient) {
    const creds =
      credentials ??
      (settings.secretId
        ? await loadCredentials(settings, new SecretsManagerClient({ region: settings.bedrockRegion }))
        : {
            lineChannelAccessToken: settings.lineChannelAccessToken,
            lineUserId: settings.lineUserId,
          });
    if (creds.lineChannelAccessToken && creds.lineUserId) {
      resolvedLineClient = createLineClient({
        channelAccessToken: creds.lineChannelAccessToken,
        userId: creds.lineUserId,
        fetchImpl,
      });
    }
  }

  const today = tokyoDate(now);
  const cleanProcessed = settings.processedFolderName.replace(/^\/+|\/+$/g, "") || DEFAULT_CSV_PROCESSED_FOLDER;
  const results: CsvImportFileResult[] = [];

  for (const target of targets) {
    const getOutput = await client.send(
      new GetObjectCommand({
        Bucket: target.bucket,
        Key: target.key,
      }),
    );
    const csvText = getOutput?.Body ? await getOutput.Body.transformToString("utf-8") : "";
    if (csvText.trim() === "") {
      console.log(`空の CSV ファイルのためスキップします: s3://${target.bucket}/${target.key}`);
      continue;
    }

    const baseName = target.filename.replace(/\.csv$/i, "");
    const expectedTitle = `${today}_${baseName}`;

    let noteKey: string;
    let skipped = false;
    let rowCount: number | undefined;
    try {
      const existingNotes = await obsidian.listNotes({
        folder: settings.householdBudgetFolder,
        createdDateGte: ALL_NOTES_SINCE,
      });
      const existing = existingNotes.find((note) => note.title === expectedTitle);

      if (existing) {
        skipped = true;
        noteKey = existing.key;
        if (resolvedLineClient) {
          const appLink = obsidianAppNoteLink(settings.obsidianVaultName, noteKey);
          await resolvedLineClient.push(
            buildSkippedNotification({
              filename: target.filename,
              title: expectedTitle,
              appLink,
            }),
          );
        }
      } else {
        const parsed = parseCsv(csvText);
        const weekly = appendCashTotalRow(appendDebitTotalRow(appendTotalRow(parsed)));
        const noteByTitle = new Map(existingNotes.map((note) => [note.title, note]));
        const rows = await rowsWithCumulative(
          weekly,
          expectedTitle,
          existingNotes.map((note) => note.title),
          async (noteTitle) => {
            const note = noteByTitle.get(noteTitle);
            if (!note) return [];
            const md = await obsidian.readMarkdown(note.key);
            return parseMarkdownTable(md);
          },
        );
        const markdown = rowsToMarkdownTable(rows);
        noteKey = await obsidian.createNote({
          folder: settings.householdBudgetFolder,
          title: expectedTitle,
          markdown,
          date: today,
          tags: ["household-budget"],
        });
        rowCount = rows.length;

        if (resolvedLineClient) {
          const appLink = obsidianAppNoteLink(settings.obsidianVaultName, noteKey);
          await resolvedLineClient.push(
            buildSuccessNotification({
              filename: target.filename,
              title: expectedTitle,
              rowCount,
              appLink,
            }),
          );
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? sanitizeErrorMessage(error.message) : String(error);
      console.error(`CSV 取り込み失敗（${target.key} は ${settings.inboxFolderName}/ に保持）: ${msg}`);
      throw error;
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

    results.push({
      bucket: target.bucket,
      sourceKey: target.key,
      processedKey,
      title: expectedTitle,
      noteKey,
      skipped,
      ...(rowCount !== undefined ? { rowCount } : {}),
    });
  }

  return {
    processed: results.length,
    results,
  };
}

/**
 * CSV 取り込み Lambda のエントリポイントハンドラー（S3 Event Notification トリガー）。
 * @param event S3 Lambda イベント
 * @param _context Lambda コンテキスト
 * @returns 実行結果
 */
export async function handler(event: unknown, _context: unknown): Promise<CsvImportRunResult> {
  return runLogged(() => runCsvImport({ event }));
}

export default bunLambdaHandler(handler);
