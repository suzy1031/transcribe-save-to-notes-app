import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { resolveAnthropicConfigDir, resolveLocalAnthropicAuth } from "./local-credentials.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "anthropic-creds-test-"));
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

test("resolveAnthropicConfigDir は Windows で %APPDATA%\\Anthropic を返す", () => {
  expect(resolveAnthropicConfigDir({ APPDATA: "C:\\Users\\test\\AppData\\Roaming" }, "win32")).toBe(
    path.join("C:\\Users\\test\\AppData\\Roaming", "Anthropic"),
  );
  expect(resolveAnthropicConfigDir({ ANTHROPIC_CONFIG_DIR: "/custom/dir" }, "win32")).toBe("/custom/dir");
});

test("resolveLocalAnthropicAuth は有効期限内の credentials/<profile>.json から oauth トークンを返す", async () => {
  const dir = await makeTempDir();
  await mkdir(path.join(dir, "configs"), { recursive: true });
  await mkdir(path.join(dir, "credentials"), { recursive: true });
  await writeFile(path.join(dir, "active_config"), "work\n", "utf8");
  await writeFile(
    path.join(dir, "configs", "work.json"),
    JSON.stringify({ authentication: { type: "user_oauth", client_id: "cid-1" } }),
    "utf8",
  );
  await writeFile(
    path.join(dir, "credentials", "work.json"),
    JSON.stringify({
      type: "oauth_token",
      access_token: "oauth-valid-token",
      refresh_token: "refresh-1",
      expires_at: 2_000_000_000,
    }),
    "utf8",
  );

  const auth = await resolveLocalAnthropicAuth({
    env: {},
    configDir: dir,
    nowMs: 1_900_000_000 * 1000,
  });
  expect(auth).toEqual({ type: "oauth", accessToken: "oauth-valid-token" });
});

test("resolveLocalAnthropicAuth は期限切れトークンを refresh_token で更新してファイルに書き戻す", async () => {
  const dir = await makeTempDir();
  await mkdir(path.join(dir, "configs"), { recursive: true });
  await mkdir(path.join(dir, "credentials"), { recursive: true });
  await writeFile(
    path.join(dir, "configs", "default.json"),
    JSON.stringify({ authentication: { type: "user_oauth", client_id: "cid-default" } }),
    "utf8",
  );
  const credsPath = path.join(dir, "credentials", "default.json");
  await writeFile(
    credsPath,
    JSON.stringify({
      type: "oauth_token",
      access_token: "expired-token",
      refresh_token: "refresh-old",
      expires_at: 1_000,
    }),
    "utf8",
  );

  const auth = await resolveLocalAnthropicAuth({
    env: {},
    configDir: dir,
    nowMs: 2_000 * 1000,
    fetchImpl: async (url, init) => {
      expect(String(url)).toBe("https://api.anthropic.com/v1/oauth/token");
      expect(JSON.parse(String(init?.body))).toEqual({
        grant_type: "refresh_token",
        refresh_token: "refresh-old",
        client_id: "cid-default",
      });
      return new Response(
        JSON.stringify({
          access_token: "new-access-token",
          refresh_token: "new-refresh-token",
          expires_in: 3600,
        }),
        { status: 200 },
      );
    },
  });

  expect(auth).toEqual({ type: "oauth", accessToken: "new-access-token" });
  const saved = JSON.parse(await readFile(credsPath, "utf8")) as Record<string, unknown>;
  expect(saved.access_token).toBe("new-access-token");
  expect(saved.refresh_token).toBe("new-refresh-token");
  expect(saved.expires_at).toBe(5600);
});

test("resolveLocalAnthropicAuth は認証情報が一切無い場合わかりやすいエラーを投げる", async () => {
  const dir = await makeTempDir();
  await expect(resolveLocalAnthropicAuth({ env: {}, configDir: dir })).rejects.toThrow(/ant auth login/);
});
