import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { expect, test, vi } from "vitest";
import {
  appendCashTotalRow,
  appendCumulativeRows,
  appendDebitTotalRow,
  appendTotalRow,
  decodeCsvBytes,
  earlierSheetTitles,
  isCsvFile,
  parseCsv,
  parseMarkdownTable,
  rowsToMarkdownTable,
  weeklySheetTitle,
} from "../../shared/csv/csv.ts";
import {
  csvImportSettingsFromEnv,
  decodeS3ObjectKey,
  encodeS3CopySource,
  extractCsvS3Targets,
  runCsvImport,
} from "./csv-import.ts";

test("decodeCsvBytes は UTF-8・UTF-8 BOM・Shift_JIS を自動判定してデコードする", () => {
  expect(decodeCsvBytes(Buffer.from("金額,カテゴリー名\n-500,タバコ\n", "utf8"))).toBe(
    "金額,カテゴリー名\n-500,タバコ\n",
  );
  expect(decodeCsvBytes(Buffer.from("\uFEFF金額,カテゴリー名\n-500,タバコ\n", "utf8"))).toBe(
    "金額,カテゴリー名\n-500,タバコ\n",
  );
  // Shift_JIS: "-500,タバコ\n"
  const sjis = Buffer.from([0x2d, 0x35, 0x30, 0x30, 0x2c, 0x83, 0x5e, 0x83, 0x6f, 0x83, 0x52, 0x0a]);
  expect(decodeCsvBytes(sjis)).toBe("-500,タバコ\n");
});

test("parseCsv は引用符、カンマ、セル内改行、BOM、CRLFを読む", () => {
  const text = '\uFEFFname,note\r\n"a,b","line1\nline2"\r\nplain,"say ""hi"""\r\n';
  expect(parseCsv(text)).toEqual([
    ["name", "note"],
    ["a,b", "line1\nline2"],
    ["plain", 'say "hi"'],
  ]);
});

test("parseCsv は閉じていない引用符を拒否する", () => {
  expect(() => parseCsv('"open')).toThrow(/引用符が閉じていません/);
});

test("appendTotalRow は金額列を合計し、カンマと円記号を外す", () => {
  expect(
    appendTotalRow([
      ["品目", "金額"],
      ["pen", "¥1,200"],
      ["note", "￥800円"],
      ["empty", ""],
    ]),
  ).toEqual([
    ["品目", "金額"],
    ["pen", "¥1,200"],
    ["note", "￥800円"],
    ["empty", ""],
    ["合計", "2000"],
  ]);
});

test("appendTotalRow は金額列が無いとき右端の数値列を合計する", () => {
  expect(
    appendTotalRow([
      ["name", "qty"],
      ["pen", "2"],
      ["note", "3"],
    ]),
  ).toEqual([
    ["name", "qty"],
    ["pen", "2"],
    ["note", "3"],
    ["合計", "5"],
  ]);
});

test("appendTotalRow は金額列に数値でない値があると失敗する", () => {
  expect(() =>
    appendTotalRow([
      ["品目", "金額"],
      ["pen", "未定"],
    ]),
  ).toThrow(/金額にできない値です/);
});

test("appendTotalRow はヘッダーだけのCSVを失敗にする", () => {
  expect(() => appendTotalRow([["金額"]])).toThrow(/合計する数値がありません/);
});

test("appendDebitTotalRow はD列がデビット支払いの行のみA列を合計し最終行へ追加する", () => {
  expect(
    appendDebitTotalRow([
      ["金額", "日付", "内容", "カテゴリー"],
      ["¥1,200", "2026-11-01", "ランチ", "デビット支払い"],
      ["500", "2026-11-02", "カフェ", "現金"],
      ["￥800円", "2026-11-03", "書籍", "デビット支払い"],
      ["", "2026-11-04", "空欄", "デビット支払い"],
    ]),
  ).toEqual([
    ["金額", "日付", "内容", "カテゴリー"],
    ["¥1,200", "2026-11-01", "ランチ", "デビット支払い"],
    ["500", "2026-11-02", "カフェ", "現金"],
    ["￥800円", "2026-11-03", "書籍", "デビット支払い"],
    ["", "2026-11-04", "空欄", "デビット支払い"],
    ["2000", "", "", "デビット支払い合計"],
  ]);
});

