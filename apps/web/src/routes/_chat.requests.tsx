import { createFileRoute, redirect } from "@tanstack/react-router";

// The Requests page became the Zen overview; old links and bookmarks land there.
export const Route = createFileRoute("/_chat/requests")({
  beforeLoad: () => {
    throw redirect({ to: "/zen/overview", replace: true });
  },
});
