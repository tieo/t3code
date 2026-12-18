import {
  answerDismissResult,
  createAnswerDismissController,
  type AnswerDismissController,
} from "@t3tools/client-runtime/state/agenda-answer-dismiss";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useEffect, useState, useSyncExternalStore } from "react";
import { useMessages } from "gt-react-native";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";

/** The Agenda's answer dismiss state, alive as long as the screen. */
export function useAnswerDismiss() {
  const m = useMessages();
  const [controller] = useState<AnswerDismissController>(() =>
    createAnswerDismissController({
      send: async ({ environmentId, id, dismissed }) =>
        answerDismissResult(
          await runAtomCommand(appAtomRegistry, serverEnvironment.agendaAnswerDismiss, {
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
  return { state, dispatch: controller.dispatch };
}