test("appendDebitTotalRow はデビット支払いの行が0件ならA列を0として最終行を追加する", () => {
  expect(
    appendDebitTotalRow([
      ["品目", "金額"],
      ["pen", "1200"],
      ["合計", "1200"],
    ]),
  ).toEqual([
    ["品目", "金額"],
    ["pen", "1200"],
    ["合計", "1200"],
    ["0", "", "", "デビット支払い合計"],
  ]);
});

test("appendCashTotalRow はD列がデビット支払い以外の明細行（サマリー行を除く）のA列を合計し最終行へ追加する", () => {
  expect(
    appendCashTotalRow([
      ["金額", "日付", "内容", "カテゴリー"],
      ["¥1,200", "2026-11-01", "現金", "食費"],
      ["500", "2026-11-02", " 現金支払い ", "日用品"],
      ["400", "2026-11-02", "", "タバコ"],
      ["250", "2026-11-02", "   ", "交際費"],
      ["600", "2026-11-03", "", "デビット支払い"],
      ["700", "2026-11-03", "ランチ", "デビット支払い"],
      ["￥800円", "2026-11-03", "書籍", "娯楽"],
      ["", "2026-11-04", "", "空欄"],
      ["300", "2026-11-05", "メモあり", "交通"],
      ["4750", "", "", ""],
      ["1300", "", "", "デビット支払い合計"],
    ]),
  ).toEqual([
    ["金額", "日付", "内容", "カテゴリー"],
    ["¥1,200", "2026-11-01", "現金", "食費"],
    ["500", "2026-11-02", " 現金支払い ", "日用品"],
    ["400", "2026-11-02", "", "タバコ"],
    ["250", "2026-11-02", "   ", "交際費"],
    ["600", "2026-11-03", "", "デビット支払い"],
    ["700", "2026-11-03", "ランチ", "デビット支払い"],
    ["￥800円", "2026-11-03", "書籍", "娯楽"],
    ["", "2026-11-04", "", "空欄"],
    ["300", "2026-11-05", "メモあり", "交通"],
    ["4750", "", "", ""],
    ["1300", "", "", "デビット支払い合計"],
    ["3450", "", "", "現金支払い"],
  ]);
});

test("appendCashTotalRow は現金の行が0件ならA列を0として最終行を追加する", () => {
  expect(
    appendCashTotalRow([
      ["品目", "金額"],
      ["pen", "1200"],
      ["合計", "1200"],
      ["0", "", "", "デビット支払い合計"],
    ]),
  ).toEqual([
    ["品目", "金額"],
    ["pen", "1200"],
    ["合計", "1200"],
    ["0", "", "", "デビット支払い合計"],
    ["0", "", "", "現金支払い"],
  ]);
});

test("appendCashTotalRow は現金行のA列が数値でないと失敗する", () => {
  expect(() =>
    appendCashTotalRow([
      ["金額", "日付", "内容", "カテゴリー"],
      ["未定", "2026-11-01", "ランチ", "食費"],
    ]),
  ).toThrow(/金額にできない値です/);
  expect(() =>
    appendCashTotalRow([
      ["金額", "日付", "内容", "カテゴリー"],
      ["未定", "2026-11-01", "", "食費"],
    ]),
  ).toThrow(/金額にできない値です/);
});

test("appendDebitTotalRow はデビット支払い行のA列が数値でないと失敗する", () => {
  expect(() =>
    appendDebitTotalRow([
      ["金額", "日付", "内容", "カテゴリー"],
      ["未定", "2026-11-01", "ランチ", "デビット支払い"],
    ]),
  ).toThrow(/金額にできない値です/);
});

