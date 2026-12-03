import { PutObjectCommand } from "@aws-sdk/client-s3";
import { expect, test, vi } from "vitest";
import { MAX_PDF_UPLOAD_BYTES, PDF_CONTENT_TYPE } from "../../shared/const.ts";
import {
  createCreditCardBillUploadFetchHandler,
  isPdfMagicBytes,
  isSupportedPdfUpload,
  sanitizePdfFilename,
} from "./credit-card-bill-upload.ts";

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

const SAMPLE_PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "latin1");

test("isPdfMagicBytes と isSupportedPdfUpload は PDF Content-Type・拡張子・マジックバイトを判定し非 PDF を拒否する", () => {
  expect(isPdfMagicBytes(SAMPLE_PDF_BYTES)).toBe(true);
  expect(isPdfMagicBytes(Buffer.from("not a pdf"))).toBe(false);

  expect(isSupportedPdfUpload("application/pdf", undefined, Buffer.from([1, 2, 3]))).toBe(true);
  expect(isSupportedPdfUpload("application/pdf; charset=binary", undefined, Buffer.from([1, 2, 3]))).toBe(true);
  expect(isSupportedPdfUpload("application/octet-stream", "statement_202611.PDF", Buffer.from([1, 2, 3]))).toBe(true);
  expect(isSupportedPdfUpload("application/octet-stream", undefined, SAMPLE_PDF_BYTES)).toBe(true);
  expect(isSupportedPdfUpload("", undefined, SAMPLE_PDF_BYTES)).toBe(true);

  expect(isSupportedPdfUpload("image/jpeg", "photo.jpg", Buffer.from([0xff, 0xd8]))).toBe(false);
  expect(isSupportedPdfUpload("application/octet-stream", "notes.txt", Buffer.from("hello"))).toBe(false);
});

test("sanitizePdfFilename はパストラバーサル除去・URLデコード・小文字 .pdf 正規化・デフォルト名生成を行う", () => {
  const fixedNow = new Date("2026-12-03T00:05:09.000Z"); // JST: 2026-12-03 09:05:09
  expect(sanitizePdfFilename(undefined, fixedNow)).toBe("statement_20261203_090509.pdf");
  expect(sanitizePdfFilename("../../etc/statement_202611.PDF", fixedNow)).toBe("statement_202611.pdf");
  expect(sanitizePdfFilename("statement_202611%204.pdf", fixedNow)).toBe("statement_202611 4.pdf");
  expect(sanitizePdfFilename("2026年11月明細", fixedNow)).toBe("2026年11月明細.pdf");
  expect(sanitizePdfFilename("..", fixedNow)).toBe("statement_20261203_090509.pdf");
});

test("Bearer トークンが不正または未指定の場合は 401 を返し S3 へ保存しない", async () => {
  const s3 = createMockS3();
  const handler = createCreditCardBillUploadFetchHandler({
    env: { CREDIT_CARD_BILL_INBOX_BUCKET_NAME: "cc-inbox-bucket" },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
  });

  const missingAuth = await handler.fetch(
    new Request("https://credit-card-upload.infra-practice.jp/", {
      method: "POST",
      headers: { "content-type": PDF_CONTENT_TYPE },
      body: SAMPLE_PDF_BYTES,
    }),
  );
  expect(missingAuth.status).toBe(401);

  const wrongAuth = await handler.fetch(
    new Request("https://credit-card-upload.infra-practice.jp/", {
      method: "POST",
      headers: { authorization: "Bearer wrong", "content-type": PDF_CONTENT_TYPE },
      body: SAMPLE_PDF_BYTES,
    }),
  );
  expect(wrongAuth.status).toBe(401);
  expect(s3.commands).toHaveLength(0);
});

test("POST 以外のメソッドは 405 を返す", async () => {
  const s3 = createMockS3();
  const handler = createCreditCardBillUploadFetchHandler({
    env: { CREDIT_CARD_BILL_INBOX_BUCKET_NAME: "cc-inbox-bucket" },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
  });

  const res = await handler.fetch(
    new Request("https://credit-card-upload.infra-practice.jp/", {
      method: "GET",
      headers: { authorization: "Bearer secret-token" },
    }),
  );
  expect(res.status).toBe(405);
  expect(s3.commands).toHaveLength(0);
});

