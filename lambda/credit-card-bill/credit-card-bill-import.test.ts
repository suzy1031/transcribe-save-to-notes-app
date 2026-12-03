import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { expect, test, vi } from "vitest";
import { PDF_CONTENT_TYPE } from "../../shared/const.ts";
import {
  creditCardBillImportSettingsFromEnv,
  extractCreditCardBillS3Targets,
  runCreditCardBillImportWithMcp,
} from "./credit-card-bill-import.ts";

const SAMPLE_PDF_BYTES = Uint8Array.from(Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "latin1"));

test("extractCreditCardBillS3Targets は URL エンコード済みキーを復元し credit_card_bill_inbox/*.pdf のみ抽出する", () => {
  const targets = extractCreditCardBillS3Targets(
    {
      Records: [
        {
          s3: {
            bucket: { name: "cc-bucket" },
            object: { key: "credit_card_bill_inbox/statement_202611+4.pdf" },
          },
        },
        {
          s3: {
            bucket: { name: "cc-bucket" },
            object: { key: "credit_card_bill_processed/done.pdf" },
          },
        },
        {
          s3: {
            bucket: { name: "cc-bucket" },
            object: { key: "credit_card_bill_inbox/readme.txt" },
          },
        },
        {
          s3: {
            bucket: { name: "cc-bucket" },
            object: { key: "credit_card_bill_inbox/nested/sub.pdf" },
          },
        },
      ],
    },
    "credit_card_bill_inbox",
  );

  expect(targets).toEqual([
    {
      bucket: "cc-bucket",
      key: "credit_card_bill_inbox/statement_202611 4.pdf",
      filename: "statement_202611 4.pdf",
    },
  ]);
});

test("runCreditCardBillImportWithMcp は S3 から PDF を取得し Claude document ブロック + obsidian/line MCP で処理後に processed へ移動する", async () => {
  const s3Commands: unknown[] = [];
  const mockS3 = {
    send: vi.fn(async (command: unknown) => {
      s3Commands.push(command);
      if (command instanceof GetObjectCommand) {
        return {
          Body: {
            transformToByteArray: async () => SAMPLE_PDF_BYTES,
          },
        };
      }
      return {};
    }),
  };

  const payloads: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
  const res = await runCreditCardBillImportWithMcp({
    event: {
      Records: [
        {
          s3: {
            bucket: { name: "cc-inbox-bucket" },
            object: { key: "credit_card_bill_inbox/statement_202611+4.pdf" },
          },
        },
      ],
    },
    settings: creditCardBillImportSettingsFromEnv({
      CREDIT_CARD_BILL_INBOX_BUCKET_NAME: "cc-inbox-bucket",
    }),
    credentials: {
      anthropicApiKey: "sk-ant-test",
      lineChannelAccessToken: "",
      lineUserId: "",
      mcpAuthToken: "mcp-cc-token",
    },
    s3Client: mockS3,
    now: new Date("2026-12-03T00:00:00Z"),
    fetchImpl: async (_url, options) => {
      payloads.push({
        headers: new Headers(options?.headers),
        body: JSON.parse(String(options?.body ?? "{}")),
      });
      return new Response(
        JSON.stringify({
          model: "claude-sonnet-5-5",
          usage: { input_tokens: 1200, output_tokens: 450 },
          content: [{ type: "text", text: "2026-11.md を保存しました" }],
        }),
        { status: 200 },
      );
    },
    recordUsage: async () => {},
  });

  expect(res).toEqual({
    processed: 1,
    results: [
      {
        bucket: "cc-inbox-bucket",
        sourceKey: "credit_card_bill_inbox/statement_202611 4.pdf",
        processedKey: "credit_card_bill_processed/statement_202611 4.pdf",
        responseText: "2026-11.md を保存しました",
      },
    ],
  });

  expect(payloads[0].headers.get("anthropic-beta")).toBe("mcp-client-2025-11-20");
  expect(payloads[0].body.mcp_servers).toEqual([
    {
      type: "url",
      url: "https://obsidian.infra-practice.jp/",
      name: "obsidian-s3",
      authorization_token: "mcp-cc-token",
    },
    {
      type: "url",
      url: "https://line.infra-practice.jp/",
      name: "line-notification",
      authorization_token: "mcp-cc-token",
    },
  ]);

  const messages = payloads[0].body.messages as Array<{
    role: string;
    content: Array<{ type: string; source?: Record<string, unknown>; text?: string }>;
  }>;
  expect(messages[0].content[0]).toEqual({
    type: "document",
    source: {
      type: "base64",
      media_type: PDF_CONTENT_TYPE,
      data: Buffer.from(SAMPLE_PDF_BYTES).toString("base64"),
    },
  });
  expect(messages[0].content[1].text).toContain("statement_202611 4.pdf");
  expect(messages[0].content[1].text).toContain('folder="credit_card_bill"');
  expect(messages[0].content[1].text).toContain("obsidian_create_note");
  expect(messages[0].content[1].text).toContain("line_send_notification");

  expect(s3Commands).toHaveLength(3);
  expect(s3Commands[0]).toBeInstanceOf(GetObjectCommand);
  expect((s3Commands[0] as GetObjectCommand).input).toEqual({
    Bucket: "cc-inbox-bucket",
    Key: "credit_card_bill_inbox/statement_202611 4.pdf",
  });
  expect(s3Commands[1]).toBeInstanceOf(CopyObjectCommand);
  expect((s3Commands[1] as CopyObjectCommand).input).toEqual({
    Bucket: "cc-inbox-bucket",
    CopySource: "cc-inbox-bucket/credit_card_bill_inbox/statement_202611%204.pdf",
    Key: "credit_card_bill_processed/statement_202611 4.pdf",
  });
  expect(s3Commands[2]).toBeInstanceOf(DeleteObjectCommand);
  expect((s3Commands[2] as DeleteObjectCommand).input).toEqual({
    Bucket: "cc-inbox-bucket",
    Key: "credit_card_bill_inbox/statement_202611 4.pdf",
  });
});

