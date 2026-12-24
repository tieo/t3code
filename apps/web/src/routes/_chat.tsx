import { useComposerDraftStore } from "../composerDraftStore";
import { Outlet, createFileRoute, redirect } from "@tanstack/react-router";
import { useState } from "react";

import { Agenda } from "../components/agenda/Agenda";
import { ThreadRouteView } from "../components/ThreadRouteView";
import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import { ConversationPresentationContext } from "../components/chat/ConversationPresentationContext";
import { useStableCallback } from "../hooks/useStableCallback";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { SidebarInset } from "../components/ui/sidebar";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { retainThreadFindForRoute } from "../components/chat/threadFindStore";
import { ThreadLinkPrompt } from "../components/promptLinks/ThreadLinkPrompt";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";

function ChatRouteLayout() {
  // Render both routes here so draft promotion keeps the same ChatView mounted.
  const [conversationThread, setConversationThread] = useState<string | null>(null);
  const holdSession = useStableCallback((threadKey: string) => {
    setConversationThread(threadKey);
    return () => setConversationThread((active) => (active === threadKey ? null : active));
  });
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  const draft = useComposerDraftStore((s) =>
    shownTarget?.kind === "draft" ? s.getDraftSession(shownTarget.draftId) : null,
  );
  return (
    <ConversationPresentationContext value={{ holdSession }}>
      {shownTarget?.kind === "server" && !modalOpen ? (
        <ThreadLinkPrompt threadRef={shownTarget.threadRef} />
      ) : null}
      {shownTarget ? (
        <ThreadRouteView target={shownTarget} background={modalOpen} />
      ) : modalOpen ? (
        <SidebarInset className="h-dvh" />
      ) : (
        <Outlet />
      )}
      {modalOpen ? <Outlet /> : null}
      <Agenda
        draft={draft}
        current={shownTarget?.kind === "server" ? shownTarget.threadRef : null}
      />
      <GlobalVoiceInputIndicator hidden={modalOpen} />
    </ConversationPresentationContext>
  );
}

export const Route = createFileRoute("/_chat")({
  beforeLoad: async ({ context, location }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }
    return { appModalPage: isAppModalPage(location.pathname) };
  },
  component: ChatRouteLayout,
  // Every match carries the whole location's params, so this layout sees the thread route's too.
  onEnter: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onStay: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onLeave: () => retainThreadFindForRoute({ modalPage: false, threadRef: null }),
});

function retainThreadFindForRouteMatch(
  modalPage: boolean,
  params: Partial<Record<"environmentId" | "threadId", string>>,
) {
  const target = resolveThreadRouteTarget(params);
  retainThreadFindForRoute({
    modalPage,
    threadRef: target?.kind === "server" ? target.threadRef : null,
  });
}
