import {
  answerDismissResult,
  createAnswerDismissController,
  type AnswerDismissController,
} from "@t3tools/client-runtime/state/agenda-answer-dismiss";
import { serverEnvironment } from "~/state/server";
import { useMessages } from "gt-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { useAtomCommand } from "~/state/use-atom-command";

/** The Agenda's answer dismiss state, alive as long as the panel. */
export function useAnswerDismiss() {
  const m = useMessages();
  const dismiss = useAtomCommand(serverEnvironment.agendaAnswerDismiss);
  const [controller] = useState<AnswerDismissController>(() =>
    createAnswerDismissController({
      send: async ({ environmentId, id, dismissed }) =>
        answerDismissResult(await dismiss({ environmentId, input: { id, dismissed } }), m),
    }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops the undo window timer when the panel closes; the registry behind the command never changes
  useEffect(() => () => controller.dispose(), [controller]);
  const state = useSyncExternalStore(controller.subscribe, controller.get);
  return { state, dispatch: controller.dispatch };
}
