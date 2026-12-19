import { PlayerType, UnitType } from "@openfront/engine-api/game/GameTypes";
import { getSpawnTiles } from "@openfront/engine/execution/Util";
import { describe, expect, it, vi } from "vitest";
import { playerInfo, setup } from "../util/Setup";
import { UseRealAttackLogic } from "../util/TestConfig";

// The engine accounts in tenths of a displayed troop.
const PLAINS_COST = 16;

async function plains() {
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
  const tick = (n = 1) => {
    for (let i = 0; i < n; i++) g.executeNextTick();
  };
  const checkMass = () => {
    const { field } = g.flowV2!;
    const integrated = field.computeExactMassByPlayer();
    for (const p of [west, east]) {
      if (!p.numTilesOwned()) continue;
      const id = p.smallID();
      let total = field.freeMass(id);
      for (const h of field.holds.get(id) ?? []) total += h.reserve;
      for (const d of field.pushes.get(id) ?? []) total += d.budgetRemaining;
      expect(Math.abs((integrated.get(id) ?? 0) - total)).toBeLessThan(1e-3);
      expect(p.troops()).toBe(Math.round(total));
    }
  };
  return { g, west, east, tick, checkMass };
}

async function opening(troops: number) {
  const { g, west, tick, checkMass } = await plains();
  for (const t of getSpawnTiles(g, g.ref(100, 100))) west.conquer(t);
  west.setTroops(10 * troops);
  tick();
  const start = west.numTilesOwned();
  const radii = () => {
    const axes = [0, 0, 0, 0],
      diagonals = [0, 0, 0, 0];
    west.tiles().forEach((t) => {
      const x = g.x(t) - 100,
        y = g.y(t) - 100;
      [x, -x, y, -y].forEach((v, i) => (axes[i] = Math.max(axes[i], v)));
      [x + y, x - y, -x + y, -x - y].forEach(
        (v, i) => (diagonals[i] = Math.max(diagonals[i], v)),
      );
    });
    const axial = axes.reduce((a, b) => a + b) / 4;
    return {
      axial,
      ratio: diagonals.reduce((a, b) => a + b) / (4 * Math.SQRT2 * axial),
    };
  };
  const initial = radii().axial;
  g.flowV2!.issuePush(west, 0, west.troops(), g.ref(190, 100));
  return (ticks: number) => {
    tick(ticks);
    checkMass();
    const gained = west.numTilesOwned() - start;
    expect(west.troops()).toBe(troops * 10 - gained * PLAINS_COST);
    const { axial, ratio } = radii();
    expect(ratio).toBeGreaterThanOrEqual(0.9);
    expect(ratio).toBeLessThanOrEqual(1.12);
    return { gained, advance: axial - initial, ratio };
  };
}

async function front(ratio: number, counter = false, guard = false) {
  const board = await plains();
  const { g, west, east, tick } = board;
  g.forEachTile((t) => (g.x(t) < 100 ? west : east).conquer(t));
  west.setTroops(ratio * 200_000);
  east.setTroops(200_000);
  tick();
  const flow = g.flowV2!;
  const wall = guard
    ? flow.issueHold(east, g.ref(115, 100), 140_000, 100, "quick")
    : undefined;
  if (wall) tick(10);
  const order = flow.issuePush(west, east.smallID(), west.troops())!;
  if (counter) flow.issuePush(east, west.smallID(), east.troops());
  return { ...board, flow, wall, order };
}

