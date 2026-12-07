import type {
  DinnerRecipeDish,
  DinnerRecipeIngredient,
  DinnerRecipeNutrient,
  ParsedDinnerRecipe,
} from "../../interfaces/dinner-recipe.ts";
import { withFetchTimeout } from "../fetch-with-timeout.ts";

const HTML_NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  copy: "©",
};

/**
 * HTML 文字参照（数値参照・主な実体参照）をデコードする。
 */
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return HTML_NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ""))
    .replace(/\r/g, "")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function collapseInlineText(html: string): string {
  return stripTags(html).replace(/\s+/g, " ").trim();
}

/**
 * ヨシケイ HTML バイト列をレスポンスヘッダまたは文字コード指定に応じてデコードする。
 * ヨシケイの献立ページは Shift_JIS のため、明示的に UTF-8 でない場合は Shift_JIS でデコードする。
 */
export function decodeYoshikeiHtml(bytes: Uint8Array, contentType?: string | null): string {
  const normalized = (contentType ?? "").toLowerCase();
  if (normalized.includes("utf-8") || normalized.includes("utf8")) {
    return new TextDecoder("utf-8").decode(bytes);
  }
  return new TextDecoder("shift_jis").decode(bytes);
}

function extractFirstMatch(html: string, pattern: RegExp): string | null {
  const match = html.match(pattern);
  if (!match?.[1]) return null;
  const text = collapseInlineText(match[1]);
  return text || null;
}

function parseIngredientRows(tbodyHtml: string, twoPersonColIndex: number): DinnerRecipeIngredient[] {
  const ingredients: DinnerRecipeIngredient[] = [];
  const rowMatches = tbodyHtml.matchAll(/<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi);

  for (const rowMatch of rowMatches) {
    const attrs = rowMatch[1] ?? "";
    const rowBody = rowMatch[2] ?? "";
    const isHomeSeasoning = /ingredient--home/i.test(attrs);

    const cells = Array.from(rowBody.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi), (m) => m[1] ?? "");
    if (cells.length === 0) continue;

    const firstCell = cells[0] ?? "";
    const groupMatch = firstCell.match(/<span\b[^>]*label--circle[^>]*>([\s\S]*?)<\/span>/i);
    const group = groupMatch?.[1] ? collapseInlineText(groupMatch[1]) : undefined;
    const rawName = groupMatch ? firstCell.replace(groupMatch[0], "") : firstCell;
    const name = collapseInlineText(rawName);
    const amount = collapseInlineText(cells[twoPersonColIndex] ?? cells[1] ?? "");

    if (!name) continue;
    ingredients.push({
      name,
      amount,
      ...(group ? { group } : {}),
      isHomeSeasoning,
    });
  }

  return ingredients;
}

function findTwoPersonColumnIndex(tableHtml: string): number {
  const theadMatch = tableHtml.match(/<thead\b[^>]*>([\s\S]*?)<\/thead>/i);
  if (!theadMatch?.[1]) return 1;
  const headers = Array.from(theadMatch[1].matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi), (m) =>
    collapseInlineText(m[1] ?? ""),
  );
  const idx = headers.findIndex((h) => h.includes("2人"));
  return Math.max(idx, 1);
}

function parseDishesIngredients(html: string): DinnerRecipeDish[] {
  const dishes: DinnerRecipeDish[] = [];
  const parts = html.split(/<div\s+class="menu-recipe__ingredients-item\b[^"]*">/i).slice(1);

  for (const part of parts) {
    const label = extractFirstMatch(part, /<span\b[^>]*menu-recipe__ingredients-label[^>]*>([\s\S]*?)<\/span>/i) ?? "";
    const name = extractFirstMatch(part, /<h4\b[^>]*menu-recipe__ingredients-name[^>]*>([\s\S]*?)<\/h4>/i) ?? "";
    if (!name) continue;

    const tableMatch = part.match(/<table\b[^>]*ingredients-table[^>]*>([\s\S]*?)<\/table>/i);
    const tableHtml = tableMatch?.[1] ?? "";
    const tbodyMatch = tableHtml.match(/<tbody\b[^>]*>([\s\S]*?)<\/tbody>/i);
    const twoPersonColIndex = findTwoPersonColumnIndex(tableHtml);
    const ingredients = tbodyMatch?.[1] ? parseIngredientRows(tbodyMatch[1], twoPersonColIndex) : [];

    dishes.push({
      label: label || "献立",
      name,
      ingredients,
      steps: [],
    });
  }

  return dishes;
}

