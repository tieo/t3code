import { msg } from "gt-react";
import { ClockIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

const OFFLINE_QUEUED_SEND_BANNER_ID = "offline-queued-composer-send";

/** Shown while a send waits for its environment to reconnect. */
export function offlineQueuedComposerSendBannerItem(
  input: { readonly onCancel: () => void; readonly heldDestination?: string | undefined },
  resolve: MessageResolver,
): ComposerBannerStackItem {
  const heldDestination = input.heldDestination;
  return {
    id: OFFLINE_QUEUED_SEND_BANNER_ID,
    variant: "info",
    icon: <ClockIcon />,
    title: heldDestination
      ? resolve(msg("Message held at backup inbox"))
      : resolve(msg("Message queued")),
    description: heldDestination
      ? resolve(
          msg`Held at ${{ destination: heldDestination }}. Sends here automatically once this thread can take it again.`,
        )
      : resolve(msg("This message sends automatically once the environment is back.")),
    actions: (
      <Button
        size="xs"
        variant="ghost"
        onPointerDown={(event) => event.preventDefault()}
        onClick={input.onCancel}
      >
        {resolve(msg("Cancel"))}
      </Button>
    ),
  };
}