describe("local wavefront stepping", () => {
  it("keeps the 500 troop opening and pays 1.6 per tile to exhaustion", async () => {
    const step = await opening(500);
    const one = step(10),
      two = step(10),
      end = step(120);
    expect(one.gained).toBeGreaterThanOrEqual(98);
    expect(one.gained).toBeLessThanOrEqual(103);
    expect(two.gained).toBeGreaterThanOrEqual(185);
    expect(two.gained).toBeLessThanOrEqual(195);
    expect(end.gained).toBe(312);
  });

  it("advances a round 100K front by at least 18 px/s", async () => {
    const step = await opening(100_000);
    const one = step(10),
      two = step(10);
    expect(one.advance).toBeGreaterThanOrEqual(18);
    expect(two.advance - one.advance).toBeGreaterThanOrEqual(18);
  });

  it("scales breakthrough speed while counterattacks trade more troops for time", async () => {
    async function fight(ratio: number, counter = false) {
      const { g, west, east, tick, checkMass } = await front(ratio, counter);
      const start = west.numTilesOwned();
      for (let i = 0; i < 10; i++) {
        tick();
        checkMass();
      }
      const gained = west.numTilesOwned() - start;
      return {
        speed: gained / g.height(),
        attackLoss: ratio * 200_000 - west.troops() - gained * PLAINS_COST,
        defenseLoss: 200_000 - east.troops(),
      };
    }
    const duel = await fight(1, true),
      clash = await fight(2, true),
      push = await fight(2),
      breach = await fight(4),
      rout = await fight(10);
    expect(duel.speed).toBe(0);
    expect(duel.attackLoss).toBeGreaterThan(0);
    expect(duel.defenseLoss).toBe(duel.attackLoss);
    expect(clash.speed).toBeLessThan(3);
    expect(clash.attackLoss).toBeGreaterThan(push.attackLoss);
    expect(clash.defenseLoss).toBeGreaterThan(push.defenseLoss);
    expect(push.speed).toBeGreaterThanOrEqual(3);
    expect(push.speed).toBeLessThanOrEqual(6);
    expect(breach.speed).toBeGreaterThanOrEqual(8);
    expect(breach.speed).toBeLessThanOrEqual(14);
    const five = await fight(5);
    const eight = await fight(8);
    expect(five.speed).toBeGreaterThanOrEqual(breach.speed);
    expect(five.speed).toBeLessThanOrEqual(14);
    expect(eight.speed).toBeGreaterThanOrEqual(15);
    expect(eight.speed).toBeLessThanOrEqual(rout.speed);
    expect(rout.speed).toBeGreaterThanOrEqual(14);
    expect(rout.speed).toBeLessThanOrEqual(20);
  });

  it("resolves the second pixel against a fresh Hold behind a one-pixel crust", async () => {
    const { g, west, east, tick, wall, checkMass } = await front(
      10,
      false,
      true,
    );
    const crust = g.ref(100, 100),
      fortified = g.ref(101, 100);
    expect(wall!.tiles.has(crust)).toBe(false);
    expect(wall!.tiles.has(fortified)).toBe(true);
    const reserve = wall!.reserve;
    tick();
    expect(g.ownerID(crust)).toBe(west.smallID());
    expect(g.ownerID(g.ref(101, 0))).toBe(west.smallID());
    expect(g.ownerID(fortified)).toBe(east.smallID());
    expect(wall!.reserve).toBeLessThan(reserve);
    expect(
      g
        .flowV2!.frontVisuals(west)
        .some((cue) => cue.kind === "breakthrough" && g.x(cue.to) === 101),
    ).toBe(true);
    checkMass();
  });

  it("does not promote an unpaid second wave into a breakthrough", async () => {
    const { g, west, east, tick, checkMass } = await plains();
    west.conquer(g.ref(99, 100));
    east.conquer(g.ref(100, 100));
    east.conquer(g.ref(101, 100));
    // Enough for two plains payments before attrition, only one afterwards.
    west.setTroops(32.02);
    east.setTroops(3);
    tick();
    const flow = g.flowV2!;
    flow.issuePush(west, east.smallID(), west.troops());
    tick();
    expect(west.numTilesOwned()).toBe(2);
    expect(g.owner(g.ref(101, 100))).toBe(east);
    expect(flow.field.totalMass(west.smallID())).toBeLessThan(PLAINS_COST);
    for (const player of [west, east]) {
      expect(flow.frontVisuals(player).map((f) => f.kind)).not.toContain(
        "breakthrough",
      );
    }
    checkMass();
  });

  it("keeps combat, visuals and AI pressure on one shared border scan", async () => {
    const { g, west, east, tick, flow, order, checkMass } = await front(10);
    flow.cancelPush(west, `flow:${order.id}`);
    for (const y of [40, 160])
      flow.issuePush(west, east.smallID(), 1_000_000, g.ref(140, y));
    expect(flow.activePushes(west.smallID())).toHaveLength(2);
    const scan = vi.spyOn(west, "borderTiles");
    const mapScan = vi.spyOn(g.map(), "forEachTile");
    const before = west.numTilesOwned();
    tick();
    const balances = [flow.armyBreakdown(west), flow.armyBreakdown(east)];
    const fronts = flow.frontVisuals(west);
    expect(fronts.length).toBeGreaterThan(0);
    const pressure = flow.incomingPressure(east);
    expect(pressure).toHaveLength(2);
    expect(flow.incomingPressure(west)).toEqual([]);
    expect(flow.defenseAt(pressure[0].contact)).toBeGreaterThan(0);
    expect(flow.frontVisuals(west)).toEqual(fronts);
    expect(flow.incomingPressure(east)).toEqual(pressure);
    expect([flow.armyBreakdown(west), flow.armyBreakdown(east)]).toEqual(
      balances,
    );
    expect(scan).toHaveBeenCalledTimes(1);
    expect(mapScan).not.toHaveBeenCalled();
    scan.mockRestore();
    mapScan.mockRestore();
    expect(west.numTilesOwned() - before).toBe(2 * g.height());
    checkMass();
  });

  it("charges two full rows of occupation and only one tick of combat", async () => {
    const { g, west, east, tick, flow, checkMass } = await front(10);
    const rows = g.height();
    const start = west.numTilesOwned();
    // At 10:1 both rows take half a tick. Survivors from the first
    // retreat into the second bank before the next exchange.
    let defenders = east.troops();
    let attackers = west.troops();
    const force = attackers / rows;
    for (let i = 0; i < 2; i++) {
      const charWidth = Math.max(
        8,
        Math.sqrt(east.numTilesOwned() - i * rows),
        rows,
      );
      const home = defenders / charWidth;
      const advantage = (force - home) / (force + home);
      const assault = 0.5 * 0.04 * 0.35 * home * rows;
      defenders -= (assault * (1 + 0.58 * advantage)) / 1.3;
      attackers -= assault * (1 - 0.58 * advantage) + rows * PLAINS_COST;
    }
    tick();
    expect(west.numTilesOwned() - start).toBe(2 * rows);
    expect(flow.field.totalMass(west.smallID())).toBeCloseTo(attackers, 6);
    expect(flow.field.totalMass(east.smallID())).toBeCloseTo(defenders, 6);
    checkMass();
  });

  it("checks resistance again when the second row is mountainous", async () => {
    const { g, west, east, tick, checkMass } = await front(10);
    const ridge = g.ref(101, 100);
    g.map().setMagnitude(ridge, 20);
    tick();
    expect(g.ownerID(g.ref(100, 100))).toBe(west.smallID());
    expect(g.ownerID(ridge)).toBe(east.smallID());
    expect(g.ownerID(g.ref(101, 99))).toBe(west.smallID());
    checkMass();
  });

  it("respects newly flooded tiles on both the original and exposed edge", async () => {
    const { g, west, tick, checkMass } = await plains();
    west.conquer(g.ref(100, 100));
    west.setTroops(1_000_000);
    tick();
    g.setWater(g.ref(101, 100));
    g.setWater(g.ref(100, 102));
    g.flowV2!.issuePush(west, 0, west.troops());
    tick();
    expect(g.ownerID(g.ref(101, 100))).toBe(0);
    expect(g.ownerID(g.ref(100, 102))).toBe(0);
    expect(g.ownerID(g.ref(100, 98))).toBe(west.smallID());
    checkMass();
  });
});
