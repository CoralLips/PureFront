import {
  PlayerInfo,
  PlayerType,
  TerrainType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { Executor } from "@openfront/engine/execution/ExecutionManager";
import type { FlowEngine } from "@openfront/engine/flow/FlowEngine";
import type { Player } from "@openfront/engine/game/Game";
import { describe, expect, it } from "vitest";
import { setup } from "../util/Setup";
import { UseRealAttackLogic } from "../util/TestConfig";

async function flowBoard({
  river = false,
  empty = false,
  westTroops = 200_000,
  eastTroops = 200_000,
}: {
  river?: boolean;
  empty?: boolean;
  westTroops?: number;
  eastTroops?: number;
} = {}) {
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
  const tile = (x: number, y: number) => g.ref(x, y);

  g.forEachTile((t) => {
    if (river && g.y(t) === 100) g.setWater(t);
    else if (g.x(t) < 100) west.conquer(t);
    else if (!empty) east.conquer(t);
  });

  west.setTroops(westTroops);
  if (!empty) east.setTroops(eastTroops);

  const tick = (n = 1) => {
    for (let i = 1; i < n; i++) g.executeNextTick();
    return g.executeNextTick();
  };

  // First tick initializes FlowEngine.
  tick();
  const flow = g.flowV2 as FlowEngine;
  const exe = new Executor(g, "flow0001", "client01");

  const order = (
    p: Player,
    x: number,
    y: number,
    troops: number,
    focusStrength = 100,
    paint?: "start" | "move" | "quick" | "resume",
  ) => {
    const focusTile = tile(x, y);
    g.addExecution(
      exe.createExec({
        type: "attack",
        clientID: p.clientID()!,
        targetID: g.owner(focusTile).id(),
        focusTile,
        troops,
        focusStrength,
        paint,
      }),
    );
  };

  const regionMass = (
    p: Player,
    pred: (x: number, y: number) => boolean,
  ): number => {
    let sum = 0;
    p.tiles().forEach((t) => {
      if (pred(g.x(t), g.y(t))) sum += flow.field.tileDensity(t);
    });
    return sum;
  };

  const assertConserved = () => {
    const exact = flow.field.computeExactMassByPlayer();
    for (const p of [west, east]) {
      if (!p.isAlive()) continue;
      const id = p.smallID();
      const expected = flow.field.totalMass(id);
      const actual = exact.get(id) ?? 0;
      expect(Math.abs(actual - expected)).toBeLessThan(1e-4);
    }
  };

  return {
    g,
    west,
    east,
    flow,
    tile,
    tick,
    order,
    regionMass,
    assertConserved,
  };
}

describe("FlowV2 spatial troop flow engine", () => {
  it("spends on the issuing tick and stops before any further capture on cancellation", async () => {
    const { g, west, flow, order, tick, assertConserved } = await flowBoard({
      empty: true,
    });
    const start = west.numTilesOwned();
    const initial = west.troops();
    order(west, 128, 100, 40000, 0);
    tick();
    const gained = west.numTilesOwned() - start;
    expect(gained).toBeGreaterThan(0);
    expect(flow.pushOrders(west)).toHaveLength(1);
    const [d] = flow.pushOrders(west);
    expect(d.remaining).toBe(40000 - 16 * gained);
    expect(west.troops()).toBe(initial - 16 * gained);
    const exe = new Executor(g, "flow0001", "client01");
    g.addExecution(
      exe.createExec({
        type: "cancel_attack",
        clientID: "client01",
        attackID: d.id,
      }),
    );
    tick();
    expect(flow.pushOrders(west)).toHaveLength(0);
    expect(west.numTilesOwned()).toBe(start + gained);
    expect(west.troops()).toBe(initial - 16 * gained);
    assertConserved();
  });

  it("releases a stranded wilderness order without charging or teleporting its last troops", async () => {
    const { west, flow, tile, tick, assertConserved } = await flowBoard({
      empty: true,
      westTroops: 80,
    });
    // More than the plains price nationally, less than it behind any contact.
    const dir = flow.issuePush(west, 0, 80, tile(125, 100), 0)!;
    expect(dir).toBeDefined();
    tick(2);
    expect(flow.activePushes(west.smallID())).toHaveLength(1);
    tick(10);
    expect(flow.pushOrders(west)).toHaveLength(0);
    expect(west.troops()).toBe(80);
    expect(west.numTilesOwned()).toBe(20000);
    assertConserved();
  });

  it("cancels an active duel before the next combat charge", async () => {
    const { g, west, east, flow, order, tick } = await flowBoard();
    order(west, 150, 100, 80000);
    tick(3);
    const before = [west.troops(), east.troops(), west.numTilesOwned()];
    const [d] = flow.pushOrders(west);
    const exe = new Executor(g, "flow0001", "client01");
    g.addExecution(
      exe.createExec({
        type: "cancel_attack",
        clientID: "client01",
        attackID: d.id,
      }),
    );
    tick();
    expect(flow.pushOrders(west)).toHaveLength(0);
    expect([west.troops(), east.troops(), west.numTilesOwned()]).toEqual(
      before,
    );
  });

  it("applies both players' new attacks simultaneously with no extra turn", async () => {
    const { west, east, order, tick, assertConserved } = await flowBoard();
    order(west, 140, 100, 100000);
    order(east, 59, 100, 100000);
    tick();
    expect(west.troops()).toBeLessThan(200000);
    expect(west.troops()).toBe(east.troops());
    expect(west.numTilesOwned()).toBe(20000);
    assertConserved();
  });

  it.each([0, 100])(
    "a home tap ends the ongoing push at focus %i before another charge",
    async (focus) => {
      const { west, east, flow, tile, order, tick, assertConserved } =
        await flowBoard();
      order(west, 143, 60, 80000, focus);
      tick(3);
      const previous = [west.troops(), east.troops(), west.numTilesOwned()];
      expect(flow.pushOrders(west)).toHaveLength(1);
      order(west, 80, 60, 40000, 0);
      tick();
      expect(flow.pushOrders(west)).toHaveLength(0);
      expect(flow.activeHolds(west.smallID())[0]).toMatchObject({
        kind: "rally",
        anchorTile: tile(80, 60),
      });
      expect([west.troops(), east.troops(), west.numTilesOwned()]).toEqual(
        previous,
      );
      assertConserved();
    },
  );

  it("draws without cancelling and pulls back only the nearer of two active fronts", async () => {
    const { west, flow, tile, order, tick, assertConserved } =
      await flowBoard();
    order(west, 140, 30, 40000);
    order(west, 140, 165, 40000);
    tick(2);
    order(west, 90, 165, 40000, 100, "quick");
    order(west, 90, 32, 40000, 100, "start");
    order(west, 90, 48, 40000, 100, "move");
    tick();
    const pushes = flow.activePushes(west.smallID());
    expect(pushes).toHaveLength(2);
    const south = pushes.find((p) => p.aimTile === tile(140, 165))!;
    const before = south.budgetRemaining;
    order(west, 76, 38, 40000);
    tick(2);
    expect(flow.activePushes(west.smallID()).map((p) => p.id)).toEqual([
      south.id,
    ]);
    expect(south.budgetRemaining).toBeLessThan(before);
    assertConserved();
  });

  it("never recalls a geographically closer column across a cut", async () => {
    const { west, flow, tile, order, tick, assertConserved } = await flowBoard({
      river: true,
    });
    order(west, 145, 102, 40000);
    tick();
    order(west, 95, 99, 40000);
    tick();
    const [southern] = flow.activePushes(west.smallID());
    expect(southern.aimTile).toBe(tile(145, 102));
    order(west, 145, 20, 40000);
    tick();
    order(west, 95, 99, 40000);
    tick();
    expect(flow.activePushes(west.smallID()).map((p) => p.id)).toEqual([
      southern.id,
    ]);
    assertConserved();
  });

  it("pulls toward a newly issued guard immediately", async () => {
    const { west, flow, order, tick, assertConserved } = await flowBoard();
    order(west, 90, 100, 120000, 100, "quick");
    tick();
    const [h] = flow.activeHolds(west.smallID());
    expect(h.age).toBe(1);
    expect([...h.tiles].some((t) => flow.field.tileDensity(t) > 10)).toBe(true);
    assertConserved();
  });

  it.each(["quick", "start"] as const)(
    "paints a continuous single guard across sparse %s drag samples",
    async (start) => {
      const { west, flow, tile, order, tick, assertConserved } =
        await flowBoard();
      for (const y of [20, 100, 179, 179, 179, 179, 179, 179]) {
        order(west, 90, y, 40000, 100, y === 20 ? start : "move");
        tick();
      }
      const holds = flow.activeHolds(west.smallID());
      expect(holds).toHaveLength(1);
      for (let y = 20; y <= 179; y++) {
        expect(holds[0].tiles.has(tile(90, y))).toBe(true);
      }
      expect(holds[0].anchorTile).toBe(tile(90, 179));
      assertConserved();
    },
  );

  it("restarts after a gap, an overrun start or a river without connecting old strokes", async () => {
    const { west, east, flow, tile, order, tick, assertConserved } =
      await flowBoard({ river: true });
    order(west, 50, 10, 40000, 100, "quick");
    order(west, 50, 75, 40000, 100, "resume");
    order(west, 50, 180, 40000, 100, "move");
    tick();
    const painted = (x: number, y: number) =>
      flow.activeHolds(west.smallID()).some((h) => h.tiles.has(tile(x, y)));
    expect(painted(50, 10)).toBe(true);
    expect(painted(50, 75)).toBe(true);
    expect(painted(50, 180)).toBe(true);
    expect(painted(50, 40)).toBe(false);
    expect(painted(50, 140)).toBe(false);
    order(west, 80, 150, 40000, 100, "start");
    east.conquer(tile(80, 150));
    order(west, 4, 115, 40000, 100, "move");
    order(west, 4, 180, 40000, 100, "move");
    tick();
    expect(painted(27, 147)).toBe(false);
    expect(painted(4, 147)).toBe(true);
    expect(flow.activePushes(west.smallID())).toHaveLength(0);
    assertConserved();
  });

  it("drops the attraction of an overrun guard cell even after reconquest", async () => {
    const { west, east, flow, tile, tick, assertConserved } = await flowBoard();
    const guard = flow.issueHold(west, tile(72, 80), 40000, 100, "start")!;
    const cell = flow.topo.tileToCell[tile(72, 80)];
    for (const t of [...guard.tiles]) {
      if (flow.topo.tileToCell[t] === cell) east.conquer(t);
    }
    west.conquer(tile(72, 80));
    tick();
    expect(guard.tiles.has(tile(72, 80))).toBe(false);
    expect(guard.cells.has(cell)).toBe(false);
    expect(guard.tiles.has(guard.anchorTile)).toBe(true);
    assertConserved();
  });

  it("cuts off the rear mid-order and restores access when the bridge reopens", async () => {
    const { west, east, flow, tile, tick, regionMass, assertConserved } =
      await flowBoard();
    const push = () =>
      flow.issuePush(west, east.smallID(), 180000, tile(150, 40), 100)!;
    const d = push();
    tick(2);
    for (let x = 0; x < 100; x++) east.conquer(tile(x, 100));
    const south = () => regionMass(west, (_x, y) => y > 100);
    const held = south();
    const north = regionMass(west, (_x, y) => y < 100);
    tick(3);
    expect(south()).toBeCloseTo(held, 5);
    expect(d.budgetRemaining).toBeLessThanOrEqual(north);
    west.conquer(tile(40, 100));
    expect(push().id).toBe(d.id);
    expect(d.budgetRemaining).toBeGreaterThan(north);
    assertConserved();
  });

  it("retreats an order with its front instead of losing it on a one-pixel counter", async () => {
    const { west, east, flow, tile, tick, assertConserved } = await flowBoard();
    const d = flow.issuePush(west, east.smallID(), 80000, tile(145, 80), 100)!;
    const before = west.troops();
    east.conquer(tile(99, 80));
    tick(8);
    expect(flow.activePushes(west.smallID()).map((p) => p.id)).toEqual([d.id]);
    expect(d.budgetRemaining).toBeLessThan(80000);
    expect(west.troops()).toBeLessThan(before);
    assertConserved();
  });

  it("keeps a guard disk and its pull on the selected bank", async () => {
    const { west, flow, tile, tick } = await flowBoard({
      river: true,
      westTroops: 199000,
    });
    const guard = flow.issueHold(west, tile(50, 98), 100000, 100, "quick")!;
    expect(guard.tiles.has(tile(50, 101))).toBe(false);
    tick(20);
    expect(flow.field.tileDensity(tile(50, 101))).toBeCloseTo(10, 6);
    expect(flow.field.tileDensity(tile(50, 98))).toBeGreaterThan(10);
  });

  it("follows the deeper aim of simultaneous same-lane clicks in either order", async () => {
    const run = async (xs: number[]) => {
      const { west, east, flow, tile, tick } = await flowBoard();
      for (const x of xs)
        flow.issuePush(
          west,
          east.smallID(),
          120000 / xs.length,
          tile(x, 100),
          100,
        );
      tick(10);
      expect(flow.activePushes(west.smallID())).toHaveLength(1);
      return [west.numTilesOwned(), west.troops(), east.troops()];
    };
    const single = await run([152]);
    expect(await run([130, 141, 152])).toEqual(single);
    expect(await run([152, 141, 130])).toEqual(single);
  });

  it("ignores shoreline on the far side of a river, even with troops standing there", async () => {
    const run = async (emptySouth: boolean) => {
      const { west, flow, g, tile, tick, regionMass, assertConserved } =
        await flowBoard({ river: true, empty: true, westTroops: 199000 });
      if (emptySouth) {
        west.tiles().forEach((t) => {
          if (g.y(t) > 100) flow.field.addTileMass(t, west.smallID(), -10);
        });
        flow.field.syncToPlayerLedger(west);
      }
      const south = () => regionMass(west, (_x, y) => y > 100);
      const start = south();
      const order = flow.issuePush(west, 0, 5000, tile(125, 50), 0)!;
      const gains = [];
      for (let i = 0; i < 2; i++) {
        tick(10);
        gains.push(west.numTilesOwned() - 19900);
        expect(south()).toBeCloseTo(start, 6);
        expect(flow.field.tileDensity(tile(99, 140))).toBeCloseTo(
          emptySouth ? 0 : 10,
          6,
        );
        expect(order.budgetRemaining).toBeCloseTo(5000 - 16 * gains[i], 6);
        assertConserved();
      }
      return gains;
    };
    expect(await run(true)).toEqual([180, 266]);
    expect(await run(false)).toEqual([180, 266]);
  });

  it("separates nearby attacks across a one pixel river and caps each budget locally", async () => {
    const { west, east, flow, tile, tick, assertConserved } = await flowBoard({
      river: true,
      westTroops: 199000,
    });
    const north = flow.issuePush(
      west,
      east.smallID(),
      180000,
      tile(112, 96),
      100,
    )!;
    const south = flow.issuePush(
      west,
      east.smallID(),
      180000,
      tile(112, 104),
      100,
    )!;
    expect(north.id).not.toBe(south.id);
    expect(north.budgetRemaining).toBeCloseTo(100000);
    expect(south.budgetRemaining).toBeCloseTo(99000);
    tick(10);
    expect(north.budgetRemaining).toBeLessThan(100000);
    expect(south.budgetRemaining).toBeLessThan(99000);
    assertConserved();
  });

  it("shares overcommitted troops across multiple fronts without counting a loss", async () => {
    const { west, east, flow, tile, tick, assertConserved } = await flowBoard();
    const push = (y: number) =>
      flow.issuePush(west, east.smallID(), 160000, tile(145, y), 100)!;
    const north = push(30);
    const south = push(165);
    expect(north.id).not.toBe(south.id);
    expect(west.troops()).toBe(200000);
    tick(3);
    expect(north.budgetInitial).toBeCloseTo(100000);
    expect(south.budgetInitial).toBeCloseTo(100000);
    const paid = [north, south].map((d) => d.budgetInitial - d.budgetRemaining);
    expect(paid.every((x) => x > 0)).toBe(true);
    expect(push(30).id).toBe(north.id);
    for (const [i, d] of [north, south].entries())
      expect(d.budgetInitial - d.budgetRemaining).toBeCloseTo(paid[i], 5);
    tick();
    expect(north.budgetRemaining + south.budgetRemaining).toBeCloseTo(
      flow.field.totalMass(west.smallID()),
      5,
    );
    expect(north.budgetRemaining).toBeGreaterThan(south.budgetRemaining);
    expect(flow.activePushes(west.smallID())).toHaveLength(2);
    assertConserved();
  });

  it("splits the surviving local reserve after a cut without borrowing from the rear", async () => {
    const { west, east, flow, tile, tick, regionMass, assertConserved } =
      await flowBoard({
        empty: true,
      });
    flow.issuePush(west, 0, 90000, tile(130, 15), 100);
    flow.issuePush(west, 0, 90000, tile(130, 85), 100);
    for (let x = 0; x < 100; x++) east.conquer(tile(x, 100));
    // Surviving defenders of the cut retreat to both banks before accounting.
    const north = () => regionMass(west, (_x, y) => y < 100);
    const south = () => regionMass(west, (_x, y) => y > 100);
    const before = [north(), south()];
    tick();
    const pushes = flow.activePushes(west.smallID());
    expect(pushes).toHaveLength(2);
    expect(pushes.reduce((sum, p) => sum + p.budgetInitial, 0)).toBeCloseTo(
      before[0],
      5,
    );
    expect(pushes.reduce((sum, p) => sum + p.budgetRemaining, 0)).toBeCloseTo(
      north(),
      5,
    );
    expect(south()).toBeCloseTo(before[1], 5);
    expect(pushes.every((p) => p.budgetRemaining > 0)).toBe(true);
    assertConserved();
  });

  it("cannot create phantom spending or speed up a point order by clicking at the cap", async () => {
    const run = async (repeat: boolean) => {
      const { west, flow, tile, tick, assertConserved } = await flowBoard({
        empty: true,
        westTroops: 50000,
      });
      const push = () => flow.issuePush(west, 0, 50000, tile(145, 100), 100)!;
      const a = push();
      tick(5);
      const spent = a.budgetInitial - a.budgetRemaining;
      if (repeat) for (let n = 0; n < 5; n++) expect(push().id).toBe(a.id);
      expect(a.budgetInitial - a.budgetRemaining).toBeCloseTo(spent, 6);
      tick(10);
      assertConserved();
      return [west.numTilesOwned(), west.troops()];
    };
    expect(await run(true)).toEqual(await run(false));
  });

  it.each([50, 100])(
    "reinforces the same advancing line at focus %i without swallowing a flank",
    async (focus) => {
      const run = async (offset: number) => {
        const { west, east, flow, tile, tick, assertConserved } =
          await flowBoard();
        const push = (x: number, y: number) =>
          flow.issuePush(west, east.smallID(), 40000, tile(x, y), focus)!;
        const first = push(130, 100);
        tick(2);
        expect(push(130 + offset, 100).id).toBe(first.id);
        tick(2);
        expect(push(130 + 2 * offset, 100).id).toBe(first.id);
        tick(6);
        expect(flow.activePushes(west.smallID())).toHaveLength(1);
        expect(first.budgetInitial).toBe(120000);
        expect(push(152, 145).id).not.toBe(first.id);
        assertConserved();
        return west.numTilesOwned() - 20000;
      };
      const repeat = await run(0);
      expect(Math.abs((await run(11)) - repeat)).toBeLessThanOrEqual(
        repeat * 0.05,
      );
    },
  );

  it("Invariant: 1-pixel river inside an 8x8 block never leaks troops across water", async () => {
    // y=100 cuts right through the middle of 8x8 block row 12 (y=96..103).
    const { west, flow, tick, order, regionMass, assertConserved } =
      await flowBoard({ river: true });

    const northBefore = regionMass(west, (_x, y) => y < 100);
    const southBefore = regionMass(west, (_x, y) => y > 100);
    expect(northBefore).toBeGreaterThan(50_000);
    expect(southBefore).toBeGreaterThan(50_000);

    // Hold/rally strongly on north side (x=90, y=96 — inside the same 8x8 block above river!).
    order(west, 90, 96, 120_000, 100, "quick");
    tick(30);

    const northAfter = regionMass(west, (_x, y) => y < 100);
    const southAfter = regionMass(west, (_x, y) => y > 100);
    expect(Math.abs(northAfter - northBefore)).toBeLessThan(1e-3);
    expect(Math.abs(southAfter - southBefore)).toBeLessThan(1e-3);
    expect(flow.field.tileDensity(flow.topo.map.ref(90, 96))).toBeGreaterThan(
      (northBefore / 10_000) * 1.5,
    );
    assertConserved();
  });

  it("Scenario 1: uniform wilderness expansion responds immediately and pays real occupation cost", async () => {
    const { west, tick, order, assertConserved } = await flowBoard({
      empty: true,
      westTroops: 200_000,
    });
    const tilesBefore = west.numTilesOwned();
    const troopsBefore = west.troops();

    // 0% uniform push into wilderness with 40K budget.
    order(west, 110, 100, 40_000, 0);
    tick(2);
    const tilesAfterTick2 = west.numTilesOwned();
    expect(tilesAfterTick2).toBeGreaterThan(tilesBefore); // Instant response!

    tick(18); // 20 ticks = 2s total
    const gained = west.numTilesOwned() - tilesBefore;
    const spent = troopsBefore - west.troops();

    // Plains occupation cost is 16 engine units/tile.
    expect(gained).toBeGreaterThan(200);
    expect(spent).toBeGreaterThanOrEqual(gained * 15);
    expect(spent).toBeLessThanOrEqual(41_000);
    assertConserved();
  });

  it("Scenario 2: 100% focus punches deeper locally than 0% uniform with equal total troops", async () => {
    const focused = await flowBoard({
      westTroops: 200_000,
      eastTroops: 200_000,
    });
    focused.order(focused.west, 115, 100, 120_000, 100);
    focused.tick(25);
    let maxFocusedX = 99;
    focused.west.tiles().forEach((t) => {
      if (focused.g.x(t) > maxFocusedX) maxFocusedX = focused.g.x(t);
    });
    focused.assertConserved();

    const uniform = await flowBoard({
      westTroops: 200_000,
      eastTroops: 200_000,
    });
    uniform.order(uniform.west, 115, 100, 120_000, 0);
    uniform.tick(25);
    let maxUniformX = 99;
    uniform.west.tiles().forEach((t) => {
      if (uniform.g.x(t) > maxUniformX) maxUniformX = uniform.g.x(t);
    });
    uniform.assertConserved();

    expect(maxFocusedX).toBeGreaterThan(maxUniformX + 3);
  });

  it("Scenario 2b: click order invariance on symmetric dual fronts", async () => {
    const a = await flowBoard();
    a.order(a.west, 115, 40, 60_000, 100);
    a.order(a.west, 115, 160, 60_000, 100);
    a.tick(20);

    const b = await flowBoard();
    b.order(b.west, 115, 160, 60_000, 100);
    b.order(b.west, 115, 40, 60_000, 100);
    b.tick(20);

    expect(a.west.numTilesOwned()).toBe(b.west.numTilesOwned());
    expect(Math.abs(a.west.troops() - b.west.troops())).toBeLessThanOrEqual(2);
  });

  it("Scenario 3: 3:1 and 5:1 local superiority steamrolls decisively faster than 1:1", async () => {
    const even = await flowBoard({ westTroops: 200_000, eastTroops: 200_000 });
    even.order(even.west, 130, 100, 160_000, 0);
    // Before same-turn dispatch, a 20-tick sample included one idle tick.
    // Preserve the original 19 combat steps and also check the full two seconds.
    even.tick(19);
    const evenGained = even.west.numTilesOwned() - 20_000;

    const threeToOne = await flowBoard({
      westTroops: 600_000,
      eastTroops: 200_000,
    });
    threeToOne.order(threeToOne.west, 130, 100, 480_000, 0);
    threeToOne.tick(19);
    const threeGained = threeToOne.west.numTilesOwned() - 20_000;

    const fiveToOne = await flowBoard({
      westTroops: 1_000_000,
      eastTroops: 200_000,
    });
    fiveToOne.order(fiveToOne.west, 130, 100, 800_000, 0);
    fiveToOne.tick(19);
    const fiveGained = fiveToOne.west.numTilesOwned() - 20_000;

    expect(threeGained).toBeGreaterThan(evenGained * 2.5);
    expect(fiveGained).toBeGreaterThan(threeGained * 1.15);
    for (const board of [even, threeToOne, fiveToOne]) board.tick();
    expect(even.west.numTilesOwned() - 20000).toBe(1200);
    expect(threeToOne.west.numTilesOwned() - 20000).toBe(2999);
    expect(fiveToOne.west.numTilesOwned() - 20000).toBeGreaterThan(2999 * 1.15);
    even.assertConserved();
    threeToOne.assertConserved();
    fiveToOne.assertConserved();
  });

  it("Scenario 4: repeated clicks at same sector naturally stack and penetrate deeper", async () => {
    const single = await flowBoard({
      westTroops: 250_000,
      eastTroops: 200_000,
    });
    single.order(single.west, 125, 100, 40_000, 100);
    single.tick(30);

    const stacked = await flowBoard({
      westTroops: 250_000,
      eastTroops: 200_000,
    });
    stacked.order(stacked.west, 125, 100, 40_000, 100);
    stacked.tick(1);
    stacked.order(stacked.west, 125, 100, 40_000, 100);
    stacked.tick(1);
    stacked.order(stacked.west, 125, 100, 40_000, 100);
    stacked.tick(28);

    expect(stacked.west.numTilesOwned()).toBeGreaterThan(
      single.west.numTilesOwned() + 40,
    );
    single.assertConserved();
    stacked.assertConserved();
  });

  it("Scenario 5: 1-pixel enemy cut inside an 8x8 block completely isolates both halves", async () => {
    const { g, west, east, tick, order, regionMass, assertConserved } =
      await flowBoard({ westTroops: 200_000, eastTroops: 200_000 });

    // East slices a 1-pixel-wide horizontal strip across West at y=100 (inside block row 12!).
    for (let x = 0; x < 100; x++) {
      east.conquer(g.ref(x, 100));
    }

    const northBefore = regionMass(west, (_x, y) => y < 100);
    const southBefore = regionMass(west, (_x, y) => y > 100);

    // West rallies hard in North half (x=50, y=50): ZERO troops may cross y=100 from South!
    order(west, 50, 50, 150_000, 100, "quick");
    tick(25);

    const northAfter = regionMass(west, (_x, y) => y < 100);
    const southAfter = regionMass(west, (_x, y) => y > 100);
    expect(Math.abs(northAfter - northBefore)).toBeLessThan(1e-3);
    expect(Math.abs(southAfter - southBefore)).toBeLessThan(1e-3);
    assertConserved();
  });

  it("Scenario 6: fortified hold concentrates troops, resists attack, and immediately fuels counterattack", async () => {
    const { west, east, flow, tile, tick, order, assertConserved } =
      await flowBoard({ westTroops: 200_000, eastTroops: 200_000 });

    // East fortifies center (x=105, y=100) for 20 ticks before West attacks.
    const meanEast = east.troops() / east.numTilesOwned();
    order(east, 105, 100, 140_000, 100, "quick");
    tick(20);
    const fortifiedDensity = flow.field.tileDensity(tile(105, 100));
    expect(fortifiedDensity).toBeGreaterThan(meanEast * 1.8);

    // West launches 100% push directly into East's fortified line vs an unfortified control.
    const unfortified = await flowBoard({
      westTroops: 200_000,
      eastTroops: 200_000,
    });
    order(west, 115, 100, 80_000, 100);
    unfortified.order(unfortified.west, 115, 100, 80_000, 100);
    tick(15);
    unfortified.tick(15);

    // West takes fewer tiles against East's fortified position!
    expect(west.numTilesOwned()).toBeLessThan(unfortified.west.numTilesOwned());

    // Now East counterattacks immediately from its fortified center!
    const eastBeforeCounter = east.numTilesOwned();
    order(east, 85, 100, 100_000, 100);
    tick(15);
    expect(east.numTilesOwned()).toBeGreaterThan(eastBeforeCounter + 30);
    assertConserved();
  });

  it("Performance benchmark: FlowEngine 10Hz tick budget on 2000x1800 macro scale", async () => {
    // Construct a lightweight synthetic 1000x1000 terrain grid (15,625 8x8 cells)
    // and extrapolate/measure direct FlowTopology + FlowField + FlowTransport cost.
    const { FlowTopology } =
      await import("@openfront/engine/flow/FlowTopology");
    const { FlowField } = await import("@openfront/engine/flow/FlowField");
    const { FlowTransport } =
      await import("@openfront/engine/flow/FlowTransport");

    const W = 2000;
    const H = 1800;
    const ownerBuf = new Uint16Array(W * H);
    // Split map into 16 players (4x4 grid of 500x450 blocks).
    for (let y = 0; y < H; y++) {
      const py = Math.min(3, Math.floor(y / 450));
      for (let x = 0; x < W; x++) {
        const px = Math.min(3, Math.floor(x / 500));
        ownerBuf[y * W + x] = py * 4 + px + 1;
      }
    }

    const fakeMap = {
      width: () => W,
      height: () => H,
      ref: (x: number, y: number) => y * W + x,
      x: (r: number) => r % W,
      y: (r: number) => Math.floor(r / W),
      isLand: () => true,
      isImpassable: () => false,
      ownerID: (r: number) => ownerBuf[r],
      terrainType: () => TerrainType.Plains,
      neighbors4: (r: number, out: number[]) => {
        let c = 0;
        const x = r % W;
        const y = (r - x) / W;
        if (y > 0) out[c++] = r - W;
        if (y + 1 < H) out[c++] = r + W;
        if (x > 0) out[c++] = r - 1;
        if (x + 1 < W) out[c++] = r + 1;
        return c;
      },
    } as unknown as ConstructorParameters<typeof FlowTopology>[0];

    const t0 = performance.now();
    const topo = new FlowTopology(fakeMap, 8);
    const buildMs = performance.now() - t0;

    const field = new FlowField(topo);
    const players: Player[] = [];
    for (let i = 1; i <= 16; i++) {
      const id = i;
      players.push({
        smallID: () => id,
        isAlive: () => true,
        numTilesOwned: () => 500 * 450,
        troops: () => 200_000,
      } as unknown as Player);
    }
    field.initializePlayers(players);
    const transport = new FlowTransport(field);

    // Give 4 active players PushDirectives to benchmark live BFS + 3-substep advection!
    const pushes = new Map<
      number,
      import("@openfront/engine/flow/FlowDirectives").PushDirective[]
    >();
    for (let id = 1; id <= 4; id++) {
      pushes.set(id, [
        {
          id,
          ownerID: id,
          targetID: id + 4,
          aimTile: 450 * W + (id - 1) * 500 + 250,
          aimX: (id - 1) * 500 + 250,
          aimY: 450,
          focus: 1,
          budgetInitial: 100_000,
          budgetRemaining: 100_000,
          arrived: false,
          idleTicks: 0,
          breachX: 0,
          breachY: 0,
          hasBreach: false,
        },
      ]);
    }
    const emptyHolds = new Map();

    // Warmup + 10 ticks timing.
    transport.stepAll(players, pushes, emptyHolds);
    const times: number[] = [];
    for (let k = 0; k < 10; k++) {
      const s = performance.now();
      transport.stepAll(players, pushes, emptyHolds);
      times.push(performance.now() - s);
    }
    const avgMs = times.reduce((a, b) => a + b, 0) / times.length;
    const maxMs = Math.max(...times);
    console.log(
      `[FlowV2 2000x1800 Bench] cells=${topo.numCells} build=${buildMs.toFixed(1)}ms avgStep=${avgMs.toFixed(2)}ms maxStep=${maxMs.toFixed(2)}ms`,
    );

    expect(topo.numCells).toBe(56_250);
    // Must stay comfortably inside a 10Hz (100ms) tick budget!
    expect(avgMs).toBeLessThan(40);
  });
});
