import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import { uuidv4 } from "../../lib/uuid";
import { createAgendaDrafts } from "./agendaDrafts";
import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";

/**
 * An answer is a chat message into the deciding thread, sent through the same outbox the
 * composer uses, so delivery, retry and offline holding behave as they do for any message.
 */
export const agendaDrafts = createAgendaDrafts({
  post: ({ target, text, attachments }) =>
    enqueueThreadOutboxMessage({
      environmentId: EnvironmentId.make(target.environmentId),
      threadId: ThreadId.make(target.threadId),
      messageId: MessageId.make(uuidv4()),
      commandId: CommandId.make(uuidv4()),
      text,
      attachments,
      dispatchMode: "queue",
      createdAt: new Date().toISOString(),
    }),
});
