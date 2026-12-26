import {
  agendaBlockedTarget,
  agendaEtaDisplay,
} from "@t3tools/client-runtime/state/agenda-stage-v3";
import {
  answerFlowStart,
  type AnswerFlowState,
} from "@t3tools/client-runtime/state/agenda-answer-flow";
import {
  ANSWER_DISMISS_IDLE,
  answerDismissTarget,
  type AnswerDismissEvent,
} from "@t3tools/client-runtime/state/agenda-answer-dismiss";
import {
  agendaListV3,
  type AgendaOptionV3,
  type AgendaRowV3,
} from "@t3tools/client-runtime/state/agenda-v3";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { agendaActions } from "./agendaActions";
import { AgendaChatFeed } from "./AgendaChatFeed";
import { AgendaDock } from "./AgendaDock";
import {
  AgendaCallFailureRow,
  AgendaCallRow,
  AgendaCallTypeRow,
  AgendaMiniBar,
  AgendaOrbButton,
} from "./AgendaOrb";
import { AgendaListView, type AgendaListViewProps } from "./AgendaListView";
import { AgendaMockStage } from "./AgendaMockViewer";
import { StartThreadButton } from "./AgendaRowView";
import { AgendaScopeSegments } from "./AgendaScopeSegments";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

const NOW = Date.parse("2026-12-17T12:00:00.000Z");

function mount(node: ReactNode) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(node));
  return {
    container,
    rerender: (next: ReactNode) => act(() => root.render(next)),
    unmount: () => act(() => root.unmount()),
  };
}
const button = (container: HTMLElement, label: string | RegExp) =>
  [...container.querySelectorAll("button")].find((b) =>
    typeof label === "string"
      ? b.getAttribute("aria-label") === label || b.textContent === label
      : label.test(b.getAttribute("aria-label") ?? b.textContent ?? ""),
  ) as HTMLButtonElement;
const press = (target: HTMLElement | undefined) => act(() => target?.click());

const row = (index: number, over: Record<string, unknown> = {}) =>
  ({
    key: `k${index}`,
    id: `id${index}`,
    kind: "request",
    environmentId: "env",
    host: "h",
    available: true,
    at: new Date(NOW - index * 60_000).toISOString(),
    threadId: `t${index}`,
    projectId: "p",
    title: `thread ${index}`,
    text: `Request ${index}`,
    options: null,
    url: null,
    step: null,
    visuals: [],
    state: "in_progress",
    section: "in_the_works",
    priority: index,
    ...over,
  }) as unknown as AgendaRowV3;

function listProps(
  rows: AgendaRowV3[],
  over: Partial<AgendaListViewProps> = {},
  states = new Map<string, "running" | "waiting_on_you" | "idle" | "done">(),
  loaded?: Record<string, number>,
): AgendaListViewProps {
  const list = agendaListV3({
    rows,
    scope: "all",
    current: null,
    shells: [],
    now: NOW,
    threadStates: states,
    ...(loaded ? { loaded } : {}),
  });
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return {
    sections: list.sections,
    scope: list.scope,
    now: NOW,
    litKey: null,
    footerSpace: 0,
    emptyLabel: "Nothing needs you",
    emptyState: "nothing",
    projectName: () => "Proj",
    eta: (key) => {
      const found = byKey.get(key);
      return found?.kind === "request" ? agendaEtaDisplay(found.etaState) : null;
    },
    blockedTarget: (key) => agendaBlockedTarget(byKey.get(key)?.blockedOn),
    age: () => "5m",
    onLoadMore: () => {},
    onOpenRow: () => {},
    onOpenThread: () => {},
    onBlocked: () => {},
    onEta: () => {},
    dismiss: { state: ANSWER_DISMISS_IDLE, dispatch: () => {} },
    ...over,
  };
}

