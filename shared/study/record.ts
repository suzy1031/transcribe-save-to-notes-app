import type { StudyDailyEntry, StudyMonthlySummary, StudyRecordInput } from "../../interfaces/study.ts";
import { STUDY_HOURS_MAX, STUDY_HOURS_MIN, STUDY_HOURS_STEP } from "../const.ts";

const MONTHLY_RECORD_TITLE_PATTERN = /^(\d{4}-\d{2})-rec$/;
const DATE_PATTERN = /^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?(?:[T\s].*)?$/;
const TABLE_ROW_PATTERN = /^\|\s*(\d{4}-\d{2}-\d{2})\s*\|\s*([0-9]+(?:\.[0-9]+)?)\s*\|$/;
const TOTAL_TABLE_ROW_PATTERN = /^\|\s*(\d{4}-\d{2})\s*\|\s*([0-9]+(?:\.[0-9]+)?)\s*\|$/;
const TOTAL_CHART_MAX_MONTHS = 12;

/**
 * 学習時間を小数第 1 位に丸める（浮動小数点誤差防止）。
 */
export function roundStudyHours(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * 学習時間を小数第 1 位固定の文字列（例: `1.0`, `2.5`）へ整形する。
 */
export function formatStudyHours(value: number): string {
  return roundStudyHours(value).toFixed(1);
}

/**
 * iOS ショートカット等から送られる日付文字列を `YYYY-MM-DD` 形式に正規化する。
 * `YYYY-MM-DD` / `YYYY/MM/DD` / `YYYY年M月D日` / ISO 8601 先頭日付を受け付ける。
 */
export function normalizeStudyDate(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new Error("date must be a string");
  }
  const trimmed = raw.trim();
  const match = trimmed.match(DATE_PATTERN);
  if (!match) {
    throw new Error(`Invalid date format: ${trimmed}`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(probe.getTime()) ||
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date: ${trimmed}`);
  }

  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * 学習時間入力（数値または文字列）を検証し、`0.5`〜`5.0` の 0.5 刻みの数値へ変換する。
 */
export function parseStudyHours(raw: unknown): number {
  let num: number;
  if (typeof raw === "number") {
    num = raw;
  } else if (typeof raw === "string") {
    const cleaned = raw
      .trim()
      .replace(/(?:時間|h|hr|hrs)$/i, "")
      .trim();
    if (!/^\d+(?:\.\d+)?$/.test(cleaned)) {
      throw new Error(`Invalid hours value: ${raw}`);
    }
    num = Number(cleaned);
  } else {
    throw new Error("hours must be a number or numeric string");
  }

  if (!Number.isFinite(num)) {
    throw new Error(`Invalid hours value: ${String(raw)}`);
  }

  if (num < STUDY_HOURS_MIN || num > STUDY_HOURS_MAX) {
    throw new Error(`hours must be between ${STUDY_HOURS_MIN} and ${STUDY_HOURS_MAX}`);
  }

  const stepRatio = num / STUDY_HOURS_STEP;
  if (Math.abs(stepRatio - Math.round(stepRatio)) > 1e-9) {
    throw new Error(`hours must be in increments of ${STUDY_HOURS_STEP}`);
  }

  return roundStudyHours(num);
}

/**
 * リクエストの `{ date, hours }` を検証・正規化する。
 */
export function parseStudyRecordInput(raw: { date?: unknown; hours?: unknown }): StudyRecordInput {
  return {
    date: normalizeStudyDate(raw.date),
    hours: parseStudyHours(raw.hours),
  };
}

/**
 * 年月 (`YYYY-MM`) から月次記録ノートのタイトル (`YYYY-MM-rec`) を生成する。
 */
export function buildMonthlyRecordTitle(month: string): string {
  return `${month}-rec`;
}

/**
 * ノートタイトルから対象年月 (`YYYY-MM`) を抽出する。対象外ノートは `null` を返す。
 */
export function parseMonthlyRecordMonthFromTitle(title: string): string | null {
  const match = title.trim().match(MONTHLY_RECORD_TITLE_PATTERN);
  return match ? match[1] : null;
}

/**
 * 月次記録ノートの Markdown 本文から日別学習時間テーブルをパースする。
 * 同日が複数行ある場合は加算して日付昇順で返す。
 */
export function parseMonthlyStudyTable(markdown: string): StudyDailyEntry[] {
  const byDate = new Map<string, number>();
  for (const rawLine of String(markdown ?? "").split(/\r?\n/)) {
    const match = rawLine.trim().match(TABLE_ROW_PATTERN);
    if (!match) continue;
    const date = match[1];
    const hours = Number(match[2]);
    if (!Number.isFinite(hours) || hours < 0) continue;
    byDate.set(date, roundStudyHours((byDate.get(date) ?? 0) + hours));
  }

  return [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, hours]) => ({ date, hours }));
}

/**
 * 累計学習時間ノート (`total.md`) の Markdown 本文から月別学習時間テーブルをパースする。
 * `YYYY-MM-rec.md` が存在しない過去月の記録を保持するために使用する。
 */
export function parseTotalStudyTable(markdown: string): StudyMonthlySummary[] {
  const byMonth = new Map<string, number>();
  for (const rawLine of String(markdown ?? "").split(/\r?\n/)) {
    const match = rawLine.trim().match(TOTAL_TABLE_ROW_PATTERN);
    if (!match) continue;
    const month = match[1];
    const totalHours = Number(match[2]);
    if (!Number.isFinite(totalHours) || totalHours < 0) continue;
    byMonth.set(month, roundStudyHours(totalHours));
  }

  return [...byMonth.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, totalHours]) => ({ month, totalHours }));
}

/**
 * 既存の日別学習記録へ新しい記録を加算マージし、日付昇順で返す。
 */
export function addStudyDailyEntry(
  entries: ReadonlyArray<StudyDailyEntry>,
  input: StudyRecordInput,
): { entries: StudyDailyEntry[]; dayTotalHours: number } {
  const byDate = new Map<string, number>();
  for (const entry of entries) {
    byDate.set(entry.date, roundStudyHours((byDate.get(entry.date) ?? 0) + entry.hours));
  }
  const dayTotalHours = roundStudyHours((byDate.get(input.date) ?? 0) + input.hours);
  byDate.set(input.date, dayTotalHours);

  const sorted = [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, hours]) => ({ date, hours }));

  return { entries: sorted, dayTotalHours };
}

/**
 * 日別学習記録の合計時間を計算する。
 */
export function sumStudyHours(entries: ReadonlyArray<{ hours: number }>): number {
  return roundStudyHours(entries.reduce((sum, entry) => sum + entry.hours, 0));
}

function buildMermaidXyChart({
  title,
  labels,
  values,
  yAxisLabel,
  minYMax,
}: {
  title: string;
  labels: ReadonlyArray<string>;
  values: ReadonlyArray<number>;
  yAxisLabel: string;
  minYMax: number;
}): string {
  if (labels.length === 0 || values.length === 0) return "";
  const maxVal = Math.max(...values);
  const yMax = Math.max(minYMax, Math.ceil(maxVal));
  const xAxis = labels.map((label) => `"${label}"`).join(", ");
  const seriesValues = values.map((value) => formatStudyHours(value)).join(", ");
  // Mermaid xychart-beta はデータ点が 1 件のとき line が描画されないため bar にフォールバックする
  const seriesType = values.length >= 2 ? "line" : "bar";

  return [
    "```mermaid",
    "xychart-beta",
    `    title "${title}"`,
    `    x-axis [${xAxis}]`,
    `    y-axis "${yAxisLabel}" 0 --> ${yMax}`,
    `    ${seriesType} [${seriesValues}]`,
    "```",
  ].join("\n");
}

/**
 * 月次学習記録ノート (`YYYY-MM-rec.md`) の Markdown 本文を生成する。
 */
export function formatMonthlyStudyMarkdown({
  month,
  entries,
}: {
  month: string;
  entries: ReadonlyArray<StudyDailyEntry>;
}): string {
  const sorted = [...entries].sort((a, b) => a.date.localeCompare(b.date));
  const monthlyTotal = sumStudyHours(sorted);

  const lines = [
    `# ${month} 学習記録`,
    "",
    "| 日付 | 学習時間 (h) |",
    "| :--- | ---: |",
    ...sorted.map((entry) => `| ${entry.date} | ${formatStudyHours(entry.hours)} |`),
    "",
    `**月合計: ${formatStudyHours(monthlyTotal)} 時間**`,
  ];

  const chart = buildMermaidXyChart({
    title: `${month} 学習時間 (h)`,
    labels: sorted.map((entry) => entry.date.slice(8, 10)),
    values: sorted.map((entry) => entry.hours),
    yAxisLabel: "時間 (h)",
    minYMax: STUDY_HOURS_MAX,
  });

  if (chart) {
    lines.push("", chart);
  }

  return lines.join("\n");
}

/**
 * 累計学習時間ノート (`total.md`) の Markdown 本文を生成する。
 */
export function formatTotalStudyMarkdown(monthlySummaries: ReadonlyArray<StudyMonthlySummary>): string {
  const sorted = [...monthlySummaries].sort((a, b) => a.month.localeCompare(b.month));
  const grandTotal = roundStudyHours(sorted.reduce((sum, item) => sum + item.totalHours, 0));

  const lines = [
    "# 累計学習時間",
    "",
    `**累計学習時間: ${formatStudyHours(grandTotal)} 時間**`,
    "",
    "| 年月 | 学習時間 (h) |",
    "| :--- | ---: |",
    ...sorted.map((item) => `| ${item.month} | ${formatStudyHours(item.totalHours)} |`),
  ];

  const chartItems = sorted.slice(-TOTAL_CHART_MAX_MONTHS);
  const chartTitle =
    sorted.length > TOTAL_CHART_MAX_MONTHS ? `月別学習時間・直近${TOTAL_CHART_MAX_MONTHS}ヶ月 (h)` : "月別学習時間 (h)";

  const chart = buildMermaidXyChart({
    title: chartTitle,
    labels: chartItems.map((item) => item.month.slice(2)),
    values: chartItems.map((item) => item.totalHours),
    yAxisLabel: "時間 (h)",
    minYMax: STUDY_HOURS_MAX,
  });

  if (chart) {
    lines.push("", chart);
  }

  return lines.join("\n");
}
