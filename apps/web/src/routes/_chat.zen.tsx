import { createFileRoute } from "@tanstack/react-router";

import { ZenView } from "../components/zen/ZenView";

export const Route = createFileRoute("/_chat/zen")({
  component: ZenView,
});
