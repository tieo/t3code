import * as NodeSqlite from "node:sqlite";

export interface NativeSessionEntry {
  readonly id: string;
  readonly cwd: string;
  readonly filePath: string;
  readonly title: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly model?: string | null;
}

export interface NativeSessionMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly atMs?: number;
}

export interface NativeSessionScanner {
  readonly resumeFromHistory?: true;
  readonly storage: "journal" | "database";
  readonly home: (
    environment: NodeJS.ProcessEnv,
    home: string,
    config: unknown,
  ) => string | undefined;
  readonly list: (home: string, limit: number) => ReadonlyArray<NativeSessionEntry>;
  readonly read: (entry: NativeSessionEntry, limit: number) => ReadonlyArray<NativeSessionMessage>;
}

export function readSessionDatabase<A>(file: string, read: (db: NodeSqlite.DatabaseSync) => A): A {
  const database = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout = 100");
    return read(database);
  } finally {
    database.close();
  }
}

export function jsonRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
