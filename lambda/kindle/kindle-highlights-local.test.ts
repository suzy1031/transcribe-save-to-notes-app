import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { extractKindleHighlights, selectRandomHighlights } from "../../shared/kindle/highlights.ts";
import { kindleHighlightsLocalSettingsFromEnv, runKindleHighlightsLocal } from "./kindle-highlights-local.ts";

const tempDirs: string[] = [];

async function makeTempVault(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "kindle-highlights-local-test-"));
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

const SAMPLE_GLASP_MARKDOWN = `---
URL: "https://www.amazon.co.jp/dp/B0CL8TPQJD"
Glasp URL: "https://glasp.co/example/kindle/B0CL8TPQJD"
Author: "著者: 井上新八"
Tags: []
Last updated: 2026-12-07
---
#### Highlights & Notes

> 毎日やる！これだけ。

> 「続ける」をラクにするのが「毎日やる」こと。
> 複数行にまたがる引用。

> 毎日やる！これだけ。
`;

test("extractKindleHighlights は Glasp 形式の blockquote を抽出し重複を排除する", () => {
  const items = extractKindleHighlights(SAMPLE_GLASP_MARKDOWN, "kindle/続ける思考.md", "続ける思考");
  expect(items).toHaveLength(2);
  expect(items[0]?.title).toBe("続ける思考");
  expect(items[0]?.text).toBe("毎日やる！これだけ。");
  expect(items[1]?.text).toBe("「続ける」をラクにするのが「毎日やる」こと。\n複数行にまたがる引用。");
});

test("selectRandomHighlights は未通知が不足したときに2周目リセットして不足分を補充する", () => {
  const all = [
    { id: "a", title: "BookA", noteKey: "kindle/BookA.md", text: "A" },
    { id: "b", title: "BookA", noteKey: "kindle/BookA.md", text: "B" },
    { id: "c", title: "BookB", noteKey: "kindle/BookB.md", text: "C" },
    { id: "d", title: "BookB", noteKey: "kindle/BookB.md", text: "D" },
  ];

  const res = selectRandomHighlights({
    allHighlights: all,
    notifiedIds: ["a", "b", "c"],
    count: 3,
    random: () => 0,
  });

  expect(res.cycleReset).toBe(true);
  expect(res.selected).toHaveLength(3);
  expect(res.selected[0]?.id).toBe("d");
  expect(new Set(res.selected.map((item) => item.id)).size).toBe(3);
  expect(res.nextNotifiedIds).toEqual(res.selected.map((item) => item.id));
});

test("runKindleHighlightsLocal は3件を1通の LINE 通知で送り、連続実行で重複せず2周目に入る", async () => {
  const vault = await makeTempVault();
  const kindleDir = path.join(vault, "kindle");
  await mkdir(kindleDir, { recursive: true });

  await writeFile(
    path.join(kindleDir, "続ける思考.md"),
    `---\nAuthor: "井上新八"\n---\n#### Highlights & Notes\n\n> ハイライト1\n\n> ハイライト2\n`,
    "utf8",
  );
  await writeFile(
    path.join(kindleDir, "イシューからはじめよ.md"),
    `---\nAuthor: "安宅和人"\n---\n#### Highlights & Notes\n\n> ハイライト3\n\n> ハイライト4\n`,
    "utf8",
  );
  // .base ファイルは無視されること
  await writeFile(path.join(kindleDir, "Glasp Kindle Highlights.base"), "views: []\n", "utf8");

  const pushed: string[] = [];
  const settings = kindleHighlightsLocalSettingsFromEnv({ OBSIDIAN_VAULT_NAME: "ks-vault" });
  const credentials = { lineChannelAccessToken: "token", lineUserId: "user" };
  const lineClient = {
    push: async (text: string) => {
      pushed.push(text);
    },
  };

  // 1回目: 未通知 4 件から 3 件を選出
  const first = await runKindleHighlightsLocal({
    vaultPath: vault,
    settings,
    credentials,
    lineClient,
    random: () => 0,
    now: new Date("2026-12-07T22:00:00Z"),
  });

  expect(first.sent).toBe(true);
  expect(first.selectedCount).toBe(3);
  expect(first.totalHighlights).toBe(4);
  expect(first.cycleReset).toBe(false);
  expect(first.cycleCount).toBe(1);
  expect(pushed).toHaveLength(1);
  expect(pushed[0]).toContain("【Kindleハイライト】");
  expect(pushed[0]).not.toContain("obsidian://open");
  expect(pushed[0]).toContain("1. ");

  // 状態ファイルが保存されていること
  const statePath = path.join(kindleDir, ".notified-highlights.json");
  const savedState = JSON.parse(await readFile(statePath, "utf8")) as {
    notifiedIds: string[];
    cycleCount: number;
  };
  expect(savedState.notifiedIds).toHaveLength(3);
  expect(savedState.cycleCount).toBe(1);

  // 2回目: 残り 1 件 + 2 周目から 2 件補充
  const second = await runKindleHighlightsLocal({
    vaultPath: vault,
    settings,
    credentials,
    lineClient,
    random: () => 0,
    now: new Date("2026-12-08T22:00:00Z"),
  });

  expect(second.sent).toBe(true);
  expect(second.selectedCount).toBe(3);
  expect(second.cycleReset).toBe(true);
  expect(second.cycleCount).toBe(2);
  // 1回目で選ばれなかった残り1件が2回目の先頭に含まれること
  const firstIds = new Set(first.items.map((item) => item.id));
  expect(firstIds.has(second.items[0]?.id ?? "")).toBe(false);
  expect(new Set(second.items.map((item) => item.id)).size).toBe(3);
});

test("runKindleHighlightsLocal はハイライトが0件のとき LINE 送信しない", async () => {
  const vault = await makeTempVault();
  const pushed: string[] = [];

  const res = await runKindleHighlightsLocal({
    vaultPath: vault,
    settings: kindleHighlightsLocalSettingsFromEnv({}),
    credentials: { lineChannelAccessToken: "token", lineUserId: "user" },
    lineClient: {
      push: async (text) => {
        pushed.push(text);
      },
    },
  });

  expect(res.sent).toBe(false);
  expect(res.selectedCount).toBe(0);
  expect(res.message).toBeNull();
  expect(pushed).toHaveLength(0);
});

test("runKindleHighlightsLocal は LINE 送信失敗時に状態ファイルを更新しない", async () => {
  const vault = await makeTempVault();
  const kindleDir = path.join(vault, "kindle");
  await mkdir(kindleDir, { recursive: true });
  await writeFile(path.join(kindleDir, "テスト本.md"), "> テストハイライト\n", "utf8");

  await expect(
    runKindleHighlightsLocal({
      vaultPath: vault,
      settings: kindleHighlightsLocalSettingsFromEnv({}),
      credentials: { lineChannelAccessToken: "token", lineUserId: "user" },
      lineClient: {
        push: async () => {
          throw new Error("LINE API error");
        },
      },
    }),
  ).rejects.toThrow("LINE API error");

  const statePath = path.join(kindleDir, ".notified-highlights.json");
  await expect(readFile(statePath, "utf8")).rejects.toThrow();
});
