import {
  attentionCardLabel,
  attentionDeck,
  attentionDeckFilter,
  attentionPage,
  createAttentionBodyAtom,
  createAttentionCountAtom,
  createCardsAtoms,
} from "./attentionDeck.ts";
import { installClientErrorReporting } from "../errorReporting.ts";
import { installCardReviewCapture } from "./cardReviewCapture.ts";
import { presentThreadShell } from "./models.ts";
import { threadKey } from "./entities.ts";
import {
  GuestMessageId,
  EnvironmentId,
  EventId,
  MessageId,
  ThreadId,
  NodeId,
  ProviderSessionId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it, vi } from "vite-plus/test";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { togglePendingUserInputOptionSelection } from "./pendingUserInput.ts";
import {
  applyOrchestrationV2ProjectionEvent,
  getProjectionArrayReplacementIndex,
} from "./orchestrationV2Projection.ts";
import { v2MessageRow, v2Now, v2Projection, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  createQuestionHistoryProjector,
  createChildThreadApprovalsAtom,
  type PendingThreadRequests,
  derivePendingThreadRequests,
  approvalTextParts,
  declinePendingApprovals,
  sendApprovalFeedback,
  makeThreadRequestsResolvedAnnouncer,
  onThreadRequestsResolved,
  appendUnsentAnswers,
  displacedCustomAnswer,
  pruneResolvedUserInputDrafts,
  seedUserInputDraftAnswers,
  unsentCustomAnswers,
  userInputDraftKey,
  type ApprovalResponder,
  type ThreadRequestsResolved,
  type ThreadPendingApproval,
} from "./threadRequests.ts";

const requestId = RuntimeRequestId.make("async-question");
const nodeId = NodeId.make("async-question-node");

describe("declining approvals before sending", () => {
  const approval: ThreadPendingApproval = {
    requestId,
    requestKind: "command",
    createdAt: "2026-10-19T00:00:00Z",
    responseCapability: "live",
  };
  const second: ThreadPendingApproval = {
    ...approval,
    requestId: RuntimeRequestId.make("second-approval"),
  };

  it("declines every pending approval before the send continues", async () => {
    let resolve!: (value: Awaited<ReturnType<ApprovalResponder>>) => void;
    const firstResponse = new Promise<Awaited<ReturnType<ApprovalResponder>>>((done) => {
      resolve = done;
    });
    const respond = vi.fn<ApprovalResponder>(async (id) =>
      id === requestId ? firstResponse : AsyncResult.success(undefined),
    );
    const submission = declinePendingApprovals([approval, second], respond);
    expect(respond.mock.calls).toEqual([[requestId, "decline"]]);
    resolve(AsyncResult.success(undefined));
    await expect(submission).resolves.toBe(true);
    expect(respond).toHaveBeenNthCalledWith(2, second.requestId, "decline");
  });

  it("blocks submission when a decline fails", async () => {
    const failure = AsyncResult.failure(Cause.fail("decline failed"));
    expect(await declinePendingApprovals([approval], async () => failure)).toBe(false);
  });

  it("skips approvals the provider can no longer answer", async () => {
    const respond = vi.fn(async () => AsyncResult.success(undefined));
    expect(
      await declinePendingApprovals(
        [{ ...approval, responseCapability: "not_resumable" }],
        respond,
      ),
    ).toBe(true);
    expect(respond).not.toHaveBeenCalled();
  });

  it("sends feedback only to the displayed request, leaving other approvals pending", async () => {
    const respond = vi.fn<ApprovalResponder>(async () => AsyncResult.success(undefined));
    const pending = derivePendingThreadRequests({
      runtimeRequests: [
        {
          ...projection.runtimeRequests[0]!,
          kind: "command",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("claude-session"),
            supportsFeedback: true,
          },
        },
        { ...projection.runtimeRequests[0]!, id: second.requestId, kind: "command" },
      ],
      turnItems: [],
    });
    expect(await sendApprovalFeedback(pending.approvals[0]!, "  Safer please.  ", respond)).toBe(
      true,
    );
    expect(respond.mock.calls).toEqual([[approval.requestId, "decline", "Safer please."]]);
  });
});

describe("pruning resolved user input drafts", () => {
  const answered = userInputDraftKey("env", "thread", "answered");
  const pending = userInputDraftKey("env", "thread", "pending");
  const otherThread = userInputDraftKey("env", "thread-2", "answered");
  const otherEnvironment = userInputDraftKey("env-2", "thread", "answered");
  const drafts = {
    [answered]: 1,
    [pending]: 2,
    [otherThread]: 3,
    [otherEnvironment]: 4,
  };

  it("drops only the thread's requests that are no longer pending", () => {
    expect(pruneResolvedUserInputDrafts(drafts, "env", "thread", ["pending"])).toEqual({
      [pending]: 2,
      [otherThread]: 3,
      [otherEnvironment]: 4,
    });
  });
});

