import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { UsageProject, UsageProviderKind } from "@t3tools/contracts/usage";
import type {
  ProjectFolderRow,
  ProviderSessionProjectRow,
} from "../orchestration-v2/ProjectStore.ts";

/** What T3 knows about where a provider session ran. Every field is absent when T3 cannot tell. */
export interface UsageOrigin {
  readonly project?: UsageProject;
  readonly threadId?: ThreadId;
  readonly title?: string;
}

const UNKNOWN: UsageOrigin = {};

/** A folder holding this many projects marks its other subfolders as projects T3 never opened. */
const PROJECT_PARENT_MIN = 3;

const sessionKey = (driver: string, nativeId: string) => `${driver}\u0000${nativeId}`;

/** The folder name Claude Code derives from a working directory; other separators collapse alike. */
const encodeFolder = (folder: string) => folder.replace(/[^A-Za-z0-9]/g, "-");

const lastSegment = (folder: string) =>
  folder.split(/[\\/]/).findLast((part) => part.length > 0) ?? "";

export interface UsageOriginInput {
  readonly provider: UsageProviderKind;
  readonly sessionId: string;
  readonly transcriptPath?: string;
  /** Working directory of the session in `encodeFolder` form, where the transcript path carries it. */
  readonly encodedFolder?: string;
}

/**
 * Finds the project of a session for every provider the same way: the T3 thread that ran it, the
 * thread that ran its parent session, and last the folder it worked in.
 */
export function makeUsageOrigins(input: {
  readonly sessions: ReadonlyArray<ProviderSessionProjectRow>;
  readonly folders: ReadonlyArray<ProjectFolderRow>;
  readonly driverOf: (provider: UsageProviderKind) => string | undefined;
  /** T3's own folder for threads without a project. */
  readonly scratchRoot: string;
}): (session: UsageOriginInput) => UsageOrigin {
  const projectOf = (row: { projectId: string; title: string; workspaceRoot: string }) =>
    row.workspaceRoot === input.scratchRoot
      ? undefined
      : {
          key: row.projectId,
          title: row.title.trim() || lastSegment(row.workspaceRoot) || row.projectId,
        };

  const bySession = new Map<string, UsageOrigin>();
  for (const row of input.sessions) {
    const key = sessionKey(row.driver, row.nativeId);
    const project = projectOf(row);
    const held = bySession.get(key);
    if (held !== undefined) {
      // Threads in different projects claim one session, so it belongs to neither.
      if (held.project?.key !== project?.key) bySession.set(key, UNKNOWN);
      continue;
    }
    bySession.set(key, {
      ...(project === undefined ? {} : { project }),
      ...(row.threadId === null ? {} : { threadId: row.threadId }),
      ...(row.threadTitle === null ? {} : { title: row.threadTitle }),
    });
  }

  // Longest first, so a worktree or nested project wins over the folder around it.
  const folders = input.folders
    .map((row) => ({ encoded: encodeFolder(row.folder), project: projectOf(row) }))
    .sort((left, right) => right.encoded.length - left.encoded.length);
  const parents = new Map<string, Set<string>>();
  for (const { workspaceRoot } of input.folders) {
    const parent = workspaceRoot.replace(/[\\/][^\\/]+[\\/]?$/, "");
    if (parent.length === 0 || parent === workspaceRoot) continue;
    const roots = parents.get(parent) ?? new Set<string>();
    roots.add(workspaceRoot);
    parents.set(parent, roots);
  }
  const projectParents = [...parents]
    .filter(([, roots]) => roots.size >= PROJECT_PARENT_MIN)
    .map(([parent]) => `${encodeFolder(parent)}-`)
    .sort((left, right) => right.length - left.length);

  const byFolder = new Map<string, UsageOrigin>();
  const folderOrigin = (encoded: string): UsageOrigin => {
    const known = byFolder.get(encoded);
    if (known !== undefined) return known;
    const match = folders.find(
      (row) => encoded === row.encoded || encoded.startsWith(`${row.encoded}-`),
    );
    let project = match?.project;
    if (match === undefined) {
      const parent = projectParents.find((prefix) => encoded.startsWith(prefix));
      const name = parent === undefined ? "" : encoded.slice(parent.length).replace(/^-/, ".");
      if (name.length > 1) project = { key: `folder:${encoded}`, title: name };
    }
    const origin = project === undefined ? UNKNOWN : { project };
    byFolder.set(encoded, origin);
    return origin;
  };

  const resolve = (session: UsageOriginInput): UsageOrigin => {
    const driver = input.driverOf(session.provider);
    if (driver !== undefined) {
      const own = bySession.get(sessionKey(driver, session.sessionId));
      if (own !== undefined) return own;
      if (session.transcriptPath !== undefined) {
        // Pi names its sessions by file. Subagent transcripts sit in a folder named after the parent.
        const file = session.transcriptPath.replace(/\.jsonl\.zst$/, ".jsonl");
        const bound = bySession.get(sessionKey(driver, file));
        if (bound !== undefined) return bound;
        for (const segment of file.split(/[\\/]/).toReversed()) {
          const parent = bySession.get(sessionKey(driver, segment));
          if (parent !== undefined) return parent;
        }
      }
    }
    return session.encodedFolder === undefined ? UNKNOWN : folderOrigin(session.encodedFolder);
  };

  // Records arrive one by one, thousands per session.
  const resolved = new Map<string, UsageOrigin>();
  return (session) => {
    const key = `${session.provider}\u0000${session.sessionId}\u0000${session.transcriptPath ?? ""}`;
    let origin = resolved.get(key);
    if (origin === undefined) {
      origin = resolve(session);
      resolved.set(key, origin);
    }
    return origin;
  };
}
