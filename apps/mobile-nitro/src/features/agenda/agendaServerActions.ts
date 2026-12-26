import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, type AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { useSyncExternalStore } from "react";

import { m } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import {
  type AgendaActionEvent,
  type AgendaActionState,
  actionIdle,
  agendaAction,
} from "./agendaAction.ts";
import type { AgendaItem } from "@t3tools/contracts/infoItems";
import { type EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OpenItemId } from "@t3tools/contracts/orchestratorMcp";

type Mock = NonNullable<AgendaItem["decisionMocks"]>[string];
export type AnswerText = { readonly text: string; readonly truncated: boolean };

const states = new Map<string, AgendaActionState>();
const mocks = new Map<string, Mock>();
const answers = new Map<string, AnswerText>();
const listeners = new Set<() => void>();
let version = 0;
const notify = () => {
  version += 1;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** The failing call's own words, else the generic line. */
function unwrap<A>(result: AtomCommandResult<A, unknown>): A {
  if (result._tag === "Success") return result.value;
  const error = Cause.squash(result.cause);
  throw new Error(
    (error instanceof Error ? (errorDisplayMessage(error, m) ?? error.message) : "") ||
      "It did not work",
  );
}

function step(key: string, event: AgendaActionEvent, perform: () => Promise<string>) {
  const before = states.get(key) ?? actionIdle;
  const { state, run } = agendaAction(before, event);
  if (state !== before) {
    states.set(key, state);
    notify();
  }
  if (!run) return;
  perform().then(
    (result) => step(key, { type: "done", result }, perform),
    (error: unknown) =>
      step(
        key,
        { type: "failed", reason: error instanceof Error ? error.message : "It did not work" },
        perform,
      ),
  );
}

const threadKey = (environmentId: EnvironmentId, itemId: string) =>
  `thread:${environmentId}:${itemId}`;
const mockKey = (environmentId: EnvironmentId, itemId: string, optionId: string) =>
  `mock:${environmentId}:${itemId}:${optionId}`;
const answerKey = (environmentId: EnvironmentId, threadId: string, messageId: string) =>
  `answer:${environmentId}:${threadId}:${messageId}`;

/** Starts the thread bound to a request; asking twice answers the same thread. */
export function startRequestThread(environmentId: EnvironmentId, itemId: string, retry = false) {
  step(threadKey(environmentId, itemId), { type: retry ? "retry" : "start" }, async () => {
    const result = unwrap(
      await runAtomCommand(appAtomRegistry, serverEnvironment.agendaStartRequestThread, {
        environmentId,
        input: { itemId: OpenItemId.make(itemId) },
      }),
    );
    return result.threadId;
  });
}
export const threadStartState = (environmentId: EnvironmentId, itemId: string) =>
  states.get(threadKey(environmentId, itemId)) ?? actionIdle;
export const clearThreadStart = (environmentId: EnvironmentId, itemId: string) => {
  states.delete(threadKey(environmentId, itemId));
  notify();
};

/** Reruns one option's mock ingest; the answer replaces what the row carried. */
export function retryDecisionMock(
  environmentId: EnvironmentId,
  itemId: string,
  questionId: string,
  optionId: string,
  retry = false,
) {
  const key = mockKey(environmentId, itemId, optionId);
  step(key, { type: retry ? "retry" : "start" }, async () => {
    const result = unwrap(
      await runAtomCommand(appAtomRegistry, serverEnvironment.agendaRetryDecisionMock, {
        environmentId,
        input: { itemId, questionId, optionId },
      }),
    );
    mocks.set(key, result.mock);
    return optionId;
  });
}
export const mockRetryState = (environmentId: EnvironmentId, itemId: string, optionId: string) =>
  states.get(mockKey(environmentId, itemId, optionId)) ?? actionIdle;
export const retriedMock = (environmentId: EnvironmentId, itemId: string, optionId: string) =>
  mocks.get(mockKey(environmentId, itemId, optionId));

/** The whole message that answers an answer row, cut at 20,000 characters by the server. */
export function loadAnswerText(
  environmentId: EnvironmentId,
  threadId: string,
  messageId: string,
  retry = false,
) {
  const key = answerKey(environmentId, threadId, messageId);
  step(key, { type: retry ? "retry" : "start" }, async () => {
    const result = unwrap(
      await runAtomCommand(appAtomRegistry, serverEnvironment.agendaAnswerText, {
        environmentId,
        input: { threadId: ThreadId.make(threadId), messageId: MessageId.make(messageId) },
      }),
    );
    answers.set(key, result);
    return key;
  });
}
export const answerTextState = (
  environmentId: EnvironmentId,
  threadId: string,
  messageId: string,
) => {
  const key = answerKey(environmentId, threadId, messageId);
  return { state: states.get(key) ?? actionIdle, text: answers.get(key) ?? null };
};

/** Re-renders a component whenever any agenda server action changes. */
export const useAgendaActions = () => useSyncExternalStore(subscribe, () => version);
