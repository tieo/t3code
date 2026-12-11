import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";

import { quoteSlashCommands } from "../orchestration-v2/ContextHandoffDelivery.ts";

const ZERO_WIDTH_SPACE = "\u200B";

/**
 * Providers read `$skill` mentions anywhere in a prompt, after the sender note too, and run the skill:
 * Claude turns one into its native command, Codex rewrites any currency sigil to `$`. A zero width space
 * after the sigil leaves the words as they read and ends the mention. Only what the providers read as a
 * mention is touched, so an amount such as `$5` stays as written.
 */
export const quoteSkillMentions = (text: string): string =>
  text.replace(SKILL_MENTION_PATTERN, (match, prefix: string, name: string) => {
    const sigil = match.slice(prefix.length, match.length - name.length);
    return `${prefix}${sigil}${ZERO_WIDTH_SPACE}${name}`;
  });

/** Text from another machine's agent, made inert for every provider that scans a prompt for commands. */
export const quoteLinkedText = (text: string): string =>
  quoteSlashCommands(quoteSkillMentions(text));
