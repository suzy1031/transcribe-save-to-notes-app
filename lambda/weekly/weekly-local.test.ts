import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { EMPTY_WEEK_MESSAGE } from "../../shared/line/helper.ts";
import { createLocalObsidianClient } from "../../shared/obsidian/local-obsidian.ts";
import { tokyoDate } from "../../shared/tokyo-date.ts";
import { createdSinceDate, runWeeklyLocal, weeklySettingsFromEnv } from "./weekly-local.ts";

const tempDirs: string[] = [];

async function makeTempVault(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "weekly-local-test-"));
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

test("createdSinceDate は実行日から7日前の東京日付を返す", () => {
  const target = new Date("2026-11-01T00:00:00Z");
  expect(tokyoDate(target)).toBe("2026-11-01");
  expect(createdSinceDate(target)).toBe("2026-10-25");
});

test("runWeeklyLocal は対象ノートが 0 件のとき EMPTY_WEEK_MESSAGE を LINE 送信して終了する", async () => {
  const vault = await makeTempVault();
  const pushed: string[] = [];
  const fetchSpy = vi.fn();

  const res = await runWeeklyLocal({
    vaultPath: vault,
    settings: weeklySettingsFromEnv({}),
    credentials: {
      anthropicApiKey: "sk-ant-test",
      lineChannelAccessToken: "line-token",
      lineUserId: "line-user",
    },
    lineClient: {
      push: async (text) => {
        pushed.push(text);
      },
    },
    now: new Date("2026-12-03T00:00:00Z"),
    fetchImpl: fetchSpy as unknown as typeof fetch,
  });

  expect(res).toEqual({
    noteCount: 0,
    summaryKey: null,
    summaryText: EMPTY_WEEK_MESSAGE,
    usageReportSent: false,
  });
  expect(pushed).toEqual([EMPTY_WEEK_MESSAGE]);
  expect(fetchSpy).not.toHaveBeenCalled();
});

test("runWeeklyLocal はローカル Vault のノートを要約して直接保存し、LINE と利用量レポートを送信する", async () => {
  const vault = await makeTempVault();
  const obsidian = createLocalObsidianClient({ vaultPath: vault });
  await obsidian.createNote({
    folder: "00_daily_notes",
    title: "2026-11-30",
    markdown: "- 設計レビュー完了",
    date: "2026-11-30",
    tags: ["daily"],
  });
  await obsidian.createNote({
    folder: "00_daily_notes",
    title: "2026-11-10",
    markdown: "期間外の古いノート",
    date: "2026-11-10",
    tags: ["daily"],
  });

  const pushed: string[] = [];
  const claudeRequests: Array<{ body: Record<string, unknown> }> = [];
  const res = await runWeeklyLocal({
    vaultPath: vault,
    settings: weeklySettingsFromEnv({}),
    credentials: {
      anthropicApiKey: "sk-ant-test",
      lineChannelAccessToken: "line-token",
      lineUserId: "line-user",
      mcpAuthToken: "mcp-token",
    },
    lineClient: {
      push: async (text) => {
        pushed.push(text);
      },
    },
    now: new Date("2026-12-03T00:00:00Z"), // JST: 2026-12-03 09:00
    fetchImpl: async (url, options) => {
      const targetUrl = String(url);
      if (targetUrl.startsWith("https://usage.infra-practice.jp/")) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              content: [
                { type: "text", text: JSON.stringify({ item: { pk: "2026-W49" }, report: "今週の利用量: ¥120" }) },
              ],
            },
          }),
          { status: 200 },
        );
      }
      claudeRequests.push({ body: JSON.parse(String(options?.body ?? "{}")) });
      return new Response(
        JSON.stringify({
          model: "claude-haiku-5-5",
          usage: { input_tokens: 100, output_tokens: 40 },
          content: [{ type: "text", text: "【週次ノートまとめ】\n設計レビュー完了" }],
        }),
        { status: 200 },
      );
    },
    recordUsage: async () => {},
  });

  expect(res).toEqual({
    noteCount: 1,
    summaryKey: "daily_note_summaries/週次まとめ 2026-12-03.md",
    summaryText: "【週次ノートまとめ】\n設計レビュー完了",
    usageReportSent: true,
  });

  const promptContent = (claudeRequests[0].body.messages as Array<{ content: string }>)[0].content;
  expect(promptContent).toContain("設計レビュー完了");
  expect(promptContent).not.toContain("期間外の古いノート");

  const savedFile = await readFile(path.join(vault, "daily_note_summaries", "週次まとめ 2026-12-03.md"), "utf8");
  expect(savedFile).toContain('title: "週次まとめ 2026-12-03"');
  expect(savedFile).toContain("date: 2026-12-03");
  expect(savedFile).toContain("【週次ノートまとめ】\n設計レビュー完了");

  expect(pushed).toEqual(["【週次ノートまとめ】\n設計レビュー完了", "今週の利用量: ¥120"]);
});
