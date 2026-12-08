import { describe, expect, it } from "vitest";
import type { ObsidianClient, ObsidianListedNote } from "../../interfaces/obsidian.ts";
import { buildNoteKey, stripFrontmatter } from "../../shared/obsidian/helper.ts";
import { createStudyRecordFetchHandler } from "./study-record.ts";

function createInMemoryObsidianClient(initialNotes: Record<string, string> = {}): {
  client: ObsidianClient;
  notes: Map<string, string>;
} {
  const notes = new Map<string, string>(Object.entries(initialNotes));

  const client: ObsidianClient = {
    async createNote({ folder, title, markdown }) {
      const key = buildNoteKey(folder, title);
      notes.set(key, markdown);
      return key;
    },
    async saveOrAppendNote({ folder, title, markdown }) {
      const key = buildNoteKey(folder, title);
      notes.set(key, markdown);
      return key;
    },
    async listNotes({ folder }) {
      const prefix = `${folder.replace(/^\/+|\/+$/g, "")}/`;
      const result: ObsidianListedNote[] = [];
      for (const key of notes.keys()) {
        if (!key.startsWith(prefix) || !key.endsWith(".md")) continue;
        const relative = key.slice(prefix.length);
        if (relative.includes("/")) continue;
        result.push({
          id: key,
          key,
          title: relative.slice(0, -3),
          createdDate: "2026-12-08",
        });
      }
      return result.sort((a, b) => a.key.localeCompare(b.key));
    },
    async readMarkdown(key: string) {
      const content = notes.get(key);
      if (content === undefined) {
        const err = new Error("Not found") as Error & { name: string };
        err.name = "NoSuchKey";
        throw err;
      }
      return stripFrontmatter(content);
    },
  };

  return { client, notes };
}

