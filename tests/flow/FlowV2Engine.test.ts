import {
  PlayerInfo,
  PlayerType,
  TerrainType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { Executor } from "@openfront/engine/execution/ExecutionManager";
import type { FlowEngine } from "@openfront/engine/flow/FlowEngine";
import { FlowFrontVisuals } from "@openfront/engine/flow/FlowFrontVisuals";
import type { Player } from "@openfront/engine/game/Game";
import { describe, expect, it, vi } from "vitest";
import { setup } from "../util/Setup";
import { UseRealAttackLogic } from "../util/TestConfig";

async function flowBoard({
  river = false,
  empty = false,
  westType = PlayerType.Human,
  westTroops = 200_000,
  eastTroops = 200_000,
}: {
  river?: boolean;
  empty?: boolean;
  westType?: PlayerType;
  westTroops?: number;
  eastTroops?: number;
} = {}) {
  const g = await setup(
    "big_plains",
    { customAllianceDuration: 0, disabledUnits: Object.values(UnitType) },
    [
      new PlayerInfo("West", westType, "client01", "player01"),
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

  // Direct engine calls specify a count. Client orders below encode a ratio.
  const pushWest = (y: number, troops: number) =>
    flow.issuePush(west, east.smallID(), troops, tile(150, y), 100)!;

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
      expect(p.troops()).toBe(Math.round(expected));
      const army = flow.armyBreakdown(p);
      expect(Math.round(army.free + army.guard + army.attacking)).toBe(
        p.troops(),
      );
      const actual = exact.get(id) ?? 0;
      expect(Math.abs(actual - expected)).toBeLessThan(1e-4);
      const balances = [
        flow.field.freeMass(id),
        ...flow.activeHolds(id).map((h) => h.reserve),
        ...flow.activePushes(id).map((d) => d.budgetRemaining),
      ];
      expect(Math.min(...balances)).toBeGreaterThanOrEqual(0);
      const accounted = balances.reduce((sum, mass) => sum + mass, 0);
      expect(Math.abs(accounted - expected)).toBeLessThan(1e-3);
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
    pushWest,
    regionMass,
    assertConserved,
  };
}

describe("FlowV2 spatial troop flow engine", () => {
  it("reports only the strongest connected edge per live order without changing the field", async () => {
    const { west, east, flow, tile, pushWest, assertConserved } =
      await flowBoard({ river: true });
    const north = pushWest(98, 40_000);
    const south = pushWest(102, 30_000);
    flow.view();
    const before = flow.armyBreakdown(west);
    const contacts = flow.incomingPressure(east);
    expect(contacts).toHaveLength(2);
    for (const [i, order] of [north, south].entries()) {
      const y = i === 0 ? 98 : 102;
      const line = flow.field
        .projection(west.smallID(), order.sourceTile!)
        .fronts.get(order)!.line;
      expect(contacts[i]).toEqual({
        enemyID: west.smallID(),
        orderID: order.id,
        remaining: order.budgetRemaining,
        source: tile(99, y),
        contact: tile(100, y),
        force: Math.max(...line.map((edge) => edge.force)),
      });
    }
    expect(flow.defenseAt(tile(99, 100))).toBe(0);
    expect(flow.armyBreakdown(west)).toEqual(before);
    expect(flow.view()).toBeUndefined();
    flow.cancelPush(west, `flow:${north.id}`);
    expect(flow.incomingPressure(east)).toEqual([contacts[1]]);
    assertConserved();
  });

  it("charges an exact nation push entirely to free troops even on a held departure line", async () => {
    const { west, flow, tile, tick, pushWest, assertConserved } =
      await flowBoard({ westType: PlayerType.Nation });
    const id = west.smallID();
    const wall = flow.issueHold(west, tile(99, 30), 120_000, 100)!;
    tick(8);
    const { reserve, targetReserve } = wall;
    const before = flow.field.freeMass(id);
    expect(reserve).toBeGreaterThan(0);
    const push = pushWest(30, 17_321);
    expect(push.budgetInitial).toBe(17_321);
    expect(flow.field.freeMass(id)).toBeCloseTo(before - 17_321, 6);
    expect(wall).toMatchObject({ reserve, targetReserve });
    assertConserved();
  });

  it("quotes a second push without spending, extending a lane or dirtying the view", async () => {
    const { west, east, flow, tile, pushWest, assertConserved } =
      await flowBoard({ westTroops: 1_000_000 });
    const first = pushWest(30, 400_000);
    const army = flow.armyBreakdown(west);
    expect(army).toEqual({
      free: 600_000,
      guard: 0,
      attacking: 400_000,
      singleBank: true,
    });
    flow.view();
    const quote = (y: number) =>
      flow.planPush(west, east.smallID(), 500_000, tile(170, y), 100, 0.5)!;
    const extension = quote(30);
    expect(extension.directive.aimTile).toBe(tile(170, 30));
    expect(first.aimTile).toBe(tile(150, 30));
    expect(first.budgetRemaining).toBe(400_000);
    const second = quote(160);
    expect(quote(160)).toEqual(second);
    expect(second.budget).toBe(300_000);
    expect(flow.field.isViewDirty()).toBe(false);
    expect(flow.armyBreakdown(west)).toEqual(army);
    expect(flow.activePushes(west.smallID())).toHaveLength(1);

    const sent = flow.issuePush(
      west,
      east.smallID(),
      500_000,
      tile(170, 160),
      100,
      0.5,
    )!;
    expect(sent.id).toBe(second.directive.id);
    expect(sent.budgetRemaining).toBe(second.budget);
    expect(flow.armyBreakdown(west)).toEqual({
      ...army,
      free: 300_000,
      attacking: 700_000,
    });
    assertConserved();
  });

  it("exports once while quiet and immediately after a lock or cancellation", async () => {
    const { flow, tick, west, pushWest, tile } = await flowBoard();
    const exportView = vi.spyOn(flow.field, "exportDensityView");
    const first = flow.view()!;
    expect(first).toBeInstanceOf(Uint8Array);
    for (let i = 0; i < 10; i++) {
      tick();
      expect(flow.view()).toBeUndefined();
    }
    expect(exportView).toHaveBeenCalledTimes(1);
    const push = pushWest(30, 40_000);
    expect(flow.field.isViewDirty()).toBe(true);
    const front = tile(99, 30);
    expect(flow.view()![front]).toBeGreaterThan(first[front]);
    expect(flow.view()).toBeUndefined();
    expect(flow.cancelPush(west, `flow:${push.id}`)).toBe(true);
    expect(flow.view()![front]).toBe(first[front]);
    expect(exportView).toHaveBeenCalledTimes(3);
    exportView.mockRestore();
  });

  it("locks the second slider order against free troops and merges only its own reinforcements", async () => {
    const { west, flow, order, tick, assertConserved } = await flowBoard({
      westTroops: 100_000,
    });
    const id = west.smallID();
    order(west, 150, 30, 40_000);
    order(west, 150, 160, 50_000);
    tick();
    const [north, south] = flow.activePushes(id);
    expect([north.budgetInitial, south.budgetInitial]).toEqual([
      40_000, 30_000,
    ]);
    expect(flow.field.freeMass(id)).toBeCloseTo(30_000, 6);
    assertConserved();
    const remaining = north.budgetRemaining;
    order(west, 152, 161, west.troops() * 0.5);
    tick();
    expect(flow.activePushes(id)).toHaveLength(2);
    expect(south.budgetInitial).toBe(45_000);
    expect(north.budgetRemaining).toBeLessThanOrEqual(remaining);
    expect(north.budgetInitial).toBe(40_000);
    expect(flow.field.freeMass(id)).toBeCloseTo(15_000, 6);
    assertConserved();
  });

  it("merges explicit reinforcements immediately without moving troops between fronts", async () => {
    const { west, flow, pushWest, tick, assertConserved } = await flowBoard({
      westTroops: 100_000,
    });
    const id = west.smallID();
    const north = pushWest(30, 40_000);
    const south = pushWest(160, 30_000);
    expect(flow.field.freeMass(id)).toBeCloseTo(30_000, 6);
    assertConserved();
    tick();
    const before = [north.budgetRemaining, south.budgetRemaining];
    expect(pushWest(161, 15_000)).toBe(south);
    expect(flow.activePushes(id)).toHaveLength(2);
    expect(north.budgetRemaining).toBe(before[0]);
    expect(south.budgetRemaining).toBeCloseTo(before[1] + 15_000, 6);
    expect(flow.field.freeMass(id)).toBeCloseTo(15_000, 6);
    assertConserved();
  });

  it("applies the slider fraction independently on each island", async () => {
    const { west, flow, tile, order, tick, assertConserved } = await flowBoard({
      river: true,
      westTroops: 199_000,
    });
    const id = west.smallID();
    expect(flow.armyBreakdown(west).singleBank).toBe(false);
    order(west, 150, 30, west.troops() * 0.5);
    order(west, 150, 160, west.troops() * 0.5);
    tick();
    const [north, south] = flow.activePushes(id);
    expect(north.budgetInitial).toBeCloseTo(50_000, 6);
    expect(south.budgetInitial).toBeCloseTo(49_500, 6);
    expect(flow.field.freeMass(id, tile(50, 30))).toBeCloseTo(50_000, 6);
    expect(flow.field.freeMass(id, tile(50, 160))).toBeCloseTo(49_500, 6);
    assertConserved();
  });

  it("returns only the surviving reserve to its own bank on cancellation and recall", async () => {
    const { west, flow, tile, pushWest, tick, assertConserved } =
      await flowBoard({ river: true, westTroops: 199_000 });
    const id = west.smallID();
    const n = tile(50, 30);
    const s = tile(50, 160);
    const north = pushWest(30, 40_000);
    const south = pushWest(160, 30_000);
    tick();
    const total = flow.field.totalMass(id);
    const northMass = 60_000 + north.budgetRemaining;
    const southMass = 69_000 + south.budgetRemaining;
    expect(northMass).toBeLessThan(100_000);
    expect(southMass).toBeLessThan(99_000);
    expect(flow.cancelPush(west, `flow:${south.id}`)).toBe(true);
    expect(flow.cancelPush(west, `flow:${south.id}`)).toBe(false);
    expect(flow.field.freeMass(id, s)).toBeCloseTo(southMass, 6);
    expect(flow.field.freeMass(id, n)).toBeCloseTo(60_000, 6);
    assertConserved();

    const rally = flow.issueHold(west, n, 20_000, 100)!;
    // Option Q1 = A: local rally does not cancel active pushes.
    expect(flow.activePushes(id)).toHaveLength(1);
    expect(
      flow.field.freeMass(id, n) + rally.reserve + north.budgetRemaining,
    ).toBeCloseTo(northMass, 6);
    expect(flow.field.freeMass(id, s)).toBeCloseTo(southMass, 6);
    expect(flow.field.totalMass(id)).toBeCloseTo(total, 6);
    assertConserved();
  });

  it("releases a cut-off push on its own bank as soon as only the other bank still borders the target", async () => {
    const { west, east, flow, tile, pushWest, tick, assertConserved } =
      await flowBoard();
    const id = west.smallID();
    const north = pushWest(30, 40_000);
    const south = pushWest(160, 30_000);
    for (let x = 0; x < 100; x++) west.relinquish(tile(x, 100));
    const n = tile(50, 30);
    const s = tile(50, 160);
    const northMass = flow.field.freeMass(id, n) + north.budgetRemaining;
    const southFree = flow.field.freeMass(id, s);
    const total = flow.field.totalMass(id);
    const remaining = south.budgetRemaining;
    for (let y = 0; y < 100; y++) east.relinquish(tile(100, y));
    tick();
    expect(flow.activePushes(id).map((p) => p.id)).toEqual([south.id]);
    expect(south.budgetRemaining).toBeLessThan(remaining);
    expect(flow.field.freeMass(id, n)).toBeCloseTo(northMass, 6);
    expect(flow.field.freeMass(id, s)).toBeCloseTo(southFree, 6);
    expect(total - flow.field.totalMass(id)).toBeCloseTo(
      remaining - south.budgetRemaining,
      6,
    );
    assertConserved();
  });

  it("uses only free troops remotely and takes the same fraction of free and guard troops locally", async () => {
    const { west, flow, tile, pushWest, tick, assertConserved } =
      await flowBoard();
    const id = west.smallID();
    const guard = flow.issueHold(west, tile(95, 30), 100_000, 100, "quick")!;
    tick(8);
    const reserve = guard.reserve;
    const free = flow.field.freeMass(id);
    expect(reserve).toBeGreaterThan(0);
    const remote = pushWest(160, 20_000);
    expect(guard.reserve).toBeCloseTo(reserve, 6);
    expect(flow.field.freeMass(id)).toBeCloseTo(free - 20_000, 6);
    assertConserved();

    // A 10% probe out of the guarded line must leave 90% of both pools.
    const local = pushWest(30, 18_000);
    expect(local.budgetRemaining).toBeCloseTo(18_000, 6);
    expect(remote.budgetRemaining).toBeCloseTo(20_000, 6);
    expect(guard.reserve).toBeCloseTo(0.9 * reserve, 6);
    expect(flow.field.freeMass(id)).toBeCloseTo(0.9 * (free - 20_000), 6);
    assertConserved();
  });

  it("caps a gathering guard at 4x and releases its reserve over the last 30 ticks", async () => {
    const { west, flow, tile, tick, assertConserved } = await flowBoard();
    const id = west.smallID();
    const guard = flow.issueHold(west, tile(95, 30), 140_000, 100, "quick")!;
    const mean = west.troops() / west.numTilesOwned();
    tick();
    const first = flow.field.tileDensity(guard.anchorTile);
    tick(7);
    expect(flow.field.tileDensity(guard.anchorTile)).toBeGreaterThan(first);
    for (const t of guard.tiles) {
      expect(flow.field.tileDensity(t)).toBeLessThanOrEqual(4 * mean + 1e-6);
    }
    const plateau = guard.reserve;
    expect(plateau).toBeGreaterThan(0);
    tick(guard.holdTicks - 30 - guard.age);
    expect(guard.reserve).toBeCloseTo(plateau, 6);
    for (let i = 0; i < 30; i++) {
      const before = flow.field.freeMass(id);
      tick();
      const released = flow.field.freeMass(id) - before;
      expect(released).toBeGreaterThan(0);
      expect(released).toBeLessThan(plateau / 10);
      assertConserved();
    }
    expect(flow.activeHolds(id)).toHaveLength(0);
    expect(flow.field.freeMass(id)).toBeCloseTo(200_000, 6);
    expect(flow.field.tileDensity(guard.anchorTile)).toBeCloseTo(mean, 6);
  });

  it("distributes only new recruits by island area and never rebalances existing troops", async () => {
    const { west, flow, tile, tick, assertConserved } = await flowBoard({
      river: true,
      westTroops: 199_000,
    });
    const id = west.smallID();
    const n = tile(50, 30);
    const s = tile(50, 160);
    // Establish unequal densities on the 10,000 and 9,900 tile islands.
    flow.field.addTileMass(n, id, 20_000);
    flow.field.syncToPlayerLedger(west);
    tick();
    expect(flow.field.freeMass(id, n)).toBeCloseTo(120_000, 6);
    expect(flow.field.freeMass(id, s)).toBeCloseTo(99_000, 6);
    for (let i = 1; i <= 3; i++) {
      west.addTroops(1_990);
      tick();
      expect(flow.field.freeMass(id, n)).toBeCloseTo(120_000 + 1_000 * i, 6);
      expect(flow.field.freeMass(id, s)).toBeCloseTo(99_000 + 990 * i, 6);
      assertConserved();
    }
  });

  it("projects the active front while keeping the rear uniform across both orders", async () => {
    const { west, flow, tile, pushWest, tick, regionMass, assertConserved } =
      await flowBoard();
    const id = west.smallID();
    const north = pushWest(30, 50_000);
    for (let step = 0; step < 12; step++) {
      if (step === 4) pushWest(160, 50_000);
      if (step === 8) flow.cancelPush(west, `flow:${north.id}`);
      tick();
      const rear = flow.field.tileDensity(tile(5, 30));
      expect(flow.field.tileDensity(tile(5, 160))).toBeCloseTo(rear, 6);
      expect(flow.field.tileDensity(tile(30, 90))).toBeCloseTo(rear, 6);
      const [front] = flow.activePushes(id);
      expect(flow.field.tileDensity(front.sourceTile!)).toBeGreaterThan(rear);
      const pixels = flow.field.exportDensityView([west]);
      expect(pixels[front.sourceTile!]).toBeGreaterThan(pixels[tile(5, 30)]);
      expect(regionMass(west, () => true)).toBeCloseTo(
        flow.field.totalMass(id),
        4,
      );
      assertConserved();
    }
  });

  it("keeps a full order's aim and budget unchanged when an unfunded click would extend its lane", async () => {
    const { west, east, flow, tile, assertConserved } = await flowBoard();
    const first = flow.issuePush(
      west,
      east.smallID(),
      200_000,
      tile(120, 75),
      100,
    )!;
    expect(
      flow.issuePush(west, east.smallID(), 50_000, tile(170, 75), 100),
    ).toBe(first);
    expect(first.aimTile).toBe(tile(120, 75));
    expect(first.budgetInitial).toBe(200_000);
    expect(flow.field.freeMass(west.smallID())).toBe(0);
    assertConserved();
  });

  it("splits a painted guard at a cut and releases the disconnected part on its own bank", async () => {
    const { g, west, flow, tile, tick, assertConserved } = await flowBoard();
    const id = west.smallID();
    const h = flow.issueHold(west, tile(80, 97), 120_000, 100, "quick")!;
    tick(8);
    const perTile = h.reserve / h.tiles.size;
    const detached = [...h.tiles].filter((t) => g.y(t) > 100).length;
    expect(detached).toBeGreaterThan(0);
    for (let x = 0; x < 100; x++) west.relinquish(tile(x, 100));
    const before = flow.field.freeMass(id, tile(80, 120));
    tick();
    expect([...h.tiles].every((t) => g.y(t) < 100)).toBe(true);
    expect(h.reserve).toBeCloseTo(perTile * h.tiles.size, 6);
    expect(flow.field.freeMass(id, tile(80, 120))).toBeCloseTo(
      before + perTile * detached,
      6,
    );
    expect(flow.field.totalMass(id)).toBeCloseTo(200_000, 6);
    assertConserved();
  });

  it("draws from both overlapping guards on the local slider order without touching another guard", async () => {
    const { west, east, flow, tile, tick, order, assertConserved } =
      await flowBoard();
    const id = west.smallID();
    const [a, b, remote] = [32, 36, 160].map((y) =>
      flow.issueHold(west, tile(94, y), 140_000, 100, "quick")!,
    );
    tick(8);
    const before = [a.reserve, b.reserve, remote.reserve];
    const free = flow.field.freeMass(id);
    const army = flow.armyBreakdown(west);
    expect(army.guard).toBeCloseTo(before[0] + before[1] + before[2], 6);
    const plan = flow.planPush(
      west,
      east.smallID(),
      20_000,
      tile(150, 34),
      100,
      0.1,
    )!;
    expect(plan.budget).toBeCloseTo((free + before[0] + before[1]) * 0.1, 6);
    expect(flow.armyBreakdown(west)).toEqual(army);
    expect(Math.min(...before)).toBeGreaterThan(0);
    expect(flow.field.tileDensity(tile(99, 34))).toBeLessThanOrEqual(40);
    order(west, 150, 34, 20_000);
    tick();
    expect(flow.activePushes(id)[0].budgetInitial).toBeCloseTo(
      (free + before[0] + before[1]) * 0.1,
      6,
    );
    expect(a.reserve).toBeCloseTo(before[0] * 0.9, 6);
    expect(b.reserve).toBeCloseTo(before[1] * 0.9, 6);
    expect(remote.reserve).toBeCloseTo(before[2], 6);
    expect(flow.field.freeMass(id)).toBeCloseTo(free * 0.9, 6);
    assertConserved();
  });

  it("retreats a collapsing guard locally without a density spike or a stale anchor", async () => {
    const { g, west, east, flow, tile, tick, assertConserved } =
      await flowBoard();
    const id = west.smallID();
    const h = flow.issueHold(west, tile(99, 30), 140_000, 100, "quick")!;
    tick(8);
    const byColumn = [...h.tiles].sort((a, b) => g.x(b) - g.x(a));
    const last = byColumn.pop()!;
    const perTile = h.reserve / h.tiles.size;
    for (const t of byColumn) east.conquer(t);
    expect(h.reserve).toBeCloseTo(perTile, 6);
    expect(flow.field.tileDensity(last)).toBeLessThanOrEqual(
      (4 * west.troops()) / west.numTilesOwned(),
    );
    east.conquer(last);
    expect(flow.activeHolds(id)).toHaveLength(0);
    expect(flow.defenseAnchors(west)).toEqual([]);
    expect(flow.field.freeMass(id)).toBeCloseTo(200_000, 6);
    assertConserved();
  });

  it("keeps simultaneous attrition, growth, combat and cancellation balanced on every tick", async () => {
    const { west, east, flow, tile, pushWest, tick, assertConserved } =
      await flowBoard();
    const id = west.smallID();
    const hold = flow.issueHold(west, tile(95, 100), 140_000, 100, "quick")!;
    tick(8);
    const north = pushWest(30, 60_000);
    const south = pushWest(160, 50_000);
    const initial = [
      hold.reserve,
      north.budgetRemaining,
      south.budgetRemaining,
      flow.field.freeMass(id),
    ];
    west.removeTroops(20_000);
    flow.finishTick();
    expect(hold.reserve).toBeCloseTo(initial[0] * 0.9, 6);
    expect(north.budgetRemaining).toBeCloseTo(initial[1] * 0.9, 6);
    expect(south.budgetRemaining).toBeCloseTo(initial[2] * 0.9, 6);
    expect(flow.field.freeMass(id)).toBeCloseTo(initial[3] * 0.9, 6);
    flow.issuePush(east, id, 120_000, tile(60, 100), 100);
    for (let step = 0; step < 30; step++) {
      const before = flow.field.totalMass(id);
      const free = flow.field.freeMass(id);
      west.addTroops(113);
      flow.finishTick();
      expect(flow.field.freeMass(id)).toBeCloseTo(free + 113, 6);
      if (step === 12)
        expect(flow.cancelPush(west, `flow:${south.id}`)).toBe(true);
      tick();
      expect(flow.field.totalMass(id)).toBeLessThan(before + 113);
      assertConserved();
    }
  });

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
    "a home tap rallies locally at focus %i without canceling the ongoing push",
    async (focus) => {
      const { west, flow, tile, order, tick, assertConserved } =
        await flowBoard();
      order(west, 143, 60, 80000, focus);
      tick(3);
      expect(flow.pushOrders(west)).toHaveLength(1);
      order(west, 80, 60, 40000, 0);
      tick();
      expect(flow.pushOrders(west)).toHaveLength(1);
      expect(flow.activeHolds(west.smallID())[0]).toMatchObject({
        kind: "rally",
        anchorTile: tile(80, 60),
      });
      assertConserved();
    },
  );

  it("draws and rallies locally without canceling active fronts", async () => {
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
    expect(flow.activePushes(west.smallID()).map((p) => p.id)).toEqual(
      pushes.map((p) => p.id),
    );
    expect(south.budgetRemaining).toBeLessThan(before);
    assertConserved();
  });

  it("never recalls active columns on home taps across a cut", async () => {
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
    expect(flow.activePushes(west.smallID())).toHaveLength(2);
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

  it("caps an overcommitted second front without reducing the first order", async () => {
    const { west, east, flow, tile, tick, assertConserved } = await flowBoard();
    const push = (y: number) =>
      flow.issuePush(west, east.smallID(), 160000, tile(145, y), 100)!;
    const north = push(30);
    const south = push(165);
    expect(north.id).not.toBe(south.id);
    expect(west.troops()).toBe(200000);
    expect(north.budgetRemaining).toBe(160_000);
    expect(south.budgetRemaining).toBe(40_000);
    expect(flow.field.freeMass(west.smallID())).toBeCloseTo(0, 6);
    assertConserved();
    tick(3);
    expect(north.budgetInitial).toBe(160_000);
    expect(south.budgetInitial).toBe(40_000);
    const paid = [north, south].map((d) => d.budgetInitial - d.budgetRemaining);
    expect(paid.every((x) => x > 0)).toBe(true);
    expect(push(30).id).toBe(north.id);
    expect(north.budgetInitial).toBe(160_000);
    expect(south.budgetInitial).toBe(40_000);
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

  it("keeps committed troops on the departure bank and splits only free troops after a cut", async () => {
    const { west, east, flow, tile, tick, regionMass, assertConserved } =
      await flowBoard({
        empty: true,
      });
    flow.issuePush(west, 0, 90000, tile(130, 15), 100);
    flow.issuePush(west, 0, 90000, tile(130, 85), 100);
    for (let x = 0; x < 100; x++) east.conquer(tile(x, 100));
    const id = west.smallID();
    const northFree = flow.field.freeMass(id, tile(50, 15));
    const southFree = flow.field.freeMass(id, tile(50, 185));
    expect(northFree).toBeGreaterThan(0);
    expect(southFree).toBeGreaterThan(0);
    expect(northFree + southFree).toBeCloseTo(20_000, 5);
    const north = () => regionMass(west, (_x, y) => y < 100);
    const south = () => regionMass(west, (_x, y) => y > 100);
    tick();
    const pushes = flow.activePushes(id);
    expect(pushes.map((p) => p.budgetInitial)).toEqual([90_000, 90_000]);
    const locked = pushes.reduce((sum, p) => sum + p.budgetRemaining, 0);
    expect(north()).toBeCloseTo(northFree + locked, 5);
    expect(south()).toBeCloseTo(southFree, 5);
    expect(flow.field.freeMass(id, tile(50, 15))).toBeCloseTo(northFree, 5);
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
    const beforeStep = even.west.numTilesOwned();
    for (const board of [even, threeToOne, fiveToOne]) board.tick();
    expect(even.west.numTilesOwned()).toBeGreaterThanOrEqual(beforeStep);
    // Uniform regional backing gives all 200 lanes identical pressure (flat straight line).
    const rowsAdvanced = Math.floor(
      (threeToOne.west.numTilesOwned() - 20_000) / 200,
    );
    expect(rowsAdvanced).toBeGreaterThanOrEqual(20);
    const front = Array.from({ length: 200 }, (_, y) =>
      [99 + rowsAdvanced, 100 + rowsAdvanced].map((x) =>
        threeToOne.g.ownerID(threeToOne.tile(x, y)),
      ),
    );
    expect(
      front.every(
        ([last, next]) =>
          last === threeToOne.west.smallID() &&
          next === threeToOne.east.smallID(),
      ),
    ).toBe(true);
    expect(threeToOne.west.numTilesOwned() - 20_000).toBe(rowsAdvanced * 200);
    expect(fiveToOne.west.numTilesOwned() - 20_000).toBeGreaterThan(
      (threeToOne.west.numTilesOwned() - 20_000) * 1.15,
    );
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
    const { FlowTopology } =
      await import("@openfront/engine/flow/FlowTopology");
    const { FlowField } = await import("@openfront/engine/flow/FlowField");
    const { FlowTransport, contacts } =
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
      euclideanDistSquared: (a: number, b: number) =>
        ((a % W) - (b % W)) ** 2 + (Math.floor(a / W) - Math.floor(b / W)) ** 2,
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
      const x0 = ((id - 1) % 4) * 500;
      const y0 = Math.floor((id - 1) / 4) * 450;
      const border = Array.from(
        { length: 500 },
        (_, dx) => (y0 + 449) * W + x0 + dx,
      );
      players.push({
        tiles: () => ({
          forEach: (visit: (t: number) => void) => {
            for (let y = y0; y < y0 + 450; y++)
              for (let x = x0; x < x0 + 500; x++) visit(y * W + x);
          },
        }),
        borderTiles: () => border,
        smallID: () => id,
        isAlive: () => true,
        numTilesOwned: () => 500 * 450,
        troops: () => 200_000,
      } as unknown as Player);
    }
    field.initializePlayers(players);
    const transport = new FlowTransport(field);

    // Exercise four real projections on 500-tile borders, including cold
    // projection caches each tick (as on a constantly moving front).
    const pushes = field.pushes;
    for (let id = 1; id <= 4; id++) {
      const sourceTile = 449 * W + (id - 1) * 500 + 250;
      field.adjustFree(id, field.region(id, sourceTile), -100_000);
      pushes.set(id, [
        {
          id,
          ownerID: id,
          targetID: id + 4,
          sourceTile,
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
    const emptyHolds = field.holds;

    // Warmup + 10 ticks timing.
    transport.stepAll(players, pushes, emptyHolds);
    expect(field.tileDensity(449 * W + 250)).toBeGreaterThan(
      field.tileDensity(250),
    );
    const times: number[] = [];
    for (let k = 0; k < 10; k++) {
      for (const id of pushes.keys()) field.invalidate(id);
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

    // Isolate just the additional work on four full-width combat fronts.
    // Reuse projected contacts, just as the combat pass does. The median
    // of timed batches keeps a single GC pause out of the tick estimate.
    const visuals = new FlowFrontVisuals(fakeMap);
    const line = [...pushes.values()].flatMap(([d]) =>
      contacts(field, players[d.ownerID - 1], { ...d, focus: 0 }),
    );
    expect(line).toHaveLength(2000);
    const batches: number[] = [];
    for (let batch = 0; batch < 13; batch++) {
      const start = performance.now();
      for (let tick = 0; tick < 20; tick++) {
        visuals.beginTick();
        for (const edge of line) visuals.resisted(edge, edge.force, false);
        visuals.forViewer(1);
      }
      if (batch > 1) batches.push((performance.now() - start) / 20);
    }
    const frontMs = batches.sort((a, b) => a - b)[5];
    console.log(`[Flow fronts] 2000 contacts: ${frontMs.toFixed(3)} ms/tick`);
    expect(visuals.forViewer(1)).toHaveLength(6);
    expect(frontMs).toBeLessThan(0.3);
  });

  it("gives human own-land rallies strong immediate density contrast and stacks nearby clicks cleanly", async () => {
    const { west, flow, tile, tick, assertConserved } = await flowBoard({
      westTroops: 200_000,
      eastTroops: 200_000,
    });
    const mean = west.troops() / west.numTilesOwned();
    const center = tile(60, 100);
    // 20% own-land tap should NOT suffer double-share capping.
    const first = flow.issueHold(west, center, 40_000, 50)!;
    const immediateDensity = flow.field.tileDensity(center);
    expect(immediateDensity).toBeGreaterThan(mean * 1.3);
    tick(5);
    const fullDensity = flow.field.tileDensity(center);
    expect(fullDensity).toBeGreaterThan(mean * 1.9);

    // Clicking nearby stacks into the same rally and visibly deepens concentration.
    const second = flow.issueHold(west, tile(64, 102), 40_000, 50)!;
    expect(second.id).toBe(first.id);
    expect(flow.activeHolds(west.smallID())).toHaveLength(1);
    tick(5);
    expect(flow.field.tileDensity(center)).toBeGreaterThan(fullDensity);
    expect(flow.field.tileDensity(center)).toBeGreaterThan(mean * 2.3);
    assertConserved();
  });

  it("projects a conserved multi-ring interior concentration gradient behind an attacking front", async () => {
    const { west, east, flow, tile, assertConserved } = await flowBoard({
      westTroops: 200_000,
      eastTroops: 200_000,
    });
    flow.issuePush(west, east.smallID(), 100_000, tile(120, 100), 100);
    // Interior pixels 1-3 steps behind the 1px border (x=99) should visibly
    // deepen above the far rear (x=20) while remaining strictly mass-conserved.
    const ring1 = flow.field.tileDensity(tile(98, 100));
    const ring2 = flow.field.tileDensity(tile(97, 100));
    const ring3 = flow.field.tileDensity(tile(96, 100));
    const rear = flow.field.tileDensity(tile(20, 100));
    expect(ring1).toBeGreaterThan(ring2);
    expect(ring2).toBeGreaterThan(ring3);
    expect(ring3).toBeGreaterThan(rear);
    assertConserved();
  });

  it("collapses an O-ring encirclement inward from all four sides at 100% focus", async () => {
    const { g, west, east, flow, tile, tick, assertConserved } =
      await flowBoard({ westTroops: 300_000, eastTroops: 40_000 });
    // Surround a 40x40 enemy pocket centered at (100, 100) with a single connected West ring.
    g.forEachTile((t) => {
      const dx = Math.abs(g.x(t) - 100);
      const dy = Math.abs(g.y(t) - 100);
      if (dx <= 20 && dy <= 20) east.conquer(t);
      else west.conquer(t);
    });
    west.setTroops(300_000);
    east.setTroops(40_000);
    tick();

    const push = flow.issuePush(
      west,
      east.smallID(),
      180_000,
      tile(100, 100),
      100,
    )!;
    const front = flow.field
      .projection(west.smallID(), push.sourceTile!)
      .fronts.get(push)!;
    let northForce = 0;
    let southForce = 0;
    let westForce = 0;
    let eastForce = 0;
    for (const ct of front.line) {
      const x = g.x(ct.dstTile);
      const y = g.y(ct.dstTile);
      if (y === 80) northForce += ct.force;
      if (y === 120) southForce += ct.force;
      if (x === 80) westForce += ct.force;
      if (x === 120) eastForce += ct.force;
    }
    expect(northForce).toBeGreaterThan(10_000);
    expect(southForce).toBeGreaterThan(10_000);
    expect(westForce).toBeGreaterThan(10_000);
    expect(eastForce).toBeGreaterThan(10_000);

    tick(10);
    // All four sides visibly collapse inward around the center.
    expect(g.ownerID(tile(100, 80))).toBe(west.smallID());
    expect(g.ownerID(tile(100, 120))).toBe(west.smallID());
    expect(g.ownerID(tile(80, 100))).toBe(west.smallID());
    expect(g.ownerID(tile(120, 100))).toBe(west.smallID());
    assertConserved();
  });

  it("engages both opposing disconnected banks on a bridge-center click without leaking across cuts", async () => {
    const { g, west, east, flow, tile, tick, assertConserved } =
      await flowBoard({ westTroops: 200_000, eastTroops: 80_000 });
    // West holds Left (x < 80) and Right (x >= 120), completely disconnected by East (80..119).
    g.forEachTile((t) => {
      const x = g.x(t);
      if (x >= 80 && x < 120) east.conquer(t);
      else west.conquer(t);
    });
    west.setTroops(200_000);
    east.setTroops(80_000);
    flow.field.initializePlayers([west, east]);
    tick();

    const id = west.smallID();
    const leftBefore = flow.field.freeMass(id, tile(20, 100));
    const rightBefore = flow.field.freeMass(id, tile(180, 100));
    expect(leftBefore).toBeGreaterThan(80_000);
    expect(rightBefore).toBeGreaterThan(80_000);

    // Single human-slider click in the middle of the corridor engages BOTH disconnected banks.
    flow.issuePush(west, east.smallID(), 100_000, tile(100, 100), 100, 0.5);
    const active = flow.activePushes(id);
    expect(active).toHaveLength(2);
    const xs = active.map((d) => g.x(d.sourceTile!)).sort((a, b) => a - b);
    expect(xs[0]).toBe(79);
    expect(xs[1]).toBe(120);
    // Each bank only spent half of its own local reserve (zero cross-cut transfer).
    expect(flow.field.freeMass(id, tile(20, 100))).toBeCloseTo(
      leftBefore * 0.5,
      4,
    );
    expect(flow.field.freeMass(id, tile(180, 100))).toBeCloseTo(
      rightBefore * 0.5,
      4,
    );

    tick(8);
    expect(g.ownerID(tile(80, 100))).toBe(id);
    expect(g.ownerID(tile(119, 100))).toBe(id);
    assertConserved();
  });

  it("emits split, swallow, and hold_stop tactical highlights for human players", async () => {
    // 1. Split & Swallow: severing an enemy into >= 80 detached tiles emits "split",
    //    and crushing the last tile of an isolated pocket emits "swallow".
    const { west, east, flow, tile, tick } = await flowBoard({
      westTroops: 300_000,
      eastTroops: 200_000,
    });
    // Ensure east is indexed in QuickLandLinks (just as active combat guarantees).
    flow.field.supply.track(east);
    // Cut east horizontally across y=100 (x=100..199), leaving only tile(199, 100) connecting north/south.
    for (let x = 100; x < 199; x++) west.conquer(tile(x, 100));
    tick();
    expect(flow.highlights(west)).toHaveLength(0);

    // Capturing the final bridge tile (199, 100) detaches the ~9,900-tile south half.
    west.conquer(tile(199, 100));
    const splitEvents = flow.highlights(west);
    expect(
      splitEvents.some((e) => e.kind === "split" && e.magnitude >= 80),
    ).toBe(true);

    // Build an isolated 1-tile enemy pocket with 5,000 trapped troops at (50, 50)
    // while east still owns territory elsewhere, then swallow it.
    east.conquer(tile(50, 50));
    flow.field.addTileMass(tile(50, 50), east.smallID(), 5_000);
    flow.field.syncToPlayerLedger(east);
    tick();
    west.conquer(tile(50, 50));
    const swallowEvents = flow.highlights(west);
    expect(
      swallowEvents.some((e) => e.kind === "swallow" && e.magnitude >= 1_000),
    ).toBe(true);

    // 2. Hold Stop: a human fortified hold absorbing substantial enemy casualties emits "hold_stop".
    const hBoard = await flowBoard({
      westTroops: 120_000,
      eastTroops: 120_000,
    });
    hBoard.flow.issueHold(
      hBoard.west,
      hBoard.tile(96, 100),
      84_000,
      100,
      "quick",
    );
    hBoard.tick(6);
    hBoard.flow.issuePush(
      hBoard.east,
      hBoard.west.smallID(),
      40_000,
      hBoard.tile(96, 100),
      100,
    );
    let sawHoldStop = false;
    for (let i = 0; i < 30; i++) {
      hBoard.tick();
      if (
        hBoard.flow.highlights(hBoard.west).some((e) => e.kind === "hold_stop")
      ) {
        sawHoldStop = true;
        break;
      }
    }
    expect(sawHoldStop).toBe(true);
  });

  it("fuses nearby human rallies into a smooth continuous density ridge without sharp drops", async () => {
    const { west, flow, tile, tick, assertConserved } = await flowBoard({
      westTroops: 200_000,
      eastTroops: 200_000,
    });
    const mean = west.troops() / west.numTilesOwned();
    // Click two separate spots 34px apart along the frontline.
    flow.issueHold(west, tile(85, 75), 40_000, 50);
    flow.issueHold(west, tile(85, 109), 40_000, 50);
    tick(6);

    const rear = flow.field.tileDensity(tile(10, 100));
    const topPeak = flow.field.tileDensity(tile(85, 75));
    const bottomPeak = flow.field.tileDensity(tile(85, 109));
    const midBridge = flow.field.tileDensity(tile(85, 92));
    // Both peaks AND the midpoint between them form one continuous elevated ridge.
    expect(topPeak).toBeGreaterThan(mean * 1.4);
    expect(bottomPeak).toBeGreaterThan(mean * 1.4);
    expect(midBridge).toBeGreaterThan(mean * 1.3);
    expect(midBridge).toBeGreaterThan(rear * 1.5);
    // Strict peak cap invariant: no tile exceeds 4x mean even under Metaball summation.
    for (let y = 50; y <= 140; y++) {
      expect(flow.field.tileDensity(tile(85, y))).toBeLessThanOrEqual(
        mean * 4 + 1e-5,
      );
    }
    assertConserved();
  });

  it("pulls asymmetric encirclements and wide multi-bank bridges continuously without a 12px/24px cliff", async () => {
    // 1. Asymmetric single-bank pocket: West wall is 12px from click, East wall is 40px away (gap=28px > 12px).
    const asym = await flowBoard({ westTroops: 300_000, eastTroops: 40_000 });
    asym.g.forEachTile((t) => {
      const x = asym.g.x(t);
      const y = asym.g.y(t);
      if (x >= 76 && x <= 128 && y >= 80 && y <= 120) asym.east.conquer(t);
      else asym.west.conquer(t);
    });
    asym.west.setTroops(300_000);
    asym.east.setTroops(40_000);
    asym.flow.field.initializePlayers([asym.west, asym.east]);
    asym.tick();

    // Click off-center at (88, 100): 12px from West wall (76), 40px from East wall (128).
    const push = asym.flow.issuePush(
      asym.west,
      asym.east.smallID(),
      180_000,
      asym.tile(88, 100),
      100,
    )!;
    const front = asym.flow.field
      .projection(asym.west.smallID(), push.sourceTile!)
      .fronts.get(push)!;
    let westForce = 0;
    let eastForce = 0;
    for (const ct of front.line) {
      if (asym.g.x(ct.dstTile) === 76) westForce += ct.force;
      if (asym.g.x(ct.dstTile) === 128) eastForce += ct.force;
    }
    // Closest wall pulls hardest, AND the far opposite wall 40px away still pulls inward!
    expect(westForce).toBeGreaterThan(eastForce);
    expect(eastForce).toBeGreaterThan(2_000);
    asym.assertConserved();

    // 2. Wide disconnected bridge: Left bank at x=69 (15px away), Right bank at x=144 (60px away, gap=45px > 24px).
    const wide = await flowBoard({ westTroops: 200_000, eastTroops: 60_000 });
    wide.g.forEachTile((t) => {
      const x = wide.g.x(t);
      if (x >= 70 && x < 144) wide.east.conquer(t);
      else wide.west.conquer(t);
    });
    wide.west.setTroops(200_000);
    wide.east.setTroops(60_000);
    wide.flow.field.initializePlayers([wide.west, wide.east]);
    wide.tick();

    wide.flow.issuePush(
      wide.west,
      wide.east.smallID(),
      100_000,
      wide.tile(84, 100),
      100,
      0.5,
    );
    const active = wide.flow.activePushes(wide.west.smallID());
    expect(active).toHaveLength(2);
    const [leftPush, rightPush] = [...active].sort(
      (a, b) => wide.g.x(a.sourceTile!) - wide.g.x(b.sourceTile!),
    );
    // Closer bank commits more than the farther bank, and both visibly squeeze inward.
    expect(leftPush.budgetInitial).toBeGreaterThan(rightPush.budgetInitial);
    expect(rightPush.budgetInitial).toBeGreaterThan(10_000);
    wide.assertConserved();
  });

  it("instantly swallows a 360° self-enclosed enemy pocket when affordable, while coastline cuts stay split-only", async () => {
    // 1. 360° self-enclosure: West wraps East's 10x10 pocket (x=100..109, y=100..109),
    //    which connects to East's mainland (x=160..199) via a 1-pixel corridor at y=104
    //    (x=110..159). Capturing gate tile (110, 104) seals a true 360° self-enclosure.
    const { g, west, east, flow, tile, tick, assertConserved } =
      await flowBoard({ westTroops: 300_000, eastTroops: 60_000 });
    g.forEachTile((t) => {
      const x = g.x(t);
      const y = g.y(t);
      const inPocket = x >= 100 && x <= 109 && y >= 100 && y <= 109;
      const inCorridor = x >= 110 && x < 160 && y === 104;
      const inEastMain = x >= 160;
      if (inPocket || inCorridor || inEastMain) east.conquer(t);
      else west.conquer(t);
    });
    west.setTroops(300_000);
    east.setTroops(60_000);
    flow.field.initializePlayers([west, east]);
    tick();

    const eastBefore = east.numTilesOwned();
    flow.issuePush(west, east.smallID(), 180_000, tile(110, 104), 100);
    // On the exact tick West cuts the corridor gate (110, 104), the 100-tile pocket
    // is sealed 360° by West and swallowed in one shot (rather than marching 10px deep).
    let sawSwallow = false;
    let swallowedAtTick = -1;
    for (let i = 1; i <= 5; i++) {
      tick();
      if (flow.highlights(west).some((e) => e.kind === "swallow")) {
        sawSwallow = true;
      }
      if (g.ownerID(tile(105, 105)) === west.smallID()) {
        swallowedAtTick = i;
        break;
      }
    }
    expect(swallowedAtTick).toBeGreaterThan(0);
    expect(swallowedAtTick).toBeLessThanOrEqual(3);
    expect(g.ownerID(tile(105, 105))).toBe(west.smallID());
    expect(eastBefore - east.numTilesOwned()).toBeGreaterThanOrEqual(100);
    expect(sawSwallow).toBe(true);
    assertConserved();

    // 2. Coastline cut: water along y=0..199 at x=150 pins East's coastal peninsula
    //    (x=130..149, y=100..115). Cutting y=100 triggers "split" (NOT instant swallow),
    //    and clearing the empty peninsula triggers "swallow" via vanishedTiles.
    const coast = await flowBoard({ westTroops: 200_000, eastTroops: 80_000 });
    coast.g.forEachTile((t) => {
      const x = coast.g.x(t);
      if (x >= 150) {
        if (coast.g.ownerID(t) === coast.east.smallID())
          coast.east.relinquish(t);
        coast.g.setWater(t);
      } else if (x >= 120) coast.east.conquer(t);
      else coast.west.conquer(t);
    });
    coast.west.setTroops(200_000);
    coast.east.setTroops(80_000);
    coast.flow.field.initializePlayers([coast.west, coast.east]);
    coast.flow.field.supply.track(coast.east);
    coast.tick();

    // Cut East from x=120..148 at y=100, leaving only (149, 100) next to the coastline.
    for (let x = 120; x < 149; x++) coast.west.conquer(coast.tile(x, 100));
    coast.tick();
    coast.west.conquer(coast.tile(149, 100));
    expect(
      coast.flow.highlights(coast.west).some((e) => e.kind === "split"),
    ).toBe(true);
    // Peninsula south of y=100 is NOT auto-swallowed by touching water!
    expect(coast.g.ownerID(coast.tile(135, 130))).toBe(coast.east.smallID());

    // Drain troops on the isolated southern peninsula, then clear all its tiles -> still triggers "swallow"!
    coast.tick();
    const southTiles: number[] = [];
    coast.east.tiles().forEach((t) => {
      if (coast.g.y(t) > 100) southTiles.push(t);
    });
    expect(southTiles.length).toBeGreaterThan(100);
    const southBank = coast.flow.field.region(
      coast.east.smallID(),
      southTiles[0],
    );
    coast.flow.field.adjustFree(
      coast.east.smallID(),
      southBank,
      -southBank.mass,
    );
    for (const t of southTiles) coast.west.conquer(t);
    expect(
      coast.flow.highlights(coast.west).some((e) => e.kind === "swallow"),
    ).toBe(true);
  });

  it("encodes enemy cut-off pockets as weak relative to viewer while preserving fortified enemy grids", async () => {
    const { g, west, east, flow, tile, tick } = await flowBoard({
      westTroops: 300_000,
      eastTroops: 120_000,
    });
    // Cut east into a large mainland (x >= 130) and a small weak pocket (x=100..115, y=80..95)
    // separated by West, plus give East a fortified hold on its mainland.
    g.forEachTile((t) => {
      const x = g.x(t);
      const y = g.y(t);
      const inSmallPocket = x >= 100 && x < 116 && y >= 80 && y < 96;
      const inEastMain = x >= 140;
      if (inSmallPocket || inEastMain) east.conquer(t);
      else west.conquer(t);
    });
    west.setTroops(300_000);
    east.setTroops(120_000);
    flow.field.initializePlayers([west, east]);
    flow.issueHold(east, tile(160, 100), 60_000, 100);
    tick(6);

    const pixels = flow.field.exportDensityView([west, east], west);
    // Small cut-off enemy pocket is much weaker than viewer -> encodes clearly weak (< 95, entering diagonal weak zone).
    expect(pixels[tile(108, 88)]).toBeLessThan(95);
    // Fortified enemy rally core stays strongly elevated (> 150, entering orthogonal heavy-grid zone).
    expect(pixels[tile(160, 100)]).toBeGreaterThan(150);
    // Viewer's own uniform territory remains neutral (128).
    expect(pixels[tile(30, 100)]).toBe(128);
  });
});
