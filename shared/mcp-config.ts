import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { LineClient } from "../interfaces/line.ts";
import { withFetchTimeout } from "./fetch-with-timeout.ts";
import { createLineClient } from "./line/line.ts";

export interface McpServerConnection {
  url: string;
  headers: Record<string, string>;
}

export function defaultGeminiMcpConfigPath(): string {
  return path.join(os.homedir(), ".gemini", "config", "mcp_config.json");
}

function toStringHeaders(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined && v !== null) {
      result[k] = String(v);
    }
  }
  return result;
}

/**
 * `mcp_config.json`（または環境変数）から指定 MCP サーバーの接続先 URL とヘッダを読み込む。
 */
export async function loadMcpServerConfig(
  serverName: string,
  {
    env = process.env,
    configPath = defaultGeminiMcpConfigPath(),
  }: {
    env?: NodeJS.ProcessEnv;
    configPath?: string;
  } = {},
): Promise<McpServerConnection | null> {
  if (serverName === "line-notification") {
    const envUrl = (env.LINE_MCP_URL ?? "").trim();
    if (envUrl) {
      const rawHeaders = (env.LINE_MCP_HEADERS ?? "").trim();
      const parsed = rawHeaders ? (JSON.parse(rawHeaders) as unknown) : {};
      return { url: envUrl, headers: toStringHeaders(parsed) };
    }
  }

  let raw: string;
  try {
    raw = await readFile(configPath, "utf8");
  } catch {
    return null;
  }

  let data: { mcpServers?: Record<string, { url?: unknown; headers?: unknown }> };
  try {
    data = JSON.parse(raw) as typeof data;
  } catch {
    return null;
  }

  const server = data?.mcpServers?.[serverName];
  if (!server || typeof server.url !== "string" || !server.url.trim()) {
    return null;
  }
  return {
    url: server.url.trim(),
    headers: toStringHeaders(server.headers),
  };
}

/**
 * HTTP ベースの MCP サーバーに対して JSON-RPC 2.0 `tools/call` を実行し、テキストペイロードを返す。
 */
export async function callMcpTool({
  connection,
  toolName,
  args,
  fetchImpl = fetch,
}: {
  connection: McpServerConnection;
  toolName: string;
  args: Record<string, unknown>;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const response = await fetchImpl(
    connection.url,
    withFetchTimeout({
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...connection.headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: toolName,
          arguments: args,
        },
      }),
    }),
  );
  if (!response.ok) {
    throw new Error(`MCP server (${toolName}) returned HTTP ${response.status}`);
  }
  const rpc = (await response.json()) as {
    result?: { content?: Array<{ text?: string }>; isError?: boolean };
    error?: { message?: string };
  };
  if (rpc.error) {
    throw new Error(`MCP error (${toolName}): ${rpc.error.message || "unknown error"}`);
  }
  const text = rpc.result?.content?.[0]?.text ?? "";
  if (rpc.result?.isError) {
    throw new Error(`MCP tool failed (${toolName}): ${text}`);
  }
  return text;
}

/**
 * 環境変数（`LINE_CHANNEL_ACCESS_TOKEN` / `LINE_USER_ID`）または `line-notification` MCP サーバー経由で
 * LINE 通知を送信する `LineClient` を構築する。
 */
export async function createLocalLineClient({
  channelAccessToken,
  userId,
  env = process.env,
  configPath = defaultGeminiMcpConfigPath(),
  fetchImpl = fetch,
}: {
  channelAccessToken?: string;
  userId?: string;
  env?: NodeJS.ProcessEnv;
  configPath?: string;
  fetchImpl?: typeof fetch;
} = {}): Promise<LineClient> {
  const token = (channelAccessToken ?? env.LINE_CHANNEL_ACCESS_TOKEN ?? "").trim();
  const resolvedUserId = (userId ?? env.LINE_USER_ID ?? "").trim();
  if (token && resolvedUserId) {
    return createLineClient({ channelAccessToken: token, userId: resolvedUserId, fetchImpl });
  }

  const connection = await loadMcpServerConfig("line-notification", { env, configPath });
  if (!connection) {
    throw new Error(
      "LINE 通知設定が見つかりません。LINE_CHANNEL_ACCESS_TOKEN / LINE_USER_ID を設定するか、~/.gemini/config/mcp_config.json に line-notification を設定してください。",
    );
  }

  return {
    async push(text: string): Promise<void> {
      await callMcpTool({
        connection,
        toolName: "line_send_notification",
        args: { text },
        fetchImpl,
      });
    },
  };
}
