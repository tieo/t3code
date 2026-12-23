import { useComposerDraftStore } from "../composerDraftStore";
import { Outlet, createFileRoute, redirect } from "@tanstack/react-router";
import { useState } from "react";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";

import { Agenda } from "../components/agenda/Agenda";
import { ThreadRouteView } from "../components/ThreadRouteView";
import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import { ConversationPresentationContext } from "../components/chat/ConversationPresentationContext";
import { Button } from "../components/ui/button";
import { useStableCallback } from "../hooks/useStableCallback";
import { isAppModalPage, useNavigateToMainApp } from "../components/sidebar/mainAppLocation";
import { SidebarInset } from "../components/ui/sidebar";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { retainThreadFindForRoute } from "../components/chat/threadFindStore";
import { ThreadLinkPrompt } from "../components/promptLinks/ThreadLinkPrompt";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";

function ChatRouteLayout() {
  // Render both routes here so draft promotion keeps the same ChatView mounted.
  const gt = useGT();
  const leaveZen = useNavigateToMainApp();
  const [conversationThread, setConversationThread] = useState<string | null>(null);
  const [zenHost, setZenHost] = useState<HTMLElement | null>(null);
  const holdSession = useStableCallback((threadKey: string) => {
    setConversationThread(threadKey);
    return () => setConversationThread((active) => (active === threadKey ? null : active));
  });
  const { shownTarget, modalOpen, zenVoiceOpen } = useShownThreadRouteTarget(
    conversationThread !== null,
  );
  const draft = useComposerDraftStore((s) =>
    shownTarget?.kind === "draft" ? s.getDraftSession(shownTarget.draftId) : null,
  );
  return (
    <ConversationPresentationContext value={{ holdSession, zenHost }}>
      {shownTarget?.kind === "server" && !modalOpen && !zenVoiceOpen ? (
        <ThreadLinkPrompt threadRef={shownTarget.threadRef} />
      ) : null}
      <Agenda
        draft={draft}
        current={shownTarget?.kind === "server" ? shownTarget.threadRef : null}
      />
      {shownTarget ? (
        <ThreadRouteView target={shownTarget} background={modalOpen || zenVoiceOpen} />
      ) : modalOpen ? (
        <SidebarInset className="h-dvh" />
      ) : (
        <Outlet />
      )}
      {modalOpen ? <Outlet /> : null}
      {zenVoiceOpen ? (
        <section
          data-zen=""
          aria-label={gt`Conversation mode`}
          className="fixed inset-0 z-30 flex flex-col bg-background text-foreground"
        >
          <header
            className="drag-region flex h-13 shrink-0 items-center [&_button]:[-webkit-app-region:no-drag]"
            style={{ paddingInlineStart: "var(--workspace-controls-left)" }}
          >
            <Button
              size="icon-sm"
              variant="ghost-muted"
              aria-label={gt`Leave Zen`}
              onClick={leaveZen}
            >
              <XIcon />
            </Button>
          </header>
          <div
            className="grid min-h-0 flex-1 place-items-center overflow-auto scrollbar-gutter-both"
            ref={setZenHost}
          />
        </section>
      ) : null}
      <GlobalVoiceInputIndicator hidden={modalOpen || zenVoiceOpen} />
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
