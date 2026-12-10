import type { ZenBoard as Board, ZenBoardRow } from "@t3tools/client-runtime/state/zen-board";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { ZenBoard } from "./ZenBoard";

const env = EnvironmentId.make("e");
const thread = (id: string) => ({ environmentId: env, threadId: ThreadId.make(id) });
const row = (key: string, section: ZenBoardRow["section"], rank: number | null): ZenBoardRow => ({
  key,
  environmentId: env,
  projectId: null,
  section,
  rank,
  card: rank === null ? null : ({ key: `card-${key}` } as never),
  latest: thread(key),
  headline: { kind: "digest", text: `Headline of ${key}` },
  ask: null,
  topic: null,
  at: null,
  sessions: [{ thread: thread(key), title: `Session of ${key}`, state: "working" }],
  working: 1,
  requests: [],
  requestsQuietSince: null,
  updatedAt: null,
  limitLines: [],
  quiet: [],
  answered: null,
});
const board: Board = {
  sections: [
    { id: "answered", rows: [] },
    { id: "need", rows: [row("alpha", "need", 1), row("beta", "need", 2)] },
    { id: "new", rows: [] },
    { id: "working", rows: [] },
    { id: "quiet", rows: [] },
  ],
  counts: { all: 2, need: 2, new: 0, working: 0 },
  usage: { seats: [], firstBack: null },
};

function setup() {
  const calls = {
    onOpenCard: vi.fn(),
    onLeave: vi.fn(),
    onResume: vi.fn(),
    onOpenThread: vi.fn(),
    onWriteTo: vi.fn(),
    onOpenUsage: vi.fn(),
  };
  const ui = (
    <SharedTooltipProvider>
      <ZenBoard
        board={board}
        projectName={(entry) => entry.key}
        left={45}
        unknown={[]}
        hostFilter={null}
        initialSelected="alpha"
        fromZen
        {...calls}
      />
    </SharedTooltipProvider>
  );
  return { calls, ui };
}

describe("Zen board keys", () => {
  it("Down then Enter opens the next row as a card, Esc goes back to Zen", async () => {
    const { calls, ui } = setup();
    await using _screen = await render(ui, { router: false });
    await userEvent.keyboard("{ArrowDown}{Enter}");
    expect(calls.onOpenCard).toHaveBeenCalledWith(expect.objectContaining({ key: "beta" }));
    await userEvent.keyboard("{Escape}");
    expect(calls.onLeave).toHaveBeenCalledTimes(1);
  });

  it("a click on the project opens its sheet with its sessions", async () => {
    const { ui } = setup();
    await using _screen = await render(ui, { router: false });
    await page.getByRole("button", { name: "alpha" }).click();
    await expect.element(page.getByText("Session of alpha").first()).toBeVisible();
  });

  it("Resume Zen names the cards left and goes back", async () => {
    const { calls, ui } = setup();
    await using _screen = await render(ui, { router: false });
    await page.getByRole("button", { name: /Resume Zen · 45 left/ }).click();
    expect(calls.onResume).toHaveBeenCalledTimes(1);
  });
});
