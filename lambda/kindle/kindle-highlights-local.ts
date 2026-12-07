import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  KindleHighlightItem,
  KindleHighlightsLocalSettings,
  KindleHighlightsState,
  RunKindleHighlightsLocalResult,
} from "../../interfaces/kindle.ts";
import type { LineClient } from "../../interfaces/line.ts";
import type { ObsidianClient } from "../../interfaces/obsidian.ts";
import type { Credentials } from "../../interfaces/shared.ts";
import {
  ALL_NOTES_SINCE,
  DEFAULT_KINDLE_HIGHLIGHTS_PER_RUN,
  DEFAULT_KINDLE_HIGHLIGHTS_STATE_FILE,
  DEFAULT_OBSIDIAN_KINDLE_FOLDER,
} from "../../shared/const.ts";
import { runLogged } from "../../shared/job.ts";
import {
  extractKindleHighlights,
  formatKindleHighlightsLineMessage,
  selectRandomHighlights,
} from "../../shared/kindle/highlights.ts";
import { createLocalLineClient } from "../../shared/mcp-config.ts";
import { createLocalObsidianClient } from "../../shared/obsidian/local-obsidian.ts";
import { settingsFromEnv } from "../../shared/settings.ts";
import { resolveLocalVaultPath } from "../weekly/weekly-local.ts";

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt((raw ?? "").trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function kindleHighlightsLocalSettingsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): KindleHighlightsLocalSettings {
  return {
    ...settingsFromEnv(env),
    kindleFolderName: env.OBSIDIAN_KINDLE_FOLDER || DEFAULT_OBSIDIAN_KINDLE_FOLDER,
    maxHighlightsPerRun: parsePositiveInt(env.KINDLE_HIGHLIGHTS_PER_RUN, DEFAULT_KINDLE_HIGHLIGHTS_PER_RUN),
    stateFileName: (env.KINDLE_HIGHLIGHTS_STATE_FILE ?? "").trim() || DEFAULT_KINDLE_HIGHLIGHTS_STATE_FILE,
  };
}

function localCredentialsFromEnv(env: NodeJS.ProcessEnv = process.env): Credentials {
  return {
    lineChannelAccessToken: (env.LINE_CHANNEL_ACCESS_TOKEN ?? "").trim(),
    lineUserId: (env.LINE_USER_ID ?? "").trim(),
  };
}

function isEnoentError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: string }).code === "ENOENT");
}

function resolveStateFilePath(vaultPath: string, folderName: string, stateFileName: string): string {
  const cleanFolder = folderName.trim().replace(/^\/+|\/+$/g, "");
  return cleanFolder ? path.join(vaultPath, cleanFolder, stateFileName) : path.join(vaultPath, stateFileName);
}

async function readStateFile(stateFilePath: string): Promise<KindleHighlightsState> {
  try {
    const raw = await readFile(stateFilePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<KindleHighlightsState>;
    return {
      notifiedIds: Array.isArray(parsed.notifiedIds)
        ? parsed.notifiedIds.filter((id): id is string => typeof id === "string")
        : [],
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
      cycleCount: typeof parsed.cycleCount === "number" && parsed.cycleCount >= 1 ? parsed.cycleCount : 1,
    };
  } catch (error) {
    if (isEnoentError(error)) {
      return { notifiedIds: [], updatedAt: "", cycleCount: 1 };
    }
    throw error;
  }
}

async function writeStateFile(stateFilePath: string, state: KindleHighlightsState): Promise<void> {
  await mkdir(path.dirname(stateFilePath), { recursive: true });
  await writeFile(stateFilePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

/**
 * ローカル `ks-vault/kindle` から未通知の Kindle ハイライトをランダムに 3 件抽出し、
 * Obsidian ディープリンク付きで 1 通の LINE 通知として送信する。
 * 全件通知後は通知済み履歴をリセットして 2 周目に入る。
 */
export async function runKindleHighlightsLocal({
  settings = kindleHighlightsLocalSettingsFromEnv(),
  credentials = localCredentialsFromEnv(),
  vaultPath = resolveLocalVaultPath(settings.obsidianVaultName),
  obsidian,
  lineClient,
  random = Math.random,
  now = new Date(),
  fetchImpl = fetch,
}: {
  settings?: KindleHighlightsLocalSettings;
  credentials?: Credentials;
  vaultPath?: string;
  obsidian?: ObsidianClient;
  lineClient?: LineClient;
  random?: () => number;
  now?: Date;
  fetchImpl?: typeof fetch;
} = {}): Promise<RunKindleHighlightsLocalResult> {
  const localObsidian = obsidian ?? createLocalObsidianClient({ vaultPath });
  const notes = await localObsidian.listNotes({
    folder: settings.kindleFolderName,
    createdDateGte: ALL_NOTES_SINCE,
  });

  const allHighlights: KindleHighlightItem[] = [];
  for (const note of notes) {
    const markdown = await localObsidian.readMarkdown(note.key);
    allHighlights.push(...extractKindleHighlights(markdown, note.key, note.title));
  }

  const stateFilePath = resolveStateFilePath(vaultPath, settings.kindleFolderName, settings.stateFileName);
  const currentState = await readStateFile(stateFilePath);

  if (allHighlights.length === 0) {
    return {
      sent: false,
      selectedCount: 0,
      totalHighlights: 0,
      cycleReset: false,
      cycleCount: currentState.cycleCount,
      items: [],
      message: null,
    };
  }

  const { selected, nextNotifiedIds, cycleReset } = selectRandomHighlights({
    allHighlights,
    notifiedIds: currentState.notifiedIds,
    count: settings.maxHighlightsPerRun,
    random,
  });

  const message = formatKindleHighlightsLineMessage({
    items: selected,
    vaultName: settings.obsidianVaultName,
  });

  const line =
    lineClient ??
    (await createLocalLineClient({
      channelAccessToken: credentials.lineChannelAccessToken,
      userId: credentials.lineUserId,
      fetchImpl,
    }));

  await line.push(message);

  const nextCycleCount = cycleReset ? currentState.cycleCount + 1 : currentState.cycleCount;
  await writeStateFile(stateFilePath, {
    notifiedIds: nextNotifiedIds,
    updatedAt: now.toISOString(),
    cycleCount: nextCycleCount,
  });

  return {
    sent: true,
    selectedCount: selected.length,
    totalHighlights: allHighlights.length,
    cycleReset,
    cycleCount: nextCycleCount,
    items: selected,
    message,
  };
}

if (import.meta.main) {
  runLogged(() => runKindleHighlightsLocal()).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
