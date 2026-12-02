import os from "node:os";
import path from "node:path";
import type { LineClient } from "../../interfaces/line.ts";
import type { ObsidianClient } from "../../interfaces/obsidian.ts";
import type { Credentials } from "../../interfaces/shared.ts";
import type { WeeklySettings } from "../../interfaces/weekly.ts";
import { formatWeeklyUsage, getWeeklyUsage } from "../../shared/claude/claude-usage.ts";
import { fetchUsdJpyRate } from "../../shared/claude/fx-rate.ts";
import { resolveLocalAnthropicAuth } from "../../shared/claude/local-credentials.ts";
import {
  DEFAULT_CLAUDE_WEEKLY_MODEL_ID,
  DEFAULT_MCP_DOMAIN_NAME,
  DEFAULT_OBSIDIAN_DAILY_FOLDER,
  DEFAULT_OBSIDIAN_SUMMARY_FOLDER,
  MAX_SUMMARY_TOKENS,
  TOKYO_TIME_ZONE,
  WEEKLY_LOOKBACK_DAYS,
} from "../../shared/const.ts";
import { runLogged } from "../../shared/job.ts";
import { EMPTY_WEEK_MESSAGE, fitLineText } from "../../shared/line/helper.ts";
import { callClaudeMessages, requireNonEmptyText } from "../../shared/llm.ts";
import { callMcpTool, createLocalLineClient, loadMcpServerConfig } from "../../shared/mcp-config.ts";
import { createLocalObsidianClient } from "../../shared/obsidian/local-obsidian.ts";
import { sanitizeErrorMessage } from "../../shared/sanitize-error.ts";
import { settingsFromEnv } from "../../shared/settings.ts";
import { SUMMARY_SYSTEM_PROMPT, wrapSummaryNotes } from "../../shared/summarize/summary-prompt.ts";
import { daysBeforeTokyoDate, tokyoDate } from "../../shared/tokyo-date.ts";

export function createdSinceDate(now: Date = new Date(), timeZone: string = TOKYO_TIME_ZONE): string {
  return daysBeforeTokyoDate(now, WEEKLY_LOOKBACK_DAYS, timeZone);
}

export function weeklySettingsFromEnv(env: NodeJS.ProcessEnv = process.env): WeeklySettings {
  return {
    ...settingsFromEnv(env),
    sourceFolderName: env.OBSIDIAN_DAILY_FOLDER || DEFAULT_OBSIDIAN_DAILY_FOLDER,
    summaryFolderName: env.OBSIDIAN_SUMMARY_FOLDER || DEFAULT_OBSIDIAN_SUMMARY_FOLDER,
  };
}

export interface RunWeeklyLocalResult {
  noteCount: number;
  summaryKey: string | null;
  summaryText: string;
  usageReportSent: boolean;
}

export function resolveLocalVaultPath(vaultName: string, env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env.OBSIDIAN_VAULT_PATH ?? "").trim();
  if (configured) return configured;
  return path.join(os.homedir(), "iCloudDrive", "iCloud~md~obsidian", vaultName);
}

function localCredentialsFromEnv(env: NodeJS.ProcessEnv = process.env): Credentials {
  return {
    anthropicApiKey: (env.ANTHROPIC_API_KEY ?? "").trim(),
    lineChannelAccessToken: (env.LINE_CHANNEL_ACCESS_TOKEN ?? "").trim(),
    lineUserId: (env.LINE_USER_ID ?? "").trim(),
    mcpAuthToken: (env.MCP_AUTH_TOKEN ?? "").trim(),
  };
}

async function resolveUsageConnection({ mcpAuthToken, rootDomain }: { mcpAuthToken?: string; rootDomain: string }) {
  if (mcpAuthToken) {
    return {
      url: `https://usage.${rootDomain}/`,
      headers: { authorization: `Bearer ${mcpAuthToken}` },
    };
  }
  return loadMcpServerConfig("claude-usage");
}

async function resolveWeeklyUsageReport({
  mcpAuthToken,
  rootDomain,
  tableName,
  fetchImpl,
}: {
  mcpAuthToken?: string;
  rootDomain: string;
  tableName?: string;
  fetchImpl: typeof fetch;
}): Promise<string | null> {
  try {
    const usageConn = await resolveUsageConnection({ mcpAuthToken, rootDomain });
    if (usageConn) {
      const rawText = await callMcpTool({
        connection: usageConn,
        toolName: "usage_get_weekly_report",
        args: { includeFxRate: true },
        fetchImpl,
      });
      if (!rawText) return null;
      const payload = JSON.parse(rawText) as { report?: string; item?: unknown };
      return payload.item && payload.report ? payload.report : null;
    }
    if (tableName) {
      const [item, usdJpyRate] = await Promise.all([
        getWeeklyUsage({ tableName }),
        fetchUsdJpyRate({ fetchFn: fetchImpl }),
      ]);
      return item ? formatWeeklyUsage(item, usdJpyRate) : null;
    }
  } catch (error) {
    const msg = error instanceof Error ? sanitizeErrorMessage(error.message) : String(error);
    console.warn(`Claude 利用量レポートの取得をスキップします: ${msg}`);
  }
  return null;
}

