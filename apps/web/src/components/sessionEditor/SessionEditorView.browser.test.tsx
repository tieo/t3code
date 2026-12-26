import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import * as Atom from "effect/reactivity/Atom";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { SessionEditorRow } from "@t3tools/contracts/sessionEditor";

const calls = vi.hoisted(() => ({
  applied: [] as unknown[],
  pending: null as null | {
    armId: string;
    state: string;
    reason: string;
    operationCount: number;
    operations: unknown[];
  },
  disarmed: [] as unknown[],
  fullTextReads: 0,
  refresh: null as Promise<unknown> | null,
  memory: [] as unknown[],
}));

const sessionRow = (
  uuid: string,
  kind: SessionEditorRow["kind"],
  text: string,
  extra: Partial<SessionEditorRow> = {},
): SessionEditorRow => ({
  uuid,
  messageId: uuid,
  kind,
  text,
  textTruncated: false,
  toolName: null,
  pairUuid: null,
  fingerprint: "original-" + uuid,
  ...extra,
});

// Newest first, as the server pages them.
const SERVER_ROWS: ReadonlyArray<SessionEditorRow> = [
  sessionRow("u3", "user", "Third message"),
  sessionRow("a2", "assistant", "Second answer"),
  sessionRow("u2", "user", "x".repeat(1500), { textTruncated: true }),
  sessionRow("c1", "compaction", "Summary of earlier work"),
  sessionRow("u1", "user", "Before compaction"),
];

vi.mock(
  import("../../state/sessionEditor"),
  () =>
    ({
      memoryList: { name: "memory-list", permissionAtom: () => Atom.make(true) },
      memoryRead: { name: "memory-read" },
      memorySave: { name: "memory-save", permissionAtom: () => Atom.make(true) },
      memoryDelete: { name: "memory-delete" },
      memoryRestore: { name: "memory-restore" },
      messagesList: { name: "messages-list" },
      sessionEditorRead: { name: "read" },
      sessionEditorReadEntry: { name: "read-entry" },
      sessionEditorApply: { name: "apply" },
      sessionEditorPutBack: { name: "put-back" },
      sessionEditorArmApply: { name: "arm" },
      sessionEditorDisarmApply: { name: "disarm" },
      sessionEditorGetPendingApply: { name: "get-pending" },
    }) as never,
);

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: { name: string }) =>
    async ({ input }: { input: unknown }) => {
      if (command.name === "read" && calls.refresh) return calls.refresh;
      if (command.name === "memory-list")
        return {
          _tag: "Success",
          value: {
            _tag: "known",
            groups: [
              { scope: "project", folder: "/test/memory", files: [] },
              {
                scope: "rules",
                folder: null,
                files: [
                  { id: "rules/project/AGENTS.md", name: "AGENTS.md", bytes: 6, modifiedAt: null },
                ],
              },
            ],
          },
        };
      if (command.name === "memory-read" || command.name === "memory-save") {
        const file = {
          id: "rules/project/AGENTS.md",
          path: "/test/AGENTS.md",
          readOnly: false,
          text: "before",
          revision: "original",
        };
        if (command.name === "memory-read") return { _tag: "Success", value: file };
        calls.memory.push(input);
        return {
          _tag: "Success",
          value: { file: { ...file, text: "after", revision: "saved" }, copy: { id: "undo" } },
        };
      }
      if (command.name === "read-entry") {
        calls.fullTextReads += 1;
        return { _tag: "Success", value: { text: "y".repeat(47_414) } };
      }
      if (command.name === "apply") {
        calls.applied.push(input);
        return {
          _tag: "Success",
          value: { revision: "r2", copy: { id: "c", sizeBytes: 1, createdAt: "t" } },
        };
      }
      if (command.name === "disarm") {
        calls.disarmed.push(input);
        calls.pending = null;
        return { _tag: "Success", value: { disarmed: true } };
      }
      if (command.name === "get-pending") {
        return {
          _tag: "Success",
          value: { route: "in_place", turnRunning: false, pending: calls.pending },
        };
      }
      if (command.name === "put-back") return { _tag: "Success", value: { revision: "r3" } };
      return {
        _tag: "Success",
        value: {
          revision: "r1",
          rows:
            (input as { threadId: string }).threadId === "paged"
              ? (input as { before?: number }).before
                ? SERVER_ROWS.slice(-1)
                : SERVER_ROWS.slice(0, -1)
              : SERVER_ROWS,
          nextBefore:
            (input as { threadId: string }).threadId === "paged" &&
            !(input as { before?: number }).before
              ? 1
              : null,
          unparseableLines: 0,
          copies:
            (input as { threadId: string }).threadId === "history"
              ? [
                  {
                    id: "copy-2",
                    sizeBytes: 2048,
                    createdAt: "2026-12-17T12:49:00.000Z",
                    changes: [
                      { _tag: "deleted", place: { role: "assistant", number: 2 }, before: "gone" },
                    ],
                  },
                  {
                    id: "copy-1",
                    sizeBytes: 2048,
                    createdAt: "2026-12-17T12:46:00.000Z",
                    changes: [
                      {
                        _tag: "edited",
                        place: { role: "assistant", number: 2 },
                        before: "done one. second",
                        after: "done one, EDITED. second",
                      },
                    ],
                  },
                  { id: "copy-0", sizeBytes: 3072, createdAt: "2026-12-17T12:40:00.000Z" },
                ]
              : [],
        },
      };
    }) as never,
}));

