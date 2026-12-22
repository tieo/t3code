import { describe, it } from "@effect/vitest";

import { Provider, Story, Thread } from "../Story.ts";

/**
 * Incident mxt0r6it-e3a64214: a Claude turn streamed endless "<br>" paragraphs and nothing
 * ended it, because steers are only read between tool calls. The run must interrupt its own
 * provider turn once the streaming assistant text degenerates into one repeated chunk.
 */
describe("Regressions: Runaway Output", () => {
  const story = Story.make({ name: "runaway-output-regressions" });

  const stuck = "Switch läuft im Hintergrund. Pull ok.\n\n" + "<br>\n\n".repeat(500);

  it.effect(
    "interrupts a turn streaming endless repeated output, retrying after a failed interrupt",
    () => {
      const t = Thread.ref("runaway-retry");
      return story(
        Story.runningTurn(t, "first"),
        Story.emit(
          Provider.assistantSnapshot(t, { id: "runaway-1", text: stuck, streaming: true }),
        ),
        Story.call(Provider.interruptTurn, { threadId: t }),
        Story.fail(Provider.interruptTurn, Provider.interruptError("transient interrupt failure")),
        // The failed interrupt must not disable the guard: the next streaming update retries it.
        Story.emit(
          Provider.assistantSnapshot(t, {
            id: "runaway-2",
            text: stuck + "<br>\n\n".repeat(50),
            streaming: true,
          }),
        ),
        Story.call(Provider.interruptTurn, { threadId: t }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(t)),
        Story.runs(t, ["interrupted"]),
      );
    },
  );

  it.effect("does not interrupt a finished assistant message that happens to repeat", () => {
    const t = Thread.ref("runaway-final");
    return story(
      Story.runningTurn(t, "first"),
      Story.emit(
        Provider.assistantSnapshot(t, { id: "final-repeat", text: stuck, streaming: false }),
      ),
      Story.emit(Provider.turnCompleted(t)),
      Story.runs(t, ["completed"]),
    );
  });
});
