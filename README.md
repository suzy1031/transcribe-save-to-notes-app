# transcribe-save-to-notes-app

iOS ショートカット等から専用 S3 バケットへアップロードされた手書きノート画像・家計簿 CSV（S3 イベント駆動）や、Google Drive 上の Kindle スクリーンショットを Claude API とリモート MCP サーバー経由で処理し、S3 バックエンドの Obsidian Vault への保存や LINE 通知を行う自動化パイプラインです。

## MCP 一覧

### Obsidian Vault (`obsidian-s3-mcp`)

| 種別 | 名前 / URI | 概要 |
| :--- | :--- | :--- |
| Tool | `obsidian_create_note` | 指定フォルダに YAML frontmatter 付きで Markdown ノートを新規作成（同名ファイルがある場合は上書き） |
| Tool | `obsidian_save_or_append_note` | 指定フォルダに Markdown ノートを保存（同名ノートが既に存在する場合は末尾に追記、なければ新規作成） |
| Tool | `obsidian_list_notes` | 指定フォルダ内のノート一覧を取得（作成日 `createdDateGte` / `createdDateLte` で範囲絞り込み可能） |
| Tool | `obsidian_read_note` | 指定キー（Vault 相対パス）の Markdown 本文（frontmatter 除去済み）を取得 |
| Tool | `obsidian_get_app_link` | Obsidian アプリで該当ノートを直接開くディープリンク URL（`obsidian://open?...`）を生成 |
| Resource Template | `obsidian://note/{key}` | S3 上の Obsidian Vault に保存されている Markdown ノート本文（frontmatter 除去済み） |
| Prompt | `daily_note_transcribe_prompt` | 手書きノート文字起こしおよび Obsidian Flavored Markdown 整形ルール |
| Prompt | `weekly_summary_prompt` | 1 週間分のデイリーノートから週次サマリーを作成するプロンプト |
| Prompt | `kindle_highlight_summary_prompt` | Kindle スクリーンショットのハイライト判定・大文字抜粋および箇条書き補足ルール |

### Google Drive (`google-drive-mcp`)

| 種別 | 名前 | 概要 |
| :--- | :--- | :--- |
| Tool | `drive_list_inbox_files` | 指定フォルダ（`images` / `csv` / `kindle`: `kindle_*`）内の未処理ファイル・フォルダ一覧を取得 |
| Tool | `drive_download_file` | 指定した `fileId` のファイル内容を `base64`（画像等）または `utf8`（CSV 等）でダウンロード |
| Tool | `drive_mark_as_processed` | 処理済みファイルを移動先フォルダへ移動し、任意で `appProperties` に保存先ノートキーを記録 |

### LINE 通知 (`line-notification-mcp`)

| 種別 | 名前 | 概要 |
| :--- | :--- | :--- |
| Tool | `line_send_notification` | LINE Messaging API で Push メッセージを送信（5,000 文字を超える場合は自動で切り詰め） |

### Claude 利用量 (`claude-usage-mcp`)

| 種別 | 名前 / URI | 概要 |
| :--- | :--- | :--- |
| Tool | `usage_get_weekly_report` | DynamoDB から今週（または指定 ISO 週）の Claude API 利用量と USD/JPY レートを取得し、円換算付きレポートを返却 |
| Tool | `usage_record_weekly` | 機能区分（`index` / `weekly` / `kindle`）ごとの Claude API トークン使用量を DynamoDB の週次集計レコードに加算記録 |
| Resource | `usage://claude/weekly` | 今週の Claude API 利用回数・トークン数・推定料金（USD / JPY）レポート |

## Lambda 一覧

