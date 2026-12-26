import "~/index.css";
import {
  agendaListV3,
  agendaScopeSegments,
  type AgendaRowV3,
  type AgendaRowViewV3,
} from "@t3tools/client-runtime/state/agenda-v3";
import {
  ANSWER_DISMISS_IDLE,
  answerDismissTarget,
  type AnswerDismissState,
} from "@t3tools/client-runtime/state/agenda-answer-dismiss";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { AgendaItemView, type ItemActions } from "./AgendaItemView";
import { AgendaListView } from "./AgendaList";
import { ScopeSegments } from "./AgendaChrome";
import { AgendaDock, SentBar } from "./AgendaDock";
import type { RowActions } from "./AgendaRows";
import { answerFlowStart } from "@t3tools/client-runtime/state/agenda-answer-flow";
import { dispatchAnswer, resetAnswers, useAnswers } from "./agendaAnswers";
import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";

const env = EnvironmentId.make("env-1");
const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const iso = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const quote = (thread = "t-1", message = "m-1") => ({
  threadId: ThreadId.make(thread),
  messageId: MessageId.make(message),
  start: 0,
  end: 4,
});

let counter = 0;
function row(patch: Partial<AgendaRowV3> & Pick<AgendaRowV3, "kind">): AgendaRowV3 {
  const id = patch.id ?? `item-${++counter}`;
  return {
    id,
    key: JSON.stringify([env, id]),
    environmentId: env,
    host: "host",
    available: true,
    at: iso(1),
    text: `Row ${id}`,
    threadId: ThreadId.make("t-1"),
    projectId: ProjectId.make("p"),
    title: "Session",
    options: null,
    url: null,
    step: null,
    visuals: [],
    jobState: null,
    exitCode: null,
    deliveryFailures: null,
    requestState: null,
    progressAt: null,
    waitUntil: null,
    sourceRevision: null,
    original: null,
    requestId: null,
    requestThreadId: null,
    messageId: null,
    context: null,
    progress: null,
    waitingFor: null,
    ...patch,
  } as AgendaRowV3;
}
const current = { environmentId: env, threadId: ThreadId.make("t-1") };
const shells = [{ environmentId: env, id: ThreadId.make("t-1"), projectId: ProjectId.make("p") }];
const listOf = (rows: readonly AgendaRowV3[], extra = {}) =>
  agendaListV3({ rows, scope: "all", current, shells, now: NOW, ...extra });

const rowActions = (): RowActions => ({
  open: vi.fn(),
  openAnswer: vi.fn(),
  openThread: vi.fn(),
  openBlocked: vi.fn(),
  openEta: vi.fn(),
});

const noDismiss = { state: ANSWER_DISMISS_IDLE, dispatch: () => undefined };

function ListHarness({
  list,
  actions,
  dismiss = noDismiss,
}: {
  list: ReturnType<typeof listOf>;
  actions: RowActions;
  dismiss?: typeof noDismiss;
}) {
  return (
    <div className="flex h-[600px] w-[420px] flex-col">
      <AgendaListView
        list={list}
        currentKey={null}
        projects={null}
        actions={actions}
        onMore={() => undefined}
        empty="nothing"
        dismiss={dismiss}
      />
    </div>
  );
}

