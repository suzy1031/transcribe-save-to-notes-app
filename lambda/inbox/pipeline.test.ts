import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { expect, test, vi } from "vitest";
import { IMAGE_MIME_JPEG, IMAGE_MIME_PNG } from "../../shared/const.ts";
import { extractNotesS3Targets, notesInboxSettingsFromEnv, runInboxWithMcp } from "./index.ts";

const baseSettings = notesInboxSettingsFromEnv({
  CLAUDE_MODEL_ID: "claude-sonnet-5-5",
  OBSIDIAN_DAILY_FOLDER: "00_daily_notes",
  NOTES_INBOX_BUCKET_NAME: "notes-inbox-bucket",
});

const baseCredentials = {
  anthropicApiKey: "sk-ant-test",
  lineChannelAccessToken: "",
  lineUserId: "",
  mcpAuthToken: "mcp-inbox-token",
};

function makeFakeS3(bytesByKey: Record<string, { bytes: Uint8Array; contentType?: string }> = {}) {
  const commands: unknown[] = [];
  return {
    commands,
    client: {
      send: vi.fn(async (command: unknown) => {
        commands.push(command);
        if (command instanceof GetObjectCommand) {
          const entry = bytesByKey[command.input.Key ?? ""] ?? {
            bytes: Buffer.from("png-bytes"),
            contentType: IMAGE_MIME_PNG,
          };
          return {
            ContentType: entry.contentType,
            Body: {
              transformToByteArray: async () => entry.bytes,
            },
          };
        }
        return {};
      }),
    },
  };
}

test("extractNotesS3Targets は notes_inbox/ 直下の画像（jpg/jpeg/png）のみを URL デコードして抽出する", () => {
  const targets = extractNotesS3Targets(
    {
      Records: [
        { s3: { bucket: { name: "notes-bucket" }, object: { key: "notes_inbox/%E3%83%A1%E3%83%A2+1.JPG" } } },
        { s3: { bucket: { name: "notes-bucket" }, object: { key: "notes_processed/old.png" } } },
        { s3: { bucket: { name: "notes-bucket" }, object: { key: "notes_inbox/readme.txt" } } },
        { s3: { bucket: { name: "notes-bucket" }, object: { key: "notes_inbox/nested/sub.png" } } },
      ],
    },
    "notes_inbox",
  );
  expect(targets).toEqual([
    {
      bucket: "notes-bucket",
      key: "notes_inbox/メモ 1.JPG",
      filename: "メモ 1.JPG",
    },
  ]);
});

test("runInboxWithMcp は対象レコードがないとき S3 も Claude API も呼ばず終了する", async () => {
  const s3 = makeFakeS3();
  let called = 0;
  const summary = await runInboxWithMcp({
    event: { Records: [] },
    context: { getRemainingTimeInMillis: () => 300_000 },
    settings: baseSettings,
    credentials: baseCredentials,
    s3Client: s3.client,
    fetchImpl: async () => {
      called += 1;
      return new Response("{}");
    },
  });

  expect(summary).toEqual({ processed: 0, failed: 0, skipped: 0, deferred: 0 });
  expect(s3.commands).toHaveLength(0);
  expect(called).toBe(0);
});

