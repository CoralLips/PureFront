import { TileRef } from "@openfront/engine-api/game/GameMap";
import { UnitType } from "@openfront/engine-api/game/GameTypes";
import { EventBus } from "@openfront/shared/EventBus";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ClientGameRunner's left-click handling: spawn intents during the spawn
// phase, the lazy myPlayer lookup, attack intents, and the auto-boat
// distance limit. Heavy renderer/audio/worker modules are mocked at import.

vi.mock("../../src/client/ClientEnv", () => ({
  ClientEnv: { gitCommit: () => "test-commit" },
}));
vi.mock("../../src/client/Auth", () => ({
  getPlayToken: async () => "8f1d2c3e-4b5a-4c6d-8e7f-90a1b2c3d4e5",
}));
vi.mock("../../src/client/LocalServer", () => ({
  LocalServer: class {},
}));
vi.mock("../../src/client/InGameModal", () => ({
  showInGameAlert: vi.fn(async () => {}),
  showInGameConfirm: vi.fn(async () => false),
}));
vi.mock("../../src/client/Utils", () => ({
  translateText: (key: string) => key,
  reloadForUpdate: vi.fn(),
  createCanvas: () => document.createElement("canvas"),
  homeHref: () => "/",
}));
vi.mock("../../src/client/TerrainMapFileLoader", () => ({
  terrainMapFileLoader: {},
  loadCachedTerrainMap: vi.fn(async () => ({}) as never),
}));
vi.mock("../../src/client/hud/GameRenderer", () => ({
  createRenderer: vi.fn(),
}));
vi.mock("../../src/client/hud/layers/lib/GoldRateTracker", () => ({
  goldRateTracker: { resetAll: vi.fn() },
}));
vi.mock("../../src/client/theme/ThemeProvider", () => ({
  themeProvider: { reset: vi.fn() },
}));
vi.mock("../../src/client/sound/SoundManager", () => ({
  SoundManager: class {},
}));
vi.mock("../../src/client/render/gl", () => ({
  GLUnavailableError: class extends Error {},
  MapRenderer: class {},
  applyGraphicsOverrides: vi.fn(),
  createRenderSettings: vi.fn(() => ({})),
  deepAssign: vi.fn(),
  preloadAtlasData: vi.fn(async () => {}),
  renderDpr: () => 1,
  showGLGate: vi.fn(),
  trackGLInit: vi.fn(),
}));
vi.mock("../../src/client/WebGLFrameBuilder", () => ({
  WebGLFrameBuilder: class {},
}));
vi.mock("../../src/client/controllers/MapLayerController", () => ({
  MapLayerController: class {},
}));
vi.mock("../../src/client/view", () => ({
  GameView: class {},
  PlayerView: class {},
}));
vi.mock("../../src/client/WorkerClient", () => ({
  WorkerClient: class {},
}));

import {
  ClientGameRunner,
  LobbyConfig,
} from "../../src/client/ClientGameRunner";
import {
  AutoUpgradeEvent,
  DoBoatAttackEvent,
  DoGroundAttackEvent,
  DoRequestAllianceEvent,
  DoTargetPlayerEvent,
  DragEvent,
  InputHandler,
  MouseMoveEvent,
  MouseUpEvent,
} from "../../src/client/InputHandler";
import type { QuickGuardMap } from "../../src/client/QuickGuardStroke";
import {
  PauseGameIntentEvent,
  SendAllianceRequestIntentEvent,
  SendAttackIntentEvent,
  SendBoatAttackIntentEvent,
  SendSpawnIntentEvent,
  SendTargetPlayerIntentEvent,
} from "../../src/client/Transport";

const TILE = 77 as TileRef;
const CLICK = { x: 10, y: 20 };

