import { VoiceTranscriptionDestination } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";

import { t3Platform } from "../../platform/native.ts";

const KEY = "t3code.voice.audio-grant.v1";
// Both Keychain and cache marker must name the same grant; clearing either revokes it on relaunch.
const MARKER_FILE = "voice-audio-grant-id";

const Grant = Schema.Struct({
  id: Schema.NonEmptyString,
  destination: VoiceTranscriptionDestination,
});
export type VoiceGrant = typeof Grant.Type;
const decodeGrant = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.NullOr(Grant)));

export async function readVoiceGrant(): Promise<VoiceGrant | null> {
  try {
    const raw = t3Platform().getSecureItem(KEY);
    if (!raw) return null;
    const grant = decodeGrant(raw);
    if (!grant) return null;
    const marker = await t3Platform().readCacheFile(MARKER_FILE);
    return marker === grant.id ? grant : null;
  } catch {
    return null;
  }
}

export async function writeVoiceGrant(grant: VoiceGrant | null): Promise<void> {
  try {
    await t3Platform().writeCacheFile(MARKER_FILE, grant?.id ?? "");
  } catch (cause) {
    try {
      t3Platform().setSecureItem(KEY, "null");
    } catch {}
    if (grant) throw cause;
    return;
  }
  try {
    t3Platform().setSecureItem(KEY, JSON.stringify(grant));
  } catch (cause) {
    if (grant) throw cause;
  }
}

const CHOSEN_KEY = "t3code.voice.destination-chosen.v1";

/**
 * Whether the person ever picked a destination, on-device included. An unreadable store counts
 * as chosen, so an environment is never adopted over a choice that could not be read.
 */
export async function readVoiceDestinationChosen(): Promise<boolean> {
  try {
    return t3Platform().getSecureItem(CHOSEN_KEY) === "1";
  } catch {
    return true;
  }
}

export function writeVoiceDestinationChosen(): void {
  try {
    t3Platform().setSecureItem(CHOSEN_KEY, "1");
  } catch {
    // The grant itself is stored separately; losing this marker only lets the host default apply once more.
  }
}
