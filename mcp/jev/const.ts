import type { McpToolDefinition } from "../types.ts";

export const JEV_MCP_SERVER_NAME = "typesafe-jev-mcp";
export const JEV_MCP_SERVER_VERSION = "0.1.0";
export const JEV_MCP_PROTOCOL_VERSION = "2025-03-26";

export const JEV_MCP_TOOLS: ReadonlyArray<McpToolDefinition> = [
  {
    name: "jev_classify_note_folder",
    description:
      "TypeSafe Jev を用いてノートの内容を判定し、Obsidian の保存先フォルダ・ファイル名・保存方式（append/create）・タグ・判定スコアを返す。",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "ノートのタイトル（内容を表す短いタイトル）",
        },
        body: {
          type: "string",
          description: "ノートの本文（Markdown）",
        },
        date: {
          type: "string",
          description: "ノートの日付（YYYY-MM-DD、省略時は JST 当日）",
        },
        sourceFolder: {
          type: "string",
          description: "元の受信フォルダ名（省略時は notes_inbox）",
        },
      },
      required: ["title", "body"],
    },
  },
];
