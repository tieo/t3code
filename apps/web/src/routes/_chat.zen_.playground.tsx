import { createFileRoute, notFound } from "@tanstack/react-router";

import { ZenPlayground } from "../components/zen/ZenPlayground";

// Development only. The router splits the component into its own chunk, which production never
// loads because the route is not found there.
export const Route = createFileRoute("/_chat/zen_/playground")({
  beforeLoad: () => {
    if (!import.meta.env.DEV) throw notFound();
  },
  component: ZenPlayground,
});
