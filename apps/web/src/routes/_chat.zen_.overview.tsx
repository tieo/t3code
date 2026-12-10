import { createFileRoute } from "@tanstack/react-router";

import { ZenBoardPage } from "../components/zen/ZenBoardPage";
import { zenOverviewSearchFromUrl } from "../components/zen/zenOverview.logic";

export const Route = createFileRoute("/_chat/zen_/overview")({
  validateSearch: zenOverviewSearchFromUrl,
  component: ZenBoardPage,
});
