import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { PendingApplyBar } from "./PendingApplyBar";

const idle = {
  pendingCount: 3,
  turnRunning: true,
  armed: null,
  applying: false,
  refusal: null,
  route: "fallback" as const,
};

describe("PendingApplyBar", () => {
  it("arms after this turn, and Cancel takes it back", async () => {
    const onArm = vi.fn();
    const onCancel = vi.fn();
    await using screen = await render(
      <PendingApplyBar {...idle} onApply={vi.fn()} onArm={onArm} onCancel={onCancel} />,
    );
    await page.getByRole("button", { name: "Apply after this turn" }).click();
    expect(onArm).toHaveBeenCalledWith("after_turn");
    await screen.rerender(
      <PendingApplyBar
        {...idle}
        armed="after_turn"
        onApply={vi.fn()}
        onArm={onArm}
        onCancel={onCancel}
      />,
    );
    await expect
      .element(page.getByTestId("apply-armed"))
      .toHaveAttribute("data-mode", "after_turn");
    await page.getByRole("button", { name: "Cancel" }).click();
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("apply now arms now; the route shows beside the count", async () => {
    const onArm = vi.fn();
    await using _screen = await render(
      <PendingApplyBar {...idle} onApply={vi.fn()} onArm={onArm} onCancel={vi.fn()} />,
    );
    await expect.element(page.getByTestId("apply-route")).toBeVisible();
    await page.getByRole("button", { name: "Apply now" }).click();
    expect(onArm).toHaveBeenCalledWith("now");
  });
});
