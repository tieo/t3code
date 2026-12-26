import * as Effect from "effect/Effect";
import { msg, type M } from "gt-i18n";
import { runAtomCommand } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type {
  AgendaCandidateDecision,
  AgendaCandidatePage,
  AgendaCandidateRead,
  AgendaCandidateRef,
} from "@t3tools/contracts/infoItems";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OpenItemId } from "@t3tools/contracts/orchestratorMcp";

type Scope = AgendaCandidateRead["scope"];
type Page = AgendaCandidatePage;
type Ref = AgendaCandidateRef;
type Host = EnvironmentId;
type Feed = { scope: Scope; title: string };
type Transport = {
  watch: (scope: Scope, notify: (revision: number | null) => void) => () => void;
  read: (input: AgendaCandidateRead, signal: AbortSignal) => Promise<Page | null>;
  decide: (input: AgendaCandidateDecision, signal: AbortSignal) => Promise<boolean>;
};
type Window = {
  scope: Scope;
  stop: () => void;
  revision?: number;
  applied?: number;
  refresh?: Promise<void>;
  controller?: AbortController;
};
type State = {
  pages: ReadonlyMap<Host, Page | null>;
  detail: Page | null;
  target: OpenItemId | null;
  busy: boolean;
  failed: Host | null;
};
export const candidateKey = (r: Ref) =>
  JSON.stringify([
    r.environmentId,
    r.projectId,
    r.threadId,
    r.messageId,
    r.sequence,
    r.start,
    r.extractorVersion,
  ]);
const owner = ({ environmentId, projectId, threadId }: Ref) => ({
  environmentId,
  projectId,
  threadId,
});
const same = (a: Scope, b: Scope) =>
  a.environmentId === b.environmentId && a.projectId === b.projectId && a.threadId === b.threadId;
