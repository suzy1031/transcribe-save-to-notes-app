import {
  DEFAULT_OBSIDIAN_DAILY_FOLDER,
  DEFAULT_OBSIDIAN_INBOX_FOLDER,
  DEFAULT_TYPESAFE_MODEL,
  EXTERNAL_API_FETCH_TIMEOUT_MS,
  JEV_MAX_BODY_CHARS,
  JSON_CONTENT_TYPE,
  TYPESAFE_SYSTEM_ONE_URL,
} from "../const.ts";
import { withFetchTimeout } from "../fetch-with-timeout.ts";

export type NoteRouteCategory = "daily" | "wish_list" | "study" | "knowledge" | "ideas" | "life_plan" | "recipe";
export type NoteSaveMode = "append" | "create";

export interface HandwrittenNoteRoutingDecision {
  folder: string;
  title: string;
  saveMode: NoteSaveMode;
  tags: string[];
  category: NoteRouteCategory | null;
  isFallback: boolean;
  reason: string;
  noulProbability: number;
  choiceLabel: string;
  choiceProbability: number;
}

export interface JevRawClassification {
  noulProbability: number;
  choiceLabel: string;
  choiceProbabilities: Record<string, number>;
}

export const NOUL_MIN_THRESHOLD = 0.3;
export const NOUL_THRESHOLD = 0.7;
export const CHOICE_THRESHOLD = 0.85;

export const HANDWRITTEN_NOTE_QUESTIONS = {
  is_categorizable: {
    type: "noul" as const,
    instructions:
      "`title` と `body` は、その日の日記・振り返り・行動記録（daily）、" +
      "行きたい場所・旅行・やりたいこと・欲しいもの（wish_list）、" +
      "IT・技術学習メモ（study）、" +
      "ビジネス・心理・経済等の一般知識や用語メモ（knowledge）、" +
      "作りたいものや自動化のアイディアメモ（ideas）、" +
      "人生設計・資産形成・将来目標等の整理メモ（life_plan）、" +
      "料理レシピや作りたい料理のメモ（recipe）のいずれかに該当するか？",
    criteria: {
      true:
        "その日の出来事・振り返り・行動記録・日々の雑感や当日タスクの日記メモ、" +
        "行きたい旅行先・観光スポット・温泉・やりたい体験・欲しいもののメモ、" +
        "技術・開発の学習メモ、ビジネス・心理学・経済学などの知識や用語の整理、" +
        "実現したいアプリ・自動化のアイディアメモ、" +
        "人生設計・資産形成・キャリア・家族・将来目標に関する整理・相談ログ、" +
        "または料理のレシピ・作り方・作りたい料理名のメモである。",
      false:
        "サンプル・テスト用ノート、システム設計書、契約・手続き等の事務的な重要事項メモ、" +
        "意味が判別できない断片的な走り書き、または上記7カテゴリのいずれにも明確に当てはまらない雑記である。",
    },
  },
  target_folder: {
    type: "choice" as const,
    instructions: "`title` と `body` の内容から、最も適切な保存先カテゴリを1つ選んでください。",
    criteria: {
      daily: "その日の出来事・振り返り・行動記録・日々の雑感・日記・当日分の TODO メモ",
      wish_list:
        "行きたい旅行先・観光地・温泉・施設、やりたい体験やレジャー（野球観戦・お出かけ等）、欲しいものや購入検討メモ",
      study: "IT・プログラミング・AI・セキュリティ・システム設計・開発プロセスに関する技術学習メモ",
      knowledge: "ビジネス・マーケティング・心理学・経済学・思考法・一般教養などの用語や概念のメモ",
      ideas: "作りたいアプリ、日常の自動化アイディア、今後の企画や構想に関するメモ",
      life_plan:
        "人生設計、資産形成・貯蓄目標、移住・キャリア・将来の家族計画など長期的な生き方や価値観の整理・相談ログ（単発の旅行やレジャーのメモは含まない）",
      recipe: "料理のレシピ、作り方、食材の下ごしらえや調理手順、作りたい料理名のメモ",
    },
  },
};

const CATEGORY_METADATA: Record<NoteRouteCategory, { folder: string; saveMode: NoteSaveMode; tags: string[] }> = {
  daily: { folder: DEFAULT_OBSIDIAN_DAILY_FOLDER, saveMode: "append", tags: ["daily"] },
  wish_list: { folder: "02_wish_list", saveMode: "create", tags: ["wish-list"] },
  study: { folder: "02_study", saveMode: "create", tags: ["study"] },
  knowledge: { folder: "03_knowledge", saveMode: "create", tags: ["knowledge"] },
  ideas: { folder: "ideas", saveMode: "create", tags: ["ideas"] },
  life_plan: { folder: "04_life_plan", saveMode: "create", tags: ["life-plan"] },
  recipe: { folder: "recipes", saveMode: "create", tags: ["cooking"] },
};

function isNoteRouteCategory(value: string): value is NoteRouteCategory {
  return Object.hasOwn(CATEGORY_METADATA, value);
}

/**
 * Jev の回答確率を受け取り、真理値表に従って保存先フォルダ・ファイル名・保存方式・タグを決定する。
 * @param input Jev 判定結果とノートのメタ情報
 * @returns 最終的な保存ルーティング決定
 */
