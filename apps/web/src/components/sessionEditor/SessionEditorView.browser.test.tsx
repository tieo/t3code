import { EnvironmentId, ThreadId, type SessionEditorRow } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const calls = vi.hoisted(() => ({
  applied: [] as unknown[],
  fullTextReads: 0,
}));

const sessionRow = (
  uuid: string,
  kind: SessionEditorRow["kind"],
  text: string,
  extra: Partial<SessionEditorRow> = {},
): SessionEditorRow => ({
  uuid,
  kind,
  text,
  textTruncated: false,
  toolName: null,
  pairUuid: null,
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
      if (command.name === "get-pending") {
        return { _tag: "Success", value: { route: "in_place", turnRunning: false, pending: null } };
      }
      if (command.name === "put-back") return { _tag: "Success", value: { revision: "r3" } };
      return {
        _tag: "Success",
        value: {
          revision: "r1",
          rows: SERVER_ROWS,
          nextBefore: null,
          unparseableLines: 0,
          copies: [],
        },
      };
    }) as never,
}));

import { render } from "../../../test/render";
import { SessionEditorView } from "./SessionEditorView";

const view = () => (
  <div style={{ height: 600, display: "flex" }}>
    <SessionEditorView
      environmentId={EnvironmentId.make("environment")}
      threadId={ThreadId.make("thread")}
    />
  </div>
);

const rowOf = (screen: Awaited<ReturnType<typeof render>>, text: string) =>
  screen.getByRole("option", { name: new RegExp(text) });

it("edits, deletes, undoes and applies from the rows, and marks rows the agent no longer reads", async () => {
  calls.applied.length = 0;
  await using screen = await render(view());
  await expect.element(screen.getByText("Third message")).toBeVisible();
  await expect.element(screen.getByText("Not read")).toBeVisible();

  await screen.getByText("Third message").hover();
  await rowOf(screen, "Third message").getByRole("button", { name: "Edit" }).click();
  await screen.getByRole("textbox", { name: "Edit" }).fill("Third, changed");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.element(screen.getByText("Third, changed")).toBeVisible();
  await expect.element(screen.getByText("Changed")).toBeVisible();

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

  // Apply sends the edit alone
  await screen.getByRole("button", { name: "Apply" }).click();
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