import { act, render } from "../../../test/render";
import { useSessionEditorMode, activateSessionEditorLink } from "../../state/sessionEditorMode";
import { SessionEditorView, SessionTimelineRow } from "./SessionEditorView";

const view = (enabled = true, thread = "thread") => (
  <div style={{ height: 600, display: "flex" }}>
    <SessionEditorView
      environmentId={EnvironmentId.make("environment")}
      key={thread}
      threadId={ThreadId.make(thread)}
      enabled={enabled}
    >
      {SERVER_ROWS.toReversed().map((row) => (
        <SessionTimelineRow key={row.uuid} row={{ kind: "message", message: { id: row.uuid } }}>
          <span>{row.text}</span>
        </SessionTimelineRow>
      ))}
      <textarea aria-label="Composer" />
    </SessionEditorView>
  </div>
);

const rowOf = (screen: Awaited<ReturnType<typeof render>>, text: string) =>
  screen.getByRole("group", { name: new RegExp(text) });

it("edits, deletes, undoes and applies from the rows, and marks rows the agent no longer reads", async () => {
  calls.applied.length = 0;
  await using screen = await render(view());
  await expect.element(screen.getByText("Third message")).toBeVisible();
  await expect.element(screen.getByText("Not read")).toBeVisible();

  await screen.getByText("Third message").hover();
  await rowOf(screen, "Third message").getByRole("button", { name: "Edit" }).click();
  await screen.getByRole("textbox", { name: "Edit" }).fill("Third, changed");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.element(screen.getByRole("textbox", { name: "Edit" })).not.toBeInTheDocument();
  await expect.element(screen.getByTestId("changes-bar")).not.toBeInTheDocument();
  await vi.waitFor(() => expect(calls.applied).toHaveLength(1));

  // Escape cancels the field first
  await screen.getByText("Second answer").hover();
  await rowOf(screen, "Second answer").getByRole("button", { name: "Edit" }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("textbox", { name: "Edit" })).not.toBeInTheDocument();

  // Delete, then undo it
  await screen.getByText("Second answer").hover();
  await rowOf(screen, "Second answer").getByRole("button", { name: "Delete" }).click();
  await expect.element(screen.getByText("Going")).toBeVisible();
  await rowOf(screen, "Second answer").getByRole("button", { name: "Undo" }).click();
  await expect.element(screen.getByText("Going")).not.toBeInTheDocument();

  await vi.waitFor(() => expect(calls.applied).toHaveLength(1));
  expect(calls.applied[0]).toMatchObject({
    revision: "r1",
    operations: [{ _tag: "edit", uuid: "u3", text: "Third, changed" }],
  });
});

it("opens the full text of a long message only when it is edited, and works from the keyboard", async () => {
  calls.fullTextReads = 0;
  await using screen = await render(view());
  await expect.element(screen.getByText("Third message")).toBeVisible();
  expect(calls.fullTextReads).toBe(0);
  document.querySelector<HTMLElement>('[data-row-uuid="u3"]')?.focus();
  await userEvent.keyboard("{ArrowUp}{ArrowUp}{Enter}");
  const field = screen.getByRole("textbox", { name: "Edit" });
  await expect.element(field).toBeEnabled();
  expect(calls.fullTextReads).toBe(1);
  await expect.element(field).toHaveValue("y".repeat(47_414));

  await userEvent.keyboard("{Escape}");
  await expect.element(field).not.toBeInTheDocument();
  document.querySelector<HTMLElement>('[data-row-uuid="a2"]')?.focus();
  await userEvent.keyboard("{Delete}");
  await expect.element(screen.getByText("Going")).toBeVisible();
  await userEvent.keyboard("{Control>}z{/Control}");
  await expect.element(screen.getByText("Going")).not.toBeInTheDocument();
});