function parseStepsFromInnerHtml(innerHtml: string): string[] {
  const withSeasoningLabels = innerHtml.replace(
    /<span\b[^>]*label--circle[^>]*>([\s\S]*?)<\/span>/gi,
    (_, label: string) => `[${collapseInlineText(label)}]`,
  );

  // 行頭または <br> 直後の丸数字ラベルを手順の区切りとして分割し、文中の参照ラベルは「（1）」表記に変換する
  const stepMarker = "__YOSHIKEI_STEP_SPLIT__";
  const marked = withSeasoningLabels.replace(
    /(^|<br\s*\/?>)\s*<span\b[^>]*menu--\d+[^>]*>\s*<span\b[^>]*label--round[^>]*>\s*(\d+)\s*<\/span>\s*<\/span>/gi,
    stepMarker,
  );

  const chunks = marked
    .split(stepMarker)
    .map((chunk) => {
      const inlineResolved = chunk.replace(
        /<span\b[^>]*menu--\d+[^>]*>\s*<span\b[^>]*label--round[^>]*>\s*(\d+)\s*<\/span>\s*<\/span>/gi,
        (_, refNum: string) => `（${refNum}）`,
      );
      const lines = inlineResolved
        .split(/<br\s*\/?>/gi)
        .map((line) => stripTags(line))
        .filter((line) => line.length > 0);
      return lines.join("\n").trim();
    })
    .filter((step) => step.length > 0);

  return chunks;
}

function attachCookingSteps(html: string, dishes: DinnerRecipeDish[]): void {
  const cookingParts = html.split(/<li\s+class="menu-recipe__cooking__item\b[^"]*">/i).slice(1);

  for (let i = 0; i < cookingParts.length; i += 1) {
    const part = cookingParts[i] ?? "";
    const title = extractFirstMatch(part, /<h4\b[^>]*ordered-list__title[^>]*>([\s\S]*?)<\/h4>/i);
    const innerMatch = part.match(/<li\b[^>]*ordered-list__inner-item[^>]*>([\s\S]*?)<\/li>/i);
    if (!innerMatch?.[1]) continue;

    const steps = parseStepsFromInnerHtml(innerMatch[1]);
    if (steps.length === 0) continue;

    const target = (title ? dishes.find((dish) => dish.name === title) : undefined) ?? dishes[i];
    if (target) {
      target.steps = steps;
    } else if (title) {
      dishes.push({
        label: "献立",
        name: title,
        ingredients: [],
        steps,
      });
    }
  }
}

function parsePreparations(html: string): string[] {
  const prepMatch = html.match(/<ul\b[^>]*menu-recipe__preparation-list[^>]*>([\s\S]*?)<\/ul>/i);
  if (!prepMatch?.[1]) return [];

  const items: string[] = [];
  for (const m of prepMatch[1].matchAll(/<li\b[^>]*preparation-list__item[^>]*>([\s\S]*?)<\/li>/gi)) {
    const raw = m[1] ?? "";
    const labelMatch = raw.match(/<span\b[^>]*label--round[^>]*>([\s\S]*?)<\/span>/i);
    const label = labelMatch?.[1] ? collapseInlineText(labelMatch[1]) : "";
    const body = collapseInlineText(labelMatch ? raw.replace(labelMatch[0], "") : raw);
    if (!body) continue;
    items.push(label ? `${label}: ${body}` : body);
  }
  return items;
}

