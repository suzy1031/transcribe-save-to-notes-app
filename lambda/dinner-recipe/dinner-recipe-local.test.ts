import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import {
  buildDinnerRecipeUrl,
  DINNER_RECIPE_HEADER,
  formatDinnerRecipeLineMessage,
  getMondayOfTokyoWeek,
  isTokyoWeekday,
} from "../../shared/dinner-recipe/recipe-url.ts";
import {
  buildDinnerRecipeNoteTitle,
  formatDinnerRecipeObsidianMarkdown,
  parseYoshikeiRecipeHtml,
} from "../../shared/dinner-recipe/scraper.ts";
import { dinnerRecipeLocalSettingsFromEnv, runDinnerRecipeLocal } from "./dinner-recipe-local.ts";

const tempDirs: string[] = [];

async function makeTempVault(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dinner-recipe-local-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

const SAMPLE_YOSHIKEI_HTML = `<!DOCTYPE html>
<html lang="ja">
<body>
  <section class="top-section">
    <span class="top-section__category menu--01-34">スマイリーミール</span>
    <span class="top-section__expire__num">12/13</span>
    <span class="top-section__expire__week">(日)</span>
    <div class="box-text__content">
      <span class="box-text__small">約</span>
      <span class="box-text__main">20</span>
      <span class="box-text__small">分</span>
    </div>
    <table class="top-section__nutrient-table striped bordered">
      <tbody>
        <tr><th>エネルギー</th><td>248kcal</td></tr>
        <tr><th>たんぱく質</th><td>20.5g</td></tr>
        <tr><th>食塩相当量</th><td>2.0g</td></tr>
      </tbody>
    </table>
  </section>
  <div class="menu-recipe__ingredients-items" id="ingredients-items">
    <div class="menu-recipe__ingredients-item menu--1">
      <span class="menu-recipe__ingredients-label">主菜</span>
      <h4 class="menu-recipe__ingredients-name">あじの一夜干し</h4>
      <table class="ingredients-table">
        <thead><tr><th>材料</th><th>2人用</th><th>3人用</th><th>4人用</th></tr></thead>
        <tbody>
          <tr><td>あじの一夜干し（冷凍）</td><td>2枚</td><td>3枚</td><td>4枚</td></tr>
        </tbody>
      </table>
    </div>
    <div class="menu-recipe__ingredients-item menu--2">
      <span class="menu-recipe__ingredients-label">副菜</span>
      <h4 class="menu-recipe__ingredients-name">たたき胡瓜</h4>
      <table class="ingredients-table">
        <thead><tr><th>材料</th><th>2人用</th><th>3人用</th><th>4人用</th></tr></thead>
        <tbody>
          <tr><td>胡瓜(冷蔵)</td><td>1本</td><td>1本</td><td>2本</td></tr>
          <tr class='ingredient--home'><td><span class='label--circle label--inline color--10 '>B</span>塩</td><td>少々</td><td>少々</td><td>小1/4</td></tr>
          <tr class='ingredient--home'><td><span class='label--circle label--inline color--10 '>B</span>ごま油</td><td>小1</td><td>小1</td><td>大2/3</td></tr>
        </tbody>
      </table>
    </div>
  </div>
  <div class="menu-recipe__preparation">
    <ul class="menu-recipe__preparation-list">
      <li class='preparation-list__item'><span class='preparation-list__text'><span class='menu--1'><span class='label--round label--inline'>ア</span></span>魚…解凍する</span></li>
    </ul>
  </div>
  <div class='menu-recipe__order'>
    <ul class='menu-recipe__order__list'>
      <li class='menu-recipe__order__item menu--2'><span class='menu-recipe__order__num label--circle'>2</span></li>
      <li class='menu-recipe__order__item menu--1'><span class='menu-recipe__order__num label--circle'>1</span></li>
    </ul>
  </div>
  <ul class="menu-recipe__cooking__list">
    <li class="menu-recipe__cooking__item menu--1">
      <h4 class="ordered-list__title">あじの一夜干し</h4>
      <ul class="ordered-list__inner-list">
        <li class='ordered-list__inner-item'><span class='menu--1'><span class='label--round label--inline '>1</span></span>魚はグリルで両面を焼く。<br><font color="ff4500">【Point&#9757;】骨にご注意ください。</font><br></li>
      </ul>
    </li>
    <li class="menu-recipe__cooking__item menu--2">
      <h4 class="ordered-list__title">たたき胡瓜</h4>
      <ul class="ordered-list__inner-list">
        <li class='ordered-list__inner-item'><span class='menu--2'><span class='label--round label--inline '>1</span></span>胡瓜…めん棒でたたく→乱切り<br><span class='menu--2'><span class='label--round label--inline '>2</span></span><span class='menu--2'><span class='label--round label--inline '>1</span></span>を<span class='label--circle label--inline color--10 '>B</span>であえる。<br></li>
      </ul>
    </li>
  </ul>
</body>
</html>`;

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
  expect(getMondayOfTokyoWeek(new Date("2026-12-01T07:30:00Z"))).toBe("2026-11-30");
  expect(getMondayOfTokyoWeek(new Date("2026-01-01T07:30:00Z"))).toBe("2025-12-29");
});

