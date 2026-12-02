import type { Dirent } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ObsidianClient, ObsidianListedNote } from "../../interfaces/obsidian.ts";
import { tokyoDate } from "../tokyo-date.ts";
import { MARKDOWN_EXTENSION } from "./const.ts";
import {
  appendObsidianNoteContent,
  buildNoteKey,
  deriveNoteDateFromTitle,
  formatObsidianNote,
  stripFrontmatter,
} from "./helper.ts";

function isEnoentError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: string }).code === "ENOENT");
}

function extractFrontmatterDate(raw: string): string | undefined {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return undefined;
  const dateLine = match[1].match(/^date:\s*["']?(\d{4}[-/]\d{1,2}[-/]\d{1,2})["']?\s*$/m);
  if (!dateLine) return undefined;
  return deriveNoteDateFromTitle(dateLine[1]);
}

function resolveVaultFilePath(vaultPath: string, key: string): string {
  const cleanKey = key.replace(/^\/+/, "");
  const resolvedVault = path.resolve(vaultPath);
  const resolvedTarget = path.resolve(resolvedVault, ...cleanKey.split("/"));
  const relative = path.relative(resolvedVault, resolvedTarget);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Invalid note key outside vault: ${key}`);
  }
  return resolvedTarget;
}

/**
 * ローカルファイルシステム上の Obsidian Vault を直接読み書きするクライアントを生成する。
 * @param options Vault ルートパス
 * @returns `ObsidianClient` インスタンス
 */
export function createLocalObsidianClient({ vaultPath }: { vaultPath: string }): ObsidianClient {
  const rootPath = vaultPath.trim();
  if (!rootPath) {
    throw new Error("Local Obsidian vault path is required");
  }

  async function readRawOrNull(filePath: string): Promise<string | null> {
    try {
      return await readFile(filePath, "utf8");
    } catch (error) {
      if (isEnoentError(error)) return null;
      throw error;
    }
  }

  async function writeUtf8(filePath: string, content: string): Promise<void> {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, content, "utf8");
  }

  return {
    async createNote({ folder, title, markdown, date, tags }) {
      const key = buildNoteKey(folder, title);
      const filePath = resolveVaultFilePath(rootPath, key);
      await writeUtf8(filePath, formatObsidianNote({ title, markdown, date, tags }));
      return key;
    },

    async saveOrAppendNote({ folder, title, markdown, date, tags }) {
      const key = buildNoteKey(folder, title);
      const filePath = resolveVaultFilePath(rootPath, key);
      const existing = await readRawOrNull(filePath);
      const content =
        existing === null
          ? formatObsidianNote({ title, markdown, date, tags })
          : appendObsidianNoteContent(existing, markdown);
      await writeUtf8(filePath, content);
      return key;
    },

    async listNotes({ folder, createdDateGte, createdDateLte }) {
      const cleanFolder = folder.trim().replace(/^\/+|\/+$/g, "");
      const folderPath = cleanFolder ? resolveVaultFilePath(rootPath, cleanFolder) : path.resolve(rootPath);
      let entries: Dirent[];
      try {
        entries = await readdir(folderPath, { withFileTypes: true });
      } catch (error) {
        if (isEnoentError(error)) return [];
        throw error;
      }

      const notes: ObsidianListedNote[] = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith(MARKDOWN_EXTENSION)) {
          continue;
        }
        const title = entry.name.slice(0, -MARKDOWN_EXTENSION.length);
        const key = cleanFolder ? `${cleanFolder}/${entry.name}` : entry.name;
        const filePath = path.join(folderPath, entry.name);

        let createdDate = deriveNoteDateFromTitle(title);
        if (!createdDate) {
          const raw = await readFile(filePath, "utf8");
          createdDate = extractFrontmatterDate(raw);
        }
        if (!createdDate) {
          const fileStat = await stat(filePath);
          createdDate = tokyoDate(fileStat.mtime);
        }

        if (createdDateGte && createdDate < createdDateGte) continue;
        if (createdDateLte && createdDate > createdDateLte) continue;

        notes.push({
          id: key,
          key,
          title,
          createdDate,
        });
      }
      return notes.sort((a, b) => a.key.localeCompare(b.key));
    },

    async readMarkdown(key: string) {
      const filePath = resolveVaultFilePath(rootPath, key);
      const raw = await readFile(filePath, "utf8");
      return stripFrontmatter(raw);
    },
  };
}
