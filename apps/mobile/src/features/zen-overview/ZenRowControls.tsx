import { useAtomValue } from "@effect/atom-react";
import { buildPendingUserInputAnswers } from "@t3tools/client-runtime/state/pending-user-input";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { ZenRowItem } from "@t3tools/client-runtime/state/zen-overview";
import {
  AuthOrchestrationOperateScope,
  isWebUrl,
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

function reportFailure(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return false;
  Dialog.alert(title, String(squashAtomCommandFailure(result)));
  return true;
}

// Refusals first, the approval last, where the primary button sits.
const DECISION_ORDER: Record<ProviderApprovalDecision, number> = {
  cancel: 0,
  decline: 1,
  acceptAlways: 2,
  acceptForSession: 3,
  accept: 4,
};

/**
 * The options of one choice in a row. The tapped one spins at once and the others wait; on
 * success the row changes with the server's next list, so the spinner stays until then.
 */
function OptionButtons(props: {
  readonly options: ReadonlyArray<{ readonly key: string; readonly label: string }>;
  readonly disabled?: boolean;
  readonly onChoose: (key: string) => Promise<boolean>;
}) {
  const [pending, setPending] = useState<string | null>(null);
  const choose = async (key: string) => {
    if (pending !== null) return;
    setPending(key);
    if (!(await props.onChoose(key))) setPending(null);
  };
  return (
    <View className="flex-row flex-wrap gap-2 pt-1.5">
      {props.options.map((option, index) => (
        <Button
          key={option.key}
          size="compact"
          tone={index === props.options.length - 1 ? "primary" : "secondary"}
          label={option.label}
          loading={pending === option.key}
          disabled={props.disabled === true || (pending !== null && pending !== option.key)}
          onPress={() => void choose(option.key)}
        />
      ))}
    </View>
  );
}

function DecideControls(props: { readonly item: ZenRowItem }) {
  const gt = useGT();
  const info = props.item.infoItem!;
  const answer = useAtomCommand(serverEnvironment.answerInfoItem, {
    label: "info item answer",
    reportFailure: false,
  });
  return (
    <OptionButtons
      options={(props.item.options ?? []).map((option) => ({ key: option, label: option }))}
      onChoose={async (option) => {
        const result = await answer({
          environmentId: info.environmentId,
          input: { itemId: info.itemId, option },
        });
        return !reportFailure(gt`Could not send the answer`, result);
      }}
    />
  );
}

function ActControls(props: { readonly item: ZenRowItem }) {
  const gt = useGT();
  const info = props.item.infoItem!;
  const done = useAtomCommand(serverEnvironment.markInfoItemsDone, {
    label: "info item done",
    reportFailure: false,
  });
  const [pending, setPending] = useState(false);
  const markDone = async () => {
    if (pending) return;
    setPending(true);
    const result = await done({
      environmentId: info.environmentId,
      input: { itemIds: [info.itemId] },
    });
    if (reportFailure(gt`Could not mark it done`, result)) setPending(false);
  };
  const url = props.item.url;
  // The session ends a phone step once the user has acted, so it has no Done; one the session
  // never ends can still be dismissed from its menu.
  if (props.item.step === "phone") {
    return (
      <View className="flex-row flex-wrap items-center gap-2 pt-1.5">
        {url === undefined || !isWebUrl(url) ? null : (
          <Button
            size="compact"
            tone="primary"
            icon="iphone"
            label={gt({ context: "verb, opens the page where the user acts" })`Open`}
            onPress={() => void tryOpenExternalUrl(url)}
          />
        )}
        <Menu
          title={gt`Phone step`}
          actions={[
            {
              id: "dismiss",
              title: gt({ context: "verb, removes a phone step from the list" })`Dismiss`,
              attributes: { disabled: pending },
            },
          ]}
          onPressAction={({ nativeEvent }) => {
            if (nativeEvent.event === "dismiss") void markDone();
          }}
        >
          <View
            accessible
            accessibilityRole="button"
            accessibilityLabel={gt`More actions`}
            className="min-h-[36px] min-w-[36px] items-center justify-center rounded-md"
          >
            <SymbolView name="ellipsis" size={18} tintColorClassName="accent-icon-muted" />
          </View>
        </Menu>
      </View>
    );
  }
  return (
    <View className="flex-row flex-wrap gap-2 pt-1.5">
      {url === undefined || !isWebUrl(url) ? null : (
        <Button
          size="compact"
          tone="secondary"
          icon="arrow.up.right"
          label={gt({ context: "verb, opens the page where the user acts" })`Open`}
          onPress={() => void tryOpenExternalUrl(url)}
        />
      )}
      <Button
        size="compact"
        tone="primary"
        label={gt({ context: "verb, marks an action as done" })`Done`}
        loading={pending}
        onPress={() => void markDone()}
      />
    </View>
  );
}

/** A sign-in that closed unanswered: ask the session for it again, or let it go. */
function LapsedSecretControls(props: { readonly item: ZenRowItem }) {
  const gt = useGT();
  const info = props.item.infoItem!;
  const canAct = useEnvironmentScope(info.environmentId, AuthOrchestrationOperateScope);
  const retry = useAtomCommand(serverEnvironment.retryInfoSecret, {
    label: "info item retry sign-in",
    reportFailure: false,
  });
  const done = useAtomCommand(serverEnvironment.markInfoItemsDone, {
    label: "info item dismiss",
    reportFailure: false,
  });
  return (
    <OptionButtons
      disabled={!canAct}
      options={[
        {
          key: "dismiss",
          label: gt({ context: "verb, removes a lapsed sign-in" })`Dismiss`,
        },
        {
          key: "retry",
          label: gt({ context: "verb, asks the session for a lapsed sign-in again" })`Retry`,
        },
      ]}
      onChoose={async (key) => {
        const result =
          key === "retry"
            ? await retry({ environmentId: info.environmentId, input: { itemId: info.itemId } })
            : await done({ environmentId: info.environmentId, input: { itemIds: [info.itemId] } });
        return !reportFailure(
          key === "retry" ? gt`Could not ask for the sign-in again` : gt`Could not dismiss it`,
          result,
        );
      }}
    />
  );
}

function ApprovalControls(props: { readonly item: ZenRowItem; readonly thread: ScopedThreadRef }) {
  const gt = useGT();
  const requests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(props.thread));
  const canRespond = useEnvironmentScope(props.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const approval =
    requests?.approvals.find((candidate) => candidate.requestId === props.item.requestId) ??
    requests?.approvals[0];
  // The thread's detail is still loading: nothing to decide on yet.
  if (approval === undefined) return null;
  const options: ReadonlyArray<ProviderApprovalOption> = [
    ...(approval.options ?? [
      {
        decision: "decline",
        label: gt({ context: "verb, rejects the approval request" })`Decline`,
      },
      { decision: "accept", label: gt`Allow once` },
    ]),
  ].sort((left, right) => DECISION_ORDER[left.decision] - DECISION_ORDER[right.decision]);
  return (
    <View className="gap-1.5">
      {approval.detail ? (
        <View className="mt-1.5 rounded-lg bg-subtle px-2.5 py-1.5">
          <Text
            textRole="label"
            numberOfLines={2}
            ellipsizeMode="middle"
            className="font-mono text-foreground"
          >
            {approval.detail}
          </Text>
        </View>
      ) : null}
      <OptionButtons
        options={options.map((option) => ({ key: option.decision, label: option.label }))}
        disabled={!canRespond || approval.responseCapability !== "live"}
        onChoose={async (decision) => {
          const result = await respond({
            environmentId: props.thread.environmentId,
            input: {
              threadId: props.thread.threadId,
              requestId: approval.requestId,
              decision: decision as ProviderApprovalDecision,
            },
          });
          return !reportFailure(gt`Failed to submit approval decision.`, result);
        }}
      />
    </View>
  );
}

/** A question answered with one tap: a single question that offers a single choice. */
function QuestionControls(props: { readonly item: ZenRowItem; readonly thread: ScopedThreadRef }) {
  const gt = useGT();
  const requests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(props.thread));
  const canRespond = useEnvironmentScope(props.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const request =
    requests?.userInputs.find((candidate) => candidate.requestId === props.item.requestId) ??
    requests?.userInputs[0];
  const question = request?.questions.length === 1 ? request.questions[0] : undefined;
  // Anything more than one choice (several questions, free text, several picks) is answered in
  // the thread, which a tap on the row opens.
  if (
    request === undefined ||
    question === undefined ||
    question.multiSelect === true ||
    question.options.length === 0 ||
    request.responseMode === "message"
  ) {
    return null;
  }
  return (
    <OptionButtons
      options={question.options.map((option) => ({
        key: option.value ?? option.label,
        label: option.label,
      }))}
      disabled={!canRespond || request.responseCapability !== "live"}
      onChoose={async (value) => {
        const answers = buildPendingUserInputAnswers(request.questions, {
          [question.id]: { selectedOptionValues: [value] },
        });
        if (answers === null) return false;
        const result = await respond({
          environmentId: props.thread.environmentId,
          input: { threadId: props.thread.threadId, requestId: request.requestId, answers },
        });
        return !reportFailure(gt`Could not send the answer`, result);
      }}
    />
  );
}

/** What a row's open item lets the user do in place; live sign-ins open the session instead. */
export function ZenRowControls(props: {
  readonly item: ZenRowItem;
  readonly thread: ScopedThreadRef;
}) {
  const { item } = props;
  if (!item.open) return null;
  switch (item.type) {
    case "decide":
      return item.infoItem === undefined ? null : <DecideControls item={item} />;
    case "act":
      return item.infoItem === undefined ? null : <ActControls item={item} />;
    case "approval":
      return <ApprovalControls item={item} thread={props.thread} />;
    case "question":
      return <QuestionControls item={item} thread={props.thread} />;
    case "secret":
      return item.infoItem === undefined ? null : <LapsedSecretControls item={item} />;
    default:
      return null;
  }
}
