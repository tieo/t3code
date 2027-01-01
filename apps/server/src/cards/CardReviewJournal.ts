import type { CardReviewSource } from "@t3tools/contracts/cardReview";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as SqlError from "effect/sql/SqlError";
import * as SqlClient from "effect/sql/SqlClient";

interface CardReviewEntry extends CardReviewSource {
  readonly sequence: number;
  readonly observedAt: string;
}

export class CardReviewJournal extends Context.Service<
  CardReviewJournal,
  {
    readonly record: (source: CardReviewSource) => Effect.Effect<void, SqlError.SqlError>;
    readonly claim: () => Effect.Effect<ReadonlyArray<CardReviewEntry>, SqlError.SqlError>;
    readonly acknowledge: (batch: number) => Effect.Effect<void, SqlError.SqlError>;
  }
>()("t3/cards/CardReviewJournal") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return CardReviewJournal.of({
    record: Effect.fn("CardReviewJournal.record")(function* (source) {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO card_review_journal (card_key, environment_id, thread_id, source_id, kind, surface, observed_at)
        VALUES (${source.cardKey}, ${source.environmentId}, ${source.threadId}, ${source.sourceId}, ${source.kind}, ${source.surface}, ${now})
        ON CONFLICT (card_key) DO NOTHING
      `;
    }),
    claim: Effect.fn("CardReviewJournal.claim")(function* () {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const [claimed] = yield* sql<{ readonly sequence: number }>`
          SELECT sequence FROM card_review_journal
          WHERE delivered_at IS NULL AND delivery_batch IS NOT NULL
          LIMIT 1
        `;
          if (!claimed) {
            yield* sql`
            WITH candidates AS MATERIALIZED (
              SELECT sequence FROM card_review_journal
              WHERE delivered_at IS NULL
              ORDER BY sequence LIMIT 20
            )
            UPDATE card_review_journal
            SET delivery_batch = (SELECT min(sequence) FROM candidates)
            WHERE sequence IN (SELECT sequence FROM candidates)
          `;
          }
          return yield* sql<CardReviewEntry>`
          SELECT sequence, card_key AS "cardKey", environment_id AS "environmentId",
                 thread_id AS "threadId", source_id AS "sourceId", kind, surface, observed_at AS "observedAt"
          FROM card_review_journal
          WHERE delivered_at IS NULL AND delivery_batch IS NOT NULL
          ORDER BY sequence
          LIMIT 20
        `;
        }),
      );
    }),
    acknowledge: Effect.fn("CardReviewJournal.acknowledge")(function* (batch) {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        UPDATE card_review_journal
        SET delivered_at = ${now}
        WHERE delivery_batch = ${batch} AND delivered_at IS NULL
      `;
    }),
  });
});

export const layer = Layer.effect(CardReviewJournal, make);