describe("agenda list", () => {
  it("shows the sections in order, each with a head, and no kind icon per row", () => {
    const rows = [
      row(1, {
        kind: "decide",
        section: "needs_you",
        state: "needs_user",
        options: ["a", "b"],
        text: "Which one?",
      }),
      row(2),
      row(3, { state: "blocked", section: "blocked" }),
      row(4, { kind: "answer", section: "answers", state: undefined }),
      row(5, { kind: "act", section: "needs_you", state: "needs_user", url: "https://x.test" }),
    ];
    const { container, unmount } = mount(<AgendaListView {...listProps(rows)} />);
    const heads = [...container.querySelectorAll("[role=header]")].map((h) => h.textContent);
    expect(heads).toHaveLength(4);
    expect(heads[0]).toContain("Needs you");
    expect(heads[1]).toContain("New answers");
    expect(heads[2]).toContain("In progress");
    expect(heads[3]).toContain("Waiting");
    const icons = [...container.querySelectorAll("i")].map((i) => i.dataset.icon);
    expect(icons).not.toContain("arrow.triangle.split");
    expect(icons).not.toContain("quote.opening");
    unmount();
  });

  it("dismisses an answer row from its button and stands Undo where it was", () => {
    const answer = (index: number) =>
      row(index, { kind: "answer", section: "answers", state: undefined, text: `Answer ${index}` });
    const rows = [answer(1), answer(2)];
    const events: AnswerDismissEvent[] = [];
    const dispatch = (event: AnswerDismissEvent) => events.push(event);
    const { container, rerender, unmount } = mount(
      <AgendaListView
        {...listProps(rows, { dismiss: { state: ANSWER_DISMISS_IDLE, dispatch } })}
      />,
    );
    const dismissButtons = [...container.querySelectorAll("button")].filter(
      (b) => b.getAttribute("aria-label") === "Dismiss",
    );
    press(dismissButtons[1]);
    const shown = agendaListV3({
      rows,
      scope: "all",
      current: null,
      shells: [],
      now: NOW,
    }).sections.find((section) => section.id === "answers")!.rows;
    const target = answerDismissTarget(shown, shown[1]!.key)!;
    expect(events).toEqual([{ type: "dismiss", target }]);
    rerender(
      <AgendaListView
        {...listProps([rows[0]!], {
          dismiss: { state: { phase: "undoable", target, until: NOW + 5000 }, dispatch },
        })}
      />,
    );
    press(button(container, "Undo"));
    expect(events.at(-1)).toEqual({ type: "undo" });
    unmount();
  });

  it("shows the ETA as the server stated it: late with the new estimate, overdue since, asked, none", () => {
    const rows = [
      row(1, {
        etaState: {
          at: "2026-12-17T18:30:00.000Z",
          status: "overdue",
          since: "2026-12-17T17:00:00.000Z",
          quote: null,
        },
      }),
      row(2, {
        etaState: { at: null, status: "overdue", since: "2026-12-17T10:15:00.000Z", quote: null },
      }),
      row(3, { etaState: { at: null, status: "asked", since: null, quote: null } }),
      row(4, { etaState: { at: null, status: "none", since: null, quote: null } }),
    ];
    const { container, unmount } = mount(<AgendaListView {...listProps(rows)} />);
    const text = container.textContent ?? "";
    expect(text).toMatch(/late, now \d\d:\d\d/);
    expect(text).toMatch(/overdue since \d\d:\d\d/);
    expect(text).toContain("ETA asked");
    expect(text).toContain("No ETA");
    unmount();
  });

  it("a blocked chip opens its target and a thread chip opens that row's thread", () => {
    const rows = [
      row(1, {
        state: "blocked",
        section: "blocked",
        blockedOn: { kind: "session", ref: "t-other", label: "waiting for the build", quote: null },
      }),
    ];
    const onBlocked = vi.fn();
    const onOpenThread = vi.fn();
    const states = new Map([[JSON.stringify(["env", "t1"]), "waiting_on_you" as const]]);
    const { container, unmount } = mount(
      <AgendaListView {...listProps(rows, { onBlocked, onOpenThread }, states)} />,
    );
    press(button(container, "waiting for the build"));
    expect(onBlocked).toHaveBeenCalledWith("k1", { kind: "thread", threadId: "t-other" });
    press(button(container, /^Waiting on you/));
    expect(onOpenThread).toHaveBeenCalledWith("k1", "t1");
    unmount();
  });

  it("Start thread is pending at once, starts one thread on a double tap, and keeps a failure with Retry", async () => {
    agendaActions.clear("thread:k9");
    const rows = [row(9, { threadId: null })];
    const list = mount(<AgendaListView {...listProps(rows)} />);
    expect(button(list.container, "Start thread")).toBeUndefined();
    list.unmount();
    const { container, unmount } = mount(
      <StartThreadButton request={{ key: "k9", environmentId: "env", id: "r9" }} />,
    );
    const start = button(container, "Start thread");
    press(start);
    press(button(container, "Start thread"));
    expect(button(container, "Start thread").disabled).toBe(true);
    expect(container.querySelector("[data-pending]")).not.toBeNull();
    await act(async () => {});
    expect(container.textContent).toContain("not available here");
    expect(button(container, "Retry")).toBeDefined();
    unmount();
  });

  it("holds a 300 row section as pages: 50 rows and an n more entry, then every row once loaded", () => {
    const rows = Array.from({ length: 300 }, (_, index) => row(index));
    const onLoadMore = vi.fn();
    const first = mount(<AgendaListView {...listProps(rows, { onLoadMore })} />);
    expect(first.container.querySelectorAll("button[aria-label^='Request']")).toHaveLength(50);
    press(button(first.container, "250 more"));
    expect(onLoadMore).toHaveBeenCalledWith("works", 100);
    first.unmount();
    const all = mount(<AgendaListView {...listProps(rows, {}, undefined, { works: 300 })} />);
    expect(all.container.querySelectorAll("button[aria-label^='Request']")).toHaveLength(300);
    expect(button(all.container, /more$/)).toBeUndefined();
    all.unmount();
  });

  it("shows the empty element when nothing is held", () => {
    const { container, unmount } = mount(<AgendaListView {...listProps([])} />);
    expect(container.textContent).toContain("Nothing needs you");
    unmount();
  });

  it("omits duplicate project and thread labels while keeping the request thread chip", () => {
    const rows = [
      row(1, {
        kind: "decide",
        section: "needs_you",
        state: "needs_user",
        options: ["a"],
        title: "  DOTFILES ",
        projectId: "p-dot",
        text: "Decision one",
      }),
      row(2, {
        kind: "request",
        title: "l3code",
        projectId: "p-l3",
        text: "Request one",
      }),
      row(3, {
        kind: "decide",
        section: "needs_you",
        state: "needs_user",
        options: ["a"],
        title: "distinct thread",
        projectId: "p-dot",
        text: "Decision two",
      }),
    ];
    const onOpenThread = vi.fn();
    const { container, unmount } = mount(
      <AgendaListView
        {...listProps(rows, {
          onOpenThread,
          projectName: (item) => (item.projectId === "p-dot" ? "dotfiles" : "l3code"),
        })}
      />,
    );
    const text = container.textContent ?? "";
    expect(text.match(/dotfiles/gi)).toHaveLength(2);
    expect(text).toContain("distinct thread");
    expect(text.match(/l3code/gi)).toHaveLength(1);
    press(button(container, /open l3code$/i));
    expect(onOpenThread).toHaveBeenCalledWith("k2", "t2");
    unmount();
  });
});

