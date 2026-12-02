import type { S3ClientLike } from "./obsidian.ts";
import type { BaseSettings, SecretsClientLike } from "./shared.ts";

export interface FileLike {
  name?: string;
  mimeType?: string;
}

export interface CsvImportSettings extends BaseSettings {
  inboxFolderName: string;
  processedFolderName: string;
  householdBudgetFolder: string;
}

export interface CsvUploadSettings extends BaseSettings {
  csvInboxBucketName: string;
  inboxFolderName: string;
}

export interface CreateCsvUploadFetchHandlerOptions {
  env?: NodeJS.ProcessEnv;
  s3Client?: S3ClientLike;
  secretsClient?: SecretsClientLike;
  resolveAuthToken?: () => Promise<string>;
  now?: () => Date;
}

export interface MonthSums {
  total: number;
  debit: number;
  cash: number;
}
