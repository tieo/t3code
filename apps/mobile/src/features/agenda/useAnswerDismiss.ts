import type { AgendaRow } from "@t3tools/client-runtime/state/agenda";
import type { AgendaRowViewV3 } from "@t3tools/client-runtime/state/agenda-v3";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import {
  answerDismissResult,
  createAnswerDismissController,
  type AnswerDismissController,
} from "@t3tools/client-runtime/state/agenda-answer-dismiss";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";
import { useMessages } from "gt-react-native";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";

/** The Agenda's answer dismiss state, alive as long as the screen. */
export function useAnswerDismiss(kind: "answer" | "act" = "answer") {
  const m = useMessages();
  const [controller] = useState<AnswerDismissController>(() =>
    createAnswerDismissController({
      send: async ({ environmentId, id, dismissed }) =>
        answerDismissResult(
          kind === "act"
            ? await runAtomCommand(appAtomRegistry, serverEnvironment.agendaDone, {
                environmentId,
                input: { id, done: dismissed },
              })
            : await runAtomCommand(appAtomRegistry, serverEnvironment.agendaAnswerDismiss, {
                environmentId,
                input: { id, dismissed },
              }),
          m,
        ),
    }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops the undo window timer when the screen closes
  useEffect(() => () => controller.dispose(), [controller]);
  const state = useSyncExternalStore(controller.subscribe, controller.get);
  return { state, dispatch: controller.dispatch, controller };
}

/** Keep the action on screen while the subscription removes it so the last card can still be undone. */
export function useActionDone(
  key: string,
  live: AgendaRowViewV3 | null,
  source: AgendaRow | undefined,
  next: string | null,
  advance: (target: string | null) => void,
) {
  const { state, dispatch, controller } = useAnswerDismiss("act");
  const [submitted, setSubmitted] = useState<{
    view: Extract<AgendaRowViewV3, { kind: "act" }>;
    raw: AgendaRow;
  } | null>(null);
  const held = submitted?.view.key === key ? submitted : null;
  const row = held?.raw ?? source;
  const allowed = useEnvironmentScope(
    row?.kind === "act" ? row.environmentId : null,
    AuthOrchestrationOperateScope,
  );
  const finish = useEffectEvent((completed: string, focus: string | null) => {
    if (completed === key && focus !== key) advance(focus);
    setSubmitted(null);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observe completion even when the last card leaves the live subscription
  useEffect(() => {
    let previous = controller.get();
    return controller.subscribe(() => {
      const current = controller.get();
      const prior = previous;
      previous = current;
      if (current.phase === "idle" && prior.phase !== "idle") {
        finish(prior.target.key, current.focus);
        controller.dispatch({ type: "settle" });
      }
    });
  }, [controller]);
  const active = state.phase !== "idle" && state.target.key === key ? state : null;
  const press = () => {
    if (!allowed) return;
    if (active) {
      if (active.phase === "undoable") dispatch({ type: "undo" });
      else if (active.phase === "failed") dispatch({ type: "retry" });
      return;
    }
    if (live?.kind !== "act" || !source?.available || source.kind !== "act") return;
    setSubmitted({ view: live, raw: source });
    dispatch({
      type: "dismiss",
      target: {
        key,
        environmentId: source.environmentId,
        id: source.decisionQuestions?.[0]?.id ?? source.id,
        after: null,
        next,
      },
    });
  };
  return {
    held,
    control:
      allowed && (held || (live?.kind === "act" && source?.available))
        ? {
            error: active?.phase === "failed" ? active.error : null,
            undo: active?.phase === "undoable" || active?.phase === "undoing",
            pending: state.phase === "dismissing" || state.phase === "undoing",
            press,
          }
        : null,
  };
}
