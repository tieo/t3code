import { useAtomValue } from "@effect/atom-react";
import { seenDwellMs } from "@t3tools/client-runtime/state/info-items";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ZenOverviewRow, ZenRowItem } from "@t3tools/client-runtime/state/zen-overview";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  isWebUrl,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { msg } from "gt-i18n";
import { createContext, useContext, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { openUrl } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import {
  respondingRequestsAtom,
  respondToApproval,
  selectUserInputOption,
  submitUserInput,
} from "../../state/threadRequests.ts";
import { environmentThreadDetails, projectAtomOrNone } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { appearanceTypographyAtom } from "../../ui/fonts.ts";
import { Icon } from "../../ui/Icon.tsx";
import { EllipsisMenu } from "../settings/EllipsisMenu.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { METER_WIDTH, useSeenDwell } from "./seenTracker.ts";
import {
  formatAge,
  formatAt,
  isUnreadResult,
  minutesSince,
  TICK_ICON,
  TYPE_ICON,
  typeLabel,
} from "./zenPresentation.ts";
import { machineLabelsAtom, markSeen, pendingAnswersAtom } from "./zenState.ts";

/** What a row does outside itself: open its session, open an eta's history, keep a seen result. */
export interface ZenRowActions {
  readonly openThread: (row: ZenOverviewRow) => void;
  readonly openEtaHistory: (row: ZenOverviewRow, item: ZenRowItem) => void;
  readonly keepSeen: (rowKey: string) => void;
}

export const ZenRowActionsContext = createContext<ZenRowActions>({
  openThread: () => {},
  openEtaHistory: () => {},
  keepSeen: () => {},
});

const OWED_WARN_MINUTES = 24 * 60;

/** The time now, moving each minute: enough for ages and "today or not" clock times. */
function useMinuteNow(): number {
  return useSecondClock(true, (ms) => Math.floor(ms / 60_000) * 60_000);
}

function Tick(props: { readonly tick: ZenRowItem["tick"] }) {
  const theme = useTheme();
  if (props.tick === null) return null;
  return (
    <Icon
      name={TICK_ICON[props.tick]}
      size={14}
      color={
        props.tick === "seen" || props.tick === "answered"
          ? theme.primary
          : props.tick === "done"
            ? theme.done
            : theme.iconMuted
      }
    />
  );
}

function CellText(props: {
  readonly text: string;
  readonly color: string;
  readonly bold?: boolean;
}) {
  return (
    <Text
      fontSize={12}
      color={props.color}
      numberOfLines={1}
      {...(props.bold === true ? { fontWeight: "bold" as const } : {})}
    >
      {props.text}
    </Text>
  );
}

const CELL_LAYOUT = { flexDirection: "row", alignItems: "center", gap: 4 } as const;

/** The one state the row knows, strongest first, as the mock's scell draws it. */
function StateCell(props: { readonly row: ZenOverviewRow }) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useLocale();
  const now = useMinuteNow();
  const actions = useContext(ZenRowActionsContext);
  const { row } = props;
  const top = row.top;
  if (top === null) {
    const { activity } = row;
    if (activity.kind === "working") {
      return (
        <View layout={CELL_LAYOUT}>
          <Icon name="circle.dashed" size={13} color={theme.working} />
          <CellText
            color={theme.working}
            text={
              activity.since === null
                ? m(msg({ context: "Zen overview row: a turn is at work" })`Working`)
                : m(
                    msg({
                      context: "Zen overview row: a turn at work, for how long",
                    })`Working ${{ age: formatAge(minutesSince(activity.since, now), m) }}`,
                  )
            }
          />
        </View>
      );
    }
    if (activity.kind === "waiting") {
      return (
        <View layout={CELL_LAYOUT}>
          <Icon name="circle.dashed.inset.filled" size={13} color={theme.iconMuted} />
          <CellText
            color={theme.muted}
            text={m(
              msg({
                context: "Zen overview row: a reply not read yet, for how long",
              })`Waiting ${{ age: formatAge(minutesSince(activity.since, now), m) }}`,
            )}
          />
        </View>
      );
    }
    return activity.since === null ? null : (
      <CellText color={theme.secondary} text={formatAt(activity.since, now, locale)} />
    );
  }
  if (top.open) {
    return (
      <View layout={CELL_LAYOUT}>
        <Icon name={TYPE_ICON[top.type]} size={13} color={theme.warningForeground} />
        <CellText
          color={theme.warningForeground}
          text={
            top.type === "secret" && top.infoItem !== undefined
              ? m(
                  msg({
                    context:
                      "Zen overview row: a sign-in request closed before the user answered it",
                  })`Sign-in lapsed`,
                )
              : typeLabel(top.type, m)
          }
        />
        <Tick tick={top.tick} />
      </View>
    );
  }
  if (top.type === "result" || top.type === "failure") {
    if (isUnreadResult(top)) {
      const color = top.type === "failure" ? theme.danger : theme.done;
      return (
        <View layout={CELL_LAYOUT}>
          <Icon name={TYPE_ICON[top.type]} size={13} color={color} />
          <CellText color={color} text={typeLabel(top.type, m)} />
          <Tick tick={top.tick} />
        </View>
      );
    }
    return (
      <View layout={CELL_LAYOUT}>
        <Tick tick={top.tick} />
        <CellText color={theme.secondary} text={formatAt(top.at, now, locale)} />
      </View>
    );
  }
  if (top.eta !== undefined) {
    const overdue = top.overdueMinutes !== undefined;
    const color = overdue
      ? theme.warningForeground
      : top.etaKind === "known"
        ? theme.foreground
        : theme.muted;
    return (
      <Pressable
        onPress={() => actions.openEtaHistory(row, top)}
        layout={{
          ...CELL_LAYOUT,
          paddingLeft: 6,
          paddingRight: 6,
          paddingTop: 3,
          paddingBottom: 3,
        }}
        style={{ background: theme.subtle, cornerRadius: 6 }}
      >
        <Icon
          name={
            overdue ? "clock.badge.exclamationmark" : top.type === "owed" ? "checklist" : "clock"
          }
          size={13}
          color={color}
        />
        <CellText
          color={color}
          text={formatEtaText(top.eta, top.etaKind ?? "estimate", now, locale)}
        />
        {overdue ? (
          <CellText
            color={theme.warningForeground}
            bold
            text={m(
              msg({
                context: "Zen overview row: minutes past the eta, very short",
              })`+${{ late: formatAge(top.overdueMinutes ?? 0, m) }}`,
            )}
          />
        ) : null}
      </Pressable>
    );
  }
  if (top.type === "owed") {
    const warn = (top.owedMinutes ?? 0) >= OWED_WARN_MINUTES || top.stale === true;
    const color = warn ? theme.warningForeground : theme.muted;
    return (
      <View layout={CELL_LAYOUT}>
        <Icon name="quote.opening" size={13} color={color} />
        <CellText
          color={color}
          text={m(
            msg({
              context: "Zen overview row: the agent owes an answer since this long",
            })`Owed ${{ age: formatAge(top.owedMinutes ?? 0, m) }}`,
          )}
        />
      </View>
    );
  }
  return <CellText color={theme.secondary} text={formatAt(top.at, now, locale)} />;
}

