import type { CallState } from "@t3tools/client-runtime/conversation/callMachine";
import type {
  AgendaBlockedTarget,
  AgendaEtaDisplay,
} from "@t3tools/client-runtime/state/agenda-stage-v3";
import type { AgendaOptionV3, AgendaRowViewV3 } from "@t3tools/client-runtime/state/agenda-v3";
import {
  answerUndoRemainingMs,
  type AnswerFlowState,
} from "@t3tools/client-runtime/state/agenda-answer-flow";
import type { AppSymbolName } from "../../components/ui/AppSymbol";

export const KIND_ICON = {
  request: "quote.opening",
  decide: "arrow.triangle.split",
  answer: "bubble.left",
  act: "hand.tap",
} as const satisfies Record<string, AppSymbolName>;

export const THREAD_STATE_ICON = {
  running: "play.fill",
  waiting_on_you: "hand.tap",
  idle: "pause.fill",
  done: "checkmark.circle",
  unknown: "clock",
  none: "plus.bubble",
} as const satisfies Record<string, AppSymbolName>;

export const BLOCKED_ICON = {
  user: "person.crop.circle",
  session: "bubble.left.and.bubble.right",
  external: "globe",
  job: "terminal",
} as const satisfies Record<string, AppSymbolName>;

export function formatClock(iso: string, now: number, locale?: string, timeZone?: string) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const sameDay = at.toDateString() === new Date(now).toDateString();
  return new Intl.DateTimeFormat(locale, {
    ...(timeZone === undefined ? {} : { timeZone }),
    hour: "2-digit",
    minute: "2-digit",
    ...(sameDay ? {} : { day: "numeric", month: "short" }),
  }).format(at);
}

export type EtaWords = {
  readonly time: (clock: string) => string;
  readonly late: (clock: string) => string;
  readonly overdueSince: (clock: string) => string;
  readonly overdue: string;
  readonly asked: string;
  readonly none: string;
};
export function etaText(eta: AgendaEtaDisplay, words: EtaWords, clock: (iso: string) => string) {
  switch (eta.kind) {
    case "time":
      return words.time(clock(eta.at));
    case "late":
      return words.late(clock(eta.now));
    case "overdue":
      return eta.since ? words.overdueSince(clock(eta.since)) : words.overdue;
    case "asked":
      return words.asked;
    case "none":
      return words.none;
  }
}

export type AgendaRowChips = {
  readonly kindIcon: (typeof KIND_ICON)[keyof typeof KIND_ICON];
  readonly eta: { readonly display: AgendaEtaDisplay; readonly warn: boolean } | null;
  readonly blocked: {
    readonly kind: keyof typeof BLOCKED_ICON;
    readonly label: string;
    readonly target: AgendaBlockedTarget;
  } | null;
  readonly thread: {
    readonly state: keyof typeof THREAD_STATE_ICON;
    readonly name: string | null;
  } | null;
};

/** What a row shows besides its subject: kind icon, ETA, blocked chip and thread chip, as the server gave them. */
export function agendaRowChips(
  row: AgendaRowViewV3,
  eta: AgendaEtaDisplay | null,
  blockedTarget: AgendaBlockedTarget,
): AgendaRowChips {
  const request = row.kind === "request" ? row : null;
  return {
    kindIcon: KIND_ICON[row.kind],
    eta:
      request && eta ? { display: eta, warn: eta.kind === "late" || eta.kind === "overdue" } : null,
    blocked: request?.blockedOn
      ? { kind: request.blockedOn.kind, label: request.blockedOn.label, target: blockedTarget }
      : null,
    thread: request ? { state: request.thread.state, name: request.thread.name } : null,
  };
}

export type AgendaDockModel = {
  /** The pick and note can change. */
  readonly editable: boolean;
  /** Send is lit: something is picked or typed. */
  readonly sendEnabled: boolean;
  /** The decision shows as sent, with the Undo ring while its window runs. */
  readonly sent: boolean;
  readonly undoSeconds: number | null;
  readonly failure: string | null;
};

export function agendaDockModel(flow: AnswerFlowState, now: number): AgendaDockModel {
  const editable = flow.phase === "draft" || flow.phase === "failed";
  return {
    editable,
    sendEnabled: editable && (flow.pick !== null || flow.note.trim() !== ""),
    sent: !editable,
    undoSeconds:
      flow.phase === "undoable" ? Math.ceil(answerUndoRemainingMs(flow, now) / 1000) : null,
    failure: flow.phase === "failed" ? flow.failure : null,
  };
}

export type AgendaMockFrame =
  | { readonly kind: "frame" }
  | { readonly kind: "pending" }
  | { readonly kind: "missing"; readonly reason: string }
  | { readonly kind: "none" };

/** A mock that is not drawn keeps its frame: pending while it loads, the server's reason and Retry where it is missing. */
export function agendaMockFrame(mock: AgendaOptionV3["mock"]): AgendaMockFrame {
  switch (mock.state) {
    case "ready":
      return { kind: "frame" };
    case "loading":
      return { kind: "pending" };
    case "missing":
      return { kind: "missing", reason: mock.reason };
    case "none":
      return { kind: "none" };
  }
}

export type AgendaCallView = "idle" | "pending" | "live" | "paused" | "typing" | "failed";

/** What the orb shows: only the phase the call driver reports. */
export function agendaCallView(call: Pick<CallState, "phase">): AgendaCallView {
  switch (call.phase) {
    case "idle":
    case "ended":
      return "idle";
    case "starting":
      return "pending";
    case "paused":
      return "paused";
    case "typing":
      return "typing";
    case "failed":
      return "failed";
    case "listening":
    case "hearing":
    case "transcribing":
    case "thinking":
    case "speaking":
      return "live";
  }
}

/** The row an assistant's focus names: its `itemId` is the row's id. */
export function agendaSpokenRow<Row extends { readonly id: string }>(
  rows: readonly Row[],
  subject: { readonly itemId: string } | null,
) {
  return subject === null ? null : (rows.find((row) => row.id === subject.itemId) ?? null);
}

export type AgendaChatMessage = {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
};

/** The last messages of a thread for the receded chat: settled user and assistant text, oldest first. */
export function agendaChatMessages(
  items: readonly {
    readonly type: string;
    readonly id?: string;
    readonly messageId?: string;
    readonly text?: string;
    readonly streaming?: boolean;
  }[],
  limit: number,
): AgendaChatMessage[] {
  const messages: AgendaChatMessage[] = [];
  for (const item of items) {
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;
    if (item.streaming === true || !item.text || item.text.trim() === "") continue;
    messages.push({
      id: item.messageId ?? item.id ?? String(messages.length),
      role: item.type === "user_message" ? "user" : "assistant",
      text: item.text.trim(),
    });
  }
  return messages.slice(-limit);
}

/** The host a call talks to: the Agenda's host filter, else the open chat's host, else the first connected one. */
export function agendaCallHost(input: {
  readonly filter: string | null;
  readonly chat: string | null;
  readonly connected: readonly string[];
}) {
  return input.filter ?? input.chat ?? input.connected[0] ?? null;
}
