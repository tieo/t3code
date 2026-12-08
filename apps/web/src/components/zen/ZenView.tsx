import type { ZenItem as ZenQueueItem } from "@t3tools/client-runtime/state/zen-queue";
import { useNavigate } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import {
  onThreadUndo,
  undoLatestThreadAction,
  useThreadUndoNotice,
} from "~/hooks/showThreadUndoNotice";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { shortcutLabelForCommand } from "~/keybindings";
import { isEditableFocused } from "~/lib/editableFocus";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { environmentThreadDetails } from "~/state/threads";
import { buildThreadRouteParams } from "~/threadRoutes";
import { getMainAppHref } from "../sidebar/mainAppLocation";
import { ZenEmpty, ZenUndoBar } from "./ZenControls";
import { ZenItem } from "./ZenItem";
import { ZenQueueSheet, type ZenQueueGroup } from "./ZenQueueSheet";
import { ZenTopBar, type ZenSegment } from "./ZenTopBar";
import { useZenNow, useZenQueue, type ZenQueueState } from "./useZenQueue";
import {
  resolveZenShown,
  staleZenLeaving,
  zenFollowingKey,
  zenNumberKeyQuestion,
  zenThreadKey,
  type ZenShown,
} from "./zen.logic";
import { clearZenUndo, pruneZenLeaving, setZenCurrent, useZenStore } from "./zenStore";

const UNDO_SHOWN_MS = 6_000;

function itemLabel(queue: ZenQueueState, item: ZenQueueItem) {
  const thread = queue.threads.get(zenThreadKey(item.thread));
  const project = thread ? queue.projects.get(`${thread.environmentId}:${thread.projectId}`) : null;
  const title = item.kind === "openItem" ? (item.openItems[0]?.text ?? "") : (thread?.title ?? "");
  // The server sends one line of what a pending request asks; the list drops its markdown marks.
  const asked =
    item.kind === "question" || item.kind === "approval"
      ? thread?.source.pendingRuntimeRequest?.prompt?.replaceAll("**", "").replaceAll("`", "")
      : undefined;
  return {
    project: project ?? null,
    title,
    said: asked || title,
    groupKey: project ? project.id : item.thread.environmentId,
  };
}

/** Holds the next item's requests warm, so moving on shows them at once. */
function ZenPrefetch({ item }: { item: ZenQueueItem }) {
  useAtomValue(environmentThreadDetails.pendingRequestsAtom(item.thread));
  return null;
}