function formatEtaText(eta: string, etaKind: "known" | "estimate", now: number, locale: string) {
  const text = formatAt(eta, now, locale);
  return etaKind === "estimate" ? `~${text}` : text;
}

function useOperate(environmentId: EnvironmentId) {
  return useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
}

/** A decision's options: the tapped one spins at once, the others wait for the answer to land. */
export function DecideControls(props: { readonly item: ZenRowItem }) {
  const m = useMessages();
  const info = props.item.infoItem!;
  const canOperate = useOperate(info.environmentId);
  const theme = useTheme();
  const pendingAnswer = useAtomValue(pendingAnswersAtom, (pending) => pending.get(info.itemId));
  if (info.answer !== undefined) {
    return (
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="checkmark" size={13} color={theme.done} />
        <Text fontSize={13} color={theme.secondary} numberOfLines={1} layout={{ flex: 1 }}>
          {info.answer}
        </Text>
      </View>
    );
  }
  const answer = (option: string) => {
    const set = (next: (map: Map<typeof info.itemId, string>) => void) => {
      const map = new Map(appAtomRegistry.get(pendingAnswersAtom));
      next(map);
      appAtomRegistry.set(pendingAnswersAtom, map);
    };
    set((map) => map.set(info.itemId, option));
    void runAtomCommand(appAtomRegistry, serverEnvironment.answerInfoItem, {
      environmentId: info.environmentId,
      input: { itemId: info.itemId, option },
    }).then((result) => {
      if (result._tag === "Failure") {
        set((map) => map.delete(info.itemId));
        void showAlert(m(msg("Could not send the answer")), "");
      }
    });
  };
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {(props.item.options ?? []).map((option, index) =>
        pendingAnswer === option ? (
          <View
            key={option}
            layout={{ height: 40, paddingLeft: 20, paddingRight: 20, justifyContent: "center" }}
          >
            <ActivityIndicator layout={{ width: 20, height: 20 }} />
          </View>
        ) : (
          <Button
            key={option}
            compact
            label={option}
            tone={index === 0 ? "primary" : "secondary"}
            disabled={!canOperate || pendingAnswer !== undefined}
            onPress={() => answer(option)}
          />
        ),
      )}
    </View>
  );
}