const initial = (): State => ({
  pages: new Map(),
  detail: null,
  target: null,
  busy: false,
  failed: null,
});
export function createCandidateSession(transport: Transport) {
  let state = initial();
  const listeners = new Set<() => void>();
  const windows = new Map<Host, Window>();
  let pending: { id: Host; controller: AbortController } | undefined;
  function update(patch: Partial<State>) {
    state = { ...state, ...patch };
    for (const fn of listeners) fn();
  }
  function close() {
    const win = pending && windows.get(pending.id);
    pending?.controller.abort();
    pending = undefined;
    update({ detail: null, target: null, busy: false, failed: null });
    if (win) pump(win);
  }
  function drop(id: Host, unavailable: boolean) {
    const pages = new Map(state.pages);
    if (unavailable) pages.set(id, null);
    else pages.delete(id);
    if (pending?.id === id || state.detail?.items[0]?.ref.environmentId === id) {
      pending?.controller.abort();
      pending = undefined;
      update({ pages, detail: null, target: null, busy: false, failed: null });
    } else update({ pages });
  }
  async function reconcile(win: Window, signal: AbortSignal) {
    const scope = win.scope,
      id = scope.environmentId;
    const count = state.pages.get(id)?.items.length ?? 0;
    let page = await transport.read({ scope }, signal);
    while (!signal.aborted && page?.next && page.items.length < count) {
      const older = await transport.read({ scope, after: page.next }, signal);
      if (!older || !older.items.length) {
        page = null;
        break;
      }
      page = { ...older, items: [...page.items, ...older.items] };
    }
    if (signal.aborted) return;
    if (!page) {
      drop(id, true);
      return;
    }
    const pages = new Map(state.pages).set(id, page);
    const detail = state.detail;
    const active = detail?.items[0];
    if (!active || !detail || active.ref.environmentId !== id) {
      update({ pages });
      return;
    }
    const { ref } = active;
    const current = page.items.find((i) => candidateKey(i.ref) === candidateKey(ref));
    if (current?.version === active.version) {
      update({ pages });
      return;
    }
    const outside =
      page.next &&
      (ref.sequence < page.next.sequence ||
        (ref.sequence === page.next.sequence && ref.start > page.next.start));
    const metadata =
      current && (current.state === "dismissed" || current.state === "created")
        ? { ...page, items: [current], next: null }
        : current || outside
          ? await transport.read({ scope: owner(ref), ref, metadataOnly: true }, signal)
          : null;
    if (signal.aborted) return;
    if (state.detail !== detail || metadata?.items[0]?.version === active.version) {
      update({ pages });
      return;
    }
    update({
      pages,
      detail: metadata ? { ...metadata, source: detail.source } : null,
      target: null,
    });
  }
  // A burst during a page read needs only one pass at the newest committed revision.
  function pump(win: Window) {
    if (
      win.refresh ||
      pending?.id === win.scope.environmentId ||
      win.revision === undefined ||
      win.revision === win.applied
    )
      return;
    const revision = win.revision;
    const controller = new AbortController();
    win.controller = controller;
    win.refresh = reconcile(win, controller.signal).finally(() => {
      if (controller.signal.aborted) return;
      win.applied = revision;
      delete win.refresh;
      delete win.controller;
      pump(win);
    });
  }
  function stop(win: Window) {
    win.controller?.abort();
    win.stop();
    windows.delete(win.scope.environmentId);
  }
  function start(scope: Scope) {
    const id = scope.environmentId;
    const win: Window = { scope, stop: () => {} };
    windows.set(id, win);
    win.stop = transport.watch(scope, (revision) => {
      if (windows.get(id) !== win) return;
      if (revision === null) {
        win.controller?.abort();
        delete win.refresh;
        delete win.applied;
        delete win.revision;
        drop(id, true);
        return;
      }
      win.revision = revision;
      pump(win);
    });
  }
  function sync(feeds: readonly Feed[], available: ReadonlyMap<Host, string>) {
    const active = feeds.filter((f) => available.has(f.scope.environmentId));
    for (const [id, win] of windows) {
      if (active.some((f) => same(f.scope, win.scope))) continue;
      stop(win);
      drop(id, false);
    }
    for (const { scope } of active) if (!windows.has(scope.environmentId)) start(scope);
  }
  async function perform(id: Host, run: (signal: AbortSignal) => Promise<Partial<State> | null>) {
    const win = windows.get(id);
    if (!win || pending || !state.pages.get(id)) return;
    const controller = new AbortController();
    pending = { id, controller };
    win.controller?.abort();
    delete win.refresh;
    update({ busy: true, failed: null });
    const patch = await run(controller.signal);
    if (controller.signal.aborted) return;
    pending = undefined;
    update({ busy: false, ...(patch ?? { failed: id, detail: null, target: null }) });
    pump(win);
  }
  return {
    snapshot: () => state,
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    sync,
    close,
    dispose() {
      for (const win of windows.values()) stop(win);
      pending?.controller.abort();
      pending = undefined;
      state = initial();
    },
    async settled() {
      for (const win of windows.values()) while (win.refresh) await win.refresh;
    },
    retry(id: Host) {
      const win = windows.get(id);
      if (!win) return;
      stop(win);
      drop(id, false);
      update({ failed: null });
      start(win.scope);
    },
    more(id: Host) {
      const after = state.pages.get(id)?.next;
      if (!after) return;
      return perform(id, async (signal) => {
        const next = await transport.read({ scope: after.window, after }, signal);
        const page = state.pages.get(id);
        return page && next
          ? {
              pages: new Map(state.pages).set(id, {
                ...next,
                items: [...page.items, ...next.items],
              }),
            }
          : null;
      });
    },
    open(ref: Ref) {
      if (
        !state.pages
          .get(ref.environmentId)
          ?.items.some((item) => candidateKey(item.ref) === candidateKey(ref))
      )
        return;
      return perform(ref.environmentId, async (signal) => {
        const detail = await transport.read({ scope: owner(ref), ref }, signal);
        return detail ? { detail, target: null } : null;
      });
    },
    moreTargets() {
      const detail = state.detail,
        ref = detail?.items[0]?.ref,
        targetAfter = detail?.targetNext;
      if (!detail || !ref || !targetAfter) return;
      return perform(ref.environmentId, async (signal) => {
        const next = await transport.read({ scope: owner(ref), ref, targetAfter }, signal);
        return next && next.items[0]?.version === detail.items[0]?.version
          ? {
              detail: {
                ...next,
                source: detail.source,
                targets: [...detail.targets, ...next.targets],
              },
            }
          : null;
      });
    },
    choose(target: OpenItemId | null) {
      if (!pending && (!target || state.detail?.targets.some((t) => t.itemId === target)))
        update({ target });
    },
    apply(action: AgendaCandidateDecision["action"]) {
      const item = state.detail?.items[0],
        target = state.target;
      if (!item || (action === "attach" && !target)) return;
      const { ref, version } = item;
      return perform(ref.environmentId, async (signal) =>
        (await transport.decide(
          { ref, version, action, ...(action === "attach" && target ? { target } : {}) },
          signal,
        ))
          ? {}
          : null,
      );
    },
  };
}

