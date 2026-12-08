import { describe, expect, it } from "vitest";
import {
  addStudyDailyEntry,
  buildMonthlyRecordTitle,
  formatMonthlyStudyMarkdown,
  formatStudyHours,
  formatTotalStudyMarkdown,
  normalizeStudyDate,
  parseMonthlyRecordMonthFromTitle,
  parseMonthlyStudyTable,
  parseStudyHours,
  parseStudyRecordInput,
  parseTotalStudyTable,
} from "./record.ts";

describe("normalizeStudyDate", () => {
  it("YYYY-MM-DD / YYYY/MM/DD / YYYY年M月D日 / ISO 8601 を YYYY-MM-DD に正規化する", () => {
    expect(normalizeStudyDate("2026-12-08")).toBe("2026-12-08");
    expect(normalizeStudyDate("2026-12-8")).toBe("2026-12-08");
    expect(normalizeStudyDate("2026/12/8")).toBe("2026-12-08");
    expect(normalizeStudyDate("2026年12月8日")).toBe("2026-12-08");
    expect(normalizeStudyDate("2026-12-08T08:30:00+09:00")).toBe("2026-12-08");
    expect(normalizeStudyDate("2026/12/08 08:30")).toBe("2026-12-08");
  });

  it("存在しない暦日や不正形式はエラーにする", () => {
    expect(() => normalizeStudyDate("2026-02-30")).toThrow(/Invalid calendar date/);
    expect(() => normalizeStudyDate("2026-13-01")).toThrow(/Invalid calendar date/);
    expect(() => normalizeStudyDate("invalid")).toThrow(/Invalid date format/);
    expect(() => normalizeStudyDate(20261208)).toThrow(/date must be a string/);
  });
});

describe("parseStudyHours", () => {
  it("0.5 刻みで 0.5〜5.0 の数値および文字列を受け付ける", () => {
    expect(parseStudyHours(0.5)).toBe(0.5);
    expect(parseStudyHours(1)).toBe(1.0);
    expect(parseStudyHours("1.5")).toBe(1.5);
    expect(parseStudyHours("2.0h")).toBe(2.0);
    expect(parseStudyHours("3.5時間")).toBe(3.5);
    expect(parseStudyHours(5.0)).toBe(5.0);
  });

  it("範囲外・0.5 刻み以外・不正値はエラーにする", () => {
    expect(() => parseStudyHours(0)).toThrow(/between 0.5 and 5/);
    expect(() => parseStudyHours(5.5)).toThrow(/between 0.5 and 5/);
    expect(() => parseStudyHours(-1)).toThrow(/between 0.5 and 5/);
    expect(() => parseStudyHours(1.2)).toThrow(/increments of 0.5/);
    expect(() => parseStudyHours("abc")).toThrow(/Invalid hours value/);
    expect(() => parseStudyHours(null)).toThrow(/must be a number or numeric string/);
  });
});

describe("parseStudyRecordInput", () => {
  it("日付と学習時間をまとめて正規化する", () => {
    expect(parseStudyRecordInput({ date: "2026/12/8", hours: "2.5" })).toEqual({
      date: "2026-12-08",
      hours: 2.5,
    });
  });
});

describe("monthly record title helpers", () => {
  it("YYYY-MM-rec 形式のタイトル生成と判定ができる", () => {
    expect(buildMonthlyRecordTitle("2026-12")).toBe("2026-12-rec");
    expect(parseMonthlyRecordMonthFromTitle("2026-12-rec")).toBe("2026-12");
    expect(parseMonthlyRecordMonthFromTitle("total")).toBeNull();
    expect(parseMonthlyRecordMonthFromTitle("AWS資格合格")).toBeNull();
  });
});

