import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type { SecretsClientLike } from "../../interfaces/shared.ts";
import { loadCredentials, settingsFromEnv } from "../../shared/settings.ts";
import { createMcpFetchHandler } from "../http.ts";
import type { CreateMcpFetchHandlerOptions, McpServer } from "../types.ts";
import { createJevMcpServer } from "./server.ts";

/**
 * 環境変数と Secrets Manager から TypeSafe API キーを遅延初期化する Jev MCP サーバーを構築する。
 * @param env 環境変数オブジェクト（デフォルトは `process.env`）
 * @param secretsClient Secrets Manager クライアント（テスト用オーバーライド可）
 * @returns `McpServer` インスタンス
 */
export function createJevMcpServerFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  secretsClient?: SecretsClientLike,
): McpServer {
  const settings = settingsFromEnv(env);
  return createJevMcpServer({
    model: settings.typesafeModel,
    dailyFolder: settings.obsidianDailyFolder,
    inboxFolder: settings.obsidianInboxFolder,
    resolveApiKey: async () => {
      if (settings.typesafeApiKey) return settings.typesafeApiKey;
      const client = secretsClient ?? new SecretsManagerClient({ region: settings.bedrockRegion });
      const credentials = await loadCredentials(settings, client);
      return credentials.typesafeApiKey ?? "";
    },
  });
}

/**
 * Bearer トークン認証付きの TypeSafe Jev MCP HTTP / Lambda Fetch ハンドラーを生成する。
 * @param options サーバー実装・トークン解決関数・環境変数
 * @returns `fetch(request)` を持つハンドラーオブジェクト
 */
export function createJevMcpFetchHandler(options: CreateMcpFetchHandlerOptions = {}): {
  fetch(request: Request): Promise<Response>;
} {
  const env = options.env ?? process.env;
  return createMcpFetchHandler({
    ...options,
    createServer: options.createServer ?? (() => createJevMcpServerFromEnv(env, options.secretsClient)),
  });
}

export default createJevMcpFetchHandler();
