// oxlint-disable effecttsgo/node-builtin-import -- Rewrites transcripts of 700 MB and more as byte streams through file descriptors, which has no Effect equivalent that keeps the line-level pipe.
// Line-level reading and rewriting of a Claude session transcript (JSONL).
// A transcript can pass 700 MB, so it is read as bytes in lines and never as one string. Lines
// an edit does not change are written back byte for byte, unknown line kinds included.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { replaceFile, revisionOf, TranscriptEditRefusal, withPathLock } from "./atomicReplace.ts";

export { revisionOf, TranscriptEditRefusal };

const ENTRY_TEXT_CAP = 1500;
export const PAGE_SIZE = 5000;

type EntryKind = "user" | "assistant" | "tool_call" | "tool_result" | "compaction";

interface LineSummary {
  /** 0-based index of the line in the file. */
  readonly index: number;
  readonly uuid: string | null;
  readonly parentUuid: string | null;
  /** null when the line is not shown as a row (metadata, unknown kinds). */
  readonly kind: EntryKind | null;
  readonly text: string;
  readonly textTruncated: boolean;
  readonly fingerprint?: string;
  readonly toolUseIds: ReadonlyArray<string>;
  readonly toolResultIds: ReadonlyArray<string>;
  readonly toolName: string | null;
}

interface TranscriptScan {
  readonly lines: ReadonlyArray<LineSummary>;
  /** Covers the conversation entries only, see conversationRevision. */
  readonly revision: string;
  readonly unparseableLines: number;
  readonly lineCount: number;
  readonly endsWithNewline: boolean;
}

/** Splits a byte stream on 0x0A; a line keeps no terminator, the final line may lack one. */
class LineSplitter {
  private pending: Array<Uint8Array> = [];
  private pendingLength = 0;

  push(chunk: Uint8Array, emit: (line: Uint8Array) => void): void {
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, start);
      if (newline === -1) break;
      const piece = chunk.subarray(start, newline);
      emit(this.take(piece));
      start = newline + 1;
    }
    if (start < chunk.length) {
      const rest = chunk.subarray(start);
      this.pending.push(Buffer.from(rest));
      this.pendingLength += rest.length;
    }
  }

  /** The unterminated last line, or null when the file ended with a newline. */
  finish(): Uint8Array | null {
    if (this.pendingLength === 0) return null;
    return this.take(new Uint8Array(0));
  }

  private take(tail: Uint8Array): Uint8Array {
    if (this.pending.length === 0) return tail;
    const out = Buffer.concat([...this.pending, tail], this.pendingLength + tail.length);
    this.pending = [];
    this.pendingLength = 0;
    return out;
  }
}

export async function forEachLine(
  path: string,
  onLine: (line: Uint8Array, index: number) => void | Promise<void>,
  onEndsWithNewline?: (endsWithNewline: boolean) => void,
): Promise<number> {
  const splitter = new LineSplitter();
  let index = 0;
  let lastByte = 0x0a;
  const stream = NodeFS.createReadStream(path);
  for await (const chunk of stream) {
    const bytes = chunk as Uint8Array;
    if (bytes.length > 0) lastByte = bytes[bytes.length - 1]!;
    const lines: Array<Uint8Array> = [];
    splitter.push(bytes, (line) => lines.push(line));
    for (const line of lines) await onLine(line, index++);
  }
  const last = splitter.finish();
  if (last !== null) await onLine(last, index++);
  onEndsWithNewline?.(lastByte === 0x0a);
  return index;
}

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown): string | null => (typeof value === "string" ? value : null);

function contentBlocks(message: unknown): ReadonlyArray<unknown> | string | null {
  if (!isRecord(message)) return null;
  const content = message.content;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content : null;
}

function blocksText(blocks: ReadonlyArray<unknown> | string | null): string {
  if (blocks === null) return "";
  if (typeof blocks === "string") return blocks;
  const parts: Array<string> = [];
  for (const block of blocks) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    else if (block.type === "tool_result") parts.push(toolResultText(block.content));
  }
  return parts.join("\n");
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
    .filter((part) => part.length > 0)
    .join("\n");
}