it("dismisses an answer row with Delete and offers Undo in its place, Ctrl+Z undoing", async () => {
  const answers = [
    row({ kind: "answer", id: "a1", text: "First answer", section: "answers" }),
    row({ kind: "answer", id: "a2", text: "Second answer", section: "answers" }),
    row({ kind: "answer", id: "a3", text: "Third answer", section: "answers" }),
  ];
  const dispatch = vi.fn();
  {
    await using _screen = await render(
      <ListHarness
        list={listOf(answers)}
        actions={rowActions()}
        dismiss={{ state: ANSWER_DISMISS_IDLE, dispatch }}
      />,
    );
    const open = document.querySelector<HTMLElement>(
      `[data-agenda-row='${answers[1]!.key}'] [data-agenda-open]`,
    )!;
    open.focus();
    open.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    expect(dispatch).toHaveBeenCalledWith({
      type: "dismiss",
      target: expect.objectContaining({ id: "a2" }),
    });
  }
  const view = listOf(answers).sections.find((section) => section.id === "answers")!.rows;
  const target = answerDismissTarget(view, answers[1]!.key)!;
  const undoable: AnswerDismissState = { phase: "undoable", target, until: NOW + 5_000 };
  dispatch.mockClear();
  await using _screen = await render(
    <ListHarness
      list={listOf([answers[0]!, answers[2]!])}
      actions={rowActions()}
      dismiss={{ state: undoable, dispatch }}
    />,
  );
  const slot = document.querySelector<HTMLElement>("[data-agenda-undo]")!;
  expect(slot.previousElementSibling?.getAttribute("data-agenda-row")).toBe(answers[0]!.key);
  const undo = slot.querySelector<HTMLElement>("[data-agenda-undo-button]")!;
  expect(document.activeElement).toBe(undo);
  undo.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }));
  expect(dispatch).toHaveBeenCalledWith({ type: "undo" });
  undo.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it("files rows into Needs you, New answers, In progress and Waiting with their counts", async () => {
  const rows = [
    row({ kind: "decide", id: "d", text: "Which plan?", section: "needs_you" }),
    row({
      kind: "request",
      id: "w",
      text: "Fix the build",
      section: "in_the_works",
      state: "in_progress",
    }),
    row({
      kind: "request",
      id: "b",
      text: "Ship the release",
      section: "blocked",
      state: "blocked",
    }),
    row({ kind: "answer", id: "a", text: "Did it deploy?", section: "answers" }),
  ];
  await using screen = await render(<ListHarness list={listOf(rows)} actions={rowActions()} />);
  for (const name of ["Needs you", "New answers", "In progress", "Waiting"]) {
    await expect.element(screen.getByRole("heading", { name: new RegExp(name) })).toBeVisible();
  }
  await expect.element(screen.getByText("Which plan?")).toBeVisible();
  await expect.element(screen.getByText("Did it deploy?", { exact: false })).toBeVisible();
});

it("shows an answer row as the answer quoted over its question and opens the answer", async () => {
  const answer = row({
    kind: "answer",
    id: "a",
    text: "It shipped at noon.",
    section: "answers",
    answer: {
      message: quote("t-9", "m-9"),
      question: quote("t-1", "m-1"),
      questionText: "Did it deploy?",
    },
  } as never);
  const actions = rowActions();
  await using screen = await render(<ListHarness list={listOf([answer])} actions={actions} />);
  await expect.element(screen.getByText("Did it deploy?", { exact: false })).toBeVisible();
  await screen.getByText("It shipped at noon.").click();
  expect(actions.openAnswer).toHaveBeenCalledWith(
    expect.objectContaining({ message: expect.objectContaining({ messageId: "m-9" }) }),
  );
  expect(actions.open).not.toHaveBeenCalled();
});

it("shows an empty-state element under the header when nothing is held", async () => {
  await using screen = await render(<ListHarness list={listOf([])} actions={rowActions()} />);
  await expect.element(screen.getByText("Nothing needs you")).toBeVisible();
});

it("scope segments select one scope and disable This chat without a chat", async () => {
  const onScope = vi.fn();
  await using screen = await render(
    <ScopeSegments
      scope="all"
      segments={agendaScopeSegments(null)}
      iconOnly={false}
      onScope={onScope}
    />,
  );
  await expect.element(screen.getByRole("button", { name: "This chat" })).toBeDisabled();
  await screen.getByRole("button", { name: "All projects" }).click();
  expect(onScope).not.toHaveBeenCalledWith("chat");
});

it("icon-only scope segments keep their full label as the accessible name", async () => {
  await using screen = await render(
    <ScopeSegments
      scope="project"
      segments={agendaScopeSegments(current)}
      iconOnly
      onScope={() => undefined}
    />,
  );
  await expect.element(screen.getByRole("button", { name: "This project" })).toBeVisible();
});

