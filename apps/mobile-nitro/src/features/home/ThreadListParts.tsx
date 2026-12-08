import { useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
import {
  heldQueueSendingThreadKeysAtom,
  heldQueueThreadKey,
  resolveHeldQueuePresentation,
  type HeldQueueTone,
} from "@t3tools/client-runtime/state/held-queue";
import type { HomeProjectScope } from "@t3tools/client-runtime/state/home-project-scopes";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import {
  THREAD_LIST_SETTLED_PAGE_COUNT,
  type ProjectFolderDot,
} from "@t3tools/client-runtime/state/thread-list";
import { msg, plural, part } from "gt-i18n";
import { useSyncExternalStore } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme, type Theme } from "../../ui/theme.ts";
import { heldQueueIconName, heldQueueToneColors } from "../thread/HeldOutboxTray.tsx";

const SHELF_LABELS = {
  working: msg({ context: "thread list section" })`Working`,
  snoozed: msg({ context: "thread list section" })`Snoozed`,
  settled: msg({ context: "thread list section" })`Settled`,
} as const;

// apps/mobile's sidebar pane: an 8 pt list gutter plus 0.75 rem (10.5 pt) of row padding.
const SIDEBAR_EDGE_INSET = 18.5;
export const SHELF_MIN_HEIGHT = 32;

/** apps/mobile's ThreadListV2ShelfHeader: a label, the shelf's count, and a disclosure chevron. */
export function ShelfHeader(props: {
  readonly kind: keyof typeof SHELF_LABELS;
  readonly count: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  /** On the split view's drawer surface, where apps/mobile uses the drawer's own roles. */
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const color = props.sidebarPane === true ? theme.drawerForegroundMuted : theme.muted;
  return (
    <Pressable
      onPress={props.onToggle}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: SHELF_MIN_HEIGHT,
        paddingLeft: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : 20,
        paddingRight: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : 20,
      }}
    >
      <Text
        fontSize={13}
        fontWeight="medium"
        color={color}
        numberOfLines={1}
        iosRenderer="core-text"
        layout={{ flex: 1 }}
      >
        {m(SHELF_LABELS[props.kind])}
      </Text>
      <Text fontSize={13} color={color}>
        {String(props.count)}
      </Text>
      <Icon name={props.expanded ? "chevron.down" : "chevron.right"} size={12} color={color} />
    </Pressable>
  );
}

export function OutboxShelfHeader(props: {
  readonly count: number;
  readonly expanded: boolean;
  readonly tone: HeldQueueTone;
  readonly onToggle: () => void;
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const colors = heldQueueToneColors(theme, props.tone);
  return (
    <Pressable
      onPress={props.onToggle}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: 32,
        marginTop: 4,
        paddingLeft: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : 20,
        paddingRight: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : 20,
      }}
    >
      <Icon name="tray.and.arrow.up" size={13} color={colors.accent} />
      <Text
        fontSize={12}
        fontWeight="bold"
        color={colors.accent}
        numberOfLines={1}
        layout={{ flex: 1 }}
      >
        {m(msg({ context: "thread list section for held unsent messages" })`Outbox`)}
      </Text>
      <Text fontSize={12} fontWeight="bold" color={colors.accent}>
        {String(props.count)}
      </Text>
      <Icon
        name={props.expanded ? "chevron.down" : "chevron.right"}
        size={12}
        color={colors.accent}
      />
    </Pressable>
  );
}