describe("returning unsent answers", () => {
  it("takes only the typed answers of the unanswered requests on that thread", () => {
    const drafts: Parameters<typeof unsentCustomAnswers>[0] = {
      [userInputDraftKey("env", "thread", "stopped")]: {
        color: { customAnswer: "  Deep teal " },
        size: { selectedOptionValues: ["Large"] },
      },
      [userInputDraftKey("env", "thread", "answered")]: { color: { customAnswer: "Red" } },
      [userInputDraftKey("env", "thread-2", "stopped")]: { color: { customAnswer: "Blue" } },
    };
    expect(unsentCustomAnswers(drafts, "env", "thread", ["stopped"])).toEqual(["Deep teal"]);
  });

  it("puts each rescued answer under its question", () => {
    const drafts = {
      [userInputDraftKey("env", "thread", "timed-out")]: {
        color: { customAnswer: "Deep teal", questionText: "Which color?" },
        size: { customAnswer: "Large", questionText: "Which size?" },
      },
    };
    expect(unsentCustomAnswers(drafts, "env", "thread", ["timed-out"])).toEqual([
      "Which color?\nDeep teal",
      "Which size?\nLarge",
    ]);
    expect(
      appendUnsentAnswers("", unsentCustomAnswers(drafts, "env", "thread", ["timed-out"])),
    ).toBe("Which color?\nDeep teal\n\nWhich size?\nLarge");
  });

  it("puts them after the composer's own text", () => {
    expect(appendUnsentAnswers("", ["Deep teal"])).toBe("Deep teal");
    expect(appendUnsentAnswers("my draft\n", ["Deep teal", "Large"])).toBe(
      "my draft\n\nDeep teal\n\nLarge",
    );
  });
});

describe("displacedCustomAnswer", () => {
  const question = { id: "color", options: [{ label: "Red" }, { label: "Green" }] };

  it("hands back typed text an option replaced", () => {
    const draft = { customAnswer: "Neither. Use a deep teal gradient. " };
    const next = togglePendingUserInputOptionSelection(question, draft, "Green");
    expect(displacedCustomAnswer(draft, next)).toBe("Neither. Use a deep teal gradient.");
  });

  it("hands back nothing when the option was not taken or nothing was typed", () => {
    const draft = { customAnswer: "teal" };
    expect(
      displacedCustomAnswer(draft, togglePendingUserInputOptionSelection(question, draft, "Blue")),
    ).toBe("");
    const blank = { customAnswer: "  " };
    expect(
      displacedCustomAnswer(blank, togglePendingUserInputOptionSelection(question, blank, "Red")),
    ).toBe("");
  });
});

describe("announcing resolved thread requests", () => {
  const environmentId = EnvironmentId.make("env");
  const threadId = v2Projection.thread.id;
  const first = RuntimeRequestId.make("first");
  const second = RuntimeRequestId.make("second");

  function record() {
    const events: ThreadRequestsResolved[] = [];
    const unsubscribe = onThreadRequestsResolved((event) => events.push(event));
    return { events, [Symbol.dispose]: unsubscribe };
  }

  it("announces the first projection, then only when a request leaves pending", () => {
    using recorder = record();
    const announce = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);

    const pending = (id: RuntimeRequestId) => ({ id, status: "pending" as const });
    announce([pending(first)]);
    announce([pending(first), pending(second)]);
    announce([pending(first), pending(second)]);
    announce([{ id: first, status: "cancelled" }, pending(second)]);
    announce([
      { id: first, status: "cancelled" },
      { id: second, status: "resolved" },
    ]);

    expect(recorder.events).toEqual([
      { environmentId, threadId, pendingRequestIds: [first], unansweredRequestIds: [] },
      { environmentId, threadId, pendingRequestIds: [second], unansweredRequestIds: [first] },
      // Second settled resolved with no answers recorded (a provider timeout or a
      // dismiss), so it too closed unanswered; first is still cancelled in the snapshot.
      { environmentId, threadId, pendingRequestIds: [], unansweredRequestIds: [second, first] },
    ]);
  });

  it("leaves a request answered with recorded answers alone, and returns one that vanishes", () => {
    using recorder = record();
    const announce = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);

    const pending = (id: RuntimeRequestId) => ({ id, status: "pending" as const });
    announce([pending(first), pending(second)]);
    announce([
      { id: first, status: "resolved" as const, answers: { q1: "Deep teal" } },
      pending(second),
    ]);
    announce([{ id: first, status: "resolved" as const, answers: { q1: "Deep teal" } }]);

    expect(recorder.events).toEqual([
      {
        environmentId,
        threadId,
        pendingRequestIds: [first, second],
        unansweredRequestIds: [],
      },
      { environmentId, threadId, pendingRequestIds: [second], unansweredRequestIds: [] },
      { environmentId, threadId, pendingRequestIds: [], unansweredRequestIds: [second] },
    ]);
  });

  it("counts a question that settles without answers as unanswered", () => {
    using recorder = record();
    const announce = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);
    const answered = { id: second, status: "resolved" as const, answers: { color: "Red" } };

    announce([
      { id: first, status: "pending" },
      { id: second, status: "pending" },
    ]);
    announce([{ id: first, status: "resolved" }, answered]);

    expect(recorder.events.at(-1)).toEqual({
      environmentId,
      threadId,
      pendingRequestIds: [],
      unansweredRequestIds: [first],
    });
  });
});