/** An action: its page when it names one, and Done once the user did it. */
export function ActControls(props: { readonly item: ZenRowItem }) {
  const m = useMessages();
  const info = props.item.infoItem!;
  const canOperate = useOperate(info.environmentId);
  const [doneSent, setDoneSent] = useState(false);
  const url = props.item.url;
  const markDone = (failure: string) => {
    setDoneSent(true);
    void runAtomCommand(appAtomRegistry, serverEnvironment.markInfoItemsDone, {
      environmentId: info.environmentId,
      input: { itemIds: [info.itemId] },
    }).then((result) => {
      if (result._tag === "Failure") {
        setDoneSent(false);
        void showAlert(failure, "");
      }
    });
  };
  // The session ends a phone step once the user has acted, so it has no Done; one the session
  // never ends can still be dismissed from its menu.
  if (props.item.step === "phone") {
    return (
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        {url === undefined || !isWebUrl(url) ? null : (
          <Button
            compact
            tone="primary"
            icon="iphone"
            label={m(msg({ context: "button, opens the page where the user acts" })`Open`)}
            onPress={() => openUrl(url)}
          />
        )}
        <EllipsisMenu
          accessibilityTitle={m(msg("More actions"))}
          disabled={!canOperate || doneSent}
          items={[
            {
              id: "dismiss",
              title: m(msg({ context: "verb, removes a phone step from the list" })`Dismiss`),
              systemImage: "xmark",
            },
          ]}
          onSelect={(id) => {
            if (id === "dismiss") markDone(m(msg("Could not dismiss it")));
          }}
        />
      </View>
    );
  }
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {url === undefined || !isWebUrl(url) ? null : (
        <Button
          compact
          icon="arrow.up.right"
          label={m(msg({ context: "button, opens the page where the user acts" })`Open`)}
          onPress={() => openUrl(url)}
        />
      )}
      <Button
        compact
        tone="primary"
        icon="checkmark"
        label={m(msg({ context: "button, marks an action the user did as done" })`Done`)}
        disabled={!canOperate || doneSent}
        onPress={() => markDone(m(msg("Could not mark it done")))}
      />
    </View>
  );
}

