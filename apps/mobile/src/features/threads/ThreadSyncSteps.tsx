import { useAtomValue } from "@effect/atom-react";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import {
  threadSyncTimeline,
  threadSyncView,
  type ThreadSyncStepState,
  type ThreadSyncTimelineAttempt,
  type ThreadSyncTimelineStep,
  type ThreadSyncView,
} from "@t3tools/client-runtime/state/thread-sync-steps";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";
import Svg, { Circle } from "react-native-svg";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { environmentCatalog } from "../../connection/catalog";
import { cn } from "../../lib/cn";
import { useVisibleSecondClock } from "./use-visible-second-clock";

export interface ThreadSyncPresentation {
  readonly view: ThreadSyncView;
  readonly timeline: ReturnType<typeof threadSyncTimeline>;
}

/** The thread's sync steps, ticking once per second while it is not live. */
export function useThreadSyncPresentation(
  environmentId: EnvironmentId,
  state: EnvironmentThreadState,
): ThreadSyncPresentation | null {
  const connection = AsyncResult.getOrElse(
    useAtomValue(environmentCatalog.stateAtom(environmentId)),
    () => AVAILABLE_CONNECTION_STATE,
  );
  const syncing = state.status !== "live" && state.status !== "deleted";
  const now = useVisibleSecondClock(syncing);
  if (!syncing) return null;
  const view = threadSyncView({
    status: state.status,
    hasError: Option.isSome(state.error),
    connection,
    attempt: state.sync?.current,
    now,
  });
  return view === null ? null : { view, timeline: threadSyncTimeline(state.sync, now, view.kind) };
}

const STEP_TONE: Record<ThreadSyncStepState, string> = {
  pending: "bg-foreground/15",
  done: "bg-foreground-muted",
  active: "bg-primary",
  slow: "bg-warning",
  failed: "bg-danger",
};

const STEP_KEYS = ["connect", "host", "messages"] as const;

const STEP_SYMBOL: Record<ThreadSyncTimelineStep, AppSymbolName> = {
  route: "globe",
  socket: "cable.connector",
  config: "server.rack",
  messages: "bubble.left",
  retry: "arrow.clockwise",
};

function useSyncLabels() {
  const gt = useGT();
  return {
    seconds: (ms: number) => gt`${{ seconds: Math.floor(ms / 1_000) }} s`,
    view: {
      connecting: gt`Connecting`,
      waiting: gt`Waiting for host`,
      slow: gt`Host not answering`,
      loading: gt`Loading messages`,
      retry: gt`Retrying in`,
      failed: gt`Could not sync messages`,
    } satisfies Record<ThreadSyncView["kind"], string>,
    step: {
      route: gt`Route check`,
      socket: gt`Socket open`,
      config: gt`Host config`,
      messages: gt`Messages`,
      retry: gt`Retry`,
    } satisfies Record<ThreadSyncTimelineStep, string>,
    title: gt`Sync`,
    previous: gt`Previous attempt`,
    retry: gt`Retry`,
  };
}

/** The seconds beside the label: the retry countdown, or how long the current step has run. */
function shownMs(view: ThreadSyncView): number | null {
  switch (view.kind) {
    case "retry":
      return Math.ceil(view.retryInMs / 1_000) * 1_000;
    case "failed":
      return null;
    default:
      return view.elapsedMs;
  }
}

/** The step row as text, for headers that take only a string subtitle. */
export function useThreadSyncText(presentation: ThreadSyncPresentation | null): string | null {
  const labels = useSyncLabels();
  if (presentation === null) return null;
  const { view } = presentation;
  const ms = shownMs(view);
  if (ms === null) return labels.view[view.kind];
  return view.kind === "retry"
    ? `${labels.view.retry} ${labels.seconds(ms)}`
    : `${labels.view[view.kind]} · ${labels.seconds(ms)}`;
}

/** Title and step row for a header that draws its own title. */
export function ThreadSyncTitle(props: {
  readonly title: string;
  readonly presentation: ThreadSyncPresentation;
  readonly onPress: () => void;
}) {
  const labels = useSyncLabels();
  const { view } = props.presentation;
  const ms = shownMs(view);
  const tone =
    view.kind === "failed"
      ? "text-danger-foreground"
      : view.kind === "slow"
        ? "text-warning-foreground"
        : "text-foreground-muted";
  return (
    <View className="min-w-0">
      <Text textRole="headline" numberOfLines={1} className="font-t3-medium text-foreground">
        {props.title}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={labels.view[view.kind]}
        accessibilityHint={labels.title}
        hitSlop={8}
        onPress={props.onPress}
        className="flex-row items-center gap-1.5 self-start"
      >
        {view.kind === "retry" ? (
          <RetryRing fraction={view.retryFraction} />
        ) : (
          <View className="flex-row gap-0.5">
            {view.steps.map((step, index) => (
              <View key={STEP_KEYS[index]} className={cn("h-1 w-3 rounded-full", STEP_TONE[step])} />
            ))}
          </View>
        )}
        <Text textRole="label" numberOfLines={1} className={tone}>
          {labels.view[view.kind]}
        </Text>
        {ms === null ? null : (
          <Text textRole="label" className={cn(tone, "opacity-80")} style={TABULAR}>
            {labels.seconds(ms)}
          </Text>
        )}
      </Pressable>
    </View>
  );
}

