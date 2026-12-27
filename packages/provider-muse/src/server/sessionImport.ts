// oxlint-disable effecttsgo/node-builtin-import -- Bounded reads of the local provider journal.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  jsonRecord,
  readSessionDatabase,
  type NativeSessionMessage,
  type NativeSessionScanner,
} from "@t3tools/provider-core/server/sessionImport";

type SessionRow = {
  session_id: string;
  session_log_path: string;
  workspace_root: string;
  model_id: string | null;
  title: string | null;
  created_at_us: number;
  updated_at_us: number;
};

// A journal is mostly tool traffic; only the lines that hold a message are worth parsing.
const MESSAGE_EVENT = /"(?:user_prompt_display|assistant_message_committed)"/;

export const museSessionScanner: NativeSessionScanner = {
  storage: "journal",
  home: (env, home) =>
    NodePath.resolve(
      expandHomePath(
        env.MUSE_HOME || NodePath.join(env.XDG_DATA_HOME || "~/.local/share", "muse"),
        home,
      ),
    ),
  list: (home, limit) =>
    readSessionDatabase(NodePath.join(home, "session-index.db"), (db) => {
      const rows = db
        .prepare(
          `SELECT session_id, session_log_path, workspace_root, model_id,
              coalesce(nullif(session_name, ''), title) AS title, created_at_us, updated_at_us
       FROM sessions WHERE msp_kind = 'root' AND prompt_count > 0
       ORDER BY updated_at_us DESC LIMIT ?`,
        )
        .all(limit) as SessionRow[];
      const sessionsRoot = NodePath.join(NodeFS.realpathSync(home), "sessions") + NodePath.sep;
      return rows.flatMap((row) => {
        let filePath: string;
        try {
          filePath = NodeFS.realpathSync(NodePath.resolve(home, row.session_log_path));
          if (!filePath.startsWith(sessionsRoot)) return [];
        } catch {
          return [];
        }
        return [
          {
            id: row.session_id,
            cwd: row.workspace_root,
            filePath,
            model: row.model_id,
            title: row.title,
            createdAtMs: row.created_at_us / 1000,
            updatedAtMs: row.updated_at_us / 1000,
          },
        ];
      });
    }),
  read: (entry, limit) => {
    const messages: NativeSessionMessage[] = [];
    const seen = new Set<string>();
    const visit = (value: unknown) => {
      const record = jsonRecord(value);
      if (!record) return;
      if (Array.isArray(record.children)) {
        for (const child of record.children) visit(child);
        return;
      }
      const payload = jsonRecord(record.payload);
      const event = jsonRecord(payload?.event);
      const role =
        event?.kind === "user_prompt_display"
          ? "user"
          : event?.kind === "assistant_message_committed"
            ? "assistant"
            : undefined;
      const text = role === "user" ? event?.prompt : event?.text;
      if (!role || typeof text !== "string" || !text.trim()) return;
      if (typeof record.id === "string") {
        if (seen.has(record.id)) return;
        seen.add(record.id);
      }
      if (messages.length === limit) messages.shift();
      messages.push({
        role,
        text,
        ...(typeof record.recorded_at === "number" ? { atMs: record.recorded_at / 1000 } : {}),
      });
    };
    for (const line of NodeFS.readFileSync(entry.filePath, "utf8").split("\n")) {
      if (MESSAGE_EVENT.test(line)) visit(JSON.parse(line));
    }
    return messages;
  },
};
