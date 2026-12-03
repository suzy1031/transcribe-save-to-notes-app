import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type {
  CreditCardBillImportFileResult,
  CreditCardBillImportRunResult,
  CreditCardBillImportSettings,
} from "../../interfaces/credit-card-bill.ts";
import type { LineClient } from "../../interfaces/line.ts";
import type { ObsidianClient, S3ClientLike } from "../../interfaces/obsidian.ts";
import type { Credentials } from "../../interfaces/shared.ts";
import { bunLambdaHandler } from "../../shared/bun-handler.ts";
import {
  DEFAULT_CREDIT_CARD_BILL_INBOX_FOLDER,
  DEFAULT_CREDIT_CARD_BILL_PROCESSED_FOLDER,
  DEFAULT_OBSIDIAN_CREDIT_CARD_BILL_FOLDER,
  MAX_PDF_UPLOAD_BYTES,
} from "../../shared/const.ts";
import { formatCreditCardBillMarkdown, parseCreditCardBillPdf } from "../../shared/credit-card-bill/parser.ts";
import { runLogged } from "../../shared/job.ts";
import { createLineClient } from "../../shared/line/line.ts";
import { obsidianAppNoteLink } from "../../shared/obsidian/helper.ts";
import { createObsidianClient } from "../../shared/obsidian/obsidian.ts";
import { encodeS3CopySource, extractS3EventTargets, type S3EventTarget } from "../../shared/s3-event.ts";
import { sanitizeErrorMessage } from "../../shared/sanitize-error.ts";
import { loadCredentials, settingsFromEnv } from "../../shared/settings.ts";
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

function buildLineNotificationMessage({
  billingMonth,
  usageCount,
  cancellationCount,
  totalAmount,
  appLink,
}: {
  billingMonth: string;
  usageCount: number;
  cancellationCount: number;
  totalAmount: number;
  appLink: string;
}): string {
  const countPart =
    cancellationCount > 0 ? `明細 ${usageCount}件 / キャンセル ${cancellationCount}件` : `明細 ${usageCount}件`;
  const lines = [
    `クレジットカード明細 ${billingMonth} を保存しました`,
    `${countPart} / ご請求金額: ${totalAmount.toLocaleString("en-US")}円`,
  ];
  if (appLink) {
    lines.push(appLink);
  }
  return lines.join("\n");
}

export async function runCreditCardBillImport({
  event,
  settings = creditCardBillImportSettingsFromEnv(),
  credentials,
  s3Client,
  obsidianClient,
  lineClient,
  now = new Date(),
  fetchImpl = fetch,
  maxPdfBytes = MAX_PDF_UPLOAD_BYTES,
}: {
  event?: unknown;
  settings?: CreditCardBillImportSettings;
  credentials?: Credentials;
  s3Client?: S3ClientLike;
  obsidianClient?: ObsidianClient;
  lineClient?: LineClient;
  now?: Date;
  fetchImpl?: typeof fetch;
  maxPdfBytes?: number;
} = {}): Promise<CreditCardBillImportRunResult> {
  const targets = extractCreditCardBillS3Targets(event, settings.inboxFolderName);
  if (targets.length === 0) {
    console.log("S3 イベントに対象 PDF レコードがないため終了します");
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
  const cleanProcessed =
    settings.processedFolderName.replace(/^\/+|\/+$/g, "") || DEFAULT_CREDIT_CARD_BILL_PROCESSED_FOLDER;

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

    let noteKey: string;
    let billingMonth: string;
    let usageCount: number;
    let cancellationCount: number;
    let totalAmount: number;
    try {
      const parsed = parseCreditCardBillPdf(bytes, target.filename);
      const markdown = formatCreditCardBillMarkdown(parsed);
      noteKey = await obsidian.createNote({
        folder: settings.creditCardBillFolder,
        title: parsed.billingMonth,
        markdown,
        date: today,
        tags: ["credit-card-bill"],
      });
      billingMonth = parsed.billingMonth;
      usageCount = parsed.usages.length;
      cancellationCount = parsed.cancellations.length;
      totalAmount = parsed.billedAmount ?? parsed.usageTotal - parsed.cancellationTotal;

      if (resolvedLineClient) {
        const appLink = obsidianAppNoteLink(settings.obsidianVaultName, noteKey);
        await resolvedLineClient.push(
          buildLineNotificationMessage({
            billingMonth,
            usageCount,
            cancellationCount,
            totalAmount,
            appLink,
          }),
        );
      }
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
      billingMonth,
      noteKey,
      usageCount,
      cancellationCount,
      totalAmount,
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
  return runLogged(() => runCreditCardBillImport({ event }));
}

export default bunLambdaHandler(handler);
