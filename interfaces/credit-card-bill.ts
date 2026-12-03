import type { S3ClientLike } from "./obsidian.ts";
import type { BaseSettings, SecretsClientLike } from "./shared.ts";

export interface CreditCardBillUploadSettings extends BaseSettings {
  creditCardBillInboxBucketName: string;
  inboxFolderName: string;
}

export interface CreateCreditCardBillUploadFetchHandlerOptions {
  env?: NodeJS.ProcessEnv;
  s3Client?: S3ClientLike;
  secretsClient?: SecretsClientLike;
  resolveAuthToken?: () => Promise<string>;
  now?: () => Date;
}

export interface CreditCardBillImportSettings extends BaseSettings {
  creditCardBillInboxBucketName: string;
  inboxFolderName: string;
  processedFolderName: string;
  creditCardBillFolder: string;
}

export interface CreditCardBillItem {
  date: string;
  merchant: string;
  amount: number;
}

export interface ParsedCreditCardBill {
  billingMonth: string;
  billedAmount?: number;
  usages: CreditCardBillItem[];
  cancellations: CreditCardBillItem[];
  usageTotal: number;
  cancellationTotal: number;
}

export interface CreditCardBillImportFileResult {
  bucket: string;
  sourceKey: string;
  processedKey: string;
  billingMonth: string;
  noteKey: string;
  usageCount: number;
  cancellationCount: number;
  totalAmount: number;
}

export interface CreditCardBillImportRunResult {
  processed: number;
  results: CreditCardBillImportFileResult[];
}