function cap(text: string): { readonly text: string; readonly truncated: boolean } {
  return text.length > ENTRY_TEXT_CAP
    ? { text: text.slice(0, ENTRY_TEXT_CAP), truncated: true }
    : { text, truncated: false };
}

interface Classified {
  readonly kind: EntryKind | null;
  readonly fullText: string;
  readonly toolUseIds: ReadonlyArray<string>;
  readonly toolResultIds: ReadonlyArray<string>;
  readonly toolName: string | null;
}

function classifyRecord(record: Json): Classified {
  const none: Classified = {
    kind: null,
    fullText: "",
    toolUseIds: [],
    toolResultIds: [],
    toolName: null,
  };
  const type = record.type;
  if (type === "summary") {
    return { ...none, kind: "compaction", fullText: asString(record.summary) ?? "" };
  }
  if (type !== "user" && type !== "assistant") return none;
  const blocks = contentBlocks(record.message);
  const toolUseIds: Array<string> = [];
  const toolResultIds: Array<string> = [];
  let toolName: string | null = null;
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (!isRecord(block)) continue;
      if (block.type === "tool_use") {
        const id = asString(block.id);
        if (id !== null) toolUseIds.push(id);
        toolName ??= asString(block.name);
      } else if (block.type === "tool_result") {
        const id = asString(block.tool_use_id);
        if (id !== null) toolResultIds.push(id);
      }
    }
  }
  if (record.isCompactSummary === true) {
    return { ...none, kind: "compaction", fullText: blocksText(blocks) };
  }
  if (toolUseIds.length > 0) {
    const text = Array.isArray(blocks)
      ? blocks
          .flatMap((block) =>
            isRecord(block) && block.type === "tool_use" ? [JSON.stringify(block.input ?? {})] : [],
          )
          .join("\n")
      : "";
    return { kind: "tool_call", fullText: text, toolUseIds, toolResultIds, toolName };
  }
  if (toolResultIds.length > 0) {
    return {
      kind: "tool_result",
      fullText: blocksText(blocks),
      toolUseIds,
      toolResultIds,
      toolName,
    };
  }
  if (record.isMeta === true) return none;
  const text = blocksText(blocks);
  // Entries with no text (thinking only) are not rows: they are signed by the provider.
  if (type === "assistant" && text.length === 0) return none;
  return { kind: type, fullText: text, toolUseIds, toolResultIds, toolName };
}

const decoder = new TextDecoder("utf-8");

function summarizeLine(line: Uint8Array, index: number): LineSummary | "unparseable" {
  if (line.length === 0) return "unparseable";
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(line));
  } catch {
    return "unparseable";
  }
  if (!isRecord(parsed)) return "unparseable";
  const classified = classifyRecord(parsed);
  const capped = cap(classified.fullText);
  return {
    index,
    uuid: asString(parsed.uuid),
    parentUuid: asString(parsed.parentUuid),
    kind: classified.kind,
    text: capped.text,
    textTruncated: capped.truncated,
    ...(capped.truncated
      ? { fingerprint: NodeCrypto.createHash("sha256").update(classified.fullText).digest("hex") }
      : {}),
    toolUseIds: classified.toolUseIds,
    toolResultIds: classified.toolResultIds,
    toolName: classified.toolName,
  };
}

// Claude re-appends session metadata (last-prompt, mode, cost-state: lines without a uuid) to a
// file it did not write, also while idle. Those lines are no conversation change, so a revision
// over the entries alone keeps the editor's own write from looking like someone else's.
export async function scanTranscript(path: string): Promise<TranscriptScan> {
  const lines: Array<LineSummary> = [];
  const hash = NodeCrypto.createHash("sha256");
  let unparseable = 0;
  let endsWithNewline = true;
  const lineCount = await forEachLine(
    path,
    (line, index) => {
      const summary = summarizeLine(line, index);
      if (summary === "unparseable") unparseable += 1;
      else lines.push(summary);
      if (summary === "unparseable" || summary.uuid !== null) hash.update(line).update("\n");
    },
    (ends) => {
      endsWithNewline = ends;
    },
  );
  return {
    lines,
    revision: `c:${hash.digest("base64url")}`,
    unparseableLines: unparseable,
    lineCount,
    endsWithNewline,
  };
}

