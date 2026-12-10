import { describe, expect, it } from "vite-plus/test";

import { syncDetailsOpenFor } from "./syncDetailsOpen";

describe("syncDetailsOpenFor", () => {
  it("closes the sheet for good once the sync row goes away", () => {
    const closed = syncDetailsOpenFor("env/a", "env/a", false);
    expect(closed).toBeNull();
    // The next sync shows the row again; the sheet stays closed until it is tapped.
    expect(syncDetailsOpenFor(closed, "env/a", true)).toBeNull();
  });

  it("closes the sheet when another thread is on screen", () => {
    expect(syncDetailsOpenFor("env/a", "env/b", true)).toBeNull();
  });

  it("keeps an open sheet while its thread's row is shown", () => {
    expect(syncDetailsOpenFor("env/a", "env/a", true)).toBe("env/a");
  });
});
