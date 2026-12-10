import { describe, expect, it } from "vite-plus/test";

import { zenCardTime } from "./zenCardTime";

const NOW = Date.parse("2026-12-10T22:00:00");

describe("zenCardTime", () => {
  it("shows today's time on a 24 hour clock", () => {
    expect(zenCardTime("2026-12-10T20:21:00", NOW, "en-GB")).toBe("20:21");
  });

  it("adds the weekday for a day within the week", () => {
    expect(zenCardTime("2026-12-09T20:21:00", NOW, "en-GB")).toBe("Wed 20:21");
  });

  it("shows the date for anything older", () => {
    expect(zenCardTime("2026-11-01T08:05:00", NOW, "en-GB")).toBe("1 Nov, 08:05");
  });
});