it("shows the ETA as the server stated it and opens the blocked reference", async () => {
  const at = (hours: number) => iso(hours);
  const rows = [
    row({
      kind: "request",
      id: "r1",
      text: "Stated",
      section: "in_the_works",
      state: "in_progress",
      etaState: { at: at(-4), status: "stated", since: null, quote: null },
    }),
    row({
      kind: "request",
      id: "r2",
      text: "Late",
      section: "in_the_works",
      state: "in_progress",
      etaState: { at: at(-6), status: "overdue", since: at(2), quote: null },
    }),
    row({
      kind: "request",
      id: "r3",
      text: "Overdue",
      section: "in_the_works",
      state: "in_progress",
      etaState: { at: null, status: "overdue", since: at(2), quote: null },
    }),
    row({
      kind: "request",
      id: "r4",
      text: "Asked",
      section: "in_the_works",
      state: "in_progress",
      etaState: { at: null, status: "asked", since: null, quote: null },
    }),
    row({ kind: "request", id: "r5", text: "Bare", section: "in_the_works", state: "in_progress" }),
    row({
      kind: "request",
      id: "r6",
      text: "Waits on a session",
      section: "blocked",
      state: "blocked",
      blockedOn: { kind: "session", ref: "t-9", label: "Codeguard", quote: null },
    }),
  ];
  const actions = rowActions();
  await using screen = await render(<ListHarness list={listOf(rows)} actions={actions} />);
  await expect.element(screen.getByText(/^late, now /)).toBeVisible();
  await expect.element(screen.getByText(/^overdue since /)).toBeVisible();
  await expect.element(screen.getByText("ETA asked")).toBeVisible();
  await expect.element(screen.getByText("No ETA")).toBeVisible();
  await screen.getByRole("button", { name: "Codeguard" }).click();
  expect(actions.openBlocked).toHaveBeenCalledOnce();
  await screen.getByRole("button", { name: /Waits on a session/ }).click();
  expect(actions.open).toHaveBeenCalledWith(rows[5]!.key);
});

it("shows each thread state on a request row and opens that thread", async () => {
  const rows = [
    row({
      kind: "request",
      id: "t",
      text: "Has a thread",
      section: "in_the_works",
      state: "in_progress",
      ownerThreadId: ThreadId.make("t-1"),
    }),
  ];
  const actions = rowActions();
  await using screen = await render(
    <ListHarness
      list={listOf(rows, { threadStates: new Map([[JSON.stringify([env, "t-1"]), "running"]]) })}
      actions={actions}
    />,
  );
  await screen.getByRole("button", { name: /^Running: open/ }).click();
  expect(actions.openThread).toHaveBeenCalledWith(expect.anything(), "t-1");
});

const itemActions = (): ItemActions => ({
  openThread: vi.fn(),
  openQuote: vi.fn(),
  openBlocked: vi.fn(),
  openUrl: vi.fn(),
  startThread: vi.fn(),
  sendFollowUp: vi.fn(),
  loadAnswer: vi.fn().mockResolvedValue({ text: "It shipped at noon.", truncated: false }),
});

function viewOf(source: AgendaRowV3): AgendaRowViewV3 {
  return listOf([source]).sections.flatMap((s) => s.rows)[0]!;
}

