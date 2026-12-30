// oxlint-disable effecttsgo/node-builtin-import -- Paths are resolved for the synchronous SQLite reader.
import * as NodePath from "node:path";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  jsonRecord,
  readSessionDatabase,
  type NativeSessionEntry,
  type NativeSessionScanner,
} from "@t3tools/provider-core/server/sessionImport";

type SessionRow = {
  id: string;
  directory: string;
  title: string | null;
  time_created: number;
  time_updated: number;
};

export const openCodeSessionScanner: NativeSessionScanner = {
  storage: "database",
  home: (env, home, config) => {
    const serverUrl = jsonRecord(config)?.serverUrl;
    if (env.OPENCODE_DB === ":memory:" || (typeof serverUrl === "string" && serverUrl.trim()))
      return undefined;
    const directory =
      env.OPENCODE_DATA_DIR?.split(",")[0]?.trim() ||
      NodePath.join(expandHomePath(env.XDG_DATA_HOME || "~/.local/share", home), "opencode");
    return NodePath.resolve(
      expandHomePath(directory, home),
      expandHomePath(env.OPENCODE_DB || "opencode.db", home),
    );
  },
  list: (filePath, limit) =>
    readSessionDatabase(filePath, (db) => {
      const v2 = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'session_v2'").get();
      const rows = db
        .prepare(
          `SELECT id, directory, title, time_created, time_updated
       FROM ${v2 ? "session_v2" : "session"}
       WHERE parent_id IS NULL ORDER BY time_updated DESC LIMIT ?`,
        )
        .all(limit) as SessionRow[];
      return rows.map(
        ({ id, directory, title, time_created, time_updated }): NativeSessionEntry => ({
          id,
          cwd: directory,
          title,
          filePath,
          createdAtMs: time_created,
          updatedAtMs: time_updated,
        }),
      );
    }),
  read: (entry, limit) =>
    readSessionDatabase(entry.filePath, (db) => {
      const v2 = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'session_message'").get();
      const session = db
        .prepare(
          `SELECT 1 FROM ${v2 ? "session_v2" : "session"} WHERE id = ? AND directory = ? AND parent_id IS NULL`,
        )
        .get(entry.id, entry.cwd);
      if (!session) return [];
      const messages = db
        .prepare(
          v2
            ? "SELECT id, type AS role, time_created AS at, data FROM session_message WHERE session_id = ? ORDER BY seq DESC LIMIT ?"
            : "SELECT id, json_extract(data, '$.role') AS role, time_created AS at, NULL AS data FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT ?",
        )
        .all(entry.id, limit);
      const parts = db.prepare(
        v2
          ? "SELECT data FROM session_part WHERE session_id = ? AND message_id = ? AND type = 'text' AND length(data) <= 131072 ORDER BY ordinal LIMIT 32"
          : "SELECT data FROM part WHERE session_id = ? AND message_id = ? AND json_extract(data, '$.type') = 'text' AND length(data) <= 131072 ORDER BY id LIMIT 32",
      );
      const selected: Array<{ role: "user" | "assistant"; text: string; atMs: number }> = [];
      let characters = 0;
      for (const { id, role, at, data: message } of messages) {
        if (
          (role !== "user" && role !== "assistant") ||
          typeof id !== "string" ||
          typeof at !== "number"
        )
          continue;
        const textOf = (data: unknown) => {
          if (typeof data !== "string" || data.length > 1024 * 1024) return [];
          const record = jsonRecord(JSON.parse(data));
          return typeof record?.text === "string" && !record.synthetic ? [record.text] : [];
        };
        // OpenCode 2 keeps a prompt in the message itself and an answer in its parts.
        const text = [
          ...textOf(message),
          ...parts.all(entry.id, id).flatMap(({ data }) => textOf(data)),
        ].join("\n");
        if (!text) continue;
        characters += text.length;
        if (characters > 8 * 1024 * 1024) break;
        selected.push({ role, text, atMs: at });
      }
      return selected.reverse();
    }),
};
