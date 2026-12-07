import { expect, test } from "vitest";
import {
  buildDinnerRecipeUrl,
  DINNER_RECIPE_HEADER,
  formatDinnerRecipeLineMessage,
  getMondayOfTokyoWeek,
  isTokyoWeekday,
} from "../../shared/dinner-recipe/recipe-url.ts";
import { dinnerRecipeLocalSettingsFromEnv, runDinnerRecipeLocal } from "./dinner-recipe-local.ts";

test("buildDinnerRecipeUrl は月曜〜金曜で WK にその週の月曜日、DY に当日を設定し固定パラメータを保持する", () => {
  const cases = [
    {
      iso: "2026-12-14T07:30:00Z", // 2026-12-14（月）16:30 JST
      date: "2026-12-14",
      weekStartDate: "2026-12-14",
      weekdayJa: "月",
      expectedWk: "20261214",
      expectedDy: "20261214",
    },
    {
      iso: "2026-12-15T07:30:00Z", // 2026-12-15（火）16:30 JST
      date: "2026-12-15",
      weekStartDate: "2026-12-14",
      weekdayJa: "火",
      expectedWk: "20261214",
      expectedDy: "20261215",
    },
    {
      iso: "2026-12-16T07:30:00Z", // 2026-12-16（水）16:30 JST
      date: "2026-12-16",
      weekStartDate: "2026-12-14",
      weekdayJa: "水",
      expectedWk: "20261214",
      expectedDy: "20261216",
    },
    {
      iso: "2026-12-17T07:30:00Z", // 2026-12-17（木）16:30 JST
      date: "2026-12-17",
      weekStartDate: "2026-12-14",
      weekdayJa: "木",
      expectedWk: "20261214",
      expectedDy: "20261217",
    },
    {
      iso: "2026-12-18T07:30:00Z", // 2026-12-18（金）16:30 JST
      date: "2026-12-18",
      weekStartDate: "2026-12-14",
      weekdayJa: "金",
      expectedWk: "20261214",
      expectedDy: "20261218",
    },
  ];

  for (const c of cases) {
    const info = buildDinnerRecipeUrl({ now: new Date(c.iso) });
    expect(info.date).toBe(c.date);
    expect(info.weekStartDate).toBe(c.weekStartDate);
    expect(info.weekdayJa).toBe(c.weekdayJa);
    expect(info.isWeekday).toBe(true);
    expect(info.url).toBe(
      `https://www2.yoshikei-dvlp.co.jp/webodr/apl/10/101502_D.aspx?WK=${c.expectedWk}&DY=${c.expectedDy}&KB=01&KD=34&PT=00&OA=0`,
    );
  }
});

test("getMondayOfTokyoWeek は月跨ぎ・年跨ぎでも正確な月曜日を返す", () => {
  // 2026-12-01（火） -> 2026-11-30（月）
  expect(getMondayOfTokyoWeek(new Date("2026-12-01T07:30:00Z"))).toBe("2026-11-30");
  // 2026-01-01（木） -> 2025-12-29（月）
  expect(getMondayOfTokyoWeek(new Date("2026-01-01T07:30:00Z"))).toBe("2025-12-29");
});

test("isTokyoWeekday と buildDinnerRecipeUrl は UTC/JST の日付境界を JST 基準で判定する", () => {
  // UTC 2026-12-13 15:00 = JST 2026-12-14 00:00（月曜）
  const jstMondayMidnight = new Date("2026-12-13T15:00:00Z");
  expect(isTokyoWeekday(jstMondayMidnight)).toBe(true);
  expect(buildDinnerRecipeUrl({ now: jstMondayMidnight }).url).toContain("WK=20261214&DY=20261214");

  // UTC 2026-12-18 15:00 = JST 2026-12-19 00:00（土曜）
  const jstSaturdayMidnight = new Date("2026-12-18T15:00:00Z");
  expect(isTokyoWeekday(jstSaturdayMidnight)).toBe(false);
});

