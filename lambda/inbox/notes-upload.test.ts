import { PutObjectCommand } from "@aws-sdk/client-s3";
import { expect, test, vi } from "vitest";
import {
  IMAGE_MIME_JPEG,
  IMAGE_MIME_PNG,
  MAX_IMAGE_BYTES,
  MAX_PDF_UPLOAD_BYTES,
  PDF_CONTENT_TYPE,
} from "../../shared/const.ts";
import { createNotesUploadFetchHandler, resolveImageMediaType, sanitizeImageFilename } from "./notes-upload.ts";

function createMockS3() {
  const commands: PutObjectCommand[] = [];
  return {
    commands,
    client: {
      send: vi.fn(async (command: unknown) => {
        commands.push(command as PutObjectCommand);
        return {};
      }),
    },
  };
}

test("resolveImageMediaType は JPEG / PNG / GIF / WebP および octet-stream+拡張子を解決し HEIC 等を拒否する", () => {
  expect(resolveImageMediaType("image/jpeg", undefined)).toEqual({ mediaType: IMAGE_MIME_JPEG, defaultExt: ".jpg" });
  expect(resolveImageMediaType("image/jpg; charset=binary", undefined)).toEqual({
    mediaType: IMAGE_MIME_JPEG,
    defaultExt: ".jpg",
  });
  expect(resolveImageMediaType("image/png", undefined)).toEqual({ mediaType: IMAGE_MIME_PNG, defaultExt: ".png" });
  expect(resolveImageMediaType("application/octet-stream", "photo.JPEG")).toEqual({
    mediaType: IMAGE_MIME_JPEG,
    defaultExt: ".jpg",
  });
  expect(resolveImageMediaType(PDF_CONTENT_TYPE, undefined)).toEqual({
    mediaType: PDF_CONTENT_TYPE,
    defaultExt: ".pdf",
  });
  expect(resolveImageMediaType("application/octet-stream", "memo.PDF")).toEqual({
    mediaType: PDF_CONTENT_TYPE,
    defaultExt: ".pdf",
  });
  expect(resolveImageMediaType("image/heic", "IMG_0001.heic")).toBeNull();
  expect(resolveImageMediaType("text/plain", "note.txt")).toBeNull();
});

test("sanitizeImageFilename はパストラバーサル除去・URLデコード・拡張子小文字化・デフォルト名生成を行う", () => {
  const fixedNow = new Date("2026-12-02T08:05:09.000Z"); // JST: 2026-12-02 17:05:09
  expect(sanitizeImageFilename(undefined, ".jpg", fixedNow)).toBe("note_20261202_170509.jpg");
  expect(sanitizeImageFilename("../../etc/note.PNG", ".png", fixedNow)).toBe("note.png");
  expect(sanitizeImageFilename("%E6%89%8B%E6%9B%B8%E3%81%8D%E3%83%A1%E3%83%A2", ".jpg", fixedNow)).toBe(
    "手書きメモ.jpg",
  );
  expect(sanitizeImageFilename("..", ".png", fixedNow)).toBe("note_20261202_170509.png");
  expect(sanitizeImageFilename("../notes/tech-memo.PDF", ".pdf", fixedNow)).toBe("tech-memo.pdf");
  expect(sanitizeImageFilename(undefined, ".pdf", fixedNow)).toBe("note_20261202_170509.pdf");
});

test("Bearer トークンが不正または未指定の場合は 401 を返し S3 へ保存しない", async () => {
  const s3 = createMockS3();
  const handler = createNotesUploadFetchHandler({
    env: { NOTES_INBOX_BUCKET_NAME: "notes-inbox-bucket" },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
  });

  const missingAuth = await handler.fetch(
    new Request("https://notes-upload.infra-practice.jp/", {
      method: "POST",
      headers: { "content-type": IMAGE_MIME_JPEG },
      body: Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]),
    }),
  );
  expect(missingAuth.status).toBe(401);

  const wrongAuth = await handler.fetch(
    new Request("https://notes-upload.infra-practice.jp/", {
      method: "POST",
      headers: { authorization: "Bearer wrong", "content-type": IMAGE_MIME_JPEG },
      body: Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]),
    }),
  );
  expect(wrongAuth.status).toBe(401);
  expect(s3.commands).toHaveLength(0);
});

