import { htmlRenderFileName } from "@t3tools/shared/htmlRender";
import {
  useComposerDraft,
  appendComposerDraftAttachments,
  removeComposerDraftAttachment,
  getComposerDraftSnapshot,
} from "../../state/use-composer-drafts";
import { useServerConfigs } from "../../state/entities";
import { pickQuestionAttachments } from "../../state/question-attachment-preparation";
import { ComposerAttachmentButton } from "../threads/ComposerAttachmentButton";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { prepareTurnAttachments } from "../../lib/attachmentUpload";
import { uploadComposerAttachmentShared } from "../../state/composer-attachment-uploads";
import * as Effect from "effect/Effect";
import type { ComposerMediaSource } from "../../lib/composerImages";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { markdownLinkLabels } from "@t3tools/shared/markdownLinks";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useFormattingLocale as useLocale } from "../../i18n/formattingLocale";
import { LapsedSecretControls, ZenRowControls } from "./ZenRowControls";
import type { ZenRowItem } from "@t3tools/client-runtime/state/zen-overview";
import { useAtomValue } from "@effect/atom-react";
import { LegendList } from "@legendapp/list/react-native";
import {
  StackActions,
  type StaticScreenProps,
  useNavigation,
  useNavigationState,
  useRoute,
} from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  agendaSecret,
  agendaDetail,
  agendaBrief,
  agendaPreview,
  readOptionLabel,
  candidateSessions,
  suggestionFeeds,
  suggestionControls,
  suggestionsTitle,
  type AgendaSuggestionsParams,
  reviewQueue,
  reviewStep,
  agendaVisualIndex,
  agendaVisualMissing,
  agendaPreviews,
  agendaList,
  agendaSubmission,
  createAgendaControls,
  type AgendaRow,
  agendaSubmitAction,
  agendaMenu,
  agendaSwitch,
  agendaScopes,
  agendaHosts,
  filterAgenda,
  agendaSection,
  agendaSections,
  agendaView,
  createAgendaAtom,
  type AgendaReviewParams,
} from "@t3tools/client-runtime/state/agenda";
import {
  isWebUrl,
  type ChatFileAttachment,
  type ChatImageAttachment,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Fragment, useSyncExternalStore, useState, useRef, useEffect, useContext } from "react";
import { View, Pressable } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { m } from "../../i18n/messages";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useNowMinuteMs } from "../../lib/clock";
import { useHardwareBack } from "../../lib/backHandler";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, environmentSession } from "../../state/session";
import { startOpeningEnvironmentThread } from "../../state/threads";
import { workspaceConnections } from "../../state/workspace";
import { ZEN_TYPE_ICONS, useCompactAge } from "./ZenOverviewRow";
import { useZenColors } from "./ZenStyle";

