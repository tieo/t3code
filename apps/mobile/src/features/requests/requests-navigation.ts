import { StackActions } from "@react-navigation/native";

import { rootNavigationRef } from "../../lib/rootNavigation";

/**
 * Drills into the Requests page on the root stack. Its entries sit in bars that may belong to
 * a column with a stack of its own, so it goes through the root container.
 */
export function openRequests() {
  rootNavigationRef.dispatch(StackActions.push("Requests"));
}
