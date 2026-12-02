import type { LineClient } from "../../interfaces/line.ts";
import type { ObsidianClient, ObsidianListedNote } from "../../interfaces/obsidian.ts";
import type { ReminderSettings } from "../../interfaces/reminder.ts";
import type { Credentials } from "../../interfaces/shared.ts";
import { ALL_NOTES_SINCE } from "../../shared/const.ts";
import { runLogged } from "../../shared/job.ts";
import { EMPTY_REMINDER_MESSAGE, fitLineText } from "../../shared/line/helper.ts";
import { createLocalLineClient } from "../../shared/mcp-config.ts";
import { obsidianAppNoteLink } from "../../shared/obsidian/helper.ts";
import { createLocalObsidianClient } from "../../shared/obsidian/local-obsidian.ts";
import { resolveLocalVaultPath } from "../weekly/weekly-local.ts";
import { reminderSettingsFromEnv, reminderTargetDate, reminderTitleCandidates } from "./reminder.ts";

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