describe("createStudyRecordFetchHandler", () => {
  it("POST 以外は 405 を返す", async () => {
    const { client } = createInMemoryObsidianClient();
    const handler = createStudyRecordFetchHandler({
      obsidianClient: client,
      resolveAuthToken: async () => "secret-token",
    });

    const res = await handler.fetch(new Request("https://study-record.example.com/", { method: "GET" }));
    expect(res.status).toBe(405);
  });

  it("Bearer トークンが不正または未指定なら 401 を返す", async () => {
    const { client } = createInMemoryObsidianClient();
    const handler = createStudyRecordFetchHandler({
      obsidianClient: client,
      resolveAuthToken: async () => "secret-token",
    });

    const res = await handler.fetch(
      new Request("https://study-record.example.com/", {
        method: "POST",
        headers: { Authorization: "Bearer wrong-token", "Content-Type": "application/json" },
        body: JSON.stringify({ date: "2026-12-08", hours: 1.5 }),
      }),
    );
    expect(res.status).toBe(401);
  });

  it("不正な入力（範囲外・0.5刻み以外・不正日付）は 400 を返す", async () => {
    const { client } = createInMemoryObsidianClient();
    const handler = createStudyRecordFetchHandler({
      obsidianClient: client,
      resolveAuthToken: async () => "secret-token",
    });

    const res = await handler.fetch(
      new Request("https://study-record.example.com/", {
        method: "POST",
        headers: { Authorization: "Bearer secret-token", "Content-Type": "application/json" },
        body: JSON.stringify({ date: "2026-12-08", hours: 5.5 }),
      }),
    );
    expect(res.status).toBe(400);
  });

  it("新規月次ファイル作成・同日加算・別月含む total.md 集計を行う", async () => {
    const { client, notes } = createInMemoryObsidianClient({
      "02_study/00_record/2026-11-rec.md": [
        "# 2026-11 学習記録",
        "",
        "| 日付 | 学習時間 (h) |",
        "| :--- | ---: |",
        "| 2026-11-20 | 3.0 |",
        "| 2026-11-25 | 2.0 |",
      ].join("\n"),
      "02_study/00_record/AWS資格メモ.md": "# 無関係な学習メモ\n",
    });

    const handler = createStudyRecordFetchHandler({
      obsidianClient: client,
      resolveAuthToken: async () => "secret-token",
      now: () => new Date("2026-12-08T00:00:00Z"),
    });

    // 1回目: 2026-12-08 に 1.5h を記録
    const res1 = await handler.fetch(
      new Request("https://study-record.example.com/", {
        method: "POST",
        headers: { Authorization: "Bearer secret-token", "Content-Type": "application/json" },
        body: JSON.stringify({ date: "2026/12/8", hours: "1.5" }),
      }),
    );
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as Record<string, unknown>;
    expect(body1).toMatchObject({
      status: "saved",
      date: "2026-12-08",
      addedHours: 1.5,
      dayTotalHours: 1.5,
      month: "2026-12",
      monthlyTotalHours: 1.5,
      grandTotalHours: 6.5,
      recordKey: "02_study/00_record/2026-12-rec.md",
      totalKey: "02_study/00_record/total.md",
    });

    // 2回目: 同日 2026-12-08 に 2.0h を加算
    const res2 = await handler.fetch(
      new Request("https://study-record.example.com/", {
        method: "POST",
        headers: { Authorization: "Bearer secret-token", "Content-Type": "application/json" },
        body: JSON.stringify({ date: "2026-12-08", hours: 2.0 }),
      }),
    );
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as Record<string, unknown>;
    expect(body2).toMatchObject({
      dayTotalHours: 3.5,
      monthlyTotalHours: 3.5,
      grandTotalHours: 8.5,
    });

    // 3回目: 別日 2026-12-01 に 1.0h を追加 → 日付昇順 & 折れ線グラフ
    const res3 = await handler.fetch(
      new Request("https://study-record.example.com/", {
        method: "POST",
        headers: { Authorization: "Bearer secret-token", "Content-Type": "application/json" },
        body: JSON.stringify({ date: "2026-12-01", hours: 1.0 }),
      }),
    );
    expect(res3.status).toBe(200);

    const decNote = notes.get("02_study/00_record/2026-12-rec.md") ?? "";
    expect(decNote).toContain("| 2026-12-01 | 1.0 |\n| 2026-12-08 | 3.5 |");
    expect(decNote).toContain("**月合計: 4.5 時間**");
    expect(decNote).toContain("line [1.0, 3.5]");

    const totalNote = notes.get("02_study/00_record/total.md") ?? "";
    expect(totalNote).toContain("**累計学習時間: 9.5 時間**");
    expect(totalNote).toContain("| 2026-11 | 5.0 |");
    expect(totalNote).toContain("| 2026-12 | 4.5 |");
    expect(totalNote).toContain("line [5.0, 4.5]");
  });

  it("Bun Lambda レイヤーの request.aws イベントラッパー（Base64 ボディ）を復号して処理できる", async () => {
    const { client } = createInMemoryObsidianClient();
    const handler = createStudyRecordFetchHandler({
      obsidianClient: client,
      resolveAuthToken: async () => "secret-token",
    });

    const req = new Request("https://study-record.example.com/", {
      method: "POST",
      headers: { Authorization: "Bearer secret-token", "Content-Type": "application/json" },
      body: "placeholder",
    }) as Request & { aws?: unknown };
    req.aws = {
      requestContext: { http: { method: "POST" } },
      headers: { authorization: "Bearer secret-token", "content-type": "application/json" },
      isBase64Encoded: true,
      body: Buffer.from(JSON.stringify({ date: "2026-12-08", hours: 0.5 }), "utf8").toString("base64"),
    };

    const res = await handler.fetch(req);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.dayTotalHours).toBe(0.5);
  });

  it("total.md にのみ記録された過去月（rec ファイルなし）を保持したまま累計を再計算する", async () => {
    const { client, notes } = createInMemoryObsidianClient({
      "02_study/00_record/total.md": [
        "# 累計学習時間",
        "",
        "**累計学習時間: 114.0 時間**",
        "",
        "| 年月 | 学習時間 (h) |",
        "| :--- | ---: |",
        "| 2020-09 | 17.5 |",
        "| 2020-10 | 94.5 |",
        "| 2026-12 | 2.0 |",
      ].join("\n"),
      "02_study/00_record/2026-12-rec.md": [
        "# 2026-12 学習記録",
        "",
        "| 日付 | 学習時間 (h) |",
        "| :--- | ---: |",
        "| 2026-12-08 | 2.0 |",
      ].join("\n"),
    });

    const handler = createStudyRecordFetchHandler({
      obsidianClient: client,
      resolveAuthToken: async () => "secret-token",
      now: () => new Date("2026-12-08T00:00:00Z"),
    });

    const res = await handler.fetch(
      new Request("https://study-record.example.com/", {
        method: "POST",
        headers: { Authorization: "Bearer secret-token", "Content-Type": "application/json" },
        body: JSON.stringify({ date: "2026-12-08", hours: 1.0 }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      dayTotalHours: 3.0,
      monthlyTotalHours: 3.0,
      grandTotalHours: 115.0,
    });

    const totalNote = notes.get("02_study/00_record/total.md") ?? "";
    expect(totalNote).toContain("| 2020-09 | 17.5 |");
    expect(totalNote).toContain("| 2020-10 | 94.5 |");
    expect(totalNote).toContain("| 2026-12 | 3.0 |");
    expect(totalNote).toContain("**累計学習時間: 115.0 時間**");
  });
});
