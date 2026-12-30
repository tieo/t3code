import { assert, it } from "@effect/vitest";
import { SEAT_FAILURE_DRIVERS } from "@t3tools/shared/providerSeatFailure";

import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";

it("every built-in driver has its seat-failure rules decided", () => {
  // A new driver is listed in providerSeatFailure.ts with its own texts or as common-only.
  assert.deepStrictEqual(
    BUILT_IN_DRIVERS.map((driver) => String(driver.driverKind)).toSorted(),
    [...SEAT_FAILURE_DRIVERS].toSorted(),
  );
});
