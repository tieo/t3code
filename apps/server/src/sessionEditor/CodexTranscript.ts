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
 * Codex rollout: `response_item` lines are the conversation, `event_msg item_completed` lines
 * copy each message for Codex's UI, a `compacted` line's `replacement_history` stands for
 * everything before it and has a same-length `replacement_history_metadata`.
 */

interface ItemInfo {
  readonly kind: RowKind;
  readonly text: string | null;
  readonly pairId: string | null;
  readonly canEditText: boolean;
  readonly canDelete: boolean;
  readonly signed: boolean;
  readonly itemType: string;
  readonly itemId: string | null;
  readonly isCall: boolean;
  readonly isOutput: boolean;
}

const TEXT_BLOCK_TYPES = new Set(["input_text", "output_text"]);

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) =>
      isRecord(block) && TEXT_BLOCK_TYPES.has(String(block.type)) && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("\n");
}

function describeItem(item: JsonRecord): ItemInfo {
  const itemType = typeof item.type === "string" ? item.type : "";
  const itemId = typeof item.id === "string" ? item.id : null;
  const callId = typeof item.call_id === "string" ? item.call_id : null;
  const base = {
    itemType,
    itemId,
    isCall: false,
    isOutput: false,
    pairId: null,
    text: null,
    canEditText: false,
    canDelete: true,
    signed: false,
  };
  if (itemType === "message") {
    const role = item.role;
    if (role === "user" || role === "assistant") {
      return { ...base, kind: role, text: contentText(item.content), canEditText: true };
    }
    return { ...base, kind: "system", text: contentText(item.content), canDelete: false };
  }
  if (itemType === "reasoning") {
    return { ...base, kind: "reasoning", signed: typeof item.encrypted_content === "string" };
  }
  if (callId !== null && itemType.endsWith("_call_output")) {
    return { ...base, kind: "tool_result", pairId: callId, isOutput: true };
  }
  if (callId !== null && itemType.endsWith("_call")) {
    return { ...base, kind: "tool_call", pairId: callId, isCall: true };
  }
  return { ...base, kind: "other", canDelete: false };
}

function setMessageText(item: JsonRecord, text: string): void {
  const content = Array.isArray(item.content) ? item.content : [];
  const blockType = item.role === "assistant" ? "output_text" : "input_text";
  const kept: Array<unknown> = [];
  let written = false;
  for (const block of content) {
    if (isRecord(block) && TEXT_BLOCK_TYPES.has(String(block.type))) {
      if (!written) {
        kept.push({ ...block, text });
        written = true;
      }
    } else kept.push(block);
  }
  if (!written) kept.unshift({ type: blockType, text });
  item.content = kept;
}

/** The `event_msg item_completed` copy of a message carries `item.content: [{type:"Text", text}]`. */
function setEventCopyText(event: JsonRecord, text: string): void {
  const payload = event.payload;
  if (!isRecord(payload) || !isRecord(payload.item)) return;
  const item = payload.item;
  const content = Array.isArray(item.content) ? item.content : [];
  const kept: Array<unknown> = [];
  let written = false;
  for (const block of content) {
    if (isRecord(block) && block.type === "Text") {
      if (!written) {
        kept.push({ ...block, text });
        written = true;
      }
    } else kept.push(block);
  }
  item.content = written ? kept : [{ type: "Text", text }, ...kept];
}

interface Parsed {
  readonly records: ReadonlyArray<JsonRecord | null>;
  readonly rows: ReadonlyArray<EditorRow>;
  /** line index of a row's `response_item` (or compaction) for each row id */
  readonly rowItem: ReadonlyMap<string, { readonly line: number; readonly sub: number | null }>;
  readonly infos: ReadonlyMap<string, ItemInfo>;
  readonly unreadableLines: number;
}

