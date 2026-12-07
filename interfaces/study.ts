import type { ObsidianClient, S3ClientLike } from "./obsidian.ts";
import type { BaseSettings, SecretsClientLike } from "./shared.ts";

export interface StudyRecordSettings extends BaseSettings {
  studyFolder: string;
}

export interface StudyRecordInput {
  date: string;
  hours: number;
}

export interface StudyDailyEntry {
  date: string;
  hours: number;
}

export interface StudyMonthlySummary {
  month: string;
  totalHours: number;
}

export interface StudyRecordResult {
  date: string;
  addedHours: number;
  dayTotalHours: number;
  month: string;
  monthlyTotalHours: number;
  grandTotalHours: number;
  recordKey: string;
  totalKey: string;
}

export interface CreateStudyRecordFetchHandlerOptions {
  env?: NodeJS.ProcessEnv;
  s3Client?: S3ClientLike;
  obsidianClient?: ObsidianClient;
  secretsClient?: SecretsClientLike;
  resolveAuthToken?: () => Promise<string>;
  now?: () => Date;
}
