import { useState } from "react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/models";
import { useAssistantMessageText } from "~/state/entities";
import { ZenConversation } from "../zen/ZenConversation";

export function ChatConversation({
  threadKey,
  thread,
  rows,
}: {
  readonly threadKey: string;
  readonly thread: ScopedThreadRef;
  readonly rows: readonly ThreadStructureVisibleTurnItem[];
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const responses = rows.filter(({ item }) => item.type === "assistant_message" && !item.streaming);
  const selectedIndex = responses.findIndex(({ item }) => item.id === selectedId);
  const index = selectedIndex < 0 ? responses.length - 1 : selectedIndex;
  const response = responses[index];
  const text = useAssistantMessageText(thread, response?.item.id)?.trim() ?? "";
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
    />
  );
}
