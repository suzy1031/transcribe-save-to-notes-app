import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type {
  CreditCardBillImportFileResult,
  CreditCardBillImportRunResult,
  CreditCardBillImportSettings,
} from "../../interfaces/credit-card-bill.ts";
import type { S3ClientLike } from "../../interfaces/obsidian.ts";
import type { Credentials } from "../../interfaces/shared.ts";
import { bunLambdaHandler } from "../../shared/bun-handler.ts";
import {
  DEFAULT_CREDIT_CARD_BILL_INBOX_FOLDER,
  DEFAULT_CREDIT_CARD_BILL_PROCESSED_FOLDER,
  DEFAULT_MCP_DOMAIN_NAME,
  DEFAULT_OBSIDIAN_CREDIT_CARD_BILL_FOLDER,
  MAX_CREDIT_CARD_BILL_TOKENS,
  MAX_PDF_UPLOAD_BYTES,
  PDF_CONTENT_TYPE,
} from "../../shared/const.ts";
import { buildCreditCardBillUserPrompt, CREDIT_CARD_BILL_SYSTEM_PROMPT } from "../../shared/credit-card-bill/prompt.ts";
import { runLogged } from "../../shared/job.ts";
import { buildMcpServerDefinitions, callClaudeMessages, resolveAnthropicAuth } from "../../shared/llm.ts";
import { encodeS3CopySource, extractS3EventTargets, type S3EventTarget } from "../../shared/s3-event.ts";
import { sanitizeErrorMessage } from "../../shared/sanitize-error.ts";
import { loadCredentials, requireMcpAuthToken, settingsFromEnv } from "../../shared/settings.ts";
import { tokyoDate } from "../../shared/tokyo-date.ts";

/**
 * 環境変数からクレジットカード明細 PDF 取り込み用の設定を構築する。
 * @param env 環境変数オブジェクト（デフォルトは `process.env`）
 * @returns クレジットカード明細 PDF 取り込み設定
 */
export function creditCardBillImportSettingsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): CreditCardBillImportSettings {
  return {
    ...settingsFromEnv(env),
    creditCardBillInboxBucketName: (env.CREDIT_CARD_BILL_INBOX_BUCKET_NAME ?? "").trim(),
    inboxFolderName: (env.CREDIT_CARD_BILL_INBOX_FOLDER_NAME ?? "").trim() || DEFAULT_CREDIT_CARD_BILL_INBOX_FOLDER,
    processedFolderName:
      (env.CREDIT_CARD_BILL_PROCESSED_FOLDER_NAME ?? "").trim() || DEFAULT_CREDIT_CARD_BILL_PROCESSED_FOLDER,
    creditCardBillFolder: env.OBSIDIAN_CREDIT_CARD_BILL_FOLDER || DEFAULT_OBSIDIAN_CREDIT_CARD_BILL_FOLDER,
  };
}

/**
 * S3 イベントから対象プレフィックス配下の `.pdf` レコードを抽出する。
 * @param event Lambda イベント
 * @param inboxFolderName 受信フォルダプレフィックス（例: `credit_card_bill_inbox`）
 * @returns 処理対象 S3 オブジェクト一覧
 */
export function extractCreditCardBillS3Targets(event: unknown, inboxFolderName: string): S3EventTarget[] {
  return extractS3EventTargets(event, inboxFolderName || DEFAULT_CREDIT_CARD_BILL_INBOX_FOLDER, [".pdf"]);
}

export async function runCreditCardBillImportWithMcp({
  event,
  settings = creditCardBillImportSettingsFromEnv(),
  credentials,
  s3Client,
  rootDomain = process.env.MCP_DOMAIN_NAME || DEFAULT_MCP_DOMAIN_NAME,
  now = new Date(),
  fetchImpl = fetch,
  recordUsage,
  maxPdfBytes = MAX_PDF_UPLOAD_BYTES,
}: {
  event?: unknown;
  settings?: CreditCardBillImportSettings;
  credentials?: Credentials;
  s3Client?: S3ClientLike;
  rootDomain?: string;
  now?: Date;
  fetchImpl?: typeof fetch;
  recordUsage?: Parameters<typeof callClaudeMessages>[0]["recordUsage"];
  maxPdfBytes?: number;
} = {}): Promise<CreditCardBillImportRunResult> {
  const targets = extractCreditCardBillS3Targets(event, settings.inboxFolderName);
  if (targets.length === 0) {
    console.log("S3 イベントに対象 PDF レコードがないため終了します");
    return { processed: 0, results: [] };
  }

  const creds =
    credentials ?? (await loadCredentials(settings, new SecretsManagerClient({ region: settings.bedrockRegion })));
  const mcpAuthToken = requireMcpAuthToken(creds);
  const client = s3Client ?? new S3Client({ region: settings.bedrockRegion });
  const today = tokyoDate(now);
  const cleanProcessed =
    settings.processedFolderName.replace(/^\/+|\/+$/g, "") || DEFAULT_CREDIT_CARD_BILL_PROCESSED_FOLDER;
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

  const results: CreditCardBillImportFileResult[] = [];

  for (const target of targets) {
    const getOutput = await client.send(
      new GetObjectCommand({
        Bucket: target.bucket,
        Key: target.key,
      }),
    );
    const bytes = getOutput?.Body ? await getOutput.Body.transformToByteArray() : new Uint8Array(0);
    if (bytes.byteLength === 0) {
      console.log(`空の PDF ファイルのためスキップします: s3://${target.bucket}/${target.key}`);
      continue;
    }
    if (bytes.byteLength > maxPdfBytes) {
      console.error(`サイズ上限超過のためスキップします: s3://${target.bucket}/${target.key}`);
      continue;
    }

    const userPrompt = buildCreditCardBillUserPrompt({
      filename: target.filename,
      creditCardBillFolder: settings.creditCardBillFolder,
      today,
    });

    let responseText: string;
    try {
      responseText = await callClaudeMessages({
        auth,
        modelId: settings.claudeModelId,
        maxTokens: MAX_CREDIT_CARD_BILL_TOKENS,
        system: CREDIT_CARD_BILL_SYSTEM_PROMPT,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "document",
                source: {
                  type: "base64",
                  media_type: PDF_CONTENT_TYPE,
                  data: Buffer.from(bytes).toString("base64"),
                },
              },
              { type: "text", text: userPrompt },
            ],
          },
        ],
        mcpServers,
        functionName: "index",
        errorPrefix: "Claude MCP credit card bill import failed",
        fetchImpl,
        ...(recordUsage ? { recordUsage } : {}),
      });
    } catch (error) {
      const msg = error instanceof Error ? sanitizeErrorMessage(error.message) : String(error);
      console.error(
        `クレジットカード明細 PDF 取り込み失敗（${target.key} は ${settings.inboxFolderName}/ に保持）: ${msg}`,
      );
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
 * クレジットカード明細 PDF 取り込み Lambda のエントリポイントハンドラー（S3 Event Notification トリガー）。
 * @param event S3 Lambda イベント
 * @param _context Lambda コンテキスト
 * @returns 実行結果
 */
export async function handler(event: unknown, _context: unknown): Promise<CreditCardBillImportRunResult> {
  return runLogged(() => runCreditCardBillImportWithMcp({ event }));
}

export default bunLambdaHandler(handler);