const TABULAR = { fontVariant: ["tabular-nums" as const] };

function RetryRing({ fraction }: { readonly fraction: number }) {
  const { colors } = useControlTheme();
  const radius = 5.5;
  const length = 2 * Math.PI * radius;
  return (
    <Svg width={14} height={14} viewBox="0 0 14 14">
      <Circle
        cx={7}
        cy={7}
        r={radius}
        fill="none"
        strokeWidth={2.5}
        stroke={colors["--color-border"]}
      />
      <Circle
        cx={7}
        cy={7}
        r={radius}
        fill="none"
        strokeWidth={2.5}
        strokeLinecap="round"
        stroke={colors["--color-foreground-muted"]}
        strokeDasharray={`${length * fraction} ${length}`}
        transform="rotate(-90 7 7)"
      />
    </Svg>
  );
}

/** One attempt's measured steps, each with its duration, then a bar split by those durations. */
function SyncAttempt(props: {
  readonly title: string | null;
  readonly attempt: ThreadSyncTimelineAttempt;
  readonly labels: ReturnType<typeof useSyncLabels>;
}) {
  const { attempt, labels } = props;
  return (
    <>
        <View className="flex-row items-baseline justify-between">
          <Text textRole="footnote" className="text-foreground">
            {props.title ?? ""}
          </Text>
          <Text textRole="footnote" className="text-foreground-muted" style={TABULAR}>
            {labels.seconds(attempt.totalMs)}
          </Text>
        </View>
        {attempt.rows.map((row) => (
          <View key={row.step} className="flex-row items-center gap-3">
            <View
              className={cn(
                "size-7 items-center justify-center rounded-full bg-foreground/10",
                row.state === "done" && "bg-primary/10",
                row.state === "slow" && "bg-warning/20",
                row.state === "failed" && "bg-danger/20",
              )}
            >
              <SymbolView
                name={row.state === "done" ? "checkmark" : STEP_SYMBOL[row.step]}
                size={15}
                tintColorClassName={
                  row.state === "slow"
                    ? "accent-warning-foreground"
                    : row.state === "failed"
                      ? "accent-danger-foreground"
                      : "accent-icon-muted"
                }
                type="monochrome"
              />
            </View>
            <Text textRole="body" className="min-w-0 flex-1 text-foreground">
              {labels.step[row.step]}
            </Text>
            <Text
              textRole="footnote"
              className={
                row.state === "slow"
                  ? "text-warning-foreground"
                  : row.state === "failed"
                    ? "text-danger-foreground"
                    : "text-foreground-muted"
              }
              style={TABULAR}
            >
              {labels.seconds(row.durationMs)}
            </Text>
          </View>
        ))}
        {attempt.totalMs > 0 ? (
          <View className="h-2 flex-row gap-0.5 overflow-hidden rounded-full">
            {attempt.rows.map((row) => (
              <View
                key={row.step}
                className={row.state === "done" ? "bg-foreground-muted" : STEP_TONE[row.state]}
                style={{ flexGrow: Math.max(row.durationMs, 1), minWidth: 3 }}
              />
            ))}
          </View>
        ) : null}
    </>
  );
}

/** The measured steps of this sync attempt, after the failed one before it. */
export function ThreadSyncSheet(props: {
  readonly presentation: ThreadSyncPresentation;
  readonly onClose: () => void;
  readonly onRetry: () => void;
}) {
  const labels = useSyncLabels();
  const insets = useSafeAreaInsets();
  const { timeline, view } = props.presentation;
  return (
    <Sheet title={labels.title} onClose={props.onClose}>
      <ScrollView
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 12,
          gap: 14,
          paddingBottom: Math.max(20, insets.bottom),
        }}
      >
        {timeline.previous ? (
          <View className="gap-3.5 border-b border-border pb-4 opacity-70">
            <SyncAttempt title={labels.previous} attempt={timeline.previous} labels={labels} />
          </View>
        ) : null}
        <SyncAttempt title={null} attempt={timeline} labels={labels} />
        {view.kind === "failed" ? <Button label={labels.retry} onPress={props.onRetry} /> : null}
      </ScrollView>
    </Sheet>
  );
}