/** A sign-in that closed unanswered: ask the session for it again, or let it go. */
function LapsedSecretControls(props: { readonly item: ZenRowItem }) {
  const m = useMessages();
  const info = props.item.infoItem!;
  const canOperate = useOperate(info.environmentId);
  const [sent, setSent] = useState<"retry" | "dismiss" | null>(null);
  const run = (which: "retry" | "dismiss") => {
    setSent(which);
    const request =
      which === "retry"
        ? runAtomCommand(appAtomRegistry, serverEnvironment.retryInfoSecret, {
            environmentId: info.environmentId,
            input: { itemId: info.itemId },
          })
        : runAtomCommand(appAtomRegistry, serverEnvironment.markInfoItemsDone, {
            environmentId: info.environmentId,
            input: { itemIds: [info.itemId] },
          });
    void request.then((result) => {
      if (result._tag === "Failure") {
        setSent(null);
        void showAlert(
          which === "retry"
            ? m(msg("Could not ask for the sign-in again"))
            : m(msg("Could not dismiss it")),
          "",
        );
      }
    });
  };
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      <Button
        compact
        label={m(msg({ context: "verb, removes a lapsed sign-in" })`Dismiss`)}
        disabled={!canOperate || sent !== null}
        onPress={() => run("dismiss")}
      />
      <Button
        compact
        tone="primary"
        icon="arrow.clockwise"
        label={m(msg({ context: "verb, asks the session for a lapsed sign-in again" })`Retry`)}
        disabled={!canOperate || sent !== null}
        onPress={() => run("retry")}
      />
    </View>
  );
}

/** A sign-in: the step happens on the phone, in the session that asks for it. */
function SecretControls(props: { readonly row: ZenOverviewRow }) {
  const m = useMessages();
  const actions = useContext(ZenRowActionsContext);
  return (
    <View layout={{ flexDirection: "row" }}>
      <Button
        compact
        tone="primary"
        icon="iphone"
        label={m(msg({ context: "button, opens the session where the user signs in" })`Open`)}
        onPress={() => actions.openThread(props.row)}
      />
    </View>
  );
}

/** An approval through the thread's own approval path: what it runs and the provider's choices. */
function ApprovalControls(props: { readonly thread: ScopedThreadRef; readonly item: ZenRowItem }) {
  const theme = useTheme();
  const m = useMessages();
  const typography = useAtomValue(appearanceTypographyAtom);
  const canOperate = useOperate(props.thread.environmentId);
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(props.thread));
  const responding = useAtomValue(respondingRequestsAtom);
  const approval =
    pending?.approvals.find((entry) => entry.requestId === props.item.requestId) ??
    pending?.approvals[0];
  if (approval === undefined) return null;
  const options = approval.options ?? [
    {
      decision: "decline" as const,
      label: m(msg({ context: "verb, rejects the approval request" })`Decline`),
    },
    { decision: "accept" as const, label: m(msg("Allow once")) },
  ];
  const disabled =
    !canOperate ||
    approval.responseCapability !== "live" ||
    responding[approval.requestId] === true;
  return (
    <View layout={{ gap: 8 }}>
      {approval.detail ? (
        <View
          layout={{ paddingLeft: 8, paddingRight: 8, paddingTop: 5, paddingBottom: 5 }}
          style={{ background: theme.codeBackground, cornerRadius: 6 }}
        >
          <Text
            fontSize={12}
            color={theme.foreground}
            numberOfLines={3}
            {...(typography.monoFont === undefined ? {} : { font: typography.monoFont })}
          >
            {approval.detail}
          </Text>
        </View>
      ) : null}
      <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {options.map((option) => (
          <Button
            key={option.decision}
            compact
            label={option.label}
            tone={
              option.decision === "accept"
                ? "primary"
                : option.decision === "decline"
                  ? "danger"
                  : "secondary"
            }
            disabled={disabled}
            onPress={() =>
              void respondToApproval(props.thread, approval.requestId, option.decision)
            }
          />
        ))}
      </View>
    </View>
  );
}

/**
 * A question with one single-choice question answers in place through the thread's own path;
 * anything more opens the session, where the full card is.
 */