describe("scope segments", () => {
  const segments = (chat: boolean) =>
    [
      { scope: "chat", disabled: !chat },
      { scope: "project", disabled: !chat },
      { scope: "all", disabled: false },
    ] as const;

  it("disables This chat without an open chat", () => {
    const onSelect = vi.fn();
    const { container, unmount } = mount(
      <AgendaScopeSegments
        selected="all"
        segments={segments(false)}
        iconOnly={false}
        onSelect={onSelect}
      />,
    );
    const chat = button(container, "This chat");
    expect(chat.disabled).toBe(true);
    press(chat);
    press(button(container, "All projects"));
    expect(onSelect).not.toHaveBeenCalled();
    unmount();
  });

  it("shows icons only in an item header, with the full label as the name", () => {
    const onSelect = vi.fn();
    const { container, unmount } = mount(
      <AgendaScopeSegments
        selected="project"
        segments={segments(true)}
        iconOnly
        onSelect={onSelect}
      />,
    );
    expect(container.textContent).toBe("");
    press(button(container, "All projects"));
    expect(onSelect).toHaveBeenCalledWith("all");
    unmount();
  });

  it("Left and Right move the selection, Enter selects the focused segment", () => {
    const onSelect = vi.fn();
    const { container, unmount } = mount(
      <AgendaScopeSegments
        selected="all"
        segments={segments(true)}
        iconOnly={false}
        onSelect={onSelect}
      />,
    );
    const key = (label: string, name: string) =>
      act(() => {
        button(container, label).dispatchEvent(
          new KeyboardEvent("keydown", { key: name, bubbles: true }),
        );
      });
    key("All projects", "ArrowLeft");
    expect(onSelect).toHaveBeenLastCalledWith("project");
    key("This project", "Enter");
    expect(onSelect).toHaveBeenLastCalledWith("project");
    unmount();
  });
});