export const conversationRevision = async (path: string) => (await scanTranscript(path)).revision;

/** The whole text of one entry, for opening it in the editor. */
export async function readEntryText(
  path: string,
  uuid: string,
): Promise<{ readonly text: string; readonly kind: EntryKind } | null> {
  let found: { text: string; kind: EntryKind } | null = null;
  await forEachLine(path, (line) => {
    if (found !== null || line.length === 0) return;
    // Cheap byte pre-check keeps a 784 MB scan from parsing every line.
    if (!Buffer.from(line.buffer, line.byteOffset, line.byteLength).includes(uuid)) return;
    try {
      const parsed = JSON.parse(decoder.decode(line)) as unknown;
      if (!isRecord(parsed) || parsed.uuid !== uuid) return;
      const classified = classifyRecord(parsed);
      if (classified.kind !== null) found = { text: classified.fullText, kind: classified.kind };
    } catch {
      // counted by the scan
    }
  });
  return found;
}

export type EditOperation =
  | { readonly _tag: "edit"; readonly uuid: string; readonly text: string }
  | { readonly _tag: "delete"; readonly uuid: string }
  | {
      readonly _tag: "insert";
      readonly afterUuid: string;
      readonly role: "user" | "assistant";
      readonly text: string;
    };

interface InsertedEntry {
  readonly uuid: string;
  readonly parentUuid: string;
  readonly role: "user" | "assistant";
  readonly text: string;
}

interface RewritePlan {
  readonly editedText: ReadonlyMap<string, string>;
  readonly deleted: ReadonlySet<string>;
  /** uuid -> replacement parentUuid (null = root). */
  readonly relinked: ReadonlyMap<string, string | null>;
  /** anchor line index -> new lines placed right after it. */
  readonly inserted: ReadonlyMap<number, ReadonlyArray<InsertedEntry>>;
  readonly insertedUuids: ReadonlySet<string>;
}

/** Every entry that goes with the entries a user deletes: tool calls and their results. */
function expandDeletion(
  lines: ReadonlyArray<LineSummary>,
  uuids: ReadonlyArray<string>,
): ReadonlySet<string> {
  const byUuid = new Map<string, LineSummary>();
  const callByToolId = new Map<string, LineSummary>();
  const resultByToolId = new Map<string, LineSummary>();
  for (const line of lines) {
    if (line.uuid !== null) byUuid.set(line.uuid, line);
    for (const id of line.toolUseIds) callByToolId.set(id, line);
    for (const id of line.toolResultIds) resultByToolId.set(id, line);
  }
  const deleted = new Set<string>();
  const queue = [...uuids];
  while (queue.length > 0) {
    const uuid = queue.pop()!;
    if (deleted.has(uuid)) continue;
    const line = byUuid.get(uuid);
    if (line === undefined) {
      throw new TranscriptEditRefusal("unknown-entry", `No entry ${uuid} in the transcript.`, uuid);
    }
    deleted.add(uuid);
    for (const id of line.toolUseIds) {
      const result = resultByToolId.get(id);
      if (result?.uuid) queue.push(result.uuid);
    }
    for (const id of line.toolResultIds) {
      const call = callByToolId.get(id);
      if (call?.uuid) queue.push(call.uuid);
    }
  }
  return deleted;
}

