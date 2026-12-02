import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { callMcpTool, createLocalLineClient, loadMcpServerConfig } from "./mcp-config.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcp-config-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("loadMcpServerConfig は mcp_config.json からサーバー URL とヘッダを読み込む", async () => {
  const dir = await makeTempDir();
  const configPath = path.join(dir, "mcp_config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      mcpServers: {
        "line-notification": {
          url: "https://line.infra-practice.jp/",
          headers: { Authorization: "Bearer mcp-secret" },
        },
      },
    }),
    "utf8",
  );

  expect(await loadMcpServerConfig("line-notification", { env: {}, configPath })).toEqual({
    url: "https://line.infra-practice.jp/",
    headers: { Authorization: "Bearer mcp-secret" },
  });
  expect(await loadMcpServerConfig("missing", { env: {}, configPath })).toBeNull();
});

test("loadMcpServerConfig は LINE_MCP_URL / LINE_MCP_HEADERS を優先する", async () => {
  const dir = await makeTempDir();
  const configPath = path.join(dir, "non-existent.json");
  const conn = await loadMcpServerConfig("line-notification", {
    env: {
      LINE_MCP_URL: "https://custom-line.example.com/",
      LINE_MCP_HEADERS: '{"Authorization":"Bearer env-token"}',
    },
    configPath,
  });
  expect(conn).toEqual({
    url: "https://custom-line.example.com/",
    headers: { Authorization: "Bearer env-token" },
  });
});

test("createLocalLineClient は mcp_config.json の line-notification 経由で通知を送信する", async () => {
  const dir = await makeTempDir();
  const configPath = path.join(dir, "mcp_config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      mcpServers: {
        "line-notification": {
          url: "https://line.infra-practice.jp/",
          headers: { Authorization: "Bearer mcp-secret" },
        },
      },
    }),
    "utf8",
  );

  const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  const client = await createLocalLineClient({
    env: {},
    configPath,
    fetchImpl: async (url, init) => {
      requests.push({
        url: String(url),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: "ok" }] },
        }),
        { status: 200 },
      );
    },
  });

  await client.push("テスト通知");
  expect(requests).toHaveLength(1);
  expect(requests[0].url).toBe("https://line.infra-practice.jp/");
  expect(requests[0].headers.get("authorization")).toBe("Bearer mcp-secret");
  expect(requests[0].body).toEqual({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "line_send_notification",
      arguments: { text: "テスト通知" },
    },
  });
});

test("callMcpTool は JSON-RPC エラー時に例外を投げる", async () => {
  await expect(
    callMcpTool({
      connection: { url: "https://line.infra-practice.jp/", headers: {} },
      toolName: "line_send_notification",
      args: { text: "ng" },
      fetchImpl: async () =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "Unauthorized" } }), {
          status: 200,
        }),
    }),
  ).rejects.toThrow(/Unauthorized/);
});
