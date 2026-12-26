import { useAtomValue } from "@effect/atom-react";
import { environmentThreadDetails } from "../../state/threads";
import { AgendaChatFeed } from "./AgendaChatFeed";
import { agendaChatMessages } from "./agendaModel";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

const FEED_LENGTH = 10;

/** The chat of one thread, read from the app's thread detail store. */
export function AgendaThreadChat(props: {
  readonly environmentId: string;
  readonly threadId: string;
}) {
  const items = useAtomValue(
    environmentThreadDetails.visibleTurnItemsAtom({
      environmentId: EnvironmentId.make(props.environmentId),
      threadId: ThreadId.make(props.threadId),
    }),
  );
  return (
    <AgendaChatFeed
      messages={agendaChatMessages(
        items.map((entry) => entry.item),
        FEED_LENGTH,
      )}
    />
  );
}
