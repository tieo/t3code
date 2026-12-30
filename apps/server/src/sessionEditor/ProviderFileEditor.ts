// oxlint-disable effecttsgo/node-builtin-import -- Codex and Pi transcripts are rewritten by the same Promise-based file pipeline as Claude ones.
// provider-specific: claude rewrites through SessionEditor, antigravity muse and opencode use the fallback route, so only codex and pi have writers here
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { codexTranscript } from "./CodexTranscript.ts";
import { piTranscript } from "./PiTranscript.ts";
import type { EditorRow, ProviderTranscript, TranscriptChange } from "./ProviderTranscript.ts";
import { joinLines, type JsonRecord, parseJsonLine, splitLines } from "./transcriptLines.ts";
import { replaceFile, withPathLock } from "./atomicReplace.ts";
import { PAGE_SIZE, revisionOf, TranscriptEditRefusal } from "./transcriptEdit.ts";
import type {
  SessionEditorOperation,
  SessionEditorReadResult,
  SessionEditorRow,
} from "@t3tools/contracts/sessionEditor";

/** Providers whose history file is rewritten through a `ProviderTranscript` writer. */
export const writerForDriver = (driver: string): ProviderTranscript | undefined =>
  driver === "codex" ? codexTranscript : driver === "pi" ? piTranscript : undefined;

const ENTRY_TEXT_CAP = 1500;

const editorKinds: ReadonlySet<EditorRow["kind"]> = new Set([
  "user",
  "assistant",
  "tool_call",
  "tool_result",
  "compaction",
  "reasoning",
]);

const rowIndex = (row: EditorRow) => Math.min(...row.lines);

const toSessionRow = (row: EditorRow): SessionEditorRow => {
  const text = row.text ?? "";
  return {
    uuid: row.id,
    editable: row.canEditText,
    kind: row.kind as SessionEditorRow["kind"],
    text: text.length > ENTRY_TEXT_CAP ? text.slice(0, ENTRY_TEXT_CAP) : text,
    textTruncated: text.length > ENTRY_TEXT_CAP,
    ...(text.length > ENTRY_TEXT_CAP
      ? { fingerprint: NodeCrypto.createHash("sha256").update(text).digest("hex") }
      : {}),
    toolName: null,
    pairUuid: null,
  };
};

const readLines = async (path: string) => splitLines(await NodeFSP.readFile(path));

async function readFileRows(path: string, writer: ProviderTranscript) {
  const records: Array<JsonRecord | null> = [];
  const parts: Buffer[] = [];
  const consume = (tail: Buffer) => {
    const line = parts.length === 0 ? tail : Buffer.concat([...parts, tail]);
    parts.length = 0;
    const record = parseJsonLine(line);
    records.push(record && writer.projectRecord ? writer.projectRecord(record) : record);
  };
  const file = await NodeFSP.open(path, "r");
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const { bytesRead } = await file.read(chunk);
      if (bytesRead === 0) break;
      const bytes = chunk.subarray(0, bytesRead);
      let start = 0;
      for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
        consume(bytes.subarray(start, end));
        start = end + 1;
      }
      if (start < bytesRead) parts.push(Buffer.from(bytes.subarray(start)));
    }
    if (parts.length > 0) consume(Buffer.alloc(0));
    return writer.readRecords(records);
  } finally {
    await file.close();
  }
}

/** The rows of one provider history file, newest first, in the shape the Claude read returns. */
export async function readWithWriter(
  path: string,
  writer: ProviderTranscript,
  before: number | undefined,
  limit = PAGE_SIZE,
): Promise<Omit<SessionEditorReadResult, "copies">> {
  const info = await NodeFSP.stat(path);
  const { rows, unreadableLines } = await readFileRows(path, writer);
  const shown = rows.filter(
    (row) => editorKinds.has(row.kind) && rowIndex(row) < (before ?? Infinity),
  );
  const page = shown.slice(-limit);
  const pairs = new Map<string, Array<string>>();
  for (const row of rows) {
    if (row.pairId !== null) pairs.set(row.pairId, [...(pairs.get(row.pairId) ?? []), row.id]);
  }
  return {
    revision: revisionOf(info),
    rows: page.toReversed().map((row) => ({
      ...toSessionRow(row),
      pairUuid:
        row.pairId === null ? null : (pairs.get(row.pairId)?.find((id) => id !== row.id) ?? null),
    })),
    nextBefore: shown.length > page.length ? rowIndex(page[0]!) : null,
    unparseableLines: unreadableLines,
  };
}

