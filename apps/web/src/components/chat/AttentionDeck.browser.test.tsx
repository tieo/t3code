import { RegistryContext } from "@effect/atom-react";
import { attentionDeck } from "@t3tools/client-runtime/state/attention-deck";
import { installCardReviewCapture } from "@t3tools/client-runtime/state/card-review-capture";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { MessageId, RunId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { environmentSession } from "~/state/session";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { makeThreadFixture } from "~/test-fixtures";
import { AttentionDeckView } from "./AttentionDeck";

it.each([false, true])(
  "keeps answers while finding missing questions within their request (inline=%s)",
  async (inline) => {
    const base = makeThreadFixture();
    const thread = {
      ...base,
      hasPendingUserInput: true,
      source: {
        ...base.source,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make(`sizes-${inline}`),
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
        question: id.startsWith("extra") ? "Extra question" : "Width " + i,
        options: [],
        multiSelect: false,
      })),
    });
    const deck = attentionDeck(
      [thread],
      () => ({
        userInputs: [request(`sizes-${inline}`, 4), request(`extra-${inline}`, 1)],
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
      initialValues: [Atom.initialValue(sessionAtom, session)],
    });
    appAtomRegistry.ensureNode(sessionAtom).setInitialValue(session);
    try {
      await using _screen = await render(
        <RegistryContext value={registry}>
          <div className="flex h-[600px]">
            <aside>
              <button type="button">Switch chat</button>
            </aside>
            <div className="relative min-w-0 flex-1">
              <AttentionDeckView deck={deck} onClose={() => {}} inline={inline} />
            </div>
          </div>
        </RegistryContext>,
      );
      if (inline) {
        await expect.element(page.getByRole("region", { name: "Cards" })).toBeVisible();
        await page.getByRole("button", { name: "Switch chat" }).click();
        await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      }
      const next = (index: number) =>
        inline
          ? page.getByRole("button", {
              name: index === 4 ? "Extra question" : `Width ${index}`,
              exact: true,
            })
          : page.getByRole("button", { name: "Next", exact: true });
      await expect.element(page.getByText("1 / 5")).toBeVisible();
      for (let i = 0; i < 3; i++) {
        await expect.element(next(i + 1)).toBeEnabled();
        await next(i + 1).click();
        await expect.element(page.getByText(`${i + 2} / 5`)).toBeVisible();
      }
      const answer = inline
        ? page.getByRole("textbox", { name: /^Message/ })
        : page.getByRole("textbox", { name: "Your answer" });
      await answer.fill("33");
      await (
        inline
          ? page.getByRole("button", { name: /^Next( question)?$/ })
          : page.getByRole("button", { name: "Next question", exact: true })
      ).click();
      await expect.element(page.getByText("1 / 5")).toBeVisible();
      for (let i = 0; i < 3; i++) {
        await answer.fill(String(i + 1));
        await next(i + 1).click();
      }
      if (inline) {
        await expect.element(answer).toHaveTextContent("33");
      } else {
        await expect.element(answer).toHaveValue("33");
      }
      await expect
        .element(page.getByRole("button", { name: /^(Submit answers?|Submit)$/ }))
        .toBeEnabled();
      await next(4).click();
      if (inline) {
        await expect.element(answer).not.toHaveTextContent("33");
      } else {
        await expect.element(answer).toHaveValue("");
      }
    } finally {
      registry.dispose();
    }
  },
);

// state:ui.content=ready,empty
it("shows and journals a result while keeping the failed screenshot out of Cards", async () => {
  const base = makeThreadFixture();
  const runId = RunId.make("result-1");
  const failed = MessageId.make("original-screenshot");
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
      unansweredMessageIds: [failed],
      unansweredMessagePreviews: { [failed]: "55409.png" },
      attention: {
        kind: "result" as const,
        runId,
        sourceRunId: runId,
        summary: "**Cards** verified on `b4162f86b0a`",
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
  const review = Promise.withResolvers<string>();
  const stop = installCardReviewCapture({
    registry,
    surface: "web",
    deckAtom: Atom.make(deck),
    enabledEnvironments: Atom.make([thread.environmentId]),
    record: async ({ input }) => {
      review.resolve(input.sourceId);
      return true;
    },
  });
  try {
    await using _screen = await render(
      <RegistryContext value={registry}>
        <AttentionDeckView deck={deck} onClose={() => {}} />
      </RegistryContext>,
    );
    await expect.element(page.getByText("1 / 1")).toBeVisible();
    await expect.element(page.getByText("55409.png")).not.toBeInTheDocument();
    expect(await review.promise).toBe(runId);
    await expect.element(page.getByRole("button", { name: "Settle" })).toBeEnabled();
    await expect.element(page.getByRole("button", { name: "Close" })).toBeEnabled();
    expect(document.querySelector("[data-slot='composer-shell']")).not.toBeNull();
    expect(document.querySelector("[data-chat-composer-main-surface='true']")).not.toBeNull();
    expect(document.querySelector("nav")?.textContent).not.toContain("**");
    expect(document.querySelector("nav")?.textContent).not.toContain("`");
    expect(document.querySelector("strong")?.textContent).toBe("Cards");
    expect(document.querySelector("code")?.textContent).toBe("b4162f86b0a");
    await page.getByRole("button", { name: "Snooze thread" }).click();
    await expect.element(page.getByRole("menuitem", { name: "Custom…" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("menuitem", { name: "Custom…" })).not.toBeInTheDocument();
    await expect.element(page.getByText("1 / 1")).toBeVisible();
  } finally {
    stop();
    registry.dispose();
  }
});

it("commits a visual option on one click and opens the next question", async () => {
  const thread = makeThreadFixture();
  const requestId = RuntimeRequestId.make("tile-choice");
  const deck = attentionDeck(
    [
      {
        ...thread,
        hasPendingUserInput: true,
        source: {
          ...thread.source,
          pendingRuntimeRequest: {
            id: requestId,
            kind: "user_input",
            createdAt: thread.source.createdAt,
          },
        },
      },
    ],
    () => ({
      approvals: [],
      userInputs: [
        {
          requestId,
          createdAt: thread.createdAt,
          dismissible: true,
          responseCapability: "message",
          questions: [
            {
              id: "permit",
              header: "Display test",
              question: "Open the temporary test window?",
              options: [
                {
                  label: "Allow the test window",
                  description: "Open one temporary window and close it afterward.",
                },
                { label: "Skip the test", description: "Leave the desktop untouched." },
              ],
              multiSelect: false,
              decision: { context: "The test checks display detection." },
            },
            {
              id: "observation",
              header: "Observation",
              question: "What did you notice?",
              options: [],
              multiSelect: false,
            },
          ],
        },
      ],
    }),
    thread.createdAt,
  );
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
  try {
    await using _screen = await render(
      <RegistryContext value={registry}>
        <AttentionDeckView deck={deck} onClose={() => {}} inline />
      </RegistryContext>,
    );
    await expect.element(page.getByRole("textbox")).not.toBeInTheDocument();
    await page.getByRole("button", { name: /Allow the test window/ }).click();
    await expect.element(page.getByText("2 / 2")).toBeVisible();
    await expect.element(page.getByRole("textbox", { name: /^Message/ })).toBeVisible();
  } finally {
    registry.dispose();
  }
});
