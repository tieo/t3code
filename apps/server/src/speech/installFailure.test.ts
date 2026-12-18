import { expect, it } from "vite-plus/test";

import { classifyInstallFailure } from "./installFailure.ts";

it.each([
  [{ _tag: "SpeechOperationError", cause: { _tag: "HttpClientError" } }, "offline"],
  [{ _tag: "SpeechOperationError", cause: { message: "write: ENOSPC" } }, "no-space"],
  [{ cause: { reason: { message: "No space left on device" } } }, "no-space"],
  [{ cause: { _tag: "SpeechModelDownloadError", reason: "verification" } }, "verification"],
  [{ cause: { _tag: "SpeechModelDownloadError", reason: "size" } }, "verification"],
  [{ cause: { _tag: "SpeechModelDownloadError", reason: "status", status: 403 } }, "rejected"],
  [new Error("something else"), "failed"],
  [undefined, "failed"],
] as const)("names %j as %s", (error, failure) => {
  expect(classifyInstallFailure(error)).toBe(failure);
});
