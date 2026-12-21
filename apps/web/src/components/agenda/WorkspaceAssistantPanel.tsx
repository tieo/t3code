import { useAtomValue } from "@effect/atom-react";
import { agendaHosts } from "@t3tools/client-runtime/state/agenda";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  AudioLinesIcon,
  BotIcon,
  MessageCircleIcon,
  SendHorizontalIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useAgendaCall } from "~/speech/useAgendaCall";
import type { CallPhase } from "@t3tools/client-runtime/conversation/callMachine";
import { environmentSummaries } from "~/state/presentation";
import { useEnvironmentScope } from "~/state/session";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { isCallLive } from "./AgendaChrome";
import { ComposerSpeechControls } from "../chat/ComposerSpeechButton";
import { useEnvironmentSpeechInput } from "~/speech/useEnvironmentSpeechInput";
import { closeAgenda, consumeAgendaCallToggle, useAgenda } from "./agendaStore";
import { Tip } from "./Tip";

export function WorkspaceAssistantPanel({ initialHost }: { initialHost: string | null }) {
  const environments = useAtomValue(environmentSummaries.environmentsAtom);
  const hosts = agendaHosts(environments);
  const [owner, setOwner] = useState(() => initialHost ?? hosts[0]?.id ?? null);
  if (!owner && hosts[0]) setOwner(hosts[0].id);
  const host = hosts.find((entry) => entry.id === owner);
  return (
    <AssistantSession environmentId={host?.id ?? null} title={host?.title} key={host?.id ?? null} />
  );
}

export const assistantConversationDisabled = ({
  live,
  canSend,
  environmentId,
}: {
  live: boolean;
  canSend: boolean;
  environmentId: EnvironmentId | null;
}) => !environmentId || (!live && !canSend);

export const assistantStateKey = (phase: CallPhase, unavailable: boolean) => {
  if (unavailable) return "unavailable" as const;
  if (phase === "failed") return "failed" as const;
  return (
    {
      idle: "ready",
      starting: "starting",
      listening: "listening",
      hearing: "listening",
      transcribing: "transcribing",
      thinking: "thinking",
      speaking: "speaking",
      paused: "paused",
      typing: "typing",
      ended: "ready",
      failed: "failed",
    } satisfies Record<CallPhase, string>
  )[phase];
};