type Server = Pick<
  ReturnType<typeof createServerEnvironmentAtoms>,
  "agendaCandidateRead" | "agendaCandidateDecide" | "agendaCandidateLive"
>;
async function bounded<T>(signal: AbortSignal, run: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timer = Effect.runFork(Effect.delay(Effect.sync(cancel), "15 seconds"));
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await run(controller.signal);
  } finally {
    timer.interruptUnsafe();
    signal.removeEventListener("abort", cancel);
  }
}
export function candidateSession(registry: AtomRegistry.AtomRegistry, server: Server) {
  return createCandidateSession({
    watch(input, notify) {
      const atom = server.agendaCandidateLive({ environmentId: input.environmentId, input });
      if (AsyncResult.isFailure(registry.get(atom))) registry.refresh(atom);
      return registry.subscribe(
        atom,
        (result) => {
          if (AsyncResult.isSuccess(result)) notify(result.value);
          else if (AsyncResult.isFailure(result)) notify(null);
        },
        { immediate: true },
      );
    },
    read: (input, signal) =>
      bounded(signal, async (signal) => {
        const result = await runAtomCommand(
          registry,
          server.agendaCandidateRead,
          { environmentId: input.scope.environmentId, input },
          { signal },
        );
        return result._tag === "Success" ? result.value : null;
      }),
    decide: (input, signal) =>
      bounded(signal, async (signal) => {
        const result = await runAtomCommand(
          registry,
          server.agendaCandidateDecide,
          { environmentId: input.ref.environmentId, input },
          { signal },
        );
        return result._tag === "Success";
      }),
  });
}