describe("initial user input drafts", () => {
  const questions = [
    { id: "editor", initialAnswer: "  Proposed commit\n\n" },
    { id: "empty", initialAnswer: "" },
    { id: "ordinary" },
    { id: "choices", initialAnswer: "Ignore this", allowCustomAnswer: false },
  ];

  it("seeds editable answers and preserves edits and selections on later snapshots", () => {
    const seeded = seedUserInputDraftAnswers(questions, {});
    expect(seeded).toEqual({
      editor: { customAnswer: "  Proposed commit\n\n" },
      empty: { customAnswer: "" },
    });
    const edits = {
      ...seeded,
      editor: { customAnswer: "" },
      empty: { selectedOptionValues: ["empty"], customAnswer: "" },
    };
    expect(seedUserInputDraftAnswers(questions, edits)).toEqual(edits);
    expect(
      seedUserInputDraftAnswers(questions, { editor: { customAnswer: "Edited commit" } }).editor,
    ).toEqual({ customAnswer: "Edited commit" });
    expect(seedUserInputDraftAnswers(questions, {}).editor).toEqual({
      customAnswer: "  Proposed commit\n\n",
    });
  });
});
const projection: OrchestrationV2ThreadProjection = {
  ...v2Projection,
  runtimeRequests: [
    {
      id: requestId,
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "message" },
      createdAt: v2Now,
      resolvedAt: null,
    },
  ],
  turnItems: [
    {
      id: TurnItemId.make("async-question-item"),
      threadId: v2Projection.thread.id,
      runId: null,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: v2Now,
      completedAt: v2Now,
      updatedAt: v2Now,
      type: "user_input_request",
      requestId,
      responseMode: "message",
      questions: [
        {
          id: "next",
          header: "Next",
          question: "What should happen next?",
          required: true,
          allowCustomAnswer: false,
          options: [{ label: "Continue", value: "  continue  ", description: "Resume work" }],
        },
      ],
    },
  ],
};

describe("pending v2 questions", () => {
  it("keeps message responses available after the originating runtime exits", () => {
    expect(projection.providerSessions).toEqual([]);
    expect(derivePendingThreadRequests(projection).userInputs).toEqual([
      {
        requestId,
        createdAt: "2026-06-20T00:00:00.000Z",
        responseCapability: "message",
        responseMode: "message",
        dismissible: true,
        questions: [
          {
            id: "next",
            header: "Next",
            question: "What should happen next?",
            required: true,
            allowCustomAnswer: false,
            multiSelect: false,
            options: [{ label: "Continue", value: "  continue  ", description: "Resume work" }],
          },
        ],
      },
    ]);
  });
});

type QuestionItem = Extract<
  OrchestrationV2ThreadProjection["turnItems"][number],
  { readonly type: "user_input_request" }
>;

