import { createFileRoute } from "@tanstack/react-router";

import { ZenView } from "../components/zen/ZenView";
import { zenOverviewSearchFromUrl } from "../components/zen/zenOverview.logic";

export const Route = createFileRoute("/_chat/zen_/overview")({
  validateSearch: zenOverviewSearchFromUrl,
  component: () => <ZenView queueOpen />,
});