function parseAll(records: ReadonlyArray<JsonRecord | null>): Parsed {
  const eventLinesByItemId = new Map<string, Array<number>>();
  records.forEach((record, index) => {
    if (record?.type !== "event_msg" || !isRecord(record.payload)) return;
    if (record.payload.type !== "item_completed" || !isRecord(record.payload.item)) return;
    const id = record.payload.item.id;
    if (typeof id !== "string") return;
    const list = eventLinesByItemId.get(id) ?? [];
    list.push(index);
    eventLinesByItemId.set(id, list);
  });
  const rows: Array<EditorRow> = [];
  const rowItem = new Map<string, { line: number; sub: number | null }>();
  const infos = new Map<string, ItemInfo>();
  const push = (
    id: string,
    info: ItemInfo,
    rowLines: ReadonlyArray<number>,
    at: { line: number; sub: number | null },
  ) => {
    rows.push({
      id,
      kind: info.kind,
      lines: rowLines,
      text: info.text,
      pairId: info.pairId,
      canEditText: info.canEditText,
      canDelete: info.canDelete,
      signed: info.signed,
    });
    rowItem.set(id, at);
    infos.set(id, info);
  };
  records.forEach((record, index) => {
    if (record === null) return;
    const payload = record.payload;
    if (!isRecord(payload)) return;
    if (record.type === "response_item") {
      const info = describeItem(payload);
      const companions = info.itemId === null ? [] : (eventLinesByItemId.get(info.itemId) ?? []);
      push(`l${index}`, info, [index, ...companions], { line: index, sub: null });
    } else if (record.type === "compacted") {
      const compaction: ItemInfo = {
        ...describeItem({ type: "compacted" }),
        kind: "compaction",
        itemType: "compacted",
        canDelete: true,
      };
      push(`l${index}`, compaction, [index], { line: index, sub: null });
      const history = payload.replacement_history;
      if (Array.isArray(history)) {
        history.forEach((entry, sub) => {
          if (!isRecord(entry)) return;
          push(`l${index}.${sub}`, describeItem(entry), [index], { line: index, sub });
        });
      }
    }
  });
  return {
    records,
    rows,
    rowItem,
    infos,
    unreadableLines: records.filter((record) => record === null).length,
  };
}

function validateRecords(records: ReadonlyArray<JsonRecord | null>): Array<ValidationIssue> {
  const issues: Array<ValidationIssue> = [];
  const checkItems = (
    items: ReadonlyArray<{ readonly item: JsonRecord; readonly line: number | null }>,
    scope: string,
  ) => {
    const calls = new Map<string, number | null>();
    const outputs = new Set<string>();
    items.forEach(({ item, line }, position) => {
      const info = describeItem(item);
      if (info.isCall && info.pairId !== null) calls.set(info.pairId, line);
      if (info.isOutput && info.pairId !== null) {
        outputs.add(info.pairId);
        if (!calls.has(info.pairId)) {
          issues.push({
            key: `orphan_output:${info.pairId}`,
            line,
            message: `tool output ${info.pairId} has no call before it in ${scope}`,
          });
        }
      }
      if (info.kind === "reasoning") {
        const next = items[position + 1];
        const nextInfo = next === undefined ? null : describeItem(next.item);
        const ok =
          nextInfo !== null &&
          (nextInfo.kind === "assistant" ||
            nextInfo.kind === "reasoning" ||
            nextInfo.isCall ||
            nextInfo.kind === "other");
        if (!ok) {
          issues.push({
            key: `reasoning_orphan:${info.itemId ?? position}`,
            line,
            message: `reasoning ${info.itemId ?? ""} is not followed by the message or call it led to`,
          });
        }
      }
    });
    for (const [callId, line] of calls) {
      if (!outputs.has(callId)) {
        issues.push({
          key: `orphan_call:${callId}`,
          line,
          message: `tool call ${callId} has no output in ${scope}`,
        });
      }
    }
  };
  const main: Array<{ item: JsonRecord; line: number | null }> = [];
  records.forEach((record, index) => {
    if (record?.type === "response_item" && isRecord(record.payload)) {
      main.push({ item: record.payload, line: index });
    }
    if (record?.type === "compacted" && isRecord(record.payload)) {
      const history = record.payload.replacement_history;
      const metadata = record.payload.replacement_history_metadata;
      const window = String(record.payload.window_id ?? index);
      if (Array.isArray(history)) {
        checkItems(
          history.flatMap((item) => (isRecord(item) ? [{ item, line: index }] : [])),
          `replacement history of ${window}`,
        );
        if (Array.isArray(metadata) && metadata.length !== history.length) {
          issues.push({
            key: `replacement_metadata:${window}`,
            line: index,
            message: `replacement_history has ${history.length} items but its metadata ${metadata.length}`,
          });
        }
      }
    }
  });
  checkItems(main, "the rollout");
  return issues;
}

