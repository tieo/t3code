import { createFileRoute } from "@tanstack/react-router";

import { ZenOverviewPage } from "../components/zen/ZenOverviewPage";
import { zenOverviewSearchFromUrl } from "../components/zen/zenOverview.logic";

export const Route = createFileRoute("/_chat/zen_/overview")({
  validateSearch: zenOverviewSearchFromUrl,
  component: ZenOverviewPage,
});