test("appendCumulativeRows は同じ月の前週明細を足し、現金が無い前週は0になる", () => {
  const weekly = appendCashTotalRow(
    appendDebitTotalRow(
      appendTotalRow([
        ["金額", "日付", "内容", "カテゴリー"],
        ["1000", "2026-11-15", "ランチ", "デビット支払い"],
        ["300", "2026-11-16", "現金", "食費"],
      ]),
    ),
  );
  expect(
    appendCumulativeRows(weekly, [
      [
        ["金額", "日付", "内容", "カテゴリー"],
        ["2000", "2026-11-08", "書籍", "デビット支払い"],
        ["5000", "2026-10-31", "先月", "デビット支払い"],
        ["1500", "", "", "デビット支払い合計"],
      ],
    ]),
  ).toEqual([
    ...weekly,
    ["3300", "", "", "累計 合計"],
    ["3000", "", "", "デビット 合計"],
    ["300", "", "", "現金 合計"],
  ]);
});

test("appendCumulativeRows は月をまたぐ週では早い月の日付だけを累計する", () => {
  const weekly = appendCashTotalRow(
    appendDebitTotalRow(
      appendTotalRow([
        ["金額", "日付", "内容", "カテゴリー"],
        ["100", "2026-11-29", "現金", "食費"],
        ["50", "2026-11-30", "ランチ", "デビット支払い"],
        ["999", "2026-12-01", "書籍", "デビット支払い"],
        ["10", "2026-12-05", "現金", "交通"],
      ]),
    ),
  );
  expect(
    appendCumulativeRows(weekly, [
      [
        ["金額", "日付", "内容", "カテゴリー"],
        ["1000", "2026-11-22", "ランチ", "デビット支払い"],
      ],
    ]),
  ).toEqual([
    ...weekly,
    ["1150", "", "", "累計 合計"],
    ["1050", "", "", "デビット 合計"],
    ["100", "", "", "現金 合計"],
  ]);
});

test("appendCumulativeRows は翌月の累計に前週のその月の明細だけを足す", () => {
  const weekly = appendCashTotalRow(
    appendDebitTotalRow(
      appendTotalRow([
        ["金額", "日付", "内容", "カテゴリー"],
        ["200", "2026-12-06", "現金", "食費"],
        ["80", "2026-12-07", "ランチ", "デビット支払い"],
      ]),
    ),
  );
  expect(
    appendCumulativeRows(weekly, [
      [
        ["金額", "日付", "内容", "カテゴリー"],
        ["100", "2026-11-29", "現金", "食費"],
        ["50", "2026-11-30", "ランチ", "デビット支払い"],
        ["999", "2026-12-01", "書籍", "デビット支払い"],
        ["10", "2026-12-05", "現金", "交通"],
      ],
      [
        ["金額", "日付", "内容", "カテゴリー"],
        ["1000", "2026-11-22", "ランチ", "デビット支払い"],
      ],
    ]),
  ).toEqual([
    ...weekly,
    ["1289", "", "", "累計 合計"],
    ["1079", "", "", "デビット 合計"],
    ["210", "", "", "現金 合計"],
  ]);
});

test("appendCumulativeRows は日付列が無いCSVに累計行を付けない", () => {
  const weekly = appendCashTotalRow(
    appendDebitTotalRow(
      appendTotalRow([
        ["name", "qty"],
        ["pen", "2"],
      ]),
    ),
  );
  expect(
    appendCumulativeRows(weekly, [
      [
        ["金額", "日付"],
        ["9", "2026-11-01"],
      ],
    ]),
  ).toEqual(weekly);
});

test("appendCumulativeRows は対象月の金額が数値でないと失敗する", () => {
  expect(() =>
    appendCumulativeRows([
      ["金額", "日付", "内容", "カテゴリー"],
      ["未定", "2026-11-15", "現金", "食費"],
    ]),
  ).toThrow(/金額にできない値です/);
});

