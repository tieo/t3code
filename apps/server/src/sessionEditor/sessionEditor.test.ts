import { expect, it } from "@effect/vitest";
import { codexRollout as codexRaw } from "./fixtures/codexRollout.ts";
import { piSession as piRaw } from "./fixtures/piSession.ts";
import { codexTranscript } from "./CodexTranscript.ts";
import { piTranscript } from "./PiTranscript.ts";
import type { ProviderTranscript, TranscriptLine } from "./ProviderTranscript.ts";
import { joinLines, parseJsonLine, splitLines } from "./transcriptLines.ts";

const encode = (raw: string) => new TextEncoder().encode(raw);
const load = (name: string) => splitLines(encode(name === "pi-session.jsonl" ? piRaw : codexRaw));
let uuidCounter = 0;
const options = {
  nowMs: 1_733_234_500_000,
  newId: () => `${(uuidCounter++).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`,
};
const text = (line: TranscriptLine) => new TextDecoder().decode(line);
const ids = (writer: ProviderTranscript, lines: ReadonlyArray<TranscriptLine>) =>
  writer.readRows(lines).rows.map((row) => row.id);
const apply = (
  writer: ProviderTranscript,
  lines: ReadonlyArray<TranscriptLine>,
  changes: Parameters<ProviderTranscript["applyChanges"]>[1],
) => writer.applyChanges(lines, changes, options);
const unwrap = (result: ReturnType<ProviderTranscript["applyChanges"]>) => {
  if (!result.ok) throw new Error(`refused: ${result.issues.map((i) => i.message).join("; ")}`);
  return result.lines;
};

/** The lines of `after` that are not byte-equal to a line of `before`. */
const changedLines = (
  before: ReadonlyArray<TranscriptLine>,
  after: ReadonlyArray<TranscriptLine>,
) => {
  const known = new Set(before.map(text));
  return after.filter((line) => !known.has(text(line)));
};

it("splitLines and joinLines round-trip the real bytes", () => {
  const bytes = encode(codexRaw);
  expect(joinLines(splitLines(bytes))).toEqual(bytes);
});

it("codex reads user, assistant, paired tool rows, reasoning as delete-only, and a compaction", () => {
  const lines = load("codex-rollout.jsonl");
  const { rows, unreadableLines } = codexTranscript.readRows(lines);
  expect(unreadableLines).toBe(0);
  const byId = new Map(rows.map((row) => [row.id, row]));
  expect(byId.get("l2")).toMatchObject({
    kind: "user",
    text: "run the build and tell me the result",
    canEditText: true,
  });
  const assistant = byId.get("l5");
  expect(assistant).toMatchObject({ kind: "assistant", canEditText: true, lines: [5, 4] });
  expect(byId.get("l6")?.pairId).toBe(byId.get("l8")?.pairId);
  expect(byId.get("l10")).toMatchObject({
    kind: "reasoning",
    signed: true,
    canEditText: false,
    canDelete: true,
  });
  expect(byId.get("l16")?.kind).toBe("compaction");
  expect(byId.get("l16.0")).toMatchObject({ kind: "user", text: "earlier user message 0" });
});

it("codex writes only the changed lines; unknown kinds stay byte for byte", () => {
  const lines = load("codex-rollout.jsonl");
  const out = unwrap(
    apply(codexTranscript, lines, [
      { type: "edit", rowId: "l2", text: "run the TESTS and tell me" },
    ]),
  );
  expect(out).toHaveLength(lines.length);
  const changed = changedLines(lines, out);
  expect(changed).toHaveLength(1);
  expect(text(changed[0]!)).toContain("run the TESTS and tell me");
  // world_state, token_usage_record and the rest are untouched
  for (const i of [0, 1, 3, 7, 9, 15, 16]) expect(out[i]).toEqual(lines[i]);
});

