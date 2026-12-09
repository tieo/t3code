import { createFileRoute } from "@tanstack/react-router";

import { ZenOverviewPage } from "../components/zen/ZenOverviewPage";

export const Route = createFileRoute("/_chat/zen_/overview")({
  component: ZenOverviewPage,
});
