// @vitest-environment jsdom
import {
  GameType,
  PlayerInfo,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { Executor } from "@openfront/engine/execution/ExecutionManager";
import { GameRunner } from "@openfront/engine/GameRunner";
import { EventBus } from "@openfront/shared/EventBus";
import { render } from "lit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { issueGroundOrder } from "../../src/client/GroundOrders";
import { AlertFrame } from "../../src/client/hud/layers/AlertFrame";
import { AttacksDisplay } from "../../src/client/hud/layers/AttacksDisplay";
import { ControlPanel } from "../../src/client/hud/layers/ControlPanel";
import { renderTroopBar } from "../../src/client/hud/TroopBar";
import {
  InputHandler,
  TogglePauseIntentEvent,
} from "../../src/client/InputHandler";
import { Transport } from "../../src/client/Transport";
import { GameView } from "../../src/client/view/GameView";
import { setup } from "../util/Setup";
import { UseRealAttackLogic } from "../util/TestConfig";
import {
  makeEmptyGu,
  makeGameView,
  stubConfig,
  stubTerrainMap,
  stubWorker,
} from "../util/viewStubs";
import { testGameConfig } from "../util/Wire";

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function flowMatch(westTroops: number) {
  const g = await setup(
    "big_plains",
    { customAllianceDuration: 0, disabledUnits: Object.values(UnitType) },
    [
      new PlayerInfo("West", PlayerType.Human, "client01", "player01"),
      new PlayerInfo("East", PlayerType.Human, "client02", "player02"),
    ],
    undefined,
    UseRealAttackLogic,
  );
  g.config().quickPlay = true;
  g.config().flowV2 = true;
  const west = g.player("player01");
  const east = g.player("player02");
  g.forEachTile((t) => (g.x(t) < 100 ? west : east).conquer(t));
  west.setTroops(westTroops);
  east.setTroops(200_000);
  g.executeNextTick();
  return { g, west, east, flow: g.flowV2! };
}

describe("Flow push progress HUD & cancellation", () => {
  it("keeps the local army snapshot independent of the visible push list", () => {
    const view = new GameView(
      stubWorker(),
      stubConfig(),
      stubTerrainMap(3, 2),
      undefined,
      "tester",
      null,
      "quick",
      [],
      false,
      true,
    );
    const orders = [
      {
        id: "flow:1",
        targetID: 0,
        remaining: 30_000,
        initial: 50_000,
        focus: 100,
      },
    ];
    const quickArmy = {
      free: 60_000,
      guard: 10_000,
      attacking: 30_000,
      singleBank: false,
    };
    expect(view.quickArmy()).toBeUndefined();
    view.update(makeEmptyGu(1, { quickPushOrders: orders, quickArmy }));
    expect(view.quickPushOrders()).toEqual(orders);
    expect(view.quickArmy()).toEqual(quickArmy);
    view.update(makeEmptyGu(2));
    expect(view.quickArmy()).toEqual(quickArmy);

    const returned = { ...quickArmy, free: 90_000, attacking: 0 };
    view.update(makeEmptyGu(3, { quickPushOrders: [], quickArmy: returned }));
    expect(view.quickPushOrders()).toEqual([]);
    expect(view.quickArmy()).toEqual(returned);

    const classic = makeGameView();
    classic.update(makeEmptyGu(1, { quickPushOrders: orders, quickArmy }));
    expect(classic.quickArmy()).toBeUndefined();
    expect(classic.quickPushOrders()).toEqual([]);
  });

  it("previews and locks 30K on a 50% click after committing 40K of 100K", async () => {
    const { g, west, east, flow } = await flowMatch(1_000_000);
    flow.issuePush(west, east.smallID(), 400_000, g.ref(150, 30), 100);
    const panel = new ControlPanel();
    const bus = new EventBus();
    panel.eventBus = bus;
    panel.uiState = {
      attackRatio: 0.2,
      ghostStructure: null,
      rocketDirectionUp: false,
      upgradeMultiplier: 1,
    };
    panel.game = {
      quickPlay: true,
      inSpawnPhase: () => false,
      myPlayer: () => ({
        id: () => west.id(),
        isAlive: () => true,
        troops: () => west.troops(),
        outgoingAttacks: () => [],
        actions: async () => ({ canAttack: true }),
      }),
      owner: (tile: number) => g.owner(tile),
      config: () => ({
        maxTroops: () => 1_000_000,
        troopIncreaseRate: () => 0,
      }),
      quickArmy: () => flow.armyBreakdown(west),
      updatesSinceLastTick: () => null,
    } as unknown as GameView;
    document.body.appendChild(panel);
    panel.init();
    panel.tick();
    await panel.updateComplete;
    const slider = panel.querySelector<HTMLInputElement>(
      "#quick-attack-ratio",
    )!;
    slider.value = "50";
    slider.dispatchEvent(new Event("input"));
    await panel.updateComplete;
    expect(slider.getAttribute("aria-valuetext")).toBe("50% (30K)");

    // Exercise the real local turn. The intent encodes half the total, and
    // AttackExecution decodes the ratio before spending half the free pool.
    vi.useFakeTimers();
    const gameID = "flowclick";
    const transport = new Transport(
      {
        gameID,
        playerName: "West",
        playerClanTag: null,
        playerRole: null,
        turnstileToken: null,
        cosmetics: {},
        quickPlay: true,
        gameStartInfo: {
          gameID,
          lobbyCreatedAt: Date.now(),
          config: testGameConfig({ gameType: GameType.Singleplayer }),
          players: [{ clientID: "client01", username: "West", clanTag: null }],
        },
      },
      bus,
    );
    const publish = vi.fn();
    const runner = new GameRunner(
      g,
      new Executor(g, gameID, "client01"),
      publish,
    );
    transport.connect(vi.fn(), (message) => {
      if (message.type !== "turn") return;
      expect(message.turn.intents).toMatchObject([
        { type: "attack", troops: 500_000, targetID: east.id() },
      ]);
      runner.addTurn(message.turn);
    });
    try {
      issueGroundOrder(
        panel.game,
        panel,
        bus,
        panel.game.myPlayer()!,
        () => true,
        g.ref(150, 160),
      );
      await vi.advanceTimersByTimeAsync(10);
      expect(runner.executeNextTick()).toBe(true);
      const [, south] = flow.activePushes(west.smallID());
      // Combat already ran in the same tick, so compare the original lock.
      expect(south.budgetInitial).toBe(300_000);
      expect(flow.armyBreakdown(west).free).toBe(300_000);
      const quickFronts = flow.frontVisuals(west);
      expect(quickFronts.length).toBeGreaterThan(0);
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          quickArmy: flow.armyBreakdown(west),
          quickFronts,
          quickPushOrders: flow.pushOrders(west),
        }),
      );
    } finally {
      transport.leaveGame();
    }
  });

  function renderArmy(
    free: number,
    guard: number,
    attacking: number,
    capacity: number,
  ) {
    const host = document.createElement("div");
    render(
      renderTroopBar({
        home: free + guard + attacking,
        deployed: 0,
        quickArmy: { free, guard, attacking, singleBank: true },
        capacity,
        perSecond: 1000,
        increasing: true,
      }),
      host,
    );
    expect(host.querySelectorAll("[data-troop-bar]")).toHaveLength(1);
    const bar = host.querySelector<HTMLElement>("[data-troop-bar]")!;
    const fills = Array.from(
      bar.querySelectorAll<HTMLElement>(
        "[data-flow-free-bar], [data-flow-guard-bar], [data-flow-committed-bar]",
      ),
    );
    return { bar, fills };
  }

  it("partitions a single bar into opaque free, guard and attacking shares of capacity", () => {
    const { bar, fills } = renderArmy(500_000, 100_000, 400_000, 2_000_000);
    expect(fills.map((fill) => fill.style.width)).toEqual(["25%", "5%", "20%"]);
    expect(fills[0].hasAttribute("data-flow-free-bar")).toBe(true);
    expect(fills[1].hasAttribute("data-flow-guard-bar")).toBe(true);
    expect(fills[2].hasAttribute("data-flow-committed-bar")).toBe(true);
    expect(fills[0].parentElement!.classList.contains("flex")).toBe(true);
    expect(fills.map((fill) => fill.style.backgroundColor)).toEqual([
      "rgb(11, 79, 140)",
      "rgb(161, 111, 51)",
      "rgb(56, 189, 248)",
    ]);
    for (const fill of fills.slice(1)) {
      expect(fill.style.boxShadow).toContain("inset");
      expect(fill.style.boxShadow).toContain("1px");
      expect(fill.style.boxShadow).toContain("rgba(4, 11, 18, 0.7)");
    }
    // Option Q2 = A: left label shows ONLY current home/free troops, no split, no black pill backdrop.
    expect(bar.textContent).toContain("50K");
    expect(bar.textContent).not.toContain("50K / 100K");
    expect(bar.innerHTML).not.toContain("bg-[#040b12]/80");
    expect(bar.textContent).toContain("200K");
    expect(bar.textContent).toContain("+100/s");
    expect(bar.classList.contains("tabular-nums")).toBe(true);
  });

  it.each([
    [50, 10, 40, 100, ["50%", "10%", "40%"], [false, true, true]],
    [60, 0, 40, 50, ["60%", "0%", "40%"], [false, false, true]],
    [0, 20, 80, 0, ["0%", "20%", "80%"], [false, false, true]],
    [0, 0, 40, 40, ["0%", "0%", "100%"], [false, false, false]],
    [0, 0, 0, 0, ["0%", "0%", "0%"], [false, false, false]],
  ] as const)(
    "preserves proportions over capacity and skips empty dividers (%i, %i, %i, cap %i)",
    (free, guard, attacking, capacity, widths, dividers) => {
      const { bar, fills } = renderArmy(free, guard, attacking, capacity);
      expect(fills.map((fill) => fill.style.width)).toEqual(widths);
      const lines = fills.map((fill) => fill.style.boxShadow.includes("inset"));
      expect(lines).toEqual(dividers);
      expect(bar.innerHTML).not.toMatch(/NaN|Infinity/);
    },
  );

  it("shows only free troops on the left without a combined total split", () => {
    const { bar } = renderArmy(600_000, 10_000.4, 389_999.4, 1_000_000);
    expect(bar.textContent).toContain("60K");
    expect(bar.textContent).not.toContain("60K / 100K");
    const half = renderArmy(605_000, 0, 395_000, 1_000_000).bar;
    expect(half.textContent).toContain("60.5K");
    expect(half.textContent).not.toContain("60.5K / 100K");
  });

  it("renders compact FlowV3 enemy/wilderness/incoming chips and cancels cleanly via RetreatExecution", async () => {
    const bus = new EventBus();
    const display = new AttacksDisplay();
    display.eventBus = bus;
    display.game = {
      quickPlay: true,
      inSpawnPhase: () => false,
      myPlayer: () => ({
        isAlive: () => true,
        smallID: () => 1,
        incomingAttacks: () => [],
        outgoingAttacks: () => [],
        units: () => [],
      }),
      updatesSinceLastTick: () => null,
      playerBySmallID: (id: number) => ({
        displayName: () =>
          id === 2 ? "Sardinia" : id === 3 ? "France" : "Switzerland",
      }),
      quickPushOrders: () => [
        {
          id: "flow:1",
          targetID: 2,
          remaining: 64_000,
          initial: 100_000,
          focus: 100,
        },
        {
          id: "flow:2",
          targetID: 3,
          remaining: 20_000,
          initial: 30_000,
          focus: 50,
        },
        {
          id: "flow:3",
          targetID: 0,
          remaining: 5_000,
          initial: 10_000,
          focus: 0,
        },
        {
          id: "flow:4",
          targetID: 0,
          remaining: 7_000,
          initial: 12_000,
          focus: 0,
        },
      ],
      quickIncomingOrders: () => [
        {
          id: "flow-in:4",
          attackerID: 4,
          troops: 18_000,
        },
      ],
    } as unknown as GameView;
    document.body.appendChild(display);
    display.tick();
    await display.updateComplete;

    // 2 distinct enemy outgoing chips + 1 merged wilderness chip + 1 incoming enemy chip.
    expect(
      display.querySelectorAll("[data-flow-outgoing-enemy-chip]"),
    ).toHaveLength(2);
    expect(
      display.querySelectorAll("[data-flow-outgoing-wilderness-chip]"),
    ).toHaveLength(1);
    expect(display.querySelectorAll("[data-flow-incoming-chip]")).toHaveLength(
      1,
    );
    expect(display.textContent).toContain("Sardinia");
    expect(display.textContent).toContain("France");
    expect(display.textContent).toContain("Switzerland");

    // Verify end-to-end cancellation inside FlowEngine via cancel_attack intent.
    const { g, west, east } = await flowMatch(200_000);

    const exe = new Executor(g, "flowcancel", "client01");
    const aim = g.ref(115, 100);
    g.addExecution(
      exe.createExec({
        type: "attack",
        clientID: "client01",
        targetID: east.id(),
        focusTile: aim,
        troops: 60_000,
        focusStrength: 100,
      }),
    );
    g.executeNextTick();
    const orders = g.flowV2!.pushOrders(west);
    expect(orders).toHaveLength(1);
    const troopsBeforeCancel = west.troops();

    g.addExecution(
      exe.createExec({
        type: "cancel_attack",
        clientID: "client01",
        attackID: orders[0].id,
      }),
    );
    // Cancel runs in unInitExecs at the end of this tick; after that, order is gone
    // and subsequent ticks incur zero combat loss or retreat penalty.
    g.executeNextTick();
    expect(g.flowV2!.pushOrders(west)).toHaveLength(0);
    const troopsAfterCancel = west.troops();
    expect(troopsAfterCancel).toBeGreaterThan(troopsBeforeCancel - 5_000);
    g.executeNextTick();
    expect(west.troops()).toBe(troopsAfterCancel);
  });

  it("triggers original #ffa500 border on FlowV3 attack >= 5% without silencing escalations after a small probe", async () => {
    const alert = new AlertFrame();
    let tickNum = 10;
    let incoming = [{ id: "flow-in:2", attackerID: 2, troops: 4_000 }];
    alert.game = {
      quickPlay: true,
      inSpawnPhase: () => false,
      ticks: () => tickNum,
      myPlayer: () => ({
        isAlive: () => true,
        smallID: () => 1,
        troops: () => 100_000,
        incomingAttacks: () => [],
        outgoingAttacks: () => [],
      }),
      updatesSinceLastTick: () => null,
      quickIncomingOrders: () => incoming,
      quickPushOrders: () => [],
    } as unknown as GameView;
    document.body.appendChild(alert);
    alert.tick();
    await alert.updateComplete;
    // Below 5% threshold -> no border alert, and attacker #2 is NOT permanently muted.
    expect(alert.querySelector(".alert-border.land-attack")).toBeNull();
    expect(
      document.querySelector("style[data-alert-frame]")?.textContent,
    ).toContain("border-color: #ffa500");

    // Same attacker #2 escalates to 6% (>= 5%) -> triggers original orange-yellow border!
    tickNum = 12;
    incoming = [{ id: "flow-in:2", attackerID: 2, troops: 6_000 }];
    alert.tick();
    await alert.updateComplete;
    expect(alert.querySelector(".alert-border.land-attack")).not.toBeNull();
    alert.dismissAlert();

    // After cooldown, attacker #2 doubles down (15K >= 1.8 * 6K) -> alerts again!
    tickNum = 100;
    incoming = [{ id: "flow-in:2", attackerID: 2, troops: 15_000 }];
    alert.tick();
    await alert.updateComplete;
    expect(alert.querySelector(".alert-border.land-attack")).not.toBeNull();
    alert.dismissAlert();
  });

  it("emits TogglePauseIntentEvent on Space in QuickPlay so GameRightSidebar stays in sync", () => {
    const canvas = document.createElement("canvas");
    document.body.appendChild(canvas);
    const bus = new EventBus();
    const toggles: TogglePauseIntentEvent[] = [];
    bus.on(TogglePauseIntentEvent, (e) => toggles.push(e));
    const input = new InputHandler(
      {
        quickPlay: true,
        inSpawnPhase: () => false,
      } as unknown as GameView,
      {
        attackRatio: 0.2,
        ghostStructure: null,
        rocketDirectionUp: false,
        upgradeMultiplier: 1,
      },
      canvas,
      bus,
    );
    input.initialize();
    window.dispatchEvent(
      new KeyboardEvent("keydown", { code: "Space", key: " " }),
    );
    expect(toggles).toHaveLength(1);
    input.destroy();
  });
});
