import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  squashCause,
  errorDisplayMessage,
  thrownErrorMessage,
} from "@t3tools/client-runtime/errors";
import * as Cause from "effect/Cause";
import { mSource, msg } from "gt-react-native";
import type { MessageResolver } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { installAgendaServerActions } from "./agendaServerActions";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OpenItemId } from "@t3tools/contracts/orchestratorMcp";

/** The failure of a settled command in the server's own words. */
export function agendaFailureWords(cause: Cause.Cause<unknown>, m: MessageResolver = mSource) {
  const error = squashCause(cause);
  return errorDisplayMessage(error, m) ?? thrownErrorMessage(error, m) ?? m(msg("Try again."));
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
