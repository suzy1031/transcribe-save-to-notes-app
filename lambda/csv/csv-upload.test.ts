import { PutObjectCommand } from "@aws-sdk/client-s3";
import { expect, test, vi } from "vitest";
import { CSV_CONTENT_TYPE, MAX_CSV_UPLOAD_BYTES } from "../../shared/const.ts";
import { createCsvUploadFetchHandler, sanitizeCsvFilename } from "./csv-upload.ts";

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

test("sanitizeCsvFilename はパストラバーサル除去・URLデコード・拡張子補完・デフォルト名生成を行う", () => {
  const fixedNow = new Date("2026-12-02T01:02:03.000Z"); // JST: 2026-12-02 10:02:03
  expect(sanitizeCsvFilename(undefined, fixedNow)).toBe("household_20261202_100203.csv");
  expect(sanitizeCsvFilename("   ", fixedNow)).toBe("household_20261202_100203.csv");
  expect(sanitizeCsvFilename("../../etc/passwd", fixedNow)).toBe("passwd.csv");
  expect(sanitizeCsvFilename("C:\\Users\\test\\amounts.CSV", fixedNow)).toBe("amounts.csv");
  expect(sanitizeCsvFilename("2026%E5%B9%B412%E6%9C%88.csv", fixedNow)).toBe("2026年12月.csv");
  expect(sanitizeCsvFilename("..", fixedNow)).toBe("household_20261202_100203.csv");
});

test("Bearer トークンが不正または未指定の場合は 401 を返し S3 へ保存しない", async () => {
  const s3 = createMockS3();
  const handler = createCsvUploadFetchHandler({
    env: { CSV_INBOX_BUCKET_NAME: "csv-inbox-bucket" },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
  });

  const missingAuth = await handler.fetch(
    new Request("https://csv-upload.infra-practice.jp/", {
      method: "POST",
      body: "金額,内容\n1000,本\n",
    }),
  );
  expect(missingAuth.status).toBe(401);

  const wrongAuth = await handler.fetch(
    new Request("https://csv-upload.infra-practice.jp/", {
      method: "POST",
      headers: { authorization: "Bearer wrong-token" },
      body: "金額,内容\n1000,本\n",
    }),
  );
  expect(wrongAuth.status).toBe(401);
  expect(s3.commands).toHaveLength(0);
});

test("POST 以外のメソッドは 405 を返す", async () => {
  const s3 = createMockS3();
  const handler = createCsvUploadFetchHandler({
    env: { CSV_INBOX_BUCKET_NAME: "csv-inbox-bucket" },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
  });

  const res = await handler.fetch(
    new Request("https://csv-upload.infra-practice.jp/", {
      method: "GET",
      headers: { authorization: "Bearer secret-token" },
    }),
  );
  expect(res.status).toBe(405);
  expect(s3.commands).toHaveLength(0);
});

test("text/csv と x-file-name で S3 の csv_inbox/ に保存し 202 Accepted を返す", async () => {
  const s3 = createMockS3();
  const handler = createCsvUploadFetchHandler({
    env: { CSV_INBOX_BUCKET_NAME: "csv-inbox-bucket", CSV_INBOX_FOLDER_NAME: "csv_inbox" },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
  });

  const csvBody = "金額,内容,支払,区分,日付\n1000,ランチ,現金,,2026-12-02\n";
  const res = await handler.fetch(
    new Request("https://csv-upload.infra-practice.jp/", {
      method: "POST",
      headers: {
        authorization: "Bearer secret-token",
        "content-type": CSV_CONTENT_TYPE,
        "x-file-name": "../nested/amounts.csv",
      },
      body: csvBody,
    }),
  );

  expect(res.status).toBe(202);
  expect(await res.json()).toEqual({
    status: "accepted",
    bucket: "csv-inbox-bucket",
    key: "csv_inbox/amounts.csv",
  });

  expect(s3.commands).toHaveLength(1);
  expect(s3.commands[0]).toBeInstanceOf(PutObjectCommand);
  expect(s3.commands[0].input).toEqual({
    Bucket: "csv-inbox-bucket",
    Key: "csv_inbox/amounts.csv",
    Body: csvBody,
    ContentType: CSV_CONTENT_TYPE,
  });
});

test("x-file-name 省略時はデフォルトファイル名で保存する", async () => {
  const s3 = createMockS3();
  const handler = createCsvUploadFetchHandler({
    env: { CSV_INBOX_BUCKET_NAME: "csv-inbox-bucket" },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
    now: () => new Date("2026-12-02T01:02:03.000Z"),
  });

  const res = await handler.fetch(
    new Request("https://csv-upload.infra-practice.jp/", {
      method: "POST",
      headers: {
        authorization: "Bearer secret-token",
        "content-type": "text/plain",
      },
      body: "金額,内容\n500,コーヒー\n",
    }),
  );

  expect(res.status).toBe(202);
  expect(await res.json()).toEqual({
    status: "accepted",
    bucket: "csv-inbox-bucket",
    key: "csv_inbox/household_20261202_100203.csv",
  });
});

test("application/json の { filename, content } 形式を受け付ける", async () => {
  const s3 = createMockS3();
  const handler = createCsvUploadFetchHandler({
    env: { CSV_INBOX_BUCKET_NAME: "csv-inbox-bucket" },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
  });

  const res = await handler.fetch(
    new Request("https://csv-upload.infra-practice.jp/", {
      method: "POST",
      headers: {
        authorization: "Bearer secret-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        filename: "december",
        content: "金額,内容\n1200,書籍\n",
      }),
    }),
  );

  expect(res.status).toBe(202);
  expect(await res.json()).toEqual({
    status: "accepted",
    bucket: "csv-inbox-bucket",
    key: "csv_inbox/december.csv",
  });
  expect(s3.commands[0].input.Body).toBe("金額,内容\n1200,書籍\n");
});

