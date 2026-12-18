import { afterEach, describe, expect, it, vi } from "vitest";
import { QuickOpponentHover } from "../../src/client/hud/QuickOpponentHover";
import type { TransformHandler } from "../../src/client/TransformHandler";
import * as Utils from "../../src/client/Utils";
import type { GameView } from "../../src/client/view";

function fixture() {
  vi.spyOn(Utils, "translateText").mockImplementation((key) => key);
  const input = document.body.appendChild(document.createElement("div"));
  const attacks = [
    { targetID: 3, troops: 40_000, retreating: false },
    { targetID: 1, troops: 8_000, retreating: false },
    { targetID: 1, troops: 4_000, retreating: false },
  ];
  const rival = {
    isPlayer: () => true,
    smallID: () => 2,
    displayName: () => "Echo",
    territoryColor: () => ({ toHex: () => "#6accbb" }),
    numTilesOwned: () => 200,
    troops: vi.fn(() => 110_000),
    outgoingAttacks: () => attacks,
  };
  const me = { ...rival, smallID: () => 1, displayName: () => "West" };
  const other = { ...rival, smallID: () => 3, displayName: () => "Willow" };
  const game = {
    myPlayer: () => me,
    inSpawnPhase: vi.fn(() => false),
    isValidCoord: (x: number) => x >= 0,
    ref: (x: number) => x,
    isLand: (t: number) => t !== 4,
    owner: vi.fn(
      (t: number) => [rival, me, other, { isPlayer: () => false }][t],
    ),
    playerBySmallID: (id: number) => [undefined, me, rival, other][id],
    numLandTiles: () => 2080,
    numTilesWithFallout: () => 80,
  };
  const transform = {
    screenToWorldCoordinates: vi.fn((x: number, y: number) => ({ x, y })),
  };
  const ui = { quickDialogOpen: vi.fn(() => false) };
  const hover = new QuickOpponentHover(
    input,
    game as unknown as GameView,
    transform as unknown as TransformHandler,
    ui,
  );
  hover.init();
  const move = (x = 0, y = 100, buttons = 0, pointerType = "mouse") => {
    const event = new MouseEvent("pointermove", {
      clientX: x,
      clientY: y,
      buttons,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, "pointerType", { value: pointerType });
    input.dispatchEvent(event);
    return event;
  };
  const panel = () => input.querySelector<HTMLElement>('[role="tooltip"]');
  const content = () => panel()?.textContent?.replace(/\s+/g, " ").trim();
  return {
    hover,
    game,
    input,
    panel,
    content,
    attacks,
    move,
    transform,
    ui,
    rival,
    other,
  };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("Quick match opponent hover", () => {
  it("shows tile zero, groups orders by target and prioritises the local player", () => {
    const { hover, move, panel, content, rival } = fixture();
    expect(move().defaultPrevented).toBe(false);
    expect(panel()?.style.pointerEvents).toBe("none");
    expect(content()).toContain("Echo");
    expect(content()).toContain("10.0%");
    expect(content()).toContain("11.0K");
    expect(content()).toContain("5.20K");
    expect(content()).toContain("1.20K");
    expect(content()).toContain("4.00K");
    expect(content()!.indexOf("1.20K")).toBeLessThan(
      content()!.indexOf("Willow"),
    );
    move(0, 101);
    expect(rival.troops).toHaveBeenCalledTimes(1);
    hover.destroy();
  });

  it("refreshes the stationary pointer after troop and owner changes and clears stale rows", () => {
    const { hover, game, move, panel, content, attacks, rival, other } =
      fixture();
    move();
    rival.troops.mockReturnValue(90_000);
    attacks.splice(
      0,
      attacks.length,
      { targetID: 0, troops: 5_000, retreating: false },
      { targetID: 1, troops: 7_000, retreating: true },
    );
    hover.tick();
    expect(content()).toContain("9.00K");
    expect(content()).toContain("1.20K");
    expect(content()).toContain("500");
    expect(content()).toContain("700");
    expect(content()).toContain("help_modal.ui_wilderness");
    expect(content()).toContain("events_display.retreating");
    expect(content()).not.toContain("Willow");
    expect(content()).not.toContain("quick_play.hover_you");
    attacks.length = 0;
    game.owner.mockReturnValue(other);
    hover.tick();
    expect(content()).toContain("Willow");
    expect(content()).not.toContain("Echo");
    expect(content()).not.toContain("help_modal.ui_wilderness");
    expect(panel()?.hidden).toBe(false);
    hover.destroy();
  });

  it("keeps attacks on you visible when there are more targets than rows", () => {
    const { hover, attacks, move, content } = fixture();
    attacks.push(
      { targetID: 0, troops: 3_000, retreating: false },
      { targetID: 1, troops: 27_000, retreating: true },
    );
    move();
    expect(content()).toContain("8.20K");
    expect(content()).toContain("quick_play.hover_you 1.20K");
    expect(content()).toContain("Willow 4.00K");
    expect(content()).toContain("quick_play.hover_other 3.00K");
    expect(content()).not.toContain("events_display.retreating");
    hover.destroy();
  });

  it("flips near the edges and lets a click reach the map before resuming hover", () => {
    const { hover, input, move, panel, transform } = fixture();
    transform.screenToWorldCoordinates.mockReturnValue({ x: 0, y: 0 });
    move(1, 1);
    expect(panel()?.style.transform).toBe("translate(17px, 17px)");
    move(window.innerWidth - 1, window.innerHeight - 1);
    expect(panel()?.style.transform).toBe(
      `translate(${window.innerWidth - 233}px, ${window.innerHeight - 17}px) translateY(-100%)`,
    );
    const onAttack = vi.fn();
    input.addEventListener("pointerup", onAttack);
    input.dispatchEvent(new Event("pointerdown"));
    expect(panel()?.hidden).toBe(true);
    const up = new MouseEvent("pointerup", { cancelable: true });
    Object.defineProperty(up, "pointerType", { value: "mouse" });
    input.dispatchEvent(up);
    expect(onAttack).toHaveBeenCalledOnce();
    expect(up.defaultPrevented).toBe(false);
    expect(panel()?.hidden).toBe(false);
    hover.destroy();
  });

  it("hides off an opponent, during input gestures and when the game ends", () => {
    const { input, hover, move, panel, ui, game } = fixture();
    for (const x of [1, 3, 4, -1]) {
      move();
      expect(panel()?.hidden).toBe(false);
      move(x);
      expect(panel()?.hidden).toBe(true);
    }
    for (const kind of ["pointerleave", "pointerdown", "pointercancel"]) {
      move();
      input.dispatchEvent(new Event(kind));
      expect(panel()?.hidden).toBe(true);
    }
    move(0, 0, 1);
    expect(panel()?.hidden).toBe(true);
    move(0, 0, 0, "touch");
    expect(panel()?.hidden).toBe(true);
    move();
    window.dispatchEvent(new Event("blur"));
    expect(panel()?.hidden).toBe(true);
    move();
    ui.quickDialogOpen.mockReturnValue(true);
    hover.tick();
    expect(panel()?.hidden).toBe(true);
    ui.quickDialogOpen.mockReturnValue(false);
    game.inSpawnPhase.mockReturnValue(true);
    move();
    expect(panel()?.hidden).toBe(true);
    game.inSpawnPhase.mockReturnValue(false);
    hover.destroy();
    move();
    expect(panel()).toBeNull();
  });
});
