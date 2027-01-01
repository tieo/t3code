import * as Schema from "effect/Schema";
import { EnvironmentId, NonBlankString, ThreadId } from "./baseSchemas.ts";

export const CardReviewSource = Schema.Struct({
  cardKey: NonBlankString.check(Schema.isMaxLength(1024)),
  environmentId: EnvironmentId,
  threadId: ThreadId,
  sourceId: NonBlankString.check(Schema.isMaxLength(512)),
  surface: Schema.Literals(["web", "desktop", "mobile", "mobile-nitro"]),
  kind: Schema.Literals(["question", "approval", "input", "result", "plan", "guest"]),
});
export type CardReviewSource = typeof CardReviewSource.Type;

export class CardReviewWriteError extends Schema.TaggedError<CardReviewWriteError>()(
  "CardReviewWriteError",
  { message: Schema.String },
) {}
