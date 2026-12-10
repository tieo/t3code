import type { SessionEditorOperation, SessionEditorRow } from "@t3tools/contracts";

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
}

export const NO_CHANGES: PendingChanges = { edits: new Map(), deletes: new Set(), inserts: [] };

export const changeCount = (changes: PendingChanges) =>
  changes.edits.size + changes.deletes.size + changes.inserts.length;

/** Rows that go with the rows the user deleted: a tool call and its result leave together. */
export function goingUuids(
  rows: ReadonlyArray<SessionEditorRow>,
  changes: PendingChanges,
): ReadonlySet<string> {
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
  ...[...changes.edits].map(([uuid, text]) => ({ _tag: "edit" as const, uuid, text })),
  ...[...changes.deletes].map((uuid) => ({ _tag: "delete" as const, uuid })),
  ...changes.inserts.map(({ afterUuid, role, text }) => ({
    _tag: "insert" as const,
    afterUuid,
    role,
    text,
  })),
];
