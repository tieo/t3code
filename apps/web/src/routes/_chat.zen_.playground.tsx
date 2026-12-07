import { createFileRoute, lazyRouteComponent, notFound } from "@tanstack/react-router";

// Development only, so production builds drop the playground's import.
export const Route = createFileRoute("/_chat/zen_/playground")({
  beforeLoad: () => {
    if (!import.meta.env.DEV) throw notFound();
  },
  component: import.meta.env.DEV
    ? lazyRouteComponent(() => import("../components/zen/ZenPlayground"), "ZenPlayground")
    : () => null,
});