function parseCookingOrder(html: string): string[] {
  const orderMatch = html.match(/<ul\b[^>]*menu-recipe__order__list[^>]*>([\s\S]*?)<\/ul>/i);
  if (!orderMatch?.[1]) return [];

  return Array.from(orderMatch[1].matchAll(/<span\b[^>]*menu-recipe__order__num[^>]*>([\s\S]*?)<\/span>/gi))
    .map((m) => collapseInlineText(m[1] ?? ""))
    .filter((n) => n.length > 0);
}

function parseNutrients(html: string): DinnerRecipeNutrient[] {
  const tableMatch = html.match(/<table\b[^>]*top-section__nutrient-table[^>]*>([\s\S]*?)<\/table>/i);
  if (!tableMatch?.[1]) return [];

  const nutrients: DinnerRecipeNutrient[] = [];
  for (const row of tableMatch[1].matchAll(
    /<tr\b[^>]*>\s*<th\b[^>]*>([\s\S]*?)<\/th>\s*<td\b[^>]*>([\s\S]*?)<\/td>\s*<\/tr>/gi,
  )) {
    const label = collapseInlineText(row[1] ?? "");
    const value = collapseInlineText(row[2] ?? "");
    if (label && value) {
      nutrients.push({ label, value });
    }
  }
  return nutrients;
}

/**
 * ヨシケイ献立詳細ページ（`101502_D.aspx`）の HTML をパースして構造化レシピを返す（材料は 2 人用のみ抽出）。
 */
export function parseYoshikeiRecipeHtml(html: string): ParsedDinnerRecipe {
  const courseName =
    extractFirstMatch(html, /<span\b[^>]*top-section__category[^>]*>([\s\S]*?)<\/span>/i) ?? "ヨシケイ";

  const cookingTimeRaw = extractFirstMatch(html, /<div\b[^>]*box-text__content[^>]*>([\s\S]*?)<\/div>/i);
  const cookingTime = cookingTimeRaw ? cookingTimeRaw.replace(/\s+/g, "") : null;

  const expireNum = extractFirstMatch(html, /<span\b[^>]*top-section__expire__num[^>]*>([\s\S]*?)<\/span>/i);
  const expireWeek = extractFirstMatch(html, /<span\b[^>]*top-section__expire__week[^>]*>([\s\S]*?)<\/span>/i);
  const expireDate = expireNum ? `${expireNum}${expireWeek ?? ""}` : null;

  const dishes = parseDishesIngredients(html);
  attachCookingSteps(html, dishes);

  if (dishes.length === 0) {
    throw new Error("ヨシケイ献立ページからレシピ情報を抽出できませんでした");
  }

  return {
    courseName,
    cookingTime,
    expireDate,
    dishes,
    preparations: parsePreparations(html),
    cookingOrder: parseCookingOrder(html),
    nutrients: parseNutrients(html),
  };
}

/**
 * 指定 URL からヨシケイ献立ページを取得してパースする。
 */
