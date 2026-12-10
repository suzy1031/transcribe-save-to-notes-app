export const TOKYO_TIME_ZONE = "Asia/Tokyo";
export const DEFAULT_AWS_REGION = "ap-northeast-1";

export const DEFAULT_NOTES_INBOX_FOLDER = "notes_inbox";
export const DEFAULT_NOTES_PROCESSED_FOLDER = "notes_processed";

export const DEFAULT_OBSIDIAN_VAULT_NAME = "ks-vault";
export const DEFAULT_OBSIDIAN_ASSETS_FOLDER = "assets";
export const DEFAULT_OBSIDIAN_DAILY_FOLDER = "00_daily_notes";
export const DEFAULT_OBSIDIAN_INBOX_FOLDER = "01_inbox";
export const DEFAULT_OBSIDIAN_SUMMARY_FOLDER = "daily_note_summaries";
export const DEFAULT_OBSIDIAN_KINDLE_FOLDER = "kindle";
export const DEFAULT_OBSIDIAN_RECIPES_FOLDER = "recipes";
export const DEFAULT_OBSIDIAN_HOUSEHOLD_BUDGET_FOLDER = "household_budget";
export const DEFAULT_OBSIDIAN_CREDIT_CARD_BILL_FOLDER = "credit_card_bill";
export const DEFAULT_OBSIDIAN_STUDY_RECORD_FOLDER = "02_study/00_record";

export const STUDY_HOURS_MIN = 0.5;
export const STUDY_HOURS_MAX = 5.0;
export const STUDY_HOURS_STEP = 0.5;
export const STUDY_TOTAL_NOTE_TITLE = "total";

export const DEFAULT_KINDLE_HIGHLIGHTS_PER_RUN = 3;
export const DEFAULT_KINDLE_HIGHLIGHTS_STATE_FILE = ".notified-highlights.json";
export const DEFAULT_DINNER_RECIPE_URL =
  "https://www2.yoshikei-dvlp.co.jp/webodr/apl/10/101502_D.aspx?WK=20261214&DY=20261214&KB=01&KD=34&PT=00&OA=0";

export const DEFAULT_CSV_INBOX_FOLDER = "csv_inbox";
export const DEFAULT_CSV_PROCESSED_FOLDER = "csv_processed";

export const DEFAULT_CREDIT_CARD_BILL_INBOX_FOLDER = "credit_card_bill_inbox";
export const DEFAULT_CREDIT_CARD_BILL_PROCESSED_FOLDER = "credit_card_bill_processed";

export const ALL_NOTES_SINCE = "1970-01-01";
export const MIN_REMAINING_MS = 60_000;
export const REMINDER_LOOKBACK_DAYS = 7;
export const WEEKLY_LOOKBACK_DAYS = 7;

export const DEFAULT_TRANSCRIPTION_PROVIDER = "claude";
export const DEFAULT_BEDROCK_MODEL_ID = "amazon.nova-lite-v1:0";
export const DEFAULT_CLAUDE_TRANSCRIBE_MODEL_ID = "claude-sonnet-5-5";
export const DEFAULT_CLAUDE_WEEKLY_MODEL_ID = "claude-haiku-5-5";

export const CLAUDE_API_URL = "https://api.anthropic.com/v1/messages";
export const TYPESAFE_SYSTEM_ONE_URL = "https://api.typesafe.ai/v1/systemone";
export const DEFAULT_TYPESAFE_MODEL = "jev-latest";
export const JEV_MAX_BODY_CHARS = 1500;
export const ANTHROPIC_OAUTH_TOKEN_URL = "https://api.anthropic.com/v1/oauth/token";
export const ANTHROPIC_API_VERSION = "2023-06-01";
export const ANTHROPIC_MCP_BETA_HEADER = "mcp-client-2025-11-20";
export const ANTHROPIC_OAUTH_BETA_HEADER = "oauth-2025-04-20";
export const ANTHROPIC_WIF_AUDIENCE = "https://api.anthropic.com";
export const ANTHROPIC_WIF_STS_REGION = "us-east-1";
export const ANTHROPIC_WIF_TOKEN_DURATION_SECONDS = 900;
export const DEFAULT_MCP_DOMAIN_NAME = "infra-practice.jp";
export const JSON_CONTENT_TYPE = "application/json";
export const IMAGE_MIME_JPEG = "image/jpeg";
export const IMAGE_MIME_PNG = "image/png";

export const MAX_TRANSCRIPTION_TOKENS = 4096;
export const MAX_PDF_TRANSCRIPTION_TOKENS = 8192;
export const MAX_SUMMARY_TOKENS = 4096;
export const MAX_IMAGE_BYTES = 7 * 1024 * 1024;
export const MAX_CSV_UPLOAD_BYTES = 5 * 1024 * 1024;
export const MAX_PDF_UPLOAD_BYTES = 10 * 1024 * 1024;
export const CSV_CONTENT_TYPE = "text/csv; charset=utf-8";
export const PDF_CONTENT_TYPE = "application/pdf";

/** Per-request timeout for Craft, LINE, Anthropic, and Google Drive HTTP calls. */
export const EXTERNAL_API_FETCH_TIMEOUT_MS = 30_000;
export const CLAUDE_MCP_FETCH_TIMEOUT_MS = 120_000;
export const CLAUDE_PDF_FETCH_TIMEOUT_MS = 120_000;

export const TRANSCRIBE_USER_PROMPT = "この手書きノート画像を読み取ってください。";
export const TRANSCRIBE_PDF_USER_PROMPT =
  "このノートPDF（複数ページ・手書き・入力文字・図解・リンクを含む場合があります）を読み取り、1つのノートとして整理してください。";