export function planRewrite(
  scan: TranscriptScan,
  operations: ReadonlyArray<EditOperation>,
): RewritePlan {
  const byUuid = new Map<string, LineSummary>();
  for (const line of scan.lines) if (line.uuid !== null) byUuid.set(line.uuid, line);

  const editedText = new Map<string, string>();
  const toDelete: Array<string> = [];
  const insertOps: Array<Extract<EditOperation, { _tag: "insert" }>> = [];
  for (const operation of operations) {
    if (operation._tag === "edit") {
      const line = byUuid.get(operation.uuid);
      if (line === undefined) {
        throw new TranscriptEditRefusal(
          "unknown-entry",
          `No entry ${operation.uuid}.`,
          operation.uuid,
        );
      }
      if (line.kind !== "user" && line.kind !== "assistant" && line.kind !== "compaction") {
        throw new TranscriptEditRefusal(
          "not-editable",
          `Entry ${operation.uuid} is not a message.`,
          operation.uuid,
        );
      }
      editedText.set(operation.uuid, operation.text);
    } else if (operation._tag === "delete") {
      toDelete.push(operation.uuid);
    } else {
      if (!byUuid.has(operation.afterUuid)) {
        throw new TranscriptEditRefusal(
          "unknown-entry",
          `No entry ${operation.afterUuid}.`,
          operation.afterUuid,
        );
      }
      insertOps.push(operation);
    }
  }
  const deleted = expandDeletion(scan.lines, toDelete);
  for (const uuid of deleted) editedText.delete(uuid);

  // A kept line whose parent goes follows the parent's nearest kept ancestor.
  const nearestKept = (uuid: string | null): string | null => {
    let current = uuid;
    const seen = new Set<string>();
    while (current !== null && deleted.has(current) && !seen.has(current)) {
      seen.add(current);
      current = byUuid.get(current)?.parentUuid ?? null;
    }
    return current;
  };
  const relinked = new Map<string, string | null>();
  for (const line of scan.lines) {
    if (line.uuid === null || deleted.has(line.uuid)) continue;
    if (line.parentUuid !== null && deleted.has(line.parentUuid)) {
      relinked.set(line.uuid, nearestKept(line.parentUuid));
    }
  }

  // An inserted entry sits between its anchor and the anchor's first kept child; several inserts
  // after one anchor chain, each after the one before.
  const inserted = new Map<number, Array<InsertedEntry>>();
  const insertedUuids = new Set<string>();
  const chainTail = new Map<string, string>();
  for (const operation of insertOps) {
    const anchor = nearestKept(operation.afterUuid);
    const anchorLine = anchor === null ? null : byUuid.get(anchor);
    if (anchorLine === null || anchorLine === undefined) {
      throw new TranscriptEditRefusal(
        "unknown-entry",
        "The anchor entry is gone.",
        operation.afterUuid,
      );
    }
    const anchorUuid = anchorLine.uuid!;
    if (
      anchorLine.toolUseIds.some((id) =>
        scan.lines.some(
          (line) =>
            line.uuid !== null && !deleted.has(line.uuid) && line.toolResultIds.includes(id),
        ),
      )
    ) {
      throw new TranscriptEditRefusal(
        "broken-chain",
        "A message cannot go between a tool call and its result.",
        anchorUuid,
      );
    }
    const uuid = SecureRandom.uuidV4Unsafe();
    const parent = chainTail.get(anchorUuid) ?? anchorUuid;
    const children = scan.lines.filter(
      (line) =>
        line.uuid !== null &&
        !deleted.has(line.uuid) &&
        (relinked.get(line.uuid) ?? line.parentUuid) === parent,
    );
    for (const child of children) relinked.set(child.uuid!, uuid);
    const list = inserted.get(anchorLine.index) ?? [];
    list.push({ uuid, parentUuid: parent, role: operation.role, text: operation.text });
    inserted.set(anchorLine.index, list);
    insertedUuids.add(uuid);
    chainTail.set(anchorUuid, uuid);
  }
  return { editedText, deleted, relinked, inserted, insertedUuids };
}

