// oxlint-disable effecttsgo/node-builtin-import -- The provider's local SQLite index uses filesystem paths and URI workspaces.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  readSessionDatabase,
  type NativeSessionScanner,
  type NativeSessionMessage,
} from "@t3tools/provider-core/server/sessionImport";

type Summary = {
  conversation_id: string;
  title: string | null;
  workspace_uris: string;
  last_modified_time: string;
};

function orderedText(body: unknown, offsets: unknown, role: NativeSessionMessage["role"]) {
  if (typeof body !== "string" || !(offsets instanceof Uint8Array || typeof offsets === "string"))
    return [];
  if (!body) return [];
  const encoded = typeof offsets === "string" ? offsets : Buffer.from(offsets).toString();
  if (!encoded.trim()) return [];
  const steps: unknown = JSON.parse(encoded);
  if (!Array.isArray(steps)) return [];
  const bytes = Buffer.from(body);
  return steps.flatMap((step, index) => {
    if (!Array.isArray(step) || !Number.isSafeInteger(step[0]) || !Number.isSafeInteger(step[1]))
      return [];
    const end = steps[index + 1]?.[1] ?? bytes.length;
    if (step[1] < 0 || !Number.isSafeInteger(end) || end < step[1] || end > bytes.length) return [];
    const text = bytes.subarray(step[1], end).toString().trim();
    return text ? [{ order: Number(step[0]), role, text }] : [];
  });
}

export const antigravitySessionScanner: NativeSessionScanner = {
  storage: "database",
  // ACP uses an instance profile separate from the interactive CLI store.
  resumeFromHistory: true,
  home: (env, home) => {
    const root = env.ANTIGRAVITY_DATA_DIR?.split(",")[0]?.trim();
    return root
      ? NodePath.resolve(expandHomePath(root, home))
      : NodePath.join(expandHomePath(env.GEMINI_HOME || "~/.gemini", home), "antigravity-cli");
  },
  list: (home, limit) => {
    const filePath = NodePath.join(home, "conversation_summaries.db");
    return readSessionDatabase(filePath, (db) => {
      const rows = db
        .prepare(
          `SELECT conversation_id, title, workspace_uris, last_modified_time
         FROM conversation_summaries
         WHERE coalesce(parent_conversation_id, '') = '' AND step_count > 0
         ORDER BY last_modified_time DESC LIMIT ?`,
        )
        .all(limit) as Summary[];
      return rows.flatMap((row) => {
        try {
          const uris: unknown = JSON.parse(row.workspace_uris);
          const date = Date.parse(row.last_modified_time);
          const uri = Array.isArray(uris) ? uris[0] : undefined;
          if (typeof uri !== "string" || !uri.startsWith("file:") || !Number.isFinite(date))
            return [];
          return [
            {
              id: row.conversation_id,
              title: row.title,
              cwd: NodeURL.fileURLToPath(uri),
              filePath,
              createdAtMs: date,
              updatedAtMs: date,
            },
          ];
        } catch {
          return [];
        }
      });
    });
  },
  read: (entry, limit) =>
    readSessionDatabase(entry.filePath, (db) =>
      db
        .prepare(`SELECT user_body, agent_body, user_step_byte_offsets, agent_step_byte_offsets
                FROM conversations_fts WHERE conversation_id = ? ORDER BY chunk_index DESC LIMIT ?`)
        .all(entry.id, limit)
        .reverse()
        .flatMap((chunk) =>
          [
            ...orderedText(chunk.user_body, chunk.user_step_byte_offsets, "user"),
            ...orderedText(chunk.agent_body, chunk.agent_step_byte_offsets, "assistant"),
          ].sort((a, b) => a.order - b.order),
        )
        .slice(-limit),
    ),
};