| 種類 | 関数名（Construct ID） | エントリポイント | トリガー / スケジュール（JST） | 利用 MCP | 概要 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **手書き画像アップロード** | `notes-inbox-upload`<br>(`NotesUpload`) | `lambda/inbox/notes-upload.ts` | HTTP API (`POST /`)<br>`notes-upload.<domain>` | なし | iOS ショートカット等から Bearer 認証付きで画像（JPEG/PNG/GIF/WebP）を受け取り、`NotesInboxBucket` の `notes_inbox/` へ保存して即座に `202 Accepted` を返す |
| **デイリー文字起こし** | 自動生成<br>(`Handler`) | `lambda/inbox/index.ts` | S3 Event (`OBJECT_CREATED`)<br>`NotesInboxBucket/notes_inbox/` | `obsidian`<br>`line` | `NotesInboxBucket` に保存された手書きノート画像を Claude で文字起こしして Obsidian（`00_daily_notes`）へ保存・追記。処理済みフォルダ（`notes_processed/`）へ移動し、LINE 通知とトークン使用量記録を行う |
| **家計簿 CSV アップロード** | `csv-inbox-upload`<br>(`CsvUpload`) | `lambda/csv/csv-upload.ts` | HTTP API (`POST /`)<br>`csv-upload.<domain>` | なし | iOS ショートカット等から Bearer 認証付きで家計簿 CSV を受け取り、`CsvInboxBucket` の `csv_inbox/` へ保存して即座に `202 Accepted` を返す |
| **家計簿 CSV 取り込み** | `csv-spreadsheet-import`<br>(`CsvImport`) | `lambda/csv/csv-import.ts` | S3 Event (`OBJECT_CREATED`)<br>`CsvInboxBucket/csv_inbox/*.csv` | なし | `CsvInboxBucket` の家計簿 CSV を AI なしで直接パースし、同月の過去ノートを参照して各種合計・月次累計付きの Markdown テーブルへ整形。Obsidian S3 Vault（`household_budget`）へ保存後 `csv_processed/` へ移動し、結果を LINE 通知する |
| **クレカ明細 PDF アップロード** | `credit-card-bill-upload`<br>(`CreditCardBillUpload`) | `lambda/credit-card-bill/credit-card-bill-upload.ts` | HTTP API (`POST /`)<br>`credit-card-upload.<domain>` | なし | iOS ショートカット等から Bearer 認証付きでクレジットカード請求明細 PDF を受け取り、`CreditCardBillInboxBucket` の `credit_card_bill_inbox/` へ保存して即座に `202 Accepted` を返す |
| **クレカ明細 PDF 取り込み** | `credit-card-bill-import`<br>(`CreditCardBillImport`) | `lambda/credit-card-bill/credit-card-bill-import.ts` | S3 Event (`OBJECT_CREATED`)<br>`CreditCardBillInboxBucket/credit_card_bill_inbox/*.pdf` | なし | `CreditCardBillInboxBucket` の請求明細 PDF を AI なしで直接パースし、利用日・利用店名・利用金額の Markdown テーブルを Obsidian S3 Vault（`credit_card_bill/YYYY-MM.md`）へ上書き保存。処理済みフォルダ（`credit_card_bill_processed/`）へ移動し、LINE 通知する |
| **Kindle 画像要約** | `craft-kindle-summarizer`<br>(`KindleSummarizer`) | `lambda/kindle/kindle.ts` | 毎週月曜 6:00 | `obsidian`<br>`drive`<br>`line` | Google Drive の `kindle` 親フォルダ配下にある書籍フォルダ（`kindle_*`）からスクリーンショット画像を取得し、Claude でハイライト抜粋・要約して Obsidian（`kindle`）へ保存・追記。各書籍フォルダ内の `processed` へ移動し、LINE 通知する |

## Windows タスクスケジューラ（ローカル実行）

| タスク名 | エントリポイント | スケジュール（JST） | 概要 |
| :--- | :--- | :--- | :--- |
| **`KsVaultWeeklySummary`** | `lambda/weekly/weekly-local.ts` | 毎週日曜 9:00 | ローカル `ks-vault/00_daily_notes` から直近 7 日間を要約し、`daily_note_summaries` へ直接保存。LINE 通知と `claude-usage` レポート送信を行う |
| **`KsVaultWeeklyReminder`** | `lambda/reminder/reminder-local.ts` | 毎週日曜 9:00 | ローカル `ks-vault/daily_note_summaries` から 7 日前の週次まとめを検索し、ディープリンク付きで LINE リマインド通知する |
| **`KsVaultKindleHighlights`** | `lambda/kindle/kindle-highlights-local.ts` | 平日（月〜金） 7:00 | ローカル `ks-vault/kindle` から未通知の Kindle ハイライトをランダムに 3 件抽出し、ディープリンク付きで 1 通にまとめて LINE 通知する（全件通知後は履歴をリセットして 2 周目へ） |

- **Vault パス**: 環境変数 `OBSIDIAN_VAULT_PATH`（省略時は `~/iCloudDrive/iCloud~md~obsidian/ks-vault`）を直接読み書きします。
- **認証**: Claude API は `ANTHROPIC_API_KEY` 未設定時に `%APPDATA%\Anthropic\`（`ant auth login` の資格情報ファイル）を自動参照・リフレッシュし、LINE 通知と利用量レポートは `~/.gemini/config/mcp_config.json` の `line-notification` / `claude-usage` MCP 設定を自動参照します（`.env` なしでも動作）。

## コマンド

```sh
bun install
bun run check
bun run typecheck
bun run test
bun run lambda/weekly/weekly-local.ts
bun run lambda/reminder/reminder-local.ts
bun run lambda/kindle/kindle-highlights-local.ts
bunx cdk synth
bunx cdk deploy
```
