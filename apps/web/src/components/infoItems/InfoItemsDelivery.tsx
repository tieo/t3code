import { type ClientInfoItem, undelivered } from "@t3tools/client-runtime/state/info-items";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type InfoItemId,
} from "@t3tools/contracts";
import { useEffect, useEffectEvent } from "react";

import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { useInfoItems } from "./useInfoItems";

const MARK_BATCH = 200;
// Items this window already reported received, so each goes once per window.
const deliveredSent = new Set<string>();

/** Tells each machine which of its items this client received. Mounted once, in the root. */
export function InfoItemsDelivery() {
  const { items } = useInfoItems();
  const machines = [...new Set(items.map((item) => item.environmentId))];
  return machines.map((environmentId) => (
    <InfoItemsDeliveryFor key={environmentId} environmentId={environmentId} items={items} />
  ));
}

/** A read-only client would be refused on every change, so it never asks. */
function InfoItemsDeliveryFor(props: {
  environmentId: EnvironmentId;
  items: ReadonlyArray<ClientInfoItem>;
}) {
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  return canOperate ? <InfoItemsDeliveryWith {...props} /> : null;
}

/** One machine's deliveries, for a client that may change its state. */
function InfoItemsDeliveryWith(props: {
  environmentId: EnvironmentId;
  items: ReadonlyArray<ClientInfoItem>;
}) {
  const markDelivered = useAtomCommand(serverEnvironment.markInfoItemsDelivered, {
    reportFailure: false,
  });
  const deliver = useEffectEvent((received: ReadonlyArray<ClientInfoItem>) => {
    const ids: InfoItemId[] = [];
    for (const item of undelivered(received)) {
      if (item.environmentId !== props.environmentId) continue;
      const sentKey = `${item.environmentId}\n${item.itemId}`;
      if (deliveredSent.has(sentKey)) continue;
      deliveredSent.add(sentKey);
      ids.push(item.itemId);
    }
    for (let start = 0; start < ids.length; start += MARK_BATCH) {
      const itemIds = ids.slice(start, start + MARK_BATCH);
      void markDelivered({ environmentId: props.environmentId, input: { itemIds } }).then(
        (result) => {
          if (result._tag !== "Failure") return;
          // A later list tries these again.
          for (const itemId of itemIds) deliveredSent.delete(`${props.environmentId}\n${itemId}`);
          console.warn("Could not mark info items delivered", {
            environmentId: props.environmentId,
            itemIds,
          });
        },
      );
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the server which items this client received
  useEffect(() => deliver(props.items), [props.items]);
  return null;
}
