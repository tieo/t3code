import { createFileRoute, redirect } from "@tanstack/react-router";

// The Requests page became the Agenda, an overlay on the chat; old links and bookmarks land on the chat.
export const Route = createFileRoute("/_chat/requests")({
  beforeLoad: () => {
    throw redirect({ to: "/", replace: true });
  },
});
