import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import AttentionDeckDialog from "./AttentionDeck";

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));

vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  const Atom = await import("effect/reactivity/Atom");
  const { makeThreadFixture } = await import("~/test-fixtures");
  const { RuntimeRequestId } = await import("@t3tools/contracts/baseSchemas");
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
  // Initial values on the live selectors get replaced when environment discovery completes.
  const requests = Atom.make({
    userInputs: [request("sizes", 4), request("extra", 1)],
    approvals: [],
  });
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      threadShellsAtom: Atom.make([thread]),
    },
    environmentThreadDetails: {
      ...actual.environmentThreadDetails,
      pendingRequestsAtom: () => requests,
    },
  };
});

it("keeps the fourth answer while finding missing questions within its own request", async () => {
  await using screen = await render(<AttentionDeckDialog onClose={() => {}} />);
  const next = page.getByRole("button", { name: "Next", exact: true });
  await expect.element(page.getByText("1 / 5")).toBeVisible();
  for (let i = 0; i < 3; i++) {
    await expect.element(next).toBeEnabled();
    await next.click();
    await expect.element(page.getByText(`${i + 2} / 5`)).toBeVisible();
  }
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
});