import { zenReading } from "./zenReading";
import { useEnvironmentScope } from "../../state/session";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { RegistryContext } from "@effect/atom-react";
import { ComposerEditor, type ComposerEditorHandle } from "../../native/T3ComposerEditor";
import { ScrollView } from "react-native";
import { ThreadHtmlRender } from "../threads/HtmlRenderWebView";
import { useWindowDimensions } from "react-native";
const controls = createAgendaControls(serverEnvironment, zenReading);
const agendaAtom = createAgendaAtom(
  workspaceConnections.environmentsAtom,
  serverEnvironment,
  environmentSession,
);
export function AgendaScreen() {
  const gt = useGT(),
    colors = useZenColors(),
    age = useCompactAge();
  const navigation = useNavigation();
  const previous = useNavigationState((state) => state.routes[state.index - 1]);
  const params = previous?.name === "Thread" ? previous.params : undefined;
  const current =
    params &&
    "threadId" in params &&
    "environmentId" in params &&
    typeof params.environmentId === "string" &&
    typeof params.threadId === "string"
      ? scopeThreadRef(EnvironmentId.make(params.environmentId), ThreadId.make(params.threadId))
      : null;
  const locale = useLocale();
  const data = useAtomValue(agendaAtom);
  const [selected, setSelected] = useState<"project" | "all">("project");
  const { scope, options } = agendaSwitch(m, current, selected);
  useSyncExternalStore(zenReading.subscribe, () => zenReading.snapshot().agendaHost);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const [collapsed, setCollapsed] = useState<number[]>([]);
  const reset = () => {
    setExpanded(null);
    setCollapsed([]);
  };
  const { items, subtitle, host, known } = agendaMenu(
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
  const { fontScale } = useWindowDimensions();
  const [paneWidth, setPaneWidth] = useState(0);
  const scopeWidth = 300 * fontScale;
  const inline =
    !!current &&
    !host &&
    paneWidth >= scopeWidth + 120 * fontScale + 48 * (items.length ? 5 : 4) + 32;
  const switcher = current ? (
    <SegmentedControl size="touch" options={options} selected={scope} onSelect={selectScope} />
  ) : null;
  const search = (text: string) => {
    reset();
    setQuery(text);
  };
  const { visible: scoped, source } = agendaView(
    data.rows,
    scope,
    current,
    useVisibleThreadShells(),
    data.hosts,
  );
  const filtered = filterAgenda(scoped, host, query);
  const { rows: visible, counts } = agendaList(filtered, collapsed);
  const toggleSection = (section: number) =>
    setCollapsed((before) =>
      before.includes(section) ? before.filter((id) => id !== section) : [...before, section],
    );
  const now = useNowMinuteMs();
  const insets = useSafeAreaInsets();
  useHardwareBack(expanded !== null, () => {
    setExpanded(null);
    return true;
  });
  const keys = reviewQueue(filtered.filter((row) => row.kind !== "decide" || source(row)));
  const review = () =>
    navigation.dispatch(StackActions.push("AgendaReview", { keys, scope, current }));
  const openRow = (row: AgendaRow) =>
    navigation.dispatch(StackActions.push("AgendaReview", { keys: [row.key], scope, current }));
  return (
    <View
      onLayout={(e) => setPaneWidth(e.nativeEvent.layout.width)}
      className="flex-1"
      style={{ backgroundColor: colors.bg }}
    >
      <AppBar
        title={gt`Agenda`}
        titleContent={
          inline ? (
            <View className="flex-row items-center justify-between">
              <Text style={{ fontSize: 20, color: colors.ink }}>{gt`Agenda`}</Text>
              <View style={{ width: scopeWidth }}>{switcher}</View>
            </View>
          ) : null
        }
        subtitle={subtitle}
        search={{
          value: query,
          onChangeText: search,
          placeholder: gt`Search`,
          mode: "collapsible",
        }}
        menus={[
          ...(items.length
            ? [{ title: gt`Filter`, icon: "line.3.horizontal.decrease" as const, items }]
            : []),
          {
            title: gt`More`,
            icon: "ellipsis",
            items: [
              {
                id: "suggestions",
                icon: "text.bubble.fill",
                title: m(suggestionsTitle),
                onPress: () =>
                  navigation.dispatch(
                    StackActions.push("AgendaSuggestions", { scope, current, host }),
                  ),
              },
            ],
          },
        ]}
        onBack={() => (expanded ? setExpanded(null) : navigation.goBack())}
        actions={
          keys.length
            ? [{ accessibilityLabel: gt`Review`, icon: "play.fill", onPress: review }]
            : []
        }
      />
      {!inline && switcher && (
        <View className="px-4 self-end w-full" style={{ maxWidth: 332 * fontScale }}>
          {switcher}
        </View>
      )}
      <LegendList
        ListHeaderComponent={
          <>
            {data.unavailable
              .filter(
                ({ environmentId }) =>
                  (scope === "all" || current?.environmentId === environmentId) &&
                  (!host || host === environmentId),
              )
              .map(({ environmentId, host }) => (
                <Text
                  key={environmentId}
                  className="px-4 py-1"
                  style={{ fontSize: 13, color: colors.muted }}
                >{gt`Unavailable: ${{ host }}`}</Text>
              ))}
          </>
        }
        renderScrollComponent={NativeScrollView}
        key={JSON.stringify([scope, host])}
        data={visible}
        extraData={expanded}
        keyExtractor={(row) => row.key}
        estimatedItemSize={64}
        contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}
        ListEmptyComponent={
          <Text className="p-4">{data.known && known ? gt`No items` : gt`Unavailable`}</Text>
        }
        renderItem={({ item: row, index }) => {
          const section = agendaSection(row),
            open = row.key === expanded;
          const brief = agendaBrief(row);
          const detail = agendaDetail(row, now, locale),
            owner = source(row),
            original = source(row, true);
          const secondary = agendaPreview(row, brief, detail);
          const disclose = () => setExpanded(open ? null : row.key);
          const canOpen = row.available && (row.kind !== "decide" || !!owner) && section <= 1;
          const show = canOpen ? () => openRow(row) : disclose;
          const pages = canOpen ? agendaPreviews(row) : [];
          const previews = pages.length;
          const preview = () => {
            if (
              !row.threadId ||
              !readEnvironmentScope(row.environmentId, AuthOrchestrationReadScope)
            )
              return;
            const page =
              row.visuals[agendaVisualIndex(row, zenReading.snapshot().choices[row.key])] ??
              pages[0];
            if (!page) return;
            const { attachmentId, title } = page;
            navigation.navigate("ThreadAttachment", {
              environmentId: String(row.environmentId),
              threadId: String(row.threadId),
              attachmentId,
              name: htmlRenderFileName(title),
              mimeType: "text/html",
              sizeBytes: "0",
              htmlRender: "1",
            });
          };
          const closed = collapsed.includes(section);
          const color = [colors.gold, colors.mint, colors.muted, colors.zen, colors.muted][section];
          return (
            <View>
              {(index === 0 || agendaSection(visible[index - 1]!) !== section) && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: !closed }}
                  className="min-h-[48px] flex-row items-center gap-2 px-4"
                  style={{ backgroundColor: colors.panel }}
                  onPress={() => toggleSection(section)}
                >
                  <SymbolView
                    name={closed ? "chevron.right" : "chevron.down"}
                    size={12}
                    tintColor={colors.muted}
                  />
                  <Text style={{ color: colors.muted, fontSize: 13 }}>
                    {m(agendaSections[section]!)} {String(counts.get(section))}
                  </Text>
                </Pressable>
              )}
              {!closed && (
                <View className="flex-row items-center pr-4">
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={[gt`Details`, brief.heading].join(" ")}
                    accessibilityState={{ expanded: open }}
                    className="min-h-[48px] w-[48px] items-center justify-center"
                    onPress={disclose}
                  >
                    <SymbolView
                      name={
                        open
                          ? "chevron.down"
                          : row.kind === "decide"
                            ? "questionmark.circle"
                            : ZEN_TYPE_ICONS[
                                row.kind === "request"
                                  ? "owed"
                                  : row.kind === "held"
                                    ? "status"
                                    : row.kind
                              ]
                      }
                      size={16}
                      tintColor={color}
                    />
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    className="flex-1 min-h-[48px] flex-row items-center gap-2 py-1.5 border-b"
                    style={{ borderColor: colors.line }}
                    onPress={show}
                  >
                    <View className="flex-1">
                      <Text
                        style={{
                          fontSize: open ? 18 : 15,
                          lineHeight: open ? 24 : 20,
                          color: colors.ink,
                        }}
                        numberOfLines={open ? 0 : 2}
                      >
                        {brief.heading}
                      </Text>
                      {!open && secondary && (
                        <Text numberOfLines={1} style={{ color: colors.muted, fontSize: 13 }}>
                          {markdownLinkLabels(secondary)}
                        </Text>
                      )}
                    </View>
                    <Text style={{ color: colors.muted, fontSize: 12 }}>
                      {age((now - Date.parse(row.at)) / 60000)}
                    </Text>
                  </Pressable>
                  {previews > 0 && (
                    <Pressable
                      accessibilityRole="button"
                      onPress={preview}
                      className="min-h-[48px] min-w-[48px] justify-center pl-2"
                    >
                      <Text
                        style={{ fontSize: 13, color: colors.zen }}
                      >{gt`${{ previews }} mocks`}</Text>
                    </Pressable>
                  )}
                </View>
              )}
              {!closed && open && (
                <View className="gap-2 px-4 pb-4 pl-11">
                  <BriefBody key={row.key} row={row} brief={brief} visual={false}>
                    {detail.eta && <Text style={{ color }}>{detail.eta}</Text>}
                    {row.threadId && <AgendaSourceLink thread={owner} />}

                    {detail.context && <Text>{markdownLinkLabels(detail.context)}</Text>}
                    {detail.changes.length > 0 && (
                      <Text className="font-t3-medium">{gt`What changed?`}</Text>
                    )}
                    {detail.changes.map((line) => (
                      <Text key={line}>{markdownLinkLabels(line)}</Text>
                    ))}
                    {detail.original && (
                      <>
                        <Text className="font-t3-medium">{gt`Original request`}</Text>
                        <Text className="border-l-2 pl-2" style={{ borderColor: colors.line }}>
                          {markdownLinkLabels(detail.original)}
                        </Text>
                        {original && row.messageId && row.requestId ? (
                          <SourceExcerpt
                            key={JSON.stringify([row.key, row.sourceRevision, row.messageId])}
                            row={row}
                          />
                        ) : original ? (
                          <AgendaSourceLink thread={null} />
                        ) : null}
                        {original !== owner && <AgendaSourceLink thread={original} />}
                      </>
                    )}
                  </BriefBody>
                </View>
              )}
            </View>
          );
        }}
      />
    </View>
  );
}