test("POST 以外のメソッドは 405 を返す", async () => {
  const s3 = createMockS3();
  const handler = createNotesUploadFetchHandler({
    env: { NOTES_INBOX_BUCKET_NAME: "notes-inbox-bucket" },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
  });

  const res = await handler.fetch(
    new Request("https://notes-upload.infra-practice.jp/", {
      method: "GET",
      headers: { authorization: "Bearer secret-token" },
    }),
  );
  expect(res.status).toBe(405);
  expect(s3.commands).toHaveLength(0);
});

test("JPEG バイナリを破損せずに S3 の notes_inbox/ へ保存し 202 Accepted を返す", async () => {
  const s3 = createMockS3();
  const handler = createNotesUploadFetchHandler({
    env: { NOTES_INBOX_BUCKET_NAME: "notes-inbox-bucket", NOTES_INBOX_FOLDER_NAME: "notes_inbox" },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
  });

  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x80, 0xff, 0xd9]);
  const res = await handler.fetch(
    new Request("https://notes-upload.infra-practice.jp/", {
      method: "POST",
      headers: {
        authorization: "Bearer secret-token",
        "content-type": IMAGE_MIME_JPEG,
        "x-file-name": "../nested/IMG_0001.JPG",
      },
      body: jpegBytes,
    }),
  );

  expect(res.status).toBe(202);
  expect(await res.json()).toEqual({
    status: "accepted",
    bucket: "notes-inbox-bucket",
    key: "notes_inbox/IMG_0001.jpg",
  });

  expect(s3.commands).toHaveLength(1);
  expect(s3.commands[0]).toBeInstanceOf(PutObjectCommand);
  expect(s3.commands[0].input).toEqual({
    Bucket: "notes-inbox-bucket",
    Key: "notes_inbox/IMG_0001.jpg",
    Body: jpegBytes,
    ContentType: IMAGE_MIME_JPEG,
  });
});

test("空ボディは 400、サイズ上限超過は 413、非対応画像形式は 415 を返す", async () => {
  const s3 = createMockS3();
  const handler = createNotesUploadFetchHandler({
    env: { NOTES_INBOX_BUCKET_NAME: "notes-inbox-bucket" },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
  });

  const emptyRes = await handler.fetch(
    new Request("https://notes-upload.infra-practice.jp/", {
      method: "POST",
      headers: { authorization: "Bearer secret-token", "content-type": IMAGE_MIME_PNG },
    }),
  );
  expect(emptyRes.status).toBe(400);

  const oversizedRes = await handler.fetch(
    new Request("https://notes-upload.infra-practice.jp/", {
      method: "POST",
      headers: { authorization: "Bearer secret-token", "content-type": IMAGE_MIME_PNG },
      body: Buffer.alloc(MAX_IMAGE_BYTES + 1, 1),
    }),
  );
  expect(oversizedRes.status).toBe(413);

  const heicRes = await handler.fetch(
    new Request("https://notes-upload.infra-practice.jp/", {
      method: "POST",
      headers: { authorization: "Bearer secret-token", "content-type": "image/heic" },
      body: Uint8Array.from([1, 2, 3, 4]),
    }),
  );
  expect(heicRes.status).toBe(415);
  expect(s3.commands).toHaveLength(0);
});