export async function fetchAndParseDinnerRecipe(
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ParsedDinnerRecipe> {
  const response = await fetchImpl(url, withFetchTimeout({ method: "GET" }));
  if (!response.ok) {
    throw new Error(`ヨシケイ献立ページの取得に失敗しました (HTTP ${response.status})`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const html = decodeYoshikeiHtml(bytes, response.headers.get("content-type"));
  return parseYoshikeiRecipeHtml(html);
}

function sanitizeFileSegment(value: string): string {
  return value
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Obsidian `recipes/` に保存するノートタイトル（1日1ファイル、例: `2026-12-11 あじの一夜干し`）を生成する。
 */
export function buildDinnerRecipeNoteTitle(date: string, recipe: ParsedDinnerRecipe): string {
  const mainDish = sanitizeFileSegment(recipe.dishes[0]?.name ?? "ヨシケイ献立");
  return `${date} ${mainDish}`.trim();
}

function escapeYamlDoubleQuoted(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * パース済みレシピを Obsidian `recipes/`（`レシピ一覧.base` 対応）用の Markdown 全文へ整形する。
 */
export function formatDinnerRecipeObsidianMarkdown({
  date,
  weekdayJa,
  url,
  recipe,
}: {
  date: string;
  weekdayJa: string;
  url: string;
  recipe: ParsedDinnerRecipe;
}): string {
  const noteTitle = buildDinnerRecipeNoteTitle(date, recipe);
  const dishSummary = recipe.dishes.map((d) => d.name).join("・");

  const lines: string[] = [
    "---",
    `title: "${escapeYamlDoubleQuoted(noteTitle)}"`,
    `source: ${url}`,
    `created: ${date}`,
    `course: "${escapeYamlDoubleQuoted(recipe.courseName)}"`,
    ...(recipe.cookingTime ? [`cooking_time: "${escapeYamlDoubleQuoted(recipe.cookingTime)}"`] : []),
    `description: "${escapeYamlDoubleQuoted(dishSummary)}"`,
    "tags:",
    "  - cooking",
    "  - yoshikei",
    "cooked: false",
    "---",
    "",
    `# ${date}（${weekdayJa}）${recipe.courseName}`,
    "",
  ];

  const metaParts: string[] = [];
  if (recipe.cookingTime) metaParts.push(`調理時間: ${recipe.cookingTime}`);
  if (recipe.expireDate) metaParts.push(`消費期限: ${recipe.expireDate}`);
  if (metaParts.length > 0) {
    lines.push(`> ${metaParts.join(" / ")}`, "");
  }

  lines.push("## 献立", "");
  for (const dish of recipe.dishes) {
    lines.push(`- ${dish.label}: ${dish.name}`);
  }
  lines.push("");

  lines.push("## 材料（2人用）", "");
  for (const dish of recipe.dishes) {
    lines.push(`### ${dish.label}：${dish.name}`, "");
    if (dish.ingredients.length === 0) {
      lines.push("- 材料情報なし", "");
      continue;
    }
    for (const ing of dish.ingredients) {
      const prefix = ing.group ? `[${ing.group}] ` : "";
      const homeNote = ing.isHomeSeasoning ? "（自宅用意）" : "";
      const amountPart = ing.amount ? `：${ing.amount}` : "";
      lines.push(`- ${prefix}${ing.name}${amountPart}${homeNote}`);
    }
    lines.push("");
  }

  if (recipe.preparations.length > 0) {
    lines.push("## 下ごしらえ", "");
    for (const prep of recipe.preparations) {
      lines.push(`- ${prep}`);
    }
    lines.push("");
  }

  lines.push("## 作り方", "");
  if (recipe.cookingOrder.length > 0) {
    const orderNames = recipe.cookingOrder
      .map((num) => {
        const idx = Number.parseInt(num, 10) - 1;
        const dishName = recipe.dishes[idx]?.name;
        return dishName ? `${num}. ${dishName}` : num;
      })
      .join(" → ");
    lines.push(`> 調理順: ${orderNames}`, "");
  }

  recipe.dishes.forEach((dish, index) => {
    lines.push(`### ${index + 1}. ${dish.name}`, "");
    if (dish.steps.length === 0) {
      lines.push("手順情報なし", "");
      return;
    }
    dish.steps.forEach((step, stepIndex) => {
      const formattedStep = step.replace(/\n/g, "\n   ");
      lines.push(`${stepIndex + 1}. ${formattedStep}`);
    });
    lines.push("");
  });

  if (recipe.nutrients.length > 0) {
    lines.push("## 栄養情報（1人分）", "", "| 項目 | 量 |", "| --- | --- |");
    for (const nutrient of recipe.nutrients) {
      lines.push(`| ${nutrient.label} | ${nutrient.value} |`);
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
