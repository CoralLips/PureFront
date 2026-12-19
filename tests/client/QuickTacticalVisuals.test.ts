import { TileRef } from "@openfront/engine-api/game/GameMap";
import {
  Cell,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import {
  GameUpdateType,
  type GameUpdateViewData,
  type QuickFrontVisual,
} from "@openfront/engine-api/game/GameUpdates";
import { EventBus } from "@openfront/shared/EventBus";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClientGameRunner } from "../../src/client/ClientGameRunner";
import { issueGroundOrder } from "../../src/client/GroundOrders";
import {
  QuickPlayTacticalOverlayController,
  QuickTacticalVisualEvent,
} from "../../src/client/hud/QuickTacticalVisuals";
import { VIEW_DATA_ROUTING } from "../../src/client/replay/codec/FrameNormalizer";
import type { TransformHandler } from "../../src/client/TransformHandler";
import { SendAttackIntentEvent } from "../../src/client/Transport";
import * as Utils from "../../src/client/Utils";
import type { PlayerView } from "../../src/client/view";
import { GameView } from "../../src/client/view/GameView";
import { playerInfo, setup } from "../util/Setup";
import { UseRealAttackLogic } from "../util/TestConfig";
import {
  makeEmptyGu,
  makePlayerUpdate,
  stubConfig,
  stubTerrainMap,
  stubWorker,
} from "../util/viewStubs";

vi.mock("../../src/client/hud/GameRenderer", () => ({
  createRenderer: vi.fn(),
}));

