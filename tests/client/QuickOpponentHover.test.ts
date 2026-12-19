import { EventBus } from "@openfront/shared/EventBus";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../../src/client/hud/layers/ControlPanel";
import type { ControlPanel } from "../../src/client/hud/layers/ControlPanel";
import { QuickOpponentHover } from "../../src/client/hud/QuickOpponentHover";
import type { TransformHandler } from "../../src/client/TransformHandler";
import type { UIState } from "../../src/client/UIState";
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
    isAlive: vi.fn(() => true),
    id: () => "rival",
    smallID: () => 2,
    displayName: () => "Echo",
    territoryColor: () => ({ toHex: () => "#6accbb" }),
    troops: vi.fn(() => 110_000),
    outgoingAttacks: () => attacks,
  };
  const me = {
    ...rival,
    smallID: () => 1,
    id: () => "west",
    displayName: () => "West",
  };
  const other = {
    ...rival,
    smallID: () => 3,
    displayName: () => "Willow",
    troops: () => 60_000,
  };
  const config = {
    maxTroops: vi.fn(() => 200_000),
    troopIncreaseRate: vi.fn(() => 45),
  };
  const game = {
    quickPlay: true,
    config: () => config,
    updatesSinceLastTick: () => null,
    myPlayer: () => me,
    inSpawnPhase: vi.fn(() => false),
    isValidCoord: (x: number) => x >= 0,
    ref: (x: number) => x,
    isLand: (t: number) => t !== 4,
    owner: vi.fn(
      (t: number) => [rival, me, other, { isPlayer: () => false }][t],
    ),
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
    config,
  };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("Quick match opponent hover", () => {
  it("keeps the opponent's total without inferring a deployed share from local Flow data", () => {
    const { hover, game, move, attacks, content, panel } = fixture();
    attacks.length = 0;
    Object.assign(game, {
      quickArmy: () => ({
        free: 600_000,
        guard: 0,
        attacking: 400_000,
        singleBank: true,
      }),
    });
    move();
    expect(content()).toContain("Echo");
    expect(content()).toContain("11.0K");
    expect(content()).toContain("20.0K");
    expect(content()).not.toContain("quick_play.hover_away");
    expect(content()).not.toContain("%");
    expect(panel()?.querySelector("[data-flow-committed-bar]")).toBeNull();
    hover.destroy();
  });

  it("omits a zero share for spectators without deployment data", () => {
    const { hover, game, move, attacks, content } = fixture();
    attacks.length = 0;
    Object.assign(game, { myPlayer: () => null });
    move();
    expect(content()).toContain("11.0K");
    expect(content()).not.toContain("quick_play.hover_away");
    hover.destroy();
  });

  it("renders the same bar as the local controls with the true deployed share", async () => {
    const { hover, move, panel, content, rival, game, config } = fixture();
    rival.troops.mockReturnValue(100_000);
    expect(move().defaultPrevented).toBe(false);
    expect(panel()?.style.pointerEvents).toBe("none");
    expect(content()).toContain("Echo");
    expect(content()).toContain("10.0K");
    expect(content()).toContain("20.0K");
    expect(content()).toContain("+45/s");
    expect(content()).toContain("34%");
    expect(content()).not.toContain("Willow");
    expect(content()).not.toContain("1.20K");
    expect(config.troopIncreaseRate).toHaveBeenCalledWith(rival);
    move(0, 101);
    expect(rival.troops).toHaveBeenCalledTimes(1);

    const mine = document.createElement("control-panel") as ControlPanel;
    mine.game = game as unknown as GameView;
    mine.uiState = { attackRatio: 0.2 } as UIState;
    mine.eventBus = new EventBus();
    document.body.append(mine);
    mine.init();
    mine.tick();
    await mine.updateComplete;
    const top = panel()!.querySelector("[data-troop-bar]")!;
    const bottom = mine.querySelector("[data-troop-bar]")!;
    expect(top.outerHTML).toEqual(bottom.outerHTML);
    expect(
      top.querySelector<HTMLElement>(".bg-malibu-blue")!.style.transform,
    ).toBe("scaleX(0.5)");
    const fill =
      top.querySelector<HTMLElement>(".bg-aquarius")!.style.transform;
    expect(fill).toBe("translateX(50%) scaleX(0.26)");
    hover.destroy();
  });

  it("updates in place, includes deployed troops without listing orders, and resets on owner change", () => {
    const { hover, game, move, panel, content, attacks, rival, other, config } =
      fixture();
    move();
    const first = panel()!.querySelector("[data-troop-bar]");
    rival.troops.mockReturnValue(90_000);
    config.troopIncreaseRate.mockReturnValue(26);
    attacks.splice(
      0,
      attacks.length,
      { targetID: 0, troops: 5_000, retreating: false },
      { targetID: 1, troops: 7_000, retreating: true },
    );
    hover.tick();
    expect(content()).toContain("9.00K");
    expect(content()).toContain("+26/s");
    expect(content()).toContain("12%");
    expect(content()).not.toContain("help_modal.ui_wilderness");
    expect(content()).not.toContain("events_display.retreating");
    expect(panel()!.querySelector(".text-orange-400")).not.toBeNull();
    expect(panel()!.querySelector("[data-troop-bar]")).toBe(first);
    attacks.length = 0;
    config.troopIncreaseRate.mockReturnValue(10);
    game.owner.mockReturnValue(other);
    hover.tick();
    expect(content()).toContain("Willow");
    expect(content()).toContain("6.00K");
    expect(content()).not.toContain("Echo");
    expect(content()).toContain("0%");
    expect(panel()!.querySelector("[data-troop-bar]")).not.toBe(first);
    expect(panel()!.querySelector(".text-orange-400")).toBeNull();
    expect(panel()?.hidden).toBe(false);
    hover.destroy();
  });

  it("clears a lost or eliminated opponent and picks up a new owner without mouse movement", () => {
    const { hover, game, move, panel, content, rival, other } = fixture();
    move();
    rival.isAlive.mockReturnValue(false);
    hover.tick();
    expect(panel()?.hidden).toBe(true);
    game.owner.mockReturnValue(other);
    other.isAlive.mockReturnValue(true);
    hover.tick();
    expect(panel()?.hidden).toBe(false);
    expect(content()).toContain("Willow");
    expect(content()).not.toContain("Echo");
    hover.destroy();
  });

  it("clips deployed width to remaining capacity and handles zero troops", () => {
    const { hover, attacks, move, content, config, panel, rival } = fixture();
    config.maxTroops.mockReturnValue(125_000);
    move();
    expect(content()).toContain("32%");
    expect(
      panel()!.querySelector<HTMLElement>(".bg-aquarius")!.style.transform,
    ).toBe("translateX(88%) scaleX(0.12)");
    config.maxTroops.mockReturnValue(0);
    rival.troops.mockReturnValue(0);
    attacks.length = 0;
    hover.tick();
    expect(content()).toContain("0%");
    expect(panel()!.innerHTML).not.toMatch(/NaN|Infinity/);
    hover.destroy();
  });

  it("stays centered at the top and lets clicks pass through", () => {
    const { hover, input, move, panel, transform } = fixture();
    transform.screenToWorldCoordinates.mockReturnValue({ x: 0, y: 0 });
    move(1, 1);
    expect(panel()?.classList.contains("left-1/2")).toBe(true);
    expect(panel()?.classList.contains("-translate-x-1/2")).toBe(true);
    const style = panel()?.style.cssText;
    move(window.innerWidth - 1, window.innerHeight - 1);
    expect(panel()?.style.cssText).toBe(style);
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
