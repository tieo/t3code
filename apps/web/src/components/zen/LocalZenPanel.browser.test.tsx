import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { LocalZenPanel } from "./LocalZenPanel";

const fixture = vi.hoisted(() => ({
  start: vi.fn().mockResolvedValue({ _tag: "Success" }),
  items: [
    {
      environmentId: "peer",
      threadId: "same-thread",
      key: "local-zen:same-thread",
      text: "Other environment",
      createdAt: "2026-12-15T12:15:00Z",
    },
    {
      environmentId: "local",
      threadId: "other-thread",
      key: "local-zen:same-thread",
      text: "Other thread",
      createdAt: "2026-12-15T12:12:00Z",
    },
    {
      environmentId: "local",
      threadId: "same-thread",
      key: "local-zen:same-thread",
      text: "This thread’s review",
      createdAt: "2026-12-15T12:10:00Z",
    },
  ],
}));
vi.mock("../infoItems/useInfoItems", () => ({ useInfoItems: () => ({ items: fixture.items }) }));
vi.mock("~/state/environments", async (original) => ({
  ...(await original<typeof import("~/state/environments")>()),
  useConnectedEnvironmentIds: () => ["local"],
}));
vi.mock("~/state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => fixture.start,
}));

it("shows only this environment and thread’s review and queues a scoped refresh", async () => {
  const thread = {
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make("same-thread"),
    worktreePath: null,
    latestUserAuthoredMessageAt: "2026-12-15T12:11:00Z",
    runtimeMode: "approval-required",
    interactionMode: "default",
  } as EnvironmentThreadShell;
  await using screen = await render(
    <LocalZenPanel thread={thread} open canRefresh onClose={() => {}} />,
  );
  await expect.element(screen.getByText("This thread’s review")).toBeVisible();
  await expect.element(screen.getByText("Other environment")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Other thread")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Review is out of date")).toBeVisible();
  await screen.getByRole("button", { name: "Refresh" }).click();
  expect(fixture.start).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      environmentId: thread.environmentId,
      input: expect.objectContaining({
        threadId: thread.id,
        dispatchMode: "queue",
        message: expect.objectContaining({
          text: expect.stringContaining("installed catch-up skill"),
        }),
      }),
    }),
  );
  await expect.element(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
});