// Both native stack entries retain the same registry scoped session. Route params contain no excerpt or command.
export function candidateSessions(server: Server) {
  return Atom.family((_routeKey: string) =>
    Atom.make((get) => {
      const session = candidateSession(get.registry, server);
      get.addFinalizer(session.dispose);
      return session;
    }).pipe(Atom.setIdleTTL(0)),
  );
}
export function candidateList(
  feeds: readonly Feed[],
  available: ReadonlyMap<Host, string>,
  state: State,
) {
  const connected = feeds.filter((f) => available.has(f.scope.environmentId));
  const rows = connected
    .flatMap((feed) =>
      (state.pages.get(feed.scope.environmentId)?.items ?? []).map((row) => ({ row, feed })),
    )
    .sort((a, b) => b.row.at.localeCompare(a.row.at));
  const missing = feeds.filter(
    ({ scope }) =>
      !available.has(scope.environmentId) || state.pages.get(scope.environmentId) === null,
  );
  const loading = connected.some((f) => !state.pages.has(f.scope.environmentId));
  const selectedFeed = connected.find(
    (f) => f.scope.environmentId === state.detail?.items[0]?.ref.environmentId,
  );
  return {
    connected,
    rows,
    missing,
    loading,
    selectedFeed,
    empty: feeds.length > 0 && !missing.length && !loading && !rows.length,
  };
}
export function candidateOrigin(
  feed: Feed,
  row: Page["items"][number],
  projects: ReadonlyMap<string, string>,
) {
  return [
    feed.title,
    projects.get(JSON.stringify([row.ref.environmentId, row.ref.projectId])),
    row.threadTitle,
  ]
    .filter(Boolean)
    .join(" · ");
}
export const suggestionsTitle = msg("Suggestions");
const kinds = {
  promise: msg("Promise"),
  instruction: msg("Instruction"),
  request: msg("Request"),
  decision: msg("Decision"),
};
const statuses = {
  created: msg("Created"),
  dismissed: msg("Dismissed"),
  attached: msg("Linked"),
  pending: msg("Pending"),
};
export type SuggestionControl = {
  key: string;
  title: string;
  subtitle?: string;
  press?: () => void;
  selected?: boolean;
  body?: boolean;
};
export function suggestionControls(
  m: M,
  session: ReturnType<typeof candidateSession>,
  state: State,
  feeds: readonly Feed[],
  available: ReadonlyMap<Host, string>,
  projects: ReadonlyMap<string, string>,
  detailPage: boolean,
  writable: boolean,
  open: (ref: Ref) => void,
  age: (at: string) => string,
) {
  const { rows, connected, missing, loading, selectedFeed, empty } = candidateList(
    feeds,
    available,
    state,
  );
  const controls: SuggestionControl[] = [];
  const add = (key: string, title: string, press?: () => void) =>
    controls.push({ key, title, ...(press ? { press } : {}) });
  if (!feeds.length) add("unavailable", m(msg("Review unavailable")));
  for (const {
    scope: { environmentId: id },
    title,
  } of missing)
    add(
      "host:" + id,
      title + " · " + m(msg("Unavailable")),
      available.has(id) ? () => session.retry(id) : undefined,
    );
  const failure = state.failed;
  if (failure)
    add("failed", m(msg("Review unavailable")) + " · " + m(msg("Refresh")), () =>
      session.retry(failure),
    );
  if (state.busy || (!detailPage && loading)) add("loading", m(msg("Loading…")));
  if (!detailPage) {
    if (empty) add("empty", m(msg("No suggestions")));
    for (const { row, feed } of rows)
      controls.push({
        key: candidateKey(row.ref),
        title: [m(kinds[row.kind]), age(row.at), m(statuses[row.state])].join(" · "),
        subtitle: candidateOrigin(feed, row, projects),
        press: () => open(row.ref),
      });
    for (const {
      scope: { environmentId: id },
      title,
    } of connected)
      if (state.pages.get(id)?.next)
        add(
          "more:" + id,
          m(msg("Show more")) + (feeds.length > 1 ? " · " + title : ""),
          () => void session.more(id),
        );
    return controls;
  }
  const detail = state.detail,
    row = detail?.items[0];
  if (!selectedFeed || !detail || !row) {
    if (!state.busy && !failure) add("source", m(msg("Source unavailable")));
    return controls;
  }
  controls.push({
    key: "kind",
    title: m(kinds[row.kind]) + " · " + m(statuses[row.state]),
    subtitle: candidateOrigin(selectedFeed, row, projects),
  });
  controls.push({
    key: "source",
    title: detail.source ?? m(msg("Source unavailable")),
    subtitle: m(msg("Original message")),
    body: true,
  });
  if (row.state === "attached") add("linked", detail.linkedText ?? m(msg("Request unavailable")));
  if (!writable) return controls;
  if (row.state === "pending") {
    add("create", m(msg("Create request")), () => void session.apply("create"));
    add("dismiss", m(msg("Dismiss")), () => void session.apply("dismiss"));
    if (detail.targets.length) add("targets", m(msg("Existing request")));
    for (const { itemId, text } of detail.targets) {
      const selected = state.target === itemId;
      controls.push({
        key: "target:" + itemId,
        title: text,
        selected,
        press: () => session.choose(selected ? null : itemId),
      });
      if (selected) add("attach", m(msg("Link request")), () => void session.apply("attach"));
    }
    if (detail.targetNext)
      add("more-targets", m(msg("More requests")), () => void session.moreTargets());
  } else if (row.state === "created")
    add("drop-created", m(msg("Undo and drop request")), () => void session.apply("drop-created"));
  else add("undo", m(msg("Undo")), () => void session.apply("undo"));
  return controls;
}
