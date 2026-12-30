import type { OrchestratorMcpDelegateTaskInput } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { taskPrompt } from "../mcp/delegatedTaskModes.ts";
import { referencesLocalPath } from "../scheduling/ClusterSchedulerTag.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

export type DelegationBlocker =
  | "task_names_local_path"
  | "host_local_project"
  | "workspace_unknown"
  | "workspace_not_checkout"
  | "uncommitted_changes"
  | "unpushed_commits"
  | "branch_not_on_default_branch"
  | "git_check_failed";

/**
 * Why a task must run on this machine because a child elsewhere would not have
 * the files it needs; undefined when nothing here is out of a peer's reach.
 * A peer starts from its own checkout of the repository, at its default branch.
 */
export const delegationBlocker = Effect.fn("delegationBlocker")(function* (input: {
  readonly task: OrchestratorMcpDelegateTaskInput;
  readonly cwd: string | undefined;
  readonly trackedFolders: boolean;
  readonly git: GitVcsDriver.GitVcsDriver["Service"];
}) {
  if (referencesLocalPath(taskPrompt(input.task)))
    return "task_names_local_path" satisfies DelegationBlocker;
  if (input.trackedFolders) return "host_local_project" satisfies DelegationBlocker;
  const { cwd, git } = input;
  if (cwd === undefined) return "workspace_unknown" satisfies DelegationBlocker;
  const run = (args: ReadonlyArray<string>) =>
    git.execute({
      operation: "delegationBlocker",
      cwd,
      args,
      env: { GIT_OPTIONAL_LOCKS: "0" },
      allowNonZeroExit: true,
      maxOutputBytes: 4_096,
      appendTruncationMarker: true,
    });
  const probe = Effect.gen(function* () {
    if ((yield* run(["rev-parse", "--show-toplevel"])).exitCode !== 0) {
      // A new No project folder holds nothing a child could miss.
      const fileSystem = yield* FileSystem.FileSystem;
      return (yield* fileSystem.readDirectory(cwd)).length === 0
        ? undefined
        : ("workspace_not_checkout" satisfies DelegationBlocker);
    }
    const status = yield* run(["status", "--porcelain"]);
    if (status.exitCode !== 0) return "git_check_failed" satisfies DelegationBlocker;
    if (status.stdout !== "") return "uncommitted_changes" satisfies DelegationBlocker;
    const unpushed = yield* run(["rev-list", "-n", "1", "HEAD", "--not", "--remotes"]);
    if (unpushed.exitCode !== 0 || unpushed.stdout.trim() !== "")
      return "unpushed_commits" satisfies DelegationBlocker;
    for (const ref of ["origin/HEAD", "origin/main", "origin/master"]) {
      const ancestor = yield* run(["merge-base", "--is-ancestor", "HEAD", ref]);
      if (ancestor.exitCode === 0) return undefined;
      if (ancestor.exitCode === 1) break;
    }
    return "branch_not_on_default_branch" satisfies DelegationBlocker;
  });
  return yield* probe.pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Delegation placement could not check the workspace", { cwd, cause }).pipe(
        Effect.as("git_check_failed" satisfies DelegationBlocker),
      ),
    ),
  );
});
