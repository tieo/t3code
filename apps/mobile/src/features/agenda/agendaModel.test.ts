import {
  agendaBlockedTarget,
  agendaEtaDisplay,
} from "@t3tools/client-runtime/state/agenda-stage-v3";
import {
  answerFlowStart,
  type AnswerFlowState,
} from "@t3tools/client-runtime/state/agenda-answer-flow";
import { agendaListV3, type AgendaRowV3 } from "@t3tools/client-runtime/state/agenda-v3";
import { describe, expect, it } from "vite-plus/test";
import {
  agendaCallHost,
  agendaCallView,
  agendaChatMessages,
  agendaDockModel,
  agendaMockFrame,
  agendaRowChips,
  agendaSpokenRow,
  etaText,
  formatClock,
} from "./agendaModel";

const NOW = Date.parse("2026-12-17T12:00:00.000Z");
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

const first = (
  rows: AgendaRowV3[],
  states = new Map<string, "running" | "waiting_on_you" | "idle" | "done">(),
) =>
  agendaListV3({
    rows,
    scope: "all",
    current: null,
    shells: [],
    now: NOW,
    threadStates: states,
  }).sections.flatMap((s) => s.rows)[0]!;

const words = {
  time: (clock: string) => clock,
  late: (clock: string) => `late, now ${clock}`,
  overdueSince: (clock: string) => `overdue since ${clock}`,
  overdue: "Overdue",
  asked: "ETA asked",
  none: "No ETA",
};
const clock = (iso: string) => formatClock(iso, NOW, "en-GB", "UTC");

describe("row kinds", () => {
  it("gives each kind its own icon", () => {
    const icon = (over: Record<string, unknown>) =>
      agendaRowChips(first([row(1, over)]), null, { kind: "none" }).kindIcon;
    expect(icon({})).toBe("quote.opening");
    expect(
      icon({ kind: "decide", section: "needs_you", state: "needs_user", options: ["a", "b"] }),
    ).toBe("arrow.triangle.split");
    expect(icon({ kind: "answer", section: "answers", state: undefined })).toBe("bubble.left");
    expect(icon({ kind: "act", section: "needs_you", state: "needs_user" })).toBe("hand.tap");
  });
});

describe("ETA and blocked display", () => {
  it("writes the server's estimate, never a computed time", () => {
    const text = (etaState: Parameters<typeof agendaEtaDisplay>[0]) =>
      etaText(agendaEtaDisplay(etaState), words, clock);
    expect(
      text({ at: "2026-12-17T18:00:00.000Z", status: "stated", since: null, quote: null }),
    ).toBe("18:00");
    expect(
      text({
        at: "2026-12-17T18:30:00.000Z",
        status: "overdue",
        since: "2026-12-17T17:00:00.000Z",
        quote: null,
      }),
    ).toBe("late, now 18:30");
    expect(
      text({ at: null, status: "overdue", since: "2026-12-17T10:15:00.000Z", quote: null }),
    ).toBe("overdue since 10:15");
    expect(text({ at: null, status: "asked", since: null, quote: null })).toBe("ETA asked");
    expect(text({ at: null, status: "none", since: null, quote: null })).toBe("No ETA");
  });

  it("marks late and overdue as warnings and shows the ETA only on a request", () => {
    const request = first([row(1)]);
    const warn = agendaRowChips(
      request,
      agendaEtaDisplay({
        at: null,
        status: "overdue",
        since: "2026-12-17T10:00:00.000Z",
        quote: null,
      }),
      {
        kind: "none",
      },
    );
    expect(warn.eta?.warn).toBe(true);
    expect(
      agendaRowChips(
        request,
        agendaEtaDisplay({
          at: "2026-12-17T18:00:00.000Z",
          status: "stated",
          since: null,
          quote: null,
        }),
        { kind: "none" },
      ).eta?.warn,
    ).toBe(false);
    const answer = first([row(2, { kind: "answer", section: "answers", state: undefined })]);
    expect(agendaRowChips(answer, { kind: "asked" }, { kind: "none" }).eta).toBeNull();
  });

  it("a blocked row carries its chip with the thread it opens", () => {
    const blockedOn = {
      kind: "session",
      ref: "t-other",
      label: "waiting for the build",
      quote: null,
    } as const;
    const blocked = first([row(1, { state: "blocked", section: "blocked", blockedOn })]);
    const chips = agendaRowChips(blocked, null, agendaBlockedTarget(blockedOn));
    expect(chips.blocked).toEqual({
      kind: "session",
      label: "waiting for the build",
      target: { kind: "thread", threadId: "t-other" },
    });
  });

  it("shows the thread state, and Start thread for a request with no thread", () => {
    const states = new Map([[JSON.stringify(["env", "t1"]), "waiting_on_you" as const]]);
    expect(agendaRowChips(first([row(1)], states), null, { kind: "none" }).thread).toEqual({
      state: "waiting_on_you",
      name: "thread 1",
    });
    expect(agendaRowChips(first([row(1)]), null, { kind: "none" }).thread?.state).toBe("unknown");
    expect(
      agendaRowChips(first([row(1, { threadId: null })]), null, { kind: "none" }).thread,
    ).toEqual({
      state: "none",
      name: null,
    });
  });
});