const option = (
  id: string,
  label: string,
  mock: AgendaOptionV3["mock"],
  recommendation: AgendaOptionV3["recommendation"] = null,
): AgendaOptionV3 => ({ id, label, recommendation, mock, picked: false });

describe("decision stage", () => {
  const stage = (over: Record<string, unknown> = {}) => ({
    option: option("o1", "Ship it", {
      state: "missing",
      reason: "net::ERR_CONNECTION_TIMED_OUT",
      retry: true,
    }),
    index: 0,
    count: 2,
    picked: false,
    environmentId: EnvironmentId.make("env"),
    threadId: ThreadId.make("t1"),
    fullScreen: false,
    dock: <div data-dock />,
    retry: { phase: "idle" } as const,
    onPick: () => {},
    onSwitch: () => {},
    onRetry: () => {},
    onFullScreen: () => {},
    ...over,
  });

  it("an option whose mock is missing shows the server's reason and Retry; Pick still works", () => {
    const onRetry = vi.fn();
    const onPick = vi.fn();
    const { container, unmount } = mount(<AgendaMockStage {...stage({ onRetry, onPick })} />);
    expect(container.textContent).toContain("net::ERR_CONNECTION_TIMED_OUT");
    press(button(container, "Retry"));
    expect(onRetry).toHaveBeenCalledOnce();
    press(button(container, "Pick this option"));
    expect(onPick).toHaveBeenCalledOnce();
    expect(container.querySelector("[data-dock]")).not.toBeNull();
    unmount();
  });

  it("a retry in flight disables Retry, a failed one shows its words", () => {
    const pending = mount(<AgendaMockStage {...stage({ retry: { phase: "pending" } })} />);
    expect(button(pending.container, "Retry").disabled).toBe(true);
    pending.unmount();
    const failed = mount(
      <AgendaMockStage {...stage({ retry: { phase: "failed", reason: "Still unreachable" } })} />,
    );
    expect(failed.container.textContent).toContain("Still unreachable");
    failed.unmount();
  });

  it("a mock still loading keeps its frame with a pending mark, a ready one draws", () => {
    const loading = mount(
      <AgendaMockStage {...stage({ option: option("o1", "Ship it", { state: "loading" }) })} />,
    );
    expect(loading.container.querySelector("[data-pending]")).not.toBeNull();
    loading.unmount();
    const ready = mount(
      <AgendaMockStage
        {...stage({
          option: option("o1", "Ship it", {
            state: "ready",
            attachmentId: "att-1",
            title: "t",
            bytes: 1,
            height: 400,
          }),
        })}
      />,
    );
    expect(ready.container.querySelector("[data-mock='att-1']")).not.toBeNull();
    ready.unmount();
  });

  it("zoom steps by a quarter within 50 to 400 percent and fit shows below 50 where the page is large", () => {
    const { container, unmount } = mount(
      <AgendaMockStage
        {...stage({
          option: option("o1", "Ship it", {
            state: "ready",
            attachmentId: "a",
            title: "t",
            bytes: 1,
            height: 3000,
          }),
        })}
      />,
    );
    expect(container.textContent).toContain("64 %");
    press(button(container, "Zoom in"));
    expect(container.textContent).toContain("89 %");
    press(button(container, "Zoom out"));
    press(button(container, "Zoom out"));
    press(button(container, "Zoom out"));
    press(button(container, "Zoom out"));
    expect(button(container, "Zoom out").disabled).toBe(true);
    unmount();
  });

  it("full screen opens the viewer with the dock reachable and a Close that returns", () => {
    const onFullScreen = vi.fn();
    const closed = mount(<AgendaMockStage {...stage({ onFullScreen })} />);
    press(button(closed.container, "Full screen"));
    expect(onFullScreen).toHaveBeenCalledWith(true);
    closed.unmount();
    const open = mount(<AgendaMockStage {...stage({ onFullScreen, fullScreen: true })} />);
    expect(open.container.querySelector("[role=dialog] [data-dock]")).not.toBeNull();
    press(button(open.container, "Close"));
    expect(onFullScreen).toHaveBeenLastCalledWith(false);
    open.unmount();
  });
});