it("a decision whose mock is missing stays answerable and offers Retry", async () => {
  const source = row({
    kind: "decide",
    id: "m",
    text: "Pick a layout. Which one?",
    section: "needs_you",
    decisionQuestions: [
      {
        id: "q1",
        text: "Pick a layout. Which one?",
        quote: quote(),
        state: "open",
        answer: null,
        options: [
          {
            id: "o1",
            label: "Stage",
            recommended: { certainty: 80 },
            mock: { href: "x", quote: quote() },
          },
          { id: "o2", label: "Stream" },
        ],
      },
    ],
    decisionMocks: { o1: { missing: true, reason: "The mock link is broken" } },
  } as never);
  const onRetryMock = vi.fn();
  const onEvent = vi.fn();
  const view = viewOf(source);
  await using screen = await render(
    <AgendaItemView
      row={view}
      raw={source}
      actions={itemActions()}
      answerFor={() => ({
        flow: answerFlowStart(["o1", "o2"]),
        images: [],
        now: NOW,
        onEvent,
        onFiles: () => undefined,
      })}
      environmentId={env}
      threadRef={{ environmentId: env, threadId: ThreadId.make("t-1") }}
      starting={false}
      startFailure={undefined}
      desktop={false}
      retrying={null}
      onSwipe={() => undefined}
      onRetryMock={onRetryMock}
    />,
  );
  await expect.element(screen.getByText("The mock link is broken")).toBeVisible();
  await expect.element(screen.getByText("Recommended 80 %")).toBeVisible();
  await screen.getByRole("button", { name: "Retry" }).click();
  expect(onRetryMock).toHaveBeenCalledWith("q1", "o1");
  await screen.getByRole("button", { name: /Stream/ }).click();
  expect(onEvent).toHaveBeenCalledWith({ type: "pick", optionId: "o2" });
});

function DockHarness({ post }: { post: () => Promise<{ ok: true }> }) {
  const flow = useAnswers((s) => s.flows["k"]) ?? answerFlowStart(["a", "b"]);
  const options = ["a", "b"].map((id) => ({
    id,
    label: `Option ${id}`,
    recommendation: null,
    mock: { state: "none" as const },
    picked: false,
  }));
  const onEvent = (event: Parameters<typeof dispatchAnswer>[2]) =>
    dispatchAnswer("k", ["a", "b"], event, post);
  if (flow.phase !== "draft" && flow.phase !== "failed") {
    return (
      <SentBar
        flow={flow}
        answerLabel="Option a"
        question="Which?"
        now={flow.phase === "undoable" ? flow.deadline - 5000 : 0}
        onEvent={onEvent}
      />
    );
  }
  return (
    <AgendaDock
      options={options}
      flow={flow}
      mode="rows"
      images={[]}
      recommendedId={null}
      onFiles={() => undefined}
      onEvent={onEvent}
    />
  );
}