// Use the actual input handler and a 1:1 coordinate transform for DOM gestures.
function makeRunner(overrides: {
  quickPlay?: boolean;
  canvas?: HTMLCanvasElement;
  isLocal?: boolean;
  replay?: boolean;
  inSpawnPhase?: boolean;
  hasOwner?: boolean;
  playerByClientID?: () => unknown;
  actions?: Record<string, unknown>;
  boatDistSquared?: number;
}) {
  const eventBus = new EventBus();
  const myPlayer = {
    id: () => "me",
    smallID: () => 2,
    isAlive: () => true,
    actions: vi.fn(async () => overrides.actions ?? {}),
    buildables: vi.fn(async () => []),
    troops: () => 100,
  };
  const gameView = {
    quickPlay: overrides.quickPlay ?? false,
    config: () => ({
      isRandomSpawn: () => false,
      isReplay: () => overrides.replay ?? false,
    }),
    inSpawnPhase: () => overrides.inSpawnPhase ?? false,
    myPlayer: (): typeof myPlayer | null => null,
    isValidCoord: () => true,
    ref: (x: number) => (overrides.canvas ? (x as TileRef) : TILE),
    isLand: () => true,
    isImpassable: () => false,
    ownerID: () => 0,
    hasOwner: () => overrides.hasOwner ?? false,
    owner: () => ({
      id: (): string | null => (overrides.hasOwner ? "enemy1" : null),
    }),
    playerByClientID: vi.fn(overrides.playerByClientID ?? (() => myPlayer)),
    euclideanDistSquared: () => overrides.boatDistSquared ?? 0,
  };
  const input = {
    initialize: vi.fn(),
    destroy: vi.fn(),
    setQuickPaused: vi.fn(),
  };
  const uiState = {
    attackRatio: 0.5,
    focusStrength: 15,
    ghostStructure: null,
    rocketDirectionUp: true,
    upgradeMultiplier: 1,
  };
  const runner = new ClientGameRunner(
    { gameID: "game1234" } as LobbyConfig,
    "c0000001",
    eventBus,
    {
      initialize: vi.fn(),
      tick: vi.fn(),
      uiState,
      transformHandler: {
        screenToWorldCoordinates: vi.fn((x: number, y: number) =>
          overrides.canvas ? { x, y } : { x: 1, y: 2 },
        ),
      },
    } as never,
    overrides.canvas
      ? new InputHandler(gameView as never, uiState, overrides.canvas, eventBus)
      : (input as never),
    {
      updateCallback: vi.fn(),
      rejoinGame: vi.fn(),
      leaveGame: vi.fn(),
      isLocal: overrides.isLocal ?? true,
    } as never,
    { start: vi.fn(), sendTurn: vi.fn(), cleanup: vi.fn() } as never,
    gameView as never,
    { playBackgroundMusic: vi.fn(), dispose: vi.fn() } as never,
    { goToPlayer: () => false } as never,
  );
  runner.start();
  return { runner, eventBus, gameView, myPlayer, input, uiState };
}

