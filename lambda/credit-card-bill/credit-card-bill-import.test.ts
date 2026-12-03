import { deflateSync } from "node:zlib";
import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { expect, test, vi } from "vitest";
import { formatCreditCardBillMarkdown, parseCreditCardBillPdf } from "../../shared/credit-card-bill/parser.ts";
import {
  creditCardBillImportSettingsFromEnv,
  extractCreditCardBillS3Targets,
  runCreditCardBillImport,
} from "./credit-card-bill-import.ts";

/**
 * テスト用の最小 Shift-JIS PDF バイト列（FlateDecode ストリーム付き）を生成する。
 * ASCII と全角・半角カナをテストするため、Shift-JIS バイト列を直接エンコードする。
 */
const SJIS_MAP: Record<string, number[]> = {
  年: [0x94, 0x4e],
  月: [0x8c, 0x8e],
  ご: [0x82, 0xb2],
  請: [0x90, 0xbf],
  求: [0x8b, 0x81],
  金: [0x8b, 0xe0],
  額: [0x8a, 0x7a],
  円: [0x89, 0x7e],
  利: [0x97, 0x98],
  用: [0x97, 0x70],
  明: [0x96, 0xbe],
  細: [0x8d, 0xd7],
  日: [0x93, 0xfa],
  店: [0x93, 0x58],
  名: [0x96, 0xbc],
  者: [0x8e, 0xd2],
  手: [0x8e, 0xe8],
  数: [0x90, 0x94],
  料: [0x97, 0xbf],
  本: [0x96, 0x7b],
  人: [0x90, 0x6c],
  国: [0x8d, 0x91],
  現: [0x8c, 0xbb],
  地: [0x92, 0x6e],
  キ: [0x83, 0x4c],
  ャ: [0x83, 0x83],
  ン: [0x83, 0x93],
  セ: [0x83, 0x5a],
  ル: [0x83, 0x8b],
  な: [0x82, 0xc8],
  ど: [0x82, 0xc7],
  ｾ: [0xbe],
  ﾌ: [0xcc],
  ﾞ: [0xde],
  ﾝ: [0xdd],
  ｲ: [0xb2],
  ﾚ: [0xda],
};

function encodeShiftJis(text: string): Buffer {
  const bytes: number[] = [];
  for (const ch of text) {
    const mapped = SJIS_MAP[ch];
    if (mapped) {
      bytes.push(...mapped);
    } else {
      const code = ch.charCodeAt(0);
      if (code > 0x7f) {
        throw new Error(`Unmapped test character: ${ch}`);
      }
      bytes.push(code);
    }
  }
  return Buffer.from(bytes);
}

function escapePdfLiteral(buf: Buffer): Buffer {
  const out: number[] = [];
  for (const b of buf) {
    if (b === 0x28 || b === 0x29 || b === 0x5c) {
      out.push(0x5c, b);
    } else {
      out.push(b);
    }
  }
  return Buffer.from(out);
}

function buildPageStream(items: Array<{ x: number; y: number; text: string }>): Buffer {
  const parts: Buffer[] = [];
  for (const item of items) {
    const encoded = escapePdfLiteral(encodeShiftJis(item.text));
    parts.push(Buffer.from(`BT\n${item.x} ${item.y} Td\n(`, "latin1"), encoded, Buffer.from(") Tj\nET\n", "latin1"));
  }
  return deflateSync(Buffer.concat(parts));
}

function buildTestPdf(pages: Array<Array<{ x: number; y: number; text: string }>>): Uint8Array {
  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n", "latin1")];
  pages.forEach((items, index) => {
    const stream = buildPageStream(items);
    chunks.push(
      Buffer.from(`${index + 1} 0 obj\n<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`, "latin1"),
      stream,
      Buffer.from("\nendstream\nendobj\n", "latin1"),
    );
  });
  chunks.push(Buffer.from("%%EOF\n", "latin1"));
  return Uint8Array.from(Buffer.concat(chunks));
}