it("Send shows Undo for 5 s: Undo posts nothing, and the next Send posts once", async () => {
  resetAnswers();
  const post = vi.fn().mockResolvedValue({ ok: true });
  await using screen = await render(<DockHarness post={post} />);
  await screen.getByRole("button", { name: /Option a/ }).click();
  expect(post).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Send" }).click();
  await screen.getByRole("button", { name: "Undo" }).click();
  expect(post).not.toHaveBeenCalled();
  await expect.element(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  await screen.getByRole("button", { name: "Send" }).click();
  await expect.poll(() => post.mock.calls.length, { timeout: 8000 }).toBe(1);
  expect(post.mock.calls[0]![0]).toMatchObject({ pick: "a" });
});

it("very full list: 300 rows scrolled never overlap or cut text at 960, 1440 and 1920", async () => {
  const rows = Array.from({ length: 300 }, (_, index) =>
    row({
      kind: "request",
      id: `full-${index}`,
      text: `Request ${index} with a long subject that wraps over two lines at the narrow sidebar width and keeps going past it`,
      section: index % 3 === 0 ? "needs_you" : index % 3 === 1 ? "in_the_works" : "blocked",
      state: index % 3 === 0 ? "needs_user" : index % 3 === 1 ? "in_progress" : "blocked",
      blockedOn:
        index % 3 === 2
          ? { kind: "job", ref: null, label: "A job with a rather long label to cut", quote: null }
          : undefined,
    }),
  );
  for (const width of [960, 1440, 1920]) {
    await page.viewport(width, 900);
    const list = listOf(rows, { pageSize: 300 });
    await using screen = await render(
      <div className="flex h-[700px] w-[320px] flex-col" data-testid="box">
        <AgendaListView
          list={list}
          currentKey={null}
          projects={null}
          actions={rowActions()}
          onMore={() => undefined}
          empty="nothing"
          dismiss={noDismiss}
        />
      </div>,
    );
    const scroller = document.querySelector<HTMLElement>("[data-agenda-scroll]")!;
    for (const top of [0, 4000, scroller.scrollHeight]) {
      scroller.scrollTop = top;
      const items = [...scroller.querySelectorAll<HTMLElement>("[data-agenda-row]")];
      const box = scroller.getBoundingClientRect();
      const seen = items
        .map((item) => item.getBoundingClientRect())
        .filter((rect) => rect.bottom > box.top && rect.top < box.bottom);
      expect(seen.length).toBeGreaterThan(3);
      for (let i = 1; i < seen.length; i += 1) {
        expect(seen[i]!.top).toBeGreaterThanOrEqual(seen[i - 1]!.bottom - 1);
      }
      expect(scroller.scrollWidth).toBeLessThanOrEqual(scroller.clientWidth + 1);
      for (const subject of scroller.querySelectorAll<HTMLElement>(
        "[data-agenda-row] button > span > span:first-child",
      )) {
        expect(subject.getBoundingClientRect().right).toBeLessThanOrEqual(box.right + 1);
      }
    }
    void screen;
  }
});

function answerFixture() {
  const source = row({
    kind: "answer",
    id: "ans",
    text: "Did it deploy?",
    section: "answers",
    answer: { message: quote("t-9", "m-9"), question: quote("t-1", "m-1") },
  } as never);
  return { source, view: viewOf(source) };
}

async function renderAnswer(actions: ItemActions) {
  const { source, view } = answerFixture();
  return render(
    <AgendaItemView
      row={view}
      raw={source}
      actions={actions}
      answerFor={() => {
        throw new Error("no decision here");
      }}
      environmentId={env}
      threadRef={null}
      starting={false}
      startFailure={undefined}
      desktop={false}
      retrying={null}
      onSwipe={() => undefined}
      onRetryMock={() => undefined}
    />,
  );
}

it("an answer row reads the answering message from the server and opens it by message id", async () => {
  const actions = itemActions();
  await using screen = await renderAnswer(actions);
  await expect.element(screen.getByText("It shipped at noon.")).toBeVisible();
  await screen.getByRole("button", { name: "Open thread" }).click();
  expect(actions.openQuote).toHaveBeenCalledWith(
    expect.objectContaining({ messageId: MessageId.make("m-9") }),
    "It shipped at noon.",
  );
});

it("an answer that cannot be read shows the failure with Retry, then the text", async () => {
  const actions = itemActions();
  vi.mocked(actions.loadAnswer)
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ text: "Second try", truncated: true });
  await using screen = await renderAnswer(actions);
  await expect.element(screen.getByText("The answer could not be read")).toBeVisible();
  await screen.getByRole("button", { name: "Retry" }).click();
  await expect.element(screen.getByText("Second try")).toBeVisible();
  await expect.element(screen.getByText("The thread holds the rest.")).toBeVisible();
});

it("the track lights the first Needs you row that is scrolled to", async () => {
  const rows = Array.from({ length: 60 }, (_, index) =>
    row({
      kind: "decide",
      id: `n-${index}`,
      text: `Decision ${index}?`,
      section: "needs_you",
      priority: index,
    }),
  );
  await using screen = await render(
    <ListHarness list={listOf(rows, { pageSize: 60 })} actions={rowActions()} />,
  );
  const scroller = document.querySelector<HTMLElement>("[data-agenda-scroll]")!;
  scroller.scrollTop = 1500;
  scroller.dispatchEvent(new Event("scroll"));
  await expect
    .poll(() => document.querySelector("[data-agenda-track]")?.getAttribute("aria-valuenow"))
    .not.toBe("1");
  void screen;
});