function AssistantSession({
  environmentId,
  title,
}: {
  environmentId: EnvironmentId | null;
  title: string | undefined;
}) {
  const gt = useGT();
  const canSend = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const { driver, state, items, sendText, restore } = useAgendaCall({ environmentId });
  const draft = useAgenda((s) => s.drafts.get(environmentId ?? "") ?? "");
  const setDraft = (value: string) => {
    if (!environmentId) return;
    const drafts = new Map(useAgenda.getState().drafts);
    if (value) drafts.set(environmentId, value);
    else drafts.delete(environmentId);
    useAgenda.setState({ drafts });
  };
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const live = isCallLive(state);
  const stateKey = assistantStateKey(state.phase, !environmentId);
  const stateLabel = {
    unavailable: gt`Unavailable`,
    failed: gt`Failed`,
    ready: gt`Ready`,
    starting: gt`Starting`,
    listening: gt`Listening`,
    transcribing: gt`Transcribing`,
    thinking: gt`Thinking`,
    speaking: gt`Speaking`,
    paused: gt`Paused`,
    typing: gt`Waiting for your answer`,
  }[stateKey];
  const toggle = useAgenda((s) => s.pendingCallToggle);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read the existing workspace conversation without creating a thread
  useEffect(() => {
    if (!environmentId) return;
    const controller = new AbortController();
    void restore(controller.signal).catch((error: unknown) => {
      if (!controller.signal.aborted) setFailure(String(error));
    });
    return () => controller.abort();
  }, [environmentId, restore]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the palette and keyboard shortcut control the same call
  useEffect(() => {
    if (!toggle || !environmentId) return;
    consumeAgendaCallToggle();
    if (isCallLive(driver.getState())) driver.end();
    else if (canSend && environmentId) void driver.start();
  }, [toggle, driver, canSend, environmentId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follow streamed replies only while the reader is at the bottom
  useEffect(() => {
    const element = scroll.current;
    if (element && follow.current && items.length) element.scrollTop = element.scrollHeight;
  }, [items]);
  const send = async () => {
    if (!canSend || pending || !draft.trim() || !environmentId) return;
    setPending(true);
    setFailure(null);
    follow.current = true;
    await sendText(draft)
      .then(() => {
        if (useAgenda.getState().drafts.get(environmentId) === draft) setDraft("");
      })
      .catch((error: unknown) => {
        setFailure(String(error));
      })
      .finally(() => setPending(false));
  };
  return (
    <aside
      data-agenda-panel=""
      aria-label={gt`Assistant`}
      className="fixed inset-0 z-[51] grid h-dvh min-w-0 grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden border-l bg-background text-foreground md:relative md:z-auto md:h-full md:w-(--agenda-width) md:shrink-0"
    >
      <header className="flex min-w-0 items-center gap-2 border-b px-3 py-2.5 text-sm">
        <BotIcon className="size-4 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium">{gt`Assistant`}</div>
          <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            <span className="truncate">{title}</span>
            <span
              className="inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-2xs leading-none text-muted-foreground"
              data-assistant-state={stateKey}
            >
              <span className="size-1.5 rounded-full bg-muted-foreground" aria-hidden />
              {stateLabel}
            </span>
          </div>
        </div>
        <Button size="icon-sm" variant="ghost" aria-label={gt`Close`} onClick={closeAgenda}>
          <XIcon />
        </Button>
      </header>
      <div
        ref={scroll}
        role="log"
        className="min-h-0 min-w-0 space-y-4 overflow-y-auto overscroll-contain px-3 py-4 text-sm wrap-anywhere"
        onScroll={(event) => {
          const node = event.currentTarget;
          follow.current = node.scrollHeight - node.clientHeight - node.scrollTop < 32;
        }}
      >
        {items.length === 0 ? (
          <div className="flex h-full min-h-48 flex-col items-center justify-center gap-3 px-6 text-center">
            <span className="grid size-10 place-items-center rounded-xl border bg-muted/30 text-muted-foreground">
              <MessageCircleIcon className="size-5" aria-hidden />
            </span>
            <div className="space-y-1">
              <p className="font-medium">{gt`How can I help?`}</p>
              <p className="text-sm text-muted-foreground">
                {gt`Ask about this session or send work to it.`}
              </p>
            </div>
          </div>
        ) : null}
        {items.map(({ item }) => {
          if (item.type === "user_message")
            return (
              <div
                key={item.id}
                className="ms-auto w-fit max-w-[90%] rounded-xl bg-muted px-3 py-2 whitespace-pre-wrap"
              >
                {item.text.replace(/^\[spoken\] /, "")}
              </div>
            );
          if (item.type === "assistant_message")
            return <ChatMarkdown key={item.id} text={item.text} cwd={undefined} />;
          return null;
        })}
      </div>
      <footer className="min-w-0 border-t bg-muted/10 p-2.5">
        {(!environmentId || failure) && (
          <div role="alert" className="mb-2 text-sm text-destructive">
            {failure ?? gt`Cannot reach the assistant`}
          </div>
        )}
        {live ? (
          <div role="status" className="mb-2 truncate text-xs text-muted-foreground">
            {gt`Conversation mode is active`}
          </div>
        ) : null}
        <form
          className="flex min-w-0 items-end gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <Textarea
            className="min-w-0 flex-1 resize-none"
            disabled={!environmentId || !canSend}
            autoFocus
            rows={1}
            size="sm"
            value={draft}
            aria-label={gt`Message`}
            placeholder={gt`Message`}
            onChange={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send();
              }
            }}
          />
          {environmentId ? (
            <AssistantSpeechControls
              environmentId={environmentId}
              draft={draft}
              setDraft={setDraft}
              disabled={!canSend}
            />
          ) : null}
          <Tip label={gt`Conversation mode`}>
            <Button
              type="button"
              size="icon-sm"
              variant={live ? "secondary" : "ghost"}
              aria-label={gt`Conversation mode`}
              aria-pressed={live}
              disabled={assistantConversationDisabled({ live, canSend, environmentId })}
              onClick={() => (live ? driver.end() : void driver.start())}
            >
              <AudioLinesIcon />
            </Button>
          </Tip>
          <Tip label={gt`Send`}>
            <Button
              type="submit"
              size="icon-sm"
              aria-label={gt`Send`}
              disabled={!canSend || !environmentId || pending || !draft.trim()}
            >
              <SendHorizontalIcon />
            </Button>
          </Tip>
        </form>
      </footer>
    </aside>
  );
}

function AssistantSpeechControls({
  environmentId,
  draft,
  setDraft,
  disabled,
}: {
  environmentId: EnvironmentId;
  draft: string;
  setDraft: (value: string) => void;
  disabled: boolean;
}) {
  const gt = useGT();
  const speech = useEnvironmentSpeechInput({
    environmentId,
    ownerKey: `assistant:${environmentId}`,
    disabled,
    readsActivity: false,
    allowDraftEdits: true,
    readDraft: () => ({ text: draft, selection: { start: draft.length, end: draft.length } }),
    commitDraft: (text) => setDraft(text),
    label: gt`Assistant`,
    presented: true,
  });
  return (
    <ComposerSpeechControls
      floatingStatus
      state={speech.state}
      rawAudio={speech.rawAudio}
      disabled={disabled || speech.busyElsewhere}
      onStart={() => void speech.start()}
      onPrewarm={speech.prewarm}
      onStop={() => void speech.stop()}
      onCancel={() => speech.cancel()}
      onSkipPostProcessing={() => speech.skipPostProcessing()}
      size="compact"
    />
  );
}