describe("question history through exact row replacements", () => {
  const baseItem = {
    threadId: v2Projection.thread.id,
    runId: null,
    nodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    status: "running" as const,
    title: null,
    startedAt: v2Now,
    completedAt: null,
    updatedAt: v2Now,
  };
  const assistantItem = (ordinal: number, text = "Hel") => ({
    ...baseItem,
    id: TurnItemId.make(`assistant-${ordinal}`),
    ordinal,
    type: "assistant_message" as const,
    messageId: MessageId.make(`message-${ordinal}`),
    text,
    streaming: true,
  });
  const localRow = (
    item: OrchestrationV2ThreadProjection["turnItems"][number],
    position: number,
  ) => ({
    item,
    position,
    sourceItemId: item.id,
    sourceThreadId: item.threadId,
    visibility: "local" as const,
  });
  const updated = (
    current: OrchestrationV2ThreadProjection,
    item: OrchestrationV2ThreadProjection["turnItems"][number],
  ) =>
    applyOrchestrationV2ProjectionEvent(current, {
      id: EventId.make(`event-${item.id}`),
      type: "turn-item.updated",
      threadId: current.thread.id,
      occurredAt: v2Now,
      payload: item,
    })!;

  it("matches a full projection through streamed rows, request changes and answers", () => {
    const question = projection.turnItems[0] as QuestionItem;
    const resolved = (answers: Record<string, string>) => ({
      ...projection.runtimeRequests[0]!,
      status: "resolved" as const,
      answers,
    });
    const explicitRequestId = RuntimeRequestId.make("explicit-question");
    const explicitAnswer = {
      requestId: explicitRequestId,
      answers: { next: "Explicit" },
      attachmentsByQuestionId: {},
      questionTextById: { next: "What should happen next?" },
    };
    const unanswered: QuestionItem = {
      ...question,
      id: TurnItemId.make("explicit-question-item"),
      ordinal: 1,
      requestId: explicitRequestId,
    };
    const explicit: QuestionItem = { ...unanswered, questionAnswer: explicitAnswer };
    const explicitRequest = {
      ...resolved({ next: "From request" }),
      id: explicitRequestId,
    };
    const stream = assistantItem(2);
    const inherited = {
      ...localRow({ ...question, id: TurnItemId.make("inherited-question-item") }, 3),
      visibility: "inherited" as const,
      sourceThreadId: ThreadId.make("parent-thread"),
    };
    const turnItems = [question, explicit, stream];
    let current: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      turnItems,
      visibleTurnItems: [...turnItems.map(localRow), inherited],
      runtimeRequests: [projection.runtimeRequests[0]!, explicitRequest],
    };
    const project = createQuestionHistoryProjector();
    const step = (next: OrchestrationV2ThreadProjection) => {
      current = next;
      const result = project(next);
      expect(result).toEqual(createQuestionHistoryProjector()(next));
      return result;
    };
    const answerOf = (rows: ReadonlyArray<{ readonly item: unknown }>, index: number) =>
      (rows[index]!.item as { readonly questionAnswer?: { readonly answers: unknown } })
        .questionAnswer?.answers;

    expect(step(current)).toBe(current.visibleTurnItems);
    expect(step(updated(current, assistantItem(2, "Hello")))).toBe(current.visibleTurnItems);

    // The last duplicate request wins, and every row asking it gets the answer.
    const answered = step({
      ...current,
      runtimeRequests: [
        projection.runtimeRequests[0]!,
        resolved({ next: "Continue" }),
        explicitRequest,
      ],
    });
    expect(answerOf(answered, 0)).toEqual({ next: "Continue" });
    expect(answerOf(answered, 1)).toEqual({ next: "Explicit" });
    expect(answerOf(answered, 3)).toEqual({ next: "Continue" });

    const whileOverlaid = step(updated(current, assistantItem(2, "Hello there")));
    expect(whileOverlaid[0]).toBe(answered[0]);
    expect(whileOverlaid[3]).toBe(answered[3]);
    expect(getProjectionArrayReplacementIndex(answered, whileOverlaid)).toBe(2);

    const changedAnswer = step({
      ...current,
      runtimeRequests: [resolved({ next: "Stop" }), explicitRequest],
    });
    expect(answerOf(changedAnswer, 0)).toEqual({ next: "Stop" });

    const reopened = step({
      ...current,
      runtimeRequests: [projection.runtimeRequests[0]!, explicitRequest],
    });
    expect(reopened).toBe(current.visibleTurnItems);

    // Dropping an explicit answer falls back to its resolved request.
    const restored = step(updated(current, unanswered));
    expect(answerOf(restored, 1)).toEqual({ next: "From request" });

    const retitled: QuestionItem = {
      ...unanswered,
      questions: [{ ...question.questions[0]!, question: "Now what?" }],
    };
    const retitledRows = step(updated(current, retitled));
    expect(retitledRows[1]!.item).toMatchObject({
      questionAnswer: { questionTextById: { next: "Now what?" } },
    });
  });
});

it("loads only child approvals and retains their destination across environments", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");
  const parent = { environmentId: local, threadId: ThreadId.make("parent") };
  const childId = ThreadId.make("child");
  const children = Atom.make(
    [local, remote].map((environmentId) => ({
      ...presentThreadShell(environmentId, v2ThreadShell),
      id: childId,
      title: environmentId,
      hasPendingApprovals: true,
    })),
  );
  const details = Atom.family((key: string) =>
    Atom.make<PendingThreadRequests | null>({
      approvals: [
        {
          requestId: RuntimeRequestId.make(key),
          requestKind: "command",
          createdAt: "2026-10-19T00:00:00Z",
          responseCapability: "live",
        },
      ],
      userInputs: [],
    }),
  );
  const readDetails = vi.fn((ref: ScopedThreadRef) => details(threadKey(ref)));
  const approvalsAtom = createChildThreadApprovalsAtom({
    childThreadInputsAtom: () => children,
    pendingRequestsAtom: readDetails,
  });
  const registry = AtomRegistry.make();
  const unmount = registry.mount(approvalsAtom(parent));
  const pending = registry.get(approvalsAtom(parent));
  expect(pending.map((entry) => entry.thread)).toEqual(
    [local, remote].map((environmentId) => ({ environmentId, threadId: childId })),
  );
  expect(pending.map((entry) => entry.title)).toEqual(["local", "remote"]);
  registry.set(details(threadKey({ environmentId: remote, threadId: childId })), {
    approvals: [],
    userInputs: [],
  });
  expect(registry.get(approvalsAtom(parent))).toEqual([pending[0]]);
  readDetails.mockClear();
  registry.set(
    children,
    registry
      .get(children)
      .map((child) => ({ ...child, hasPendingApprovals: false, hasPendingUserInput: true })),
  );
  expect(registry.get(approvalsAtom(parent))).toEqual([]);
  expect(readDetails).not.toHaveBeenCalled();
  unmount();
  registry.dispose();
});

