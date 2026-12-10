import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ModelSelection, ProjectId, ScopedThreadRef } from "@t3tools/contracts";

/** A session the reply can be written to with @. */
export interface ZenTarget {
  /** The session; null for a new thread, which `newIn` names the project of. */
  readonly ref: ScopedThreadRef | null;
  readonly newIn: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly modelSelection: ModelSelection;
  } | null;
  readonly title: string;
  readonly project: string | null;
  /** The state as its source words it; null when the thread has no run. */
  readonly state: string | null;
  /** What the session did or decides, from its digest; null when none is known. */
  readonly summary?: string | null;
  /** A thread with no run and no message: it is listed after the real sessions. */
  readonly empty?: boolean;
}

const MAX_SESSIONS = 6;
const MAX_NEW = 3;

/**
 * Sessions whose project or title contains every word of the query, titles starting with it
 * first, then "New thread in <project>" rows for the projects that match.
 */
export function zenTargetMatches(
  targets: ReadonlyArray<ZenTarget>,
  query: string,
  cardProjectId: string | null = null,
): ReadonlyArray<ZenTarget> {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const scored: Array<{ target: ZenTarget; rank: number }> = [];
  for (const target of targets) {
    // Another project starts a thread only once he types its name; the card's own is always there.
    if (
      target.newIn !== null &&
      words.length === 0 &&
      (cardProjectId === null || target.newIn.projectId !== cardProjectId)
    )
      continue;
    const haystack = `${target.project ?? ""} ${target.title}`.toLowerCase();
    if (!words.every((word) => haystack.includes(word))) continue;
    const first = words[0];
    scored.push({
      target,
      rank:
        target.newIn !== null && target.newIn.projectId === cardProjectId
          ? -1
          : first !== undefined && target.title.toLowerCase().startsWith(first)
            ? 0
            : 1,
    });
  }
  const ordered = scored
    .toSorted((left, right) => left.rank - right.rank)
    .map((entry) => entry.target);
  const isCardProject = (target: ZenTarget) =>
    target.newIn !== null && target.newIn.projectId === cardProjectId;
  const sessions = ordered.filter((target) => target.newIn === null);
  return [
    // A new thread in the card's own project is the first thing Enter sends to.
    ...ordered.filter(isCardProject),
    ...sessions.filter((target) => target.empty !== true).slice(0, MAX_SESSIONS),
    ...sessions.filter((target) => target.empty === true).slice(0, MAX_SESSIONS),
    ...ordered
      .filter((target) => target.newIn !== null && !isCardProject(target))
      .slice(0, MAX_NEW),
  ];
}

/** A session as the card's @ reply names it. */
export function zenTargetOfSession(
  shell: Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "title" | "latestRun" | "latestUserMessageAt"
  >,
  project: string | null,
  summary: string | null = null,
): ZenTarget {
  return {
    ref: { environmentId: shell.environmentId, threadId: shell.id },
    newIn: null,
    title: shell.title,
    project,
    state: shell.latestRun?.status ?? null,
    ...(summary === null ? {} : { summary }),
    ...(shell.latestRun === null && shell.latestUserMessageAt == null ? { empty: true } : {}),
  };
}

/**
 * "New thread in <project>" rows. A project starts a thread on its default model, else on the
 * given fallback (the card's own thread's); with neither it offers none, since nothing says what
 * to start it with.
 */
export function zenNewThreadTargets(
  projects: ReadonlyArray<
    Pick<EnvironmentProject, "environmentId" | "id" | "title" | "defaultModelSelection">
  >,
  fallback: ModelSelection | null,
  label: (project: string) => string,
): ReadonlyArray<ZenTarget> {
  return projects.flatMap((project) => {
    const modelSelection = project.defaultModelSelection ?? fallback;
    return modelSelection === null
      ? []
      : [
          {
            ref: null,
            newIn: {
              environmentId: project.environmentId,
              projectId: project.id,
              modelSelection,
            },
            title: label(project.title),
            project: project.title,
            state: null,
          },
        ];
  });
}