describe("answer dock", () => {
  const options = [
    option("o1", "Ship it", { state: "none" }, { percent: 80, cells: 4 }),
    option("o2", "Wait", { state: "none" }),
  ];
  const dock = (flow: AnswerFlowState, over: Record<string, unknown> = {}) => ({
    layout: "rows" as const,
    options,
    flow,
    shownOption: null,
    question: "Ship it now?",
    sentAnswer: "Ship it",
    remainingSeconds: 5,
    attachments: [] as { id: string; uri: string }[],
    field: <input aria-label="note" />,
    dictation: null,
    onPick: () => {},
    onShow: () => {},
    onAttach: () => {},
    onRemoveAttachment: () => {},
    onSend: () => {},
    onUndo: () => {},
    onRetry: () => {},
    ...over,
  });

  it("lights Send only once something is picked or typed; picking never sends", () => {
    const onSend = vi.fn();
    const onPick = vi.fn();
    const empty = mount(
      <AgendaDock {...dock(answerFlowStart(["o1", "o2"]), { onSend, onPick })} />,
    );
    expect(button(empty.container, "Send").disabled).toBe(true);
    press(empty.container.querySelector("button[role=radio]") as HTMLElement);
    expect(onPick).toHaveBeenCalledWith("o1");
    expect(onSend).not.toHaveBeenCalled();
    empty.unmount();
    const picked = mount(
      <AgendaDock {...dock({ ...answerFlowStart(["o1", "o2"]), pick: "o1" }, { onSend })} />,
    );
    press(button(picked.container, "Send"));
    expect(onSend).toHaveBeenCalledOnce();
    picked.unmount();
  });

  it("shows the gauge and the recommended percent", () => {
    const { container, unmount } = mount(<AgendaDock {...dock(answerFlowStart(["o1", "o2"]))} />);
    expect(container.textContent).toContain("Recommended 80 %");
    unmount();
  });

  it("shows the sent bar with the seconds left; Undo brings the decision back", () => {
    const onUndo = vi.fn();
    const flow: AnswerFlowState = {
      ...answerFlowStart(["o1"]),
      pick: "o1",
      phase: "undoable",
      deadline: 5000,
    };
    const { container, unmount } = mount(<AgendaDock {...dock(flow, { onUndo })} />);
    expect(container.textContent).toContain("Ship it");
    expect(container.textContent).toContain("5");
    expect(container.querySelector("input")).toBeNull();
    press(button(container, "Undo"));
    expect(onUndo).toHaveBeenCalledOnce();
    unmount();
  });

  it("a failed post reopens the decision with the field and Retry", () => {
    const onRetry = vi.fn();
    const flow: AnswerFlowState = {
      ...answerFlowStart(["o1"]),
      pick: "o1",
      note: "soon",
      phase: "failed",
      failure: "offline",
    };
    const { container, unmount } = mount(<AgendaDock {...dock(flow, { onRetry })} />);
    expect(container.textContent).toContain("offline");
    expect(container.querySelector("input")).not.toBeNull();
    press(button(container, "Retry"));
    expect(onRetry).toHaveBeenCalledOnce();
    unmount();
  });
});

