import { createFileRoute } from "@tanstack/react-router";

import { RequestsPage } from "../components/infoItems/RequestsPage";

export const Route = createFileRoute("/_chat/requests")({
  component: RequestsPage,
});