export function OutboxThreadRow(props: {
  readonly thread: EnvironmentThreadShell;
  readonly project: EnvironmentProject | null;
  readonly projectIconFallbacks?: ReadonlyArray<EnvironmentProject> | undefined;
  readonly environmentLabel: string | null;
  readonly selected: boolean;
  readonly sidebarPane?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const nowMinute = useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot);
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const sendingThreadKeys = useAtomValue(heldQueueSendingThreadKeysAtom);
  const summary = props.thread.heldQueue;
  if (!summary || summary.count <= 0) return null;
  const sendingKey = heldQueueThreadKey(props.thread.environmentId, props.thread.id);
  const isSending = sendingThreadKeys.has(sendingKey);
  const presentation = resolveHeldQueuePresentation({
    summary,
    isSending,
    nowMs,
    resolve: m,
  });
  const colors = heldQueueToneColors(theme, presentation.tone);
  const sourceLabel = [props.project?.title?.trim() ?? null, props.environmentLabel]
    .filter(Boolean)
    .join(" · ");

  return (
    <View
      layout={{
        paddingLeft: props.sidebarPane === true ? 8 : 16,
        paddingRight: props.sidebarPane === true ? 8 : 16,
        paddingTop: 4,
        paddingBottom: 4,
      }}
    >
      <Pressable
        onPress={props.onPress}
        layout={{
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 10,
          paddingBottom: 10,
          gap: 5,
        }}
        style={{
          background: props.selected ? theme.threadSelected : colors.background,
          borderColor: props.selected ? colors.accent : colors.border,
          cornerRadius: 12,
        }}
      >
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
            {props.project ? (
              <ProjectFavicon
                environmentId={props.project.environmentId}
                projectTitle={props.project.title}
                workspaceRoot={props.project.workspaceRoot}
                faviconPath={props.project.faviconPath}
                projectIcon={props.project.projectIcon}
                size={14}
                fallbackProjects={props.projectIconFallbacks}
              />
            ) : null}
            {sourceLabel.length > 0 ? (
              <Text fontSize={11} color={theme.muted} numberOfLines={1} layout={{ flex: 1 }}>
                {sourceLabel}
              </Text>
            ) : null}
          </View>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <Icon name={heldQueueIconName(presentation.icon)} size={11} color={colors.accent} />
            <Text fontSize={11} fontWeight="semibold" color={colors.accent}>
              {presentation.phoneBadge}
            </Text>
          </View>
        </View>

        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <Text
            fontSize={14}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            layout={{ flex: 1 }}
          >
            {props.thread.title || m(msg("Untitled thread"))}
          </Text>
          <Text fontSize={12} fontWeight="bold" color={colors.accent}>
            {presentation.unsentCountLabel}
          </Text>
        </View>

        {summary.firstPreview ? (
          <View layout={{ marginTop: 2, gap: 6 }}>
            <View layout={{ height: 1 }} style={{ background: theme.separator }} />
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
              }}
            >
              <Icon name="arrow.up" size={11} color={colors.accent} />
              <Text fontSize={12} color={theme.muted} numberOfLines={1} layout={{ flex: 1 }}>
                {summary.firstPreview}
              </Text>
            </View>
          </View>
        ) : null}
      </Pressable>
    </View>
  );
}

const FOLDER_DOT_COLOR: Record<ProjectFolderDot, (theme: Theme) => string> = {
  attention: (theme) => theme.warningForeground,
  failed: (theme) => theme.danger,
  unread: (theme) => theme.online,
  working: (theme) => theme.working,
};

export function ProjectFolderHeader(props: {
  readonly scope: HomeProjectScope;
  readonly collapsed: boolean;
  readonly hiddenCount: number;
  readonly dot: ProjectFolderDot | null;
  readonly onToggle: () => void;
  readonly onNewThread?: (() => void) | undefined;
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const project = props.scope.representative;
  const sidebarPane = props.sidebarPane === true;
  const titleColor = sidebarPane ? theme.drawerForeground : theme.foreground;
  const mutedColor = sidebarPane ? theme.drawerForegroundMuted : theme.muted;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        marginTop: 8,
        paddingLeft: sidebarPane ? SIDEBAR_EDGE_INSET : 20,
        paddingRight: sidebarPane ? 10 : 12,
      }}
    >
      <Pressable
        onPress={props.onToggle}
        layout={{
          flex: 1,
          minHeight: 40,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingRight: 8,
        }}
      >
        <ProjectFavicon
          environmentId={project.environmentId}
          projectTitle={project.title}
          workspaceRoot={project.workspaceRoot}
          faviconPath={project.faviconPath}
          projectIcon={project.projectIcon}
          size={20}
          fallbackProjects={groupIconFallbacks(props.scope.projects, project)}
        />
        <Text
          fontSize={16}
          fontWeight="medium"
          color={titleColor}
          numberOfLines={1}
          iosRenderer="label"
          layout={{ flex: 1 }}
        >
          {props.scope.title}
        </Text>
        {props.dot !== null ? (
          <View
            layout={{ width: 6, height: 6 }}
            style={{ background: FOLDER_DOT_COLOR[props.dot](theme), cornerRadius: 3 }}
          />
        ) : null}
        {props.collapsed && props.hiddenCount > 0 ? (
          <Text fontSize={12} color={mutedColor}>
            {String(props.hiddenCount)}
          </Text>
        ) : null}
      </Pressable>
      {props.onNewThread === undefined ? null : (
        <Pressable
          onPress={props.onNewThread}
          layout={{ width: 32, height: 40, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="plus" size={14} color={mutedColor} />
        </Pressable>
      )}
      <Pressable
        onPress={props.onToggle}
        layout={{ width: 28, height: 40, alignItems: "center", justifyContent: "center" }}
      >
        <Icon
          name={props.collapsed ? "chevron.right" : "chevron.down"}
          size={12}
          color={mutedColor}
        />
      </Pressable>
    </View>
  );
}

