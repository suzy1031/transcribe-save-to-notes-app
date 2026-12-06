import { expect, test } from "vitest";
import { TYPESAFE_SYSTEM_ONE_URL } from "../const.ts";
import { parseTranscriptionOutput } from "./prompt.ts";
import { classifyHandwrittenNoteWithJev, decideHandwrittenNoteRoute } from "./routing.ts";

test("parseTranscriptionOutput は JSON / コードフェンス / 禁止文字 / 日付フォールバックを正規化する", () => {
  expect(
    parseTranscriptionOutput(
      '```json\n{"date":"2026/12/6","topicTitle":"React: 最適化/メモ*1","markdown":"# メモ\\n本文"}\n```',
      "2026-12-01",
    ),
  ).toEqual({
    date: "2026-12-06",
    topicTitle: "React 最適化 メモ 1",
    markdown: "# メモ\n本文",
  });

  expect(
    parseTranscriptionOutput(
      JSON.stringify({ date: null, topicTitle: "アイデアメモ", markdown: "- 案1" }),
      "2026-12-06",
    ),
  ).toEqual({
    date: "2026-12-06",
    topicTitle: "アイデアメモ",
    markdown: "- 案1",
  });

  expect(() => parseTranscriptionOutput("not json", "2026-12-06")).toThrow(/JSON パース/);
  expect(() => parseTranscriptionOutput(JSON.stringify({ date: "2026-12-06", markdown: "  " }), "2026-12-06")).toThrow(
    /markdown が含まれていません/,
  );
});

test("decideHandwrittenNoteRoute は真理値表に従って 7 カテゴリと 01_inbox フォールバックを決定する", () => {
  const daily = decideHandwrittenNoteRoute({
    noulProbability: 0.92,
    choiceLabel: "daily",
    choiceProbabilities: { daily: 0.91, study: 0.05 },
    topicTitle: "今日の振り返り",
    date: "2026-12-06",
  });
  expect(daily).toMatchObject({
    folder: "00_daily_notes",
    title: "2026-12-06",
    saveMode: "append",
    tags: ["daily"],
    category: "daily",
    isFallback: false,
  });

  const study = decideHandwrittenNoteRoute({
    noulProbability: 0.88,
    choiceLabel: "study",
    choiceProbabilities: { study: 0.9, knowledge: 0.08 },
    topicTitle: "AWS IAM WIF 設計",
    date: "2026-12-06",
  });
  expect(study).toMatchObject({
    folder: "02_study",
    title: "AWS IAM WIF 設計",
    saveMode: "create",
    tags: ["study"],
    category: "study",
    isFallback: false,
  });

  const recipe = decideHandwrittenNoteRoute({
    noulProbability: 0.85,
    choiceLabel: "recipe",
    choiceProbabilities: { recipe: 0.89 },
    topicTitle: "鶏むね肉の照り焼き",
    date: "2026-12-06",
  });
  expect(recipe).toMatchObject({
    folder: "recipes",
    title: "鶏むね肉の照り焼き",
    saveMode: "create",
    tags: ["cooking"],
    category: "recipe",
    isFallback: false,
  });

  // Noul < 0.30 -> 対象外フォールバック
  const excluded = decideHandwrittenNoteRoute({
    noulProbability: 0.12,
    choiceLabel: "study",
    choiceProbabilities: { study: 0.95 },
    topicTitle: "断片メモ",
    date: "2026-12-06",
  });
  expect(excluded).toMatchObject({
    folder: "01_inbox",
    title: "断片メモ",
    saveMode: "create",
    tags: [],
    category: null,
    isFallback: true,
  });
  expect(excluded.reason).toContain("対象外判定");

  // 0.30 <= Noul < 0.70 -> Noul 保留帯
  const noulHold = decideHandwrittenNoteRoute({
    noulProbability: 0.55,
    choiceLabel: "ideas",
    choiceProbabilities: { ideas: 0.95 },
    topicTitle: "曖昧メモ",
    date: "2026-12-06",
  });
  expect(noulHold.folder).toBe("01_inbox");
  expect(noulHold.isFallback).toBe(true);
  expect(noulHold.reason).toContain("Noul 保留帯");

  // Choice < 0.85 -> Choice 確信度不足
  const choiceHold = decideHandwrittenNoteRoute({
    noulProbability: 0.9,
    choiceLabel: "knowledge",
    choiceProbabilities: { knowledge: 0.65, study: 0.35 },
    topicTitle: "経済とIT",
    date: "2026-12-06",
  });
  expect(choiceHold.folder).toBe("01_inbox");
  expect(choiceHold.isFallback).toBe(true);
  expect(choiceHold.reason).toContain("Choice 確信度不足");
});

test("classifyHandwrittenNoteWithJev は TypeSafe /v1/systemone へ Noul + Choice を送信し結果を返す", async () => {
  const captured: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  const result = await classifyHandwrittenNoteWithJev({
    apiKey: "ts-api-key",
    title: "Rust 所有権メモ",
    body: "borrow checker の基本ルール",
    fetchImpl: async (url, init) => {
      captured.push({
        url: String(url),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return new Response(
        JSON.stringify({
          model: "jev-latest",
          answers: {
            is_categorizable: { type: "noul", noul: 0.94 },
            target_folder: {
              type: "choice",
              choice: "study",
              probabilities: { study: 0.96, knowledge: 0.03 },
            },
          },
        }),
        { status: 200 },
      );
    },
  });

  expect(captured).toHaveLength(1);
  expect(captured[0].url).toBe(TYPESAFE_SYSTEM_ONE_URL);
  expect(captured[0].headers.get("authorization")).toBe("Bearer ts-api-key");
  expect(captured[0].body.model).toBe("jev-latest");
  expect(captured[0].body.state).toEqual({
    source_folder: "notes_inbox",
    title: "Rust 所有権メモ",
    body: "borrow checker の基本ルール",
  });
  expect(result).toEqual({
    noulProbability: 0.94,
    choiceLabel: "study",
    choiceProbabilities: { study: 0.96, knowledge: 0.03 },
  });
});

test("classifyHandwrittenNoteWithJev は API エラーやキー未設定時にフォールバックせず例外を送出する", async () => {
  await expect(
    classifyHandwrittenNoteWithJev({
      apiKey: " ",
      title: "テスト",
      body: "本文",
    }),
  ).rejects.toThrow(/typesafeApiKey/);

  await expect(
    classifyHandwrittenNoteWithJev({
      apiKey: "ts-api-key",
      title: "テスト",
      body: "本文",
      fetchImpl: async () => new Response("server error", { status: 500 }),
    }),
  ).rejects.toThrow(/500/);
});