describe("decision mocks", () => {
  it("a missing mock keeps the option answerable and shows the server's reason", () => {
    const decision = first([
      row(1, {
        kind: "decide",
        section: "needs_you",
        state: "needs_user",
        decisionQuestions: [
          {
            id: "q1",
            text: "Ship it?",
            quote: { threadId: "t", messageId: "m", start: 0, end: 1 },
            state: "open",
            answer: null,
            options: [
              {
                id: "o1",
                label: "Ship it",
                mock: { href: "x", quote: { threadId: "t", messageId: "m", start: 0, end: 1 } },
              },
              { id: "o2", label: "Wait" },
            ],
          },
        ],
        decisionMocks: { o1: { missing: true, reason: "net::ERR_CONNECTION_TIMED_OUT" } },
      }),
    ]);
    if (decision.kind !== "decide") throw new Error("not a decision");
    expect(decision.answerable).toBe(true);
    expect(agendaMockFrame(decision.questions[0]!.options[0]!.mock)).toEqual({
      kind: "missing",
      reason: "net::ERR_CONNECTION_TIMED_OUT",
    });
    expect(agendaMockFrame(decision.questions[0]!.options[1]!.mock)).toEqual({ kind: "none" });
  });

  it("a mock still loading keeps its frame, a ready one draws", () => {
    expect(agendaMockFrame({ state: "loading" })).toEqual({ kind: "pending" });
    expect(agendaMockFrame({ state: "ready", attachmentId: "a", title: "t", bytes: 1 })).toEqual({
      kind: "frame",
    });
  });
});

describe("answer dock", () => {
  const flow = (over: Partial<AnswerFlowState>) =>
    ({ ...answerFlowStart(["o1"]), ...over }) as AnswerFlowState;
  it("lights Send only for a pick or a typed note", () => {
    expect(agendaDockModel(flow({}), NOW).sendEnabled).toBe(false);
    expect(agendaDockModel(flow({ pick: "o1" }), NOW).sendEnabled).toBe(true);
    expect(agendaDockModel(flow({ note: "  " }), NOW).sendEnabled).toBe(false);
    expect(agendaDockModel(flow({ note: "free answer" }), NOW).sendEnabled).toBe(true);
  });
  it("shows sent with the seconds left of the Undo window", () => {
    const sent = flow({ pick: "o1", phase: "undoable", deadline: NOW + 4200 });
    expect(agendaDockModel(sent, NOW)).toMatchObject({
      sent: true,
      editable: false,
      undoSeconds: 5,
    });
    expect(agendaDockModel(sent, NOW + 4200).undoSeconds).toBe(0);
  });
  it("a failed post is editable again with its failure and the pick intact", () => {
    const failed = flow({ pick: "o1", note: "n", phase: "failed", failure: "offline" });
    expect(agendaDockModel(failed, NOW)).toMatchObject({
      editable: true,
      sendEnabled: true,
      failure: "offline",
    });
  });
});

describe("call view", () => {
  it("shows only the phase the driver reports", () => {
    const view = (phase: Parameters<typeof agendaCallView>[0]["phase"]) =>
      agendaCallView({ phase });
    expect(view("idle")).toBe("idle");
    expect(view("ended")).toBe("idle");
    expect(view("starting")).toBe("pending");
    for (const phase of ["listening", "hearing", "transcribing", "thinking", "speaking"] as const) {
      expect(view(phase)).toBe("live");
    }
    expect(view("paused")).toBe("paused");
    expect(view("typing")).toBe("typing");
    expect(view("failed")).toBe("failed");
  });

  it("finds the row the assistant is speaking about by its item id, and none when it names none", () => {
    const rows = [{ id: "a" }, { id: "b" }];
    expect(agendaSpokenRow(rows, { itemId: "b" })).toBe(rows[1]);
    expect(agendaSpokenRow(rows, { itemId: "zz" })).toBeNull();
    expect(agendaSpokenRow(rows, null)).toBeNull();
  });
});

describe("receded chat", () => {
  it("keeps the last settled user and assistant messages, oldest first", () => {
    const items = [
      { type: "user_message", messageId: "m1", text: "first" },
      { type: "reasoning", text: "thinking" },
      { type: "assistant_message", messageId: "m2", text: "second", streaming: false },
      { type: "assistant_message", messageId: "m3", text: "typing…", streaming: true },
      { type: "user_message", messageId: "m4", text: "  " },
      { type: "user_message", messageId: "m5", text: "third" },
    ];
    expect(agendaChatMessages(items, 10)).toEqual([
      { id: "m1", role: "user", text: "first" },
      { id: "m2", role: "assistant", text: "second" },
      { id: "m5", role: "user", text: "third" },
    ]);
    expect(agendaChatMessages(items, 2).map((message) => message.id)).toEqual(["m2", "m5"]);
  });
});

describe("call host", () => {
  it("prefers the host filter, then the open chat's host, then the first connected host", () => {
    const connected = ["env-a", "env-b"];
    expect(agendaCallHost({ filter: "env-b", chat: "env-a", connected })).toBe("env-b");
    expect(agendaCallHost({ filter: null, chat: "env-b", connected })).toBe("env-b");
    expect(agendaCallHost({ filter: null, chat: null, connected })).toBe("env-a");
    expect(agendaCallHost({ filter: null, chat: null, connected: [] })).toBeNull();
  });
});