export function ProjectFolderMoreRow(props: {
  readonly hiddenCount: number;
  readonly onPress: () => void;
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const sidebarPane = props.sidebarPane === true;
  const color = sidebarPane ? theme.drawerForegroundMuted : theme.muted;
  const count = props.hiddenCount;
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: 36,
        paddingLeft: sidebarPane ? SIDEBAR_EDGE_INSET + 28 : 48,
        paddingRight: sidebarPane ? SIDEBAR_EDGE_INSET : 20,
      }}
    >
      <Icon name={count === 0 ? "chevron.up" : "chevron.down"} size={13} color={color} />
      <Text fontSize={14} color={color} layout={{ flex: 1 }}>
        {count > 0
          ? m(
              msg`${plural({ count }, { one: part`Show ${{ count }} more`, other: part`Show ${{ count }} more` })}`,
            )
          : m(msg("Show less"))}
      </Text>
    </Pressable>
  );
}

/** apps/mobile's ThreadListV2ShowMoreRow under the Settled shelf: the next page of settled rows. */
export function ShowMoreRow(props: {
  readonly hiddenCount: number;
  readonly onPress: () => void;
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const color = props.sidebarPane === true ? theme.drawerForegroundMuted : theme.muted;
  const count = Math.min(props.hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT);
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: 36,
        paddingLeft: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : 20,
        paddingRight: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : 20,
      }}
    >
      <Icon name="chevron.down" size={14} color={color} />
      <Text fontSize={14} color={color} layout={{ flex: 1 }}>
        {m(
          msg`${plural({ count }, { one: part`Show ${{ count }} more`, other: part`Show ${{ count }} more` })}`,
        )}
      </Text>
    </Pressable>
  );
}

/** apps/mobile's EmptyState card, under the filters when the list has nothing to show. */
export function ListEmptyCard(props: { readonly title: string; readonly detail: string }) {
  const theme = useTheme();
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8 }}>
      <View
        layout={{ padding: 20 }}
        style={{ background: theme.card, borderColor: theme.border, cornerRadius: 22 }}
      >
        <Text fontSize={18} fontWeight="bold" color={theme.foreground}>
          {props.title}
        </Text>
        <Text
          fontSize={14}
          lineHeight={22}
          color={theme.muted}
          numberOfLines={0}
          layout={{ marginTop: 8 }}
        >
          {props.detail}
        </Text>
      </View>
    </View>
  );
}

/** apps/mobile's plain EmptyState, centered, for a workspace with no threads to list. */
export function HomeEmptyState(props: {
  readonly title: string;
  readonly detail: string;
  /** Shows a spinner below, while environments or the first snapshot load. */
  readonly loading?: boolean;
  readonly action?: { readonly label: string; readonly onPress: () => void };
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const insets = useSafeArea("top", "bottom", "left", "right");
  return (
    <View
      layout={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        paddingTop: insets.top,
        paddingBottom: insets.bottom,
        paddingLeft: insets.left + 32,
        paddingRight: insets.right + 32,
      }}
      style={{ background: props.sidebarPane === true ? theme.drawer : theme.screen }}
    >
      <View layout={{ alignSelf: "stretch", maxWidth: 430, alignItems: "center", padding: 32 }}>
        <Text
          fontSize={21}
          lineHeight={28}
          fontWeight="bold"
          color={theme.foreground}
          textAlign="center"
          numberOfLines={0}
        >
          {props.title}
        </Text>
        <Text
          fontSize={16}
          lineHeight={23}
          color={theme.muted}
          textAlign="center"
          numberOfLines={0}
          layout={{ marginTop: 8 }}
        >
          {props.detail}
        </Text>
        {props.loading === true ? (
          <ActivityIndicator layout={{ marginTop: 16, width: 24, height: 24 }} />
        ) : null}
        {props.action === undefined ? null : (
          <Pressable
            onPress={props.action.onPress}
            layout={{
              marginTop: 20,
              height: 44,
              paddingLeft: 20,
              paddingRight: 20,
              justifyContent: "center",
            }}
            style={{ background: theme.primary, cornerRadius: 22 }}
          >
            <Text fontSize={16} fontWeight="semibold" color={theme.primaryForeground}>
              {props.action.label}
            </Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}