it("codex edit of an assistant message changes its event copy too", () => {
  const lines = load("codex-rollout.jsonl");
  const out = unwrap(
    apply(codexTranscript, lines, [{ type: "edit", rowId: "l5", text: "NEW WORDING" }]),
  );
  expect(changedLines(lines, out)).toHaveLength(2);
  const copy = parseJsonLine(out[4]!) as {
    payload: { item: { content: Array<{ text: string }> } };
  };
  expect(copy.payload.item.content[0]?.text).toBe("NEW WORDING");
});

it("codex deleting a tool call deletes its output and the reasoning that led to it", () => {
  const lines = load("codex-rollout.jsonl");
  const out = unwrap(apply(codexTranscript, lines, [{ type: "delete", rowId: "l11" }]));
  // call 11, output 12, and reasoning 10 (it would be left without the call it led to)
  expect(out).toHaveLength(lines.length - 3);
  expect(codexTranscript.validate(out)).toEqual([]);
});

it("codex deleting an output deletes its call", () => {
  const lines = load("codex-rollout.jsonl");
  const out = unwrap(apply(codexTranscript, lines, [{ type: "delete", rowId: "l14" }]));
  expect(out).toHaveLength(lines.length - 2);
  expect(out.some((line) => text(line).includes('"type":"function_call"'))).toBe(false);
});

it("codex deleting an item of the replacement history drops its metadata entry too", () => {
  const lines = load("codex-rollout.jsonl");
  const out = unwrap(apply(codexTranscript, lines, [{ type: "delete", rowId: "l16.1" }]));
  const compacted = parseJsonLine(out[16]!) as {
    payload: { replacement_history: Array<unknown>; replacement_history_metadata: Array<unknown> };
  };
  expect(compacted.payload.replacement_history).toHaveLength(2);
  expect(compacted.payload.replacement_history_metadata).toHaveLength(2);
});

it("codex refuses a result with a broken chain and names the fault", () => {
  const lines = load("codex-rollout.jsonl");
  // Break a rollout: an output whose call is gone.
  const broken = lines.filter((_, i) => i !== 6);
  expect(codexTranscript.validate(broken).map((issue) => issue.key)).toContain(
    "orphan_output:call_f3386ebef88044e0b264fed8ac0ad6b5",
  );
  // A writer that cannot see the pair would leave it; ours refuses an insert that splits nothing
  // but also refuses deleting only a call through a hand-made change set on a broken original.
  const result = apply(codexTranscript, lines, [
    { type: "delete", rowId: "l2" },
    { type: "delete", rowId: "l1" },
  ]);
  expect(result.ok).toBe(false);
});

it("codex insert lands after the whole tool pair and carries the text", () => {
  const lines = load("codex-rollout.jsonl");
  const out = unwrap(
    apply(codexTranscript, lines, [
      { type: "insert", afterRowId: "l6", role: "user", text: "inserted note" },
    ]),
  );
  expect(out).toHaveLength(lines.length + 1);
  const at = out.findIndex((line) => text(line).includes("inserted note"));
  expect(at).toBe(9); // after call (6), token_usage_record (7), output (8)
  expect(codexTranscript.validate(out)).toEqual([]);
});

it("codex changes apply to the untouched original: undoing one equals applying the rest", () => {
  const lines = load("codex-rollout.jsonl");
  const both = unwrap(
    apply(codexTranscript, lines, [
      { type: "edit", rowId: "l2", text: "A" },
      { type: "edit", rowId: "l5", text: "B" },
    ]),
  );
  const rest = unwrap(apply(codexTranscript, lines, [{ type: "edit", rowId: "l5", text: "B" }]));
  expect(both[5]).toEqual(rest[5]);
  expect(both[2]).not.toEqual(rest[2]);
});

it("pi reads the active branch only and pairs tool calls with results", () => {
  const lines = load("pi-session.jsonl");
  const { rows } = piTranscript.readRows(lines);
  const texts = rows.map((row) => row.text);
  expect(texts).not.toContain("abandoned branch");
  expect(rows.find((row) => row.kind === "tool_result")?.pairId).toBe("call_1");
  expect(rows.find((row) => row.text === "I will list them.")?.pairId).toBe("call_1");
  expect(rows.find((row) => row.kind === "compaction")?.text).toBe(
    "Listed files and removed b.txt.",
  );
});