function QuestionControls(props: { readonly row: ZenOverviewRow; readonly item: ZenRowItem }) {
  const m = useMessages();
  const actions = useContext(ZenRowActionsContext);
  const thread = props.row.thread;
  const canOperate = useOperate(thread.environmentId);
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(thread));
  const responding = useAtomValue(respondingRequestsAtom);
  const [picked, setPicked] = useState<string | null>(null);
  const request =
    pending?.userInputs.find((entry) => entry.requestId === props.item.requestId) ??
    pending?.userInputs[0];
  const question = request?.questions.length === 1 ? request.questions[0] : undefined;
  if (request === undefined || question === undefined || question.multiSelect) {
    return (
      <View layout={{ flexDirection: "row" }}>
        <Button
          compact
          tone="primary"
          icon="arrow.up.right"
          label={m(msg({ context: "button, opens the session to answer its question" })`Answer`)}
          onPress={() => actions.openThread(props.row)}
        />
      </View>
    );
  }
  const busy = responding[request.requestId] === true;
  const disabled = !canOperate || request.responseCapability === "not_resumable" || busy;
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {question.options.map((option, index) => {
        const value = option.value ?? option.label.trim();
        return picked === value && busy ? (
          <View
            key={value}
            layout={{ height: 40, paddingLeft: 20, paddingRight: 20, justifyContent: "center" }}
          >
            <ActivityIndicator layout={{ width: 20, height: 20 }} />
          </View>
        ) : (
          <Button
            key={value}
            compact
            label={option.label}
            tone={index === 0 ? "primary" : "secondary"}
            disabled={disabled}
            onPress={() => {
              setPicked(value);
              selectUserInputOption(thread, request, question, value);
              void submitUserInput(thread, request);
            }}
          />
        );
      })}
    </View>
  );
}

function Controls(props: { readonly row: ZenOverviewRow; readonly item: ZenRowItem }) {
  const { row, item } = props;
  if (!item.open) return null;
  switch (item.type) {
    case "decide":
      return item.infoItem === undefined ? null : <DecideControls item={item} />;
    case "act":
      return item.infoItem === undefined ? null : <ActControls item={item} />;
    case "secret":
      return item.infoItem === undefined ? (
        <SecretControls row={row} />
      ) : (
        <LapsedSecretControls item={item} />
      );
    case "approval":
      return <ApprovalControls thread={row.thread} item={item} />;
    case "question":
      return <QuestionControls row={row} item={item} />;
    default:
      return null;
  }
}

function Body(props: { readonly row: ZenOverviewRow }) {
  const theme = useTheme();
  const labels = useAtomValue(machineLabelsAtom);
  const { row } = props;
  const top = row.top;
  if (top === null) {
    if (row.turnEnd !== null) {
      return (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="quote.opening" size={12} color={theme.iconMuted} />
          <Text fontSize={13} color={theme.secondary} numberOfLines={1} layout={{ flex: 1 }}>
            {row.turnEnd.lastMessage}
          </Text>
        </View>
      );
    }
    return (
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="server.rack" size={12} color={theme.iconMuted} />
        <Text fontSize={13} color={theme.secondary} numberOfLines={1} layout={{ flex: 1 }}>
          {labels.get(row.thread.environmentId) ?? row.thread.environmentId}
        </Text>
      </View>
    );
  }
  if (top.type === "owed") {
    return (
      <View layout={{ gap: 3 }}>
        <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
          <Icon name="quote.opening" size={12} color={theme.iconMuted} />
          <Text fontSize={13} color={theme.secondary} numberOfLines={1} layout={{ flex: 1 }}>
            {top.text}
          </Text>
        </View>
        {top.progress === undefined ? null : (
          <Text fontSize={13.5} color={theme.foreground} numberOfLines={2}>
            {top.progress}
          </Text>
        )}
      </View>
    );
  }
  if (top.text === "") return null;
  const dim = !top.open && (top.tick === "seen" || top.tick === "answered");
  return (
    <Text fontSize={13.5} color={dim ? theme.secondary : theme.foreground} numberOfLines={2}>
      {top.text}
    </Text>
  );
}

