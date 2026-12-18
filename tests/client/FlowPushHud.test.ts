// @vitest-environment jsdom
import {
  PlayerInfo,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { Executor } from "@openfront/engine/execution/ExecutionManager";
import { EventBus } from "@openfront/shared/EventBus";
import { render } from "lit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttacksDisplay } from "../../src/client/hud/layers/AttacksDisplay";
import { renderTroopBar } from "../../src/client/hud/TroopBar";
import { CancelAttackIntentEvent } from "../../src/client/Transport";
import { GameView } from "../../src/client/view/GameView";
import { setup } from "../util/Setup";
import { UseRealAttackLogic } from "../util/TestConfig";
import {
  makeEmptyGu,
  stubConfig,
  stubTerrainMap,
  stubWorker,
} from "../util/viewStubs";

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("FlowV2 push progress HUD & cancellation", () => {
  it("tracks quickPushOrders on GameView and highlights committed slice inside home bar without double-counting", () => {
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
    view.update(makeEmptyGu(1, { quickPushOrders: orders }));
    expect(view.quickPushOrders()).toEqual(orders);

    view.update(makeEmptyGu(2, { quickPushOrders: [] }));
    expect(view.quickPushOrders()).toEqual([]);

    const host = document.createElement("div");
    render(
      renderTroopBar({
        home: 50_000,
        deployed: 0,
        committed: 20_000,
        capacity: 100_000,
        perSecond: 1000,
        increasing: true,
      }),
      host,
    );
    const bar = host.querySelector<HTMLElement>("[data-flow-committed-bar]");
    expect(bar).not.toBeNull();
    // 50% home bar with 20% committed sub-slice anchored at 30%..50% (never > 50%).
    expect(bar?.style.transform).toBe("translateX(30%) scaleX(0.2)");
  });

  it("renders FlowV2 push rows with cancel button and cancels via RetreatExecution with zero troop loss", async () => {
    const bus = new EventBus();
    const cancelled: string[] = [];
    bus.on(CancelAttackIntentEvent, (ev) => cancelled.push(ev.attackID));

    const display = new AttacksDisplay();
    display.eventBus = bus;
    display.game = {
      inSpawnPhase: () => false,
      myPlayer: () => ({
        isAlive: () => true,
        smallID: () => 1,
        incomingAttacks: () => [],
        outgoingAttacks: () => [],
        units: () => [],
      }),
      updatesSinceLastTick: () => null,
      playerBySmallID: () => ({ displayName: () => "Sardinia" }),
      quickPushOrders: () => [
        {
          id: "flow:7",
          targetID: 2,
          remaining: 64_000,
          initial: 100_000,
          focus: 100,
        },
      ],
    } as unknown as GameView;
    document.body.appendChild(display);
    display.tick();
    await display.updateComplete;

    const row = display.querySelector('[data-flow-push-order="flow:7"]');
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain("Sardinia");
    expect(row?.textContent).toContain("6.40K");
    expect(row?.textContent).not.toContain("100%");

    const cancelBtn = row?.querySelector("button");
    expect(cancelBtn).not.toBeNull();
    cancelBtn?.click();
    expect(cancelled).toEqual(["flow:7"]);

    // Verify end-to-end cancellation inside FlowEngine via cancel_attack intent.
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
    g.forEachTile((t) => {
      if (g.x(t) < 100) west.conquer(t);
      else east.conquer(t);
    });
    west.setTroops(200_000);
    east.setTroops(200_000);
    g.executeNextTick();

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
});
