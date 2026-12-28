import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

export const CheckoutRevision = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/),
);
const isCheckoutRevision = Schema.is(CheckoutRevision);

const gitRead = (cwd: string, args: ReadonlyArray<string>) =>
  GitVcsDriver.GitVcsDriver.use((git) =>
    git.execute({
      operation: "CheckoutRevision.read",
      cwd,
      args,
      env: { GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
      allowNonZeroExit: true,
      timeoutMs: 3_000,
      maxOutputBytes: 4_096,
    }),
  ).pipe(Effect.orElseSucceed(() => undefined));

export const head = Effect.fn("CheckoutRevision.head")(function* (cwd: string) {
  const result = yield* gitRead(cwd, ["rev-parse", "--verify", "HEAD"]);
  const revision = result?.exitCode === 0 ? result.stdout.trim() : "";
  return isCheckoutRevision(revision) ? revision : undefined;
});

export const ready = Effect.fn("CheckoutRevision.ready")(function* (cwd: string, revision: string) {
  if (!isCheckoutRevision(revision)) return false;
  const contains = yield* gitRead(cwd, ["merge-base", "--is-ancestor", revision, "HEAD"]);
  if (contains?.exitCode !== 0) return false;
  const status = yield* gitRead(cwd, ["status", "--porcelain"]);
  return status?.exitCode === 0 && status.stdout === "";
});
