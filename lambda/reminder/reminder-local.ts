import type { LineClient } from "../../interfaces/line.ts";
import type { ObsidianClient, ObsidianListedNote } from "../../interfaces/obsidian.ts";
import type { ReminderSettings } from "../../interfaces/reminder.ts";
import type { Credentials } from "../../interfaces/shared.ts";
import { ALL_NOTES_SINCE, DEFAULT_OBSIDIAN_SUMMARY_FOLDER, REMINDER_LOOKBACK_DAYS } from "../../shared/const.ts";
import { runLogged } from "../../shared/job.ts";
import { EMPTY_REMINDER_MESSAGE, fitLineText } from "../../shared/line/helper.ts";
import { createLocalLineClient } from "../../shared/mcp-config.ts";
import { obsidianAppNoteLink } from "../../shared/obsidian/helper.ts";
import { createLocalObsidianClient } from "../../shared/obsidian/local-obsidian.ts";
import { settingsFromEnv } from "../../shared/settings.ts";
import { daysBeforeTokyoDate } from "../../shared/tokyo-date.ts";
import { resolveLocalVaultPath } from "../weekly/weekly-local.ts";

export const REMINDER_TITLE_PREFIX = "週次まとめ ";

export function reminderTargetDate(now: Date = new Date()): string {
  return daysBeforeTokyoDate(now, REMINDER_LOOKBACK_DAYS);
}

export function reminderTitleCandidates(targetDate: string): [string, string] {
  const [year, month, day] = targetDate.split("-").map(Number);
  if (!year || !month || !day) {
    throw new Error(`Invalid reminder targetDate: ${targetDate}`);
  }
  const padded = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return [`${REMINDER_TITLE_PREFIX}${padded}`, `${REMINDER_TITLE_PREFIX}${year}-${month}-${day}`];
}

export function reminderSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): ReminderSettings {
  return {
    ...settingsFromEnv(env),
    summaryFolderName: env.OBSIDIAN_SUMMARY_FOLDER || DEFAULT_OBSIDIAN_SUMMARY_FOLDER,
  };
}

export interface RunReminderLocalResult {
  found: boolean;
  noteKey: string | null;
  message: string;
}

function localCredentialsFromEnv(env: NodeJS.ProcessEnv = process.env): Credentials {
  return {
    lineChannelAccessToken: (env.LINE_CHANNEL_ACCESS_TOKEN ?? "").trim(),
    lineUserId: (env.LINE_USER_ID ?? "").trim(),
  };
}

/**
 * ローカル `ks-vault` から前週の週次まとめを検索し、Obsidian ディープリンク付きで LINE リマインド通知を送る。
 */
export async function runReminderLocal({
  settings = reminderSettingsFromEnv(),
  credentials = localCredentialsFromEnv(),
  vaultPath = resolveLocalVaultPath(settings.obsidianVaultName),
  obsidian,
  lineClient,
  now = new Date(),
  fetchImpl = fetch,
}: {
  settings?: ReminderSettings;
  credentials?: Credentials;
  vaultPath?: string;
  obsidian?: ObsidianClient;
  lineClient?: LineClient;
  now?: Date;
  fetchImpl?: typeof fetch;
} = {}): Promise<RunReminderLocalResult> {
  const localObsidian = obsidian ?? createLocalObsidianClient({ vaultPath });
  const line =
    lineClient ??
    (await createLocalLineClient({
      channelAccessToken: credentials.lineChannelAccessToken,
      userId: credentials.lineUserId,
      fetchImpl,
    }));

  const targetDate = reminderTargetDate(now);
  const candidates = reminderTitleCandidates(targetDate);

  const byDate = await localObsidian.listNotes({
    folder: settings.summaryFolderName,
    createdDateGte: targetDate,
    createdDateLte: targetDate,
  });

  let matched: ObsidianListedNote | undefined = byDate[0];
  if (!matched) {
    const allNotes = await localObsidian.listNotes({
      folder: settings.summaryFolderName,
      createdDateGte: ALL_NOTES_SINCE,
    });
    matched = allNotes.find((note) => candidates.includes(note.title));
  }

  if (!matched) {
    await line.push(EMPTY_REMINDER_MESSAGE);
    return {
      found: false,
      noteKey: null,
      message: EMPTY_REMINDER_MESSAGE,
    };
  }

  const appLink = obsidianAppNoteLink(settings.obsidianVaultName, matched.key);
  const message = fitLineText(`【リマインダー】\n${matched.title}\n${appLink}`);
  await line.push(message);

  return {
    found: true,
    noteKey: matched.key,
    message,
  };
}

if (import.meta.main) {
  runLogged(() => runReminderLocal()).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
