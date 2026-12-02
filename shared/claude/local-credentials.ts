import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ANTHROPIC_OAUTH_BETA_HEADER, ANTHROPIC_OAUTH_TOKEN_URL, JSON_CONTENT_TYPE } from "../const.ts";
import { withFetchTimeout } from "../fetch-with-timeout.ts";
import type { AnthropicAuth } from "../llm.ts";
import { sanitizeErrorMessage } from "../sanitize-error.ts";

const REFRESH_MARGIN_SECONDS = 30;

interface LocalAnthropicConfig {
  base_url?: string;
  authentication?: {
    type?: string;
    client_id?: string;
    credentials_path?: string;
  };
}

interface LocalCredentialsPayload {
  type?: string;
  version?: string;
  access_token?: string;
  refresh_token?: string;
  expires_at?: number;
  [key: string]: unknown;
}

/**
 * Anthropic SDK（`ant auth login`）が利用する設定ディレクトリを解決する。
 */
export function resolveAnthropicConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const configured = (env.ANTHROPIC_CONFIG_DIR ?? "").trim();
  if (configured) return configured;
  if (platform === "win32") {
    const appData = (env.APPDATA ?? "").trim() || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "Anthropic");
  }
  return path.join(os.homedir(), ".config", "anthropic");
}

async function resolveActiveProfile(configDir: string, env: NodeJS.ProcessEnv): Promise<string> {
  const fromEnv = (env.ANTHROPIC_PROFILE ?? "").trim();
  if (fromEnv) return fromEnv;
  try {
    const pointer = (await readFile(path.join(configDir, "active_config"), "utf8")).trim();
    if (pointer) return pointer;
  } catch {
    // active_config が無い場合は default を使う
  }
  return "default";
}

async function refreshOAuthToken({
  tokenUrl,
  refreshToken,
  clientId,
  fetchImpl,
  nowMs,
}: {
  tokenUrl: string;
  refreshToken: string;
  clientId: string;
  fetchImpl: typeof fetch;
  nowMs: number;
}): Promise<{ accessToken: string; refreshToken?: string; expiresAt?: number }> {
  const response = await fetchImpl(
    tokenUrl,
    withFetchTimeout({
      method: "POST",
      headers: {
        "content-type": JSON_CONTENT_TYPE,
        "anthropic-beta": ANTHROPIC_OAUTH_BETA_HEADER,
      },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      }),
    }),
  );
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Anthropic OAuth refresh failed (${response.status}): ${sanitizeErrorMessage(text)}`);
  }
  const data = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!data.access_token) {
    throw new Error("Anthropic OAuth refresh response did not contain access_token");
  }
  const expiresAt =
    typeof data.expires_in === "number" && Number.isFinite(data.expires_in)
      ? Math.floor(nowMs / 1000) + Math.floor(data.expires_in)
      : undefined;
  return {
    accessToken: data.access_token,
    ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

/**
 * ローカル環境（`ANTHROPIC_API_KEY` → `ANTHROPIC_AUTH_TOKEN` → `ant auth login` の credentials ファイル）から
 * Anthropic API 認証情報を解決する。必要に応じて OAuth トークンをリフレッシュして資格情報ファイルを更新する。
 */
export async function resolveLocalAnthropicAuth({
  apiKey,
  env = process.env,
  configDir = resolveAnthropicConfigDir(env),
  fetchImpl = fetch,
  nowMs = Date.now(),
}: {
  apiKey?: string;
  env?: NodeJS.ProcessEnv;
  configDir?: string;
  fetchImpl?: typeof fetch;
  nowMs?: number;
} = {}): Promise<AnthropicAuth> {
  const directKey = (apiKey ?? env.ANTHROPIC_API_KEY ?? "").trim();
  if (directKey) {
    return { type: "apiKey", apiKey: directKey };
  }

  const directToken = (env.ANTHROPIC_AUTH_TOKEN ?? "").trim();
  if (directToken) {
    return { type: "oauth", accessToken: directToken };
  }

  const profile = await resolveActiveProfile(configDir, env);
  const configPath = path.join(configDir, "configs", `${profile}.json`);
  let config: LocalAnthropicConfig = {};
  try {
    config = JSON.parse(await readFile(configPath, "utf8")) as LocalAnthropicConfig;
  } catch {
    // config が無い場合でも credentials/<profile>.json の直接参照を試みる
  }

  const credentialsPath = config.authentication?.credentials_path?.trim()
    ? config.authentication.credentials_path.trim()
    : path.join(configDir, "credentials", `${profile}.json`);

  let creds: LocalCredentialsPayload;
  try {
    creds = JSON.parse(await readFile(credentialsPath, "utf8")) as LocalCredentialsPayload;
  } catch {
    throw new Error(
      "Anthropic の認証情報が見つかりません。.env に ANTHROPIC_API_KEY を設定するか、`ant auth login` でサインインしてください。",
    );
  }

  const accessToken = typeof creds.access_token === "string" ? creds.access_token.trim() : "";
  if (!accessToken) {
    throw new Error(`Credentials file at ${credentialsPath} is missing 'access_token'`);
  }

  const expiresAt = typeof creds.expires_at === "number" ? creds.expires_at : undefined;
  const nowSec = Math.floor(nowMs / 1000);
  const needsRefresh = expiresAt !== undefined && nowSec >= expiresAt - REFRESH_MARGIN_SECONDS;

  if (!needsRefresh) {
    return { type: "oauth", accessToken };
  }

  const clientId = config.authentication?.client_id?.trim();
  const refreshToken = typeof creds.refresh_token === "string" ? creds.refresh_token.trim() : "";
  if (!clientId || !refreshToken) {
    return { type: "oauth", accessToken };
  }

  const baseUrl = (config.base_url ?? "").trim().replace(/\/+$/, "");
  const tokenUrl = baseUrl ? `${baseUrl}/v1/oauth/token` : ANTHROPIC_OAUTH_TOKEN_URL;
  const refreshed = await refreshOAuthToken({
    tokenUrl,
    refreshToken,
    clientId,
    fetchImpl,
    nowMs,
  });

  const updated: LocalCredentialsPayload = {
    ...creds,
    access_token: refreshed.accessToken,
    ...(refreshed.refreshToken ? { refresh_token: refreshed.refreshToken } : {}),
    ...(refreshed.expiresAt !== undefined ? { expires_at: refreshed.expiresAt } : {}),
  };
  await writeFile(credentialsPath, `${JSON.stringify(updated, null, 2)}\n`, "utf8");

  return { type: "oauth", accessToken: refreshed.accessToken };
}