const flushPromises = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("left click", () => {
  it("emits a spawn intent when clicking unowned land during the spawn phase", () => {
    const { eventBus } = makeRunner({ inSpawnPhase: true });
    const spawns: SendSpawnIntentEvent[] = [];
    eventBus.on(SendSpawnIntentEvent, (e) => spawns.push(e));

    eventBus.emit(new MouseUpEvent(CLICK.x, CLICK.y));

    expect(spawns).toHaveLength(1);
    expect(spawns[0].tile).toBe(TILE);
  });

  it("lazily resolves myPlayer by clientID and emits an attack intent", async () => {
    const { eventBus, gameView } = makeRunner({
      hasOwner: true,
      actions: { canAttack: true, buildableUnits: [] },
    });
    const attacks: SendAttackIntentEvent[] = [];
    eventBus.on(SendAttackIntentEvent, (e) => attacks.push(e));

    eventBus.emit(new MouseUpEvent(CLICK.x, CLICK.y));
    await flushPromises();

    expect(gameView.playerByClientID).toHaveBeenCalledWith("c0000001");
    expect(attacks).toHaveLength(1);
    expect(attacks[0].targetID).toBe("enemy1");
    expect(attacks[0].troops).toBe(50); // 100 troops * 0.5 attack ratio
  });

  it("does nothing when the player is not in the view yet", async () => {
    const { eventBus, gameView } = makeRunner({
      hasOwner: true,
      playerByClientID: () => null,
    });
    const attacks: SendAttackIntentEvent[] = [];
    eventBus.on(SendAttackIntentEvent, (e) => attacks.push(e));
    const boats: SendBoatAttackIntentEvent[] = [];
    eventBus.on(SendBoatAttackIntentEvent, (e) => boats.push(e));

    eventBus.emit(new MouseUpEvent(CLICK.x, CLICK.y));
    await flushPromises();

    // The lazy-lookup branch was reached and returned early: no intent of
    // either kind went out.
    expect(gameView.playerByClientID).toHaveBeenCalledWith("c0000001");
    expect(attacks).toHaveLength(0);
    expect(boats).toHaveLength(0);
  });
});

