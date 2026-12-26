import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Existing installations still project thread, run and job writes through these triggers.
// Keep the historical rows intact when retiring the writers.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const triggers = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name GLOB 'agenda_*'
  `;
  for (const { name } of triggers) {
    yield* sql`DROP TRIGGER IF EXISTS ${sql(name)}`;
  }
});
