import { S3Client } from "@aws-sdk/client-s3";
import type { ObsidianClient } from "../../interfaces/obsidian.ts";
import type {
  CreateStudyRecordFetchHandlerOptions,
  StudyMonthlySummary,
  StudyRecordInput,
  StudyRecordResult,
  StudyRecordSettings,
} from "../../interfaces/study.ts";
import { loadMcpAuthToken } from "../../mcp/http.ts";
import { isRecord, verifyBearerToken } from "../../mcp/jsonrpc.ts";
import { DEFAULT_OBSIDIAN_STUDY_RECORD_FOLDER, STUDY_TOTAL_NOTE_TITLE } from "../../shared/const.ts";
import { buildNoteKey } from "../../shared/obsidian/helper.ts";
import { createObsidianClient } from "../../shared/obsidian/obsidian.ts";
import { sanitizeErrorMessage } from "../../shared/sanitize-error.ts";
import { settingsFromEnv } from "../../shared/settings.ts";
import {
  addStudyDailyEntry,
  buildMonthlyRecordTitle,
  formatMonthlyStudyMarkdown,
  formatStudyHours,
  formatTotalStudyMarkdown,
  parseMonthlyRecordMonthFromTitle,
  parseMonthlyStudyTable,
  parseStudyRecordInput,
  parseTotalStudyTable,
  roundStudyHours,
  sumStudyHours,
} from "../../shared/study/record.ts";
import { tokyoDate } from "../../shared/tokyo-date.ts";

/**
 * 環境変数から勉強時間記録 Lambda 用の設定を構築する。
 */
export function studyRecordSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): StudyRecordSettings {
  return {
    ...settingsFromEnv(env),
    studyFolder: (env.OBSIDIAN_STUDY_FOLDER ?? "").trim() || DEFAULT_OBSIDIAN_STUDY_RECORD_FOLDER,
  };
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return err.name === "NoSuchKey" || err.Code === "NoSuchKey" || err.$metadata?.httpStatusCode === 404;
}

interface NormalizedJsonRequest {
  method: string;
  headers: Record<string, string>;
  bodyText: string;
}

function normalizeHeaderMap(headers: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") {
      result[key.toLowerCase()] = value;
    }
  }
  return result;
}

function headersFromRequest(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key.toLowerCase()] = value;
  });
  return result;
}

function extractFromAwsEventWrapper(
  parsed: unknown,
  fallbackMethod: string,
  fallbackHeaders?: Record<string, string>,
): NormalizedJsonRequest | null {
  if (!isRecord(parsed) || typeof parsed.body !== "string") {
    return null;
  }
  const eventHeaders = isRecord(parsed.headers) ? normalizeHeaderMap(parsed.headers) : (fallbackHeaders ?? {});
  const requestContext = isRecord(parsed.requestContext) ? parsed.requestContext : undefined;
  const httpContext = requestContext && isRecord(requestContext.http) ? requestContext.http : undefined;
  const eventMethod =
    (httpContext && typeof httpContext.method === "string" && httpContext.method) ||
    (typeof parsed.httpMethod === "string" && parsed.httpMethod) ||
    fallbackMethod;
  const bodyText = parsed.isBase64Encoded === true ? Buffer.from(parsed.body, "base64").toString("utf8") : parsed.body;
  return {
    method: eventMethod,
    headers: eventHeaders,
    bodyText,
  };
}

async function normalizeJsonRequest(request: Request): Promise<NormalizedJsonRequest> {
  const directHeaders = headersFromRequest(request.headers);

  const awsEvent = (request as Request & { aws?: unknown }).aws;
  const fromAwsProp = extractFromAwsEventWrapper(awsEvent, request.method, directHeaders);
  if (fromAwsProp) {
    return fromAwsProp;
  }

  const rawText = await request.text();
  if (!directHeaders.authorization && rawText.trimStart().startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(rawText);
      const fromJsonBody = extractFromAwsEventWrapper(parsed, request.method);
      if (fromJsonBody) {
        return fromJsonBody;
      }
    } catch {
      // 通常ボディとして後段の JSON パースで処理する
    }
  }

  return {
    method: request.method,
    headers: directHeaders,
    bodyText: rawText,
  };
}

/**
 * 勉強時間を月次ノート (`YYYY-MM-rec.md`) へ加算保存し、全月次ノートから累計ノート (`total.md`) を再計算して保存する。
 */
