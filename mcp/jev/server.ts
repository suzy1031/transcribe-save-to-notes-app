import {
  DEFAULT_OBSIDIAN_DAILY_FOLDER,
  DEFAULT_OBSIDIAN_INBOX_FOLDER,
  DEFAULT_TYPESAFE_MODEL,
} from "../../shared/const.ts";
import { sanitizeErrorMessage } from "../../shared/sanitize-error.ts";
import { tokyoDate } from "../../shared/tokyo-date.ts";
import { classifyHandwrittenNoteWithJev, decideHandwrittenNoteRoute } from "../../shared/transcribe/routing.ts";
import {
  createJsonRpcError,
  createMcpServerTransport,
  formatToolResult,
  isRecord,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_METHOD_NOT_FOUND,
} from "../jsonrpc.ts";
import type { CreateJevMcpServerOptions, McpServer, McpToolCallResult } from "../types.ts";
import { JEV_MCP_PROTOCOL_VERSION, JEV_MCP_SERVER_NAME, JEV_MCP_SERVER_VERSION, JEV_MCP_TOOLS } from "./const.ts";
import { parseClassifyNoteFolderArgs } from "./helper.ts";

/**
 * TypeSafe Jev による Obsidian フォルダ判定を MCP ツールとして公開するサーバーを生成する。
 * @param options 分類関数または API キー解決関数・モデル設定
 * @returns `McpServer` インスタンス
 */
export function createJevMcpServer({
  classify,
  resolveApiKey,
  model = DEFAULT_TYPESAFE_MODEL,
  dailyFolder = DEFAULT_OBSIDIAN_DAILY_FOLDER,
  inboxFolder = DEFAULT_OBSIDIAN_INBOX_FOLDER,
  fetchImpl = fetch,
}: CreateJevMcpServerOptions = {}): McpServer {
  let cachedApiKey: string | undefined;

  async function getApiKey(): Promise<string> {
    if (!cachedApiKey) {
      if (!resolveApiKey) {
        throw new Error("createJevMcpServer requires either classify or resolveApiKey");
      }
      cachedApiKey = await resolveApiKey();
    }
    return cachedApiKey;
  }

  async function executeTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    if (name !== "jev_classify_note_folder") {
      throw createJsonRpcError(JSONRPC_INVALID_PARAMS, `Unknown tool: ${name}`);
    }
    const parsed = parseClassifyNoteFolderArgs(args);
    if (classify) {
      const result = await classify(parsed);
      return formatToolResult(result);
    }

    const apiKey = await getApiKey();
    const raw = await classifyHandwrittenNoteWithJev({
      apiKey,
      title: parsed.title,
      body: parsed.body,
      sourceFolder: parsed.sourceFolder,
      model,
      fetchImpl,
    });
    const decision = decideHandwrittenNoteRoute({
      noulProbability: raw.noulProbability,
      choiceLabel: raw.choiceLabel,
      choiceProbabilities: raw.choiceProbabilities,
      topicTitle: parsed.title,
      date: parsed.date ?? tokyoDate(),
      dailyFolder,
      inboxFolder,
    });
    return formatToolResult(decision);
  }

  async function dispatchMethod(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    switch (method) {
      case "initialize": {
        const requestedVersion =
          typeof params.protocolVersion === "string" && params.protocolVersion.trim() !== ""
            ? params.protocolVersion
            : JEV_MCP_PROTOCOL_VERSION;
        return {
          protocolVersion: requestedVersion,
          capabilities: { tools: {} },
          serverInfo: { name: JEV_MCP_SERVER_NAME, version: JEV_MCP_SERVER_VERSION },
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return { tools: JEV_MCP_TOOLS };
      case "tools/call": {
        const name = typeof params.name === "string" ? params.name.trim() : "";
        if (!name) throw createJsonRpcError(JSONRPC_INVALID_PARAMS, "Missing tool name");
        const rawArgs = params.arguments ?? {};
        if (!isRecord(rawArgs)) {
          throw createJsonRpcError(JSONRPC_INVALID_PARAMS, "Invalid tool arguments: expected an object");
        }
        try {
          return await executeTool(name, rawArgs);
        } catch (error) {
          const err = error as Error & { code?: number };
          if (typeof err.code === "number") throw err;
          return formatToolResult(`Tool execution failed: ${sanitizeErrorMessage(err.message)}`, true);
        }
      }
      default:
        throw createJsonRpcError(JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  return createMcpServerTransport(dispatchMethod);
}
