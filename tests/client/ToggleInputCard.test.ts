import { expect, it, vi } from "vitest";
import { ToggleInputCard } from "../../src/client/components/ToggleInputCard";

it("leaves the picker in view for presets and focuses the field on a user toggle", async () => {
  const card = new ToggleInputCard();
  card.labelKey = "game_settings.max_timer";
  card.onToggle = (checked) => {
    card.checked = checked;
  };
  document.body.append(card);
  try {
    await card.updateComplete;
    const focus = vi.spyOn(card.querySelector("input")!, "focus");
    card.checked = true;
    await card.updateComplete;
    expect(focus).not.toHaveBeenCalled();
    card.querySelector("button")!.click();
    await card.updateComplete;
    expect(card.checked).toBe(false);
    card.querySelector("button")!.click();
    await card.updateComplete;
    expect(card.checked).toBe(true);
    expect(focus).toHaveBeenCalledTimes(1);
  } finally {
    card.remove();
    vi.restoreAllMocks();
  }
});