describe("answer dock attachments and dictation", () => {
  const dockProps = (over: Record<string, unknown> = {}) => ({
    layout: "rows" as const,
    options: [option("o1", "Ship it", { state: "none" })],
    flow: answerFlowStart(["o1"]),
    shownOption: null,
    question: "Ship it now?",
    sentAnswer: "Ship it",
    remainingSeconds: 5,
    attachments: [] as { id: string; uri: string }[],
    field: <input aria-label="note" />,
    dictation: null,
    onPick: () => {},
    onShow: () => {},
    onAttach: () => {},
    onRemoveAttachment: () => {},
    onSend: () => {},
    onUndo: () => {},
    onRetry: () => {},
    ...over,
  });

  it("Attach opens the picker and each thumbnail removes its own picture", () => {
    const onAttach = vi.fn();
    const onRemoveAttachment = vi.fn();
    const { container, unmount } = mount(
      <AgendaDock
        {...dockProps({
          onAttach,
          onRemoveAttachment,
          attachments: [
            { id: "a1", uri: "file:///one.png" },
            { id: "a2", uri: "file:///two.png" },
          ],
        })}
      />,
    );
    press(button(container, "Attach"));
    expect(onAttach).toHaveBeenCalledOnce();
    const thumbs = container.querySelectorAll("button[aria-label='Remove the attachment']");
    expect(thumbs).toHaveLength(2);
    press(thumbs[1] as HTMLElement);
    expect(onRemoveAttachment).toHaveBeenCalledWith("a2");
    unmount();
  });

  it("shows the dictation control and a dictation failure in the recorder's words", () => {
    const { container, unmount } = mount(
      <AgendaDock
        {...dockProps({
          dictation: <button aria-label="Start dictation" />,
          dictationError: <p>Microphone access is off</p>,
        })}
      />,
    );
    expect(button(container, "Start dictation")).toBeDefined();
    expect(container.textContent).toContain("Microphone access is off");
    unmount();
  });
});

describe("receded chat feed", () => {
  it("shows the messages in order with the user's own on the right", () => {
    const { container, unmount } = mount(
      <AgendaChatFeed
        messages={[
          { id: "m1", role: "user", text: "Which one?" },
          { id: "m2", role: "assistant", text: "The first." },
        ]}
      />,
    );
    expect(container.textContent).toBe("Which one?The first.");
    unmount();
  });
  it("says so when the thread has no messages yet", () => {
    const { container, unmount } = mount(<AgendaChatFeed messages={[]} />);
    expect(container.textContent).toContain("No messages yet");
    unmount();
  });
});