/**
 * ローカル `ks-vault` を直接読み書きして週次サマリーを作成・保存し、LINE 通知する。
 */
export async function runWeeklyLocal({
  settings = weeklySettingsFromEnv(),
  credentials = localCredentialsFromEnv(),
  vaultPath = resolveLocalVaultPath(settings.obsidianVaultName),
  obsidian,
  lineClient,
  rootDomain = process.env.MCP_DOMAIN_NAME || DEFAULT_MCP_DOMAIN_NAME,
  tableName = process.env.CLAUDE_USAGE_TABLE_NAME,
  now = new Date(),
  fetchImpl = fetch,
  recordUsage,
  getUsageReport,
}: {
  settings?: WeeklySettings;
  credentials?: Credentials;
  vaultPath?: string;
  obsidian?: ObsidianClient;
  lineClient?: LineClient;
  rootDomain?: string;
  tableName?: string;
  now?: Date;
  fetchImpl?: typeof fetch;
  recordUsage?: Parameters<typeof callClaudeMessages>[0]["recordUsage"];
  getUsageReport?: () => Promise<string | null>;
} = {}): Promise<RunWeeklyLocalResult> {
  const localObsidian = obsidian ?? createLocalObsidianClient({ vaultPath });
  const line =
    lineClient ??
    (await createLocalLineClient({
      channelAccessToken: credentials.lineChannelAccessToken,
      userId: credentials.lineUserId,
      fetchImpl,
    }));

  const since = createdSinceDate(now);
  const today = tokyoDate(now);
  const notes = await localObsidian.listNotes({
    folder: settings.sourceFolderName,
    createdDateGte: since,
  });

  if (notes.length === 0) {
    await line.push(EMPTY_WEEK_MESSAGE);
    return {
      noteCount: 0,
      summaryKey: null,
      summaryText: EMPTY_WEEK_MESSAGE,
      usageReportSent: false,
    };
  }

  const sections: string[] = [];
  for (const note of notes) {
    const body = (await localObsidian.readMarkdown(note.key)).trim();
    if (!body) continue;
    sections.push(`## ${note.title}\n\n${body}`);
  }

  if (sections.length === 0) {
    await line.push(EMPTY_WEEK_MESSAGE);
    return {
      noteCount: 0,
      summaryKey: null,
      summaryText: EMPTY_WEEK_MESSAGE,
      usageReportSent: false,
    };
  }

  const auth = await resolveLocalAnthropicAuth({
    apiKey: credentials.anthropicApiKey,
    fetchImpl,
  });

  const rawSummary = await callClaudeMessages({
    auth,
    wif: settings.anthropicWif,
    modelId: process.env.CLAUDE_MODEL_ID || DEFAULT_CLAUDE_WEEKLY_MODEL_ID,
    maxTokens: MAX_SUMMARY_TOKENS,
    system: SUMMARY_SYSTEM_PROMPT,
    messages: [{ role: "user", content: wrapSummaryNotes(sections.join("\n\n---\n\n")) }],
    functionName: "weekly",
    errorPrefix: "Claude local weekly summary failed",
    fetchImpl,
    ...(recordUsage ? { recordUsage } : {}),
  });
  const summaryText = requireNonEmptyText(rawSummary, "Claude local weekly summary returned empty response");

  const summaryKey = await localObsidian.createNote({
    folder: settings.summaryFolderName,
    title: `週次まとめ ${today}`,
    markdown: summaryText,
    date: today,
    tags: ["weekly-summary"],
  });

  await line.push(fitLineText(summaryText));

  const usageReport = getUsageReport
    ? await getUsageReport()
    : await resolveWeeklyUsageReport({
        mcpAuthToken: credentials.mcpAuthToken,
        rootDomain,
        tableName,
        fetchImpl,
      });

  let usageReportSent = false;
  if (usageReport) {
    await line.push(fitLineText(usageReport));
    usageReportSent = true;
  }

  return {
    noteCount: sections.length,
    summaryKey,
    summaryText,
    usageReportSent,
  };
}

if (import.meta.main) {
  runLogged(() => runWeeklyLocal()).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
