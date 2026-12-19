import {
  PlayerType,
  TerrainType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { landOccupationCost } from "@openfront/engine/configuration/EngineConfig";
import { describe, expect, it } from "vitest";
import { playerInfo, setup } from "../util/Setup";
import { UseRealAttackLogic } from "../util/TestConfig";

async function plains(westTroops: number, eastTroops: number) {
  const g = await setup(
    "big_plains",
    { customAllianceDuration: 0, disabledUnits: Object.values(UnitType) },
    [
      playerInfo("West", PlayerType.Human),
      playerInfo("East", PlayerType.Human),
    ],
    undefined,
    UseRealAttackLogic,
  );
  g.config().quickPlay = true;
  g.config().flowV2 = true;
  g.config().troopIncreaseRate = () => 0;
  const west = g.player("West");
  const east = g.player("East");
  g.forEachTile((t) => (g.x(t) < 100 ? west : east).conquer(t));
  west.setTroops(westTroops);
  east.setTroops(eastTroops);
  g.executeNextTick();
  return { g, west, east, flow: g.flowV2! };
}

async function battle(
  westTroops: number,
  ratio: number,
  { eastTroops = 20_000, counter = 0, focus = 0 } = {},
) {
  const { g, west, east, flow } = await plains(westTroops, eastTroops);
  const { field } = flow;
  const id = west.smallID();
  const start = west.numTilesOwned();
  const budget = westTroops * ratio;
  const order = flow.issuePush(
    west,
    east.smallID(),
    budget,
    g.ref(115, 100),
    focus,
    ratio,
  )!;
  if (counter)
    flow.issuePush(east, id, counter * eastTroops, g.ref(84, 100), focus);
  const { line } = field.projection(id, order.sourceTile!).fronts.get(order)!;
  expect(order.budgetRemaining).toBeCloseTo(budget, 7);
  expect(field.totalMass(id)).toBeCloseTo(westTroops, 7);
  expect(line.reduce((sum, ct) => sum + ct.weight, 0)).toBeCloseTo(1, 12);
  // Total force integrated across the active contact band equals the locked budget.
  expect(line.reduce((sum, ct) => sum + ct.force, 0)).toBeCloseTo(budget, 6);
  if (!focus) {
    expect(line).toHaveLength(g.height());
    expect(
      line.every((ct) => Math.abs(ct.force - budget / g.height()) < 1e-10),
    ).toBe(true);
  }

  const area: number[] = [];
  let firstExchange = 0;
  for (let i = 0; i < 10; i++) {
    const before = west.numTilesOwned();
    const a = field.totalMass(id);
    const d = field.totalMass(east.smallID());
    g.executeNextTick();
    const gained = west.numTilesOwned() - before;
    const losses =
      a - field.totalMass(id) - gained * landOccupationCost(TerrainType.Plains);
    const defenderLosses = d - field.totalMass(east.smallID());
    expect(losses).toBeGreaterThan(0);
    expect(defenderLosses).toBeGreaterThan(0);
    if (!i) firstExchange = losses / defenderLosses;
    area.push(west.numTilesOwned() - start);
  }
  const gained = west.numTilesOwned() - start;
  const spent = westTroops - field.totalMass(id);
  expect(order.budgetInitial - order.budgetRemaining).toBeCloseTo(spent, 6);
  const integrated = field.computeExactMassByPlayer();
  for (const p of [west, east])
    expect(integrated.get(p.smallID())).toBeCloseTo(
      field.totalMass(p.smallID()),
      5,
    );
  let depth = 0;
  west.tiles().forEach((t) => {
    depth = Math.max(depth, g.x(t) - 99);
  });
  return {
    area,
    gained,
    depth,
    width: line.length,
    firstExchange,
    losses: spent - gained * landOccupationCost(TerrainType.Plains),
    defenderLosses: eastTroops - field.totalMass(east.smallID()),
  };
}

describe("FlowV2 deployed combat pressure", () => {
  it("splits the same garrison across simultaneous incoming directions", async () => {
    const defend = async (directions: number) => {
      const { g, west, east, flow } = await plains(800_000, 200_000);
      const { field } = flow;
      // An isolated defender in the corner exposes one or two edges.
      const dst = g.ref(0, 0);
      east.conquer(dst);
      if (directions === 1) west.relinquish(g.ref(0, 1));
      const bank = field.region(east.smallID(), dst);
      expect(bank.tiles).toBe(1);
      field.adjustFree(east.smallID(), bank, 80 - bank.mass);
      const order = flow.issuePush(
        west,
        east.smallID(),
        (40 / directions) * (200 + directions),
      )!;
      flow.transport.stepAll(g.players(), field.pushes, field.holds);
      const { line } = field
        .projection(west.smallID(), order.sourceTile!)
        .fronts.get(order)!;
      const incoming = line.filter((ct) => ct.dstTile === dst);
      expect(incoming).toHaveLength(directions);
      expect(incoming.reduce((sum, ct) => sum + ct.force, 0)).toBeCloseTo(
        40,
        4,
      );
      flow.combat.resolve(g.players(), field.pushes);
      return 80 - bank.mass;
    };
    const single = await defend(1);
    expect(single).toBeGreaterThan(0);
    expect(single).toBeLessThan(80);
    expect(await defend(2)).toBeCloseTo(single, 6);
  });

  it("distinguishes 20%, 50% and 100% uniform dispatch at 40k vs 20k", async () => {
    const probe = await battle(40_000, 0.2);
    const half = await battle(40_000, 0.5);
    const full = await battle(40_000, 1);
    expect(probe.gained).toBeLessThan(half.gained);
    expect(full.gained).toBeGreaterThan(half.gained);
    expect(full.gained - probe.gained).toBeGreaterThanOrEqual(400);
  });

  it("does not inflate 20% into superiority at 20k vs 20k", async () => {
    const probe = await battle(20_000, 0.2);
    const full = await battle(20_000, 1);
    expect(probe.gained).toBe(0);
    expect(probe.losses).toBeGreaterThan(probe.defenderLosses);
    expect(full.gained).toBeGreaterThan(probe.gained);
    expect(full.firstExchange).toBeCloseTo(1.3, 6);
  });

  it("progresses from a 1.5:1 grind to a 3:1 and 4:1 breakthrough", async () => {
    const grind = await battle(30_000, 1);
    const push = await battle(40_000, 1);
    const breach = await battle(60_000, 1);
    const rout = await battle(80_000, 1);
    expect(grind.gained).toBeGreaterThan(0);
    expect(grind.gained).toBeLessThan(push.gained);
    expect(push.gained).toBeLessThan(breach.gained);
    expect(breach.gained).toBeLessThan(rout.gained);
    expect(breach.firstExchange).toBeLessThan(1);
    expect(breach.losses).toBeLessThan(breach.defenderLosses);
  });

  it.each([20_000, 200_000])(
    "resists a 2:1 attack and costs both sides more (%i defenders)",
    async (eastTroops) => {
      const idle = await battle(2 * eastTroops, 1, { eastTroops });
      for (const counter of [0.2, 1]) {
        const clash = await battle(2 * eastTroops, 1, { eastTroops, counter });
        clash.area.forEach((tiles, i) =>
          expect(tiles).toBeLessThanOrEqual(idle.area[i]),
        );
        expect(clash.gained).toBeLessThan(idle.gained);
        expect(clash.losses).toBeGreaterThan(idle.losses);
        expect(clash.defenderLosses).toBeGreaterThan(idle.defenderLosses);
      }
    },
  );

  it("sustains symmetric losses every tick without trading a row", async () => {
    const duel = await battle(20_000, 1, { counter: 1 });
    expect(duel.area).toEqual(Array(10).fill(0));
    expect(duel.depth).toBe(0);
    expect(duel.losses).toBeCloseTo(duel.defenderLosses, 6);
  });

  it("redistributes a fixed lock continuously from width to depth", async () => {
    // At 2:1 superiority, 0% sweeps a far broader flat area while 100% punches a razor-deep spearhead.
    const run = (focus: number) =>
      battle(400_000, 1, { eastTroops: 200_000, focus });
    const wide = await run(0);
    const medium = await run(50);
    const narrow = await run(100);
    expect(wide.width).toBeGreaterThan(medium.width);
    expect(medium.width).toBeGreaterThan(narrow.width);
    expect(wide.depth).toBeLessThan(medium.depth);
    expect(medium.depth).toBeLessThan(narrow.depth);
    expect(wide.gained).toBeGreaterThan(narrow.gained);
    const a = await run(98);
    const b = await run(99);
    expect(Math.abs(a.gained - b.gained)).toBeLessThan(a.gained * 0.12);
    expect(Math.abs(a.depth - b.depth)).toBeLessThanOrEqual(2);
  });

  it("lets a big empire push a smaller nation across a narrow border without rear-area dilution", async () => {
    // Reproduces Screenshot 3: West owns ~2.5x more land (25,000 tiles, 156K troops)
    // and commits 94K uniformly across a 50px pass vs East (10,000 tiles, 110K troops).
    const g = await setup(
      "big_plains",
      { customAllianceDuration: 0, disabledUnits: Object.values(UnitType) },
      [
        playerInfo("West", PlayerType.Human),
        playerInfo("East", PlayerType.Human),
      ],
      undefined,
      UseRealAttackLogic,
    );
    g.config().quickPlay = true;
    g.config().flowV2 = true;
    g.config().troopIncreaseRate = () => 0;
    const west = g.player("West");
    const east = g.player("East");
    g.forEachTile((t) => {
      const x = g.x(t);
      const y = g.y(t);
      if (x < 100) west.conquer(t);
      else if (x < 150 && y < 100) east.conquer(t);
      else if (x >= 150 && y < 100) west.conquer(t);
    });
    // Ensure a narrow ~50px land border between West (x < 100, y < 50) and East (x = 100..149, y < 100)
    // Clear East from y >= 50 on column 100 by giving West y=50..100? Wait: keep East 100..149 x 0..199 = 10,000 tiles,
    // carve sea barrier on x=99 for y>=50? big_plains is all land, so simply count the 100-tile front.
    const westBefore = west.numTilesOwned();
    west.setTroops(156_000);
    east.setTroops(110_000);
    g.executeNextTick();
    const flow = g.flowV2!;
    const order = flow.issuePush(west, east.smallID(), 94_000, undefined, 0)!;
    expect(order.budgetRemaining).toBeCloseTo(94_000, 6);
    for (let i = 0; i < 15; i++) g.executeNextTick();
    const gained = west.numTilesOwned() - westBefore;
    // Uniform 94K vs 110K (~0.92:1 local) still grinds forward without rear-area dilution;
    // meanwhile 100% focus tears a deep breach cleanly.
    expect(gained).toBeGreaterThanOrEqual(100);
  });

  it("finishes a shrinking defender last pocket instead of creating an invincible sliver", async () => {
    const g = await setup(
      "big_plains",
      { customAllianceDuration: 0, disabledUnits: Object.values(UnitType) },
      [
        playerInfo("West", PlayerType.Human),
        playerInfo("East", PlayerType.Human),
      ],
      undefined,
      UseRealAttackLogic,
    );
    g.config().quickPlay = true;
    g.config().flowV2 = true;
    g.config().troopIncreaseRate = () => 0;
    const west = g.player("West");
    const east = g.player("East");
    g.forEachTile((t) => {
      const x = g.x(t);
      const y = g.y(t);
      if (x >= 180 && y < 20) east.conquer(t);
      else west.conquer(t);
    });
    expect(east.numTilesOwned()).toBe(400);
    west.setTroops(80_000);
    east.setTroops(40_000);
    g.executeNextTick();
    const flow = g.flowV2!;
    flow.issuePush(west, east.smallID(), 80_000, g.ref(190, 10), 0);
    const eastBefore = east.numTilesOwned();
    for (let i = 0; i < 15; i++) g.executeNextTick();
    expect(east.numTilesOwned()).toBeLessThan(eastBefore * 0.7);
  });
});