test("appendCumulativeRows はスラッシュ区切りの日付を同じ月として足す", () => {
  const weekly = appendCashTotalRow(
    appendDebitTotalRow(
      appendTotalRow([
        ["金額", "日付", "内容", "カテゴリー"],
        ["100", "2026/11/17", "ランチ", "食費"],
        ["250", "2026/11/18", "", "タバコ"],
        ["300", "2026/11/19", "", "デビット支払い"],
        ["999", "2026/12/01", "書籍", "デビット支払い"],
      ]),
    ),
  );
  expect(
    appendCumulativeRows(weekly, [
      [
        ["金額", "日付", "内容", "カテゴリー"],
        ["40", "2026-11-08", "ランチ", "デビット支払い"],
        ["60", "2026-11-09", "メモ", "日用品"],
      ],
    ]),
  ).toEqual([...weekly, ["750", "", "", "累計 合計"], ["340", "", "", "デビット 合計"], ["410", "", "", "現金 合計"]]);
});

test("weeklySheetTitle は明細日付が属する日曜始まり〜土曜終わりの YYYY-MM-DD〜MM-DD を返す", () => {
  expect(
    weeklySheetTitle(
      [
        ["金額", "日付", "メモ", "カテゴリー名"],
        ["-550", "2026/12/04", "", "食費"],
        ["-140", "2026/12/03", "食費", "デビット支払い"],
      ],
      "2026-12-10",
    ),
  ).toBe("2026-11-29〜12-05");
  expect(
    weeklySheetTitle(
      [
        ["金額", "日付", "メモ", "カテゴリー名"],
        ["-500", "2026/12/30", "", "食費"],
      ],
      "2027-01-03",
    ),
  ).toBe("2026-12-27〜01-02");
  expect(
    weeklySheetTitle(
      [
        ["金額", "日付", "メモ", "カテゴリー名"],
        ["-500", "2026/11/30", "", "タバコ"],
        ["-700", "2026/11/01", "現金", "子ども娯楽"],
      ],
      "2026-12-05",
    ),
  ).toBe("2026-11-01〜11-30");
  expect(
    weeklySheetTitle(
      [
        ["品目", "金額"],
        ["pen", "100"],
      ],
      "2026-12-05",
    ),
  ).toBe("2026-11-29〜12-05");
});

test("earlierSheetTitles は同じ形式・ファイル名で今回より前のシートを新しい順に返す", () => {
  expect(
    earlierSheetTitles(
      ["2026-11-22_household", "2026-11-15_Household", "2026-11-22_other", "2026-12-06_household", "notes"],
      "2026-11-29_household",
    ),
  ).toEqual(["2026-11-22_household", "2026-11-15_Household"]);
  expect(
    earlierSheetTitles(
      ["2026-11-22〜11-28", "2026-11-15〜11-21", "2026-12-06〜12-12", "2026-11-22_amounts", "notes"],
      "2026-11-29〜12-05",
    ),
  ).toEqual(["2026-11-22〜11-28", "2026-11-15〜11-21"]);
});

test("rowsToMarkdownTable と parseMarkdownTable は数値に三桁区切りカンマを付与し2次元配列へ戻せる", () => {
  const rows = [
    ["金額", "日付", "内容", "カテゴリー"],
    ["1200", "2026-11-15", "カフェ | ランチ", "デビット支払い"],
    ["-52551", "2026-11-16", "まとめ", "食費"],
    ["1234.5", "2026-11-17", "小数", "日用品"],
    ["-500", "", "", "合計"],
  ];
  const markdown = rowsToMarkdownTable(rows);
  expect(markdown).toBe(
    [
      "| 金額 | 日付 | 内容 | カテゴリー |",
      "| --- | --- | --- | --- |",
      "| 1,200 | 2026-11-15 | カフェ \\| ランチ | デビット支払い |",
      "| -52,551 | 2026-11-16 | まとめ | 食費 |",
      "| 1,234.5 | 2026-11-17 | 小数 | 日用品 |",
      "| -500 |  |  | 合計 |",
    ].join("\n"),
  );
  expect(parseMarkdownTable(markdown)).toEqual([
    ["金額", "日付", "内容", "カテゴリー"],
    ["1,200", "2026-11-15", "カフェ | ランチ", "デビット支払い"],
    ["-52,551", "2026-11-16", "まとめ", "食費"],
    ["1,234.5", "2026-11-17", "小数", "日用品"],
    ["-500", "", "", "合計"],
  ]);
});