describe("quick play", () => {
  it("keeps repeated clicks, map drags, and single-click own-land rallies distinct from pointer to order", async () => {
    vi.useFakeTimers();
    const canvas = document.createElement("canvas");
    const { runner, eventBus, gameView, myPlayer, uiState } = makeRunner({
      quickPlay: true,
      canvas,
      hasOwner: true,
      actions: { canAttack: true },
    });
    const orders: SendAttackIntentEvent[] = [];
    const drag = vi.fn();
    eventBus.on(SendAttackIntentEvent, (order) => orders.push(order));
    eventBus.on(DragEvent, drag);
    function pointer(
      type: "pointerdown" | "pointermove" | "pointerup",
      x: number,
    ) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, {
        button: type === "pointermove" ? -1 : 0,
        buttons: type === "pointerup" ? 0 : 1,
        pointerType: "mouse",
        pointerId: 1,
        x,
        clientX: x,
        y: 20,
        clientY: 20,
      });
      (type === "pointerdown" ? canvas : window).dispatchEvent(event);
    }
    try {
      uiState.focusStrength = 0;
      pointer("pointerdown", 118);
      pointer("pointermove", 120);
      pointer("pointerup", 120);
      uiState.focusStrength = 100;
      pointer("pointerdown", 120);
      pointer("pointermove", 121);
      pointer("pointerup", 121);
      canvas.dispatchEvent(new MouseEvent("dblclick", { detail: 2 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(drag).not.toHaveBeenCalled();
      expect(orders).toEqual([
        new SendAttackIntentEvent("enemy1", 50, 120 as TileRef, 0),
        new SendAttackIntentEvent("enemy1", 50, 121 as TileRef, 100),
      ]);
      gameView.myPlayer = () => myPlayer;
      gameView.owner = () => myPlayer;
      gameView.ownerID = () => myPlayer.smallID();
      pointer("pointerdown", 20);
      vi.advanceTimersByTime(399);
      pointer("pointermove", 30);
      vi.advanceTimersByTime(101);
      pointer("pointerup", 30);
      expect(drag).toHaveBeenCalledOnce();
      expect(orders).toHaveLength(2);

      // Holding and dragging on own land still pans the map cleanly (no long-press guard ring).
      pointer("pointerdown", 40);
      vi.advanceTimersByTime(400);
      pointer("pointermove", 62);
      vi.advanceTimersByTime(100);
      pointer("pointerup", 73);
      vi.advanceTimersByTime(500);
      expect(drag).toHaveBeenCalledTimes(2);
      expect(orders).toHaveLength(2);

      // Clean click on own land dispatches a rally immediately.
      pointer("pointerdown", 40);
      pointer("pointerup", 40);
      await vi.advanceTimersByTimeAsync(0);
      expect(orders.slice(2)).toEqual([
        new SendAttackIntentEvent("me", 50, 40 as TileRef, 100),
      ]);
    } finally {
      runner.stop();
      vi.useRealTimers();
    }
  });

  it("arms the brush only for a live local player on owned passable land", () => {
    const { runner, eventBus, gameView, myPlayer, input, uiState } = makeRunner(
      {
        quickPlay: true,
        hasOwner: true,
      },
    );
    const map = input.initialize.mock.calls[0][0] as QuickGuardMap;
    const hit = () => map.tileAt(CLICK.x, CLICK.y);
    expect(hit()).toBeNull();
    gameView.myPlayer = () => myPlayer;
    expect(hit()).toBeNull();
    gameView.ownerID = () => 3;
    expect(hit()).toBeNull();
    gameView.ownerID = () => myPlayer.smallID();
    gameView.owner = () => myPlayer;
    expect(hit()).toBe(TILE);
    gameView.inSpawnPhase = () => true;
    expect(hit()).toBeNull();
    gameView.inSpawnPhase = () => false;
    gameView.isLand = () => false;
    expect(hit()).toBeNull();
    gameView.isLand = () => true;
    gameView.isImpassable = () => true;
    expect(hit()).toBeNull();
    gameView.isImpassable = () => false;
    gameView.isValidCoord = () => false;
    expect(hit()).toBeNull();
    gameView.isValidCoord = () => true;
    myPlayer.isAlive = () => false;
    expect(hit()).toBeNull();
    myPlayer.isAlive = () => true;

    const orders: SendAttackIntentEvent[] = [];
    eventBus.on(SendAttackIntentEvent, (event) => orders.push(event));
    map.paint(TILE, "start");
    uiState.focusStrength = 0;
    uiState.attackRatio = 0.25;
    map.paint(TILE, "move");
    gameView.owner = () => ({ id: () => "enemy" });
    map.paint(TILE, "resume");
    expect(orders).toEqual([
      new SendAttackIntentEvent("me", 50, TILE, 15, "start"),
      new SendAttackIntentEvent("me", 25, TILE, 0, "move"),
    ]);
    expect(myPlayer.actions).not.toHaveBeenCalled();
    eventBus.emit(new PauseGameIntentEvent(true));
    expect(input.setQuickPaused).toHaveBeenCalledExactlyOnceWith(true);
    runner.stop();
    eventBus.emit(new PauseGameIntentEvent(false));
    expect(input.setQuickPaused).toHaveBeenCalledOnce();
    expect(hit()).toBeNull();
  });

  it.each([
    { quickPlay: false },
    { quickPlay: true, isLocal: false },
    { quickPlay: true, replay: true },
  ])("leaves the guard brush disabled in %o", (settings) => {
    const { input, runner } = makeRunner(settings);
    expect(input.initialize).toHaveBeenCalledExactlyOnceWith();
    runner.stop();
  });

  it("rallies immediately on owned land using the current troops and focus", async () => {
    const { eventBus, gameView, myPlayer, uiState } = makeRunner({
      quickPlay: true,
      hasOwner: true,
      actions: { canAttack: false },
    });
    gameView.owner = () => myPlayer;
    const attacks: SendAttackIntentEvent[] = [];
    eventBus.on(SendAttackIntentEvent, (event) => attacks.push(event));

    uiState.focusStrength = 0;
    eventBus.emit(new MouseUpEvent(CLICK.x, CLICK.y));
    expect(attacks).toEqual([new SendAttackIntentEvent("me", 50, TILE, 0)]);

    myPlayer.troops = () => 240;
    uiState.attackRatio = 0.25;
    uiState.focusStrength = 100;
    eventBus.emit(new MouseUpEvent(CLICK.x, CLICK.y));
    await flushPromises();
    expect(myPlayer.actions).not.toHaveBeenCalled();
    expect(attacks).toEqual([
      new SendAttackIntentEvent("me", 50, TILE, 0),
      new SendAttackIntentEvent("me", 60, TILE, 100),
    ]);
  });

  it("skips rallies on spawn, water, elimination and replay", () => {
    const { eventBus, gameView, myPlayer } = makeRunner({
      quickPlay: true,
      hasOwner: true,
      inSpawnPhase: true,
    });
    gameView.owner = () => myPlayer;
    const order = vi.fn();
    eventBus.on(SendAttackIntentEvent, order);
    eventBus.on(SendSpawnIntentEvent, order);
    const click = () => eventBus.emit(new MouseUpEvent(CLICK.x, CLICK.y));
    click();
    gameView.inSpawnPhase = () => false;
    gameView.isLand = () => false;
    click();
    gameView.isLand = () => true;
    myPlayer.isAlive = () => false;
    click();
    myPlayer.isAlive = () => true;
    gameView.config = () => ({
      isRandomSpawn: () => false,
      isReplay: () => true,
    });
    click();
    expect(order).not.toHaveBeenCalled();
    expect(myPlayer.actions).not.toHaveBeenCalled();
  });

  it("keeps classic self-clicks on the normal action checks", async () => {
    const { eventBus, gameView, myPlayer } = makeRunner({
      hasOwner: true,
      actions: { canAttack: false, buildableUnits: [] },
    });
    gameView.owner = () => myPlayer;
    const order = vi.fn();
    eventBus.on(SendAttackIntentEvent, order);
    eventBus.emit(new MouseUpEvent(CLICK.x, CLICK.y));
    await flushPromises();
    expect(myPlayer.actions).toHaveBeenCalledWith(TILE, [
      UnitType.TransportShip,
    ]);
    expect(order).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "captures troop ratio and focus independently at click time (has owner: %s)",
    async (hasOwner) => {
      const { eventBus, myPlayer, uiState } = makeRunner({
        quickPlay: true,
        hasOwner,
        actions: { canAttack: true },
      });
      const attacks: SendAttackIntentEvent[] = [];
      eventBus.on(SendAttackIntentEvent, (event) => attacks.push(event));

      eventBus.emit(new MouseUpEvent(CLICK.x, CLICK.y));
      uiState.attackRatio = 0.75;
      uiState.focusStrength = 100;
      await flushPromises();

      expect(myPlayer.actions).toHaveBeenCalledWith(TILE, null);
      expect(attacks).toEqual([
        new SendAttackIntentEvent(hasOwner ? "enemy1" : null, 50, TILE, 15),
      ]);
    },
  );

  it("drops a land attack if the tile changes hands before the worker answers", async () => {
    const { eventBus, gameView } = makeRunner({
      quickPlay: true,
      actions: { canAttack: true },
    });
    const attack = vi.fn();
    eventBus.on(SendAttackIntentEvent, attack);

    eventBus.emit(new MouseUpEvent(CLICK.x, CLICK.y));
    gameView.owner = () => ({ id: () => "new-owner" });
    await flushPromises();

    expect(attack).not.toHaveBeenCalled();
  });

  it("keeps spawn selection and ignores water after spawning", async () => {
    const { eventBus, myPlayer, gameView } = makeRunner({
      quickPlay: true,
      inSpawnPhase: true,
    });
    const spawns: SendSpawnIntentEvent[] = [];
    eventBus.on(SendSpawnIntentEvent, (event) => spawns.push(event));

    eventBus.emit(new MouseUpEvent(CLICK.x, CLICK.y));
    gameView.inSpawnPhase = () => false;
    gameView.isLand = () => false;
    eventBus.emit(new MouseUpEvent(CLICK.x, CLICK.y));
    eventBus.emit(new MouseMoveEvent(CLICK.x, CLICK.y));
    eventBus.emit(new DoGroundAttackEvent());
    await flushPromises();

    expect(spawns).toEqual([new SendSpawnIntentEvent(TILE)]);
    expect(myPlayer.actions).not.toHaveBeenCalled();
  });

  it("never falls back to a ship or handles unit and diplomacy commands", async () => {
    const { eventBus, myPlayer } = makeRunner({
      quickPlay: true,
      hasOwner: true,
      actions: {
        canAttack: false,
        buildableUnits: [
          { type: UnitType.TransportShip, canBuild: 5 as TileRef },
        ],
      },
    });
    const attack = vi.fn();
    eventBus.on(SendAttackIntentEvent, attack);
    eventBus.on(SendBoatAttackIntentEvent, attack);

    eventBus.emit(new MouseUpEvent(CLICK.x, CLICK.y));
    eventBus.emit(new DoBoatAttackEvent(TILE));
    eventBus.emit(new AutoUpgradeEvent(CLICK.x, CLICK.y));
    eventBus.emit(new DoRequestAllianceEvent(TILE));
    eventBus.emit(new DoTargetPlayerEvent(TILE));
    await flushPromises();

    expect(myPlayer.actions).toHaveBeenCalledExactlyOnceWith(TILE, null);
    expect(myPlayer.buildables).not.toHaveBeenCalled();
    expect(attack).not.toHaveBeenCalled();
  });
});

describe("auto boat", () => {
  const boatActions = {
    canAttack: false,
    buildableUnits: [{ type: UnitType.TransportShip, canBuild: 5 as TileRef }],
  };

  it("boat-attacks land within the distance limit", async () => {
    const { eventBus } = makeRunner({
      hasOwner: true,
      actions: boatActions,
      boatDistSquared: 99 * 99,
    });
    const boats: SendBoatAttackIntentEvent[] = [];
    eventBus.on(SendBoatAttackIntentEvent, (e) => boats.push(e));

    eventBus.emit(new MouseUpEvent(CLICK.x, CLICK.y));
    await flushPromises();

    expect(boats).toHaveLength(1);
    expect(boats[0].dst).toBe(TILE);
    expect(boats[0].troops).toBe(50);
  });

  it("does not boat-attack past the distance limit", async () => {
    const { eventBus } = makeRunner({
      hasOwner: true,
      actions: boatActions,
      boatDistSquared: 100 * 100,
    });
    const boats: SendBoatAttackIntentEvent[] = [];
    eventBus.on(SendBoatAttackIntentEvent, (e) => boats.push(e));

    eventBus.emit(new MouseUpEvent(CLICK.x, CLICK.y));
    await flushPromises();

    expect(boats).toHaveLength(0);
  });
});

describe("stop() (OPE-411)", () => {
  it("drops pending actions and removes the runner from a reused bus", async () => {
    const { runner, eventBus, gameView, myPlayer } = makeRunner({
      hasOwner: true,
      actions: { canAttack: true, buildableUnits: [] },
    });
    const off = vi.spyOn(eventBus, "off");
    gameView.myPlayer = () => myPlayer;
    // Classic retains its existing first-input gate.
    expect(runner.shouldPreventWindowClose()).toBe(false);
    eventBus.emit(new MouseUpEvent(CLICK.x, CLICK.y));
    expect(runner.shouldPreventWindowClose()).toBe(true);
    runner.stop();
    const nextAttack = vi.fn();
    eventBus.on(SendAttackIntentEvent, nextAttack);
    await flushPromises();
    expect(nextAttack).not.toHaveBeenCalled();
    expect(off).toHaveBeenCalledWith(MouseUpEvent, expect.any(Function));
    expect(off).toHaveBeenCalledWith(DoBoatAttackEvent, expect.any(Function));
    expect(runner.shouldPreventWindowClose()).toBe(false);
  });

  it("calls input.destroy()", () => {
    const { runner, input } = makeRunner({});

    runner.stop();

    expect(input.destroy).toHaveBeenCalledTimes(1);
  });

  it("tolerates a second stop()", () => {
    const { runner, input } = makeRunner({});

    runner.stop();
    runner.stop();

    expect(input.destroy).toHaveBeenCalledTimes(2);
  });
});

describe("player actions from keybinds and panel buttons", () => {
  const PANEL_TILE = 5 as TileRef;
  const enemy = { id: () => "enemy1", isPlayer: () => true };

  function setup(overrides: Parameters<typeof makeRunner>[0]) {
    const made = makeRunner(overrides);
    made.gameView.owner = (() => enemy) as never;
    return made;
  }

  it("targets the player under the cursor (the N key)", async () => {
    const { eventBus, myPlayer } = setup({
      actions: { interaction: { canTarget: true } },
    });
    const targets: SendTargetPlayerIntentEvent[] = [];
    eventBus.on(SendTargetPlayerIntentEvent, (e) => targets.push(e));

    eventBus.emit(new MouseMoveEvent(CLICK.x, CLICK.y));
    eventBus.emit(new DoTargetPlayerEvent());
    await flushPromises();

    expect(myPlayer.actions).toHaveBeenCalledWith(TILE);
    expect(targets.map((e) => e.targetID)).toEqual(["enemy1"]);
  });

  it("acts on a panel button's own tile, without needing the cursor", async () => {
    const { eventBus, myPlayer } = setup({
      actions: { interaction: { canTarget: true } },
    });
    const targets: SendTargetPlayerIntentEvent[] = [];
    eventBus.on(SendTargetPlayerIntentEvent, (e) => targets.push(e));

    eventBus.emit(new DoTargetPlayerEvent(PANEL_TILE));
    await flushPromises();

    expect(myPlayer.actions).toHaveBeenCalledWith(PANEL_TILE);
    expect(targets).toHaveLength(1);
  });

  it("doesn't target when the game says it can't", async () => {
    const { eventBus } = setup({
      actions: { interaction: { canTarget: false } },
    });
    const targets: SendTargetPlayerIntentEvent[] = [];
    eventBus.on(SendTargetPlayerIntentEvent, (e) => targets.push(e));

    eventBus.emit(new DoTargetPlayerEvent(PANEL_TILE));
    await flushPromises();

    expect(targets).toHaveLength(0);
  });

  it("requests an alliance with the panel's player", async () => {
    const { eventBus, myPlayer } = setup({
      actions: { interaction: { canSendAllianceRequest: true } },
    });
    const requests: SendAllianceRequestIntentEvent[] = [];
    eventBus.on(SendAllianceRequestIntentEvent, (e) => requests.push(e));

    eventBus.emit(new DoRequestAllianceEvent(PANEL_TILE));
    await flushPromises();

    expect(myPlayer.actions).toHaveBeenCalledWith(PANEL_TILE);
    expect(requests).toHaveLength(1);
    expect(requests[0].recipient).toBe(enemy);
  });

  it("drops a panel action once its tile has changed hands", async () => {
    const { eventBus, myPlayer } = setup({
      actions: { interaction: { canTarget: true } },
    });
    const targets: SendTargetPlayerIntentEvent[] = [];
    eventBus.on(SendTargetPlayerIntentEvent, (e) => targets.push(e));

    // The panel showed someone else; enemy1 owns the tile now.
    eventBus.emit(new DoTargetPlayerEvent(PANEL_TILE, "someone-else"));
    await flushPromises();

    expect(myPlayer.actions).not.toHaveBeenCalled();
    expect(targets).toHaveLength(0);
  });

  it("ignores panel actions during the spawn phase", async () => {
    const { eventBus, myPlayer } = setup({ inSpawnPhase: true });

    eventBus.emit(new DoTargetPlayerEvent(PANEL_TILE));
    await flushPromises();

    expect(myPlayer.actions).not.toHaveBeenCalled();
  });
});
