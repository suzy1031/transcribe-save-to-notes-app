import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type { CsvImportSettings, S3EventLike } from "../../interfaces/csv.ts";
import type { S3ClientLike } from "../../interfaces/obsidian.ts";
import type { Credentials } from "../../interfaces/shared.ts";
import { bunLambdaHandler } from "../../shared/bun-handler.ts";
import {
  ALL_NOTES_SINCE,
  DEFAULT_CLAUDE_WEEKLY_MODEL_ID,
  DEFAULT_CSV_INBOX_FOLDER,
  DEFAULT_CSV_PROCESSED_FOLDER,
  DEFAULT_MCP_DOMAIN_NAME,
  DEFAULT_OBSIDIAN_HOUSEHOLD_BUDGET_FOLDER,
  MAX_SUMMARY_TOKENS,
} from "../../shared/const.ts";
import { runLogged } from "../../shared/job.ts";
import { buildMcpServerDefinitions, callClaudeMessages } from "../../shared/llm.ts";
import { sanitizeErrorMessage } from "../../shared/sanitize-error.ts";
import { loadCredentials, requireMcpAuthToken, settingsFromEnv } from "../../shared/settings.ts";
import { tokyoDate } from "../../shared/tokyo-date.ts";

export interface CsvS3Target {
  bucket: string;
  key: string;
  filename: string;
}

export interface CsvImportFileResult {
  bucket: string;
  sourceKey: string;
  processedKey: string;
  responseText: string;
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
 * S3 Event Notification の URL エンコード済みオブジェクトキー（スペースは `+`）を復元する。
 * @param rawKey S3 イベントの `object.key`
 * @returns デコード済みキー
 */
export function decodeS3ObjectKey(rawKey: string): string {
  try {
    return decodeURIComponent(rawKey.replace(/\+/g, " "));
  } catch {
    return rawKey;
  }
}

/**
 * S3 `CopyObjectCommand` の `CopySource` 向けにバケット名とキーを URL エンコードする。
 * @param bucket S3 バケット名
 * @param key S3 オブジェクトキー
 * @returns エンコード済み `CopySource` 文字列
 */
export function encodeS3CopySource(bucket: string, key: string): string {
  return `${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * S3 イベントから対象プレフィックス配下の `.csv` レコードを抽出する。
 * @param event Lambda イベント
 * @param inboxFolderName 受信フォルダプレフィックス（例: `csv_inbox`）
 * @returns 処理対象 S3 オブジェクト一覧
 */
export function extractCsvS3Targets(event: unknown, inboxFolderName: string): CsvS3Target[] {
  const s3Event = event as S3EventLike | undefined;
  if (!s3Event || !Array.isArray(s3Event.Records)) return [];

  const cleanInbox = inboxFolderName.replace(/^\/+|\/+$/g, "") || DEFAULT_CSV_INBOX_FOLDER;
  const prefix = `${cleanInbox}/`;
  const targets: CsvS3Target[] = [];

  for (const record of s3Event.Records) {
    const bucket = record?.s3?.bucket?.name?.trim();
    const rawKey = record?.s3?.object?.key;
    if (!bucket || !rawKey) continue;

    const key = decodeS3ObjectKey(rawKey);
    if (!key.startsWith(prefix)) continue;
    if (!/\.csv$/i.test(key)) continue;

    const filename = key.slice(prefix.length);
    if (!filename || filename.includes("/")) continue;

    targets.push({ bucket, key, filename });
  }
  return targets;
}

export async function runCsvImportWithMcp({
  event,
  settings = csvImportSettingsFromEnv(),
  credentials,
  s3Client,
  rootDomain = process.env.MCP_DOMAIN_NAME || DEFAULT_MCP_DOMAIN_NAME,
  now = new Date(),
  fetchImpl = fetch,
  recordUsage,
}: {
  event?: unknown;
  settings?: CsvImportSettings;
  credentials?: Credentials;
  s3Client?: S3ClientLike;
  rootDomain?: string;
  now?: Date;
  fetchImpl?: typeof fetch;
  recordUsage?: Parameters<typeof callClaudeMessages>[0]["recordUsage"];
} = {}): Promise<CsvImportRunResult> {
  const targets = extractCsvS3Targets(event, settings.inboxFolderName);
  if (targets.length === 0) {
    console.log("S3 イベントに対象 CSV レコードがないため終了します");
    return { processed: 0, results: [] };
  }

  const creds =
    credentials ?? (await loadCredentials(settings, new SecretsManagerClient({ region: settings.bedrockRegion })));
  const mcpAuthToken = requireMcpAuthToken(creds);
  const client = s3Client ?? new S3Client({ region: settings.bedrockRegion });
  const today = tokyoDate(now);
  const cleanProcessed = settings.processedFolderName.replace(/^\/+|\/+$/g, "") || DEFAULT_CSV_PROCESSED_FOLDER;
  const mcpServers = buildMcpServerDefinitions({
    domains: ["csv", "obsidian", "line"],
    authToken: mcpAuthToken,
    rootDomain,
  });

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
    const userPrompt = [
      `今日は ${today} です。S3 から取得した家計簿 CSV ファイル「${target.filename}」を取り込んで Obsidian の "${settings.householdBudgetFolder}" フォルダへ保存し、LINE 通知してください。`,
      `1. obsidian_list_notes（folder="${settings.householdBudgetFolder}", createdDateGte="${ALL_NOTES_SINCE}"）で既存ノート一覧を取得してください。`,
      `2. タイトル "${expectedTitle}" の同名ノートが既にあればスキップし、その旨を line_send_notification で通知して終了してください。`,
      `3. 同名ノートが無い場合、月次累計計算に必要な同月の過去ノートがあれば obsidian_read_note で読み取り、household_format_csv_to_markdown で Markdown テーブルを生成してください。`,
      `4. 生成した Markdown を obsidian_create_note（folder="${settings.householdBudgetFolder}", title="${expectedTitle}", date="${today}", tags=["household-budget"]）で保存してください。`,
      `5. 結果と appLink を line_send_notification で送信してください。`,
      "",
      "--- CSV ファイル名 ---",
      target.filename,
      "--- CSV 内容 (UTF-8) ---",
      csvText,
    ].join("\n");

    let responseText: string;
    try {
      responseText = await callClaudeMessages({
        apiKey: creds.anthropicApiKey,
        wif: settings.anthropicWif,
        modelId: process.env.CLAUDE_MODEL_ID || DEFAULT_CLAUDE_WEEKLY_MODEL_ID,
        maxTokens: MAX_SUMMARY_TOKENS,
        system:
          "あなたは家計簿 CSV 取り込みの実行担当です。指示された手順どおりに MCP ツールを呼び出して処理してください。",
        messages: [{ role: "user", content: userPrompt }],
        mcpServers,
        functionName: "index",
        errorPrefix: "Claude MCP csv import failed",
        fetchImpl,
        ...(recordUsage ? { recordUsage } : {}),
      });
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
      responseText,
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
  return runLogged(() => runCsvImportWithMcp({ event }));
}

export default bunLambdaHandler(handler);
