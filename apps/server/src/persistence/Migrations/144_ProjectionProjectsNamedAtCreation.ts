import { fileBasename } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * A project created under a name other than its folder's (an import naming it after the session
 * it came from) is renamed, as the projector now records it; before, only later renames counted.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly projectId: string;
    readonly title: string;
    readonly workspaceRoot: string;
  }>`
    SELECT project_id AS "projectId", title, workspace_root AS "workspaceRoot"
    FROM projection_projects
    WHERE has_custom_title = 0
  `;
  for (const row of rows) {
    if (row.title === fileBasename(row.workspaceRoot)) continue;
    yield* sql`
      UPDATE projection_projects SET has_custom_title = 1 WHERE project_id = ${row.projectId}
    `;
  }
});
