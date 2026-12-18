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
    paint?: "start" | "move" | "quick",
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
    even.tick(20);
    const evenGained = even.west.numTilesOwned() - 20_000;

    const threeToOne = await flowBoard({
      westTroops: 600_000,
      eastTroops: 200_000,
    });
    threeToOne.order(threeToOne.west, 130, 100, 480_000, 0);
    threeToOne.tick(20);
    const threeGained = threeToOne.west.numTilesOwned() - 20_000;

    const fiveToOne = await flowBoard({
      westTroops: 1_000_000,
      eastTroops: 200_000,
    });
    fiveToOne.order(fiveToOne.west, 130, 100, 800_000, 0);
    fiveToOne.tick(20);
    const fiveGained = fiveToOne.west.numTilesOwned() - 20_000;

    expect(threeGained).toBeGreaterThan(evenGained * 2.5);
    expect(fiveGained).toBeGreaterThan(threeGained * 1.15);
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
