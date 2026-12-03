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

export interface CreditCardBillImportFileResult {
  bucket: string;
  sourceKey: string;
  processedKey: string;
  responseText: string;
}

export interface CreditCardBillImportRunResult {
  processed: number;
  results: CreditCardBillImportFileResult[];
}