it("names the characters of an approval that a screen would not draw", () => {
  const named = (text: string) =>
    approvalTextParts(text)
      .parts.map((part) => (part.named ? `<${part.text}>` : part.text))
      .join("");
  expect(named("echo one\rtwo\r\n\tthree")).toBe("echo one<\\r>two<\\r>\n\tthree");
  expect(named("a\b\u001B[2K\u0000\u007F\u0085\u000B\u000C")).toBe(
    "a<\\b\\e>[2K<U+0000U+007FU+0085U+000BU+000C>",
  );
  expect(named("a b c‮d⁧e​f‍g\u{E0072}")).toBe(
    "a<U+2028>b<U+2029>c<U+202E>d<U+2067>e<U+200B>f<U+200D>g<U+E0072>",
  );
  expect(named("a︀ a\u{E0100} é͏ ㅤ a᠋ ᠎ ؜")).toBe(
    "a<U+FE00> a<U+E0100> é<U+034F> <U+3164> a<U+180B> <U+180E> <U+061C>",
  );
  // Every drawn character stays: plain text, accents, a line feed and a tab.
  const drawn = "git commit -m 'café é 漢字 نمی'\n\tgit push";
  expect(approvalTextParts(drawn).parts).toEqual([{ text: drawn }]);
  expect(approvalTextParts("")).toEqual({
    parts: [],
    tail: [],
    shownLength: 0,
    hiddenLength: 0,
    length: 0,
  });
});

it("shows the beginning and the end of approval text that passes its limit", () => {
  const limit = { length: 8, namedRuns: 2, tailLength: 3, tailNamedRuns: 1 };
  const read = (parts: ReadonlyArray<{ text: string; named?: true }>) =>
    parts.map((part) => (part.named ? `<${part.text}>` : part.text)).join("");
  const scan = (text: string) => {
    const { parts, tail, hiddenLength } = approvalTextParts(text, limit);
    return [read(parts), hiddenLength, read(tail)];
  };
  // Under the limit or at it, all of the text.
  expect(scan("abcdefg")).toEqual(["abcdefg", 0, ""]);
  expect(scan("abcdefgh")).toEqual(["abcdefgh", 0, ""]);
  expect(scan("a\r\rb\rc")).toEqual(["a<\\r\\r>b<\\r>c", 0, ""]);
  // Over it, the beginning and the end, which together are as long as the limit.
  expect(scan("abcdefghi")).toEqual(["abcde", 1, "ghi"]);
  expect(scan("abcdefghijklmnop sh x")).toEqual(["abcde", 13, "h x"]);
  // Neither cut falls inside a code point.
  expect(scan("abcd\u{1F469}fgh")).toEqual(["abcd", 2, "fgh"]);
  expect(scan("abcdefg\u{1F469}h")).toEqual(["abcde", 2, "\u{1F469}h"]);
  expect(scan("abcdef\u{1F469}hi")).toEqual(["abcde", 3, "hi"]);
  // Characters in the end are named like those in the beginning, and its runs are the last ones.
  expect(scan("abcdefg\r‮")).toEqual(["abcde", 1, "g<\\rU+202E>"]);
  expect(scan("abcdefg\ra\r")).toEqual(["abcde", 3, "a<\\r>"]);
  // Past the runs of the beginning, the text up to the next run and then the end.
  expect(scan("\ra\rb\rcde")).toEqual(["<\\r>a<\\r>b", 1, "cde"]);
  // An end that starts where the beginning stopped leaves nothing out, so the text is whole.
  expect(scan("a\rb\rc\rd")).toEqual(["a<\\r>b<\\r>c<\\r>d", 0, ""]);

  // Whatever the length, the two parts are the two ends of the text and no code point is split.
  const unit = "a\u{1F469}bc\u{1F4BB}";
  for (let length = 0; length <= 3 * unit.length; length += 1) {
    const text = unit
      .repeat(3)
      .slice(0, length)
      .replace(/[\uD800-\uDBFF]$/, "");
    const { parts, tail, shownLength, hiddenLength } = approvalTextParts(text, limit);
    expect(read(parts)).toBe(text.slice(0, shownLength));
    expect(read(tail)).toBe(hiddenLength > 0 ? text.slice(shownLength + hiddenLength) : "");
    expect(hiddenLength > 0).toBe(text.length > limit.length);
    expect(`${read(parts)}|${read(tail)}`).not.toMatch(/\p{Cs}/u);
  }
});

