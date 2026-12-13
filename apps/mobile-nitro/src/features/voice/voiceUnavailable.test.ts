import { describe, expect, it } from "vite-plus/test";

import { resolveVoiceUnavailableReason } from "./voiceUnavailable.ts";

describe("dictation unavailable reason", () => {
  it("names nothing while this device has not answered whether it can transcribe", () => {
    expect(resolveVoiceUnavailableReason({ route: null, localSpeech: "unknown" })).toBeNull();
  });

  it("offers a ready host even when local recognition is unavailable", () => {
    expect(
      resolveVoiceUnavailableReason({ route: null, localSpeech: "unavailable", hostReady: true }),
    ).toBeNull();
  });

  it("says this device cannot transcribe once it has answered", () => {
    expect(resolveVoiceUnavailableReason({ route: null, localSpeech: "unavailable" })).toBe(
      "device-unsupported",
    );
  });

  it("says the chosen environment cannot be reached while it has no transcriber", () => {
    expect(
      resolveVoiceUnavailableReason({ route: { transcriber: null }, localSpeech: "available" }),
    ).toBe("destination-unreachable");
    expect(
      resolveVoiceUnavailableReason({ route: { transcriber: {} }, localSpeech: "unknown" }),
    ).toBeNull();
  });
});
