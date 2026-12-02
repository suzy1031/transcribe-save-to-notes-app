import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { createLocalObsidianClient } from "./local-obsidian.ts";

const tempDirs: string[] = [];

async function makeTempVault(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "local-obsidian-test-"));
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

test("createNote / saveOrAppendNote / readMarkdown はローカル Vault に frontmatter 付きで読み書きする", async () => {
  const vault = await makeTempVault();
  const client = createLocalObsidianClient({ vaultPath: vault });

  const key = await client.createNote({
    folder: "00_daily_notes",
    title: "2026-12-03",
    markdown: "# 朝のメモ\n- [ ] テスト",
    date: "2026-12-03",
    tags: ["daily"],
  });
  expect(key).toBe("00_daily_notes/2026-12-03.md");
  expect(await client.readMarkdown(key)).toBe("# 朝のメモ\n- [ ] テスト");

  await client.saveOrAppendNote({
    folder: "00_daily_notes",
    title: "2026-12-03",
    markdown: "# 夜のメモ\n完了",
  });
  expect(await client.readMarkdown(key)).toBe("# 朝のメモ\n- [ ] テスト\n\n# 夜のメモ\n完了");
});

test("listNotes はファイル名・frontmatter の日付で createdDate を判定し範囲フィルタできる", async () => {
  const vault = await makeTempVault();
  const client = createLocalObsidianClient({ vaultPath: vault });

  await client.createNote({
    folder: "daily_note_summaries",
    title: "週次まとめ 2026-11-26",
    markdown: "先週分",
    date: "2026-11-26",
    tags: ["weekly-summary"],
  });
  await client.createNote({
    folder: "daily_note_summaries",
    title: "週次まとめ 2026-12-03",
    markdown: "今週分",
    date: "2026-12-03",
    tags: ["weekly-summary"],
  });
  // frontmatter の date のみを持つノート（タイトルに日付なし）
  await writeFile(
    path.join(vault, "daily_note_summaries", "custom-title.md"),
    "---\ntitle: custom\ndate: 2026-11-20\n---\n\n本文\n",
    "utf8",
  );

  const allNotes = await client.listNotes({ folder: "daily_note_summaries" });
  expect(allNotes.map((n) => ({ key: n.key, createdDate: n.createdDate }))).toEqual([
    { key: "daily_note_summaries/custom-title.md", createdDate: "2026-11-20" },
    { key: "daily_note_summaries/週次まとめ 2026-11-26.md", createdDate: "2026-11-26" },
    { key: "daily_note_summaries/週次まとめ 2026-12-03.md", createdDate: "2026-12-03" },
  ]);

  const filtered = await client.listNotes({
    folder: "daily_note_summaries",
    createdDateGte: "2026-11-26",
    createdDateLte: "2026-11-26",
  });
  expect(filtered.map((n) => n.title)).toEqual(["週次まとめ 2026-11-26"]);
});

test("listNotes は存在しないフォルダに対して空配列を返す", async () => {
  const vault = await makeTempVault();
  const client = createLocalObsidianClient({ vaultPath: vault });
  expect(await client.listNotes({ folder: "non_existent" })).toEqual([]);
});