test("PDF バイナリを破損せずに S3 の credit_card_bill_inbox/ へ保存し 202 Accepted を返す", async () => {
  const s3 = createMockS3();
  const handler = createCreditCardBillUploadFetchHandler({
    env: {
      CREDIT_CARD_BILL_INBOX_BUCKET_NAME: "cc-inbox-bucket",
      CREDIT_CARD_BILL_INBOX_FOLDER_NAME: "credit_card_bill_inbox",
    },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
  });

  const pdfBytes = Buffer.concat([SAMPLE_PDF_BYTES, Buffer.from([0x00, 0x80, 0xfe, 0xff])]);
  const res = await handler.fetch(
    new Request("https://credit-card-upload.infra-practice.jp/", {
      method: "POST",
      headers: {
        authorization: "Bearer secret-token",
        "content-type": PDF_CONTENT_TYPE,
        "x-file-name": "../nested/statement_202611.PDF",
      },
      body: pdfBytes,
    }),
  );

  expect(res.status).toBe(202);
  expect(await res.json()).toEqual({
    status: "accepted",
    bucket: "cc-inbox-bucket",
    key: "credit_card_bill_inbox/statement_202611.pdf",
  });

  expect(s3.commands).toHaveLength(1);
  expect(s3.commands[0]).toBeInstanceOf(PutObjectCommand);
  expect(s3.commands[0].input).toEqual({
    Bucket: "cc-inbox-bucket",
    Key: "credit_card_bill_inbox/statement_202611.pdf",
    Body: pdfBytes,
    ContentType: PDF_CONTENT_TYPE,
  });
});

test("空ボディは 400、サイズ上限超過は 413、非対応メディアタイプは 415 を返す", async () => {
  const s3 = createMockS3();
  const handler = createCreditCardBillUploadFetchHandler({
    env: { CREDIT_CARD_BILL_INBOX_BUCKET_NAME: "cc-inbox-bucket" },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
  });

  const emptyRes = await handler.fetch(
    new Request("https://credit-card-upload.infra-practice.jp/", {
      method: "POST",
      headers: { authorization: "Bearer secret-token", "content-type": PDF_CONTENT_TYPE },
    }),
  );
  expect(emptyRes.status).toBe(400);

  const oversizedRes = await handler.fetch(
    new Request("https://credit-card-upload.infra-practice.jp/", {
      method: "POST",
      headers: { authorization: "Bearer secret-token", "content-type": PDF_CONTENT_TYPE },
      body: Buffer.alloc(MAX_PDF_UPLOAD_BYTES + 1, 1),
    }),
  );
  expect(oversizedRes.status).toBe(413);

  const invalidTypeRes = await handler.fetch(
    new Request("https://credit-card-upload.infra-practice.jp/", {
      method: "POST",
      headers: { authorization: "Bearer secret-token", "content-type": "text/plain" },
      body: "plain text",
    }),
  );
  expect(invalidTypeRes.status).toBe(415);
  expect(s3.commands).toHaveLength(0);
});

test("API Gateway HTTP API v2 イベント形式（isBase64Encoded: true）からバイナリ PDF を復元して保存できる", async () => {
  const s3 = createMockS3();
  const handler = createCreditCardBillUploadFetchHandler({
    env: { CREDIT_CARD_BILL_INBOX_BUCKET_NAME: "cc-inbox-bucket" },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
  });

  const pdfBytes = Buffer.concat([SAMPLE_PDF_BYTES, Buffer.from([0x89, 0xfe, 0xff])]);
  const apigwEvent = {
    version: "2.0",
    headers: {
      Authorization: "Bearer secret-token",
      "Content-Type": PDF_CONTENT_TYPE,
      "X-File-Name": "statement_202611.pdf",
    },
    requestContext: { http: { method: "POST" } },
    body: pdfBytes.toString("base64"),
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
    bucket: "cc-inbox-bucket",
    key: "credit_card_bill_inbox/statement_202611.pdf",
  });
  expect(s3.commands[0].input.Body).toEqual(pdfBytes);
});

test("Bun Lambda レイヤーが request.body を UTF-8 破壊しても request.aws の Base64 から PDF バイナリを復元できる", async () => {
  const s3 = createMockS3();
  const handler = createCreditCardBillUploadFetchHandler({
    env: { CREDIT_CARD_BILL_INBOX_BUCKET_NAME: "cc-inbox-bucket" },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
  });

  const pdfBytes = Buffer.concat([SAMPLE_PDF_BYTES, Buffer.from([0x00, 0x80, 0xfe, 0xff])]);
  const corruptedUtf8Body = pdfBytes.toString("utf8");
  const req = new Request("https://credit-card-upload.infra-practice.jp/", {
    method: "POST",
    headers: {
      authorization: "Bearer secret-token",
      "content-type": PDF_CONTENT_TYPE,
      "x-file-name": "statement_202611.pdf",
    },
    body: corruptedUtf8Body,
  }) as Request & { aws?: unknown };

  req.aws = {
    version: "2.0",
    headers: {
      authorization: "Bearer secret-token",
      "content-type": PDF_CONTENT_TYPE,
      "x-file-name": "statement_202611.pdf",
    },
    requestContext: { http: { method: "POST" } },
    body: pdfBytes.toString("base64"),
    isBase64Encoded: true,
  };

  const res = await handler.fetch(req);
  expect(res.status).toBe(202);
  expect(s3.commands[0].input.Body).toEqual(pdfBytes);
});
