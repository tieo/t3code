import { RegistryContext } from "@effect/atom-react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { attentionDeck } from "@t3tools/client-runtime/state/attention-deck";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { RunId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";
import { makeThreadFixture } from "~/test-fixtures";
import { AttentionDeckView } from "./AttentionDeck";

it("keeps the fourth answer while finding missing questions within its own request", async () => {
  const base = makeThreadFixture();
  const thread = {
    ...base,
    hasPendingUserInput: true,
    source: {
      ...base.source,
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("sizes"),
        kind: "user_input" as const,
        createdAt: base.source.createdAt,
      },
    },
  };
  const request = (id: string, count: number) => ({
    requestId: RuntimeRequestId.make(id),
    createdAt: thread.createdAt,
    dismissible: true,
    responseCapability: "message" as const,
    questions: Array.from({ length: count }, (_, i) => ({
      id: String(i),
      header: "Width",
      question: "Width " + i,
      options: [],
      multiSelect: false,
    })),
  });
  const deck = attentionDeck(
    [thread],
    () => ({
      userInputs: [request("sizes", 4), request("extra", 1)],
      approvals: [],
    }),
    thread.createdAt,
  );
  const sessionAtom = environmentSession.sessionStateAtom(thread.environmentId);
  const session = AsyncResult.success({
    authenticated: true as const,
    auth: {
      policy: "loopback-browser" as const,
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "test",
    },
    scopes: [AuthOrchestrationOperateScope],
  });
  const registry = AtomRegistry.make({
    initialValues: [Atom.initialValue(sessionAtom, session, { skipInitialRun: true })],
  });
  const globalSessionNode = appAtomRegistry.ensureNode(sessionAtom);
  const previousSession = globalSessionNode.value();
  const unmountSession = appAtomRegistry.mount(sessionAtom);
  globalSessionNode.setInitialValue(session);
  try {
    await using _screen = await render(
      <RegistryContext value={registry}>
        <AttentionDeckView deck={deck} onClose={() => {}} />
      </RegistryContext>,
    );
    const next = page.getByLabelText("Next", { exact: true });
    await expect.element(page.getByText("1 / 5")).toBeVisible();
    for (let i = 0; i < 3; i++) {
      await expect.element(next).toBeEnabled();
      await next.click();
      await expect.element(page.getByText(`${i + 2} / 5`)).toBeVisible();
    }
    const answer = page.getByRole("textbox", { name: /^Message/ });
    await expect.element(answer).toBeVisible();
    expect(answer.element().closest("[data-chat-composer-main-surface]")).not.toBeNull();
    await answer.fill("33");
    await page
      .getByRole("button", { name: /^Next( question)?$/ })
      .and(page.getByText(/^Next( question)?$/))
      .click();
    await expect.element(page.getByText("1 / 5")).toBeVisible();
    for (let i = 0; i < 3; i++) {
      await answer.fill(String(i + 1));
      await next.click();
    }
    await expect.element(page.getByText("4 / 5")).toBeVisible();
    expect(answer.element().textContent?.trim()).toBe("33");
    await expect.element(page.getByRole("button", { name: /^Submit( answers?)?$/ })).toBeEnabled();
    await next.click();
    await expect.element(page.getByText("5 / 5")).toBeVisible();
    expect(answer.element().textContent?.trim()).toBe("");
  } finally {
    globalSessionNode.setInitialValue(previousSession);
    unmountSession();
    registry.dispose();
  }
});

// state:ui.content=ready,empty
it("renders result cards and opens their file links on the source thread", async () => {
  const base = makeThreadFixture();
  const runId = RunId.make("result-1");
  const thread = {
    ...base,
    title: "Real Markdown result card",
    latestRun: {
      runId,
      status: "completed" as const,
      requestedAt: base.createdAt,
      startedAt: base.createdAt,
      completedAt: base.createdAt,
      assistantMessageId: null,
      errorMessage: null,
    },
    source: {
      ...base.source,
      latestRunId: runId,
      latestRunCompletedAt: base.source.createdAt,
      attention: {
        kind: "result" as const,
        runId,
        sourceRunId: runId,
        summary:
          "**Cards** verified on `b4162f86b0a`\n\n[Home resource ranking](/tmp/ranking.md:12)",
      },
      settledAt: null,
      settledOverride: null,
    },
  };
  const deck = attentionDeck([thread], () => null, thread.createdAt);
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(
        environmentSession.sessionStateAtom(thread.environmentId),
        AsyncResult.success({
          authenticated: true,
          auth: {
            policy: "loopback-browser",
            bootstrapMethods: [],
            sessionMethods: [],
            sessionCookieName: "test",
          },
          scopes: [AuthOrchestrationOperateScope],
        }),
      ),
    ],
  });
  const close = vi.fn();
  const root = createRootRoute({
    component: () => <AttentionDeckView deck={deck} onClose={close} />,
  });
  const threadRoute = createRoute({
    getParentRoute: () => root,
    path: "/$environmentId/$threadId",
  });
  const router = createRouter({
    routeTree: root.addChildren([threadRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
    disableGlobalCatchBoundary: true,
  });
  const settings = getClientSettings();
  const panels = useRightPanelStore.getState();
  __setClientSettingsForTests({ ...settings, fileLinkOpenTarget: "panel" });
  try {
    await using _screen = await render(
      <RegistryContext value={registry}>
        <RouterProvider router={router} />
      </RegistryContext>,
      { router: false },
    );
    await expect.element(page.getByRole("button", { name: "Settle" })).toBeEnabled();
    await expect.element(page.getByRole("button", { name: "Close" })).toBeEnabled();
    expect(document.querySelector("[data-slot='composer-shell']")).not.toBeNull();
    expect(document.querySelector("[data-chat-composer-main-surface='true']")).not.toBeNull();
    expect(document.querySelector("nav")?.textContent).not.toContain("**");
    expect(document.querySelector("nav")?.textContent).not.toContain("`");
    expect(document.querySelector("strong")?.textContent).toBe("Cards");
    expect(document.querySelector("code")?.textContent).toBe("b4162f86b0a");
    await page.getByRole("link", { name: /Home resource ranking/ }).click();
    expect(close).toHaveBeenCalledOnce();
    const key = scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id });
    await expect
      .poll(() => router.state.location.pathname)
      .toBe(`/${thread.environmentId}/${thread.id}`);
    await expect
      .poll(() => useRightPanelStore.getState().byThreadKey[key]?.surfaces)
      .toContainEqual(
        expect.objectContaining({ kind: "file", relativePath: "/tmp/ranking.md", revealLine: 12 }),
      );
  } finally {
    useRightPanelStore.setState(panels);
    __setClientSettingsForTests(settings);
    registry.dispose();
  }
});
