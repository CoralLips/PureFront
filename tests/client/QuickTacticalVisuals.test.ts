import { TileRef } from "@openfront/engine-api/game/GameMap";
import { Cell } from "@openfront/engine-api/game/GameTypes";
import { EventBus } from "@openfront/shared/EventBus";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueGroundOrder } from "../../src/client/GroundOrders";
import {
  QuickPlayTacticalOverlayController,
  QuickTacticalVisualEvent,
} from "../../src/client/hud/QuickTacticalVisuals";
import type { TransformHandler } from "../../src/client/TransformHandler";
import { SendAttackIntentEvent } from "../../src/client/Transport";
import * as Utils from "../../src/client/Utils";
import type { GameView, PlayerView } from "../../src/client/view";

function mockGame(quickPlay: boolean, myId = "p1"): GameView {
  return {
    quickPlay,
    myPlayer: () => ({ id: () => myId }) as unknown as PlayerView,
    x: (t: TileRef) => Number(t) % 100,
    y: (t: TileRef) => Math.floor(Number(t) / 100),
    isLand: () => true,
    isImpassable: () => false,
    owner: () => ({ id: () => "enemy" }),
    config: () => ({ isReplay: () => false }),
  } as unknown as GameView;
}

const mockTransform = {
  worldToScreenCoordinates: (c: Cell) => ({ x: c.x * 2, y: c.y * 2 }),
} as unknown as TransformHandler;

