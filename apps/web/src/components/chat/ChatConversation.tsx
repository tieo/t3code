import { HeadphonesIcon } from "lucide-react";
import { useGT } from "gt-react";
import { useRef, useState } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/models";
import { useAssistantMessageText } from "~/state/entities";
import { Button } from "../ui/button";
import { ZenConversation } from "./ZenConversation";
import { ChatHandsFree } from "./ChatHandsFree";
import { handsFreeReply } from "./chatHandsFree.logic";
import type { MessageId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

export function ChatConversation({
  threadKey,
  thread,
  rows,
  runs,
  projectId,
  canSpeak,
  active,
  onActiveChange,
  send,
}: {
  readonly threadKey: string;
  readonly thread: ScopedThreadRef;
  readonly rows: readonly ThreadStructureVisibleTurnItem[];
  readonly runs: readonly OrchestrationV2Run[];
  readonly projectId: ProjectId | null;
  readonly canSpeak: boolean;
  readonly active: boolean;
  readonly onActiveChange: (active: boolean) => void;
  readonly send: (threadKey: string, text: string, messageId: MessageId) => Promise<void>;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const gt = useGT();
  const restoreFocus = useRef(false);
  const focusTrigger = useStableCallback((button: HTMLButtonElement | null) => {
    if (button && restoreFocus.current) {
      restoreFocus.current = false;
      button.focus({ preventScroll: true });
    }
  });
  const [sentMessage, setSentMessage] = useState<MessageId | null>(null);
  const replyId = sentMessage === null ? undefined : handsFreeReply(sentMessage, runs, rows);
  const reply = useAssistantMessageText(thread, replyId ?? undefined);
  if (!active && sentMessage !== null) {
    setSentMessage(null);
  }
  const responses = rows.filter(({ item }) => item.type === "assistant_message" && !item.streaming);
  const selectedIndex = responses.findIndex(({ item }) => item.id === selectedId);
  const index = selectedIndex < 0 ? responses.length - 1 : selectedIndex;
  const response = responses[index];
  const text = useAssistantMessageText(thread, response?.item.id)?.trim() ?? "";
  if (canSpeak && active) {
    return (
      <ChatHandsFree
        threadKey={threadKey}
        thread={thread}
        projectId={projectId}
        replyTo={sentMessage}
        reply={replyId === null ? null : reply?.trim() || undefined}
        send={(message, id) => send(threadKey, message, id)}
        onSent={setSentMessage}
        onClose={() => {
          restoreFocus.current = true;
          onActiveChange(false);
          setSentMessage(null);
          setSelectedId(null);
        }}
      />
    );
  }
  if (canSpeak) {
    return (
      <Button
        size="icon-sm"
        variant="ghost-muted"
        aria-label={gt`Conversation mode`}
        ref={focusTrigger}
        onClick={() => onActiveChange(true)}
      >
        <HeadphonesIcon />
      </Button>
    );
  }
  if (response === undefined) return null;

  return (
    <ZenConversation
      cardKey={`${threadKey}:${response.item.id}`}
      environmentId={thread.environmentId}
      lines={[text]}
      optionCount={0}
      canStep={responses.length > 1}
      canPrevious={index > 0}
      canNext={index + 1 < responses.length}
      onStep={(direction) => setSelectedId(responses[index + direction]?.item.id ?? null)}
      onClose={() => setSelectedId(null)}
      placement="under-trigger"
    />
  );
}
