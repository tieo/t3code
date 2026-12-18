import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { EnvironmentId, OpenItemId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { mSource } from "gt-react-native";
import type { MessageResolver } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { installAgendaServerActions } from "./agendaServerActions";

/** The failure of a settled command in the server's own words. */
export function agendaFailureWords(cause: Cause.Cause<unknown>, m: MessageResolver = mSource) {
  const error = Cause.squash(cause);
  return errorDisplayMessage(error, m) ?? (error instanceof Error ? error.message : String(error));
}

installAgendaServerActions({
  async startRequestThread({ environmentId, itemId }) {
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.agendaStartRequestThread,
      {
        environmentId: EnvironmentId.make(environmentId),
        input: { itemId: OpenItemId.make(itemId) },
      },
    );
    if (result._tag !== "Success") throw new Error(agendaFailureWords(result.cause));
    return result.value.threadId;
  },
  async retryDecisionMock({ environmentId, itemId, questionId, optionId }) {
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.agendaRetryDecisionMock,
      {
        environmentId: EnvironmentId.make(environmentId),
        input: { itemId, questionId, optionId },
      },
    );
    if (result._tag !== "Success") throw new Error(agendaFailureWords(result.cause));
    // A mock still missing keeps the source's reason on screen as the retry's failure.
    if ("missing" in result.value.mock) throw new Error(result.value.mock.reason);
  },
});