test("isCsvFile はcsv拡張子かtext/csvを受け、Googleスプレッドシートは除く", () => {
  expect(isCsvFile({ name: "week.csv", mimeType: "application/octet-stream" })).toBe(true);
  expect(isCsvFile({ name: "week.CSV", mimeType: "text/plain" })).toBe(true);
  expect(isCsvFile({ name: "week", mimeType: "text/csv" })).toBe(true);
  expect(isCsvFile({ name: "week.csv", mimeType: "application/vnd.google-apps.spreadsheet" })).toBe(false);
  expect(isCsvFile({ name: "week.png", mimeType: "image/png" })).toBe(false);
});

test("decodeS3ObjectKey と extractCsvS3Targets は URL エンコード済みキーを復元し csv_inbox/*.csv のみ抽出する", () => {
  expect(decodeS3ObjectKey("csv_inbox/2026%E5%B9%B4+12%E6%9C%88.csv")).toBe("csv_inbox/2026年 12月.csv");
  expect(encodeS3CopySource("my-bucket", "csv_inbox/2026年 12月.csv")).toBe(
    "my-bucket/csv_inbox/2026%E5%B9%B4%2012%E6%9C%88.csv",
  );

  const targets = extractCsvS3Targets(
    {
      Records: [
        { s3: { bucket: { name: "csv-bucket" }, object: { key: "csv_inbox/2026%E5%B9%B4+12%E6%9C%88.csv" } } },
        { s3: { bucket: { name: "csv-bucket" }, object: { key: "csv_processed/done.csv" } } },
        { s3: { bucket: { name: "csv-bucket" }, object: { key: "csv_inbox/readme.txt" } } },
        { s3: { bucket: { name: "csv-bucket" }, object: { key: "csv_inbox/nested/sub.csv" } } },
      ],
    },
    "csv_inbox",
  );
  expect(targets).toEqual([
    {
      bucket: "csv-bucket",
      key: "csv_inbox/2026年 12月.csv",
      filename: "2026年 12月.csv",
    },
  ]);
});