export async function readEntryWithWriter(
  path: string,
  writer: ProviderTranscript,
  uuid: string,
): Promise<string | null> {
  const row = (await readFileRows(path, writer)).rows.find((candidate) => candidate.id === uuid);
  return row === undefined ? null : (row.text ?? "");
}

const toChange = (operation: SessionEditorOperation): TranscriptChange => {
  switch (operation._tag) {
    case "edit":
      return { type: "edit", rowId: operation.uuid, text: operation.text };
    case "delete":
      return { type: "delete", rowId: operation.uuid };
    case "insert":
      return {
        type: "insert",
        afterRowId: operation.afterUuid === "" ? null : operation.afterUuid,
        role: operation.role,
        text: operation.text,
      };
  }
};

/**
 * Same protection as the Claude rewrite: refuses when the file changed since it was read, takes
 * the copy, writes a temporary file beside the original and renames it only while the file is
 * still at that revision.
 */
export function applyWithWriter<Copy>(input: {
  readonly path: string;
  readonly writer: ProviderTranscript;
  readonly expectedRevision: string;
  readonly operations: ReadonlyArray<SessionEditorOperation>;
  readonly makeCopy: () => Promise<Copy>;
  readonly nowMs: number;
  readonly newId: () => string;
  readonly signal?: AbortSignal | undefined;
}): Promise<{ readonly revision: string; readonly copy: Copy }> {
  const { path, expectedRevision, signal } = input;
  return withPathLock(path, async () => {
    if (revisionOf(await NodeFSP.stat(path)) !== expectedRevision) {
      throw new TranscriptEditRefusal("conflict", "The transcript changed since it was read.");
    }
    const result = input.writer.applyChanges(
      await readLines(path),
      input.operations.map(toChange),
      { nowMs: input.nowMs, newId: input.newId },
    );
    if (!result.ok) {
      throw new TranscriptEditRefusal(
        "broken-chain",
        `The provider could not load the result: ${result.issues.map((issue) => issue.message).join("; ")}`,
      );
    }
    const copy = await input.makeCopy();
    await replaceFile({
      path,
      expectedRevision,
      signal,
      write: (temporary) =>
        NodeFSP.writeFile(temporary, joinLines(result.lines), { flag: "wx", mode: 0o600, signal }),
    });
    return { revision: revisionOf(await NodeFSP.stat(path)), copy };
  });
}

async function findBelow(root: string, matches: (name: string) => boolean, depth: number) {
  const found: Array<{ path: string; mtime: number }> = [];
  const walk = async (dir: string, level: number): Promise<void> => {
    for (const entry of await NodeFSP.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = NodePath.join(dir, entry.name);
      if (entry.isDirectory() && level < depth) await walk(full, level + 1);
      else if (entry.isFile() && matches(entry.name)) {
        const info = await NodeFSP.stat(full).catch(() => null);
        if (info !== null) found.push({ path: full, mtime: info.mtimeMs });
      }
    }
  };
  await walk(root, 0);
  return found.toSorted((a, b) => b.mtime - a.mtime)[0]?.path;
}

/** The history file of a Codex or Pi thread; the newest one when a rewind left several. */
export const findProviderHistoryFile = (
  driver: string,
  nativeId: string,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> => {
  if (driver === "codex") {
    const root = NodePath.join(env.CODEX_HOME ?? NodePath.join(home, ".codex"), "sessions");
    return findBelow(root, (name) => name.endsWith(`${nativeId}.jsonl`), 4);
  }
  if (driver === "pi") {
    const root = NodePath.join(
      env.PI_CODING_AGENT_DIR ?? NodePath.join(home, ".pi", "agent"),
      "sessions",
    );
    return findBelow(root, (name) => name.endsWith(`_${nativeId}.jsonl`), 2);
  }
  return Promise.resolve(undefined);
};