function mockGame(quickPlay: boolean, myId = "p1"): GameView {
  return {
    quickPlay,
    isSpectator: () => false,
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

describe("resolved quick-play fronts", () => {
  async function battle(ratio = 1, wilderness = false) {
    const g = await setup(
      "big_plains",
      { customAllianceDuration: 0, disabledUnits: Object.values(UnitType) },
      ["West", "East", "Observer"].map((id) =>
        playerInfo(id, PlayerType.Human),
      ),
      undefined,
      UseRealAttackLogic,
    );
    g.config().quickPlay = true;
    g.config().flowV2 = true;
    g.config().troopIncreaseRate = () => 0;
    const west = g.player("West");
    const east = g.player("East");
    const observer = g.player("Observer");
    g.forEachTile((t) => {
      if (!g.y(t)) observer.conquer(t);
      else if (g.x(t) < 100) west.conquer(t);
      else if (!wilderness) east.conquer(t);
    });
    west.setTroops(200_000 * ratio);
    if (!wilderness) east.setTroops(200_000);
    const tick = () => g.executeNextTick();
    tick();
    return { g, flow: g.flowV2!, west, east, observer, tick };
  }

  it("shows a 1:1 zero-flip clash to both sides, once per sector, never to a bystander", async () => {
    const { g, flow, west, east, observer, tick } = await battle();
    for (const [a, b] of [
      [west, east],
      [east, west],
    ]) {
      flow.issuePush(a, b.smallID(), a.troops());
    }
    for (let i = 0; i < 3; i++) {
      const before = west.troops();
      tick();
      expect(east.troops()).toBe(west.troops());
      expect(west.troops()).toBeLessThan(before);
      for (let y = 1; y < g.height(); y++) {
        expect(g.owner(g.ref(99, y))).toBe(west);
        expect(g.owner(g.ref(100, y))).toBe(east);
      }
      const fronts = flow.frontVisuals(west);
      expect(fronts).toHaveLength(6);
      expect(new Set(fronts.map((f) => g.y(f.to))).size).toBe(6);
      for (const f of fronts) {
        expect(f.kind).toBe("clash");
        expect(f.intensity).toBeGreaterThan(0);
        expect(f.intensity).toBeLessThanOrEqual(1);
        expect(g.owner(f.from)).toBe(west);
        expect(g.owner(f.to)).toBe(east);
      }
      expect(flow.frontVisuals(east).map((f) => f.to)).toEqual(
        fronts.map((f) => f.from),
      );
      expect(flow.frontVisuals(observer)).toEqual([]);
    }
    for (const p of [west, east]) flow.cancelPush(p, flow.pushOrders(p)[0].id);
    tick();
    expect(flow.frontVisuals(west)).toEqual([]);
  });

  it("shows a hold only when an occupied reserve takes casualties and keeps the contact", async () => {
    const { g, flow, west, east, tick } = await battle();
    const hold = flow.issueHold(east, g.ref(102, 100), 140_000, 100, "quick")!;
    for (let i = 0; i < 10; i++) tick();
    expect(flow.frontVisuals(east)).toEqual([]);
    const before = hold.reserve;
    flow.issuePush(west, east.smallID(), 20_000, g.ref(131, 100), 100);
    tick();
    expect(hold.reserve).toBeLessThan(before);
    const cue = flow.frontVisuals(east).find((f) => f.kind === "hold")!;
    expect(cue.attacking).toBe(false);
    expect(hold.tiles.has(cue.to)).toBe(true);
    expect(g.owner(cue.to)).toBe(east);
    expect(flow.frontVisuals(west)).toContainEqual({ ...cue, attacking: true });
  });

  it("requires a second paid forward step on a 5:1 push", async () => {
    const { g, flow, west, east, tick } = await battle(5);
    flow.issuePush(west, east.smallID(), west.troops());
    tick();
    expect(g.owner(g.ref(100, 100))).toBe(west);
    expect(flow.frontVisuals(west).some((f) => f.kind === "breakthrough")).toBe(
      false,
    );
    tick();
    const cue = flow.frontVisuals(west).find((f) => f.kind === "breakthrough")!;
    expect(cue.attacking).toBe(true);
    expect(g.x(cue.to)).toBeGreaterThanOrEqual(101);
    expect(cue.to - cue.from).toBe(1);
    expect(g.owner(cue.to)).toBe(west);
    expect(flow.frontVisuals(east)).toContainEqual({
      ...cue,
      attacking: false,
    });
  });

  it("never announces wilderness expansion, even across successive waves", async () => {
    const { flow, west, tick } = await battle(5, true);
    const before = west.numTilesOwned();
    flow.issuePush(west, 0, west.troops());
    for (let i = 0; i < 4; i++) {
      tick();
      expect(flow.frontVisuals(west)).toEqual([]);
    }
    expect(west.numTilesOwned()).toBeGreaterThan(before);
  });
});

describe("quick-play combat fronts", () => {
  const clash: QuickFrontVisual = {
    from: 2020,
    to: 2021,
    kind: "clash",
    intensity: 0.5,
    attacking: true,
  };

  function setupOverlay(game = mockGame(true), transform = mockTransform) {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) =>
      frames.push(cb),
    );
    const cancel = vi.spyOn(globalThis, "cancelAnimationFrame");
    const bus = new EventBus();
    const ctrl = new QuickPlayTacticalOverlayController(game, bus, transform);
    ctrl.init();
    const canvas = document.querySelector<HTMLCanvasElement>(
      "[data-quick-tactical-overlay]",
    )!;
    const ctx = canvas.getContext("2d")!;
    const strokes: { color: string; alpha: number; width: number }[] = [];
    vi.spyOn(ctx, "stroke").mockImplementation(() => {
      strokes.push({
        color: String(ctx.strokeStyle),
        alpha: ctx.globalAlpha,
        width: ctx.lineWidth,
      });
    });
    function frame(time: number) {
      now.mockReturnValue(time);
      expect(frames).toHaveLength(1);
      frames.shift()!(time);
    }
    return { ctrl, bus, ctx, strokes, frame, frames, cancel };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("routes the worker's first local contact through GameView to the live canvas only", () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const worker = stubWorker();
    const game = new GameView(
      worker,
      stubConfig({ isReplay: () => false }),
      stubTerrainMap(100, 100),
      "client-a",
      "tester",
      null,
      "quick",
      [],
      false,
      true,
    );
    const { ctrl, bus, strokes, frame, frames } = setupOverlay(game);
    let update!: (gu: GameUpdateViewData) => void;
    worker.start = (cb) => {
      update = cb;
    };
    worker.cleanup = vi.fn();
    const runner = new ClientGameRunner(
      { gameStartInfo: {} } as never,
      "client-a",
      bus,
      {
        initialize: vi.fn(),
        tick: vi.fn(),
        quickTacticalOverlay: ctrl,
      } as never,
      { initialize: vi.fn(), destroy: vi.fn() } as never,
      {
        turnComplete: vi.fn(),
        updateCallback: vi.fn(),
        rejoinGame: vi.fn(),
        leaveGame: vi.fn(),
      } as never,
      worker,
      game,
      { playBackgroundMusic: vi.fn(), dispose: vi.fn() } as never,
      {} as never,
    );
    runner.start();
    expect(game.myPlayer()).toBeNull();
    const gu = makeEmptyGu(1, { quickFronts: [clash] });
    gu.updates[GameUpdateType.Player].push(makePlayerUpdate());
    update(gu);
    expect(game.myPlayer()?.id()).toBe("player-a");
    frame(100);
    expect(strokes).toHaveLength(2);
    expect(VIEW_DATA_ROUTING.quickFronts).toBe("dropped");
    expect(game.frameData()).not.toHaveProperty("quickFronts");
    const eliminated = makeEmptyGu(2, { quickFronts: [] });
    eliminated.updates[GameUpdateType.Player].push(
      makePlayerUpdate({ isAlive: false }),
    );
    update(eliminated);
    expect(game.isSpectator()).toBe(true);
    frame(110);
    expect(strokes).toHaveLength(2);
    expect(frames).toHaveLength(0);
    runner.stop();
    ctrl.destroy();
  });

  it("compresses opposing bars on a 600ms clock across worker ticks and flashes at contact", () => {
    const { ctrl, ctx, frame, frames, strokes } = setupOverlay();
    const flashes: number[] = [];
    vi.spyOn(ctx, "fill").mockImplementation(() => {
      flashes.push(ctx.globalAlpha);
    });
    const moves = vi.spyOn(ctx, "moveTo");
    ctrl.ingestViewData({ quickFronts: [] });
    expect(frames).toHaveLength(0);
    ctrl.ingestViewData({ quickFronts: [clash] });
    frame(0);
    ctrl.ingestViewData({ quickFronts: [clash] }, 200);
    frame(300);
    const [left, right, pressedLeft, pressedRight] = moves.mock.calls;
    expect(left[0]).toBeLessThan(pressedLeft[0]);
    expect(right[0]).toBeGreaterThan(pressedRight[0]);
    expect(strokes[0].color).not.toBe(strokes[1].color);
    expect(strokes[2].alpha).toBeGreaterThan(strokes[0].alpha);
    expect(flashes).toEqual([0, 1]);
    frame(600);
    expect(ctx.clearRect).toHaveBeenCalledTimes(3);
    expect(frames).toHaveLength(0);
    ctrl.destroy();
  });

  it("lights a defender-side amber arc, then sweeps a fading cyan edge in attack direction", () => {
    const { ctrl, ctx, frame, frames, strokes } = setupOverlay();
    const arc = vi.spyOn(ctx, "arc");
    const moves = vi.spyOn(ctx, "moveTo");
    const rotate = vi.spyOn(ctx, "rotate");
    const incoming = { ...clash, to: 2120, attacking: false };
    ctrl.ingestViewData({ quickFronts: [{ ...incoming, kind: "hold" }] });
    frame(175);
    expect(rotate).toHaveBeenCalledWith(Math.PI / 2);
    const [center, , radius] = arc.mock.calls[0];
    expect(center - radius).toBeGreaterThan(0);
    expect(strokes[0]).toMatchObject({ color: "#ffc34f", alpha: 1 });
    frame(350);
    expect(frames).toHaveLength(0);
    ctrl.ingestViewData({
      quickFronts: [{ ...incoming, kind: "breakthrough" }],
    });
    frame(400);
    frame(600);
    expect(moves.mock.calls[0][0]).toBeLessThan(0);
    expect(moves.mock.calls[1][0]).toBeGreaterThan(0);
    expect(strokes[1].color).toBe("#c3faff");
    expect(strokes[2].alpha).toBeLessThan(strokes[1].alpha);
    frame(650);
    expect(frames).toHaveLength(0);
    ctrl.destroy();
  });

  it("merges nearby samples, caps pulses at six and culls them when the camera moves", () => {
    let scale = 2;
    const transform = {
      worldToScreenCoordinates: (c: Cell) => ({
        x: c.x * scale,
        y: c.y * scale,
      }),
    } as TransformHandler;
    const { ctrl, frame, frames, strokes, cancel } = setupOverlay(
      mockGame(true),
      transform,
    );
    const quickFronts = Array.from({ length: 8 }, (_, i) => ({
      ...clash,
      from: 2000 + i * 14,
      to: 2001 + i * 14,
      intensity: 0.1 * i,
    }));
    ctrl.ingestViewData({
      quickFronts: [
        ...quickFronts,
        { ...clash, intensity: 1, from: 2097, to: 2098 },
      ],
    });
    frame(10);
    expect(strokes).toHaveLength(12);
    expect(strokes[0].width).toBe(2.5);
    expect(strokes[2].width).toBeCloseTo(2.1);
    scale = 0.2;
    frame(15);
    expect(strokes).toHaveLength(14);
    scale = 1000;
    frame(20);
    expect(strokes).toHaveLength(14);
    expect(frames).toHaveLength(0);
    ctrl.ingestViewData({ quickFronts: [clash] }, 800);
    expect(frames).toHaveLength(0);
    scale = 2;
    ctrl.ingestViewData({ quickFronts: [clash] }, 900);
    ctrl.destroy();
    expect(cancel).toHaveBeenCalledOnce();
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