/** Chain problems of a transcript state, by entry: a parent that is gone, a result without its call. */
function chainProblems(
  lines: ReadonlyArray<LineSummary>,
  plan: RewritePlan | null,
): ReadonlyArray<string> {
  const kept = lines.filter(
    (line) => line.uuid !== null && !(plan?.deleted.has(line.uuid) ?? false),
  );
  const uuids = new Set(kept.map((line) => line.uuid!));
  const problems: Array<string> = [];
  const callIds = new Set<string>();
  for (const line of kept) {
    for (const id of line.toolUseIds) callIds.add(id);
  }
  for (const line of kept) {
    const parent = plan?.relinked.has(line.uuid!)
      ? plan.relinked.get(line.uuid!)!
      : line.parentUuid;
    if (parent !== null && !uuids.has(parent) && !(plan?.insertedUuids.has(parent) ?? false)) {
      problems.push(`parent:${line.uuid}`);
    }
    for (const id of line.toolResultIds) if (!callIds.has(id)) problems.push(`result:${line.uuid}`);
  }
  return problems;
}

export function assertPlanKeepsChain(scan: TranscriptScan, plan: RewritePlan): void {
  for (const line of scan.lines) {
    if (
      line.uuid === null ||
      !plan.relinked.has(line.uuid) ||
      plan.relinked.get(line.uuid) !== null
    ) {
      continue;
    }
    if (line.kind === "tool_call" || line.kind === "tool_result") {
      throw new TranscriptEditRefusal(
        "broken-chain",
        "The conversation would start with a tool call or a tool result.",
        line.uuid,
      );
    }
  }
  const before = new Set(chainProblems(scan.lines, null));
  const after = chainProblems(scan.lines, plan).filter((problem) => !before.has(problem));
  if (after.length > 0) {
    const entry = after[0]!.split(":")[1] ?? null;
    throw new TranscriptEditRefusal(
      "broken-chain",
      `The change would break the conversation at entry ${entry}.`,
      entry,
    );
  }
}

const encoder = new TextEncoder();