export function decideHandwrittenNoteRoute({
  noulProbability,
  choiceLabel,
  choiceProbabilities,
  topicTitle,
  date,
  dailyFolder = DEFAULT_OBSIDIAN_DAILY_FOLDER,
  inboxFolder = DEFAULT_OBSIDIAN_INBOX_FOLDER,
}: {
  noulProbability: number;
  choiceLabel: string;
  choiceProbabilities: Record<string, number>;
  topicTitle: string;
  date: string;
  dailyFolder?: string;
  inboxFolder?: string;
}): HandwrittenNoteRoutingDecision {
  const choiceProbability = Number(choiceProbabilities[choiceLabel] ?? 0);
  const fallbackTitle = topicTitle.trim() || date;

  if (noulProbability < NOUL_MIN_THRESHOLD) {
    return {
      folder: inboxFolder,
      title: fallbackTitle,
      saveMode: "create",
      tags: [],
      category: null,
      isFallback: true,
      reason: `対象外判定 (Noul=${noulProbability.toFixed(3)} < ${NOUL_MIN_THRESHOLD.toFixed(2)})`,
      noulProbability,
      choiceLabel,
      choiceProbability,
    };
  }

  if (noulProbability < NOUL_THRESHOLD) {
    return {
      folder: inboxFolder,
      title: fallbackTitle,
      saveMode: "create",
      tags: [],
      category: null,
      isFallback: true,
      reason: `Noul 保留帯 (Noul=${noulProbability.toFixed(3)} < ${NOUL_THRESHOLD.toFixed(2)})`,
      noulProbability,
      choiceLabel,
      choiceProbability,
    };
  }

  if (choiceProbability < CHOICE_THRESHOLD) {
    return {
      folder: inboxFolder,
      title: fallbackTitle,
      saveMode: "create",
      tags: [],
      category: null,
      isFallback: true,
      reason: `Choice 確信度不足 (${choiceLabel}=${choiceProbability.toFixed(3)} < ${CHOICE_THRESHOLD.toFixed(2)})`,
      noulProbability,
      choiceLabel,
      choiceProbability,
    };
  }

  if (!isNoteRouteCategory(choiceLabel)) {
    return {
      folder: inboxFolder,
      title: fallbackTitle,
      saveMode: "create",
      tags: [],
      category: null,
      isFallback: true,
      reason: `未知の選択肢キー: ${choiceLabel}`,
      noulProbability,
      choiceLabel,
      choiceProbability,
    };
  }

  const meta = CATEGORY_METADATA[choiceLabel];
  const folder = choiceLabel === "daily" ? dailyFolder : meta.folder;
  const title = choiceLabel === "daily" ? date : fallbackTitle;

  return {
    folder,
    title,
    saveMode: meta.saveMode,
    tags: [...meta.tags],
    category: choiceLabel,
    isFallback: false,
    reason: `移動条件達成 (Noul=${noulProbability.toFixed(3)}, ${choiceLabel}=${choiceProbability.toFixed(3)})`,
    noulProbability,
    choiceLabel,
    choiceProbability,
  };
}

interface TypeSafeSystemOneResponse {
  model?: string;
  answers?: {
    is_categorizable?: {
      type?: string;
      noul?: number;
    };
    target_folder?: {
      type?: string;
      choice?: string;
      probabilities?: Record<string, number>;
    };
  };
  error?: { message?: string } | string;
}

/**
 * TypeSafe System One API（Jev）に 1 リクエスト（Noul + Choice）を送信し、判定確率を取得する。
 * API 障害やレスポンス不正時はフォールバックせず例外を送出する。
 * @param options API キー・ノート内容・モデル名・fetch 実装
 * @returns Jev の生判定結果
 */
export async function classifyHandwrittenNoteWithJev({
  apiKey,
  title,
  body,
  sourceFolder = "notes_inbox",
  model = DEFAULT_TYPESAFE_MODEL,
  maxChars = JEV_MAX_BODY_CHARS,
  fetchImpl = fetch,
}: {
  apiKey: string;
  title: string;
  body: string;
  sourceFolder?: string;
  model?: string;
  maxChars?: number;
  fetchImpl?: typeof fetch;
}): Promise<JevRawClassification> {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    throw new Error("TypeSafe API key (typesafeApiKey) is required");
  }

  const payload = {
    model,
    state: {
      source_folder: sourceFolder,
      title,
      body: body.slice(0, maxChars),
    },
    questions: HANDWRITTEN_NOTE_QUESTIONS,
  };

  const response = await fetchImpl(
    TYPESAFE_SYSTEM_ONE_URL,
    withFetchTimeout(
      {
        method: "POST",
        headers: {
          "content-type": JSON_CONTENT_TYPE,
          authorization: `Bearer ${trimmedKey}`,
        },
        body: JSON.stringify(payload),
      },
      EXTERNAL_API_FETCH_TIMEOUT_MS,
    ),
  );

  const rawBody = await response.text();
  if (!response.ok) {
    throw new Error(`TypeSafe Jev API failed: ${response.status} ${rawBody}`);
  }

  let parsed: TypeSafeSystemOneResponse;
  try {
    parsed = JSON.parse(rawBody) as TypeSafeSystemOneResponse;
  } catch (error) {
    throw new Error(`TypeSafe Jev API returned invalid JSON: ${(error as Error).message}`);
  }

  const noul = parsed.answers?.is_categorizable?.noul;
  const choice = parsed.answers?.target_folder?.choice;
  const probabilities = parsed.answers?.target_folder?.probabilities;

  if (typeof noul !== "number" || typeof choice !== "string" || !probabilities || typeof probabilities !== "object") {
    throw new Error("TypeSafe Jev API response is missing required answers (is_categorizable / target_folder)");
  }

  return {
    noulProbability: noul,
    choiceLabel: choice,
    choiceProbabilities: probabilities,
  };
}
