import { describe, expect, it } from "@effect/vitest";
import type { ErrorReport } from "@t3tools/shared/errorReporting";
import * as Effect from "effect/Effect";
import * as LogLevel from "effect/LogLevel";
import * as Logger from "effect/Logger";

import * as ErrorReporting from "./ErrorReporting.ts";

const capture = (reports: ErrorReport[]) =>
  ErrorReporting.ErrorReporting.of({
    enabled: true,
    report: (report) => reports.push(report),
    flush: () => Promise.resolve(),
  });

describe("ErrorReporting.logger", () => {
  it.effect("forwards logged fields as tags and the logged cause as the error", () =>
    Effect.gen(function* () {
      const reports: ErrorReport[] = [];
      const error = Object.assign(new Error("Snapshot capture timed out after 10000ms."), {
        _tag: "PreviewAutomationTimeoutError",
      });
      yield* Effect.logWarning("preview snapshot failed", {
        operation: "snapshot",
        errorTag: "PreviewAutomationTimeoutError",
        failureCount: 1,
        cause: error,
      }).pipe(
        Effect.provide(
          Logger.layer([ErrorReporting.logger(capture(reports), LogLevel.Warning)], {
            mergeWithExisting: false,
          }),
        ),
      );
      expect(reports).toHaveLength(1);
      expect(reports[0]?.kind).toBe("logged");
      expect(reports[0]?.message).toBe("preview snapshot failed");
      expect(reports[0]?.error).toBe(error);
      expect(reports[0]?.tags).toEqual({
        operation: "snapshot",
        errorTag: "PreviewAutomationTimeoutError",
        failureCount: "1",
      });
    }),
  );

  it.effect("skips non-primitive fields and nested causes stay out of tags", () =>
    Effect.gen(function* () {
      const reports: ErrorReport[] = [];
      yield* Effect.logWarning("plain failure", {
        operation: "snapshot",
        detail: { path: "/home/marius/work" },
        cause: new Error("boom"),
      }).pipe(
        Effect.provide(
          Logger.layer([ErrorReporting.logger(capture(reports), LogLevel.Warning)], {
            mergeWithExisting: false,
          }),
        ),
      );
      expect(reports[0]?.tags).toEqual({ operation: "snapshot" });
      const report = reports[0] as ErrorReport;
      expect((report.error as Error).message).toBe("boom");
    }),
  );
});