test("API Gateway HTTP API v2 イベント形式（isBase64Encoded: true）からバイナリ画像を復元して保存できる", async () => {
  const s3 = createMockS3();
  const handler = createNotesUploadFetchHandler({
    env: { NOTES_INBOX_BUCKET_NAME: "notes-inbox-bucket" },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
  });

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff]);
  const apigwEvent = {
    version: "2.0",
    headers: {
      Authorization: "Bearer secret-token",
      "Content-Type": IMAGE_MIME_PNG,
      "X-File-Name": "handwritten.png",
    },
    requestContext: { http: { method: "POST" } },
    body: pngBytes.toString("base64"),
    isBase64Encoded: true,
  };

  const res = await handler.fetch(
    new Request("http://lambda.internal/invocation", {
      method: "POST",
      body: JSON.stringify(apigwEvent),
    }),
  );

  expect(res.status).toBe(202);
  expect(await res.json()).toEqual({
    status: "accepted",
    bucket: "notes-inbox-bucket",
    key: "notes_inbox/handwritten.png",
  });
  expect(s3.commands[0].input.Body).toEqual(pngBytes);
});

test("Bun Lambda レイヤーが request.body を UTF-8 破壊しても request.aws の Base64 からバイナリを復元できる", async () => {
  const s3 = createMockS3();
  const handler = createNotesUploadFetchHandler({
    env: { NOTES_INBOX_BUCKET_NAME: "notes-inbox-bucket" },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
  });

  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x80, 0xfe, 0xff, 0xd9]);
  const corruptedUtf8Body = jpegBytes.toString("utf8");
  const req = new Request("https://notes-upload.infra-practice.jp/", {
    method: "POST",
    headers: {
      authorization: "Bearer secret-token",
      "content-type": IMAGE_MIME_JPEG,
      "x-file-name": "IMG_0051.jpg",
    },
    body: corruptedUtf8Body,
  }) as Request & { aws?: unknown };

  req.aws = {
    version: "2.0",
    headers: {
      authorization: "Bearer secret-token",
      "content-type": IMAGE_MIME_JPEG,
      "x-file-name": "IMG_0051.jpg",
    },
    requestContext: { http: { method: "POST" } },
    body: jpegBytes.toString("base64"),
    isBase64Encoded: true,
  };

  const res = await handler.fetch(req);
  expect(res.status).toBe(202);
  expect(s3.commands[0].input.Body).toEqual(jpegBytes);
});

test("PDF バイナリを破損せずに S3 の notes_inbox/ へ保存し PDF サイズ上限（10MB）を適用する", async () => {
  const s3 = createMockS3();
  const handler = createNotesUploadFetchHandler({
    env: { NOTES_INBOX_BUCKET_NAME: "notes-inbox-bucket", NOTES_INBOX_FOLDER_NAME: "notes_inbox" },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
  });

  const pdfBytes = Buffer.from("%PDF-1.4\n%multi-page-note\n%%EOF\n", "utf8");
  const okRes = await handler.fetch(
    new Request("https://notes-upload.infra-practice.jp/", {
      method: "POST",
      headers: {
        authorization: "Bearer secret-token",
        "content-type": PDF_CONTENT_TYPE,
        "x-file-name": "article-note.PDF",
      },
      body: pdfBytes,
    }),
  );

  expect(okRes.status).toBe(202);
  expect(await okRes.json()).toEqual({
    status: "accepted",
    bucket: "notes-inbox-bucket",
    key: "notes_inbox/article-note.pdf",
  });
  expect(s3.commands).toHaveLength(1);
  expect(s3.commands[0].input).toEqual({
    Bucket: "notes-inbox-bucket",
    Key: "notes_inbox/article-note.pdf",
    Body: pdfBytes,
    ContentType: PDF_CONTENT_TYPE,
  });

  const oversizedPdfRes = await handler.fetch(
    new Request("https://notes-upload.infra-practice.jp/", {
      method: "POST",
      headers: {
        authorization: "Bearer secret-token",
        "content-type": PDF_CONTENT_TYPE,
        "x-file-name": "huge.pdf",
      },
      body: Buffer.alloc(MAX_PDF_UPLOAD_BYTES + 1, 1),
    }),
  );
  expect(oversizedPdfRes.status).toBe(413);
  expect(s3.commands).toHaveLength(1);
});