/** One session: its name, its strongest item's state and words, and that item's controls. */
export function ZenRow(props: { readonly row: ZenOverviewRow }) {
  const theme = useTheme();
  const m = useMessages();
  const actions = useContext(ZenRowActionsContext);
  const { row } = props;
  const top = row.top;
  const project = useAtomValue(projectAtomOrNone(row.thread.environmentId, row.projectId));
  const unread = row.section === "res" ? row.items.filter(isUnreadResult) : [];
  const { cardRef, fillRef } = useSeenDwell({
    active: unread.length > 0,
    dwellMs: seenDwellMs(unread.map((item) => item.text).join(" ")),
    onSeen: () => {
      actions.keepSeen(row.key);
      markSeen(unread.flatMap((item) => (item.infoItem === undefined ? [] : [item.infoItem])));
    },
  });
  const bar =
    row.section === "need"
      ? theme.warning
      : row.section === "res" && top !== null && isUnreadResult(top)
        ? top.type === "failure"
          ? theme.danger
          : theme.done
        : null;
  const title = row.title || m(msg("Untitled thread"));
  // An archived or deleted session has nothing to open; only what it owes stays.
  const ended = row.sessionEnded;
  const openThread = () => {
    if (ended === null) actions.openThread(row);
  };
  return (
    <View
      ref={cardRef}
      layout={{ flexDirection: "row", marginLeft: 8, marginRight: 8 }}
      style={
        bar === null
          ? {}
          : { background: themeColorWithAlpha(theme.foreground, 0.035), cornerRadius: 10 }
      }
    >
      <View
        layout={{ width: 3, marginTop: 9, marginBottom: 9, marginLeft: 3 }}
        style={bar === null ? {} : { background: bar, cornerRadius: 2 }}
      />
      <View
        layout={{
          flex: 1,
          paddingLeft: 9,
          paddingRight: 10,
          paddingTop: 9,
          paddingBottom: 11,
          gap: 4,
        }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 22 }}>
          <Pressable
            onPress={openThread}
            layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8 }}
          >
            {project === null ? (
              <Icon name="text.bubble" size={16} color={theme.iconMuted} />
            ) : (
              <ProjectFavicon
                environmentId={row.thread.environmentId}
                projectTitle={project.title}
                workspaceRoot={project.workspaceRoot}
                faviconPath={project.faviconPath}
                projectIcon={project.projectIcon}
                size={16}
              />
            )}
            <Text
              fontSize={15}
              fontWeight="medium"
              color={theme.foreground}
              numberOfLines={1}
              layout={{ flexShrink: 1 }}
            >
              {title}
            </Text>
            {ended === null ? null : (
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                <Icon name="archivebox" size={12} color={theme.iconMuted} />
                <CellText
                  color={theme.secondary}
                  text={
                    ended === "archived"
                      ? m(msg({ context: "the session that owes this was archived" })`Archived`)
                      : m(msg({ context: "the session that owes this was deleted" })`Deleted`)
                  }
                />
              </View>
            )}
            {row.snoozed ? <Icon name="alarm" size={12} color={theme.iconMuted} /> : null}
            {[...new Set(row.marks)].map((mark) => (
              <Icon key={mark} name={TYPE_ICON[mark]} size={12} color={theme.iconMuted} />
            ))}
            <View layout={{ flex: 1 }} />
          </Pressable>
          <StateCell row={row} />
        </View>
        <Pressable onPress={openThread}>
          <Body row={row} />
        </Pressable>
        {top?.subagent === undefined ? null : (
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="person.2" size={12} color={theme.iconMuted} />
            <Text fontSize={12.5} color={theme.secondary} numberOfLines={1} layout={{ flex: 1 }}>
              {top.subagent.title ?? m(msg("Subagent"))}
            </Text>
          </View>
        )}
        {top === null ? null : <Controls row={row} item={top} />}
        {unread.length > 0 ? (
          <View
            layout={{ width: METER_WIDTH, height: 3, overflow: "hidden", marginTop: 2 }}
            style={{ background: theme.border, cornerRadius: 2 }}
          >
            <View
              ref={fillRef}
              layout={{ width: METER_WIDTH, height: 3 }}
              style={{ background: theme.secondary, cornerRadius: 2 }}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
}
