import type {
  SessionEditorOperation,
  SessionEditorRow,
  SessionEditorReadResult,
} from "@t3tools/contracts/sessionEditor";

export interface PendingInsert {
  readonly key: string;
  readonly afterUuid: string;
  readonly role: "user" | "assistant";
  readonly text: string;
}

export interface PendingChanges {
  readonly edits: ReadonlyMap<string, string>;
  readonly deletes: ReadonlySet<string>;
  readonly inserts: ReadonlyArray<PendingInsert>;
  /** First entry a Go back to here deleted, while every entry after it is still going. */
  readonly cutFrom?: string;
}

export const NO_CHANGES: PendingChanges = { edits: new Map(), deletes: new Set(), inserts: [] };

export function changeCount({ edits, deletes, inserts }: PendingChanges) {
  let count = edits.size + deletes.size + inserts.length;
  const smaller = edits.size < deletes.size ? edits : deletes;
  const larger = smaller === edits ? deletes : edits;
  for (const id of smaller.keys()) if (larger.has(id)) count--;
  return count;
}

/** Rows that go with the rows the user deleted: a tool call and its result leave together. */
export function goingUuids(
  rows: ReadonlyArray<SessionEditorRow>,
  changes: PendingChanges,
): ReadonlySet<string> {
  if (!changes.deletes.size) return changes.deletes;
  const pair = new Map(rows.map((row) => [row.uuid, row.pairUuid] as const));
  const going = new Set<string>();
  for (const uuid of changes.deletes) {
    going.add(uuid);
    const other = pair.get(uuid);
    if (other) going.add(other);
  }
  return going;
}

export const toOperations = (changes: PendingChanges): ReadonlyArray<SessionEditorOperation> => [
  ...[...changes.edits]
    .filter(([id]) => !changes.deletes.has(id))
    .map(([uuid, text]) => ({ _tag: "edit" as const, uuid, text })),
  ...[...changes.deletes].map((uuid) =>
    uuid === changes.cutFrom
      ? { _tag: "delete" as const, uuid, andLater: true }
      : { _tag: "delete" as const, uuid },
  ),
  ...changes.inserts.map(({ afterUuid, role, text }) => ({
    _tag: "insert" as const,
    afterUuid,
    role,
    text,
  })),
];

export function guardedOperations(
  changes: PendingChanges,
  rows: ReadonlyMap<string, SessionEditorRow>,
) {
  return toOperations(changes).map((operation) => {
    const expected = rows.get(
      operation._tag === "insert" ? operation.afterUuid : operation.uuid,
    )?.fingerprint;
    return expected ? { ...operation, expected } : operation;
  });
}

export function restoreChanges(
  operations: readonly SessionEditorOperation[],
  rows: ReadonlyMap<string, SessionEditorRow>,
): PendingChanges | null {
  const edits = new Map<string, string>();
  const deletes = new Set<string>();
  const inserts: PendingInsert[] = [];
  let cutFrom: string | undefined;
  for (const operation of operations) {
    const id = operation._tag === "insert" ? operation.afterUuid : operation.uuid;
    if (!operation.expected || operation.expected !== rows.get(id)?.fingerprint) return null;
    if (operation._tag === "edit") edits.set(id, operation.text);
    else if (operation._tag === "delete") {
      deletes.add(id);
      if (operation.andLater) cutFrom = id;
    } else
      inserts.push({
        key: "restored-" + inserts.length,
        afterUuid: id,
        role: operation.role,
        text: operation.text,
      });
  }
  return { edits, deletes, inserts, ...(cutFrom === undefined ? {} : { cutFrom }) };
}

export async function recoverBatch(
  operations: readonly SessionEditorOperation[],
  initial: ReadonlyMap<string, SessionEditorRow>,
  page: Pick<SessionEditorReadResult, "revision" | "nextBefore">,
  read: (before: number) => Promise<SessionEditorReadResult | null>,
) {
  const targets = new Map(initial);
  const older: SessionEditorRow[] = [];
  let cursor = page.nextBefore;
  const missing = () =>
    operations.some((op) => !targets.has(op._tag === "insert" ? op.afterUuid : op.uuid));
  while (cursor !== null && missing()) {
    const next = await read(cursor);
    if (!next || next.revision !== page.revision || (next.nextBefore ?? -1) >= cursor) break;
    for (const row of next.rows) targets.set(row.uuid, row);
    older.push(...next.rows);
    cursor = next.nextBefore;
  }
  return { targets, older, nextBefore: cursor, restored: restoreChanges(operations, targets) };
}
