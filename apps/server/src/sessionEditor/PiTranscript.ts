import {
  type ApplyOptions,
  type ApplyResult,
  type EditorRow,
  type ProviderTranscript,
  type ReadRowsResult,
  type RowKind,
  type TranscriptChange,
  type TranscriptLine,
  type ValidationIssue,
} from "./ProviderTranscript.ts";
import {
  encodeJsonLine,
  introducedIssues,
  isRecord,
  type JsonRecord,
  parseJsonLine,
} from "./transcriptLines.ts";
import * as DateTime from "effect/DateTime";

/**
 * Pi session file (`~/.pi/agent/sessions/--<cwd>--/<timestamp>_<id>.jsonl`, format version 3).
 * Line 1 is the `session` header; every other line is an entry with `id` and `parentId`. Pi
 * resumes from the last entry in the file and reads the branch from it up to the root.
 */

interface Entry {
  readonly index: number;
  readonly record: JsonRecord;
  readonly id: string;
  readonly parentId: string | null;
}

function entriesOf(records: ReadonlyArray<JsonRecord | null>): Array<Entry> {
  const entries: Array<Entry> = [];
  records.forEach((record, index) => {
    if (record === null || record.type === "session" || typeof record.id !== "string") return;
    entries.push({
      index,
      record,
      id: record.id,
      parentId: typeof record.parentId === "string" ? record.parentId : null,
    });
  });
  return entries;
}

/** Root first, ending at the file's last entry. */
function activeBranch(entries: ReadonlyArray<Entry>): Array<Entry> {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const branch: Array<Entry> = [];
  for (
    let entry = entries.at(-1);
    entry !== undefined && branch.length < entries.length;
    entry = entry.parentId === null ? undefined : byId.get(entry.parentId)
  ) {
    branch.push(entry);
  }
  return branch.toReversed();
}