describe("QuickPlayTacticalOverlayController", () => {
  let eventBus: EventBus;
  const sample = {
    playerID: "p1",
    attackID: "attack",
    contactTile: 55 as TileRef,
    reason: "heavy_defense",
    state: "advancing",
    advancedTiles: 1,
    spentTroops: 300,
    returnedTroops: 0,
  } as const;

  beforeEach(() => {
    document.body.innerHTML = "";
    eventBus = new EventBus();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("mounts overlay canvas only in quickPlay and removes it on destroy", () => {
    const classic = new QuickPlayTacticalOverlayController(
      mockGame(false),
      eventBus,
      mockTransform,
    );
    classic.init();
    expect(document.querySelector("[data-quick-tactical-overlay]")).toBeNull();

    const quick = new QuickPlayTacticalOverlayController(
      mockGame(true),
      eventBus,
      mockTransform,
    );
    quick.init();
    expect(
      document.querySelector("[data-quick-tactical-overlay]"),
    ).not.toBeNull();

    quick.destroy();
    expect(document.querySelector("[data-quick-tactical-overlay]")).toBeNull();
  });

  it("records guard strokes and callouts from QuickTacticalVisualEvent", () => {
    const ctrl = new QuickPlayTacticalOverlayController(
      mockGame(true),
      eventBus,
      mockTransform,
    );
    ctrl.init();

    eventBus.emit(
      new QuickTacticalVisualEvent({
        kind: "guard_stroke",
        tile: 10 as TileRef,
        phase: "start",
        focusStrength: 100,
      }),
    );
    eventBus.emit(
      new QuickTacticalVisualEvent({
        kind: "guard_stroke",
        tile: 11 as TileRef,
        phase: "move",
        focusStrength: 50,
      }),
    );
    eventBus.emit(
      new QuickTacticalVisualEvent({
        kind: "guard_stroke",
        tile: 18 as TileRef,
        phase: "quick",
        focusStrength: 100,
      }),
    );
    eventBus.emit(
      new QuickTacticalVisualEvent({
        kind: "callout",
        tile: 25 as TileRef,
        tone: "danger",
        text: "Heavy defense",
      }),
    );

    const points = ctrl.getGuardPoints();
    expect(points).toHaveLength(3);
    expect(points[0].breakBefore).toBe(true);
    expect(points[1].breakBefore).toBe(false);
    expect(points[2].breakBefore).toBe(true);

    const quickCreatedAt = points[2].createdAt;
    expect(ctrl.getActiveQuickCharges(quickCreatedAt + 900)).toHaveLength(1);
    expect(ctrl.getActiveQuickCharges(quickCreatedAt + 1300)).toHaveLength(0);

    const callouts = ctrl.getActiveCallouts();
    expect(callouts).toHaveLength(1);
    expect(callouts[0].text).toBe("Heavy defense");
    ctrl.destroy();
  });

  it("filters telemetry to my own orders and retains the cut-off refund", () => {
    vi.spyOn(Utils, "translateText").mockImplementation((key, params) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    );
    const ctrl = new QuickPlayTacticalOverlayController(
      mockGame(true, "me"),
      eventBus,
      mockTransform,
    );
    ctrl.init();

    ctrl.ingestViewData(
      {
        quickDefenseAnchors: [
          {
            playerID: "me",
            tile: 42 as TileRef,
            kind: "guard",
            strength: 80,
            densityRatio: 2.3,
            phase: "holding",
            remainingTicks: 15,
          },
          {
            playerID: "other",
            tile: 99 as TileRef,
            kind: "rally",
            strength: 100,
            densityRatio: 3.1,
            phase: "gathering",
            remainingTicks: 20,
          },
        ],
        quickAttackFeedback: [
          {
            playerID: "me",
            attackID: "atk-1",
            contactTile: 55 as TileRef,
            state: "ended",
            reason: "cut_off",
            advancedTiles: 2,
            spentTroops: 300,
            returnedTroops: 1500,
          },
          {
            playerID: "other",
            attackID: "atk-2",
            contactTile: 77 as TileRef,
            state: "ended",
            reason: "cut_off",
            advancedTiles: 0,
            spentTroops: 0,
            returnedTroops: 0,
          },
        ],
      },
      1000,
    );

    expect(ctrl.getDefenseAnchors()).toHaveLength(1);
    expect(ctrl.getDefenseAnchors()[0].tile).toBe(42);
    expect(ctrl.getActiveCallouts(1000)).toHaveLength(1);
    expect(ctrl.getActiveCallouts(1000)[0].tone).toBe("danger");
    expect(ctrl.getActiveCallouts(1000)[0].text).toContain("150");

    ctrl.destroy();
  });

  it("silences exhaustion, ordinary movement, merges and stale battle reports", () => {
    const ctrl = new QuickPlayTacticalOverlayController(
      mockGame(true),
      eventBus,
      mockTransform,
    );
    ctrl.init();
    ctrl.ingestViewData(
      {
        quickAttackFeedback: [
          {
            ...sample,
            reason: "insufficient_troops",
            state: "ended",
            returnedTroops: 500,
          },
          { ...sample, reason: "insufficient_troops", state: "waiting" },
          { ...sample, reason: "completed", state: "ended" },
          { ...sample, reason: "merged" },
          { ...sample, reason: "advancing" },
          { ...sample, reason: "target_lost" },
          { ...sample, reason: "no_path" },
          { ...sample, reason: "heavy_defense", state: "ended" },
          { ...sample, reason: "breakthrough", advancedTiles: 0 },
          { ...sample, reason: "breakthrough", playerID: "enemy" },
        ],
      },
      0,
    );
    expect(ctrl.getActiveCallouts(0)).toHaveLength(0);
    ctrl.destroy();
  });

  it("drops bursts across attack IDs without queuing or repeating the same front", () => {
    vi.spyOn(Utils, "translateText").mockImplementation((key) => key);
    const ctrl = new QuickPlayTacticalOverlayController(
      mockGame(true),
      eventBus,
      mockTransform,
    );
    ctrl.init();
    const burst = Array.from({ length: 8 }, (_, i) => ({
      ...sample,
      attackID: "a" + i,
      contactTile: (50 + i) as TileRef,
    }));
    ctrl.ingestViewData({ quickAttackFeedback: burst }, 0);
    expect(ctrl.getActiveCallouts(0)).toMatchObject([
      { text: "quick_play.fb_heavy_defense", createdAt: 0 },
    ]);
    ctrl.ingestViewData(
      { quickAttackFeedback: [{ ...sample, contactTile: 90 as TileRef }] },
      1200,
    );
    expect(ctrl.getActiveCallouts(1300)).toHaveLength(0);
    ctrl.ingestViewData(
      {
        quickAttackFeedback: [
          { ...sample, attackID: "fresh", contactTile: 70 as TileRef },
        ],
      },
      3100,
    );
    expect(ctrl.getActiveCallouts(3100)).toHaveLength(0);
    ctrl.ingestViewData(
      { quickAttackFeedback: [{ ...sample, reason: "breakthrough" }] },
      3200,
    );
    expect(ctrl.getActiveCallouts(3200)).toMatchObject([
      { text: "quick_play.fb_breakthrough" },
    ]);
    ctrl.ingestViewData(
      { quickAttackFeedback: [{ ...sample, contactTile: 30 as TileRef }] },
      6199,
    );
    expect(ctrl.getActiveCallouts(6199)).toHaveLength(0);
    ctrl.ingestViewData(
      { quickAttackFeedback: [{ ...sample, contactTile: 6010 as TileRef }] },
      6200,
    );
    expect(ctrl.getActiveCallouts(6200)).toMatchObject([
      { text: "quick_play.fb_heavy_defense", tile: 6010 },
    ]);
    ctrl.destroy();
  });
});

describe("issueGroundOrder visual cue emission", () => {
  it("sends a real attack without drawing a reticle or rejection badge and keeps guard and rally cues", async () => {
    const quickBus = new EventBus();
    const orders: SendAttackIntentEvent[] = [];
    quickBus.on(SendAttackIntentEvent, (e) => orders.push(e));
    const events: QuickTacticalVisualEvent[] = [];
    quickBus.on(QuickTacticalVisualEvent, (e) => events.push(e));

    const renderer = {
      uiState: { attackRatio: 0.4, focusStrength: 100 },
    } as never;
    const me = {
      id: () => "me",
      isAlive: () => true,
      troops: () => 5000,
      actions: vi
        .fn()
        .mockResolvedValueOnce({ canAttack: true })
        .mockResolvedValueOnce({ canAttack: false }),
    } as unknown as PlayerView;

    // 1. Guard paint stroke on own land
    const ownGame = {
      ...mockGame(true, "me"),
      owner: () => ({ id: () => "me" }),
    } as unknown as GameView;
    issueGroundOrder(
      ownGame,
      renderer,
      quickBus,
      me,
      () => true,
      12 as TileRef,
      "start",
    );
    // 2. Rally tap on own land
    issueGroundOrder(
      ownGame,
      renderer,
      quickBus,
      me,
      () => true,
      13 as TileRef,
    );
    // 3. Valid attack order on rival land
    issueGroundOrder(
      mockGame(true, "me"),
      renderer,
      quickBus,
      me,
      () => true,
      14 as TileRef,
    );
    // 4. Rejected click on unreachable land
    issueGroundOrder(
      mockGame(true, "me"),
      renderer,
      quickBus,
      me,
      () => true,
      15 as TileRef,
    );

    await Promise.resolve();
    await Promise.resolve();

    expect(orders).toHaveLength(3);
    expect(orders[2]).toMatchObject({
      targetID: "enemy",
      troops: 2000,
      focusTile: 14,
      focusStrength: 100,
    });
    expect(events.map((e) => e.payload.kind)).toEqual([
      "guard_stroke",
      "rally_tap",
    ]);

    // Classic mode emits zero QuickTacticalVisualEvent cues.
    const classicBus = new EventBus();
    const classicEvents: QuickTacticalVisualEvent[] = [];
    classicBus.on(QuickTacticalVisualEvent, (e) => classicEvents.push(e));
    const classicMe = {
      id: () => "me",
      troops: () => 5000,
      actions: vi.fn().mockResolvedValue({ canAttack: true }),
    } as unknown as PlayerView;
    issueGroundOrder(
      mockGame(false, "me"),
      renderer,
      classicBus,
      classicMe,
      () => true,
      20 as TileRef,
    );
    await Promise.resolve();
    expect(classicEvents).toHaveLength(0);
  });
});
