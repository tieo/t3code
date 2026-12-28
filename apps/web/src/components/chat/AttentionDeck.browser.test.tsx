import { RegistryContext } from "@effect/atom-react";
import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { environmentThreadShells, environmentThreadDetails } from "~/state/threads";
import { makeThreadFixture } from "~/test-fixtures";
import AttentionDeckDialog from "./AttentionDeck";

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));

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
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(environmentThreadShells.threadShellsAtom, [thread]),
      Atom.initialValue(
        environmentThreadDetails.pendingRequestsAtom({
          environmentId: thread.environmentId,
          threadId: thread.id,
        }),
        { userInputs: [request("sizes", 4), request("extra", 1)], approvals: [] },
      ),
    ],
  });
  try {
    await using screen = await render(
      <RegistryContext value={registry}>
        <AttentionDeckDialog onClose={() => {}} />
      </RegistryContext>,
    );
    const next = page.getByRole("button", { name: "Next", exact: true });
    await expect.element(page.getByText("1 / 5")).toBeVisible();
    for (let i = 0; i < 3; i++) await next.click();
    const answer = page.getByRole("textbox", { name: "Your answer" });
    await answer.fill("33");
    await page.getByRole("button", { name: "Next question" }).click();
    await expect.element(page.getByText("1 / 5")).toBeVisible();
    for (let i = 0; i < 3; i++) {
      await answer.fill(String(i + 1));
      await next.click();
    }
    await expect.element(answer).toHaveValue("33");
    await expect.element(page.getByRole("button", { name: "Submit answers" })).toBeEnabled();
    await next.click();
    await expect.element(answer).toHaveValue("");
  } finally {
    registry.dispose();
  }
});
