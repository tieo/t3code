import { describe, expect, it } from "@effect/vitest";

import { endsInRunawayRepetition } from "./runawayOutput.ts";

describe("endsInRunawayRepetition", () => {
  it("catches a turn stuck emitting <br> paragraphs", () => {
    const stuck = "Switch läuft im Hintergrund. Pull ok.\n\n" + "<br>\n\n".repeat(500);
    expect(endsInRunawayRepetition(stuck)).toBe(true);
  });

  it("catches a turn stuck emitting only whitespace", () => {
    expect(endsInRunawayRepetition("answer\n\n" + "\n\n".repeat(900))).toBe(true);
    expect(endsInRunawayRepetition("answer" + " ".repeat(1_600))).toBe(true);
  });

  it("leaves long varied answers, code and tables alone", () => {
    const prose = Array.from({ length: 200 }, (_, i) => `Step ${i}: checked file ${i * 7}.`).join(
      "\n",
    );
    const table =
      "| a | b |\n|---|---|\n" +
      Array.from({ length: 300 }, (_, i) => `| ${i} | ${i * i} |`).join("\n");
    expect(endsInRunawayRepetition(prose)).toBe(false);
    expect(endsInRunawayRepetition(table)).toBe(false);
    expect(endsInRunawayRepetition("<br>".repeat(100))).toBe(false);
  });
});