it("pi edit rewrites one line; every other line keeps its bytes", () => {
  const lines = load("pi-session.jsonl");
  const out = unwrap(
    apply(piTranscript, lines, [{ type: "edit", rowId: "l1", text: "list ALL files" }]),
  );
  expect(changedLines(lines, out)).toHaveLength(1);
  expect(text(out[1]!)).toContain('"content":"list ALL files"');
});

it("pi deleting a tool result removes its call from the assistant entry", () => {
  const lines = load("pi-session.jsonl");
  const out = unwrap(apply(piTranscript, lines, [{ type: "delete", rowId: "l3" }]));
  expect(piTranscript.validate(out)).toEqual([]);
  const assistant = parseJsonLine(out[2]!) as { message: { content: Array<{ type: string }> } };
  expect(assistant.message.content.map((block) => block.type)).toEqual(["text"]);
});

it("pi deleting a call-only assistant entry takes its result and relinks the chain", () => {
  const lines = load("pi-session.jsonl");
  const out = unwrap(apply(piTranscript, lines, [{ type: "delete", rowId: "l8" }]));
  expect(out.some((line) => text(line).includes("call_2"))).toBe(false);
  const compaction = out.map(parseJsonLine).find((r) => r?.type === "compaction");
  // parent was the deleted result; nearest kept ancestor is the user message a0000006
  expect(compaction?.parentId).toBe("a0000006");
  expect(piTranscript.validate(out)).toEqual([]);
});

it("pi deleting the tail keeps the new leaf as the last line, not the abandoned branch", () => {
  const lines = load("pi-session.jsonl");
  const tail = piTranscript.readRows(lines).rows.map((r) => r.id);
  const out = unwrap(
    apply(piTranscript, lines, [
      { type: "delete", rowId: tail.at(-1)! },
      { type: "delete", rowId: tail.at(-2)! },
      { type: "delete", rowId: tail.at(-3)! },
      { type: "delete", rowId: tail.at(-4)! },
      { type: "delete", rowId: tail.at(-5)! },
    ]),
  );
  const last = parseJsonLine(out.at(-1)!);
  expect(last?.id).not.toBe("b0000001");
});

it("pi deleting the entry a compaction keeps from moves it to the next entry that stays", () => {
  const lines = load("pi-session.jsonl");
  // Repoint check: deleting the kept entry moves firstKeptEntryId to the next survivor.
  const out = unwrap(apply(piTranscript, lines, [{ type: "delete", rowId: "l7" }]));
  const compaction = out.map(parseJsonLine).find((r) => r?.type === "compaction");
  expect(compaction?.firstKeptEntryId).toBe("a0000007");
});

it("pi validation rejects a broken chain and a dangling parent", () => {
  const lines = load("pi-session.jsonl");
  const renamed = lines.map((line, i) =>
    i === 3
      ? new TextEncoder().encode(
          text(line).replace('"toolCallId":"call_1"', '"toolCallId":"call_9"'),
        )
      : line,
  );
  const keys = piTranscript.validate(renamed).map((i) => i.key);
  expect(keys).toContain("orphan_call:call_1");
  expect(keys).toContain("orphan_result:call_9");
  const noParent = lines.filter((_, i) => i !== 1);
  expect(piTranscript.validate(noParent).map((i) => i.key)).toContain("dangling_parent:a0000002");
});

it("pi insert chains under its anchor and the old child follows it", () => {
  const lines = load("pi-session.jsonl");
  const out = unwrap(
    apply(piTranscript, lines, [
      { type: "insert", afterRowId: "l1", role: "assistant", text: "added reply" },
    ]),
  );
  const records = out.map(parseJsonLine);
  const added = records.find((r) => JSON.stringify(r).includes("added reply"))!;
  expect(added.parentId).toBe("a0000001");
  expect(records.find((r) => r?.id === "a0000002")?.parentId).toBe(added.id);
  expect(ids(piTranscript, out).length).toBe(ids(piTranscript, lines).length + 1);
});