test("空ボディは 400、サイズ上限超過は 413 を返す", async () => {
  const s3 = createMockS3();
  const handler = createCsvUploadFetchHandler({
    env: { CSV_INBOX_BUCKET_NAME: "csv-inbox-bucket" },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
  });

  const emptyRes = await handler.fetch(
    new Request("https://csv-upload.infra-practice.jp/", {
      method: "POST",
      headers: { authorization: "Bearer secret-token" },
      body: "   \n  ",
    }),
  );
  expect(emptyRes.status).toBe(400);

  const oversizedRes = await handler.fetch(
    new Request("https://csv-upload.infra-practice.jp/", {
      method: "POST",
      headers: { authorization: "Bearer secret-token" },
      body: "a".repeat(MAX_CSV_UPLOAD_BYTES + 1),
    }),
  );
  expect(oversizedRes.status).toBe(413);
  expect(s3.commands).toHaveLength(0);
});

test("API Gateway HTTP API v2 イベント形式（base64 ボディ）をアンラップして処理できる", async () => {
  const s3 = createMockS3();
  const handler = createCsvUploadFetchHandler({
    env: { CSV_INBOX_BUCKET_NAME: "csv-inbox-bucket" },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
  });

  const csvBody = "金額,内容\n300,お茶\n";
  const apigwEvent = {
    version: "2.0",
    headers: {
      Authorization: "Bearer secret-token",
      "Content-Type": "text/csv; charset=utf-8",
      "X-File-Name": "shortcut.csv",
    },
    requestContext: { http: { method: "POST" } },
    body: Buffer.from(csvBody, "utf8").toString("base64"),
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
    bucket: "csv-inbox-bucket",
    key: "csv_inbox/shortcut.csv",
  });
  expect(s3.commands[0].input.Body).toBe(csvBody);
});

test("Shift_JIS エンコードの CSV や Bun Lambda レイヤーの request.aws base64 ボディを UTF-8 に復元して保存する", async () => {
  const s3 = createMockS3();
  const handler = createCsvUploadFetchHandler({
    env: { CSV_INBOX_BUCKET_NAME: "csv-inbox-bucket", CSV_INBOX_FOLDER_NAME: "csv_inbox" },
    s3Client: s3.client,
    resolveAuthToken: async () => "secret-token",
  });

  // Shift_JIS: "金額,日付,メモ,カテゴリー名\n-500,2026/11/29,,タバコ\n-640,2026/11/29,,デビット支払い\n"
  const sjisBytes = Buffer.from([
    0x8b, 0xe0, 0x8a, 0x7a, 0x2c, 0x93, 0xfa, 0x95, 0x74, 0x2c, 0x83, 0x81, 0x83, 0x82, 0x2c, 0x83, 0x4a, 0x83, 0x65,
    0x83, 0x53, 0x83, 0x8a, 0x81, 0x5b, 0x96, 0xbc, 0x0a, 0x2d, 0x35, 0x30, 0x30, 0x2c, 0x32, 0x30, 0x32, 0x36, 0x2f,
    0x31, 0x31, 0x2f, 0x32, 0x39, 0x2c, 0x2c, 0x83, 0x5e, 0x83, 0x6f, 0x83, 0x52, 0x0a, 0x2d, 0x36, 0x34, 0x30, 0x2c,
    0x32, 0x30, 0x32, 0x36, 0x2f, 0x31, 0x31, 0x2f, 0x32, 0x39, 0x2c, 0x2c, 0x83, 0x66, 0x83, 0x72, 0x83, 0x62, 0x83,
    0x67, 0x8e, 0x78, 0x95, 0xa5, 0x82, 0xa2, 0x0a,
  ]);
  const expectedUtf8 = "金額,日付,メモ,カテゴリー名\n-500,2026/11/29,,タバコ\n-640,2026/11/29,,デビット支払い\n";

  // 1. 直接バイナリ送信
  const directRes = await handler.fetch(
    new Request("https://csv-upload.infra-practice.jp/", {
      method: "POST",
      headers: {
        authorization: "Bearer secret-token",
        "content-type": "text/csv",
        "x-file-name": "amounts.csv",
      },
      body: sjisBytes,
    }),
  );
  expect(directRes.status).toBe(202);
  expect(s3.commands[0].input.Body).toBe(expectedUtf8);

  // 2. Bun Lambda レイヤーが request.body を壊れた UTF-8 にしても request.aws から復元できる
  const reqWithAws = new Request("https://csv-upload.infra-practice.jp/", {
    method: "POST",
    headers: {
      authorization: "Bearer secret-token",
      "content-type": "text/csv",
      "x-file-name": "amounts.csv",
    },
    body: sjisBytes.toString("utf8"),
  }) as Request & { aws?: unknown };
  reqWithAws.aws = {
    version: "2.0",
    headers: {
      authorization: "Bearer secret-token",
      "content-type": "text/csv",
      "x-file-name": "amounts.csv",
    },
    requestContext: { http: { method: "POST" } },
    body: sjisBytes.toString("base64"),
    isBase64Encoded: true,
  };

  const awsRes = await handler.fetch(reqWithAws);
  expect(awsRes.status).toBe(202);
  expect(s3.commands[1].input.Body).toBe(expectedUtf8);
});