test("runCreditCardBillImportWithMcp は Claude API 失敗時に credit_card_bill_inbox/ から削除しない", async () => {
  const s3Commands: unknown[] = [];
  const mockS3 = {
    send: vi.fn(async (command: unknown) => {
      s3Commands.push(command);
      if (command instanceof GetObjectCommand) {
        return {
          Body: {
            transformToByteArray: async () => SAMPLE_PDF_BYTES,
          },
        };
      }
      return {};
    }),
  };

  await expect(
    runCreditCardBillImportWithMcp({
      event: {
        Records: [
          {
            s3: {
              bucket: { name: "cc-inbox-bucket" },
              object: { key: "credit_card_bill_inbox/statement_202611.pdf" },
            },
          },
        ],
      },
      settings: creditCardBillImportSettingsFromEnv({
        CREDIT_CARD_BILL_INBOX_BUCKET_NAME: "cc-inbox-bucket",
      }),
      credentials: {
        anthropicApiKey: "sk-ant-test",
        lineChannelAccessToken: "",
        lineUserId: "",
        mcpAuthToken: "mcp-cc-token",
      },
      s3Client: mockS3,
      fetchImpl: async () => new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429 }),
      recordUsage: async () => {},
    }),
  ).rejects.toThrow(/Claude MCP credit card bill import failed/);

  expect(s3Commands).toHaveLength(1);
  expect(s3Commands[0]).toBeInstanceOf(GetObjectCommand);
});

test("runCreditCardBillImportWithMcp は対象レコードが 0 件のとき S3 も Claude API も呼ばず終了する", async () => {
  const sendSpy = vi.fn();
  const fetchSpy = vi.fn();
  const res = await runCreditCardBillImportWithMcp({
    event: { Records: [] },
    settings: creditCardBillImportSettingsFromEnv({
      CREDIT_CARD_BILL_INBOX_BUCKET_NAME: "cc-inbox-bucket",
    }),
    s3Client: { send: sendSpy },
    fetchImpl: fetchSpy as unknown as typeof fetch,
  });

  expect(res).toEqual({ processed: 0, results: [] });
  expect(sendSpy).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});
