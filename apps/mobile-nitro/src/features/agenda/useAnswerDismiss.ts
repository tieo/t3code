import {
  answerDismissResult,
  createAnswerDismissController,
  type AnswerDismissController,
} from "@t3tools/client-runtime/state/agenda-answer-dismiss";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useEffect, useState, useSyncExternalStore } from "react";

import { m } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";

/** The Agenda's answer dismiss state, alive as long as the screen. */
export function useAnswerDismiss() {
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
  useEffect(() => () => controller.dispose(), [controller]);
  const state = useSyncExternalStore(controller.subscribe, controller.get);
  return { state, dispatch: controller.dispatch };
}