it("keeps the normal timeline and composer mounted while editing and reopening a draft", async () => {
  await using screen = await render(view(false));
  const composer = screen.getByRole("textbox", { name: "Composer" });
  await composer.fill("Next turn");
  const original = composer.element();
  await screen.rerender(view());
  await expect.element(screen.getByText("Third message")).toBeVisible();
  await rowOf(screen, "Third message").getByRole("button", { name: "Edit" }).click();
  await screen.getByRole("textbox", { name: "Edit" }).fill("   preserve whitespace   ");
  await screen.rerender(view(false));
  await screen.rerender(view());
  await expect
    .element(screen.getByRole("textbox", { name: "Edit" }))
    .toHaveValue("   preserve whitespace   ");
  expect(composer.element()).toBe(original);
  await expect.element(composer).toHaveValue("Next turn");
});

it("returns to the same draft after opening another thread", async () => {
  await using screen = await render(view(true, "source"));
  await rowOf(screen, "Third message").getByRole("button", { name: "Edit" }).click();
  const field = screen.getByRole("textbox", { name: "Edit" });
  await field.fill("unsaved text");
  await screen.rerender(view(true, "other"));
  await expect.element(field).not.toBeInTheDocument();
  await screen.rerender(view(true, "source"));
  await expect.element(field).toHaveValue("unsaved text");
  await userEvent.keyboard("{Escape}");
});

it("returns a refused batch to the editor after reopening without cancelling another device's changes", async () => {
  calls.pending = {
    armId: "old",
    state: "refused",
    reason: "The turn was interrupted.",
    operationCount: 1,
    operations: [{ _tag: "edit", uuid: "u3", expected: "original-u3", text: "Recovered edit" }],
  };
  try {
    await using screen = await render(view(true, "pending"));
    await expect.element(screen.getByText("Third message")).toBeVisible();
    await expect.element(screen.getByText("Not applied")).toBeVisible();
    await screen.getByRole("button", { name: "Cancel" }).click();
    expect(calls.disarmed.at(-1)).toEqual({ threadId: "pending", armId: "old" });
    await expect.element(screen.getByText("Recovered edit")).toBeVisible();
    await expect.element(screen.getByText("Not applied")).not.toBeInTheDocument();
  } finally {
    calls.pending = null;
  }
});

it("opens only the linked thread once when the router stays on its route", () => {
  const params = { environmentId: "env", threadId: "mcp:main" };
  const activate = (edit: unknown) => activateSessionEditorLink({ params, search: { edit } });
  const mode = useSessionEditorMode.getState;
  mode().exit();
  activate("mcp:another");
  expect(mode().activeKey).toBeNull();
  activate("mcp:main");
  activate("mcp:main");
  expect(mode().activeKey).toBe("env:mcp:main");
  mode().exit();
  activate(1);
  expect(mode().activeKey).toBe("env:mcp:main");
  mode().exit();
});

it("keeps earlier messages editable inline and recovers a cancelled edit beyond the first page", async () => {
  calls.pending = {
    armId: "older",
    state: "refused",
    reason: "Changed",
    operationCount: 1,
    operations: [{ _tag: "edit", uuid: "u1", expected: "original-u1", text: "First again" }],
  };
  try {
    await using screen = await render(view(true, "paged"));
    await expect.element(screen.getByRole("button", { name: "Load earlier" })).toBeVisible();
    await screen.getByRole("button", { name: "Cancel" }).click();
    await expect.element(screen.getByText("First again")).toBeVisible();
    await expect
      .element(rowOf(screen, "First again").getByRole("button", { name: "Edit" }))
      .toBeInTheDocument();
  } finally {
    calls.pending = null;
  }
});

it("revises one staged insertion without duplicating it or losing its anchor", async () => {
  calls.applied.length = 0;
  await using screen = await render(view(true, "revise"));
  await rowOf(screen, "Third message").getByRole("button", { name: "Insert" }).click();
  await screen.getByRole("textbox", { name: "Insert" }).fill("first draft");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.element(screen.getByText("first draft")).toBeVisible();
  const bar = screen.getByTestId("changes-bar");
  await bar.getByRole("button", { name: "Changes" }).click();
  await screen.getByTestId("editor-review").getByRole("button", { name: "Edit" }).click();
  await screen.getByRole("textbox", { name: "Insert" }).fill("revised");
  await screen.getByRole("button", { name: "Agent" }).click();
  await screen.getByRole("textbox", { name: "Insert" }).click();
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await screen.getByRole("button", { name: "Apply", exact: true }).click();
  expect(calls.applied).toMatchObject([
    {
      operations: [
        {
          _tag: "insert",
          afterUuid: "u3",
          expected: "original-u3",
          role: "assistant",
          text: "revised",
        },
      ],
    },
  ]);
});