test("runCsvImport は S3 から CSV を取得し過去ノートと累計計算のうえ Obsidian Vault 保存・LINE 通知後に csv_processed/ へ移動する", async () => {
  const s3Commands: unknown[] = [];
  const csvContent = [
    "金額,日付,メモ,カテゴリー名",
    "-500,2026/11/28,,タバコ",
    "-343,2026/11/28,食費,デビット支払い",
    "-1440,2026/11/28,現金,食費 - ひとり",
  ].join("\n");
  const previousNoteMarkdown = [
    "---",
    'title: "2026-11-15〜11-21"',
    "date: 2026-11-21",
    "---",
    "",
    "| 金額 | 日付 | メモ | カテゴリー名 |",
    "| --- | --- | --- | --- |",
    "| -1,000 | 2026/11/20 | 食費 | デビット支払い |",
    "| -200 | 2026/11/20 | 現金 | 食費 |",
  ].join("\n");

  const mockS3 = {
    send: vi.fn(async (command: unknown) => {
      s3Commands.push(command);
      if (command instanceof GetObjectCommand) {
        if (command.input.Bucket === "csv-inbox-bucket") {
          return {
            Body: {
              transformToString: async () => csvContent,
            },
          };
        }
        if (
          command.input.Bucket === "notes-vault-bucket" &&
          command.input.Key === "household_budget/2026-11-15〜11-21.md"
        ) {
          return {
            Body: {
              transformToString: async () => previousNoteMarkdown,
            },
          };
        }
      }
      if (command instanceof ListObjectsV2Command) {
        return {
          Contents: [
            {
              Key: "household_budget/2026-11-15〜11-21.md",
              LastModified: new Date("2026-11-21T00:00:00Z"),
            },
          ],
          IsTruncated: false,
        };
      }
      return {};
    }),
  };

  const pushedMessages: string[] = [];
  const mockLine = {
    push: vi.fn(async (text: string) => {
      pushedMessages.push(text);
    }),
  };

  const res = await runCsvImport({
    event: {
      Records: [
        {
          s3: {
            bucket: { name: "csv-inbox-bucket" },
            object: { key: "csv_inbox/amounts.csv" },
          },
        },
      ],
    },
    settings: csvImportSettingsFromEnv({
      NOTES_BUCKET_NAME: "notes-vault-bucket",
      OBSIDIAN_VAULT_NAME: "ks-vault",
      CSV_INBOX_BUCKET_NAME: "csv-inbox-bucket",
    }),
    s3Client: mockS3,
    lineClient: mockLine,
    now: new Date("2026-11-29T00:00:00Z"),
  });

  expect(res).toEqual({
    processed: 1,
    results: [
      {
        bucket: "csv-inbox-bucket",
        sourceKey: "csv_inbox/amounts.csv",
        processedKey: "csv_processed/amounts.csv",
        title: "2026-11-22〜11-28",
        noteKey: "household_budget/2026-11-22〜11-28.md",
        overwritten: false,
        rowCount: 10,
      },
    ],
  });

  const putCommand = s3Commands.find((cmd) => cmd instanceof PutObjectCommand) as PutObjectCommand;
  expect(putCommand).toBeDefined();
  expect(putCommand.input.Bucket).toBe("notes-vault-bucket");
  expect(putCommand.input.Key).toBe("household_budget/2026-11-22〜11-28.md");
  const body = String(putCommand.input.Body);
  expect(body).toContain('title: "2026-11-22〜11-28"');
  expect(body).toContain("  - household-budget");
  expect(body).toContain("| -1,440 | 2026/11/28 | 現金 | 食費 - ひとり |");
  expect(body).toContain("| -2,283 |  |  |  |");
  expect(body).toContain("| -343 |  |  | デビット支払い合計 |");
  expect(body).toContain("| -1,940 |  |  | 現金支払い |");
  expect(body).toContain("| -3,483 |  |  | 累計 合計 |");
  expect(body).toContain("| -1,343 |  |  | デビット 合計 |");
  expect(body).toContain("| -2,140 |  |  | 現金 合計 |");

  const copyCommand = s3Commands.find((cmd) => cmd instanceof CopyObjectCommand) as CopyObjectCommand;
  expect(copyCommand.input).toEqual({
    Bucket: "csv-inbox-bucket",
    CopySource: "csv-inbox-bucket/csv_inbox/amounts.csv",
    Key: "csv_processed/amounts.csv",
  });
  const deleteCommand = s3Commands.find((cmd) => cmd instanceof DeleteObjectCommand) as DeleteObjectCommand;
  expect(deleteCommand.input).toEqual({
    Bucket: "csv-inbox-bucket",
    Key: "csv_inbox/amounts.csv",
  });

  expect(pushedMessages).toHaveLength(1);
  expect(pushedMessages[0]).toContain("家計簿 CSV「amounts.csv」を取り込みました");
  expect(pushedMessages[0]).toContain("2026-11-22〜11-28");
  expect(pushedMessages[0]).toContain(
    `obsidian://open?vault=ks-vault&file=${encodeURIComponent("household_budget/2026-11-22〜11-28")}`,
  );
});

