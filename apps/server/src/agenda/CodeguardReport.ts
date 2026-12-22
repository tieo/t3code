import * as Crypto from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class CodeguardReportError extends Schema.TaggedError<CodeguardReportError>()(
  "CodeguardReportError",
  { cause: Schema.Defect() },
) {}

/**
 * Codeguard's ingestion is its per-host spool: `~/.local/state/codeguard/<kind>/<id>.json`
 * (kinds: incidents, waste, structure), pushed every minute by tools/codeguard-spool to the
 * private codeguard repository's `data-<host>` branch. Filing is writing that one file in the
 * bug-report/waste-report shape; the push timer does the rest. `T3_CODEGUARD_REPORTS_PATH`
 * overrides the spool root (tests, alternate hosts).
 */
export function codeguardSpoolRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (env.T3_CODEGUARD_REPORTS_PATH) return env.T3_CODEGUARD_REPORTS_PATH;
  if (env.BUG_REPORT_SPOOL) return env.BUG_REPORT_SPOOL;
  const stateHome =
    env.CODEGUARD_STATE_HOME ?? env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
  return join(stateHome, "codeguard");
}

export type CodeguardReportKind = "drift" | "waste" | "duplication" | "other";

const folderFor = (kind: CodeguardReportKind): string =>
  kind === "other" ? "incidents" : "waste";

export const fileCodeguardReport = Effect.fn("Agenda.fileCodeguardReport")(function* (input: {
  readonly kind: CodeguardReportKind;
  readonly threadId?: string | undefined;
  readonly summary: string;
  readonly evidence?: string | undefined;
}) {
  const at = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  const id = `${Date.now().toString(36)}-${Crypto.randomBytes(4).toString("hex")}`;
  const path = join(codeguardSpoolRoot(), folderFor(input.kind), `${id}.json`);
  const body = {
    id,
    title: input.summary,
    start: at,
    kind: input.kind,
    threadId: input.threadId ?? null,
    evidence: input.evidence ?? null,
    noticedBy: "agenda-assistant",
    how: input.evidence ?? input.summary,
    foundBy: "agenda-assistant",
  };
  yield* Effect.tryPromise({
    try: async () => {
      await mkdir(join(codeguardSpoolRoot(), folderFor(input.kind)), { recursive: true });
      await writeFile(path, `${JSON.stringify(body)}\n`, "utf8");
    },
    catch: (cause) => new CodeguardReportError({ cause }),
  });
  return { path, at, id };
});
