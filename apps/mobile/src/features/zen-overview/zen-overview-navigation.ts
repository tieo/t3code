import { StackActions } from "@react-navigation/native";

import { rootNavigationRef } from "../../lib/rootNavigation";

/**
 * Drills into the Zen overview on the root stack. Its entries sit in bars that may belong to
 * a column with a stack of its own, so it goes through the root container.
 */
export function openZenOverview() {
  rootNavigationRef.dispatch(StackActions.push("ZenOverview"));
}
