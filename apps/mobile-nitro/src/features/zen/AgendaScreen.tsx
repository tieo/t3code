import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { RuntimeRequestControls, LapsedSecretControls, Tick } from "./ZenOverviewRow.tsx";
import type { ZenRowItem } from "@t3tools/client-runtime/state/zen-overview";
import { useAtomValue } from "@effect/atom-react";
import {
  agendaSecret,
  agendaDetail,
  candidateSessions,
  suggestionFeeds,
  suggestionControls,
  suggestionsTitle,
  type AgendaSuggestionsParams,
  reviewQueue,
  reviewStep,
  agendaVisualIndex,
  agendaSubmission,
  createAgendaControls,
  type AgendaRow,
  agendaLabels,
  agendaMenu,
  agendaSwitch,
  agendaScopes,
  agendaHosts,
  filterAgenda,
  agendaSection,
  agendaSections,
  agendaView,
  createAgendaAtom,
} from "@t3tools/client-runtime/state/agenda";
import {
  isWebUrl,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { Fragment, useSyncExternalStore, useState, useRef, useEffect } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { useLocale, useMessages } from "../../i18n/messages.ts";
import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { readEnvironmentScope, serverEnvironment, environmentSession } from "../../state/server.ts";
import { workspaceConnections } from "../../state/threadList.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { TYPE_ICON, formatAge, typeLabel } from "./zenPresentation.ts";

import { zenReading } from "./zenReading.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { openUrl } from "../../platform/native.ts";
import { ComposerEditor, type ComposerEditorHandle } from "../../ui/ComposerEditor.tsx";
import { TimelineHtmlRender } from "../thread/HtmlRender.tsx";
const controls = createAgendaControls(serverEnvironment, zenReading);
const agendaAtom = createAgendaAtom(
  workspaceConnections.environmentsAtom,
  serverEnvironment,
  environmentSession,
);
export function AgendaScreen() {
  const m = useMessages(),
    theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>(),
    role = useSplitRole();
  const [current] = useState(() => {
    const routes = navigation.getState().routes;
    const previous = routes[routes.length - 2];
    const p = previous?.name === "Thread" ? previous.params : null;
    return p &&
      "environmentId" in p &&
      "threadId" in p &&
      typeof p.environmentId === "string" &&
      typeof p.threadId === "string"
      ? { environmentId: EnvironmentId.make(p.environmentId), threadId: ThreadId.make(p.threadId) }
      : null;
  });
  const locale = useLocale();
  const data = useAtomValue(agendaAtom);
  const [selected, setSelected] = useState<"project" | "all">("project");
  const { scope, options } = agendaSwitch(m, current, selected);
  useSyncExternalStore(zenReading.subscribe, () => zenReading.snapshot().agendaHost);
  useSyncExternalStore(zenReading.subscribe, () => zenReading.snapshot().agendaDigest);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(100);
  const reset = () => {
    setExpanded(null);
    setLimit(100);
  };
  const { items, subtitle, host, digest, known } = agendaMenu(
    m,
    zenReading,
    useAtomValue(workspaceConnections.environmentsAtom),
    reset,
  );
  const selectScope = (value: "project" | "all") => {
    reset();
    zenReading.setAgendaHost(null);
    setSelected(value);
  };
  const search = (text: string) => {
    reset();
    setQuery(text);
  };
  const { visible: scoped, source } = agendaView(
    data.rows,
    scope,
    current,
    useAtomValue(environmentThreadShells.visibleThreadShellsAtom),
    data.hosts,
  );
  const visible = filterAgenda(scoped, host, query);
  const now = useSecondClock(true, (ms) => Math.floor(ms / 60000) * 60000);
  const insets = useSafeArea("bottom");
  const keys = reviewQueue(visible.filter((row) => row.kind !== "decide" || source(row)));
  const review = () => navigation.push("AgendaReview", { keys, scope, current });
  const active = visible.find((row) => row.key === expanded);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: m(msg("Agenda")), subtitle }}
        search={{ placeholder: m(msg("Search")), onChange: search }}
        menu={{
          title: m(msg("More")),
          items: [
            {
              id: "suggestions",
              icon: "text.bubble.fill",
              title: m(suggestionsTitle),
              onPress: () => navigation.push("AgendaSuggestions", { scope, current, host }),
            },
            ...items,
          ],
        }}
        actions={{
          items: keys.length
            ? [{ id: "review", title: m(msg("Review")), systemImage: "play.fill" }]
            : [],
          onSelect: review,
        }}
      />
      {current && (
        <View layout={{ paddingHorizontal: 14, paddingVertical: 6 }}>
          <SegmentedControl options={options} selected={scope} onSelect={selectScope} />
        </View>
      )}
      <ScrollPage
        key={JSON.stringify([scope, host, digest])}
        paddingBottom={insets.bottom + 88}
        paddingHorizontal={14}
      >
        {data.unavailable
          .filter(
            ({ environmentId }) =>
              (scope === "all" || current?.environmentId === environmentId) &&
              (!host || host === environmentId),
          )
          .map(({ environmentId, host }) => (
            <Text key={environmentId} color={theme.warningForeground}>
              {m(msg`Unavailable: ${{ host }}`)}
            </Text>
          ))}
        {!visible.length && (
          <Text color={theme.secondary}>
            {data.known && known ? m(msg("No items")) : m(msg("Unavailable"))}
          </Text>
        )}
        {visible.slice(0, limit).map((row, index) => {
          const section = agendaSection(row),
            open = row.key === expanded;
          const detail = agendaDetail(row, now, locale),
            owner = source(row),
            original = source(row, true);
          const color = [
            theme.warningForeground,
            theme.done,
            theme.muted,
            theme.primary,
            theme.muted,
          ][section]!;
          const link = (thread: typeof owner) =>
            thread ? (
              <Pressable
                layout={{ minHeight: 48, justifyContent: "center" }}
                onPress={() => {
                  if (!readEnvironmentScope(thread.environmentId, AuthOrchestrationReadScope))
                    return;
                  selectSplitDetail<DetailRoutes, "Thread">(navigation, role, "Thread", {
                    environmentId: thread.environmentId,
                    threadId: thread.id,
                    title: thread.title,
                    subtitle: "",
                  });
                }}
              >
                <Text color={theme.primary}>{thread.title}</Text>
              </Pressable>
            ) : (
              <Text color={theme.secondary}>{m(msg("Source unavailable"))}</Text>
            );
          return (
            <View key={row.key}>
              {(index === 0 || agendaSection(visible[index - 1]!) !== section) && (
                <Text
                  layout={{ marginTop: 10, marginBottom: 6 }}
                  color={theme.secondary}
                  fontSize={13}
                >
                  {m(agendaSections[section]!)}
                </Text>
              )}
              <Pressable
                layout={{
                  minHeight: 48,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  paddingTop: 6,
                  paddingBottom: 6,
                }}
                onPress={() => setExpanded(open ? null : row.key)}
              >
                <Icon
                  name={
                    digest
                      ? open
                        ? "chevron.down"
                        : "chevron.right"
                      : TYPE_ICON[
                          row.kind === "request"
                            ? "owed"
                            : row.kind === "held"
                              ? "status"
                              : row.kind
                        ]
                  }
                  size={16}
                  color={color}
                />
                <View layout={{ flex: 1 }}>
                  <Text
                    fontSize={15}
                    color={theme.foreground}
                    {...(open ? {} : { numberOfLines: 2 })}
                  >
                    {row.text}
                  </Text>
                  {!open &&
                    (!digest || index === 0 || agendaSection(visible[index - 1]!) !== section) &&
                    (row.waitingFor || detail.context || detail.changes[0]) && (
                      <Text color={theme.secondary} fontSize={13} numberOfLines={1}>
                        {row.waitingFor ?? detail.context ?? detail.changes[0]}
                      </Text>
                    )}
                </View>
                <Text fontSize={12} color={theme.secondary}>
                  {formatAge(Math.max(0, Math.floor((now - Date.parse(row.at)) / 60000)), m)}
                </Text>
              </Pressable>
              {open && (
                <View layout={{ gap: 8, paddingLeft: 28, paddingBottom: 14 }}>
                  <Text color={color}>
                    {row.runtime ? typeLabel(row.runtime.type, m) : m(agendaLabels[row.kind])}{" "}
                    {detail.eta ?? ""}
                  </Text>
                  {detail.tick && <Tick tick={detail.tick} />}
                  {link(owner)}
                  {owner && row.visuals.length > 0 && <AgendaVisual row={row} />}
                  {detail.context && <Text color={theme.foreground}>{detail.context}</Text>}
                  {detail.changes.length > 0 && (
                    <Text color={theme.foreground} fontWeight="medium">
                      {m(msg("What changed?"))}
                    </Text>
                  )}
                  {detail.changes.map((line) => (
                    <Text key={line} color={theme.foreground}>
                      {line}
                    </Text>
                  ))}
                  {detail.original && (
                    <>
                      <Text color={theme.foreground} fontWeight="medium">
                        {m(msg("Original request"))}
                      </Text>
                      <Text color={theme.secondary}>{detail.original}</Text>
                      {original && row.messageId && row.requestId ? (
                        <SourceExcerpt
                          key={JSON.stringify([row.key, row.sourceRevision, row.messageId])}
                          row={row}
                        />
                      ) : original ? (
                        link(null)
                      ) : null}
                      {original !== owner && link(original)}
                    </>
                  )}
                </View>
              )}
            </View>
          );
        })}
        {limit < visible.length && (
          <Pressable
            layout={{ minHeight: 48, justifyContent: "center" }}
            onPress={() => setLimit(limit + 100)}
          >
            <Text color={theme.primary}>{m(msg("Show more"))}</Text>
          </Pressable>
        )}
      </ScrollPage>
      {active && active.available && (agendaSection(active) <= 1 || !!active.deliveryFailures) && (
        <AgendaDock
          key={active.key}
          row={active}
          close={() => setExpanded((key) => (key === active.key ? null : key))}
        />
      )}
    </View>
  );
}

