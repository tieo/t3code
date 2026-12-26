import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Tracer from "effect/Tracer";

const encodeSnapshot = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const OUTSIDE_FIBERS = "(outside fibers)";
const NO_SPAN = "(fiber without span)";

interface Row {
  selfMicros: number;
  ends: number;
  readonly parents: Map<string, number>;
}

interface Fiberish {
  readonly currentSpanLocal: Tracer.Span | undefined;
  runLoop(effect: unknown): unknown;
}

const nameOf = (span: Tracer.AnySpan | undefined): string =>
  span === undefined ? NO_SPAN : span._tag === "Span" ? span.name : "(external span)";

/**
 * Main-thread CPU charged to the innermost span that was running when it was spent, so
 * concurrent fibers never claim each other's work. A diagnostic: it patches the fiber run loop
 * for the whole process and reads the thread clock at every fiber slice and span boundary.
 */
export const make = Effect.fn("SpanCpu.make")(function* (tracer: Tracer.Tracer, filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const rows = new Map<string, Row>();
  const startedAt = yield* Clock.currentTimeMillis;
  const cpuNow = () => {
    const usage = process.threadCpuUsage();
    return usage.user + usage.system;
  };
  const firstCpu = cpuNow();
  let lastCpu = firstCpu;
  let current = OUTSIDE_FIBERS;
  let depth = 0;

  const rowOf = (name: string) => {
    let row = rows.get(name);
    if (row === undefined) {
      row = { selfMicros: 0, ends: 0, parents: new Map() };
      rows.set(name, row);
    }
    return row;
  };
  const charge = () => {
    const now = cpuNow();
    rowOf(current).selfMicros += now - lastCpu;
    lastCpu = now;
  };

  // A fiber's slice is charged to its innermost span; a resume can run another fiber's slice
  // inside this one, so the running name is restored afterwards.
  const prototype = (yield* Effect.withFiber((fiber) =>
    Effect.succeed(Object.getPrototypeOf(fiber)),
  )) as Fiberish;
  const runLoop = prototype.runLoop;
  prototype.runLoop = function (this: Fiberish, effect: unknown) {
    charge();
    const outer = depth === 0 ? OUTSIDE_FIBERS : current;
    current = nameOf(this.currentSpanLocal);
    depth++;
    try {
      return runLoop.call(this, effect);
    } finally {
      charge();
      depth--;
      current = outer;
    }
  };

  const wrapped = Tracer.make({
    ...(tracer.context === undefined ? {} : { context: tracer.context }),
    span(options) {
      const span = tracer.span(options);
      charge();
      const outer = current;
      current = options.name;
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        charge();
        const row = rowOf(options.name);
        row.ends++;
        const parent = nameOf(Option.getOrUndefined(options.parent));
        row.parents.set(parent, (row.parents.get(parent) ?? 0) + 1);
        current = outer;
        end(endTime, exit);
      };
      return span;
    },
  });

  const write = Effect.gen(function* () {
    charge();
    const snapshot = {
      wallMillis: (yield* Clock.currentTimeMillis) - startedAt,
      cpuMicros: lastCpu - firstCpu,
      spans: [...rows]
        .map(([name, row]) => ({
          name,
          selfMicros: row.selfMicros,
          ends: row.ends,
          parents: Object.fromEntries(
            [...row.parents].toSorted((left, right) => right[1] - left[1]).slice(0, 3),
          ),
        }))
        .toSorted((left, right) => right.selfMicros - left.selfMicros),
    };
    yield* fs.writeFileString(filePath, yield* encodeSnapshot(snapshot));
  }).pipe(Effect.catchCause((cause) => Effect.logWarning("span CPU snapshot not written", cause)));

  const run: Effect.Effect<void, never, Scope.Scope> = write.pipe(
    Effect.andThen(Effect.sleep("5 seconds")),
    Effect.forever,
    Effect.ensuring(write),
    Effect.withTracer(tracer),
    Effect.forkScoped,
    Effect.asVoid,
  );

  return { tracer: wrapped, run };
});
