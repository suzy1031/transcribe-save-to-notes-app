import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { EMPTY_REMINDER_MESSAGE } from "../../shared/line/helper.ts";
import { createLocalObsidianClient } from "../../shared/obsidian/local-obsidian.ts";
import { tokyoDate } from "../../shared/tokyo-date.ts";
import {
  reminderSettingsFromEnv,
  reminderTargetDate,
  reminderTitleCandidates,
  runReminderLocal,
} from "./reminder-local.ts";

const tempDirs: string[] = [];

async function makeTempVault(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "reminder-local-test-"));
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

test("reminderTargetDate は実行日から7日前の東京日付を返す", () => {
  const sundayNov8 = new Date("2026-11-07T15:00:00Z");
  expect(tokyoDate(sundayNov8)).toBe("2026-11-08");
  expect(reminderTargetDate(sundayNov8)).toBe("2026-11-01");
});

test("reminderTitleCandidates はゼロ埋めと非ゼロ埋めのタイトル候補を返す", () => {
  expect(reminderTitleCandidates("2026-11-01")).toEqual(["週次まとめ 2026-11-01", "週次まとめ 2026-11-1"]);
  expect(reminderTitleCandidates("2026-09-07")).toEqual(["週次まとめ 2026-09-07", "週次まとめ 2026-9-7"]);
});

test("runReminderLocal は前週の週次まとめを検索しディープリンク付きで LINE 送信する", async () => {
  const vault = await makeTempVault();
  const obsidian = createLocalObsidianClient({ vaultPath: vault });
  await obsidian.createNote({
    folder: "daily_note_summaries",
    title: "週次まとめ 2026-11-26",
    markdown: "まとめ本文",
    date: "2026-11-26",
    tags: ["weekly-summary"],
  });

  const pushed: string[] = [];
  const res = await runReminderLocal({
    vaultPath: vault,
    settings: reminderSettingsFromEnv({ OBSIDIAN_VAULT_NAME: "ks-vault" }),
    credentials: {
      lineChannelAccessToken: "line-token",
      lineUserId: "line-user",
    },
    lineClient: {
      push: async (text) => {
        pushed.push(text);
      },
    },
    now: new Date("2026-12-03T00:00:00Z"), // 7日前: 2026-11-26
  });

  expect(res).toEqual({
    found: true,
    noteKey: "daily_note_summaries/週次まとめ 2026-11-26.md",
    message:
      "【リマインダー】\n週次まとめ 2026-11-26\nobsidian://open?vault=ks-vault&file=daily_note_summaries%2F%E9%80%B1%E6%AC%A1%E3%81%BE%E3%81%A8%E3%82%81%202026-11-26",
  });
  expect(pushed).toEqual([res.message]);
});

test("runReminderLocal は日付不一致時もタイトル一致フォールバックで見つける", async () => {
  const vault = await makeTempVault();
  const obsidian = createLocalObsidianClient({ vaultPath: vault });
  await obsidian.createNote({
    folder: "daily_note_summaries",
    title: "placeholder",
    markdown: "dummy",
    date: "2026-11-25",
  });
  await writeFile(
    path.join(vault, "daily_note_summaries", "週次まとめ 2026-11-26.md"),
    "---\ntitle: 週次まとめ 2026-11-26\ndate: 2026-11-25\n---\n\n本文\n",
    "utf8",
  );

  const pushed: string[] = [];
  const res = await runReminderLocal({
    vaultPath: vault,
    settings: reminderSettingsFromEnv({ OBSIDIAN_VAULT_NAME: "ks-vault" }),
    credentials: {
      lineChannelAccessToken: "line-token",
      lineUserId: "line-user",
    },
    lineClient: {
      push: async (text) => {
        pushed.push(text);
      },
    },
    now: new Date("2026-12-03T00:00:00Z"),
  });

  expect(res.found).toBe(true);
  expect(res.noteKey).toBe("daily_note_summaries/週次まとめ 2026-11-26.md");
  expect(pushed).toHaveLength(1);
});

test("runReminderLocal は対象まとめが無いとき EMPTY_REMINDER_MESSAGE を送信する", async () => {
  const vault = await makeTempVault();
  const pushed: string[] = [];
  const res = await runReminderLocal({
    vaultPath: vault,
    settings: reminderSettingsFromEnv({}),
    credentials: {
      lineChannelAccessToken: "line-token",
      lineUserId: "line-user",
    },
    lineClient: {
      push: async (text) => {
        pushed.push(text);
      },
    },
    now: new Date("2026-12-03T00:00:00Z"),
  });

  expect(res).toEqual({
    found: false,
    noteKey: null,
    message: EMPTY_REMINDER_MESSAGE,
  });
  expect(pushed).toEqual([EMPTY_REMINDER_MESSAGE]);
});
