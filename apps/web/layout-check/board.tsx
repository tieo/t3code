// Development only: the Zen board with the fullest data it has to hold, for layout-check.mjs.
import type {
  ZenBoard as Board,
  ZenBoardRow,
  ZenBoardSectionId,
} from "@t3tools/client-runtime/state/zen-board";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
import "../src/index.css";

import { ZenBoard } from "../src/components/zen/ZenBoard";
import { SharedTooltipProvider } from "../src/components/ui/shared-tooltip";
import { I18nProvider } from "../src/i18n/I18nProvider";
import { startI18n, whenLocaleReady } from "../src/i18n/runtime";
import { refreshTheme } from "../src/hooks/useTheme";

const env = EnvironmentId.make("layout");
const HOUR = 3_600_000;
const iso = (hoursAgo: number) => new Date(Date.now() - hoursAgo * HOUR).toISOString();
const LONG =
  "The nightly import ran twice because the scheduler restarted halfway through, so the archive now holds two copies of every invoice from the third";
const NAMES = [
  "t3code",
  "Neuland",
  "NeuBuy",
  "a-project-with-a-very-long-name-that-has-no-spaces-at-all-and-keeps-going",
  "dotfiles",
  "Codeguard",
  "PowerPrompt",
];
const nameOf = (index: number) =>
  `${NAMES[index % NAMES.length]!}${index < NAMES.length ? "" : ` ${index}`}`;

const names = new Map<string, string>();
let requests = 51;
const rows: ZenBoardRow[] = Array.from({ length: 60 }, (_, index): ZenBoardRow => {
  const section: ZenBoardSectionId =
    index === 0
      ? "answered"
      : index < 9
        ? "need"
        : index < 19
          ? "new"
          : index < 34
            ? "working"
            : "quiet";
  const key = `${env}:project-${index}`;
  names.set(key, nameOf(index));
  const thread = { environmentId: env, threadId: ThreadId.make(`thread-${index}`) };
  const cards = section === "need" || section === "new";
  const own = requests > 0 && index % 2 === 0 ? Math.min(requests, 1 + (index % 4)) : 0;
  requests -= own;
  const sessions = Array.from({ length: 1 + (index % 7) }, (_, session) => ({
    thread: { ...thread, threadId: ThreadId.make(`thread-${index}-${session}`) },
    title: session === 0 ? LONG : `Session ${session}`,
    state: (["working", "idle", "waiting", "snoozed", "limited"] as const)[session % 5]!,
  }));
  return {
    key,
    environmentId: env,
    projectId: `project-${index}` as never,
    section,
    rank: cards ? index : null,
    card: cards ? ({ key: `card-${index}` } as never) : null,
    latest: thread,
    headline:
      index % 5 === 3
        ? { kind: "line", text: LONG, pending: index % 2 === 0 }
        : { kind: "digest", text: index % 3 === 0 ? LONG : "The report is in" },
    ask: section === "need" ? { kind: "questions", count: 1 + (index % 3) } : null,
    topic: index % 2 === 0 ? "Refund rehearsal, the second run, with a longer topic" : "Costs",
    at: cards ? iso(index) : null,
    sessions,
    working: sessions.filter((session) => session.state === "working").length,
    requests: Array.from({ length: own }, (_, request) => ({
      key: `request-${index}-${request}`,
      thread,
      text: LONG,
      lastNote: "Rebuilding the index",
      lastProgressAt: iso(29),
      item: { key: "x", type: "owed", text: LONG, at: iso(30), tick: null, open: false },
    })),
    requestsQuietSince: own > 0 ? iso(29) : null,
    updatedAt: iso(index / 2),
    limitLines:
      index === 2 || index === 4
        ? [{ thread, title: "Laptop: pull dotfiles and switch", resumesAt: iso(-5), resumes: true }]
        : [],
    quiet:
      index === 40
        ? [{ key: "quiet-40", thread, headline: { kind: "digest" as const, text: LONG } }]
        : [],
    answered:
      section === "answered" ? { thread, at: iso(0.1), text: "Fine, widen the mandate" } : null,
  };
});
const sections = (["answered", "need", "new", "working", "quiet"] as const).map((id) => ({
  id,
  rows: rows.filter((row) => row.section === id),
}));
const board: Board = {
  sections,
  counts: {
    all: rows.length,
    need: sections[1]!.rows.length,
    new: sections[2]!.rows.length,
    working: sections[3]!.rows.length,
  },
  usage: (() => {
    const seats = [
      "Anthropic Claude seat of a person with a very long name",
      "Antigravity Claude Opus 5.5 on the second account",
      "OpenAI Codex seat",
    ].map((name, index) => ({
      environmentId: env,
      instanceId: `seat-${index}`,
      name,
      reading: {
        state: "read" as const,
        readAt: iso(0.1),
        limited: true,
        limitedUntil: iso(-3 - index * 40),
      },
    }));
    return { seats, limited: seats, firstBack: iso(-3), attention: false };
  })(),
};

const root = document.getElementById("board-root");
if (root) {
  refreshTheme();
  startI18n();
  void whenLocaleReady().then(() =>
    createRoot(root).render(
      <I18nProvider>
        <SharedTooltipProvider>
          <ZenBoard
            board={board}
            projectName={(row) => names.get(row.key) ?? row.key}
            left={45}
            unknown={[]}
            hostFilter={null}
            initialSelected={`${env}:project-3`}
            fromZen
            onOpenCard={() => {}}
            onOpenThread={() => {}}
            onWriteTo={() => {}}
            onResume={() => {}}
            onLeave={() => {}}
            onOpenUsage={() => {}}
          />
        </SharedTooltipProvider>
      </I18nProvider>,
    ),
  );
}