it("counts every question across requests and environments without duplicating a raised hand", () => {
  const thread = presentThreadShell(EnvironmentId.make("local"), {
    ...v2ThreadShell,
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("first"),
      kind: "user_input",
      createdAt: v2Now,
    },
  });
  const shell = { ...thread, hasPendingUserInput: true, archivedAt: null, deletedAt: null };
  const remote = { ...shell, environmentId: EnvironmentId.make("remote") };
  const request = (id: string, count: number) => ({
    requestId: RuntimeRequestId.make(id),
    createdAt: thread.createdAt,
    responseCapability: "message" as const,
    dismissible: true,
    questions: Array.from({ length: count }, (_, i) => ({
      id: String(i),
      question: "Repeated label",
      header: "Topic",
      multiSelect: false,
      options: [],
    })),
  });
  const read = vi.fn(() => ({
    approvals: [],
    userInputs: [request("first", 2), request("second", 1)],
  }));
  const rows = [
    shell,
    remote,
    { ...shell, archivedAt: thread.createdAt },
    {
      ...presentThreadShell(EnvironmentId.make("local"), v2ThreadShell),
      settledOverride: "settled" as const,
    },
  ];
  const deck = attentionDeck(rows, read, thread.createdAt);
  const source = Atom.make(deck);
  const count = createAttentionCountAtom(source);
  const registry = AtomRegistry.make();
  const unmount = registry.mount(count);
  expect(registry.get(count)).toBe(6);
  const snoozed = { ...deck.items[0]!, snoozed: true };
  registry.set(source, { items: [snoozed, deck.items[1]!], loading: false });
  expect(registry.get(count)).toBe(1);
  registry.set(source, { items: [snoozed], loading: false });
  expect(registry.get(count)).toBe(0);
  registry.set(source, { items: [], loading: true });
  expect(registry.get(count)).toBeNull();
  unmount();
  registry.dispose();
  expect(read).toHaveBeenCalledTimes(2);
  expect(deck.items.map((item) => item.questionIndex)).toEqual([0, 1, 0, 0, 1, 0]);
  expect(new Set(deck.items.map((item) => item.key)).size).toBe(6);
  expect(attentionPage(deck, deck.items[4]!.key, false).index).toBe(4);
  const batch = attentionDeck(
    [shell],
    () => ({ approvals: [], userInputs: [request("sizes", 4), request("more", 4)] }),
    thread.createdAt,
  );
  const remaining = { items: batch.items.slice(4), loading: false };
  expect(attentionPage(remaining, batch.items[3]!.key, false, batch).card).toBe(batch.items[4]);
  expect(attentionPage(remaining, batch.items[7]!.key, false, batch).index).toBe(3);
  expect(
    attentionPage(
      { ...remaining, items: remaining.items.slice(0, 2) },
      batch.items[7]!.key,
      false,
      batch,
    ).index,
  ).toBe(1);
  expect(
    attentionDeck(rows, read, thread.createdAt, {
      threadId: shell.id,
      environmentId: shell.environmentId,
    }).items,
  ).toHaveLength(3);
  expect(attentionDeck([shell], () => null, thread.createdAt)).toEqual({
    items: [],
    loading: true,
  });
});

it("applies the same host and project filter to the Cards badge and deck", () => {
  const home = EnvironmentId.make("home");
  const otherHost = EnvironmentId.make("other");
  const runId = RunId.make("review");
  const base = presentThreadShell(home, {
    ...v2ThreadShell,
    status: "completed",
    latestRunId: runId,
    latestRunCompletedAt: v2Now,
    attention: { kind: "result", runId, sourceRunId: runId, summary: "Review the results." },
  });
  const other = { ...base, environmentId: otherHost };
  const sibling = {
    ...base,
    id: ThreadId.make("sibling"),
    projectId: ProjectId.make("sibling-project"),
  };
  const { cardsCountAtom, cardsDeckAtom, cardsFilteredCountAtom } = createCardsAtoms({
    threadShellsAtom: Atom.make([base, other, sibling]),
    pendingRequestsAtom: () => Atom.make(null),
    quietThreadAtom: () => Atom.make(null),
    visibleTurnItemsAtom: () => Atom.make([]),
  });
  const registry = AtomRegistry.make();
  try {
    expect(registry.get(cardsCountAtom)).toBe(3);
    const filter = attentionDeckFilter(
      [home],
      [{ environmentId: home, projectId: base.projectId }],
    )!;
    expect(registry.get(cardsFilteredCountAtom(filter))).toBe(1);
    expect(registry.get(cardsDeckAtom(undefined, filter)).items.map((card) => card.thread)).toEqual(
      [base],
    );
    const empty = { ...filter, environmentIds: [otherHost] };
    expect(registry.get(cardsFilteredCountAtom(empty))).toBe(0);
    expect(registry.get(cardsDeckAtom(undefined, empty)).items).toEqual([]);
  } finally {
    registry.dispose();
  }
});

it("keeps the explicit input summary when the same run has a routine update", () => {
  const runId = RunId.make("quiet-hours");
  const summary = "Which hours should the auditor stay quiet?";
  const routine =
    "The connect job finished successfully, so there's nothing new: the VPN is up and the build host resolves.";
  const row = v2MessageRow(routine, 0);
  if (row.item.type !== "user_message") throw new Error("Missing message fixture");
  const items = Atom.make<OrchestrationV2ThreadProjection["visibleTurnItems"]>([
    {
      ...row,
      item: {
        ...row.item,
        type: "assistant_message",
        messageId: MessageId.make("vpn-update"),
        text: routine,
        streaming: false,
        runId,
      },
    },
  ]);
  const details = {
    visibleTurnItemsAtom: () => items,
    quietThreadAtom: () => Atom.make(null),
  };
  const registry = AtomRegistry.make();
  try {
    for (const [kind, expected] of [
      ["input", summary],
      ["result", routine],
    ] as const) {
      const thread = presentThreadShell(EnvironmentId.make("work"), {
        ...v2ThreadShell,
        status: "completed",
        latestRunId: runId,
        latestRunCompletedAt: v2Now,
        attention: { kind, runId, sourceRunId: runId, summary },
      });
      const [card] = attentionDeck([thread], () => null, thread.createdAt).items;
      if (!card) throw new Error("Missing card for the recorded attention vote");
      expect(registry.get(createAttentionBodyAtom(card, details))).toEqual({
        text: expected,
        status: "ready",
      });
    }
  } finally {
    registry.dispose();
  }
});