it("preserves an unsaved memory draft across thread navigation and saves against the original revision", async () => {
  calls.memory.length = 0;
  await using screen = await render(view(true, "memory"));
  const memory = screen.getByRole("button", { name: "Memory", exact: true });
  await memory.click();
  await screen.getByText("AGENTS.md", { exact: true }).click();
  const field = screen.getByRole("textbox", { name: "Edit" });
  await expect.element(field).toHaveValue("before");
  await field.fill("after");
  await screen.rerender(view(true, "other"));
  await screen.rerender(view(true, "memory"));
  await memory.click();
  await expect.element(field).toHaveValue("after");
  await screen.getByRole("button", { name: "Save", exact: true }).click();
  expect(calls.memory).toEqual([
    { threadId: "memory", fileId: "rules/project/AGENTS.md", revision: "original", text: "after" },
  ]);
  await expect
    .element(screen.getByTestId("editor-tools").getByRole("button", { name: "Undo" }))
    .toBeVisible();
});

it("keeps the original guard when a reconnect read finishes after editing starts", async () => {
  calls.applied.length = 0;
  await using screen = await render(view(true, "reconnecting"));
  const row = rowOf(screen, "Third message");
  await expect.element(row).toBeVisible();
  const refresh = Promise.withResolvers<unknown>();
  calls.refresh = refresh.promise;
  try {
    window.dispatchEvent(new Event("online"));
    await row.getByRole("button", { name: "Edit" }).click();
    await screen.getByRole("textbox", { name: "Edit" }).fill("my draft");
    await act(() =>
      refresh.resolve({
        _tag: "Success",
        value: {
          revision: "elsewhere",
          rows: [sessionRow("u3", "user", "Other device", { fingerprint: "replacement" })],
          nextBefore: null,
          unparseableLines: 0,
          copies: [],
        },
      }),
    );
    expect(calls.applied).toHaveLength(0);
    await screen.getByRole("button", { name: "Save" }).click();
    await vi.waitFor(() => expect(calls.applied).toHaveLength(1));
    expect(calls.applied[0]).toMatchObject({
      revision: "r1",
      operations: [{ uuid: "u3", expected: "original-u3", text: "my draft" }],
    });
  } finally {
    calls.refresh = null;
  }
});

it("gives the Memory editor the message field's keys", async () => {
  calls.memory.length = 0;
  await using screen = await render(view(true, "memory-keys"));
  await screen.getByRole("button", { name: "Memory", exact: true }).click();
  await screen.getByText("AGENTS.md", { exact: true }).click();
  const field = screen.getByRole("textbox", { name: "Edit" });
  await expect.element(field).toHaveValue("before");

  // Esc with changes discards the draft and keeps the file open
  await field.fill("discard me");
  await userEvent.keyboard("{Escape}");
  await expect.element(field).toHaveValue("before");

  // Enter is a new line, Ctrl+Enter saves
  await field.fill("after");
  await userEvent.keyboard("{Enter}");
  await expect.element(field).toHaveValue("after\n");
  expect(calls.memory).toHaveLength(0);
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await vi.waitFor(() => expect(calls.memory).toHaveLength(1));
  expect(calls.memory[0]).toMatchObject({ text: "after\n" });

  // Esc without changes goes back to the list, a second Esc closes Memory
  await field.click();
  await userEvent.keyboard("{Escape}");
  const opener = screen.getByRole("button", { name: /AGENTS\.md/ });
  await expect.element(opener).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByTestId("memory-list")).not.toBeVisible();

  // A new file: Enter in its name moves to the text, Ctrl+Enter there creates it
  await screen.getByRole("button", { name: "Memory", exact: true }).click();
  await screen.getByRole("button", { name: "Add", exact: true }).click();
  await userEvent.keyboard("notes");
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByRole("textbox", { name: "Edit" })).toHaveFocus();
  expect(calls.memory).toHaveLength(1);
  await userEvent.keyboard("remember this");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await vi.waitFor(() => expect(calls.memory).toHaveLength(2));
  expect(calls.memory[1]).toMatchObject({ fileId: "project/notes.md", text: "remember this" });
});

it("names in History what each change did, and keeps an older copy's size", async () => {
  await using screen = await render(view(true, "history"));
  await screen.getByRole("button", { name: "History", exact: true }).click();
  const rows = screen.getByTestId("history-row");
  await expect.element(rows.nth(0).getByText("Reply 2 deleted", { exact: true })).toBeVisible();
  await expect.element(rows.nth(0).getByText("gone")).toBeVisible();
  await expect.element(rows.nth(1).getByText("Reply 2 edited", { exact: true })).toBeVisible();
  await expect.element(rows.nth(1).getByText(", EDITED")).toBeVisible();
  await expect.element(rows.nth(2).getByText("3 KB", { exact: true })).toBeVisible();
  await expect.element(rows.nth(0).getByRole("button", { name: "Put back" })).toBeEnabled();
});
