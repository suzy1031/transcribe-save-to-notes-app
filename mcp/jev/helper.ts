import { createJsonRpcError, JSONRPC_INVALID_PARAMS } from "../jsonrpc.ts";

export interface ClassifyNoteFolderArgs {
  title: string;
  body: string;
  date?: string;
  sourceFolder?: string;
}

/**
 * `jev_classify_note_folder` ツールの引数を検証・正規化して返す。
 * @param args ツール呼び出し引数オブジェクト
 * @returns 検証済みの引数
 */
export function parseClassifyNoteFolderArgs(args: Record<string, unknown>): ClassifyNoteFolderArgs {
  const title = typeof args.title === "string" ? args.title.trim() : "";
  if (!title) {
    throw createJsonRpcError(JSONRPC_INVALID_PARAMS, "title must be a non-empty string");
  }
  const body = typeof args.body === "string" ? args.body.trim() : "";
  if (!body) {
    throw createJsonRpcError(JSONRPC_INVALID_PARAMS, "body must be a non-empty string");
  }
  const date = typeof args.date === "string" && args.date.trim() !== "" ? args.date.trim() : undefined;
  const sourceFolder =
    typeof args.sourceFolder === "string" && args.sourceFolder.trim() !== "" ? args.sourceFolder.trim() : undefined;

  return {
    title,
    body,
    ...(date ? { date } : {}),
    ...(sourceFolder ? { sourceFolder } : {}),
  };
}
