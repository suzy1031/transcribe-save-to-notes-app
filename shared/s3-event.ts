import type { S3EventLike } from "../interfaces/csv.ts";

export interface S3EventTarget {
  bucket: string;
  key: string;
  filename: string;
}

/**
 * S3 Event Notification の URL エンコード済みオブジェクトキー（スペースは `+`）を復元する。
 * @param rawKey S3 イベントの `object.key`
 * @returns デコード済みキー
 */
export function decodeS3ObjectKey(rawKey: string): string {
  try {
    return decodeURIComponent(rawKey.replace(/\+/g, " "));
  } catch {
    return rawKey;
  }
}

/**
 * S3 `CopyObjectCommand` の `CopySource` 向けにバケット名とキーを URL エンコードする。
 * @param bucket S3 バケット名
 * @param key S3 オブジェクトキー
 * @returns エンコード済み `CopySource` 文字列
 */
export function encodeS3CopySource(bucket: string, key: string): string {
  return `${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * S3 イベントから指定プレフィックス直下の対象拡張子ファイルを抽出する。
 * @param event Lambda イベント
 * @param folderName 対象フォルダプレフィックス（例: `csv_inbox`, `notes_inbox`）
 * @param allowedExtensions 許可する拡張子一覧（小文字・ドット付き、例: `[".csv"]`）
 * @returns 処理対象 S3 オブジェクト一覧
 */
export function extractS3EventTargets(
  event: unknown,
  folderName: string,
  allowedExtensions: ReadonlyArray<string>,
): S3EventTarget[] {
  const s3Event = event as S3EventLike | undefined;
  if (!s3Event || !Array.isArray(s3Event.Records)) return [];

  const cleanFolder = folderName.replace(/^\/+|\/+$/g, "");
  if (!cleanFolder) return [];
  const prefix = `${cleanFolder}/`;
  const normalizedExts = allowedExtensions.map((ext) => ext.toLowerCase());
  const targets: S3EventTarget[] = [];

  for (const record of s3Event.Records) {
    const bucket = record?.s3?.bucket?.name?.trim();
    const rawKey = record?.s3?.object?.key;
    if (!bucket || !rawKey) continue;

    const key = decodeS3ObjectKey(rawKey);
    if (!key.startsWith(prefix)) continue;

    const filename = key.slice(prefix.length);
    if (!filename || filename.includes("/")) continue;

    const lowerName = filename.toLowerCase();
    if (!normalizedExts.some((ext) => lowerName.endsWith(ext))) continue;

    targets.push({ bucket, key, filename });
  }
  return targets;
}