test("runCsvImport は同名ノートが既に存在する場合に上書き更新して LINE 通知し csv_processed/ へ移動する", async () => {
  const s3Commands: unknown[] = [];
  const mockS3 = {
    send: vi.fn(async (command: unknown) => {
      s3Commands.push(command);
      if (command instanceof GetObjectCommand) {
        return {
          Body: {
            transformToString: async () => "金額,日付,メモ,カテゴリー名\n-500,2026/12/02,,食費\n",
          },
        };
      }
      if (command instanceof ListObjectsV2Command) {
        return {
          Contents: [
            {
              Key: "household_budget/2026-11-29〜12-05.md",
              LastModified: new Date("2026-12-02T00:00:00Z"),
            },
          ],
          IsTruncated: false,
        };
      }
      return {};
    }),
  };

  const pushedMessages: string[] = [];
  const res = await runCsvImport({
    event: {
      Records: [{ s3: { bucket: { name: "csv-inbox-bucket" }, object: { key: "csv_inbox/amounts.csv" } } }],
    },
    settings: csvImportSettingsFromEnv({
      NOTES_BUCKET_NAME: "notes-vault-bucket",
      OBSIDIAN_VAULT_NAME: "ks-vault",
      CSV_INBOX_BUCKET_NAME: "csv-inbox-bucket",
    }),
    s3Client: mockS3,
    lineClient: {
      push: async (text: string) => {
        pushedMessages.push(text);
      },
    },
    now: new Date("2026-12-02T00:00:00Z"),
  });

  expect(res).toEqual({
    processed: 1,
    results: [
      {
        bucket: "csv-inbox-bucket",
        sourceKey: "csv_inbox/amounts.csv",
        processedKey: "csv_processed/amounts.csv",
        title: "2026-11-29〜12-05",
        noteKey: "household_budget/2026-11-29〜12-05.md",
        overwritten: true,
        rowCount: 8,
      },
    ],
  });
  const putCommand = s3Commands.find((cmd) => cmd instanceof PutObjectCommand) as PutObjectCommand;
  expect(putCommand).toBeDefined();
  expect(putCommand.input.Key).toBe("household_budget/2026-11-29〜12-05.md");
  const body = String(putCommand.input.Body);
  expect(body).toContain("| -500 | 2026/12/02 |  | 食費 |");
  expect(body).toContain("| -500 |  |  | 累計 合計 |");
  expect(s3Commands.some((cmd) => cmd instanceof CopyObjectCommand)).toBe(true);
  expect(s3Commands.some((cmd) => cmd instanceof DeleteObjectCommand)).toBe(true);
  expect(pushedMessages[0]).toContain("同名ノートを上書き更新しました");
});

test("runCsvImport は CSV パース失敗時に csv_inbox/ から削除しない", async () => {
  const s3Commands: unknown[] = [];
  const mockS3 = {
    send: vi.fn(async (command: unknown) => {
      s3Commands.push(command);
      if (command instanceof GetObjectCommand) {
        return {
          Body: {
            transformToString: async () => '"unclosed quote',
          },
        };
      }
      if (command instanceof ListObjectsV2Command) {
        return { Contents: [], IsTruncated: false };
      }
      return {};
    }),
  };

  await expect(
    runCsvImport({
      event: {
        Records: [{ s3: { bucket: { name: "csv-inbox-bucket" }, object: { key: "csv_inbox/amounts.csv" } } }],
      },
      settings: csvImportSettingsFromEnv({
        NOTES_BUCKET_NAME: "notes-vault-bucket",
        CSV_INBOX_BUCKET_NAME: "csv-inbox-bucket",
      }),
      s3Client: mockS3,
      lineClient: { push: vi.fn() },
    }),
  ).rejects.toThrow(/引用符が閉じていません/);

  expect(s3Commands.some((cmd) => cmd instanceof CopyObjectCommand)).toBe(false);
  expect(s3Commands.some((cmd) => cmd instanceof DeleteObjectCommand)).toBe(false);
});

test("runCsvImport は対象レコードが 0 件のとき S3 を呼ばず終了する", async () => {
  const sendSpy = vi.fn();
  const res = await runCsvImport({
    event: { Records: [] },
    settings: csvImportSettingsFromEnv({
      NOTES_BUCKET_NAME: "notes-vault-bucket",
      CSV_INBOX_BUCKET_NAME: "csv-inbox-bucket",
    }),
    s3Client: { send: sendSpy },
  });

  expect(res).toEqual({ processed: 0, results: [] });
  expect(sendSpy).not.toHaveBeenCalled();
});
