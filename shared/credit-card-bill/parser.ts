import { inflateSync } from "node:zlib";
import type { CreditCardBillItem, ParsedCreditCardBill } from "../../interfaces/credit-card-bill.ts";

interface PositionedText {
  x: number;
  y: number;
  text: string;
}

interface TextRow {
  y: number;
  items: PositionedText[];
}

const DATE_CELL_PATTERN = /^\d{4}\/\d{2}\/\d{2}$/;
const BILLING_HEADER_PATTERN = /(\d{4})\s*年\s*(\d{1,2})\s*月ご請求金額/;
const SCHEDULE_MONTH_PATTERN = /\b(\d{4})\/(\d{1,2})\b/;
const FILENAME_MONTH_PATTERN = /(?:^|[^0-9])(20\d{2})[-_]?([01]\d)(?:[^0-9]|$)/;

function decodePdfLiteralBytes(raw: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const byte = raw[i];
    if (byte === 0x5c && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next >= 0x30 && next <= 0x37) {
        let octal = next - 0x30;
        let consumed = 1;
        while (consumed < 3 && i + 1 + consumed < raw.length) {
          const digit = raw[i + 1 + consumed];
          if (digit >= 0x30 && digit <= 0x37) {
            octal = (octal << 3) | (digit - 0x30);
            consumed += 1;
          } else {
            break;
          }
        }
        out.push(octal & 0xff);
        i += consumed;
      } else if (next === 0x6e) {
        out.push(0x0a);
        i += 1;
      } else if (next === 0x72) {
        out.push(0x0d);
        i += 1;
      } else if (next === 0x74) {
        out.push(0x09);
        i += 1;
      } else if (next === 0x62) {
        out.push(0x08);
        i += 1;
      } else if (next === 0x66) {
        out.push(0x0c);
        i += 1;
      } else if (next === 0x0d || next === 0x0a) {
        if (next === 0x0d && raw[i + 2] === 0x0a) {
          i += 2;
        } else {
          i += 1;
        }
      } else {
        out.push(next);
        i += 1;
      }
    } else {
      out.push(byte);
    }
  }
  return Uint8Array.from(out);
}

function extractPdfContentStreams(pdfBytes: Uint8Array): Buffer[] {
  const latin = Buffer.from(pdfBytes).toString("latin1");
  const streams: Buffer[] = [];
  let cursor = 0;

  while (true) {
    const start = latin.indexOf("stream", cursor);
    if (start < 0) break;
    // Skip matches like "endstream"
    if (start >= 3 && latin.slice(start - 3, start) === "end") {
      cursor = start + 6;
      continue;
    }
    const end = latin.indexOf("endstream", start + 6);
    if (end < 0) break;
    cursor = end + 9;

    const rawSlice = latin
      .slice(start + 6, end)
      .replace(/^\r?\n|\r/, "")
      .replace(/\r?\n$/, "");
    const rawBuffer = Buffer.from(rawSlice, "latin1");
    if (rawBuffer.length === 0) continue;

    try {
      streams.push(inflateSync(rawBuffer));
    } catch {
      // Uncompressed stream (e.g. generator comment or plain content stream)
      if (rawSlice.includes("BT") && rawSlice.includes("ET")) {
        streams.push(rawBuffer);
      }
    }
  }

  return streams;
}