it("includes a request for a reply without a runtime question and leaves routine work out", () => {
  const runId = RunId.make("reply");
  const shell = presentThreadShell(EnvironmentId.make("local"), {
    ...v2ThreadShell,
    status: "completed",
    latestRunId: runId,
    latestRunCompletedAt: v2Now,
    attention: { kind: "input", runId, sourceRunId: runId, summary: "Choose the clock size." },
  });
  const read = vi.fn(() => null);
  const routine = {
    ...shell,
    source: { ...shell.source, attention: { kind: "routine" as const, runId, sourceRunId: runId } },
  };
  const deck = attentionDeck([shell, routine], read, shell.createdAt);
  expect(read).not.toHaveBeenCalled();
  expect(deck.items.map((item) => item.kind)).toEqual(["input"]);
  expect(deck.items[0]?.preview).toBe("Choose the clock size.");
  expect(deck.items.map(attentionCardLabel)).toEqual(["Choose the clock size."]);
  const failed = presentThreadShell(shell.environmentId, {
    ...v2ThreadShell,
    status: "failed",
    latestRunId: runId,
    latestRunStartedAt: null,
    latestRunCompletedAt: v2Now,
    attention: { kind: "unclassified", runId, sourceRunId: runId },
  });
  expect(attentionDeck([failed], read, shell.createdAt).items).toEqual([]);
  const attachmentPrompt = MessageId.make("attachment-prompt");
  const textPrompt = MessageId.make("text-prompt");
  const unanswered = {
    ...failed,
    source: {
      ...failed.source,
      unansweredMessageIds: [attachmentPrompt, textPrompt],
      unansweredMessagePreviews: {
        [attachmentPrompt]: "55409.png",
        [textPrompt]: "you have 65 queued messages. We want everything to be hyperoptimized",
      },
    },
  };
  expect(attentionDeck([unanswered], read, shell.createdAt).items).toEqual([]);
  expect(
    attentionDeck([{ ...unanswered, latestRun: shell.latestRun }], read, shell.createdAt).items,
  ).toEqual([]);

  const result = { kind: "result" as const, runId, sourceRunId: runId };
  const carried = {
    ...unanswered,
    source: {
      ...unanswered.source,
      attention: { ...result, sourceRunId: RunId.make("earlier"), summary: "Preview ready" },
    },
  };
  const retained = attentionDeck([carried], read, shell.createdAt).items;
  const retainedResult = retained[0];
  if (!retainedResult) throw new Error("Missing carried result");
  const missingResult = { ...retainedResult, preview: retainedResult.title };
  const reports: Array<{ kind: string; tags?: Readonly<Record<string, string>> | undefined }> = [];
  installClientErrorReporting({
    enabled: () => true,
    setActive: () => {},
    observe: () => {},
    report: (entry) => reports.push({ kind: entry.kind, tags: entry.tags }),
  });
  const registry = AtomRegistry.make();
  try {
    const missingAtom = createAttentionBodyAtom(missingResult, {
      quietThreadAtom: () =>
        Atom.make({ environmentId: carried.environmentId, projection: v2Projection }),
      visibleTurnItemsAtom: () => Atom.make([]),
    });
    expect(registry.get(missingAtom)).toEqual({ text: "", status: "missing" });
    expect(registry.get(missingAtom)).toEqual({ text: "", status: "missing" });
    expect(reports).toHaveLength(1);
    expect(reports[0]?.kind).toBe("cards-missing-body");
    expect(reports[0]?.tags?.cardKind).toBe("result");
  } finally {
    registry.dispose();
    installClientErrorReporting({
      enabled: () => false,
      setActive: () => {},
      observe: () => {},
      report: () => {},
    });
  }
  const priorInput = {
    ...failed,
    source: {
      ...failed.source,
      attention: {
        ...carried.source.attention,
        kind: "input" as const,
        summary: "Choose the clock size.",
      },
    },
  };
  expect(
    attentionDeck([priorInput], read, shell.createdAt).items.map((item) => item.preview),
  ).toEqual(["Choose the clock size."]);
  expect(retained.map((item) => item.preview)).toEqual(["Preview ready"]);
  expect(
    attentionDeck([{ ...carried, settledOverride: "settled" }], read, shell.createdAt).items,
  ).toEqual([]);
  expect(
    attentionDeck([{ ...carried, latestRun: shell.latestRun }], read, shell.createdAt).items.map(
      (item) => item.key,
    ),
  ).toEqual(retained.map((item) => item.key));
  const resultCard = (summary?: string) =>
    attentionDeck(
      [{ ...shell, source: { ...shell.source, attention: { ...result, summary } } }],
      read,
      shell.createdAt,
    ).items[0];
  const resultPreview = (summary?: string) => resultCard(summary)?.preview;
  const summary =
    "Android Chats top-bar Cards fix verified on emulator (b4162f86b0a on ec728b3d7f4).";
  const entry = resultCard(summary);
  if (!entry) throw new Error("Missing result card");
  expect(attentionCardLabel(entry)).toBe("Android Chats top-bar Cards fix verified on emulator");
  expect(entry.preview).toBe(summary);
  expect(resultPreview("Clock preview ready.")).toBe("Clock preview ready.");
  expect(resultPreview()).toBe(shell.title);
  const mixed = attentionDeck(
    [{ ...shell, pendingGuestMessageCount: 1 }],
    read,
    shell.createdAt,
    undefined,
    () => ({
      guestName: null,
      messages: [
        {
          id: GuestMessageId.make("guest"),
          text: "Please check",
          submittedAt: shell.createdAt,
          status: "pending",
        },
      ],
    }),
  );
  expect(mixed.items.map((item) => item.kind)).toEqual(["guest", "input"]);
  expect(mixed.loading).toBe(false);
  expect(deck.loading).toBe(false);
});