function blocksOf(content: unknown): ReadonlyArray<unknown> {
  return Array.isArray(content) ? content : [];
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return blocksOf(content)
    .flatMap((block) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("\n");
}

function toolCallIds(message: JsonRecord): Array<string> {
  return blocksOf(message.content).flatMap((block) =>
    isRecord(block) && block.type === "toolCall" && typeof block.id === "string" ? [block.id] : [],
  );
}

function messageOf(record: JsonRecord): JsonRecord | null {
  return record.type === "message" && isRecord(record.message) ? record.message : null;
}

function describe(entry: Entry): Omit<EditorRow, "id" | "lines"> | null {
  const { record } = entry;
  const message = messageOf(record);
  const row = (
    kind: RowKind,
    text: string | null,
    editable: boolean,
    pairId: string | null = null,
  ) => ({
    kind,
    text,
    pairId,
    canEditText: editable,
    canDelete: true,
    signed: false,
  });
  if (message !== null) {
    switch (message.role) {
      case "user":
        return row("user", textOf(message.content), true);
      case "assistant": {
        const calls = toolCallIds(message);
        const text = textOf(message.content);
        return row(
          text === "" && calls.length > 0 ? "tool_call" : "assistant",
          text,
          true,
          calls.length === 1 ? (calls[0] ?? null) : null,
        );
      }
      case "toolResult":
        return row(
          "tool_result",
          textOf(message.content),
          true,
          typeof message.toolCallId === "string" ? message.toolCallId : null,
        );
      case "system":
        return { ...row("system", textOf(message.content), false), canDelete: false };
      default:
        return row("other", null, false);
    }
  }
  if (record.type === "custom_message") return row("user", textOf(record.content), true);
  if (record.type === "compaction" || record.type === "branch_summary") {
    return row("compaction", typeof record.summary === "string" ? record.summary : "", true);
  }
  return null;
}

function validateRecords(records: ReadonlyArray<JsonRecord | null>): Array<ValidationIssue> {
  const issues: Array<ValidationIssue> = [];
  const header = records[0];
  if (header === null || header === undefined || header.type !== "session") {
    issues.push({ key: "no_header", line: 0, message: "first line is not the session header" });
  }
  const entries = entriesOf(records);
  const ids = new Set<string>();
  for (const entry of entries) {
    if (ids.has(entry.id)) {
      issues.push({
        key: `duplicate_id:${entry.id}`,
        line: entry.index,
        message: `id ${entry.id} appears twice`,
      });
    }
    ids.add(entry.id);
  }
  for (const entry of entries) {
    if (entry.parentId !== null && !ids.has(entry.parentId)) {
      issues.push({
        key: `dangling_parent:${entry.id}`,
        line: entry.index,
        message: `entry ${entry.id} names parent ${entry.parentId}, which is not in the file`,
      });
    }
  }
  const branch = activeBranch(entries);
  const branchIds = new Set(branch.map((entry) => entry.id));
  const calls = new Map<string, number>();
  const results = new Set<string>();
  for (const entry of branch) {
    const message = messageOf(entry.record);
    if (message?.role === "assistant")
      for (const id of toolCallIds(message)) calls.set(id, entry.index);
    if (message?.role === "toolResult" && typeof message.toolCallId === "string") {
      results.add(message.toolCallId);
      if (!calls.has(message.toolCallId)) {
        issues.push({
          key: `orphan_result:${message.toolCallId}`,
          line: entry.index,
          message: `tool result ${message.toolCallId} has no call before it on the active branch`,
        });
      }
    }
    if (entry.record.type === "compaction") {
      const kept = entry.record.firstKeptEntryId;
      if (typeof kept !== "string" || (kept !== entry.id && !branchIds.has(kept))) {
        issues.push({
          key: `dangling_kept:${entry.id}`,
          line: entry.index,
          message: `compaction ${entry.id} keeps from ${String(kept)}, which is not on the active branch`,
        });
      }
    }
  }
  for (const [id, line] of calls) {
    if (!results.has(id)) {
      issues.push({
        key: `orphan_call:${id}`,
        line,
        message: `tool call ${id} has no result on the active branch`,
      });
    }
  }
  return issues;
}

function setContentText(content: unknown, text: string, textBlockType: "text"): unknown {
  if (typeof content === "string") return text;
  const kept: Array<unknown> = [];
  let written = false;
  for (const block of blocksOf(content)) {
    if (isRecord(block) && block.type === textBlockType) {
      if (!written) {
        kept.push({ ...block, text });
        written = true;
      }
    } else kept.push(block);
  }
  return written ? kept : [{ type: textBlockType, text }, ...kept];
}

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function newEntryId(used: Set<string>, options: ApplyOptions): string {
  for (;;) {
    const id = options.newId().slice(0, 8);
    if (!used.has(id)) {
      used.add(id);
      return id;
    }
  }
}

export const piTranscript: ProviderTranscript = {
  provider: "pi",

  readRows(lines): ReadRowsResult {
    return piTranscript.readRecords(lines.map(parseJsonLine));
  },

  readRecords(records) {
    const rows: Array<EditorRow> = [];
    for (const entry of activeBranch(entriesOf(records))) {
      const described = describe(entry);
      if (described !== null)
        rows.push({ id: `l${entry.index}`, lines: [entry.index], ...described });
    }
    return { rows, unreadableLines: records.filter((record) => record === null).length };
  },

  validate(lines) {
    return validateRecords(lines.map(parseJsonLine));
  },

  applyChanges(original, changes: ReadonlyArray<TranscriptChange>, options): ApplyResult {
    const records = original.map(parseJsonLine);
    const entries = entriesOf(records);
    const branch = activeBranch(entries);
    const byLine = new Map(entries.map((entry) => [entry.index, entry]));
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const fail = (key: string, message: string): ApplyResult => ({
      ok: false,
      issues: [{ key, line: null, message }],
    });
    const rowEntry = (rowId: string): Entry | null => {
      const entry = byLine.get(Number(rowId.slice(1)));
      return entry !== undefined && branch.includes(entry) ? entry : null;
    };

    const patched = new Map<number, JsonRecord>();
    const patch = (entry: Entry): JsonRecord => {
      const existing = patched.get(entry.index);
      if (existing !== undefined) return existing;
      const copy = structuredClone(entry.record);
      patched.set(entry.index, copy);
      return copy;
    };
    const deleted = new Set<string>();
    const inserts = new Map<string | null, Array<{ role: "user" | "assistant"; text: string }>>();

    for (const change of changes) {
      if (change.type === "insert") {
        let after: Entry | null = null;
        if (change.afterRowId !== null) {
          after = rowEntry(change.afterRowId);
          if (after === null) return fail("unknown_row", `no row ${change.afterRowId}`);
          // Keep a call's results next to it: insert after the last of the results that follow.
          let position = branch.indexOf(after);
          while (messageOf(branch[position + 1]?.record ?? {})?.role === "toolResult")
            position += 1;
          after = branch[position] ?? after;
        } else after = branch.at(-1) ?? null;
        const key = after?.id ?? null;
        const list = inserts.get(key) ?? [];
        list.push({ role: change.role, text: change.text });
        inserts.set(key, list);
        continue;
      }
      const entry = rowEntry(change.rowId);
      if (entry === null) return fail("unknown_row", `no row ${change.rowId}`);
      const described = describe(entry);
      if (described === null)
        return fail("unknown_row", `row ${change.rowId} is not a conversation entry`);
      if (change.type === "delete") {
        if (!described.canDelete)
          return fail("not_deletable", `row ${change.rowId} cannot be deleted`);
        deleted.add(entry.id);
        continue;
      }
      if (!described.canEditText)
        return fail("not_editable", `row ${change.rowId} cannot be edited`);
      const record = patch(entry);
      const message = messageOf(record);
      if (message !== null) message.content = setContentText(message.content, change.text, "text");
      else if (record.type === "custom_message")
        record.content = setContentText(record.content, change.text, "text");
      else record.summary = change.text;
    }

    // Tool calls and results go together: a result takes its call out of the assistant entry.
    const resultEntriesById = new Map<string, Entry>();
    for (const entry of branch) {
      const message = messageOf(entry.record);
      if (message?.role === "toolResult" && typeof message.toolCallId === "string") {
        resultEntriesById.set(message.toolCallId, entry);
      }
    }
    const callEntriesById = new Map<string, Entry>();
    for (const entry of branch) {
      const message = messageOf(entry.record);
      if (message?.role === "assistant")
        for (const id of toolCallIds(message)) callEntriesById.set(id, entry);
    }
    const strippedCalls = new Map<string, Set<string>>();
    for (const id of Array.from(deleted)) {
      const entry = byId.get(id);
      const message = entry === undefined ? null : messageOf(entry.record);
      if (message?.role === "assistant") {
        for (const callId of toolCallIds(message)) {
          const result = resultEntriesById.get(callId);
          if (result !== undefined) deleted.add(result.id);
        }
      } else if (message?.role === "toolResult" && typeof message.toolCallId === "string") {
        const call = callEntriesById.get(message.toolCallId);
        if (call !== undefined && !deleted.has(call.id)) {
          const set = strippedCalls.get(call.id) ?? new Set<string>();
          set.add(message.toolCallId);
          strippedCalls.set(call.id, set);
        }
      }
    }
    for (const [callEntryId, ids] of strippedCalls) {
      const entry = byId.get(callEntryId);
      if (entry === undefined) continue;
      const record = patch(entry);
      const message = messageOf(record);
      if (message === null) continue;
      message.content = blocksOf(message.content).filter(
        (block) => !(isRecord(block) && block.type === "toolCall" && ids.has(String(block.id))),
      );
      const rest = toolCallIds(message);
      const hasText = textOf(message.content) !== "";
      if (rest.length === 0 && !hasText) deleted.add(callEntryId);
    }
    // Labels and context edits that point at a deleted entry have nothing left to point at.
    for (let grew = true; grew;) {
      grew = false;
      for (const entry of entries) {
        const target = entry.record.targetId;
        if (
          (entry.record.type === "label" || entry.record.type === "context_edit") &&
          typeof target === "string" &&
          deleted.has(target) &&
          !deleted.has(entry.id)
        ) {
          deleted.add(entry.id);
          grew = true;
        }
      }
    }

    // Children of a deleted entry move up to its nearest kept ancestor.
    const keptAncestor = (parentId: string | null): string | null => {
      let id = parentId;
      for (let guard = 0; id !== null && deleted.has(id) && guard <= entries.length; guard++) {
        id = byId.get(id)?.parentId ?? null;
      }
      return id;
    };
    const newParent = new Map<string, string | null>();
    for (const entry of entries) {
      if (deleted.has(entry.id) || entry.parentId === null || !deleted.has(entry.parentId))
        continue;
      newParent.set(entry.id, keptAncestor(entry.parentId));
    }
    // A compaction that kept from a deleted entry keeps from the next entry on the branch that stays.
    const keptFromPatch = new Map<string, string>();
    for (const entry of branch) {
      const kept = entry.record.firstKeptEntryId;
      if (entry.record.type !== "compaction" || typeof kept !== "string" || !deleted.has(kept))
        continue;
      const from = branch.findIndex((candidate) => candidate.id === kept);
      const next = branch.slice(from + 1).find((candidate) => !deleted.has(candidate.id));
      keptFromPatch.set(entry.id, next?.id ?? entry.id);
    }

    // Inserted entries chain after their anchor; the anchor's active child moves under the last one.
    const used = new Set(byId.keys());
    const newEntries = new Map<string | null, Array<JsonRecord>>();
    const template = branch.map((e) => messageOf(e.record)).find((m) => m?.role === "assistant");
    const surviving = branch.filter((entry) => !deleted.has(entry.id));
    for (const [anchorId, list] of inserts) {
      // An anchor that is deleted passes its inserts to its nearest kept ancestor.
      const anchor = anchorId === null ? null : keptAncestorOf(anchorId, deleted, byId);
      const chain: Array<JsonRecord> = [];
      let parent: string | null = anchor;
      for (const item of list) {
        const id = newEntryId(used, options);
        const now = options.nowMs;
        const message: JsonRecord =
          item.role === "user"
            ? { role: "user", content: item.text, timestamp: now }
            : {
                role: "assistant",
                content: [{ type: "text", text: item.text }],
                api: template?.api ?? "unknown",
                provider: template?.provider ?? "unknown",
                model: template?.model ?? "unknown",
                usage: ZERO_USAGE,
                stopReason: "stop",
                timestamp: now,
              };
        chain.push({
          type: "message",
          id,
          parentId: parent,
          timestamp: DateTime.formatIso(DateTime.makeUnsafe(now)),
          message,
        });
        parent = id;
      }
      newEntries.set(anchor, [...(newEntries.get(anchor) ?? []), ...chain]);
    }
    const afterAnchor = new Map<string | null, string>();
    for (const [anchor, chain] of newEntries) {
      const last = chain.at(-1);
      if (last === undefined || typeof last.id !== "string") continue;
      afterAnchor.set(anchor, last.id);
      const next = surviving.find(
        (entry) => (newParent.get(entry.id) ?? entry.parentId) === anchor,
      );
      if (next !== undefined && anchor !== null) newParent.set(next.id, last.id);
    }

    const rewritten = (entry: Entry): TranscriptLine => {
      const parentChange = newParent.get(entry.id);
      const keptFrom = keptFromPatch.get(entry.id);
      const base = patched.get(entry.index);
      if (parentChange === undefined && keptFrom === undefined && base === undefined) {
        return original[entry.index] as TranscriptLine;
      }
      const record = base ?? structuredClone(entry.record);
      if (parentChange !== undefined) record.parentId = parentChange;
      if (keptFrom !== undefined) record.firstKeptEntryId = keptFrom;
      return encodeJsonLine(record);
    };

    const out: Array<{ readonly line: TranscriptLine; readonly id: string | null }> = [];
    records.forEach((record, index) => {
      const entry = byLine.get(index);
      if (entry === undefined) {
        out.push({ line: original[index] as TranscriptLine, id: null });
        return;
      }
      if (!deleted.has(entry.id)) out.push({ line: rewritten(entry), id: entry.id });
      for (const added of newEntries.get(entry.id) ?? []) {
        out.push({ line: encodeJsonLine(added), id: String(added.id) });
      }
    });
    // Inserts at the end of the branch follow the last line.
    for (const added of newEntries.get(null) ?? [])
      out.push({ line: encodeJsonLine(added), id: String(added.id) });

    // Pi resumes from the last entry: it has to be the end of the branch that stays active.
    const oldLeaf = branch.at(-1);
    if (oldLeaf !== undefined && deleted.has(oldLeaf.id)) {
      const newLeaf = keptAncestorOf(oldLeaf.id, deleted, byId);
      const last = out.at(-1);
      if (newLeaf !== null && last !== undefined && last.id !== newLeaf) {
        const at = out.findIndex((item) => item.id === newLeaf);
        if (at >= 0) out.push(...out.splice(at, 1));
      }
    }

    const lines = out.map((item) => item.line);
    const introduced = introducedIssues(
      validateRecords(records),
      validateRecords(lines.map(parseJsonLine)),
    );
    if (introduced.length > 0) return { ok: false, issues: introduced };
    return { ok: true, lines };
  },
};

function keptAncestorOf(
  id: string,
  deleted: ReadonlySet<string>,
  byId: ReadonlyMap<string, Entry>,
): string | null {
  let current: string | null = id;
  for (let guard = 0; current !== null && deleted.has(current) && guard <= byId.size; guard++) {
    current = byId.get(current)?.parentId ?? null;
  }
  return current;
}
