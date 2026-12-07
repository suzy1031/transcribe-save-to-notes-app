import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DinnerRecipeLocalSettings, RunDinnerRecipeLocalResult } from "../../interfaces/dinner-recipe.ts";
import type { LineClient } from "../../interfaces/line.ts";
import type { Credentials } from "../../interfaces/shared.ts";
import {
  DEFAULT_DINNER_RECIPE_URL,
  DEFAULT_OBSIDIAN_RECIPES_FOLDER,
  DEFAULT_OBSIDIAN_VAULT_NAME,
  TOKYO_TIME_ZONE,
} from "../../shared/const.ts";
import { buildDinnerRecipeUrl, formatDinnerRecipeLineMessage } from "../../shared/dinner-recipe/recipe-url.ts";
import {
  buildDinnerRecipeNoteTitle,
  fetchAndParseDinnerRecipe,
  formatDinnerRecipeObsidianMarkdown,
} from "../../shared/dinner-recipe/scraper.ts";
import { runLogged } from "../../shared/job.ts";
import { createLocalLineClient } from "../../shared/mcp-config.ts";
import { buildNoteKey } from "../../shared/obsidian/helper.ts";
import { resolveLocalVaultPath } from "../weekly/weekly-local.ts";

export function dinnerRecipeLocalSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): DinnerRecipeLocalSettings {
  return {
    recipeBaseUrl: (env.DINNER_RECIPE_BASE_URL ?? "").trim() || DEFAULT_DINNER_RECIPE_URL,
    timeZone: TOKYO_TIME_ZONE,
    obsidianVaultName: (env.OBSIDIAN_VAULT_NAME ?? "").trim() || DEFAULT_OBSIDIAN_VAULT_NAME,
    recipesFolderName: (env.OBSIDIAN_RECIPES_FOLDER ?? "").trim() || DEFAULT_OBSIDIAN_RECIPES_FOLDER,
  };
}

function localCredentialsFromEnv(env: NodeJS.ProcessEnv = process.env): Credentials {
  return {
    lineChannelAccessToken: (env.LINE_CHANNEL_ACCESS_TOKEN ?? "").trim(),
    lineUserId: (env.LINE_USER_ID ?? "").trim(),
  };
}

function resolveVaultFilePath(vaultPath: string, key: string): string {
  const cleanKey = key.replace(/^\/+/, "");
  const resolvedVault = path.resolve(vaultPath);
  const resolvedTarget = path.resolve(resolvedVault, ...cleanKey.split("/"));
  const relative = path.relative(resolvedVault, resolvedTarget);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Invalid note key outside vault: ${key}`);
  }
  return resolvedTarget;
}

async function saveRecipeMarkdownToVault({
  vaultPath,
  folder,
  title,
  content,
}: {
  vaultPath: string;
  folder: string;
  title: string;
  content: string;
}): Promise<string> {
  const key = buildNoteKey(folder, title);
  const filePath = resolveVaultFilePath(vaultPath, key);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
  return key;
}

/**
 * 通知当日（JST）の日付と週開始日（月曜日）に合わせて夕食レシピ URL を加工し、
 * 平日（月〜金）のみレシピを Obsidian `recipes/` へ保存した上で LINE 通知を送信する。
 * スクレイピング・保存が失敗しても LINE 通知自体は継続する。
 */
export async function runDinnerRecipeLocal({
  settings = dinnerRecipeLocalSettingsFromEnv(),
  credentials = localCredentialsFromEnv(),
  vaultPath = resolveLocalVaultPath(settings.obsidianVaultName),
  lineClient,
  now = new Date(),
  allowWeekend = false,
  skipRecipeSave = false,
  fetchImpl = fetch,
}: {
  settings?: DinnerRecipeLocalSettings;
  credentials?: Credentials;
  vaultPath?: string;
  lineClient?: LineClient;
  now?: Date;
  allowWeekend?: boolean;
  skipRecipeSave?: boolean;
  fetchImpl?: typeof fetch;
} = {}): Promise<RunDinnerRecipeLocalResult> {
  const info = buildDinnerRecipeUrl({
    now,
    baseUrl: settings.recipeBaseUrl,
    timeZone: settings.timeZone,
  });

  if (!info.isWeekday && !allowWeekend) {
    return {
      sent: false,
      skippedReason: "weekend",
      date: info.date,
      weekStartDate: info.weekStartDate,
      url: null,
      message: null,
      savedNoteKey: null,
      recipeSaveError: null,
    };
  }

  let savedNoteKey: string | null = null;
  let recipeSaveError: string | null = null;

  if (!skipRecipeSave) {
    try {
      const recipe = await fetchAndParseDinnerRecipe(info.url, fetchImpl);
      const title = buildDinnerRecipeNoteTitle(info.date, recipe);
      const content = formatDinnerRecipeObsidianMarkdown({
        date: info.date,
        weekdayJa: info.weekdayJa,
        url: info.url,
        recipe,
      });
      savedNoteKey = await saveRecipeMarkdownToVault({
        vaultPath,
        folder: settings.recipesFolderName,
        title,
        content,
      });
    } catch (error) {
      recipeSaveError = error instanceof Error ? error.message : String(error);
      console.error(`夕食レシピの取得・Obsidian 保存に失敗しました（LINE 通知は継続）: ${recipeSaveError}`);
    }
  }

  const message = formatDinnerRecipeLineMessage({
    date: info.date,
    weekdayJa: info.weekdayJa,
    url: info.url,
  });

  const line =
    lineClient ??
    (await createLocalLineClient({
      channelAccessToken: credentials.lineChannelAccessToken,
      userId: credentials.lineUserId,
      fetchImpl,
    }));

  await line.push(message);

  return {
    sent: true,
    skippedReason: null,
    date: info.date,
    weekStartDate: info.weekStartDate,
    url: info.url,
    message,
    savedNoteKey,
    recipeSaveError,
  };
}

if (import.meta.main) {
  runLogged(() => runDinnerRecipeLocal()).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
