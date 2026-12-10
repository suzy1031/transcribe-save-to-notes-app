import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { expect, test, vi } from "vitest";
import {
  CLAUDE_API_URL,
  IMAGE_MIME_JPEG,
  IMAGE_MIME_PNG,
  MAX_PDF_TRANSCRIPTION_TOKENS,
  PDF_CONTENT_TYPE,
  TYPESAFE_SYSTEM_ONE_URL,
} from "../../shared/const.ts";
import { extractNotesS3Targets, notesInboxSettingsFromEnv, runInboxWithMcp } from "./index.ts";

const baseSettings = notesInboxSettingsFromEnv({
  CLAUDE_MODEL_ID: "claude-sonnet-5-5",
  NOTES_BUCKET_NAME: "notes-vault-bucket",
  OBSIDIAN_VAULT_NAME: "ks-vault",
  OBSIDIAN_DAILY_FOLDER: "00_daily_notes",
  OBSIDIAN_INBOX_FOLDER: "01_inbox",
  NOTES_INBOX_BUCKET_NAME: "notes-inbox-bucket",
});

const baseCredentials = {
  anthropicApiKey: "sk-ant-test",
  lineChannelAccessToken: "line-token",
  lineUserId: "line-user",
  typesafeApiKey: "ts-api-key",
};

