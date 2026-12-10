import type { ZenBoard as Board, ZenBoardRow } from "@t3tools/client-runtime/state/zen-board";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { ZenBoard } from "./ZenBoard";
import { ZenDoneButton } from "./ZenCardParts";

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
  usage: { seats: [], limited: [], firstBack: null, attention: false },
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

describe("Zen board rows", () => {
  const withRows = (rows: ZenBoardRow[], usage: Board["usage"] = board.usage): Board => ({
    ...board,
    sections: [
      {
        id: "answered",
        rows: rows.filter((entry) => entry.section === "answered"),
      },
      { id: "need", rows: [] },
      { id: "new", rows: [] },
      { id: "working", rows: rows.filter((entry) => entry.section === "working") },
      { id: "quiet", rows: [] },
    ],
    usage,
  });
  const ui = (value: Board) => (
    <SharedTooltipProvider>
      <ZenBoard
        board={value}
        projectName={(entry) => entry.key}
        left={1}
        unknown={[]}
        hostFilter={null}
        initialSelected={null}
        fromZen
        onOpenCard={() => {}}
        onOpenThread={() => {}}
        onWriteTo={() => {}}
        onResume={() => {}}
        onLeave={() => {}}
        onOpenUsage={() => {}}
      />
    </SharedTooltipProvider>
  );

  it("centres the You answered check on its project's line", async () => {
    const answered = {
      ...row("gamma", "answered", null),
      answered: { thread: thread("gamma"), at: "2026-12-10T11:58:00.000Z", text: "Fine" },
    };
    await using screen = await render(ui(withRows([answered])), { router: false });
    const check = screen.container.querySelector("[data-zen-board-row] svg")!;
    const name = [...screen.container.querySelectorAll("[data-zen-board-row] button span")].find(
      (span) => span.textContent === "gamma",
    )!;
    const middle = (element: Element) => {
      const box = element.getBoundingClientRect();
      return box.top + box.height / 2;
    };
    expect(Math.abs(middle(check) - middle(name))).toBeLessThanOrEqual(1);
  });

  it("says what the session does when a project has no message", async () => {
    const quiet = {
      ...row("delta", "working", null),
      headline: { kind: "state" as const, state: "working" as const },
    };
    await using _screen = await render(ui(withRows([quiet])), { router: false });
    await expect.element(page.getByText("Working", { exact: true }).first()).toBeVisible();
  });

  it("shows usage as not fully read while a seat has not been read", async () => {
    await using _screen = await render(
      ui(withRows([], {
          seats: [
            {
              environmentId: env,
              instanceId: "claude",
              name: "Claude",
              reading: { state: "notYet" },
            },
          ],
          limited: [],
          firstBack: null,
          attention: true,
        })),
      { router: false },
    );
    await expect.element(page.getByText("Usage not fully read")).toBeVisible();
  });

  it("lists every seat with the state of its reading when the pill opens", async () => {
    const seat = (name: string, reading: Board["usage"]["seats"][number]["reading"]) => ({
      environmentId: env,
      instanceId: name,
      name,
      reading,
    });
    const seats = [
      seat("seat-not-yet", { state: "notYet" }),
      seat("seat-unsupported", { state: "unsupported" }),
      seat("seat-access", { state: "needsAccess" }),
      seat("seat-failed", { state: "failed", failedAt: "2026-12-10T10:00:00.000Z", reason: "probe timed out" }),
      seat("seat-free", { state: "read", readAt: "2026-12-10T11:00:00.000Z", limited: false }),
      seat("seat-limited", { state: "read", readAt: "2026-12-10T11:00:00.000Z", limited: true }),
    ];
    await using _screen = await render(
      ui(withRows([], { seats, limited: [seats[5]!], firstBack: null, attention: true })),
      { router: false },
    );
    await page.getByRole("button", { name: /1 seat limited/ }).click();
    for (const text of [
      "Not read yet",
      "Not reporting usage",
      "Allow usage access",
      "probe timed out",
      "Not limited",
    ]) {
      await expect.element(page.getByText(text, { exact: true })).toBeVisible();
    }
  });

  it("words a limit line by what is known: continues at, limited until, or reset unknown", async () => {
    const limits = [
      { thread: thread("a"), title: "Alpha", resumesAt: "2026-12-10T17:00:00.000Z", resumes: true },
      { thread: thread("b"), title: "Beta", resumesAt: "2026-12-10T18:00:00.000Z", resumes: false },
      { thread: thread("c"), title: "Gamma", resumesAt: null, resumes: false },
    ];
    const held = { ...row("eps", "working", null), limitLines: limits };
    await using _screen = await render(ui(withRows([held])), { router: false });
    await expect.element(page.getByText(/Alpha · limited, continues at/)).toBeVisible();
    await expect.element(page.getByText(/Beta · limited until/)).toBeVisible();
    await expect.element(page.getByText("Gamma · paused, reset unknown")).toBeVisible();
  });

  it("draws Done and Resume Zen in the same rest palette", async () => {
    await using screen = await render(
      <div>
        <ZenDoneButton pending={null} onDone={() => {}} />
        {ui(withRows([]))}
      </div>,
      { router: false },
    );
    const paint = (element: Element) => {
      const style = getComputedStyle(element);
      return [style.backgroundColor, style.color, style.borderTopColor];
    };
    const done = screen.container.querySelector("[data-zen-primary]")!;
    const resume = [...screen.container.querySelectorAll("button")].find((button) =>
      /Resume Zen/.test(button.textContent ?? ""),
    )!;
    expect(paint(resume)).toEqual(paint(done));
  });
});
