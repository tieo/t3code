import {
  togglePendingUserInputOptionSelection,
  setPendingUserInputCustomAnswer,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type {
  ThreadPendingApproval,
  ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import { resolveSnoozePresets } from "@t3tools/client-runtime/state/thread-settled";
import { EnvironmentId, RuntimeRequestId, type ProviderApprovalDecision } from "@t3tools/contracts";
import { useState, type ReactNode } from "react";

import { Button } from "../ui/button";
import { ZenApproval } from "./ZenApproval";
import {
  ZenEmpty,
  ZenRemindButton,
  ZenSnoozeButton,
  ZenSnoozeMenu,
  ZenUndoBar,
} from "./ZenControls";
import { ZenDock } from "./ZenDock";
import {
  ZenAnswerMark,
  ZenEnded,
  ZenMeta,
  ZenProgress,
  ZenReadActions,
  ZenWords,
  ZenYouAsked,
} from "./ZenItemParts";
import { ZenCertainty, ZenOption, type ZenOptionState } from "./ZenOption";
import { ZenQueueSheet, type ZenQueueGroup } from "./ZenQueueSheet";
import { ZenQuestions } from "./ZenQuestions";
import { ZenTopBar, type ZenConnection, type ZenSegment } from "./ZenTopBar";

// Every Zen piece in each state it has, with the longest values the screen has to hold.
// Development only: the route that shows it is absent from production builds.
/* oxlint-disable t3code/no-untranslated-copy -- sample data for developers, never shown to users */

const ENVIRONMENT = EnvironmentId.make("playground");
const PROJECT = {
  environmentId: ENVIRONMENT,
  workspaceRoot: "/work/notifications",
  title: "notifications",
  faviconPath: null,
  projectIcon: null,
};
const MINUTES_AGO = (minutes: number) => new Date(Date.UTC(2026, 11, 7, 9, 0) - minutes * 60_000);

const PRESETS = resolveSnoozePresets(MINUTES_AGO(0));

const LONG_QUESTION =
  "The nightly import ran twice because the scheduler restarted halfway through, so the archive now holds two copies of every invoice from the 3rd. Shall I keep the second run and remove the duplicates from the first, or roll the archive back to the state before the import and run it once more tonight?";
const LONG_LABEL =
  "Keep the second run and remove the duplicate invoices the first run wrote before the scheduler restarted";
const LONG_EFFECT =
  "Nothing is imported again; the 212 duplicates go to the trash for 30 days and the totals match the bank statement at once.";
const WORDS =
  "The hosted notification service caps every account at **250 messages a day**. At month end the invoice reminders, the receipts and the weekly reports together send about 400, so everything past the cap is dropped without a trace.";
const LONG_WORDS = Array.from(
  { length: 160 },
  (_, index) =>
    `Run ${index + 1}: the importer read 1,284 invoices, matched 1,272 to bank lines and left 12 for review. The twelve are transfers whose reference names an older invoice number, so they need a person to confirm which invoice they settle before the month can close.`,
).join("\n\n");

function question(
  id: string,
  text: string,
  options: ReadonlyArray<readonly [label: string, description?: string]>,
  extra: Partial<ThreadUserInputQuestion> = {},
): ThreadUserInputQuestion {
  return {
    id,
    header: id,
    question: text,
    options: options.map(([label, description]) => ({ label, description: description ?? label })),
    multiSelect: false,
    allowCustomAnswer: false,
    ...extra,
  };
}

const SINGLE = [
  question("server", "Run our own notification server, or stay on the hosted service?", [
    ["Run our own server (Recommended, 80 %)", "No daily cap; one more service to keep running"],
    ["Stay on the hosted service", "Alerts past 250 a day keep getting dropped"],
  ]),
];
const LONGEST = [
  question("import", LONG_QUESTION, [
    [`${LONG_LABEL} (Recommended)`, LONG_EFFECT],
    [
      "Roll back and import once more tonight",
      "The archive shows the 3rd as missing until the run ends",
    ],
  ]),
];
const FOUR = [
  LONGEST[0]!,
  question("label", "Which address should the return label use?", [
    ["Home (Recommended, 65 %)"],
    ["Parcel locker"],
    ["Office"],
  ]),
  question(
    "checks",
    "Which checks run before every deploy?",
    [["Typecheck"], ["Unit tests"], ["Browser tests"], ["Lint"]],
    {
      multiSelect: true,
    },
  ),
  question("name", "What should the release notes call this?", [], { allowCustomAnswer: true }),
];
const FREE = [
  question("name", "What should the release notes call this feature?", [], {
    allowCustomAnswer: true,
  }),
];

function approval(overrides: Partial<ThreadPendingApproval>): ThreadPendingApproval {
  return {
    requestId: RuntimeRequestId.make("approval"),
    requestKind: "command",
    createdAt: MINUTES_AGO(4).toISOString(),
    detail: "vp run build && git push origin main",
    responseCapability: "live",
    supportsFeedback: true,
    ...overrides,
  };
}

function segments(count: number, tone: (index: number) => ZenSegment["tone"]): ZenSegment[] {
  return Array.from({ length: count }, (_, index) => ({
    key: `segment-${index}`,
    tone: tone(index),
    label: `notifications / Item ${index + 1}`,
  }));
}

const GROUPS: ZenQueueGroup[] = Array.from({ length: 15 }, (_, group) => ({
  key: `project-${group}`,
  project: { ...PROJECT, title: `project-${group + 1}` },
  title: `project-${group + 1}`,
  rows: Array.from({ length: group < 10 ? 3 : 2 }, (_, row) => ({
    key: `row-${group}-${row}`,
    kind: (["question", "approval", "reply", "openItem"] as const)[(group + row) % 4]!,
    text: row === 0 && group === 0 ? LONG_QUESTION : `Item ${row + 1} of project ${group + 1}`,
  })),
}));

function Case({
  title,
  wide = false,
  children,
}: {
  title: string;
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <section className={wide ? "col-span-full" : undefined} aria-label={title}>
      <h3 className="mb-2 text-xs text-muted-foreground">{title}</h3>
      <div className="rounded-xl border border-border/60 bg-background p-5">{children}</div>
    </section>
  );
}

function QuestionsDemo({
  questions,
  answered = false,
  sending = false,
  disabled = false,
}: {
  questions: ReadonlyArray<ThreadUserInputQuestion>;
  answered?: boolean;
  sending?: boolean;
  disabled?: boolean;
}) {
  const [drafts, setDrafts] = useState<Record<string, PendingUserInputDraftAnswer>>({});
  const [active, setActive] = useState(0);
  const shared = {
    questions,
    drafts,
    answers: answered ? {} : undefined,
    sending,
    disabled,
    active,
    onToggle: (id: string, value: string) => {
      const target = questions.find((entry) => entry.id === id);
      if (!target) return;
      setDrafts({
        ...drafts,
        [id]: togglePendingUserInputOptionSelection(target, drafts[id], value),
      });
      const next = questions.findIndex(
        (entry, at) => at !== questions.indexOf(target) && !drafts[entry.id],
      );
      if (next !== -1) setActive(next);
    },
    onCustomAnswer: (id: string, text: string) => {
      const target = questions.find((entry) => entry.id === id);
      if (target)
        setDrafts({ ...drafts, [id]: setPendingUserInputCustomAnswer(target, drafts[id], text) });
    },
    onSend: () => setDrafts({}),
  };
  return (
    <div className="flex flex-col gap-4">
      <ZenQuestions part="ask" {...shared} />
      <ZenQuestions part="options" {...shared} />
    </div>
  );
}

function DockDemo(props: {
  initial?: string;
  lead?: boolean;
  disabled?: boolean;
  pending?: boolean;
  waiting?: boolean;
}) {
  const [value, setValue] = useState(props.initial ?? "");
  return (
    <ZenDock
      value={value}
      onChange={setValue}
      onSubmit={() => setValue("")}
      placeholder="Your answer"
      label="Your answer"
      submitLabel="Send your answer"
      lead={props.lead ?? false}
      disabled={props.disabled ?? false}
      pending={props.pending ?? false}
      waiting={props.waiting ?? false}
    />
  );
}

function ApprovalDemo(props: {
  approval: ThreadPendingApproval;
  responding?: ProviderApprovalDecision;
  decided?: boolean;
}) {
  const [responding, setResponding] = useState<ProviderApprovalDecision | null>(
    props.responding ?? null,
  );
  return (
    <ZenApproval
      approval={props.approval}
      responding={responding}
      decided={props.decided ?? false}
      disabled={false}
      onDecide={setResponding}
    />
  );
}

function TopBarDemo({
  count,
  connection,
  offlineSince = null,
}: {
  count: number;
  connection: ZenConnection;
  offlineSince?: string | null;
}) {
  const list = segments(count, (index) =>
    index > count - 6 ? "read" : index === count - 6 ? "behind" : "ask",
  );
  const [current, setCurrent] = useState(list[0]!.key);
  const step = (by: number) =>
    setCurrent(
      list[(list.findIndex((entry) => entry.key === current) + by + list.length) % list.length]!
        .key,
    );
  return (
    <ZenTopBar
      segments={list}
      currentKey={current}
      connection={connection}
      offlineSince={offlineSince}
      onSelect={setCurrent}
      onPrevious={() => step(-1)}
      onNext={() => step(1)}
      sessionCount={list.length}
      onOpenOverview={() => {}}
      onOpenConnections={() => {}}
      onLeave={() => {}}
    />
  );
}

const OPTION_STATES: ReadonlyArray<ZenOptionState> = [
  "idle",
  "picked",
  "sending",
  "queued",
  "chosen",
  "muted",
];

export function ZenPlayground() {
  const [sheetOpen, setSheetOpen] = useState(false);
  const noop = () => {};
  return (
    <div className="scrollbar-gutter-both h-full overflow-y-auto bg-muted/30">
      <div className="mx-auto grid max-w-6xl grid-cols-[repeat(auto-fill,minmax(min(100%,30rem),1fr))] gap-6 p-6">
        <h1 className="col-span-full text-xl font-medium">Zen pieces</h1>

        <Case title="Top bar: 12 items, online" wide>
          <TopBarDemo count={12} connection="online" />
        </Case>
        <Case title="Top bar: 44 items, connecting" wide>
          <TopBarDemo count={44} connection="connecting" />
        </Case>
        <Case title="Top bar: offline, since unknown" wide>
          <TopBarDemo count={8} connection="offline" />
        </Case>
        <Case title="Top bar: offline since it was seen to go" wide>
          <TopBarDemo count={8} connection="offline" offlineSince="2026-12-07T22:41:00.000Z" />
        </Case>

        <Case title="Certainty: 35, 65, 80, 95 %, not given">
          <div className="flex flex-wrap gap-5">
            {[35, 65, 80, 95, null].map((certainty) => (
              <ZenCertainty key={String(certainty)} certainty={certainty} />
            ))}
          </div>
        </Case>
        <Case title="Option: each state">
          <div className="flex flex-col gap-2">
            {OPTION_STATES.map((state, index) => (
              <ZenOption
                key={state}
                index={index}
                label={`Run our own server (${state})`}
                description="No daily cap; one more service to keep running"
                recommended={index === 0}
                certainty={index === 0 ? 80 : null}
                multiSelect={false}
                state={state}
                disabled={state === "sending" || state === "muted"}
                onSelect={noop}
              />
            ))}
          </div>
        </Case>
        <Case title="Option: longest label and effect, recommended without certainty">
          <ZenOption
            index={0}
            label={LONG_LABEL}
            description={LONG_EFFECT}
            recommended
            certainty={null}
            multiSelect={false}
            state="idle"
            disabled={false}
            onSelect={noop}
          />
        </Case>

        <Case title="One question">
          <QuestionsDemo questions={SINGLE} />
        </Case>
        <Case title="Longest question">
          <QuestionsDemo questions={LONGEST} />
        </Case>
        <Case title="Four questions in one message" wide>
          <QuestionsDemo questions={FOUR} />
        </Case>
        <Case title="A question with no options">
          <QuestionsDemo questions={FREE} />
        </Case>
        <Case title="Answered elsewhere while shown">
          <QuestionsDemo questions={SINGLE} answered disabled />
        </Case>
        <Case title="Sending">
          <QuestionsDemo questions={SINGLE} sending />
        </Case>

        <Case title="Approval: a command">
          <ApprovalDemo approval={approval({})} />
        </Case>
        <Case title="Approval: a file change, its decision on the way">
          <ApprovalDemo
            approval={approval({ requestKind: "file-change", detail: "apps/web/src/index.css" })}
            responding="accept"
          />
        </Case>
        <Case title="Approval: asked under full access">
          <ApprovalDemo approval={approval({ fullAccessOverride: "ask_rule" })} />
        </Case>
        <Case title="Approval: the provider process is gone">
          <ApprovalDemo approval={approval({ responseCapability: "not_resumable" })} />
        </Case>

        <Case title="Dock: idle, typed, offline, answered elsewhere, sending, the only way to answer">
          <div className="flex flex-col gap-3">
            <DockDemo />
            <DockDemo initial="Run it on the build host" />
            <DockDemo initial="Run it on the build host" waiting />
            <DockDemo initial="Run it on the build host" disabled />
            <DockDemo initial="Run it on the build host" pending />
            <DockDemo lead />
          </div>
        </Case>

        <Case title="Thread line with snooze">
          <ZenMeta
            project={PROJECT}
            threadTitle="Phone notifications"
            onOpenProject={noop}
            onOpenThread={noop}
            actions={
              <ZenSnoozeMenu
                presets={PRESETS}
                trigger={<ZenSnoozeButton />}
                wakeEarly
                onSnooze={noop}
                onCustom={noop}
                onWakeEarlyChange={noop}
              />
            }
          />
        </Case>
        <Case title="Words: short">
          <ZenWords text={WORDS} />
        </Case>
        <Case title="Words: 68,969 characters, folded" wide>
          <ZenWords text={LONG_WORDS.slice(0, 68_969)} />
        </Case>
        <Case title="An open request: what was asked and the last progress">
          <div className="flex flex-col gap-3">
            <ZenYouAsked
              text="Rename the invoice exports to the new numbering scheme before Friday."
              at={MINUTES_AGO(180).toISOString()}
            />
            <ZenProgress
              note="Renamed 1,180 of 1,284 exports; the rest wait for the archive to unlock."
              at={MINUTES_AGO(20).toISOString()}
            />
            <ZenProgress note={null} at={null} />
          </div>
        </Case>
        <Case title="A reply to the user's own question">
          <ZenAnswerMark>
            <ZenWords text={WORDS} />
          </ZenAnswerMark>
        </Case>
        <Case title="Ended while shown: elsewhere, unknown, cancelled, expired, gone">
          <div className="flex flex-col gap-3">
            <ZenEnded end="elsewhere" onNext={noop} />
            <ZenEnded end="unknown" onOpenThread={noop} />
            <ZenEnded end="cancelled" />
            <ZenEnded end="expired" />
            <ZenEnded end="gone" />
          </div>
        </Case>
        <Case title="Read actions: idle, marking read, waiting to send, nothing to keep">
          <div className="flex flex-col gap-4">
            <ZenReadActions
              pending={null}
              onDone={noop}
              onKeep={noop}
              remind={
                <ZenSnoozeMenu
                  presets={PRESETS}
                  trigger={<ZenRemindButton />}
                  wakeEarly={null}
                  onSnooze={noop}
                  onCustom={noop}
                  onWakeEarlyChange={noop}
                />
              }
            />
            <ZenReadActions
              pending={{ action: "done", sending: true }}
              onDone={noop}
              onKeep={noop}
              remind={null}
            />
            <ZenReadActions
              pending={{ action: "keep", sending: false }}
              onDone={noop}
              onKeep={noop}
              remind={null}
            />
            <ZenReadActions pending={null} onDone={noop} onKeep={null} remind={null} />
          </div>
        </Case>
        <Case title="Undo: with its way back, and without">
          <div className="flex flex-col items-start gap-3">
            <ZenUndoBar action="snoozed" shortcutLabel="Ctrl+Z" onUndo={noop} />
            <ZenUndoBar action="done" shortcutLabel={null} onUndo={null} />
          </div>
        </Case>
        <Case title="Waiting list: 40 items across 15 projects">
          <Button variant="outline" onClick={() => setSheetOpen(true)}>
            Open the list
          </Button>
          <ZenQueueSheet
            open={sheetOpen}
            groups={GROUPS}
            currentKey="row-0-0"
            focusGroupKey={null}
            onOpenChange={setSheetOpen}
            onSelect={() => setSheetOpen(false)}
          />
        </Case>
        <Case title="Nothing waiting" wide>
          <div className="h-80">
            <ZenEmpty unknownMachines={[]} onLeave={noop} />
          </div>
        </Case>
        <Case title="Nothing known: a machine's open requests did not load" wide>
          <div className="h-80">
            <ZenEmpty unknownMachines={["Build server"]} onLeave={noop} />
          </div>
        </Case>
      </div>
    </div>
  );
}