test("runInboxWithMcp は obsidian / line の mcp_servers で文字起こし後に notes_processed/ へ移動する", async () => {
  const s3 = makeFakeS3({
    "notes_inbox/note 1.jpg": {
      bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      contentType: IMAGE_MIME_JPEG,
    },
  });
  const requests: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
  const summary = await runInboxWithMcp({
    event: {
      Records: [{ s3: { bucket: { name: "notes-inbox-bucket" }, object: { key: "notes_inbox/note+1.jpg" } } }],
    },
    context: { getRemainingTimeInMillis: () => 300_000 },
    settings: baseSettings,
    credentials: baseCredentials,
    s3Client: s3.client,
    fetchImpl: async (_url, options) => {
      requests.push({
        headers: new Headers(options?.headers),
        body: JSON.parse(String(options?.body ?? "{}")),
      });
      return new Response(
        JSON.stringify({
          model: "claude-sonnet-5-5",
          usage: { input_tokens: 50, output_tokens: 20 },
          content: [{ type: "text", text: "完了" }],
        }),
        { status: 200 },
      );
    },
    recordUsage: async () => {},
  });

  expect(summary).toEqual({ processed: 1, failed: 0, skipped: 0, deferred: 0 });
  expect(requests).toHaveLength(1);
  expect(requests[0].headers.get("anthropic-beta")).toBe("mcp-client-2025-11-20");
  expect(requests[0].body.mcp_servers).toEqual([
    {
      type: "url",
      url: "https://obsidian.infra-practice.jp/",
      name: "obsidian-s3",
      authorization_token: "mcp-inbox-token",
    },
    {
      type: "url",
      url: "https://line.infra-practice.jp/",
      name: "line-notification",
      authorization_token: "mcp-inbox-token",
    },
  ]);

  expect(s3.commands).toHaveLength(3);
  expect(s3.commands[0]).toBeInstanceOf(GetObjectCommand);
  expect(s3.commands[1]).toBeInstanceOf(CopyObjectCommand);
  expect((s3.commands[1] as CopyObjectCommand).input).toEqual({
    Bucket: "notes-inbox-bucket",
    CopySource: "notes-inbox-bucket/notes_inbox/note%201.jpg",
    Key: "notes_processed/note 1.jpg",
  });
  expect(s3.commands[2]).toBeInstanceOf(DeleteObjectCommand);
  expect((s3.commands[2] as DeleteObjectCommand).input).toEqual({
    Bucket: "notes-inbox-bucket",
    Key: "notes_inbox/note 1.jpg",
  });
});

test("runInboxWithMcp はサイズ上限超過の画像をスキップする", async () => {
  const s3 = makeFakeS3({
    "notes_inbox/note.png": {
      bytes: Buffer.alloc(20),
      contentType: IMAGE_MIME_PNG,
    },
  });
  let called = 0;
  const summary = await runInboxWithMcp({
    event: {
      Records: [{ s3: { bucket: { name: "notes-inbox-bucket" }, object: { key: "notes_inbox/note.png" } } }],
    },
    context: { getRemainingTimeInMillis: () => 300_000 },
    settings: baseSettings,
    credentials: baseCredentials,
    s3Client: s3.client,
    maxImageBytes: 10,
    fetchImpl: async () => {
      called += 1;
      return new Response("{}");
    },
  });

  expect(summary).toEqual({ processed: 0, failed: 0, skipped: 1, deferred: 0 });
  expect(called).toBe(0);
  expect(s3.commands).toHaveLength(1);
});

test("runInboxWithMcp は残り時間不足のとき残件を deferred にして中断する", async () => {
  const s3 = makeFakeS3();
  const summary = await runInboxWithMcp({
    event: {
      Records: [
        { s3: { bucket: { name: "notes-inbox-bucket" }, object: { key: "notes_inbox/a.png" } } },
        { s3: { bucket: { name: "notes-inbox-bucket" }, object: { key: "notes_inbox/b.png" } } },
      ],
    },
    context: { getRemainingTimeInMillis: () => 10_000 },
    settings: baseSettings,
    credentials: baseCredentials,
    s3Client: s3.client,
  });

  expect(summary).toEqual({ processed: 0, failed: 0, skipped: 0, deferred: 2 });
  expect(s3.commands).toHaveLength(0);
});

test("runInboxWithMcp は Claude API 失敗時に failed をカウントし notes_inbox/ から削除しない", async () => {
  const s3 = makeFakeS3();
  const summary = await runInboxWithMcp({
    event: {
      Records: [{ s3: { bucket: { name: "notes-inbox-bucket" }, object: { key: "notes_inbox/note.png" } } }],
    },
    context: { getRemainingTimeInMillis: () => 300_000 },
    settings: baseSettings,
    credentials: baseCredentials,
    s3Client: s3.client,
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429 }),
    recordUsage: async () => {},
  });

  expect(summary).toEqual({ processed: 0, failed: 1, skipped: 0, deferred: 0 });
  expect(s3.commands).toHaveLength(1);
  expect(s3.commands[0]).toBeInstanceOf(GetObjectCommand);
});
