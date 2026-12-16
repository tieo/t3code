import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import type { DetailRoutes } from "../../routes.ts";
import { useAssetUrlState } from "../../state/assets.ts";
import { imageLoaderFor } from "../../ui/RemoteImage.tsx";
import { openImagePreview } from "../files/openImagePreview.ts";
import { useAtomValue } from "@effect/atom-react";
import { seenDwellMs } from "@t3tools/client-runtime/state/info-items";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  zenContext,
  zenSourceContent,
  type ZenOverviewRow,
  type ZenRowItem,
} from "@t3tools/client-runtime/state/zen-overview";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  isWebUrl,
  type ProviderApprovalOption,
} from "@t3tools/contracts";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { msg } from "gt-i18n";
import { createContext, useContext, useState, useSyncExternalStore } from "react";
import { Image, Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { copyText, openUrl } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { respondFromShell, respondingRequestsAtom } from "../../state/threadRequests.ts";
import { projectAtomOrNone } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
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
  typeLabel,
  type ZenChoice,
  zenChoiceState,
  zenActionState,
} from "./zenPresentation.ts";
import { zenReading } from "./zenReading.ts";
import { markSeen, pendingAnswersAtom } from "./zenState.ts";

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

export function Tick(props: { readonly tick: ZenRowItem["tick"] }) {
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
  if (top.type === "secret" && top.infoItem !== undefined) {
    return (
      <CellText
        color={theme.warningForeground}
        text={m(
          msg({
            context: "Zen overview row: a sign-in request closed before the user answered it",
          })`Sign-in lapsed`,
        )}
      />
    );
  }
  if (top.open || top.tick === "answered") return null;
  if (top.type === "result" || top.type === "failure") {
    return (
      <View layout={CELL_LAYOUT}>
        <CellText
          color={top.type === "failure" ? theme.danger : theme.done}
          text={typeLabel(top.type, m)}
        />
        <Tick tick={top.tick} />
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

function Choices<Value extends string>(props: {
  readonly item: ZenRowItem;
  readonly options: readonly ZenChoice<Value>[];
  readonly disabled: boolean;
  readonly pending: boolean;
  readonly send: (value: Value) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const draft = useSyncExternalStore(zenReading.subscribe, zenReading.snapshot).choices[
    props.item.key
  ];
  const { selected, locked, send } = zenChoiceState(
    props.options,
    draft,
    props.pending,
    props.disabled,
  );
  return (
    <View layout={{ gap: 10 }}>
      {props.options.map((option) => {
        const picked = selected === option;
        const color = props.disabled ? theme.muted : theme.foreground;
        return (
          <Pressable
            key={option.value}
            onPress={() => {
              if (!locked) zenReading.choose(props.item.key, picked ? null : option.value);
            }}
            layout={{
              flexDirection: "row",
              alignItems: "flex-start",
              gap: 12,
              padding: 14,
              minHeight: 52,
              borderWidth: 1,
            }}
            style={{
              cornerRadius: 14,
              borderColor: picked ? theme.primaryText : theme.border,
              background: picked ? themeColorWithAlpha(theme.primary, 0.09) : theme.card,
            }}
          >
            <Icon
              name={picked ? "checkmark.circle.fill" : "circle"}
              size={21}
              color={picked ? theme.primaryText : theme.iconMuted}
            />
            <View layout={{ flex: 1, gap: 5 }}>
              <Text fontSize={16} lineHeight={22} fontWeight="medium" color={color}>
                {option.label}
              </Text>
              {option.description && option.description !== option.label ? (
                <Text fontSize={15} lineHeight={21} color={theme.secondary}>
                  {option.description}
                </Text>
              ) : null}
              {option.warning ? (
                <Text fontSize={15} lineHeight={21} color={theme.warningForeground}>
                  {option.warning}
                </Text>
              ) : null}
              {picked ? (
                <Text fontSize={13} color={theme.primaryText}>
                  {m(msg("Selected"))}
                </Text>
              ) : null}
            </View>
          </Pressable>
        );
      })}
      {props.disabled ? (
        <Text color={theme.secondary} fontSize={15}>
          {props.item.type === "approval"
            ? m(msg("This connection cannot respond to approvals."))
            : m(msg("This connection cannot submit answers."))}
        </Text>
      ) : props.pending ? (
        <View
          layout={{
            flexDirection: "row",
            gap: 8,
            alignItems: "center",
            justifyContent: "center",
            minHeight: 44,
          }}
        >
          <ActivityIndicator layout={{ width: 20, height: 20 }} />
          <Text color={theme.secondary} fontSize={15}>
            {m(msg("Sending…"))}
          </Text>
        </View>
      ) : send ? (
        <Button
          fullWidth
          label={m(msg("Send answer"))}
          tone="primary"
          onPress={() => props.send(send.value)}
        />
      ) : null}
    </View>
  );
}

export function DecideControls(props: { readonly item: ZenRowItem }) {
  const m = useMessages();
  const info = props.item.infoItem!;
  const key = props.item.key;
  const canOperate = useOperate(info.environmentId);
  const pendingAnswer = useAtomValue(pendingAnswersAtom, (pending) => pending.get(key));
  if (info.answer !== undefined) return null;
  const answer = (option: string) => {
    if (appAtomRegistry.get(pendingAnswersAtom).has(key)) return;
    const set = (next: (map: Map<string, string>) => void) => {
      const map = new Map(appAtomRegistry.get(pendingAnswersAtom));
      next(map);
      appAtomRegistry.set(pendingAnswersAtom, map);
    };
    set((map) => map.set(key, option));
    void runAtomCommand(appAtomRegistry, serverEnvironment.answerInfoItem, {
      environmentId: info.environmentId,
      input: { itemId: info.itemId, option },
    }).then((result) => {
      if (result._tag === "Failure") {
        set((map) => map.delete(key));
        void showAlert(m(msg("Could not send the answer")), "");
      } else zenReading.choose(props.item.key, null);
    });
  };
  return (
    <Choices
      item={props.item}
      options={(props.item.options ?? []).map((label) => ({ value: label, label }))}
      pending={pendingAnswer !== undefined}
      disabled={!canOperate}
      send={answer}
    />
  );
}

/** An action: its page when it names one, and Done once the user did it. */
export function ActControls(props: { readonly item: ZenRowItem }) {
  const m = useMessages();
  const info = props.item.infoItem!;
  const canOperate = useOperate(info.environmentId);
  const [doneSent, setDoneSent] = useState(false);
  const { link, phone, doneTone } = zenActionState(props.item);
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
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      {link ? (
        <Button
          tone="primary"
          icon={phone ? "iphone" : "arrow.up.right"}
          label={m(msg({ context: "button, opens the page where the user acts" })`Open`)}
          onPress={() => openUrl(link)}
        />
      ) : null}
      {phone ? (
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
      ) : (
        <Button
          tone={doneTone}
          icon="checkmark"
          label={
            doneSent
              ? m(msg("Sending…"))
              : m(msg({ context: "button, marks an action the user did as done" })`Done`)
          }
          disabled={!canOperate || doneSent}
          onPress={() => markDone(m(msg("Could not mark it done")))}
        />
      )}
    </View>
  );
}

/** A sign-in that closed unanswered: ask the session for it again, or let it go. */
export function LapsedSecretControls(props: {
  readonly info: Pick<NonNullable<ZenRowItem["infoItem"]>, "environmentId" | "itemId">;
}) {
  const m = useMessages();
  const { info } = props;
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

function RequestControls({
  row,
  item,
}: {
  readonly row: ZenOverviewRow;
  readonly item: ZenRowItem;
}) {
  const actions = useContext(ZenRowActionsContext);
  return (
    <RuntimeRequestControls
      item={item}
      thread={item.subagent?.thread ?? row.thread}
      open={() => actions.openThread(row)}
    />
  );
}

export function RuntimeRequestControls({
  thread,
  item,
  open,
}: {
  thread: ZenOverviewRow["thread"];
  item: ZenRowItem;
  open: () => void;
}) {
  const m = useMessages();
  const canOperate = useOperate(thread.environmentId);
  const responding = useAtomValue(respondingRequestsAtom);
  const { requestId, inlineAnswer: answer } = item;
  if (requestId === undefined || !answer?.live || answer.options?.length === 0) {
    return <Button label={m(msg("Open thread"))} tone="primary" onPress={open} />;
  }
  const send = async (response: Parameters<typeof respondFromShell>[2]) => {
    const result = await respondFromShell(thread, requestId, response);
    if (result?._tag === "Failure") void showAlert(m(msg("Could not send the answer")), "");
    else if (result?._tag === "Success") zenReading.choose(item.key, null);
  };
  const common = { item, disabled: !canOperate, pending: responding[requestId] === true };
  if (answer.kind === "approval") {
    const options: readonly ProviderApprovalOption[] = answer.options ?? [
      {
        decision: "decline",
        label: m(msg({ context: "verb, rejects the approval request" })`Decline`),
      },
      { decision: "accept", label: m(msg("Allow once")) },
    ];
    return (
      <Choices
        {...common}
        options={options.map((option) => ({
          value: option.decision,
          label: option.label,
          warning: option.warning,
        }))}
        send={(decision) => void send({ kind: "approval", decision })}
      />
    );
  }
  return (
    <Choices
      {...common}
      options={answer.options.map((option) => ({
        value: option.value ?? option.label,
        label: option.label,
        description: option.description,
      }))}
      send={(value) => void send({ kind: "pick", questionId: answer.questionId, value })}
    />
  );
}

function Controls(props: { readonly row: ZenOverviewRow; readonly item: ZenRowItem }) {
  const { row, item } = props;
  switch (item.type) {
    case "decide":
      return item.infoItem === undefined ? null : <DecideControls key={item.key} item={item} />;
    case "act":
      return item.infoItem === undefined ? null : <ActControls key={item.key} item={item} />;
    case "secret":
      return item.infoItem === undefined ? (
        <SecretControls row={row} />
      ) : (
        <LapsedSecretControls key={item.key} info={item.infoItem} />
      );
    case "approval":
    case "question":
      return <RequestControls row={row} item={item} />;
    default:
      return null;
  }
}

function SourceImage({
  environmentId,
  attachmentId,
  name,
}: {
  environmentId: EnvironmentId;
  attachmentId: string | null;
  name: string;
}) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const theme = useTheme();
  const m = useMessages();
  const resource = attachmentId ? ({ _tag: "attachment", attachmentId } as const) : null;
  const asset = useAssetUrlState(environmentId, resource);
  if (!resource || asset._tag === "Failure")
    return (
      <Text color={theme.muted} fontSize={14}>
        {m(msg("Image unavailable"))}
      </Text>
    );
  if (asset._tag !== "Success") return <ActivityIndicator />;
  return (
    <Pressable
      onPress={() => openImagePreview(navigation, { environmentId, title: name, resource })}
    >
      <Image
        image={imageLoaderFor(asset.url)}
        resizeMode="contain"
        layout={{ width: 220, height: 132 }}
      />
    </Pressable>
  );
}

function Source({ row }: { readonly row: ZenOverviewRow }) {
  const theme = useTheme();
  const m = useMessages();
  const actions = useContext(ZenRowActionsContext);
  const project = useAtomValue(projectAtomOrNone(row.thread.environmentId, row.projectId));
  const [expanded, setExpanded] = useState(false);
  const top = row.top;
  const source = top?.type === "secret" ? undefined : top?.sourceText;
  const context = zenContext(row);
  const content = zenSourceContent(source ?? "", top?.infoItem);
  const hasContext = Boolean(source || context.length);
  const title = top?.subagent
    ? top.subagent.title || m(msg("Subagent"))
    : row.title || m(msg("Untitled thread"));
  const ended = row.sessionEnded;
  const identity = (
    <>
      {project ? (
        <ProjectFavicon
          environmentId={row.thread.environmentId}
          projectTitle={project.title}
          workspaceRoot={project.workspaceRoot}
          faviconPath={project.faviconPath}
          projectIcon={project.projectIcon}
          size={20}
        />
      ) : null}
      <Text fontSize={15} fontWeight="medium" color={theme.secondary} layout={{ flexShrink: 1 }}>
        {!top && !row.turnEnd ? title : project?.title || title}
      </Text>
      {row.snoozed ? <Icon name="alarm" size={14} color={theme.iconMuted} /> : null}
    </>
  );
  return (
    <View layout={{ gap: 8 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        {ended === null ? (
          <Pressable
            onPress={() => actions.openThread(row)}
            layout={{
              flexDirection: "row",
              gap: 8,
              alignItems: "center",
              minHeight: 44,
              flexShrink: 1,
            }}
          >
            {identity}
            <Icon name="arrow.up.right" size={14} color={theme.iconMuted} />
          </Pressable>
        ) : (
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
            {identity}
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
        <View layout={{ flex: 1 }} />
        <StateCell row={row} />
        {hasContext ? (
          <Pressable
            onPress={() => setExpanded(!expanded)}
            layout={{ flexDirection: "row", alignItems: "center", minHeight: 44, gap: 6 }}
          >
            <Text color={theme.primaryText} fontSize={14} layout={{ flexShrink: 1 }}>
              {m(msg("Source & context"))}
            </Text>
            <Icon
              name={expanded ? "chevron.up" : "chevron.down"}
              size={12}
              color={theme.primaryText}
            />
          </Pressable>
        ) : null}
      </View>
      {expanded && hasContext ? (
        <View
          layout={{ gap: 14, padding: 16 }}
          style={{ background: theme.subtle, cornerRadius: 14 }}
        >
          {project && title !== project.title ? (
            <Text color={theme.secondary} fontSize={14} fontWeight="medium">
              {title}
            </Text>
          ) : null}
          {source ? (
            <View layout={{ gap: 4 }}>
              <Text color={theme.foreground} fontSize={16} lineHeight={23}>
                {content.words}
              </Text>
              {content.images.map((image, index) => (
                <SourceImage
                  key={JSON.stringify([image.attachmentId, index])}
                  environmentId={row.thread.environmentId}
                  {...image}
                />
              ))}
              <Button
                compact
                tone="text"
                label={m(msg("Copy"))}
                icon="doc.on.doc"
                onPress={() => copyText(source)}
              />
            </View>
          ) : null}
          {context.map((item) => (
            <View key={item.key} layout={{ gap: 6 }}>
              <Text color={theme.foreground} fontSize={16} lineHeight={23}>
                {item.text}
              </Text>
              {item.answer !== undefined ? (
                <Text color={theme.done} fontWeight="medium" fontSize={16}>
                  {item.answer}
                </Text>
              ) : null}
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

export function ZenRow({ row }: { readonly row: ZenOverviewRow }) {
  const theme = useTheme();
  const m = useMessages();
  const actions = useContext(ZenRowActionsContext);
  const top = row.top;
  const unread = row.section === "res" && top && isUnreadResult(top) ? top.infoItem : undefined;
  const { cardRef, fillRef } = useSeenDwell({
    active: unread !== undefined,
    dwellMs: seenDwellMs(top?.text ?? ""),
    onSeen: () => {
      if (!unread) return;
      actions.keepSeen(row.key);
      markSeen([unread]);
    },
  });
  const text = top
    ? top.text || (top.open ? typeLabel(top.type, m) : undefined)
    : row.turnEnd?.lastMessage;
  const link = top?.url;
  const answer = top?.infoItem?.answer;
  return (
    <View
      layout={{
        width: "100%",
        alignSelf: "center",
        maxWidth: 720,
        paddingLeft: 20,
        paddingRight: 20,
        gap: 20,
      }}
    >
      <Source row={row} />
      <View ref={cardRef} layout={{ gap: 12 }}>
        {text ? (
          <Text
            fontSize={top?.open ? 21 : 18}
            lineHeight={top?.open ? 29 : 26}
            fontWeight={top?.open ? "medium" : "regular"}
            color={theme.foreground}
          >
            {text}
          </Text>
        ) : null}
        {top?.progress ? (
          <Text color={theme.secondary} fontSize={16} lineHeight={23}>
            {top.progress}
          </Text>
        ) : null}
        {answer !== undefined ? (
          <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
            <Icon name="checkmark.circle.fill" color={theme.done} size={20} />
            <Text color={theme.foreground} fontSize={17} lineHeight={24} layout={{ flex: 1 }}>
              {answer}
            </Text>
          </View>
        ) : null}
        {unread ? (
          <View
            layout={{ width: METER_WIDTH, height: 3, overflow: "hidden" }}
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
      {top?.open && answer === undefined ? (
        <Controls row={row} item={top} />
      ) : link && isWebUrl(link) ? (
        <Button
          tone="primary"
          icon="arrow.up.right"
          label={m(msg("Open link"))}
          onPress={() => openUrl(link)}
        />
      ) : null}
    </View>
  );
}