it("shows each pending guest message even on a settled thread", () => {
  const thread = {
    ...presentThreadShell(EnvironmentId.make("local"), v2ThreadShell),
    pendingGuestMessageCount: 2,
    settledOverride: "settled" as const,
  };
  const messages = (["pending", "sent", "pending"] as const).map((status, i) => ({
    status,
    text: "Guest " + i,
    id: GuestMessageId.make("message-" + i),
    submittedAt: thread.createdAt,
  }));
  const deck = attentionDeck(
    [thread],
    () => null,
    thread.createdAt,
    undefined,
    () => ({ guestName: "Guest", messages }),
  );
  expect(deck.loading).toBe(false);
  expect(deck.items.map((item) => item.guest?.message.id)).toEqual(["message-0", "message-2"]);
  expect(
    attentionDeck(
      [thread],
      () => null,
      thread.createdAt,
      undefined,
      () => null,
    ).loading,
  ).toBe(true);
});

it("hands each observed card to the review inbox even if the card disappears during delivery", async () => {
  const review = EnvironmentId.make("review-host");
  const source = EnvironmentId.make("source-host");
  const makeCard = (ordinal: number) => {
    const runId = RunId.make(`run:${ordinal}`);
    return presentThreadShell(source, {
      ...v2ThreadShell,
      status: "completed",
      latestRunId: runId,
      latestRunCompletedAt: v2Now,
      attention: { kind: "result", runId, sourceRunId: runId, summary: `Result ${ordinal}` },
    });
  };
  const registry = AtomRegistry.make();
  const deckAtom = Atom.make(attentionDeck([makeCard(1)], () => null, DateTime.formatIso(v2Now)));
  const firstWrite = Promise.withResolvers<boolean>();
  const secondWrite = Promise.withResolvers<void>();
  const record = vi
    .fn<Parameters<typeof installCardReviewCapture>[0]["record"]>()
    .mockReturnValueOnce(firstWrite.promise)
    .mockImplementationOnce(async () => {
      secondWrite.resolve();
      return true;
    });
  const stop = installCardReviewCapture({
    registry,
    surface: "mobile",
    deckAtom,
    enabledEnvironments: Atom.make([review]),
    record,
  });
  try {
    expect(record.mock.calls[0]?.[0]).toMatchObject({
      environmentId: review,
      input: { environmentId: source, sourceId: "run:1", kind: "result" },
    });
    registry.set(
      deckAtom,
      attentionDeck([makeCard(2)], () => null, DateTime.formatIso(v2Now)),
    );
    registry.set(deckAtom, { items: [], loading: false });
    firstWrite.resolve(true);
    await secondWrite.promise;
    expect(record.mock.calls[1]?.[0]).toMatchObject({
      environmentId: review,
      input: { environmentId: source, sourceId: "run:2", kind: "result" },
    });
    expect(record).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    registry.dispose();
  }
});

it("restores a closed card from the client outbox with an empty deck", async () => {
  const review = EnvironmentId.make("review-host");
  const source = EnvironmentId.make("source-host");
  const observation = {
    environmentId: review,
    input: {
      environmentId: source,
      cardKey: "card:closed",
      threadId: ThreadId.make("thread:source"),
      sourceId: "request:closed",
      surface: "mobile",
      kind: "question",
    },
  };
  const registry = AtomRegistry.make();
  const savedEmpty = Promise.withResolvers<void>();
  const record = vi
    .fn<Parameters<typeof installCardReviewCapture>[0]["record"]>()
    .mockResolvedValue(true);
  const stop = installCardReviewCapture({
    registry,
    surface: "mobile",
    deckAtom: Atom.make(attentionDeck([], () => null, DateTime.formatIso(v2Now))),
    enabledEnvironments: Atom.make([review]),
    record,
    storage: {
      load: async () => JSON.stringify([observation]),
      save: async (contents) => {
        if (contents === "[]") savedEmpty.resolve();
      },
    },
  });
  try {
    await savedEmpty.promise;
    expect(record.mock.calls).toEqual([[observation]]);
  } finally {
    stop();
    registry.dispose();
  }
});