export async function recordStudyTime({
  input,
  settings,
  obsidian,
  now = new Date(),
}: {
  input: StudyRecordInput;
  settings: Pick<StudyRecordSettings, "studyFolder">;
  obsidian: ObsidianClient;
  now?: Date;
}): Promise<StudyRecordResult> {
  const today = tokyoDate(now);
  const month = input.date.slice(0, 7);
  const recordTitle = buildMonthlyRecordTitle(month);
  const recordKey = buildNoteKey(settings.studyFolder, recordTitle);

  let existingMarkdown = "";
  try {
    existingMarkdown = await obsidian.readMarkdown(recordKey);
  } catch (error) {
    if (!isNotFoundError(error)) {
      throw error;
    }
  }

  const existingEntries = parseMonthlyStudyTable(existingMarkdown);
  const { entries: updatedEntries, dayTotalHours } = addStudyDailyEntry(existingEntries, input);
  const monthlyTotalHours = sumStudyHours(updatedEntries);
  const monthlyMarkdown = formatMonthlyStudyMarkdown({ month, entries: updatedEntries });

  const savedRecordKey = await obsidian.createNote({
    folder: settings.studyFolder,
    title: recordTitle,
    markdown: monthlyMarkdown,
    date: today,
    tags: ["study"],
  });

  const totalKey = buildNoteKey(settings.studyFolder, STUDY_TOTAL_NOTE_TITLE);
  let existingTotalMarkdown = "";
  try {
    existingTotalMarkdown = await obsidian.readMarkdown(totalKey);
  } catch (error) {
    if (!isNotFoundError(error)) {
      throw error;
    }
  }

  const monthlyTotals = new Map<string, number>();
  // total.md にのみ記録されている過去月（YYYY-MM-rec.md 未作成）を保持する
  for (const item of parseTotalStudyTable(existingTotalMarkdown)) {
    monthlyTotals.set(item.month, item.totalHours);
  }

  const listedNotes = await obsidian.listNotes({ folder: settings.studyFolder });
  for (const note of listedNotes) {
    const noteMonth = parseMonthlyRecordMonthFromTitle(note.title);
    if (!noteMonth || noteMonth === month) continue;
    const noteMarkdown = await obsidian.readMarkdown(note.key);
    const noteEntries = parseMonthlyStudyTable(noteMarkdown);
    monthlyTotals.set(noteMonth, sumStudyHours(noteEntries));
  }
  monthlyTotals.set(month, monthlyTotalHours);

  const summaries: StudyMonthlySummary[] = [...monthlyTotals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([m, totalHours]) => ({ month: m, totalHours }));

  const grandTotalHours = roundStudyHours(summaries.reduce((sum, item) => sum + item.totalHours, 0));
  const totalMarkdown = formatTotalStudyMarkdown(summaries);
  const savedTotalKey = await obsidian.createNote({
    folder: settings.studyFolder,
    title: STUDY_TOTAL_NOTE_TITLE,
    markdown: totalMarkdown,
    date: today,
    tags: ["study"],
  });

  return {
    date: input.date,
    addedHours: input.hours,
    dayTotalHours,
    month,
    monthlyTotalHours,
    grandTotalHours,
    recordKey: savedRecordKey,
    totalKey: savedTotalKey,
  };
}

/**
 * iOS ショートカット等から勉強時間を受け取り、Obsidian S3 Vault の `02_study/00_record/YYYY-MM-rec.md` と
 * `02_study/00_record/total.md` を更新して結果を返す HTTP / Lambda Fetch ハンドラーを生成する。
 */
export function createStudyRecordFetchHandler({
  env = process.env,
  s3Client,
  obsidianClient,
  secretsClient,
  resolveAuthToken,
  now = () => new Date(),
}: CreateStudyRecordFetchHandlerOptions = {}): { fetch(request: Request): Promise<Response> } {
  let cachedTokenPromise: Promise<string> | undefined;
  let cachedS3Client = s3Client;

  function getExpectedToken(): Promise<string> {
    if (resolveAuthToken) return resolveAuthToken();
    if (!cachedTokenPromise) {
      cachedTokenPromise = loadMcpAuthToken({ env, secretsClient });
    }
    return cachedTokenPromise;
  }

  function getObsidianClient(settings: StudyRecordSettings): ObsidianClient {
    if (obsidianClient) return obsidianClient;
    if (!cachedS3Client) {
      cachedS3Client = new S3Client({ region: settings.bedrockRegion });
    }
    return createObsidianClient({
      bucketName: settings.notesBucketName,
      region: settings.bedrockRegion,
      s3Client: cachedS3Client,
    });
  }

  return {
    async fetch(request: Request): Promise<Response> {
      const normalized = await normalizeJsonRequest(request);

      if (normalized.method.toUpperCase() !== "POST") {
        return Response.json({ error: "Method Not Allowed: use POST" }, { status: 405 });
      }

      const expectedToken = await getExpectedToken();
      if (!verifyBearerToken(normalized.headers.authorization, expectedToken)) {
        return Response.json({ error: "Unauthorized: invalid or missing Bearer token" }, { status: 401 });
      }

      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(normalized.bodyText);
      } catch {
        return Response.json({ error: "Invalid JSON body" }, { status: 400 });
      }

      if (!isRecord(parsedBody)) {
        return Response.json({ error: "JSON body must be an object with 'date' and 'hours'" }, { status: 400 });
      }

      let input: StudyRecordInput;
      try {
        input = parseStudyRecordInput({ date: parsedBody.date, hours: parsedBody.hours });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Invalid study record input";
        return Response.json({ error: message }, { status: 400 });
      }

      const settings = studyRecordSettingsFromEnv(env);
      if (!obsidianClient && !settings.notesBucketName) {
        return Response.json({ error: "NOTES_BUCKET_NAME is required" }, { status: 500 });
      }

      try {
        const result = await recordStudyTime({
          input,
          settings,
          obsidian: getObsidianClient(settings),
          now: now(),
        });

        const message = `${result.date}: +${formatStudyHours(result.addedHours)}h（当日 ${formatStudyHours(result.dayTotalHours)}h / ${result.month}合計 ${formatStudyHours(result.monthlyTotalHours)}h / 累計 ${formatStudyHours(result.grandTotalHours)}h）`;

        return Response.json(
          {
            status: "saved",
            ...result,
            message,
          },
          { status: 200 },
        );
      } catch (error) {
        const message = error instanceof Error ? sanitizeErrorMessage(error.message) : "Failed to record study time";
        return Response.json({ error: message }, { status: 500 });
      }
    },
  };
}

export default createStudyRecordFetchHandler();