function makeFakeS3({
  bytesByKey = {},
  vaultNotesByPrefix = {},
}: {
  bytesByKey?: Record<string, { bytes: Uint8Array; contentType?: string }>;
  vaultNotesByPrefix?: Record<string, string[]>;
} = {}) {
  const commands: unknown[] = [];
  return {
    commands,
    client: {
      send: vi.fn(async (command: unknown) => {
        commands.push(command);
        if (command instanceof GetObjectCommand) {
          if (command.input.Bucket === "notes-vault-bucket") {
            const err = new Error("NoSuchKey") as Error & { name: string };
            err.name = "NoSuchKey";
            throw err;
          }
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
        if (command instanceof ListObjectsV2Command) {
          const prefix = command.input.Prefix ?? "";
          const keys = vaultNotesByPrefix[prefix] ?? [];
          return {
            Contents: keys.map((Key) => ({ Key, LastModified: new Date("2026-12-05T00:00:00Z") })),
            IsTruncated: false,
          };
        }
        return {};
      }),
    },
  };
}

test("extractNotesS3Targets は notes_inbox/ 直下の画像・PDF（jpg/jpeg/png/pdf）のみを URL デコードして抽出する", () => {
  const targets = extractNotesS3Targets(
    {
      Records: [
        { s3: { bucket: { name: "notes-bucket" }, object: { key: "notes_inbox/%E3%83%A1%E3%83%A2+1.JPG" } } },
        {
          s3: {
            bucket: { name: "notes-bucket" },
            object: { key: "notes_inbox/%E6%8A%80%E8%A1%93%E8%A8%98%E4%BA%8B.PDF" },
          },
        },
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
    {
      bucket: "notes-bucket",
      key: "notes_inbox/技術記事.PDF",
      filename: "技術記事.PDF",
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

test("runInboxWithMcp は daily 判定時に 00_daily_notes/{date}.md へ追記保存し LINE 通知後に移動する", async () => {
  const s3 = makeFakeS3({
    bytesByKey: {
      "notes_inbox/note 1.jpg": {
        bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
        contentType: IMAGE_MIME_JPEG,
      },
    },
  });
  const lineMessages: string[] = [];
  const summary = await runInboxWithMcp({
    event: {
      Records: [{ s3: { bucket: { name: "notes-inbox-bucket" }, object: { key: "notes_inbox/note+1.jpg" } } }],
    },
    context: { getRemainingTimeInMillis: () => 300_000 },
    settings: baseSettings,
    credentials: baseCredentials,
    s3Client: s3.client,
    lineClient: {
      push: async (text) => {
        lineMessages.push(text);
      },
    },
    fetchImpl: async (url) => {
      if (String(url) === CLAUDE_API_URL) {
        return new Response(
          JSON.stringify({
            model: "claude-sonnet-5-5",
            usage: { input_tokens: 50, output_tokens: 20 },
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  date: "2026-12-06",
                  topicTitle: "2026-12-06",
                  markdown: "## 今日の振り返り\n- ランニングした",
                }),
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (String(url) === TYPESAFE_SYSTEM_ONE_URL) {
        return new Response(
          JSON.stringify({
            model: "jev-latest",
            answers: {
              is_categorizable: { type: "noul", noul: 0.95 },
              target_folder: { type: "choice", choice: "daily", probabilities: { daily: 0.94 } },
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${String(url)}`);
    },
    recordUsage: async () => {},
  });

  expect(summary).toEqual({ processed: 1, failed: 0, skipped: 0, deferred: 0 });
  const putCommand = s3.commands.find((cmd) => cmd instanceof PutObjectCommand) as PutObjectCommand;
  expect(putCommand.input.Bucket).toBe("notes-vault-bucket");
  expect(putCommand.input.Key).toBe("00_daily_notes/2026-12-06.md");
  expect(String(putCommand.input.Body)).toContain("  - daily");
  expect(String(putCommand.input.Body)).toContain("## 今日の振り返り");

  const copyCommand = s3.commands.find((cmd) => cmd instanceof CopyObjectCommand) as CopyObjectCommand;
  expect(copyCommand.input).toEqual({
    Bucket: "notes-inbox-bucket",
    CopySource: "notes-inbox-bucket/notes_inbox/note%201.jpg",
    Key: "notes_processed/note 1.jpg",
  });
  const deleteCommand = s3.commands.find((cmd) => cmd instanceof DeleteObjectCommand) as DeleteObjectCommand;
  expect(deleteCommand.input).toEqual({
    Bucket: "notes-inbox-bucket",
    Key: "notes_inbox/note 1.jpg",
  });
  expect(lineMessages).toHaveLength(1);
  expect(lineMessages[0]).toContain("保存先: 00_daily_notes/2026-12-06");
});

test("runInboxWithMcp は study 判定時に 02_study/{topicTitle}.md へ新規保存し同名衝突時は日付サフィックスを付ける", async () => {
  const s3 = makeFakeS3({
    vaultNotesByPrefix: {
      "02_study/": ["02_study/TypeScript設計.md"],
    },
  });
  const lineMessages: string[] = [];
  const summary = await runInboxWithMcp({
    event: {
      Records: [{ s3: { bucket: { name: "notes-inbox-bucket" }, object: { key: "notes_inbox/study.png" } } }],
    },
    context: { getRemainingTimeInMillis: () => 300_000 },
    settings: baseSettings,
    credentials: baseCredentials,
    s3Client: s3.client,
    lineClient: {
      push: async (text) => {
        lineMessages.push(text);
      },
    },
    now: new Date("2026-12-06T00:00:00Z"),
    fetchImpl: async (url) => {
      if (String(url) === CLAUDE_API_URL) {
        return new Response(
          JSON.stringify({
            model: "claude-sonnet-5-5",
            usage: { input_tokens: 50, output_tokens: 20 },
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  date: null,
                  topicTitle: "TypeScript設計",
                  markdown: "# TypeScript 設計メモ\n- 型を厳格にする",
                }),
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (String(url) === TYPESAFE_SYSTEM_ONE_URL) {
        return new Response(
          JSON.stringify({
            model: "jev-latest",
            answers: {
              is_categorizable: { type: "noul", noul: 0.92 },
              target_folder: { type: "choice", choice: "study", probabilities: { study: 0.91 } },
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${String(url)}`);
    },
    recordUsage: async () => {},
  });

  expect(summary).toEqual({ processed: 1, failed: 0, skipped: 0, deferred: 0 });
  const putCommand = s3.commands.find((cmd) => cmd instanceof PutObjectCommand) as PutObjectCommand;
  expect(putCommand.input.Key).toBe("02_study/TypeScript設計_2026-12-06.md");
  expect(String(putCommand.input.Body)).toContain("  - study");
  expect(lineMessages[0]).toContain("保存先: 02_study/TypeScript設計_2026-12-06");
});

test("runInboxWithMcp は Jev 判定保留時に 01_inbox/{topicTitle}.md へフォールバック保存する", async () => {
  const s3 = makeFakeS3();
  const summary = await runInboxWithMcp({
    event: {
      Records: [{ s3: { bucket: { name: "notes-inbox-bucket" }, object: { key: "notes_inbox/misc.png" } } }],
    },
    context: { getRemainingTimeInMillis: () => 300_000 },
    settings: baseSettings,
    credentials: baseCredentials,
    s3Client: s3.client,
    lineClient: { push: async () => {} },
    now: new Date("2026-12-06T00:00:00Z"),
    fetchImpl: async (url) => {
      if (String(url) === CLAUDE_API_URL) {
        return new Response(
          JSON.stringify({
            model: "claude-sonnet-5-5",
            usage: { input_tokens: 50, output_tokens: 20 },
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  date: null,
                  topicTitle: "雑記メモ",
                  markdown: "いろいろメモ",
                }),
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (String(url) === TYPESAFE_SYSTEM_ONE_URL) {
        return new Response(
          JSON.stringify({
            model: "jev-latest",
            answers: {
              is_categorizable: { type: "noul", noul: 0.5 },
              target_folder: { type: "choice", choice: "ideas", probabilities: { ideas: 0.6 } },
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${String(url)}`);
    },
    recordUsage: async () => {},
  });

  expect(summary).toEqual({ processed: 1, failed: 0, skipped: 0, deferred: 0 });
  const putCommand = s3.commands.find((cmd) => cmd instanceof PutObjectCommand) as PutObjectCommand;
  expect(putCommand.input.Key).toBe("01_inbox/雑記メモ.md");
});

test("runInboxWithMcp はサイズ上限超過の画像をスキップする", async () => {
  const s3 = makeFakeS3({
    bytesByKey: {
      "notes_inbox/note.png": {
        bytes: Buffer.alloc(20),
        contentType: IMAGE_MIME_PNG,
      },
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

test("runInboxWithMcp は Claude API や Jev API 失敗時に failed をカウントし notes_inbox/ から削除しない", async () => {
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

test("runInboxWithMcp は複数ページ PDF を Claude document ブロックで読み取り 1 つのノートとして保存する", async () => {
  const pdfBytes = Buffer.from("%PDF-1.4\n%multi-page\n%%EOF\n", "utf8");
  const s3 = makeFakeS3({
    bytesByKey: {
      "notes_inbox/ai-review.pdf": {
        bytes: pdfBytes,
        contentType: PDF_CONTENT_TYPE,
      },
    },
  });
  let claudeRequestBody: Record<string, unknown> | undefined;
  const lineMessages: string[] = [];

  const summary = await runInboxWithMcp({
    event: {
      Records: [{ s3: { bucket: { name: "notes-inbox-bucket" }, object: { key: "notes_inbox/ai-review.pdf" } } }],
    },
    context: { getRemainingTimeInMillis: () => 300_000 },
    settings: baseSettings,
    credentials: baseCredentials,
    s3Client: s3.client,
    lineClient: {
      push: async (text) => {
        lineMessages.push(text);
      },
    },
    now: new Date("2026-12-10T00:00:00Z"),
    fetchImpl: async (url, init) => {
      if (String(url) === CLAUDE_API_URL) {
        claudeRequestBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            model: "claude-sonnet-5-5",
            usage: { input_tokens: 300, output_tokens: 150 },
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  date: "2026-12-09",
                  topicTitle: "AI時代のレビューを考える",
                  markdown:
                    "# 責任から検証へ — AI 時代のレビューを考える\n\n出典: [Qiita](https://qiita.com/pyto86pri)",
                }),
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (String(url) === TYPESAFE_SYSTEM_ONE_URL) {
        return new Response(
          JSON.stringify({
            model: "jev-latest",
            answers: {
              is_categorizable: { type: "noul", noul: 0.96 },
              target_folder: { type: "choice", choice: "study", probabilities: { study: 0.95 } },
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${String(url)}`);
    },
    recordUsage: async () => {},
  });

  expect(summary).toEqual({ processed: 1, failed: 0, skipped: 0, deferred: 0 });
  expect(claudeRequestBody?.max_tokens).toBe(MAX_PDF_TRANSCRIPTION_TOKENS);
  const messages = claudeRequestBody?.messages as Array<{ content: Array<Record<string, unknown>> }>;
  expect(messages[0].content[0]).toEqual({
    type: "document",
    source: {
      type: "base64",
      media_type: PDF_CONTENT_TYPE,
      data: pdfBytes.toString("base64"),
    },
  });

  const putCommand = s3.commands.find((cmd) => cmd instanceof PutObjectCommand) as PutObjectCommand;
  expect(putCommand.input.Key).toBe("02_study/AI時代のレビューを考える.md");
  expect(String(putCommand.input.Body)).toContain("出典: [Qiita](https://qiita.com/pyto86pri)");

  const copyCommand = s3.commands.find((cmd) => cmd instanceof CopyObjectCommand) as CopyObjectCommand;
  expect(copyCommand.input.Key).toBe("notes_processed/ai-review.pdf");
  expect(lineMessages[0]).toContain("保存先: 02_study/AI時代のレビューを考える");
});

test("runInboxWithMcp はサイズ上限超過の PDF をスキップする", async () => {
  const s3 = makeFakeS3({
    bytesByKey: {
      "notes_inbox/large.pdf": {
        bytes: Buffer.alloc(30),
        contentType: PDF_CONTENT_TYPE,
      },
    },
  });
  let called = 0;
  const summary = await runInboxWithMcp({
    event: {
      Records: [{ s3: { bucket: { name: "notes-inbox-bucket" }, object: { key: "notes_inbox/large.pdf" } } }],
    },
    context: { getRemainingTimeInMillis: () => 300_000 },
    settings: baseSettings,
    credentials: baseCredentials,
    s3Client: s3.client,
    maxPdfBytes: 20,
    fetchImpl: async () => {
      called += 1;
      return new Response("{}");
    },
  });

  expect(summary).toEqual({ processed: 0, failed: 0, skipped: 1, deferred: 0 });
  expect(called).toBe(0);
});

test("runInboxWithMcp は PDF 内の埋め込み画像を抽出し Claude が本文に埋め込んだ画像だけを assets/ へ保存する", async () => {
  const jpeg1 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0xff, 0xd9]);
  const jpeg2 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x02, 0xff, 0xd9]);
  const pdfBytes = Buffer.concat([
    Buffer.from("%PDF-1.4\n", "latin1"),
    Buffer.from(
      `5 0 obj\n<< /Type /XObject /Subtype /Image /Width 200 /Height 150 /Filter /DCTDecode /Length ${jpeg1.byteLength} >>\nstream\n`,
      "latin1",
    ),
    jpeg1,
    Buffer.from("\nendstream\nendobj\n", "latin1"),
    Buffer.from(
      `6 0 obj\n<< /Type /XObject /Subtype /Image /Width 200 /Height 150 /Filter /DCTDecode /Length ${jpeg2.byteLength} >>\nstream\n`,
      "latin1",
    ),
    jpeg2,
    Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
  ]);

  const s3 = makeFakeS3({
    bytesByKey: {
      "notes_inbox/rex-memo.pdf": {
        bytes: pdfBytes,
        contentType: PDF_CONTENT_TYPE,
      },
    },
  });
  let claudeRequestBody: Record<string, unknown> | undefined;

  const summary = await runInboxWithMcp({
    event: {
      Records: [{ s3: { bucket: { name: "notes-inbox-bucket" }, object: { key: "notes_inbox/rex-memo.pdf" } } }],
    },
    context: { getRemainingTimeInMillis: () => 300_000 },
    settings: baseSettings,
    credentials: baseCredentials,
    s3Client: s3.client,
    lineClient: { push: async () => {} },
    now: new Date("2026-12-10T00:00:00Z"),
    fetchImpl: async (url, init) => {
      if (String(url) === CLAUDE_API_URL) {
        claudeRequestBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            model: "claude-sonnet-5-5",
            usage: { input_tokens: 400, output_tokens: 180 },
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  date: "2026-12-10",
                  topicTitle: "開発環境Rex",
                  markdown: "# 開発環境\n\n![[assets/rex-memo_1.jpg]]\n\nメチャクチャ良いので全員使ってください。",
                }),
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (String(url) === TYPESAFE_SYSTEM_ONE_URL) {
        return new Response(
          JSON.stringify({
            model: "jev-latest",
            answers: {
              is_categorizable: { type: "noul", noul: 0.96 },
              target_folder: { type: "choice", choice: "study", probabilities: { study: 0.95 } },
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${String(url)}`);
    },
    recordUsage: async () => {},
  });

  expect(summary).toEqual({ processed: 1, failed: 0, skipped: 0, deferred: 0 });
  const messages = claudeRequestBody?.messages as Array<{ content: Array<Record<string, unknown>> }>;
  // document(1) + [text, image] * 2 + final text(1) = 6 ブロック
  expect(messages[0].content).toHaveLength(6);
  expect(messages[0].content[0].type).toBe("document");
  expect(messages[0].content[2].type).toBe("image");
  expect(messages[0].content[4].type).toBe("image");

  const putCommands = s3.commands.filter((cmd) => cmd instanceof PutObjectCommand) as PutObjectCommand[];
  const assetPuts = putCommands.filter((cmd) => String(cmd.input.Key).startsWith("assets/"));
  expect(assetPuts).toHaveLength(1);
  expect(assetPuts[0].input).toEqual({
    Bucket: "notes-vault-bucket",
    Key: "assets/rex-memo_1.jpg",
    Body: jpeg1,
    ContentType: IMAGE_MIME_JPEG,
  });

  const notePut = putCommands.find((cmd) => cmd.input.Key === "02_study/開発環境Rex.md");
  expect(notePut).toBeDefined();
  expect(String(notePut?.input.Body)).toContain("![[assets/rex-memo_1.jpg]]");
});