test("formatDinnerRecipeLineMessage はヘッダー・日付・曜日・URL を含む通知文を返す", () => {
  const text = formatDinnerRecipeLineMessage({
    date: "2026-12-16",
    weekdayJa: "水",
    url: "https://example.com/?WK=20261214&DY=20261216",
  });
  expect(text).toBe(`${DINNER_RECIPE_HEADER}\n2026-12-16（水）\n\nhttps://example.com/?WK=20261214&DY=20261216`);
});

test("runDinnerRecipeLocal は平日に加工済み URL を LINE 通知する", async () => {
  const pushed: string[] = [];
  const res = await runDinnerRecipeLocal({
    settings: dinnerRecipeLocalSettingsFromEnv({}),
    credentials: { lineChannelAccessToken: "token", lineUserId: "user" },
    lineClient: {
      push: async (text) => {
        pushed.push(text);
      },
    },
    now: new Date("2026-12-16T07:30:00Z"), // 2026-12-16（水）16:30 JST
  });

  expect(res.sent).toBe(true);
  expect(res.skippedReason).toBeNull();
  expect(res.date).toBe("2026-12-16");
  expect(res.weekStartDate).toBe("2026-12-14");
  expect(res.url).toBe(
    "https://www2.yoshikei-dvlp.co.jp/webodr/apl/10/101502_D.aspx?WK=20261214&DY=20261216&KB=01&KD=34&PT=00&OA=0",
  );
  expect(pushed).toHaveLength(1);
  expect(pushed[0]).toContain("【今日の夕食レシピ】");
  expect(pushed[0]).toContain("2026-12-16（水）");
  expect(pushed[0]).toContain("WK=20261214&DY=20261216&KB=01&KD=34&PT=00&OA=0");
});

test("runDinnerRecipeLocal は土曜・日曜に LINE 送信をスキップする", async () => {
  for (const iso of ["2026-12-19T07:30:00Z", "2026-12-20T07:30:00Z"]) {
    const pushed: string[] = [];
    const res = await runDinnerRecipeLocal({
      settings: dinnerRecipeLocalSettingsFromEnv({}),
      credentials: { lineChannelAccessToken: "token", lineUserId: "user" },
      lineClient: {
        push: async (text) => {
          pushed.push(text);
        },
      },
      now: new Date(iso),
    });

    expect(res.sent).toBe(false);
    expect(res.skippedReason).toBe("weekend");
    expect(res.url).toBeNull();
    expect(res.message).toBeNull();
    expect(pushed).toHaveLength(0);
  }
});

test("runDinnerRecipeLocal は DINNER_RECIPE_BASE_URL 環境変数でベース URL を上書きできる", async () => {
  const pushed: string[] = [];
  const res = await runDinnerRecipeLocal({
    settings: dinnerRecipeLocalSettingsFromEnv({
      DINNER_RECIPE_BASE_URL:
        "https://www2.yoshikei-dvlp.co.jp/webodr/apl/10/101502_D.aspx?WK=20260101&DY=20260101&KB=02&KD=99&PT=01&OA=0",
    }),
    credentials: { lineChannelAccessToken: "token", lineUserId: "user" },
    lineClient: {
      push: async (text) => {
        pushed.push(text);
      },
    },
    now: new Date("2026-12-16T07:30:00Z"),
  });

  expect(res.sent).toBe(true);
  expect(res.url).toBe(
    "https://www2.yoshikei-dvlp.co.jp/webodr/apl/10/101502_D.aspx?WK=20261214&DY=20261216&KB=02&KD=99&PT=01&OA=0",
  );
  expect(pushed).toHaveLength(1);
});

test("runDinnerRecipeLocal は LINE 送信失敗時にエラーを送出する", async () => {
  await expect(
    runDinnerRecipeLocal({
      settings: dinnerRecipeLocalSettingsFromEnv({}),
      credentials: { lineChannelAccessToken: "token", lineUserId: "user" },
      lineClient: {
        push: async () => {
          throw new Error("LINE API error");
        },
      },
      now: new Date("2026-12-16T07:30:00Z"),
    }),
  ).rejects.toThrow("LINE API error");
});
