import { expect, it } from "vite-plus/test";

import { probeHostForDriver } from "./NetworkProbe.ts";

it("probes provider endpoints and keeps the general fallback", () => {
  expect(probeHostForDriver("antigravity")).toBe("daily-cloudcode-pa.googleapis.com");
  expect(probeHostForDriver("muse")).toBe("api.meta.ai");
  expect(probeHostForDriver("opencode")).toBe("opencode.ai");
  expect(probeHostForDriver("codex")).toBe("chatgpt.com");
  expect(probeHostForDriver("unknown")).toBe("cloudflare.com");
});