function extractLiteralStrings(block: string): Uint8Array[] {
  const results: Uint8Array[] = [];
  let cursor = 0;

  while (cursor < block.length) {
    const open = block.indexOf("(", cursor);
    if (open < 0) break;
    let depth = 0;
    let close = -1;
    for (let i = open; i < block.length; i += 1) {
      const ch = block[i];
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    if (close < 0) break;
    const rawBytes = Buffer.from(block.slice(open + 1, close), "latin1");
    results.push(decodePdfLiteralBytes(rawBytes));
    cursor = close + 1;
  }

  return results;
}

function extractPositionedTextsFromStream(streamBytes: Buffer, decoder: TextDecoder): PositionedText[] {
  const latin = streamBytes.toString("latin1");
  const items: PositionedText[] = [];
  let cursor = 0;

  while (true) {
    const bt = latin.indexOf("BT", cursor);
    if (bt < 0) break;
    const et = latin.indexOf("ET", bt + 2);
    if (et < 0) break;
    cursor = et + 2;

    const block = latin.slice(bt + 2, et);
    let x: number | null = null;
    let y: number | null = null;

    const tm = block.match(/([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+Tm/);
    if (tm) {
      x = Number(tm[5]);
      y = Number(tm[6]);
    } else {
      const td = block.match(/([\d.-]+)\s+([\d.-]+)\s+Td/);
      if (td) {
        x = Number(td[1]);
        y = Number(td[2]);
      }
    }
    if (x === null || y === null || !Number.isFinite(x) || !Number.isFinite(y)) continue;

    const chunks = extractLiteralStrings(block);
    if (chunks.length === 0) continue;
    const text = chunks.map((chunk) => decoder.decode(chunk)).join("");
    if (text.trim() === "") continue;

    items.push({ x, y, text });
  }

  return items;
}

function groupIntoRows(items: ReadonlyArray<PositionedText>, yTolerance = 15): TextRow[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows: TextRow[] = [];

  for (const item of sorted) {
    const last = rows[rows.length - 1];
    if (last && Math.abs(last.y - item.y) <= yTolerance) {
      last.items.push(item);
    } else {
      rows.push({ y: item.y, items: [item] });
    }
  }

  for (const row of rows) {
    row.items.sort((a, b) => a.x - b.x);
  }
  return rows;
}

function parseYenInteger(raw: string): number | null {
  const cleaned = raw.replace(/[,\s円¥￥]/g, "");
  if (!/^-?\d+$/.test(cleaned)) return null;
  const parsed = Number.parseInt(cleaned, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function resolveBillingMonthFromFilename(filename?: string): string | undefined {
  if (!filename) return undefined;
  const match = FILENAME_MONTH_PATTERN.exec(filename);
  if (!match) return undefined;
  const month = Number.parseInt(match[2], 10);
  if (month < 1 || month > 12) return undefined;
  return `${match[1]}-${String(month).padStart(2, "0")}`;
}

function extractBillingHeaderInfo(pages: ReadonlyArray<TextRow[]>): {
  billingMonth?: string;
  billedAmount?: number;
} {
  let billingMonth: string | undefined;
  let billedAmount: number | undefined;

  for (const rows of pages) {
    for (let i = 0; i < rows.length; i += 1) {
      const joined = rows[i].items.map((it) => it.text.trim()).join("");
      const headerMatch = BILLING_HEADER_PATTERN.exec(joined);
      if (headerMatch) {
        const year = headerMatch[1];
        const month = String(Number.parseInt(headerMatch[2], 10)).padStart(2, "0");
        billingMonth = `${year}-${month}`;

        // 請求金額はヘッダ直下の行の左端（x < 600）に記載される
        const nextRow = rows[i + 1];
        if (nextRow) {
          const leftTexts = nextRow.items
            .filter((it) => it.x < 600)
            .map((it) => it.text.trim())
            .join("");
          const amountMatch = /^(-?[\d,]+)円?$/.exec(leftTexts);
          if (amountMatch) {
            const parsed = parseYenInteger(amountMatch[1]);
            if (parsed !== null) {
              billedAmount = parsed;
            }
          }
        }
        return { billingMonth, billedAmount };
      }
    }
  }

  // フォールバック: お支払予定表の `YYYY/MM`
  for (const rows of pages) {
    let sawSchedule = false;
    for (const row of rows) {
      const joined = row.items.map((it) => it.text.trim()).join(" ");
      if (joined.includes("お支払予定表")) {
        sawSchedule = true;
        continue;
      }
      if (sawSchedule) {
        const match = SCHEDULE_MONTH_PATTERN.exec(joined);
        if (match) {
          const month = Number.parseInt(match[2], 10);
          if (month >= 1 && month <= 12) {
            billingMonth = `${match[1]}-${String(month).padStart(2, "0")}`;
            break;
          }
        }
      }
    }
    if (billingMonth) break;
  }

  return { billingMonth, billedAmount };
}

interface TableColumnBounds {
  headerY: number;
  dateMaxX: number;
  merchantMaxX: number;
  amountMinX: number;
  amountMaxX: number;
}

function detectTableSectionAndBounds(rows: ReadonlyArray<TextRow>): {
  section: "usage" | "cancellation";
  bounds: TableColumnBounds;
} | null {
  let hasUsageTitle = false;
  let hasCancellationTitle = false;

  for (const row of rows) {
    const joined = row.items.map((it) => it.text.trim()).join("");
    if (joined.includes("ご利用キャンセル")) {
      hasCancellationTitle = true;
    } else if (joined.includes("ご利用明細")) {
      hasUsageTitle = true;
    }

    const merchantHeader = row.items.find((it) => it.text.trim() === "利用店名");
    const userHeader = row.items.find((it) => it.text.trim() === "利用者");
    const amountHeader = row.items.find((it) => it.text.trim() === "利用金額");
    const feeHeader = row.items.find((it) => it.text.trim().startsWith("手数料"));

    if (merchantHeader && userHeader && amountHeader && feeHeader) {
      const isCancellationRow = hasCancellationTitle || joined.includes("ｷｬﾝｾﾙ") || joined.includes("キャンセル");
      const section: "usage" | "cancellation" = isCancellationRow ? "cancellation" : hasUsageTitle ? "usage" : "usage";
      return {
        section,
        bounds: {
          headerY: row.y,
          dateMaxX: merchantHeader.x - 30,
          merchantMaxX: userHeader.x - 30,
          amountMinX: amountHeader.x - 50,
          amountMaxX: feeHeader.x - 30,
        },
      };
    }
  }

  return null;
}

function extractTableRows(rows: ReadonlyArray<TextRow>, bounds: TableColumnBounds): CreditCardBillItem[] {
  const items: CreditCardBillItem[] = [];

  for (const row of rows) {
    if (row.y >= bounds.headerY - 10) continue;

    const dateText = row.items
      .filter((it) => it.x < bounds.dateMaxX)
      .map((it) => it.text.trim())
      .join("");
    if (!DATE_CELL_PATTERN.test(dateText)) continue;

    const merchant = row.items
      .filter((it) => it.x >= bounds.dateMaxX && it.x < bounds.merchantMaxX)
      .map((it) => it.text.trim())
      .filter(Boolean)
      .join(" ");

    const amountText = row.items
      .filter((it) => it.x >= bounds.amountMinX && it.x < bounds.amountMaxX)
      .map((it) => it.text.trim())
      .join("");
    const amount = parseYenInteger(amountText);
    if (!merchant || amount === null) continue;

    items.push({ date: dateText, merchant, amount });
  }

  return items;
}

/**
 * 楽天カード請求明細書 PDF バイナリから、AI を使わずに請求年月・ご利用明細・ご利用キャンセルを抽出する。
 * @param pdfBytes PDF ファイルのバイト列
 * @param filename 請求年月フォールバック用の元ファイル名（任意）
 * @returns パース済みクレジットカード明細データ
 */
export function parseCreditCardBillPdf(pdfBytes: Uint8Array, filename?: string): ParsedCreditCardBill {
  const streams = extractPdfContentStreams(pdfBytes);
  if (streams.length === 0) {
    throw new Error("PDF からコンテンツストリームを抽出できませんでした");
  }

  const decoder = new TextDecoder("shift_jis");
  const pages = streams
    .map((stream) => groupIntoRows(extractPositionedTextsFromStream(stream, decoder)))
    .filter((rows) => rows.length > 0);

  const headerInfo = extractBillingHeaderInfo(pages);
  const billingMonth = headerInfo.billingMonth ?? resolveBillingMonthFromFilename(filename);
  if (!billingMonth) {
    throw new Error("PDF から請求年月（YYYY-MM）を特定できませんでした");
  }

  const usages: CreditCardBillItem[] = [];
  const cancellations: CreditCardBillItem[] = [];

  for (const rows of pages) {
    const detected = detectTableSectionAndBounds(rows);
    if (!detected) continue;
    const extracted = extractTableRows(rows, detected.bounds);
    if (detected.section === "cancellation") {
      cancellations.push(...extracted);
    } else {
      usages.push(...extracted);
    }
  }

  if (usages.length === 0 && cancellations.length === 0) {
    throw new Error("PDF から明細行を抽出できませんでした");
  }

  const usageTotal = usages.reduce((sum, item) => sum + item.amount, 0);
  const cancellationTotal = cancellations.reduce((sum, item) => sum + item.amount, 0);

  return {
    billingMonth,
    ...(headerInfo.billedAmount !== undefined ? { billedAmount: headerInfo.billedAmount } : {}),
    usages,
    cancellations,
    usageTotal,
    cancellationTotal,
  };
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

function formatYen(amount: number): string {
  return amount.toLocaleString("en-US");
}

/**
 * パース済みクレジットカード明細データを Obsidian 向け Markdown 本文へ整形する。
 * @param bill パース済みクレジットカード明細データ
 * @returns Markdown 本文（frontmatter なし）
 */
export function formatCreditCardBillMarkdown(bill: ParsedCreditCardBill): string {
  const sections: string[] = [];

  if (bill.usages.length > 0) {
    const lines = [
      "## ご利用明細",
      "",
      "| 利用日 | 利用店名 | 利用金額 |",
      "| --- | --- | ---: |",
      ...bill.usages.map(
        (item) => `| ${item.date} | ${escapeMarkdownCell(item.merchant)} | ${formatYen(item.amount)} |`,
      ),
      `| **合計** | | **${formatYen(bill.usageTotal)}** |`,
    ];
    sections.push(lines.join("\n"));
  }

  if (bill.cancellations.length > 0) {
    const lines = [
      "## ご利用キャンセルなど",
      "",
      "| 利用日 | 利用店名 | 利用金額 |",
      "| --- | --- | ---: |",
      ...bill.cancellations.map(
        (item) => `| ${item.date} | ${escapeMarkdownCell(item.merchant)} | ${formatYen(-Math.abs(item.amount))} |`,
      ),
      `| **合計** | | **${formatYen(-Math.abs(bill.cancellationTotal))}** |`,
    ];
    sections.push(lines.join("\n"));
  }

  const netAmount = bill.billedAmount ?? bill.usageTotal - bill.cancellationTotal;
  if (bill.cancellations.length > 0 || bill.billedAmount !== undefined) {
    sections.push(`- **ご請求金額**: ${formatYen(netAmount)}円`);
  }

  return sections.join("\n\n");
}
