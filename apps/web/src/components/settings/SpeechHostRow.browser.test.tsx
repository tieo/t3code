import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SpeechHostRow } from "./SpeechHostRow";
import type { EnvironmentSpeechHost, EnvironmentSpeechStatus } from "@t3tools/contracts/speech";

const gpuBox: EnvironmentSpeechHost = {
  environmentId: "gpu-box-id",
  label: "gpu-box",
  state: "remote",
  model: "Parakeet Ultra",
  accelerated: true,
};
const laptop: EnvironmentSpeechHost = {
  environmentId: "laptop-id",
  label: "laptop",
  state: "needs-access",
};
const status = (
  host?: EnvironmentSpeechHost,
): Extract<EnvironmentSpeechStatus, { supported: true }> => ({
  supported: true,
  state: "ready",
  modelId: "parakeet",
  model: "Parakeet Ultra",
  size: 1,
  supportsStreaming: false,
  supportsTranslation: false,
  acceleration: "auto",
  benchmarkTier: "cpu",
  modelUnloadTimeout: "min_15",
  gpuDevices: [],
  hosts: [host ?? gpuBox, laptop],
  ...(host ? { host } : {}),
});

describe("SpeechHostRow", () => {
  it("offers this machine and the linked environments, and saves the choice", async () => {
    const onSelect = vi.fn();
    await using screen = await render(
      <SpeechHostRow status={status()} disabled={false} onSelect={onSelect} />,
    );
    const picker = screen.getByRole("combobox", { name: "Transcription runs on" });
    await expect.element(picker).toHaveTextContent("This machine");
    await picker.click();
    await expect
      .element(page.getByRole("option", { name: /laptop/ }))
      .toHaveAttribute("aria-disabled", "true");
    await page.getByRole("option", { name: /gpu-box/ }).click();
    expect(onSelect).toHaveBeenCalledWith("gpu-box-id");
  });

  it.each([
    [{ ...gpuBox, recent: ["remote", "remote"] as const }, "Running on gpu-box GPU"],
    [
      { ...gpuBox, state: "fallback", recent: ["remote", "local"] as const },
      "Last recording: this machine",
    ],
    [{ ...gpuBox, state: "unreachable" }, "gpu-box not answering · using this machine"],
  ] satisfies ReadonlyArray<[EnvironmentSpeechHost, string]>)(
    "shows the chosen host's state %#, without overlap at narrow and wide widths",
    async (host, chip) => {
      for (const width of [360, 1280]) {
        await page.viewport(width, 800);
        await using screen = await render(
          <SpeechHostRow status={status(host)} disabled={false} onSelect={vi.fn()} />,
        );
        const state = screen.getByRole("button", { name: chip });
        await expect.element(state).toBeVisible();
        const picker = screen.getByRole("combobox", { name: "Transcription runs on" });
        const a = state.element().getBoundingClientRect();
        const b = picker.element().getBoundingClientRect();
        const overlap =
          a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
        expect(overlap).toBe(false);
        expect(state.element().scrollWidth).toBeLessThanOrEqual(state.element().clientWidth + 1);
        if (host.recent)
          await expect
            .element(screen.getByRole("img", { name: /^Last recordings:/ }))
            .toBeVisible();
      }
    },
  );
});
