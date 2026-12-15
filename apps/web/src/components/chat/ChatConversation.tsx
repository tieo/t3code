import { useState } from "react";
import type { MessageId, OrchestrationV2Run, ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/models";
import { useAssistantMessageText } from "~/state/entities";
import { ZenConversation } from "../zen/ZenConversation";
import { ChatHandsFree } from "./ChatHandsFree";
import { handsFreeReply } from "./chatHandsFree.logic";

export function ChatConversation({
  threadKey,
  thread,
  rows,
  runs,
  projectId,
  canSpeak,
  send,
}: {
  readonly threadKey: string;
  readonly thread: ScopedThreadRef;
  readonly rows: readonly ThreadStructureVisibleTurnItem[];
  readonly runs: readonly OrchestrationV2Run[];
  readonly projectId: ProjectId | null;
  readonly canSpeak: boolean;
  readonly send: (threadKey: string, text: string, messageId: MessageId) => Promise<void>;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [initialReply, setInitialReply] = useState<string | null>(null);
  const [sentMessage, setSentMessage] = useState<MessageId | null>(null);
  const replyId = sentMessage === null ? undefined : handsFreeReply(sentMessage, runs, rows);
  const reply = useAssistantMessageText(thread, replyId ?? undefined);
  if (!canSpeak && initialReply !== null) {
    setInitialReply(null);
    setSentMessage(null);
  }
  const responses = rows.filter(({ item }) => item.type === "assistant_message" && !item.streaming);
  const selectedIndex = responses.findIndex(({ item }) => item.id === selectedId);
  const index = selectedIndex < 0 ? responses.length - 1 : selectedIndex;
  const response = responses[index];
  const text = useAssistantMessageText(thread, response?.item.id)?.trim() ?? "";
  if (canSpeak && initialReply !== null) {
    return (
      <ChatHandsFree
        threadKey={threadKey}
        thread={thread}
        projectId={projectId}
        initialReply={initialReply}
        reply={replyId === null ? null : (reply?.trim() || undefined)}
        send={(message, id) => send(threadKey, message, id)}
        onSent={setSentMessage}
        onClose={() => {
          setInitialReply(null);
          setSentMessage(null);
          setSelectedId(null);
        }}
      />
    );
  }
  if (response === undefined) return null;

  return (
    <ZenConversation
      cardKey={`${threadKey}:${response.item.id}`}
      lines={[text]}
      optionCount={0}
      canStep={responses.length > 1}
      canPrevious={index > 0}
      canNext={index + 1 < responses.length}
      onStep={(direction) => setSelectedId(responses[index + direction]?.item.id ?? null)}
      onClose={() => setSelectedId(null)}
      placement="under-trigger"
      onHandsFree={canSpeak && text !== "" ? () => setInitialReply(text) : undefined}
    />
  );
}