function SourceExcerpt({ row }: { row: AgendaRow }) {
  const registry = useContext(RegistryContext);
  const [text, setText] = useState<string | null | undefined>();
  const controller = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel a pending read on collapse or revision change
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
  const gt = useGT(),
    colors = useZenColors();
  return (
    <Pressable
      className="min-h-[48px] justify-center"
      onPress={() => {
        if (text === undefined || text === null) void read();
        else {
          controller.current?.abort();
          setText(undefined);
        }
      }}
    >
      <Text style={{ color: colors.zen }}>
        {text === undefined
          ? gt`Original message`
          : text === null
            ? gt`Source unavailable`
            : text || gt`Loading…`}
      </Text>
    </Pressable>
  );
}
function AgendaSourceLink({
  thread,
}: {
  thread: ReturnType<ReturnType<typeof agendaView>["source"]>;
}) {
  const colors = useZenColors(),
    gt = useGT(),
    navigation = useNavigation();
  return thread ? (
    <Pressable
      accessibilityRole="link"
      className="min-h-[48px] justify-center"
      onPress={() => {
        if (!readEnvironmentScope(thread.environmentId, AuthOrchestrationReadScope)) return;
        startOpeningEnvironmentThread(thread.environmentId, thread.id);
        navigation.dispatch(
          StackActions.push("Thread", {
            environmentId: thread.environmentId,
            threadId: thread.id,
          }),
        );
      }}
    >
      <Text style={{ color: colors.zen }}>{thread.title}</Text>
    </Pressable>
  ) : (
    <Text>{gt`Source unavailable`}</Text>
  );
}
function AgendaDock(props: { row: AgendaRow; close: () => void }) {
  const secret = agendaSecret(props.row);
  if (secret)
    return <LapsedSecretControls key={props.row.key} info={secret} topic={props.row.key} />;
  if (props.row.runtime && props.row.threadId)
    return (
      <RuntimeDock
        item={props.row.runtime}
        environmentId={props.row.environmentId}
        threadId={props.row.threadId}
        title={props.row.title ?? props.row.text}
      />
    );
  const { row } = props;
  if (!agendaSubmitAction(row) && !(row.url && isWebUrl(row.url))) return null;
  return <InfoDock {...props} />;
}
function InfoDock({ row, close }: { row: AgendaRow; close: () => void }) {
  const registry = useContext(RegistryContext);
  const { key } = row;
  const state = useSyncExternalStore(zenReading.subscribe, zenReading.snapshot);
  const option = state.choices[key],
    reply = state.replies?.[key] ?? "";
  const pending = useSyncExternalStore(controls.subscribe, () => controls.pending(key));
  const canAct = useEnvironmentScope(row.environmentId, AuthOrchestrationOperateScope);
  const gt = useGT(),
    colors = useZenColors(),
    insets = useSafeAreaInsets();

  const { environmentId, threadId } = row;
  const ownerKey = environmentId + ":agenda-" + JSON.stringify([threadId, row.id]);
  const [folded, setFolded] = useState(false);
  const [picking, setPicking] = useState(false);
  const [selection, setSelection] = useState({ start: reply.length, end: reply.length });
  const readDraftMessage = () => zenReading.snapshot().replies?.[key] ?? "";
  const [error, setError] = useState<string | null>(null);
  const composing = row.kind === "decide" && row.deliveryFailures === null;
  const mounted = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Native pickers and uploads can return after navigation.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const ref = useRef<ComposerEditorHandle>(null);
  const { attachments } = useComposerDraft(ownerKey);
  const capabilities = useServerConfigs().get(environmentId)?.environment.capabilities;
  const remove = (id: string) => removeComposerDraftAttachment(ownerKey, id);
  const attach = async (kind: ComposerMediaSource | "files") => {
    if (pending || !canAct || picking) return;
    setPicking(true);
    // React Compiler cannot lower optional chains, conditionals or logical operators inside try.
    const maxUploadBytes = capabilities?.fileAttachments?.maxUploadBytes;
    const isActive = () =>
      mounted.current && readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
    let result: Awaited<ReturnType<typeof pickQuestionAttachments>> | null = null;
    try {
      result = await pickQuestionAttachments({
        key: ownerKey,
        kind,
        maxUploadBytes,
        isActive,
        append: (files) => appendComposerDraftAttachments(ownerKey, files),
      });
    } catch {
      setError(gt`Could not attach file`);
    }
    setPicking(false);
    if (result && (result.error || result.rejected))
      setError(result.error ?? gt`Too many attachments.`);
  };
  const voice = useVoiceInputController({
    ownerKey,
    environmentId,
    label: gt`Agenda`,
    readDraftMessage,
    selection,
    disabled: !canAct || pending,
    hidden: !composing,
    onChangeDraftMessage: (text) => zenReading.reply(key, text),
    onChangeSelection: (next) => {
      setSelection(next);
      ref.current?.setSelection(next);
    },
  });
  const busy = voice.blocksSubmission;
  const cancel = voice.cancel;
  const prepare = async () => {
    if (!threadId || !capabilities) return null;
    const result = await Effect.runPromise(
      prepareTurnAttachments({
        environmentId,
        attachments,
        supportsImageUploads: true,
        uploadAttachment: (file) => uploadComposerAttachmentShared(environmentId, file),
      }),
    );
    if (
      result.status !== "ready" ||
      !mounted.current ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      getComposerDraftSnapshot(ownerKey).attachments !== attachments
    )
      return null;
    const references = result.attachments.filter(
      (file): file is ChatFileAttachment | ChatImageAttachment =>
        typeof file.id === "string" && !("dataUrl" in file),
    );
    if (references.length !== attachments.length) return null;
    return { threadId, attachments: references };
  };

  const recording = voice.state.phase === "recording";
  const locked = pending || !canAct || picking || busy;
  const disabled =
    locked ||
    ((row.kind === "decide" || row.deliveryFailures !== null) &&
      !agendaSubmission(row, option, reply));
  const pick = (value: string) => {
    if (locked) return;
    zenReading.choose(key, value === option ? null : value);
    if (value === option) ref.current?.focus();
  };
  const submit = async () => {
    if (disabled) return;
    setError(null);
    const upload = composing && attachments.length ? prepare : undefined;
    let sent: boolean | null = null;
    try {
      sent = await controls.submit(registry, row, upload);
    } catch {
      setError(gt`Failed`);
    }
    if (sent === null) return;
    if (sent) {
      if (composing) for (const file of attachments) remove(file.id);
      if (mounted.current) close();
    } else if (attachments.length) setError((before) => before ?? gt`Failed`);
  };
  const status = state.delivery?.[key]?.state;
  return (
    <View
      style={{ maxHeight: "54%", paddingBottom: insets.bottom, backgroundColor: colors.bg }}
      className="px-3"
    >
      {composing && !!row.options?.length && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Choices`}
          accessibilityState={{ expanded: !folded }}
          className="min-h-[48px] items-end justify-center"
          onPress={() => setFolded(!folded)}
        >
          <SymbolView
            name={folded ? "chevron.up" : "chevron.down"}
            size={16}
            tintColor={colors.muted}
          />
        </Pressable>
      )}
      {composing && attachments.length > 0 && (
        <ScrollView
          horizontal
          style={{ height: 48, flexGrow: 0 }}
          keyboardShouldPersistTaps="handled"
        >
          {attachments.map((file) => (
            <Pressable
              key={file.id}
              accessibilityRole="button"
              accessibilityLabel={gt`Remove ${{ name: file.name }}`}
              disabled={locked}
              onPress={() => remove(file.id)}
              className="min-h-[48px] flex-row items-center gap-2 px-2"
            >
              <Text style={{ color: colors.zen }}>{file.name}</Text>
              <SymbolView name="xmark" size={14} tintColor={colors.muted} />
            </Pressable>
          ))}
        </ScrollView>
      )}
      {(voice.state.error || error) && (
        <Text style={{ color: colors.red }}>{voice.state.error ?? error}</Text>
      )}
      {composing && !folded && (
        <ScrollView keyboardShouldPersistTaps="handled">
          {row.options?.map((value) => {
            const label = readOptionLabel(value);
            const picked = value === option;
            return (
              <Pressable
                key={value}
                accessibilityRole="button"
                accessibilityState={{ selected: option === value }}
                disabled={locked}
                onPress={() => pick(value)}
                className="min-h-[48px] flex-row items-center gap-2 border-b px-1 py-1"
                style={{
                  borderColor: colors.line,
                }}
              >
                <SymbolView
                  name={picked ? "checkmark.circle.fill" : "circle.dashed"}
                  size={19}
                  tintColor={picked ? colors.mint : colors.muted}
                />
                <Text
                  className="shrink"
                  style={{ fontSize: 16, lineHeight: 21, color: picked ? colors.mint : colors.ink }}
                >
                  {markdownLinkLabels(label.label)}
                </Text>
                {label.recommended && (
                  <Text className="shrink" style={{ fontSize: 12, color: colors.mint }}>
                    {gt`Recommended`}
                    {label.certainty !== null ? ` · ${label.certainty}%` : ""}
                  </Text>
                )}
              </Pressable>
            );
          })}
        </ScrollView>
      )}
      {row.deliveryFailures !== null && <Text>{gt`Delivery unknown`}</Text>}
      {status && (
        <Text style={{ color: colors.red }}>
          {status === "unconfirmed" ? gt`Delivery unknown` : gt`Failed`}
        </Text>
      )}
      <View
        className="flex-row items-center my-1 rounded-full border"
        style={{ borderColor: colors.line, backgroundColor: colors.panel }}
      >
        {row.url && isWebUrl(row.url) && (
          <Pressable
            className="min-h-[48px] justify-center"
            onPress={() => void tryOpenExternalUrl(row.url!)}
          >
            <Text style={{ color: colors.zen }}>{gt`Open`}</Text>
          </Pressable>
        )}
        {composing && (
          <ComposerAttachmentButton
            size="large"
            disabled={locked || !capabilities}
            supportsFiles
            onPickMedia={attach}
            onPickFiles={() => attach("files")}
          />
        )}
        {composing && (
          <ComposerEditor
            ref={ref}
            value={reply}
            editable={!locked}
            onChangeText={(value) => zenReading.reply(key, value)}
            onSelectionChange={setSelection}
            onSubmit={() => void submit()}
            enterBehavior="send"
            submitTitle={gt`Send answer`}
            style={{ height: 48, flex: 1 }}
            contentInsetVertical={8}
            maxInputChars={4000}
            placeholder={option ? gt`Optional note` : gt`Write your answer`}
          />
        )}
        {composing && (
          <>
            {busy && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Cancel`}
                onPress={cancel}
                className="size-[48px] items-center justify-center"
              >
                <SymbolView name="xmark" size={18} tintColor={colors.muted} />
              </Pressable>
            )}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={recording ? gt`Stop recording` : gt`Dictate`}
              disabled={!recording && (locked || !voice.isAvailable)}
              onPress={recording ? voice.stop : voice.start}
              className="size-[48px] items-center justify-center disabled:opacity-50"
            >
              <SymbolView
                name={recording ? "stop.fill" : busy ? "ellipsis" : "mic"}
                size={19}
                tintColor={recording ? colors.red : colors.muted}
              />
            </Pressable>
          </>
        )}
        {row.kind === "decide" && row.step !== "phone" && !pending && !row.deliveryFailures ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Send answer`}
            disabled={disabled}
            onPress={() => void submit()}
            className="h-[48px] w-[48px] justify-center items-center"
            style={{ opacity: disabled ? 0.5 : 1 }}
          >
            <View
              className="h-[34px] w-[34px] rounded-full items-center justify-center"
              style={{ backgroundColor: colors.zen }}
            >
              <SymbolView name="arrow.up" size={18} tintColor={colors.bg} />
            </View>
          </Pressable>
        ) : (
          agendaSubmitAction(row) && (
            <Pressable
              disabled={disabled}
              onPress={() => void submit()}
              className="min-h-[48px] justify-center px-2"
            >
              <Text style={{ color: disabled ? colors.muted : colors.zen }}>
                {pending
                  ? gt`Sending…`
                  : row.deliveryFailures
                    ? gt`Retry`
                    : agendaSubmitAction(row) === "done"
                      ? gt`Done`
                      : gt`Send answer`}
              </Text>
            </Pressable>
          )
        )}
      </View>
    </View>
  );
}

function BriefBody({
  row,
  brief,
  visual,
  children,
}: {
  row: AgendaRow;
  brief: ReturnType<typeof agendaBrief>;
  visual: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const colors = useZenColors(),
    gt = useGT();
  return (
    <>
      {!!brief.summary && (
        <Text style={{ color: colors.muted, fontSize: 15, lineHeight: 21 }}>{brief.summary}</Text>
      )}
      {brief.links.map(({ href, label }) =>
        isWebUrl(href) ? (
          <Pressable
            key={href}
            accessibilityRole="link"
            className="min-h-[48px] justify-center"
            onPress={() => void tryOpenExternalUrl(href)}
          >
            <Text style={{ color: colors.zen }}>{label}</Text>
          </Pressable>
        ) : null,
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Details`}
        accessibilityState={{ expanded: open }}
        className="min-h-12 android:min-h-[48px] flex-row items-center gap-1.5"
        onPress={() => setOpen(!open)}
      >
        <SymbolView
          name={open ? "chevron.down" : "chevron.right"}
          size={14}
          tintColor={colors.zen}
        />
        <Text style={{ color: colors.zen }}>{gt`Details`}</Text>
      </Pressable>
      {open && children}
      {visual && <AgendaVisual row={row} />}
    </>
  );
}
function AgendaVisual({ row }: { row: AgendaRow }) {
  const option = useSyncExternalStore(
    zenReading.subscribe,
    () => zenReading.snapshot().choices[row.key],
  );
  const page = row.visuals[agendaVisualIndex(row, option)];
  const gt = useGT();
  const colors = useZenColors();
  const { width } = useWindowDimensions();
  return page && row.threadId ? (
    <ThreadHtmlRender
      key={JSON.stringify([row.key, row.threadId, page.attachmentId])}
      agenda
      render={page}
      frameWidth={Math.max(1, width - 60)}
      environmentId={row.environmentId}
      threadId={row.threadId}
      iconColor={colors.zen}
    />
  ) : agendaVisualMissing(row, option) ? (
    <Text>{gt`Preview unavailable`}</Text>
  ) : null;
}
export function AgendaReviewScreen({ route }: StaticScreenProps<AgendaReviewParams>) {
  const { keys, scope, current } = route.params;
  const gt = useGT(),
    colors = useZenColors();
  const navigation = useNavigation();
  const shells = useVisibleThreadShells();
  const now = useNowMinuteMs();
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
  const brief = row && agendaBrief(row);
  const owner = row ? source(row) : null;
  const items = [
    ...(previous === null
      ? []
      : [
          {
            id: "previous",
            title: gt`Previous`,
            icon: "chevron.left",
            onPress: () => setIndex(previous),
          },
        ]),
    { id: "later", title: gt`Later`, icon: "chevron.right", onPress: advance },
    { id: "queue", title: gt`Queue`, icon: "list.bullet", onPress: () => navigation.goBack() },
  ];

  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  return (
    <View
      className="flex-1"
      style={{
        backgroundColor: colors.bg,
        paddingTop: insets.top,
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}
    >
      <View className="flex-row items-center pl-4 pr-1 min-h-[52px]">
        <View className="flex-1">
          <ScrollView
            key={row?.key}
            keyboardShouldPersistTaps="handled"
            style={{ maxHeight: Math.max(72, height * 0.25) }}
            contentContainerStyle={{ paddingVertical: 8 }}
          >
            <Pressable
              accessibilityRole="button"
              className="min-h-[48px] justify-center"
              onPress={() => brief && Dialog.alert(gt`Question`, brief.heading)}
            >
              <Text
                className="font-t3-medium"
                style={{ fontSize: 18, lineHeight: 24, color: colors.ink }}
              >
                {brief?.heading ?? gt`Unavailable`}
              </Text>
            </Pressable>
          </ScrollView>
        </View>
        <Menu
          title={gt`More`}
          accessibilityLabel={gt`More`}
          actions={items.map(({ id, title, icon }) => ({ id, title, image: icon }))}
          onPressAction={({ nativeEvent }) =>
            items.find((item) => item.id === nativeEvent.event)?.onPress()
          }
        >
          <View className="w-[48px] h-[48px] items-center justify-center">
            <SymbolView name="ellipsis" size={20} tintColor={colors.ink} />
          </View>
        </Menu>
      </View>
      <Fragment key={JSON.stringify([row?.key, row?.threadId])}>
        <ScrollView className="flex-1" keyboardShouldPersistTaps="handled">
          {row && detail && brief && (
            <View className="gap-3 px-4 py-2">
              <BriefBody key={row.key} row={row} brief={brief} visual={!!owner}>
                {detail.eta && <Text style={{ color: colors.muted }}>{detail.eta}</Text>}
                {row.threadId && <AgendaSourceLink thread={owner} />}
                {detail.context && <Text>{markdownLinkLabels(detail.context)}</Text>}
                {detail.changes.length > 0 && (
                  <Text className="font-t3-medium">{gt`What changed?`}</Text>
                )}
                {detail.changes.map((line) => (
                  <Text key={line}>{markdownLinkLabels(line)}</Text>
                ))}
                {detail.original && (
                  <>
                    <Text className="font-t3-medium">{gt`Original request`}</Text>
                    <Text>{markdownLinkLabels(detail.original)}</Text>
                  </>
                )}
                {source(row, true) && row.messageId && (
                  <SourceExcerpt
                    key={JSON.stringify([row.key, row.sourceRevision, row.messageId])}
                    row={row}
                  />
                )}
              </BriefBody>
            </View>
          )}
        </ScrollView>
        {row && <AgendaDock row={row} close={advance} />}
      </Fragment>
    </View>
  );
}

function RuntimeDock({
  item,
  environmentId,
  threadId,
}: {
  item: ZenRowItem;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  title: string;
}) {
  const navigation = useNavigation(),
    gt = useGT(),
    colors = useZenColors();
  const insets = useSafeAreaInsets();
  const open = () => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationReadScope)) return;
    startOpeningEnvironmentThread(environmentId, threadId);
    navigation.dispatch(StackActions.push("Thread", { environmentId, threadId }));
  };
  return (
    <ScrollView
      style={{ maxHeight: "54%" }}
      contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: insets.bottom }}
    >
      <ZenRowControls thread={{ environmentId, threadId }} item={item} />
      <Pressable className="min-h-[48px] justify-center" onPress={open}>
        <Text style={{ color: colors.zen }}>{gt`Open thread`}</Text>
      </Pressable>
    </ScrollView>
  );
}