function newMessageLine(
  role: "user" | "assistant",
  text: string,
  previous: JsonRecord | null,
  ordinal: number,
  options: ApplyOptions,
): TranscriptLine {
  return encodeJsonLine({
    timestamp:
      typeof previous?.timestamp === "string"
        ? previous.timestamp
        : DateTime.formatIso(DateTime.makeUnsafe(options.nowMs)),
    ordinal,
    type: "response_item",
    payload: {
      type: "message",
      id: `msg_t3editor_${options.newId()}`,
      role,
      ...(role === "assistant" ? { status: "completed" } : {}),
      content: [{ type: role === "user" ? "input_text" : "output_text", text }],
    },
  });
}

export const codexTranscript: ProviderTranscript = {
  provider: "codex",

  readRows(lines): ReadRowsResult {
    return codexTranscript.readRecords(lines.map(parseJsonLine));
  },

  projectRecord(record) {
    // Only completed items own companion lines. Keep every other event's position without its payload.
    if (record.type === "response_item" || record.type === "compacted") return record;
    if (
      record.type === "event_msg" &&
      isRecord(record.payload) &&
      record.payload.type === "item_completed"
    )
      return record;
    return {};
  },

  readRecords(records) {
    const parsed = parseAll(records);
    return { rows: parsed.rows, unreadableLines: parsed.unreadableLines };
  },

  validate(lines) {
    return validateRecords(lines.map(parseJsonLine));
  },

  applyChanges(original, changes: ReadonlyArray<TranscriptChange>, options): ApplyResult {
    const parsed = parseAll(original.map(parseJsonLine));
    const fail = (key: string, message: string): ApplyResult => ({
      ok: false,
      issues: [{ key, line: null, message }],
    });
    // Changed lines are re-serialised from a copy; every other line keeps its bytes.
    const working = new Map<number, JsonRecord>();
    const workingLine = (index: number): JsonRecord => {
      const existing = working.get(index);
      if (existing !== undefined) return existing;
      const copy = structuredClone(parsed.records[index]) as JsonRecord;
      working.set(index, copy);
      return copy;
    };
    const rowById = new Map(parsed.rows.map((row) => [row.id, row]));
    const deleteRows = new Set<string>();
    const inserts: Array<{ readonly after: number | null; readonly change: TranscriptChange }> = [];

    for (const change of changes) {
      if (change.type === "insert") {
        if (change.afterRowId === null) {
          inserts.push({ after: null, change });
          continue;
        }
        const row = rowById.get(change.afterRowId);
        if (row === undefined) return fail("unknown_row", `no row ${change.afterRowId}`);
        if (parsed.rowItem.get(row.id)?.sub !== null) {
          return fail(
            "insert_in_replacement_history",
            "cannot insert inside a replacement history",
          );
        }
        const group =
          row.pairId === null ? [row] : parsed.rows.filter((r) => r.pairId === row.pairId);
        inserts.push({ after: Math.max(...group.flatMap((r) => r.lines)), change });
        continue;
      }
      const row = rowById.get(change.rowId);
      if (row === undefined) return fail("unknown_row", `no row ${change.rowId}`);
      if (change.type === "delete") {
        if (!row.canDelete) return fail("not_deletable", `row ${row.id} cannot be deleted`);
        deleteRows.add(row.id);
        if (row.pairId !== null) {
          for (const mate of parsed.rows) {
            if (mate.pairId === row.pairId && sameScope(parsed, mate.id, row.id)) {
              deleteRows.add(mate.id);
            }
          }
        }
        continue;
      }
      if (!row.canEditText) return fail("not_editable", `row ${row.id} cannot be edited`);
      const at = parsed.rowItem.get(row.id);
      if (at === undefined) return fail("unknown_row", `no row ${row.id}`);
      const record = workingLine(at.line);
      const payload = record.payload;
      if (!isRecord(payload)) return fail("unknown_row", `row ${row.id} has no payload`);
      const target =
        at.sub === null ? payload : (payload.replacement_history as ReadonlyArray<unknown>)[at.sub];
      if (!isRecord(target)) return fail("unknown_row", `row ${row.id} has no item`);
      setMessageText(target, change.text);
      for (const companion of row.lines.slice(1))
        setEventCopyText(workingLine(companion), change.text);
    }

    // A reasoning item is only valid before the message or call it led to: it goes with that one.
    const mainRows = parsed.rows.filter(
      (row) => parsed.rowItem.get(row.id)?.sub === null && row.kind !== "compaction",
    );
    let grew = true;
    while (grew) {
      grew = false;
      mainRows.forEach((row, position) => {
        const next = mainRows[position + 1];
        if (
          row.kind === "reasoning" &&
          next !== undefined &&
          deleteRows.has(next.id) &&
          !deleteRows.has(row.id)
        ) {
          deleteRows.add(row.id);
          grew = true;
        }
      });
    }

    const droppedLines = new Set<number>();
    const droppedSubs = new Map<number, Set<number>>();
    for (const id of deleteRows) {
      const at = parsed.rowItem.get(id);
      const row = rowById.get(id);
      if (at === undefined || row === undefined) continue;
      if (at.sub === null) {
        for (const line of row.lines) droppedLines.add(line);
      } else {
        const set = droppedSubs.get(at.line) ?? new Set<number>();
        set.add(at.sub);
        droppedSubs.set(at.line, set);
      }
    }
    for (const [line, subs] of droppedSubs) {
      if (droppedLines.has(line)) continue;
      const payload = workingLine(line).payload as JsonRecord;
      for (const key of ["replacement_history", "replacement_history_metadata"] as const) {
        const list = payload[key];
        if (Array.isArray(list)) payload[key] = list.filter((_, index) => !subs.has(index));
      }
    }

    const maxOrdinal = parsed.records.reduce(
      (max, record) => (typeof record?.ordinal === "number" ? Math.max(max, record.ordinal) : max),
      0,
    );
    const insertsAfter = new Map<number | null, Array<TranscriptChange>>();
    for (const { after, change } of inserts) {
      const list = insertsAfter.get(after) ?? [];
      list.push(change);
      insertsAfter.set(after, list);
    }
    let ordinal = maxOrdinal;
    const out: Array<TranscriptLine> = [];
    const emitInserts = (after: number | null, previous: JsonRecord | null) => {
      for (const change of insertsAfter.get(after) ?? []) {
        if (change.type !== "insert") continue;
        ordinal += 1;
        out.push(newMessageLine(change.role, change.text, previous, ordinal, options));
      }
    };
    original.forEach((line, index) => {
      if (!droppedLines.has(index)) {
        const changed = working.get(index);
        out.push(changed === undefined ? line : encodeJsonLine(changed));
      }
      emitInserts(index, parsed.records[index] ?? null);
    });
    emitInserts(null, parsed.records.at(-1) ?? null);

    const introduced = introducedIssues(
      validateRecords(parsed.records),
      validateRecords(out.map(parseJsonLine)),
    );
    if (introduced.length > 0) return { ok: false, issues: introduced };
    return { ok: true, lines: out };
  },
};

function sameScope(parsed: Parsed, a: string, b: string): boolean {
  const atA = parsed.rowItem.get(a);
  const atB = parsed.rowItem.get(b);
  if (atA === undefined || atB === undefined) return false;
  if (atA.sub === null || atB.sub === null) return atA.sub === atB.sub;
  return atA.line === atB.line;
}
