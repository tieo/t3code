import { CommandId, type MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";
import { formatThreadLink, parseThreadLinkHref } from "./threadLinks.ts";

const BACKUP_MAIL_HEADER =
  "Held mail for the linked thread: hold it and forward it there. Do not answer it.";
export const BACKUP_MAIL_MARKER = "<!-- t3-backup-delivery:";
export const BACKUP_MAIL_MAX_CHARACTERS = 128_000;
const BackupMailMode = Schema.Literals(["auto", "queue", "steer", "restart"]);
type BackupMailMode = typeof BackupMailMode.Type;
const isBackupMailMode = Schema.is(BackupMailMode);

export function encodeBackupMail(ref: ScopedThreadRef, text: string, mode: BackupMailMode) {
  return `${BACKUP_MAIL_HEADER}\n\n${formatThreadLink(ref)}\n\n${BACKUP_MAIL_MARKER}${mode} -->\n\n${text}`;
}

export function decodeBackupMail(text: string) {
  const match = /^([^\n]*)\n\n<([^\n]+)>\n\n<!-- t3-backup-delivery:(\w+) -->\n\n([\s\S]+)$/.exec(
    text,
  );
  if (!match || match[1] !== BACKUP_MAIL_HEADER) return null;
  const href = match[2]!;
  const mode = match[3]!;
  const prompt = match[4]!;
  const ref = parseThreadLinkHref(href);
  if (
    !ref?.environmentId ||
    !isBackupMailMode(mode) ||
    !prompt.trim() ||
    prompt.length > BACKUP_MAIL_MAX_CHARACTERS
  ) {
    return null;
  }
  return { ref: { environmentId: ref.environmentId, threadId: ref.threadId }, mode, prompt };
}

/** The backup host and a returning composer use the same destination receipt. */
export function backupDeliveryCommandId(ref: ScopedThreadRef, messageId: MessageId) {
  return CommandId.make(
    `backup-delivery:${encodeURIComponent(ref.environmentId)}:${encodeURIComponent(ref.threadId)}:${messageId}`,
  );
}