const sessions = candidateSessions(serverEnvironment);
export function AgendaSuggestionsScreen({ route }: StaticScreenProps<AgendaSuggestionsParams>) {
  const navigation = useNavigation(),
    params = route.params;
  const colors = useZenColors(),
    insets = useSafeAreaInsets();
  const now = useNowMinuteMs(),
    compact = useCompactAge();
  const age = (at: string) => compact((now - Date.parse(at)) / 60000);
  const projects = useProjects(),
    shells = useVisibleThreadShells();
  const routeKey = useRoute().key;
  const push = () =>
    navigation.dispatch(
      StackActions.push("AgendaSuggestions", { ...params, sessionKey: routeKey }),
    );
  const data = useAtomValue(agendaAtom);
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const feeds = suggestionFeeds(params, environments, shells);
  const session = useAtomValue(sessions(params.sessionKey ?? routeKey));
  const state = useSyncExternalStore(session.subscribe, session.snapshot);
  const detailPage = params.sessionKey !== undefined;
  const writable = useEnvironmentScope(
    state.detail?.items[0]?.ref.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the mounted list owns the live subscriptions while its detail is pushed
  useEffect(() => {
    if (!detailPage) session.sync(feeds, data.hosts);
  }, [session, feeds, data.hosts, detailPage]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a native pop releases the excerpt and cancels pending reads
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
    <View className="flex-1" style={{ backgroundColor: colors.bg }}>
      <AppBar title={m(suggestionsTitle)} subtitle={subtitle} onBack={() => navigation.goBack()} />
      <LegendList
        renderScrollComponent={NativeScrollView}
        data={controls}
        keyExtractor={(row) => row.key}
        contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}
        renderItem={({ item: { title, subtitle: label, press, selected, body } }) => {
          const content = (
            <View className="flex-1 gap-1 px-4 py-2">
              {label && <Text style={{ fontSize: 13, color: colors.muted }}>{label}</Text>}
              <Text
                selectable={!!body}
                style={{
                  fontSize: body ? 16 : 15,
                  color: selected ? colors.mint : press && !state.busy ? colors.zen : colors.ink,
                }}
              >
                {title}
              </Text>
            </View>
          );
          return press ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected, disabled: state.busy }}
              disabled={state.busy}
              className="min-h-[48px] flex-row items-center"
              style={{ backgroundColor: selected ? colors.selected : colors.bg }}
              onPress={press}
            >
              {content}
              {selected && <SymbolView name="checkmark" size={16} tintColor={colors.mint} />}
            </Pressable>
          ) : (
            <View className="flex-row">{content}</View>
          );
        }}
      />
    </View>
  );
}
