import { createFileRoute, redirect } from "@tanstack/react-router";

import { openAgenda } from "../components/agenda/agendaStore";
import { getMainAppHref } from "../components/sidebar/mainAppLocation";
import { zenOverviewSearchFromUrl } from "../components/zen/zenOverview.logic";

export const Route = createFileRoute("/_chat/zen_/overview")({
  validateSearch: zenOverviewSearchFromUrl,
  beforeLoad: ({ preload }) => {
    if (!preload) openAgenda();
    throw redirect({ href: getMainAppHref(), replace: true });
  },
});
