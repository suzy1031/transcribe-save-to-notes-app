import type { DinnerRecipeLocalSettings, RunDinnerRecipeLocalResult } from "../../interfaces/dinner-recipe.ts";
import type { LineClient } from "../../interfaces/line.ts";
import type { Credentials } from "../../interfaces/shared.ts";
import { DEFAULT_DINNER_RECIPE_URL, TOKYO_TIME_ZONE } from "../../shared/const.ts";
import { buildDinnerRecipeUrl, formatDinnerRecipeLineMessage } from "../../shared/dinner-recipe/recipe-url.ts";
import { runLogged } from "../../shared/job.ts";
import { createLocalLineClient } from "../../shared/mcp-config.ts";

export function dinnerRecipeLocalSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): DinnerRecipeLocalSettings {
  return {
    recipeBaseUrl: (env.DINNER_RECIPE_BASE_URL ?? "").trim() || DEFAULT_DINNER_RECIPE_URL,
    timeZone: TOKYO_TIME_ZONE,
  };
}

function localCredentialsFromEnv(env: NodeJS.ProcessEnv = process.env): Credentials {
  return {
    lineChannelAccessToken: (env.LINE_CHANNEL_ACCESS_TOKEN ?? "").trim(),
    lineUserId: (env.LINE_USER_ID ?? "").trim(),
  };
}

/**
 * 通知当日（JST）の日付と週開始日（月曜日）に合わせて夕食レシピ URL を加工し、
 * 平日（月〜金）のみ LINE 通知を送信する。
 */
export async function runDinnerRecipeLocal({
  settings = dinnerRecipeLocalSettingsFromEnv(),
  credentials = localCredentialsFromEnv(),
  lineClient,
  now = new Date(),
  allowWeekend = false,
  fetchImpl = fetch,
}: {
  settings?: DinnerRecipeLocalSettings;
  credentials?: Credentials;
  lineClient?: LineClient;
  now?: Date;
  allowWeekend?: boolean;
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
    };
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
  };
}

if (import.meta.main) {
  runLogged(() => runDinnerRecipeLocal()).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