function replaceParent(line: Uint8Array, from: string | null, to: string | null): Uint8Array {
  const text = decoder.decode(line);
  const target = to === null ? "null" : JSON.stringify(to);
  const pattern =
    from === null
      ? /"parentUuid"\s*:\s*null/
      : new RegExp(
          `"parentUuid"\\s*:\\s*${JSON.stringify(from).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
        );
  if (pattern.test(text)) return encoder.encode(text.replace(pattern, `"parentUuid":${target}`));
  const record = JSON.parse(text) as Json;
  record.parentUuid = to;
  return encoder.encode(JSON.stringify(record));
}

function withText(record: Json, text: string): void {
  if (record.type === "summary") {
    record.summary = text;
    return;
  }
  const message = record.message;
  if (!isRecord(message)) return;
  const content = message.content;
  if (typeof content === "string" || content === undefined) {
    message.content = text;
    return;
  }
  if (!Array.isArray(content)) return;
  // The first text block carries the new text; other text blocks go; non-text blocks stay.
  let placed = false;
  const next: Array<unknown> = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text") {
      if (!placed) {
        next.push({ ...block, text });
        placed = true;
      }
      continue;
    }
    next.push(block);
  }
  if (!placed) next.unshift({ type: "text", text });
  message.content = next;
}

function rewriteLine(
  line: Uint8Array,
  summary: LineSummary | undefined,
  plan: RewritePlan,
): Uint8Array {
  if (summary === undefined || summary.uuid === null) return line;
  let out = line;
  const text = plan.editedText.get(summary.uuid);
  if (text !== undefined) {
    const record = JSON.parse(decoder.decode(out)) as Json;
    withText(record, text);
    out = encoder.encode(JSON.stringify(record));
  }
  if (plan.relinked.has(summary.uuid)) {
    out = replaceParent(out, summary.parentUuid, plan.relinked.get(summary.uuid)!);
  }
  return out;
}

function newEntryLine(anchor: Json, entry: InsertedEntry): Uint8Array {
  const base: Json = {
    parentUuid: entry.parentUuid,
    isSidechain: false,
    type: entry.role,
    uuid: entry.uuid,
    timestamp: DateTime.formatIso(DateTime.nowUnsafe()),
  };
  for (const key of ["sessionId", "cwd", "version", "gitBranch", "userType", "entrypoint"]) {
    if (anchor[key] !== undefined) base[key] = anchor[key];
  }
  base.message =
    entry.role === "user"
      ? { role: "user", content: entry.text }
      : { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: entry.text }] };
  return encoder.encode(JSON.stringify(base));
}

/**
 * Streams `source` to `destination` applying `plan`. Lines the plan does not touch are copied
 * byte for byte, with their original terminator. A stream error (a full disk) or a stopped
 * `signal` ends the write with an error; the caller removes the destination.
 */
export async function writeRewritten(
  source: string,
  destination: string,
  scan: TranscriptScan,
  plan: RewritePlan,
  options?: {
    readonly signal?: AbortSignal | undefined;
    readonly openStream?: (destination: string) => NodeStream.Writable;
  },
): Promise<void> {
  const summaries = new Map<number, LineSummary>();
  for (const line of scan.lines) summaries.set(line.index, line);
  const out =
    options?.openStream?.(destination) ??
    NodeFS.createWriteStream(destination, { flags: "wx", mode: 0o600 });
  let streamError: Error | null = null;
  out.on("error", (error: Error) => {
    streamError ??= error;
  });
  const waitForDrain = () =>
    new Promise<void>((resolve, reject) => {
      const onDrain = () => {
        out.off("error", onError);
        resolve();
      };
      const onError = (error: Error) => {
        out.off("drain", onDrain);
        reject(error);
      };
      out.once("drain", onDrain);
      out.once("error", onError);
    });
  const write = async (bytes: Uint8Array) => {
    if (streamError !== null) throw streamError;
    options?.signal?.throwIfAborted();
    if (!out.write(bytes)) await waitForDrain();
  };
  const newline = new Uint8Array([0x0a]);
  try {
    await forEachLine(source, async (line, index) => {
      const summary = summaries.get(index);
      if (summary?.uuid != null && plan.deleted.has(summary.uuid)) return;
      await write(rewriteLine(line, summary, plan));
      if (index < scan.lineCount - 1 || scan.endsWithNewline) await write(newline);
      const anchored = plan.inserted.get(index);
      if (anchored !== undefined) {
        const anchorRecord = JSON.parse(decoder.decode(line)) as Json;
        if (!(index < scan.lineCount - 1 || scan.endsWithNewline)) await write(newline);
        for (const entry of anchored) {
          await write(newEntryLine(anchorRecord, entry));
          await write(newline);
        }
      }
    });
  } finally {
    out.end();
    await NodeStreamPromises.finished(out).catch((error: Error) => {
      streamError ??= error;
    });
  }
  if (streamError !== null) throw streamError;
}

/**
 * Applies operations to the file as it was read at `expectedRevision`: refuses when the file
 * changed since, takes the copy, writes a temporary file beside it and renames it over the
 * original only when the file is still at that revision. One write per file at a time.
 */
export function applyToFile<Copy>(input: {
  readonly path: string;
  readonly expectedRevision: string;
  readonly operations: ReadonlyArray<EditOperation>;
  readonly makeCopy: () => Promise<Copy>;
  readonly signal?: AbortSignal | undefined;
}): Promise<{ readonly revision: string; readonly copy: Copy }> {
  const { path, expectedRevision, signal } = input;
  return withPathLock(path, async () => {
    // The file's own revision guards the rewrite below against any write after this scan.
    const read = revisionOf(await NodeFSP.stat(path));
    const scan = await scanTranscript(path);
    if (scan.revision !== expectedRevision) {
      throw new TranscriptEditRefusal("conflict", "The transcript changed since it was read.");
    }
    const plan = planRewrite(scan, input.operations);
    assertPlanKeepsChain(scan, plan);
    const copy = await input.makeCopy();
    await replaceFile({
      path,
      expectedRevision: read,
      signal,
      write: (temporary) => writeRewritten(path, temporary, scan, plan, { signal }),
    });
    return { revision: await conversationRevision(path), copy };
  });
}
