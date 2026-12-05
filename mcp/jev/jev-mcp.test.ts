import { expect, test } from "vitest";
import { createJevMcpFetchHandler } from "./index.ts";
import { createJevMcpServer } from "./server.ts";

test("createJevMcpServer は initialize / tools/list / jev_classify_note_folder を処理する", async () => {
  const server = createJevMcpServer({
    resolveApiKey: async () => "ts-test-key",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          model: "jev-latest",
          answers: {
            is_categorizable: { type: "noul", noul: 0.93 },
            target_folder: {
              type: "choice",
              choice: "ideas",
              probabilities: { ideas: 0.91, study: 0.05 },
            },
          },
        }),
        { status: 200 },
      ),
  });

  const initRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26" },
  });
  expect(initRes && "result" in initRes ? initRes.result : null).toMatchObject({
    serverInfo: { name: "typesafe-jev-mcp" },
  });

  const listRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
  });
  const tools = listRes && "result" in listRes ? (listRes.result as { tools: Array<{ name: string }> }).tools : [];
  expect(tools.map((t) => t.name)).toEqual(["jev_classify_note_folder"]);

  const callRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "jev_classify_note_folder",
      arguments: {
        title: "家計簿自動化案",
        body: "レシート撮影から自動でカテゴリ分類したい",
        date: "2026-12-06",
      },
    },
  });
  const text =
    callRes && "result" in callRes ? (callRes.result as { content: Array<{ text: string }> }).content[0].text : "{}";
  expect(JSON.parse(text)).toMatchObject({
    folder: "ideas",
    title: "家計簿自動化案",
    saveMode: "create",
    tags: ["ideas"],
    category: "ideas",
    isFallback: false,
  });
});

test("createJevMcpServer は不正パラメータにエラーを返し、createJevMcpFetchHandler は Bearer 認証を検証する", async () => {
  const server = createJevMcpServer({
    resolveApiKey: async () => "ts-test-key",
    fetchImpl: async () => new Response("upstream error", { status: 502 }),
  });

  const invalidRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "jev_classify_note_folder", arguments: { title: "" } },
  });
  expect(invalidRes && "error" in invalidRes).toBe(true);

  const errorRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "jev_classify_note_folder", arguments: { title: "メモ", body: "本文" } },
  });
  expect(errorRes && "result" in errorRes ? (errorRes.result as { isError?: boolean }).isError : false).toBe(true);

  const fetchHandler = createJevMcpFetchHandler({
    server,
    resolveAuthToken: async () => "secret-mcp-token",
  });
  const unauthorized = await fetchHandler.fetch(
    new Request("https://jev.infra-practice.jp/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    }),
  );
  expect(unauthorized.status).toBe(401);

  const authorized = await fetchHandler.fetch(
    new Request("https://jev.infra-practice.jp/", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer secret-mcp-token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    }),
  );
  expect(authorized.status).toBe(200);
});
