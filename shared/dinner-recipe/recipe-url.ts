import type { DinnerRecipeUrlInfo } from "../../interfaces/dinner-recipe.ts";
import { DEFAULT_DINNER_RECIPE_URL, TOKYO_TIME_ZONE } from "../const.ts";
import { fitLineText } from "../line/helper.ts";
import { tokyoDate } from "../tokyo-date.ts";

export const DINNER_RECIPE_HEADER = "【今日の夕食レシピ】";

const WEEKDAYS_JA = ["日", "月", "火", "水", "木", "金", "土"] as const;

function parseYmdToUtcDate(ymd: string): Date {
  const [year, month, day] = ymd.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

function toCompactDate(ymd: string): string {
  return ymd.replaceAll("-", "");
}

/**
 * 指定タイムゾーンにおける曜日番号（0=日〜6=土）と日本語曜日表記を返す。
 */
export function getTokyoWeekday(
  now: Date = new Date(),
  timeZone: string = TOKYO_TIME_ZONE,
): { weekday: number; weekdayJa: string } {
  const date = tokyoDate(now, timeZone);
  const weekday = parseYmdToUtcDate(date).getUTCDay();
  return {
    weekday,
    weekdayJa: WEEKDAYS_JA[weekday] ?? "",
  };
}

/**
 * 指定タイムゾーンにおける日付が平日（月〜金）かどうかを返す。
 */
export function isTokyoWeekday(now: Date = new Date(), timeZone: string = TOKYO_TIME_ZONE): boolean {
  const { weekday } = getTokyoWeekday(now, timeZone);
  return weekday >= 1 && weekday <= 5;
}

/**
 * 指定タイムゾーンにおける日付が属する週の月曜日を `YYYY-MM-DD` 形式で返す。
 */
export function getMondayOfTokyoWeek(now: Date = new Date(), timeZone: string = TOKYO_TIME_ZONE): string {
  const date = tokyoDate(now, timeZone);
  const utcDate = parseYmdToUtcDate(date);
  const offsetFromMonday = (utcDate.getUTCDay() + 6) % 7;
  utcDate.setUTCDate(utcDate.getUTCDate() - offsetFromMonday);
  return utcDate.toISOString().slice(0, 10);
}

/**
 * 通知日の JST 日付と週開始日（月曜日）で `WK` / `DY` パラメータを加工した夕食レシピ URL を組み立てる。
 */
export function buildDinnerRecipeUrl({
  now = new Date(),
  baseUrl = DEFAULT_DINNER_RECIPE_URL,
  timeZone = TOKYO_TIME_ZONE,
}: {
  now?: Date;
  baseUrl?: string;
  timeZone?: string;
} = {}): DinnerRecipeUrlInfo {
  const date = tokyoDate(now, timeZone);
  const weekStartDate = getMondayOfTokyoWeek(now, timeZone);
  const { weekday, weekdayJa } = getTokyoWeekday(now, timeZone);

  const parsed = new URL(baseUrl);
  parsed.searchParams.set("WK", toCompactDate(weekStartDate));
  parsed.searchParams.set("DY", toCompactDate(date));

  return {
    date,
    weekStartDate,
    weekday,
    weekdayJa,
    isWeekday: weekday >= 1 && weekday <= 5,
    url: parsed.toString(),
  };
}

/**
 * 夕食レシピ URL を LINE 通知テキストへ整形する。
 */
export function formatDinnerRecipeLineMessage({
  date,
  weekdayJa,
  url,
}: {
  date: string;
  weekdayJa: string;
  url: string;
}): string {
  return fitLineText(`${DINNER_RECIPE_HEADER}\n${date}（${weekdayJa}）\n\n${url}`);
}