function SourceExcerpt({ row }: { row: AgendaRow }) {
  const registry = appAtomRegistry;
  const [text, setText] = useState<string | null | undefined>();
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const read = async () => {
    if (!readEnvironmentScope(row.environmentId, AuthOrchestrationReadScope)) return;
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    setText("");
    const result = await controls.source(registry, row, current.signal);
    if (
      !current.signal.aborted &&
      readEnvironmentScope(row.environmentId, AuthOrchestrationReadScope)
    )
      setText(result || null);
  };
  const m = useMessages(),
    theme = useTheme();
  return (
    <Pressable
      layout={{ minHeight: 48, justifyContent: "center" }}
      onPress={() => {
        if (text === undefined || text === null) void read();
        else {
          controller.current?.abort();
          setText(undefined);
        }
      }}
    >
      <Text color={theme.primary}>
        {text === undefined
          ? m(msg("Original message"))
          : text === null
            ? m(msg("Source unavailable"))
            : text || m(msg("Loading…"))}
      </Text>
    </Pressable>
  );
}
function AgendaDock(props: { row: AgendaRow; close: () => void }) {
  const secret = agendaSecret(props.row);
  if (secret) return <LapsedSecretControls key={props.row.key} info={secret} />;
  if (props.row.runtime && props.row.threadId)
    return (
      <RuntimeDock
        item={props.row.runtime}
        environmentId={props.row.environmentId}
        threadId={props.row.threadId}
        title={props.row.title ?? props.row.text}
      />
    );
  return <InfoDock {...props} />;
}
function InfoDock({ row, close }: { row: AgendaRow; close: () => void }) {
  const registry = appAtomRegistry;
  const { key } = row;
  const state = useSyncExternalStore(zenReading.subscribe, zenReading.snapshot);
  const option = state.choices[key],
    reply = state.replies?.[key] ?? "";
  const pending = useSyncExternalStore(controls.subscribe, () => controls.pending(key));
  const canAct = useEnvironmentScope(row.environmentId, AuthOrchestrationOperateScope);
  const locked = pending || !canAct;
  const disabled =
    locked ||
    ((row.kind === "decide" || row.deliveryFailures !== null) &&
      !agendaSubmission(row, option, reply));
  const ref = useRef<ComposerEditorHandle>(null);
  const pick = (value: string) => {
    if (locked) return;
    zenReading.choose(key, value === option ? null : value);
    if (value === option) ref.current?.focus();
  };
  const submit = async () => {
    if (!disabled && (await controls.submit(registry, row))) close();
  };
  const status = state.delivery?.[key]?.state;
  const m = useMessages(),
    theme = useTheme(),
    insets = useSafeArea("bottom");
  return (
    <View
      layout={{ paddingLeft: 12, paddingRight: 12, paddingBottom: insets.bottom }}
      style={{ background: theme.screen }}
    >
      {row.kind === "decide" && (
        <View layout={{ height: Math.min(144, 48 * (row.options?.length ?? 0)) }}>
          <ScrollPage paddingHorizontal={0}>
            {row.options?.map((value) => (
              <Pressable
                key={value}
                style={{ opacity: locked ? 0.5 : 1 }}
                onPress={() => pick(value)}
                layout={{
                  minHeight: 48,
                  justifyContent: "center",
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                {option === value && <Icon name="checkmark" size={16} color={theme.done} />}
                <Text color={option === value ? theme.done : theme.foreground} layout={{ flex: 1 }}>
                  {value}
                </Text>
              </Pressable>
            ))}
          </ScrollPage>
        </View>
      )}
      {row.deliveryFailures !== null && <Text>{m(msg("Delivery unknown"))}</Text>}
      {status && (
        <Text color={theme.warningForeground}>
          {status === "unconfirmed" ? m(msg("Delivery unknown")) : m(msg("Failed"))}
        </Text>
      )}
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        {row.url && isWebUrl(row.url) && (
          <Pressable
            layout={{ minHeight: 48, justifyContent: "center" }}
            onPress={() => openUrl(row.url!)}
          >
            <Text color={theme.primary}>{m(msg("Open"))}</Text>
          </Pressable>
        )}
        {row.kind === "decide" && (
          <ComposerEditor
            onAttach={(editor) => {
              ref.current = editor;
              editor.setDocument(
                { text: reply, selectionStart: reply.length, selectionEnd: reply.length },
                [],
              );
              return () => {
                ref.current = null;
              };
            }}
            textColor={theme.foreground}
            placeholderColor={theme.muted}
            fontSize={16}
            lineHeight={21}
            contentInsetVertical={8}
            editable={!locked}
            scrollEnabled
            enterBehavior="send"
            submitTitle={m(msg("Send answer"))}
            alternateSubmitTitle={m(msg("Send answer"))}
            textPasteThresholdBytes={0}
            maxInputChars={4000}
            onChange={({ text }) => zenReading.reply(key, text)}
            onSelectionChange={() => {}}
            onSubmit={() => void submit()}
            layout={{ height: 48, flex: 1 }}
            placeholder={option ? m(msg("Add a note")) : m(msg("Your own answer"))}
          />
        )}
        {row.step !== "phone" && (
          <Pressable
            style={{ opacity: disabled ? 0.5 : 1 }}
            onPress={() => void submit()}
            layout={{ minHeight: 48, justifyContent: "center" }}
          >
            <Text color={disabled ? theme.muted : theme.primary}>
              {pending
                ? m(msg("Sending…"))
                : row.deliveryFailures
                  ? m(msg("Retry"))
                  : row.kind === "act"
                    ? m(msg("Done"))
                    : row.kind === "decide"
                      ? m(msg("Send answer"))
                      : m(msg("Mark as seen"))}
            </Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

function AgendaVisual({ row }: { row: AgendaRow }) {
  const option = useSyncExternalStore(
    zenReading.subscribe,
    () => zenReading.snapshot().choices[row.key],
  );
  const page = row.visuals[agendaVisualIndex(row, option)];
  return page && row.threadId ? (
    <TimelineHtmlRender
      key={page.attachmentId}
      render={page}
      environmentId={row.environmentId}
      threadId={row.threadId}
    />
  ) : null;
}

export function AgendaReviewScreen() {
  const [details, setDetails] = useState<string | null>(null);

  const { keys, scope, current } = useRoute().params as DetailRoutes["AgendaReview"];
  const m = useMessages(),
    theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const shells = useAtomValue(environmentThreadShells.visibleThreadShellsAtom);
  const now = useSecondClock(true, (ms) => Math.floor(ms / 60000) * 60000);
  const locale = useLocale();
  const data = useAtomValue(agendaAtom);
  const { source, visible: rows } = agendaView(data.rows, scope, current, shells, data.hosts);
  const [index, setIndex] = useState(0);
  const eligible = rows.filter((row) => row.kind !== "decide" || source(row));
  const row = eligible.find((r) => r.key === keys[index] && r.available && agendaSection(r) <= 1);
  const previous = reviewStep(eligible, keys, index, -1);
  const next = reviewStep(eligible, keys, index, 1);
  const advance = () => {
    if (next === null) navigation.goBack();
    else setIndex(next);
  };
  const detail = row && agendaDetail(row, now, locale);
  const owner = row && source(row);
  const items = [
    ...(previous === null
      ? []
      : [
          {
            id: "previous",
            title: m(msg("Previous")),
            icon: "chevron.left",
            onPress: () => setIndex(previous),
          },
        ]),
    { id: "later", title: m(msg("Later")), icon: "chevron.right", onPress: advance },
    {
      id: "queue",
      title: m(msg("Queue")),
      icon: "list.bullet",
      onPress: () => navigation.goBack(),
    },
  ];

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: row?.title ?? m(msg("Unavailable")) }}
        menu={{ title: m(msg("More")), items }}
      />
      <Fragment key={row?.key ?? "missing"}>
        <ScrollPage paddingHorizontal={16}>
          {row && detail && (
            <View layout={{ gap: 10 }}>
              <Text color={theme.secondary}>
                {row.runtime ? typeLabel(row.runtime.type, m) : m(agendaLabels[row.kind])}{" "}
                {detail.eta ?? ""}
              </Text>
              <Text color={theme.foreground} fontWeight="medium">
                {row.text}
              </Text>
              {detail.tick && <Tick tick={detail.tick} />}
              {owner && <Text color={theme.secondary}>{owner.title}</Text>}
              {owner && row.visuals.length > 0 && <AgendaVisual row={row} />}
              <Pressable
                layout={{ minHeight: 48, justifyContent: "center" }}
                onPress={() => setDetails(details === row.key ? null : row.key)}
              >
                <Text color={theme.primary}>{m(msg("Details"))}</Text>
              </Pressable>
              {details === row.key && (
                <>
                  {detail.context && <Text color={theme.foreground}>{detail.context}</Text>}
                  {detail.changes.length > 0 && (
                    <Text color={theme.secondary}>{m(msg("What changed?"))}</Text>
                  )}
                  {detail.changes.map((line) => (
                    <Text key={line} color={theme.foreground}>
                      {line}
                    </Text>
                  ))}
                  {detail.original && (
                    <>
                      <Text color={theme.secondary}>{m(msg("Original request"))}</Text>
                      <Text color={theme.foreground}>{detail.original}</Text>
                    </>
                  )}
                  {source(row, true) && row.messageId && (
                    <SourceExcerpt
                      key={JSON.stringify([row.key, row.sourceRevision, row.messageId])}
                      row={row}
                    />
                  )}
                </>
              )}
            </View>
          )}
        </ScrollPage>
        {row && <AgendaDock row={row} close={advance} />}
      </Fragment>
    </View>
  );
}

function RuntimeDock({
  item,
  environmentId,
  threadId,
  title,
}: {
  item: ZenRowItem;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  title: string;
}) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>(),
    role = useSplitRole();
  const insets = useSafeArea("bottom");
  const open = () => {
    if (readEnvironmentScope(environmentId, AuthOrchestrationReadScope))
      selectSplitDetail<DetailRoutes, "Thread">(navigation, role, "Thread", {
        environmentId,
        threadId,
        title,
        subtitle: "",
      });
  };
  return (
    <View layout={{ maxHeight: 280, paddingBottom: insets.bottom }}>
      <ScrollPage paddingHorizontal={12}>
        <RuntimeRequestControls thread={{ environmentId, threadId }} item={item} open={open} />
      </ScrollPage>
    </View>
  );
}

const sessions = candidateSessions(serverEnvironment);
export function AgendaSuggestionsScreen() {
  const route = useRoute(),
    navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = route.params as AgendaSuggestionsParams;
  const theme = useTheme(),
    m = useMessages(),
    insets = useSafeArea("bottom");
  const now = useSecondClock(true, (ms) => Math.floor(ms / 60000) * 60000);
  const age = (at: string) => formatAge(Math.max(0, Math.floor((now - Date.parse(at)) / 60000)), m);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const shells = useAtomValue(environmentThreadShells.visibleThreadShellsAtom);
  const push = () => navigation.push("AgendaSuggestions", { ...params, sessionKey: route.key });
  const data = useAtomValue(agendaAtom);
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const feeds = suggestionFeeds(params, environments, shells);
  const session = useAtomValue(sessions(params.sessionKey ?? route.key));
  const state = useSyncExternalStore(session.subscribe, session.snapshot);
  const detailPage = params.sessionKey !== undefined;
  const writable = useEnvironmentScope(
    state.detail?.items[0]?.ref.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  useEffect(() => {
    if (!detailPage) session.sync(feeds, data.hosts);
  }, [session, feeds, data.hosts, detailPage]);
  useEffect(() => (detailPage ? session.close : undefined), [detailPage, session]);
  const subtitle = [
    m(agendaScopes[params.scope === "all" ? "all" : "project"]),
    params.host ? agendaHosts(environments).find((h) => h.id === params.host)?.title : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const controls = suggestionControls(
    m,
    session,
    state,
    feeds,
    data.hosts,
    new Map(projects.map((p) => [JSON.stringify([p.environmentId, p.id]), p.title])),
    detailPage,
    writable,
    (ref) => {
      if (session.snapshot().busy) return;
      void session.open(ref);
      push();
    },
    age,
  );
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(suggestionsTitle), subtitle }} />
      <ScrollPage paddingBottom={insets.bottom + 16} paddingHorizontal={14}>
        {controls.map(({ key, title, subtitle: label, press, selected, body }) => {
          const content = (
            <View layout={{ paddingTop: 8, paddingBottom: 8, gap: 4 }}>
              {label && (
                <Text fontSize={13} color={theme.secondary}>
                  {label}
                </Text>
              )}
              <Text
                fontSize={body ? 16 : 15}
                color={
                  selected ? theme.done : press && !state.busy ? theme.primary : theme.foreground
                }
              >
                {title}
              </Text>
            </View>
          );
          return press ? (
            <Pressable
              key={key}
              layout={{ minHeight: 48, justifyContent: "center" }}
              onPress={() => {
                if (!session.snapshot().busy) press();
              }}
            >
              {selected && <Icon name="checkmark" size={16} color={theme.done} />}
              {content}
            </Pressable>
          ) : (
            <Fragment key={key}>{content}</Fragment>
          );
        })}
      </ScrollPage>
    </View>
  );
}
