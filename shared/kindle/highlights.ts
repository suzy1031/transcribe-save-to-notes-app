import { createHash } from "node:crypto";
import type { KindleHighlightItem } from "../../interfaces/kindle.ts";
import { fitLineText } from "../line/helper.ts";
import { obsidianAppNoteLink, stripFrontmatter } from "../obsidian/helper.ts";

export const KINDLE_HIGHLIGHTS_HEADER = "【Kindleハイライト】";

/**
 * ノートキーとハイライト本文から安定した一意 ID（SHA-256 hex）を生成する。
 */
export function buildKindleHighlightId(noteKey: string, text: string): string {
  return createHash("sha256").update(`${noteKey}\n${text}`, "utf8").digest("hex");
}

/**
 * Glasp 等が生成した Kindle Markdown ノートから blockquote（`> ...`）単位のハイライトを抽出する。
 */
export function extractKindleHighlights(markdown: string, noteKey: string, title: string): KindleHighlightItem[] {
  const body = stripFrontmatter(markdown);
  const lines = body.split(/\r?\n/);
  const items: KindleHighlightItem[] = [];
  const seenIds = new Set<string>();

  let buffer: string[] = [];

  const flush = (): void => {
    if (buffer.length === 0) return;
    const text = buffer
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .join("\n")
      .trim();
    buffer = [];
    if (!text) return;

    const id = buildKindleHighlightId(noteKey, text);
    if (seenIds.has(id)) return;
    seenIds.add(id);
    items.push({ id, title, noteKey, text });
  };

  for (const line of lines) {
    const match = line.match(/^\s*>\s?(.*)$/);
    if (match) {
      buffer.push(match[1] ?? "");
    } else {
      flush();
    }
  }
  flush();

  return items;
}

function shuffleItems<T>(items: readonly T[], random: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    const current = copy[i];
    copy[i] = copy[j] as T;
    copy[j] = current as T;
  }
  return copy;
}

export interface SelectRandomHighlightsResult {
  selected: KindleHighlightItem[];
  nextNotifiedIds: string[];
  cycleReset: boolean;
}

/**
 * 未通知ハイライトからランダムに指定件数を選出する。
 * 未通知が指定件数未満になった場合は残りをすべて選んだ上で通知済み履歴をリセットし、2 周目から不足分を補充する。
 */
export function selectRandomHighlights({
  allHighlights,
  notifiedIds,
  count,
  random = Math.random,
}: {
  allHighlights: readonly KindleHighlightItem[];
  notifiedIds: readonly string[];
  count: number;
  random?: () => number;
}): SelectRandomHighlightsResult {
  if (allHighlights.length === 0 || count <= 0) {
    return {
      selected: [],
      nextNotifiedIds: [...notifiedIds],
      cycleReset: false,
    };
  }

  const existingIds = new Set(allHighlights.map((item) => item.id));
  const validNotified = notifiedIds.filter((id) => existingIds.has(id));
  const notifiedSet = new Set(validNotified);
  const unnotified = allHighlights.filter((item) => !notifiedSet.has(item.id));

  if (unnotified.length >= count) {
    const selected = shuffleItems(unnotified, random).slice(0, count);
    return {
      selected,
      nextNotifiedIds: [...validNotified, ...selected.map((item) => item.id)],
      cycleReset: false,
    };
  }

  const selected = shuffleItems(unnotified, random);
  const selectedIds = new Set(selected.map((item) => item.id));
  const targetCount = Math.min(count, allHighlights.length);
  const remainingNeeded = targetCount - selected.length;

  if (remainingNeeded > 0) {
    const pool = allHighlights.filter((item) => !selectedIds.has(item.id));
    selected.push(...shuffleItems(pool, random).slice(0, remainingNeeded));
  }

  return {
    selected,
    nextNotifiedIds: selected.map((item) => item.id),
    cycleReset: true,
  };
}

/**
 * 選出された Kindle ハイライト一覧を 1 通の LINE 通知テキストへ整形する。
 */
export function formatKindleHighlightsLineMessage({
  items,
  vaultName,
}: {
  items: readonly KindleHighlightItem[];
  vaultName: string;
}): string {
  const blocks = items.map((item, index) => {
    const appLink = obsidianAppNoteLink(vaultName, item.noteKey);
    return `${index + 1}. ${item.title}\n${item.text}\n${appLink}`;
  });
  return fitLineText(`${KINDLE_HIGHLIGHTS_HEADER}\n\n${blocks.join("\n\n")}`);
}