const SAMPLE_STATEMENT_PDF = buildTestPdf([
  // Page 1: ご利用明細
  [
    { x: 157, y: 4030, text: "2026" },
    { x: 267, y: 4030, text: "年" },
    { x: 322, y: 4030, text: "11" },
    { x: 379, y: 4030, text: "月ご請求金額" },
    { x: 157, y: 3950, text: "1,285" },
    { x: 312, y: 3950, text: "円" },
    { x: 157, y: 3510, text: "ご利用明細" },
    { x: 167, y: 3400, text: "利用日" },
    { x: 374, y: 3400, text: "利用店名" },
    { x: 1013, y: 3400, text: "利用者" },
    { x: 1594, y: 3400, text: "利用金額" },
    { x: 1830, y: 3400, text: "手数料" },
    { x: 127, y: 3330, text: "2026/10/31" },
    { x: 364, y: 3330, text: "ｾﾌﾞﾝ-ｲﾚﾌﾞﾝ" },
    { x: 1013, y: 3330, text: "本人" },
    { x: 1574, y: 3330, text: "        500" },
    { x: 1870, y: 3330, text: "0" },
    { x: 127, y: 3250, text: "2026/10/30" },
    { x: 364, y: 3250, text: "ANTHROPIC" },
    { x: 538, y: 3250, text: "利用国" },
    { x: 655, y: 3250, text: "US" },
    { x: 1013, y: 3250, text: "本人" },
    { x: 1574, y: 3250, text: "        902" },
    { x: 1870, y: 3250, text: "0" },
    // 現地利用額の補足行（日付がないため無視されること）
    { x: 364, y: 3170, text: "現地利用額 5.500" },
  ],
  // Page 2: ご利用キャンセルなど
  [
    { x: 157, y: 4410, text: "ご利用キャンセルなど" },
    { x: 157, y: 4300, text: "キャンセル日" },
    { x: 374, y: 4300, text: "利用店名" },
    { x: 1003, y: 4300, text: "利用者" },
    { x: 1593, y: 4300, text: "利用金額" },
    { x: 1830, y: 4300, text: "手数料" },
    { x: 127, y: 4230, text: "2026/11/14" },
    { x: 364, y: 4230, text: "GOOGLE PLAY JAPAN" },
    { x: 1013, y: 4230, text: "本人" },
    { x: 1574, y: 4230, text: "        117" },
    { x: 1869, y: 4230, text: "0" },
  ],
]);

test("parseCreditCardBillPdf と formatCreditCardBillMarkdown は AI なしで明細・キャンセル・合計を正確に抽出・整形する", () => {
  const parsed = parseCreditCardBillPdf(SAMPLE_STATEMENT_PDF, "statement_202611.pdf");

  expect(parsed).toEqual({
    billingMonth: "2026-11",
    billedAmount: 1285,
    usages: [
      { date: "2026/10/31", merchant: "ｾﾌﾞﾝ-ｲﾚﾌﾞﾝ", amount: 500 },
      { date: "2026/10/30", merchant: "ANTHROPIC 利用国 US", amount: 902 },
    ],
    cancellations: [{ date: "2026/11/14", merchant: "GOOGLE PLAY JAPAN", amount: 117 }],
    usageTotal: 1402,
    cancellationTotal: 117,
  });

  expect(formatCreditCardBillMarkdown(parsed)).toBe(
    [
      "## ご利用明細",
      "",
      "| 利用日 | 利用店名 | 利用金額 |",
      "| --- | --- | ---: |",
      "| 2026/10/31 | ｾﾌﾞﾝ-ｲﾚﾌﾞﾝ | 500 |",
      "| 2026/10/30 | ANTHROPIC 利用国 US | 902 |",
      "| **合計** | | **1,402** |",
      "",
      "## ご利用キャンセルなど",
      "",
      "| 利用日 | 利用店名 | 利用金額 |",
      "| --- | --- | ---: |",
      "| 2026/11/14 | GOOGLE PLAY JAPAN | -117 |",
      "| **合計** | | **-117** |",
      "",
      "- **ご請求金額**: 1,285円",
    ].join("\n"),
  );
});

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