export function ZenView() {
  const gt = useGT();
  const navigate = useNavigate();
  const queue = useZenQueue();
  const phone = useMediaQuery("max-sm");
  const currentKey = useZenStore((state) => state.currentKey);
  const leaving = useZenStore((state) => state.leaving);
  const lastUndo = useZenStore((state) => state.lastUndo);
  const threadUndo = useThreadUndoNotice((state) => state.notice);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const [listOpen, setListOpen] = useState(false);
  const [listFocus, setListFocus] = useState<string | null>(null);
  const [mock, setMock] = useState({ key: null as string | null, full: false, index: 0 });
  // When the machines went offline, as seen here; unknown when Zen opened already offline.
  const now = useZenNow();
  const [offline, setOffline] = useState<{ since: string | null } | null>(() =>
    queue.connection === "offline" ? { since: null } : null,
  );
  if (queue.connection === "offline" && offline === null) setOffline({ since: now });
  if (queue.connection !== "offline" && offline !== null) setOffline(null);

  // The item in view stays in view; when it leaves, the one after it takes its place.
  const [shown, setShown] = useState<ZenShown | null>(null);
  const items = queue.items;
  const answers = useZenStore((state) => state.answers);
  const { current, index, keptShown } = resolveZenShown({
    items,
    liveKeys: queue.liveKeys,
    currentKey,
    shown,
    answers,
    leaving,
  });
  const stale = staleZenLeaving(leaving, queue.liveKeys, currentKey).join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a closed item's flag ends once the server stops listing it, so the item shows when it comes back
  useEffect(() => pruneZenLeaving(stale === "" ? [] : stale.split("\n")), [stale]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an undone snooze brings its item back, though the server's list may never have dropped it
  useEffect(
    () => onThreadUndo(() => pruneZenLeaving(Object.keys(useZenStore.getState().leaving))),
    [],
  );
  if (current !== null && !keptShown && (shown?.item !== current || shown.index !== index))
    setShown({ item: current, index });
  const next = items.length > 1 && current ? items[(index + 1) % items.length] : null;
  const mockState =
    mock.key === current?.key ? mock : { key: current?.key ?? null, full: false, index: 0 };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an undo is offered for a few seconds, then the bar leaves
  useEffect(() => {
    if (lastUndo === null) return;
    const timer = window.setTimeout(() => clearZenUndo(lastUndo.id), UNDO_SHOWN_MS);
    return () => window.clearTimeout(timer);
  }, [lastUndo]);

  const go = (key: string) => {
    setListOpen(false);
    setZenCurrent(key);
  };
  const step = (direction: 1 | -1) => {
    if (items.length === 0) return;
    const from = keptShown ? index - (direction === 1 ? 1 : 0) : index;
    go(items[(from + direction + items.length) % items.length]!.key);
  };
  // Leaves the item in view for the one after it as the user saw the list, unless the user moved
  // on while the server took the action; the item itself goes once the server agrees.
  const advance = () => {
    if (current === null) return;
    const now = useZenStore.getState();
    setZenCurrent(
      zenFollowingKey({
        items,
        index,
        keptShown,
        currentAtAction: currentKey,
        currentKey: now.currentKey,
        answers: now.answers,
        leaving: now.leaving,
      }),
    );
  };
  const leave = () => void navigate({ href: getMainAppHref() });
  const openThread = (item: ZenQueueItem) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(item.thread),
    });

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing) return;
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      target.closest('[role="dialog"], [role="menu"], [data-slot$="popup"]')
    )
      return;
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === "z" && !event.shiftKey && !isEditableFocused(target)) {
      if (lastUndo?.undo) {
        event.preventDefault();
        const undo = lastUndo.undo;
        clearZenUndo(lastUndo.id);
        void undo();
      }
      return;
    }
    if (mod || event.altKey || isEditableFocused(target)) return;
    const root = document.querySelector("[data-zen-current]");
    const click = (selector: string) => {
      const element = root?.querySelector<HTMLElement>(selector);
      if (!element || (element as HTMLButtonElement).disabled) return false;
      event.preventDefault();
      element.click();
      return true;
    };
    const key = event.key;
    if (key === "Escape") {
      if (mockState.full) {
        event.preventDefault();
        setMock({ ...mockState, full: false });
        return;
      }
      event.preventDefault();
      leave();
      return;
    }
    if (current === null) return;
    if (key === "ArrowRight" || key === "j") {
      event.preventDefault();
      step(1);
    } else if (key === "ArrowLeft" || key === "k") {
      event.preventDefault();
      step(-1);
    } else if (/^[1-9]$/.test(key)) {
      const optionOf = (element: Element) =>
        element.querySelector<HTMLButtonElement>(`[data-zen-option="${Number(key) - 1}"]`);
      const questions = [...(root?.querySelectorAll<HTMLElement>("[data-zen-question]") ?? [])].map(
        (element) => ({
          element,
          requestId: element.closest<HTMLElement>("[data-zen-section]")?.dataset.zenRequest ?? "",
          questionId: element.dataset.zenQuestion ?? "",
          picked: element.querySelector('[aria-pressed="true"]') !== null,
          enabled: optionOf(element)?.disabled === false,
        }),
      );
      const active =
        root?.querySelector<HTMLElement>("[data-zen-active]")?.dataset.zenRequest ?? null;
      const question = zenNumberKeyQuestion(questions, active);
      const option =
        question === null ? null : optionOf((question as (typeof questions)[number]).element);
      if (option) {
        event.preventDefault();
        option.click();
      }
    } else if (key === "Enter") {
      // A focused control answers its own Enter.
      if (target instanceof HTMLElement && target.closest("button, a[href], [role=button]")) return;
      click("[data-zen-primary]");
    } else if (key === "/") {
      const field = root?.querySelector<HTMLTextAreaElement>("[data-zen-dock] textarea");
      if (field) {
        event.preventDefault();
        field.focus();
      }
    } else if (key === "s") {
      click("[data-zen-snooze]");
    } else if (key === "o") {
      event.preventDefault();
      openThread(current);
    } else if (key === "f") {
      click('[data-zen-mock-action="full"]');
    } else if (key === "h") {
      click('[data-zen-mock-action="hand"]');
    } else if (key === "+" || key === "=") {
      click('[data-zen-mock-action="zoom-in"]');
    } else if (key === "-") {
      click('[data-zen-mock-action="zoom-out"]');
    } else if (key === "0") {
      click('[data-zen-mock-action="fit"]');
    } else if (key === "p") {
      click('[data-zen-mock-action="pin"]');
    } else if (key === "]") {
      // A page with states steps through them; otherwise the brackets flip pages.
      if (!click('[data-zen-mock-action="state-next"]')) click('[data-zen-mock-action="next"]');
    } else if (key === "[") {
      if (!click('[data-zen-mock-action="state-previous"]'))
        click('[data-zen-mock-action="previous"]');
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Zen's keys work anywhere on the page while it is open
  useEffect(() => {
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const segments: ZenSegment[] = items.map((item) => {
    const label = itemLabel(queue, item);
    return {
      key: item.key,
      tone: item.repliedWithoutAnswer
        ? "behind"
        : item.kind === "reply" || item.kind === "openItem"
          ? "read"
          : "ask",
      label: label.project ? `${label.project.title} / ${label.title}` : label.title,
    };
  });
  const groups = new Map<string, ZenQueueGroup & { rows: ZenQueueGroup["rows"][number][] }>();
  for (const item of items) {
    const label = itemLabel(queue, item);
    const group = groups.get(label.groupKey) ?? {
      key: label.groupKey,
      project: label.project,
      title: label.project?.title ?? gt`Other`,
      rows: [],
    };
    group.rows.push({ key: item.key, kind: item.kind, text: label.said });
    groups.set(label.groupKey, group);
  }

  const thread = current ? (queue.threads.get(zenThreadKey(current.thread)) ?? null) : null;
  const project = thread
    ? (queue.projects.get(`${thread.environmentId}:${thread.projectId}`) ?? null)
    : null;
  const undoShortcut = shortcutLabelForCommand(keybindings, "thread.undo");

  return (
    <div
      data-zen=""
      className="relative flex h-dvh min-h-0 w-full flex-col overflow-hidden bg-background text-foreground"
    >
      <ZenTopBar
        segments={segments}
        currentKey={keptShown ? null : (current?.key ?? null)}
        connection={queue.connection}
        offlineSince={offline?.since ?? null}
        onSelect={go}
        onPrevious={() => step(-1)}
        onNext={() => step(1)}
        onOpenList={() => {
          setListFocus(null);
          setListOpen(true);
        }}
        onOpenConnections={() => void navigate({ to: "/settings/connections" })}
        onLeave={leave}
      />
      {current === null ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <ZenEmpty unknownMachines={queue.unknownMachines} onLeave={leave} />
        </div>
      ) : (
        <div
          key={current.key}
          data-zen-current=""
          className="relative flex min-h-0 flex-1 motion-safe:animate-zen-enter"
        >
          <ZenItem
            key={current.key}
            item={current}
            thread={thread}
            project={project}
            online={queue.connectedEnvironmentIds.has(current.thread.environmentId)}
            ended={keptShown}
            phone={phone}
            mockFull={mockState.full}
            mockIndex={mockState.index}
            onMockFullChange={(full) => setMock({ ...mockState, full })}
            onMockIndexChange={(mockIndex) => setMock({ ...mockState, index: mockIndex })}
            onNext={advance}
            onOpenThread={() => openThread(current)}
            onOpenProject={() => {
              setListFocus(itemLabel(queue, current).groupKey);
              setListOpen(true);
            }}
          />
        </div>
      )}
      {next ? <ZenPrefetch item={next} /> : null}
      {lastUndo !== null || threadUndo !== null ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-24 z-30 flex justify-center px-4 sm:bottom-28">
          {lastUndo !== null ? (
            <ZenUndoBar
              key={lastUndo.id}
              action={lastUndo.action}
              shortcutLabel={undoShortcut}
              onUndo={
                lastUndo.undo
                  ? () => {
                      const undo = lastUndo.undo!;
                      clearZenUndo(lastUndo.id);
                      void undo();
                    }
                  : null
              }
            />
          ) : (
            <ZenUndoBar
              action="snoozed"
              shortcutLabel={undoShortcut}
              onUndo={() => {
                undoLatestThreadAction();
              }}
            />
          )}
        </div>
      ) : null}
      <ZenQueueSheet
        open={listOpen}
        groups={[...groups.values()]}
        currentKey={current?.key ?? null}
        focusGroupKey={listFocus}
        onOpenChange={setListOpen}
        onSelect={go}
      />
    </div>
  );
}
