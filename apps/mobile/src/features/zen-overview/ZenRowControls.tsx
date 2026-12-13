import type { useZenColors } from "./ZenStyle";
import { zenReading } from "./zenReading";
import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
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
import { createContext, useContext, useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

function reportFailure(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure") return "sent" as const;
  if (isAtomCommandInterrupted(result)) return "unconfirmed" as const;
  Dialog.alert(title, String(squashAtomCommandFailure(result)));
  return isAtomCommandOutcomeUnknown(result) ? ("unconfirmed" as const) : ("failed" as const);
}

// Refusals first, the approval last, where the primary button sits.
const DECISION_ORDER: Record<ProviderApprovalDecision, number> = {
  cancel: 0,
  decline: 1,
  acceptAlways: 2,
  acceptForSession: 3,
  accept: 4,
};

export const ZenPauseContext = createContext<(() => void) | null>(null);

export const ZenReviewContext = createContext<{
  colors: ReturnType<typeof useZenColors>;
  reviewing: boolean;
  footer: boolean;
  reply?: string;
  recording?: boolean;
  onReview: (key: string | null) => void;
} | null>(null);

export function useZenDelivery(topic: string) {
  return useSyncExternalStore(zenReading.subscribe, () => zenReading.snapshot().delivery?.[topic]);
}

// A send can outlive its reader or also be visible in the thread's pinned controls.
const sending = new Set<string>();
const listeners = new Set<() => void>();
function subscribeSending(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
async function submitAnswer(topic: string, send: () => Promise<void>) {
  if (sending.has(topic)) return;
  sending.add(topic);
  for (const listener of listeners) listener();
  try {
    await send();
  } finally {
    sending.delete(topic);
    for (const listener of listeners) listener();
  }
}

function useSubmission(topic: string) {
  const pending = useSyncExternalStore(subscribeSending, () => sending.has(topic));
  return { pending, submit: (send: () => Promise<void>) => submitAnswer(topic, send) };
}

function OptionButtons(props: {
  readonly options: ReadonlyArray<{ readonly key: string; readonly label: string }>;
  readonly disabled?: boolean;
  readonly topic: string;
  readonly onChoose: (key: string) => Promise<ReturnType<typeof reportFailure>>;
}) {
  const gt = useGT();
  const selected = useSyncExternalStore(zenReading.subscribe, zenReading.snapshot).choices[
    props.topic
  ];
  const review = useContext(ZenReviewContext);
  const retry = useZenDelivery(props.topic);
  const colors = review?.colors;
  const pause = useContext(ZenPauseContext);
  const setSelected = (value: string | null) => {
    pause?.();
    zenReading.choose(props.topic, value);
  };
  const { pending, submit } = useSubmission(props.topic);
  const choose = (key: string) =>
    submit(async () => {
      const outcome = await props.onChoose(key);
      zenReading.recordDelivery(props.topic, key, outcome);
    });
  const choice = review?.reply?.trim()
    ? { key: review.reply, label: review.reply }
    : props.options.find((option) => option.key === selected);
  if (review?.footer) {
    const disabled = !choice || review.recording || props.disabled === true || pending;
    return (
      <Pressable
        accessibilityRole="button"
        disabled={disabled}
        accessibilityState={{ busy: pending, disabled }}
        onPress={() => {
          if (choice) {
            if (review.reviewing) void choose(choice.key);
            else review.onReview(choice.key);
          }
        }}
        className="min-h-12 flex-1 items-center justify-center rounded-xl px-3 active:opacity-70"
        style={{ backgroundColor: review.colors.mint, opacity: disabled ? 0.4 : 1 }}
      >
        <Text
          textRole="body"
          className="text-center font-t3-medium"
          style={{ color: review.colors.primaryText }}
        >
          {pending
            ? gt`Sending…`
            : !review.reviewing
              ? gt`Review answer`
              : retry?.option === selected
                ? gt`Retry`
                : gt`Send answer`}
        </Text>
      </Pressable>
    );
  }
  if (review?.reviewing && choice)
    return (
      <View className="gap-3 rounded-2xl p-4" style={{ backgroundColor: review.colors.panel }}>
        <Text selectable textRole="headline" style={{ color: review.colors.ink }}>
          {choice.label}
        </Text>
      </View>
    );
  return (
    <View className="gap-2 pt-1.5">
      {props.options.map((option) => {
        const checked = selected === option.key;
        const disabled =
          props.disabled === true || pending || !!review?.reply?.trim() || !!review?.recording;
        return (
          <Pressable
            key={option.key}
            accessibilityRole="radio"
            accessibilityState={{ checked, disabled }}
            disabled={disabled}
            style={
              colors
                ? {
                    backgroundColor: checked ? colors.selected : colors.panel,
                    borderColor: checked ? colors.mint : "transparent",
                  }
                : undefined
            }
            onPress={() => setSelected(checked ? null : option.key)}
            className={
              checked
                ? "min-h-14 flex-row items-center gap-3 rounded-2xl border border-primary bg-subtle px-4 py-3"
                : "min-h-14 flex-row items-center gap-3 rounded-2xl border border-border px-4 py-3 active:bg-subtle"
            }
          >
            <SymbolView
              name={checked ? "circle.inset.filled" : "circle"}
              size={20}
              tintColor={colors ? (checked ? colors.mint : colors.muted) : undefined}
              tintColorClassName={
                colors ? undefined : checked ? "accent-primary-text" : "accent-icon-muted"
              }
            />
            <Text
              textRole="body"
              style={
                colors
                  ? { color: disabled ? colors.muted : checked ? colors.mint : colors.ink }
                  : undefined
              }
              className={disabled ? "flex-1 text-foreground-muted" : "flex-1"}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
      {!review && selected !== undefined && choice ? (
        <Button
          fullWidth
          label={gt`Send answer`}
          loading={pending}
          disabled={props.disabled === true || pending}
          tone="primary"
          onPress={() => void choose(selected)}
        />
      ) : null}
    </View>
  );
}

function DecideControls(props: { readonly item: ZenRowItem }) {
  const gt = useGT();
  const info = props.item.infoItem!;
  const review = useContext(ZenReviewContext);
  const answer = useAtomCommand(serverEnvironment.answerInfoItem, {
    label: "info item answer",
    reportFailure: false,
  });
  return (
    <OptionButtons
      topic={props.item.key}
      options={(props.item.options ?? []).map((option) => ({ key: option, label: option }))}
      onChoose={async (option) => {
        const result = await answer({
          environmentId: info.environmentId,
          input: {
            itemId: info.itemId,
            ...(review?.reply?.trim() ? { reply: option } : { option }),
          },
        });
        return reportFailure(gt`Could not send the answer`, result);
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
  const { pending, submit } = useSubmission(props.item.key);
  const markDone = () =>
    submit(async () => {
      const result = await done({
        environmentId: info.environmentId,
        input: { itemIds: [info.itemId] },
      });
      reportFailure(gt`Could not mark it done`, result);
    });
  const url = props.item.url;
  const phone = props.item.step === "phone";
  const canOpen = url !== undefined && isWebUrl(url);
  return (
    <View className="flex-row flex-wrap items-center gap-2">
      {canOpen ? (
        <Button
          tone="primary"
          icon={phone ? "iphone" : "arrow.up.right"}
          label={gt({ context: "verb, opens the page where the user acts" })`Open`}
          onPress={() => void tryOpenExternalUrl(url)}
        />
      ) : null}
      {phone || canOpen ? (
        <Menu
          title={phone ? gt`Phone step` : gt`More actions`}
          actions={[
            {
              id: "dismiss",
              title: phone
                ? gt({ context: "verb, removes a phone step from the list" })`Dismiss`
                : gt({ context: "verb, marks an action as done" })`Done`,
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
      ) : (
        <Button
          tone="primary"
          label={gt({ context: "verb, marks an action as done" })`Done`}
          loading={pending}
          onPress={() => void markDone()}
        />
      )}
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
      topic={props.item.key}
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
        return reportFailure(
          key === "retry" ? gt`Could not ask for the sign-in again` : gt`Could not dismiss it`,
          result,
        );
      }}
    />
  );
}

/**
 * An approval's command and its choices, read from the thread's shell, so a list of waiting
 * sessions opens no thread's detail.
 */
function ApprovalControls(props: { readonly item: ZenRowItem; readonly thread: ScopedThreadRef }) {
  const gt = useGT();
  const canRespond = useEnvironmentScope(props.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const { requestId, inlineAnswer: answer } = props.item;
  // An older server sends no inline answer: the row opens the session instead.
  if (requestId === undefined || answer?.kind !== "approval") return null;
  const options: ReadonlyArray<ProviderApprovalOption> = [
    ...(answer.options ?? [
      {
        decision: "decline",
        label: gt({ context: "verb, rejects the approval request" })`Decline`,
      },
      { decision: "accept", label: gt`Allow once` },
    ]),
  ].sort((left, right) => DECISION_ORDER[left.decision] - DECISION_ORDER[right.decision]);
  return (
    <OptionButtons
      topic={props.item.key}
      options={options.map((option) => ({ key: option.decision, label: option.label }))}
      disabled={!canRespond || !answer.live}
      onChoose={async (decision) => {
        const result = await respond({
          environmentId: props.thread.environmentId,
          input: {
            threadId: props.thread.threadId,
            requestId,
            decision: decision as ProviderApprovalDecision,
          },
        });
        return reportFailure(gt`Failed to submit approval decision.`, result);
      }}
    />
  );
}

/**
 * A question answered with one tap, read from the thread's shell: the server sends an inline
 * answer only for a single question with a single pick. Any other opens in the thread.
 */
function QuestionControls(props: { readonly item: ZenRowItem; readonly thread: ScopedThreadRef }) {
  const gt = useGT();
  const canRespond = useEnvironmentScope(props.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const { requestId, inlineAnswer: answer } = props.item;
  if (requestId === undefined || answer?.kind !== "pick") return null;
  return (
    <OptionButtons
      topic={props.item.key}
      options={answer.options.map((option) => ({
        key: option.value ?? option.label,
        label: option.label,
      }))}
      disabled={!canRespond || !answer.live}
      onChoose={async (value) => {
        const result = await respond({
          environmentId: props.thread.environmentId,
          input: {
            threadId: props.thread.threadId,
            requestId,
            answers: { [answer.questionId]: value },
          },
        });
        return reportFailure(gt`Could not send the answer`, result);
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
