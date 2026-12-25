import { msg } from "gt-react";
import { ClockIcon } from "lucide-react";

import { m, type MessageResolver } from "../../i18n/messages";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

export const OFFLINE_QUEUED_SEND_BANNER_ID = "offline-queued-composer-send";

/** Shown while a send waits for its environment to reconnect. */
export function offlineQueuedComposerSendBannerItem(
  input: { readonly onCancel: () => void },
  resolve: MessageResolver = m,
): ComposerBannerStackItem {
  return {
    id: OFFLINE_QUEUED_SEND_BANNER_ID,
    variant: "info",
    icon: <ClockIcon />,
    title: resolve(msg("Message queued")),
    description: resolve(msg("This message sends automatically once the environment is back.")),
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