test("isTokyoWeekday と buildDinnerRecipeUrl は UTC/JST の日付境界を JST 基準で判定する", () => {
  const jstMondayMidnight = new Date("2026-12-13T15:00:00Z");
  expect(isTokyoWeekday(jstMondayMidnight)).toBe(true);
  expect(buildDinnerRecipeUrl({ now: jstMondayMidnight }).url).toContain("WK=20261214&DY=20261214");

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

test("parseYoshikeiRecipeHtml と formatDinnerRecipeObsidianMarkdown は 2人用材料・手順・栄養情報を整形する", () => {
  const parsed = parseYoshikeiRecipeHtml(SAMPLE_YOSHIKEI_HTML);
  expect(parsed.courseName).toBe("スマイリーミール");
  expect(parsed.cookingTime).toBe("約20分");
  expect(parsed.expireDate).toBe("12/13(日)");
  expect(parsed.dishes).toHaveLength(2);
  expect(parsed.dishes[0]?.ingredients).toEqual([
    { name: "あじの一夜干し（冷凍）", amount: "2枚", isHomeSeasoning: false },
  ]);
  expect(parsed.dishes[1]?.ingredients).toEqual([
    { name: "胡瓜(冷蔵)", amount: "1本", isHomeSeasoning: false },
    { name: "塩", amount: "少々", group: "B", isHomeSeasoning: true },
    { name: "ごま油", amount: "小1", group: "B", isHomeSeasoning: true },
  ]);
  expect(parsed.dishes[0]?.steps).toEqual(["魚はグリルで両面を焼く。\n【Point☝】骨にご注意ください。"]);
  expect(parsed.dishes[1]?.steps).toEqual(["胡瓜…めん棒でたたく→乱切り", "（1）を[B]であえる。"]);
  expect(parsed.preparations).toEqual(["ア: 魚…解凍する"]);
  expect(parsed.cookingOrder).toEqual(["2", "1"]);
  expect(parsed.nutrients).toHaveLength(3);

  expect(buildDinnerRecipeNoteTitle("2026-12-11", parsed)).toBe("2026-12-11 あじの一夜干し");

  const markdown = formatDinnerRecipeObsidianMarkdown({
    date: "2026-12-11",
    weekdayJa: "金",
    url: "https://www2.yoshikei-dvlp.co.jp/webodr/apl/10/101502_D.aspx?WK=20261207&DY=20261211&KB=01&KD=34&PT=00&OA=0",
    recipe: parsed,
  });

  expect(markdown).toContain('title: "2026-12-11 あじの一夜干し"');
  expect(markdown).toContain("created: 2026-12-11");
  expect(markdown).toContain("cooked: false");
  expect(markdown).toContain("  - cooking");
  expect(markdown).toContain("## 材料（2人用）");
  expect(markdown).toContain("- [B] ごま油：小1（自宅用意）");
  expect(markdown).not.toContain("大2/3");
  expect(markdown).toContain("> 調理順: 2. たたき胡瓜 → 1. あじの一夜干し");
  expect(markdown).toContain("| エネルギー | 248kcal |");
});

test("runDinnerRecipeLocal は平日にレシピを Obsidian recipes/ へ保存し加工済み URL を LINE 通知する", async () => {
  const vault = await makeTempVault();
  const pushed: string[] = [];
  const fetchImpl = (async () =>
    new Response(SAMPLE_YOSHIKEI_HTML, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    })) as unknown as typeof fetch;

  const res = await runDinnerRecipeLocal({
    settings: dinnerRecipeLocalSettingsFromEnv({}),
    credentials: { lineChannelAccessToken: "token", lineUserId: "user" },
    vaultPath: vault,
    lineClient: {
      push: async (text) => {
        pushed.push(text);
      },
    },
    fetchImpl,
    now: new Date("2026-12-11T07:30:00Z"), // 2026-12-11（金）16:30 JST
  });

  expect(res.sent).toBe(true);
  expect(res.skippedReason).toBeNull();
  expect(res.savedNoteKey).toBe("recipes/2026-12-11 あじの一夜干し.md");
  expect(res.recipeSaveError).toBeNull();
  expect(pushed).toHaveLength(1);
  expect(pushed[0]).toContain("【今日の夕食レシピ】");
  expect(pushed[0]).toContain("WK=20261207&DY=20261211&KB=01&KD=34&PT=00&OA=0");

  const savedContent = await readFile(path.join(vault, "recipes", "2026-12-11 あじの一夜干し.md"), "utf8");
  expect(savedContent).toContain("## 材料（2人用）");
  expect(savedContent).toContain("あじの一夜干し（冷凍）：2枚");
});

test("runDinnerRecipeLocal はレシピ取得に失敗しても LINE 通知は継続する", async () => {
  const vault = await makeTempVault();
  const pushed: string[] = [];
  const fetchImpl = (async () => new Response("server error", { status: 500 })) as unknown as typeof fetch;

  const res = await runDinnerRecipeLocal({
    settings: dinnerRecipeLocalSettingsFromEnv({}),
    credentials: { lineChannelAccessToken: "token", lineUserId: "user" },
    vaultPath: vault,
    lineClient: {
      push: async (text) => {
        pushed.push(text);
      },
    },
    fetchImpl,
    now: new Date("2026-12-16T07:30:00Z"),
  });

  expect(res.sent).toBe(true);
  expect(res.savedNoteKey).toBeNull();
  expect(res.recipeSaveError).toContain("HTTP 500");
  expect(pushed).toHaveLength(1);
});

test("runDinnerRecipeLocal は土曜・日曜にレシピ保存も LINE 送信もスキップする", async () => {
  const vault = await makeTempVault();
  for (const iso of ["2026-12-19T07:30:00Z", "2026-12-20T07:30:00Z"]) {
    const pushed: string[] = [];
    let fetched = false;
    const fetchImpl = (async () => {
      fetched = true;
      return new Response("", { status: 200 });
    }) as unknown as typeof fetch;

    const res = await runDinnerRecipeLocal({
      settings: dinnerRecipeLocalSettingsFromEnv({}),
      credentials: { lineChannelAccessToken: "token", lineUserId: "user" },
      vaultPath: vault,
      lineClient: {
        push: async (text) => {
          pushed.push(text);
        },
      },
      fetchImpl,
      now: new Date(iso),
    });

    expect(res.sent).toBe(false);
    expect(res.skippedReason).toBe("weekend");
    expect(res.savedNoteKey).toBeNull();
    expect(fetched).toBe(false);
    expect(pushed).toHaveLength(0);
  }
});

test("runDinnerRecipeLocal は DINNER_RECIPE_BASE_URL 環境変数でベース URL を上書きできる", async () => {
  const vault = await makeTempVault();
  const pushed: string[] = [];
  const res = await runDinnerRecipeLocal({
    settings: dinnerRecipeLocalSettingsFromEnv({
      DINNER_RECIPE_BASE_URL:
        "https://www2.yoshikei-dvlp.co.jp/webodr/apl/10/101502_D.aspx?WK=20260101&DY=20260101&KB=02&KD=99&PT=01&OA=0",
    }),
    credentials: { lineChannelAccessToken: "token", lineUserId: "user" },
    vaultPath: vault,
    skipRecipeSave: true,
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
  const vault = await makeTempVault();
  await expect(
    runDinnerRecipeLocal({
      settings: dinnerRecipeLocalSettingsFromEnv({}),
      credentials: { lineChannelAccessToken: "token", lineUserId: "user" },
      vaultPath: vault,
      skipRecipeSave: true,
      lineClient: {
        push: async () => {
          throw new Error("LINE API error");
        },
      },
      now: new Date("2026-12-16T07:30:00Z"),
    }),
  ).rejects.toThrow("LINE API error");
});
