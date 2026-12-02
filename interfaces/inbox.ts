import type { S3ClientLike } from "./obsidian.ts";
import type { BaseSettings, SecretsClientLike } from "./shared.ts";

export interface ProcessInboxSummary {
  processed: number;
  failed: number;
  skipped: number;
  deferred: number;
  folderLookup?: string;
}

export interface NotesUploadSettings extends BaseSettings {
  notesInboxBucketName: string;
  inboxFolderName: string;
}

export interface NotesInboxSettings extends BaseSettings {
  notesInboxBucketName: string;
  inboxFolderName: string;
  processedFolderName: string;
}

export interface CreateNotesUploadFetchHandlerOptions {
  env?: NodeJS.ProcessEnv;
  s3Client?: S3ClientLike;
  secretsClient?: SecretsClientLike;
  resolveAuthToken?: () => Promise<string>;
  now?: () => Date;
}
