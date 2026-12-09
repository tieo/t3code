import { useAtomValue } from "@effect/atom-react";
import { useEffect } from "react";

import { infoItemsAtom, markReceived } from "./requestsState.ts";

/** Tells each machine this device has its info items as they arrive, Requests open or not. */
export function InfoItemsDelivery() {
  const items = useAtomValue(infoItemsAtom, (read) => read.items);
  // Delivery is reported to the server, outside React.
  useEffect(() => markReceived(items), [items]);
  return null;
}