describe("conversation orb", () => {
  const call = (phase: string, failure: { kind: string; message: string } | null = null) =>
    ({ phase, failure, turn: 0, awaiting: false, reply: null, subject: null }) as never;

  it("the orb is busy while the call starts and selected while it runs", () => {
    const onPress = vi.fn();
    const starting = mount(<AgendaOrbButton call={call("starting")} onPress={onPress} />);
    expect(starting.container.querySelector("button")?.getAttribute("aria-busy")).toBe("true");
    press(starting.container.querySelector("button") as HTMLElement);
    expect(onPress).toHaveBeenCalledOnce();
    starting.unmount();
  });

  it("the call row offers Type, Pause or Resume, and End, and says its phase", () => {
    const onType = vi.fn();
    const onPause = vi.fn();
    const onEnd = vi.fn();
    const live = mount(
      <AgendaCallRow
        call={call("hearing")}
        levels={[]}
        onType={onType}
        onPause={onPause}
        onEnd={onEnd}
      />,
    );
    expect(live.container.querySelector("[aria-label='Hearing you']")).not.toBeNull();
    press(button(live.container, "Type"));
    press(button(live.container, "Pause"));
    press(button(live.container, "End the call"));
    expect([onType, onPause, onEnd].map((fn) => fn.mock.calls.length)).toEqual([1, 1, 1]);
    live.unmount();
    const paused = mount(
      <AgendaCallRow
        call={call("paused")}
        levels={[]}
        onType={() => {}}
        onPause={onPause}
        onEnd={() => {}}
      />,
    );
    expect(button(paused.container, "Resume")).toBeDefined();
    paused.unmount();
  });

  it("typing opens a field; Send hands the text over and Close returns to the call", () => {
    const onSend = vi.fn();
    const onClose = vi.fn();
    const { container, unmount } = mount(
      <AgendaCallTypeRow value="  " onChange={() => {}} onSend={onSend} onClose={onClose} />,
    );
    expect(button(container, "Send").disabled).toBe(true);
    press(button(container, "Close"));
    expect(onClose).toHaveBeenCalledOnce();
    unmount();
    const ready = mount(
      <AgendaCallTypeRow value="hello" onChange={() => {}} onSend={onSend} onClose={onClose} />,
    );
    press(button(ready.container, "Send"));
    expect(onSend).toHaveBeenCalledOnce();
    ready.unmount();
  });

  it("each failure shows the source's words with the one control that fixes it", () => {
    const retry = vi.fn();
    const allow = vi.fn();
    const pick = vi.fn();
    const denied = mount(
      <AgendaCallFailureRow
        failure={{ kind: "mic_denied", message: "Microphone access is off" }}
        pending={false}
        onAllow={allow}
        onRetry={retry}
        onPickVoice={pick}
        onEnd={() => {}}
      />,
    );
    expect(denied.container.textContent).toContain("Microphone access is off");
    press(button(denied.container, "Allow"));
    expect(allow).toHaveBeenCalledOnce();
    expect(button(denied.container, "Retry")).toBeUndefined();
    denied.unmount();
    const voice = mount(
      <AgendaCallFailureRow
        failure={{ kind: "voice_unavailable", message: "Voice unavailable" }}
        pending
        onAllow={allow}
        onRetry={retry}
        onPickVoice={pick}
        onEnd={() => {}}
      />,
    );
    press(button(voice.container, "Pick another voice"));
    expect(pick).toHaveBeenCalledOnce();
    expect(button(voice.container, "Retry").disabled).toBe(true);
    voice.unmount();
  });

  it("the mini bar shows the spoken subject and place, and the failure's words in its place", () => {
    const { container, unmount } = mount(
      <AgendaMiniBar
        subject="Which one should ship?"
        position={{ index: 2, total: 5 }}
        call={call("speaking")}
        onOpen={() => {}}
        onToggle={() => {}}
      />,
    );
    expect(container.textContent).toContain("Which one should ship?");
    expect(container.textContent).toContain("2 of 5");
    unmount();
    const failed = mount(
      <AgendaMiniBar
        subject="Which one should ship?"
        position={null}
        call={call("failed", { kind: "unreachable", message: "Call dropped" })}
        onOpen={() => {}}
        onToggle={() => {}}
      />,
    );
    expect(failed.container.textContent).toContain("Call dropped");
    failed.unmount();
  });
});