test("runCreditCardBillImport は S3 から PDF を直接パースし Obsidian Vault 保存・LINE 通知後に processed へ移動する", async () => {
  const s3Commands: unknown[] = [];
  const mockS3 = {
    send: vi.fn(async (command: unknown) => {
      s3Commands.push(command);
      if (command instanceof GetObjectCommand) {
        return {
          Body: {
            transformToByteArray: async () => SAMPLE_STATEMENT_PDF,
          },
        };
      }
      return {};
    }),
  };

  const pushedMessages: string[] = [];
  const mockLine = {
    push: vi.fn(async (text: string) => {
      pushedMessages.push(text);
    }),
  };

  const res = await runCreditCardBillImport({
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
      NOTES_BUCKET_NAME: "notes-vault-bucket",
      OBSIDIAN_VAULT_NAME: "ks-vault",
      CREDIT_CARD_BILL_INBOX_BUCKET_NAME: "cc-inbox-bucket",
    }),
    s3Client: mockS3,
    lineClient: mockLine,
    now: new Date("2026-12-03T00:00:00Z"),
  });

  expect(res).toEqual({
    processed: 1,
    results: [
      {
        bucket: "cc-inbox-bucket",
        sourceKey: "credit_card_bill_inbox/statement_202611 4.pdf",
        processedKey: "credit_card_bill_processed/statement_202611 4.pdf",
        billingMonth: "2026-11",
        noteKey: "credit_card_bill/2026-11.md",
        usageCount: 2,
        cancellationCount: 1,
        totalAmount: 1285,
      },
    ],
  });

  expect(s3Commands).toHaveLength(4);
  expect(s3Commands[0]).toBeInstanceOf(GetObjectCommand);
  expect(s3Commands[1]).toBeInstanceOf(PutObjectCommand);
  const putInput = (s3Commands[1] as PutObjectCommand).input;
  expect(putInput.Bucket).toBe("notes-vault-bucket");
  expect(putInput.Key).toBe("credit_card_bill/2026-11.md");
  expect(String(putInput.Body)).toContain('title: "2026-11"');
  expect(String(putInput.Body)).toContain("  - credit-card-bill");
  expect(String(putInput.Body)).toContain("| 2026/10/31 | ｾﾌﾞﾝ-ｲﾚﾌﾞﾝ | 500 |");
  expect(String(putInput.Body)).toContain("| 2026/11/14 | GOOGLE PLAY JAPAN | -117 |");

  expect(s3Commands[2]).toBeInstanceOf(CopyObjectCommand);
  expect((s3Commands[2] as CopyObjectCommand).input).toEqual({
    Bucket: "cc-inbox-bucket",
    CopySource: "cc-inbox-bucket/credit_card_bill_inbox/statement_202611%204.pdf",
    Key: "credit_card_bill_processed/statement_202611 4.pdf",
  });
  expect(s3Commands[3]).toBeInstanceOf(DeleteObjectCommand);
  expect((s3Commands[3] as DeleteObjectCommand).input).toEqual({
    Bucket: "cc-inbox-bucket",
    Key: "credit_card_bill_inbox/statement_202611 4.pdf",
  });

  expect(pushedMessages).toHaveLength(1);
  expect(pushedMessages[0]).toContain("クレジットカード明細 2026-11 を保存しました");
  expect(pushedMessages[0]).toContain("明細 2件 / キャンセル 1件 / ご請求金額: 1,285円");
  expect(pushedMessages[0]).toContain("obsidian://open?vault=ks-vault&file=credit_card_bill%2F2026-11");
});

test("runCreditCardBillImport は PDF パース失敗時に credit_card_bill_inbox/ から削除しない", async () => {
  const s3Commands: unknown[] = [];
  const mockS3 = {
    send: vi.fn(async (command: unknown) => {
      s3Commands.push(command);
      if (command instanceof GetObjectCommand) {
        return {
          Body: {
            transformToByteArray: async () => Uint8Array.from(Buffer.from("%PDF-1.4\ninvalid\n%%EOF")),
          },
        };
      }
      return {};
    }),
  };

  await expect(
    runCreditCardBillImport({
      event: {
        Records: [
          {
            s3: {
              bucket: { name: "cc-inbox-bucket" },
              object: { key: "credit_card_bill_inbox/broken.pdf" },
            },
          },
        ],
      },
      settings: creditCardBillImportSettingsFromEnv({
        NOTES_BUCKET_NAME: "notes-vault-bucket",
        CREDIT_CARD_BILL_INBOX_BUCKET_NAME: "cc-inbox-bucket",
      }),
      s3Client: mockS3,
      lineClient: { push: vi.fn() },
    }),
  ).rejects.toThrow(/PDF からコンテンツストリームを抽出できませんでした/);

  expect(s3Commands).toHaveLength(1);
  expect(s3Commands[0]).toBeInstanceOf(GetObjectCommand);
});

test("runCreditCardBillImport は対象レコードが 0 件のとき S3 を呼ばず終了する", async () => {
  const sendSpy = vi.fn();
  const res = await runCreditCardBillImport({
    event: { Records: [] },
    settings: creditCardBillImportSettingsFromEnv({
      NOTES_BUCKET_NAME: "notes-vault-bucket",
      CREDIT_CARD_BILL_INBOX_BUCKET_NAME: "cc-inbox-bucket",
    }),
    s3Client: { send: sendSpy },
  });

  expect(res).toEqual({ processed: 0, results: [] });
  expect(sendSpy).not.toHaveBeenCalled();
});