describe("table parse & merge & markdown formatting", () => {
  it("既存テーブルをパースして同日加算・日付昇順ソートできる", () => {
    const existingMd = [
      "# 2026-12 学習記録",
      "",
      "| 日付 | 学習時間 (h) |",
      "| :--- | ---: |",
      "| 2026-12-08 | 1.5 |",
      "| 2026-12-01 | 2.0 |",
    ].join("\n");

    const parsed = parseMonthlyStudyTable(existingMd);
    expect(parsed).toEqual([
      { date: "2026-12-01", hours: 2.0 },
      { date: "2026-12-08", hours: 1.5 },
    ]);

    const merged = addStudyDailyEntry(parsed, { date: "2026-12-08", hours: 1.0 });
    expect(merged.dayTotalHours).toBe(2.5);
    expect(merged.entries).toEqual([
      { date: "2026-12-01", hours: 2.0 },
      { date: "2026-12-08", hours: 2.5 },
    ]);
  });

  it("1件のみの月次 Markdown では bar チャート、2件以上では line チャートを出力する", () => {
    const single = formatMonthlyStudyMarkdown({
      month: "2026-12",
      entries: [{ date: "2026-12-08", hours: 1.5 }],
    });
    expect(single).toContain("| 2026-12-08 | 1.5 |");
    expect(single).toContain("**月合計: 1.5 時間**");
    expect(single).toContain("bar [1.5]");
    expect(single).not.toContain("line [");

    const multi = formatMonthlyStudyMarkdown({
      month: "2026-12",
      entries: [
        { date: "2026-12-01", hours: 2.0 },
        { date: "2026-12-08", hours: 6.5 },
      ],
    });
    expect(multi).toContain("**月合計: 8.5 時間**");
    expect(multi).toContain('x-axis ["01", "08"]');
    expect(multi).toContain('y-axis "時間 (h)" 0 --> 7');
    expect(multi).toContain("line [2.0, 6.5]");
  });

  it("累計 Markdown に累計合計・月別テーブル・折れ線グラフを出力する", () => {
    const totalMd = formatTotalStudyMarkdown([
      { month: "2026-12", totalHours: 8.5 },
      { month: "2026-11", totalHours: 10.0 },
    ]);
    expect(totalMd).toContain("**累計学習時間: 18.5 時間**");
    expect(totalMd).toContain("| 2026-11 | 10.0 |");
    expect(totalMd).toContain("| 2026-12 | 8.5 |");
    expect(totalMd).toContain('x-axis ["26-11", "26-12"]');
    expect(totalMd).toContain("line [10.0, 8.5]");
  });

  it("formatStudyHours は小数第1位でフォーマットする", () => {
    expect(formatStudyHours(2)).toBe("2.0");
    expect(formatStudyHours(0.5 + 1.0)).toBe("1.5");
  });

  it("parseTotalStudyTable は total.md の月別テーブルを昇順でパースする", () => {
    const md = [
      "# 累計学習時間",
      "",
      "**累計学習時間: 112.0 時間**",
      "",
      "| 年月 | 学習時間 (h) |",
      "| :--- | ---: |",
      "| 2020-10 | 94.5 |",
      "| 2020-09 | 17.5 |",
    ].join("\n");

    expect(parseTotalStudyTable(md)).toEqual([
      { month: "2020-09", totalHours: 17.5 },
      { month: "2020-10", totalHours: 94.5 },
    ]);
  });

  it("formatTotalStudyMarkdown は 13 ヶ月以上のときグラフを直近 12 ヶ月に絞る", () => {
    const months = Array.from({ length: 14 }, (_, i) => {
      const m = String((i % 12) + 1).padStart(2, "0");
      const y = i < 12 ? "2025" : "2026";
      return { month: `${y}-${m}`, totalHours: 10.0 + i };
    });

    const totalMd = formatTotalStudyMarkdown(months);
    expect(totalMd).toContain("| 2025-01 | 10.0 |");
    expect(totalMd).toContain("| 2026-02 | 23.0 |");
    expect(totalMd).toContain('title "月別学習時間・直近12ヶ月 (h)"');
    expect(totalMd).not.toContain('"25-01"');
    expect(totalMd).not.toContain('"25-02"');
    expect(totalMd).toContain('"25-03"');
    expect(totalMd).toContain('"26-02"');
  });
});
