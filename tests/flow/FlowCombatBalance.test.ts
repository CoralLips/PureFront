import {
  PlayerInfo,
  PlayerType,
  TerrainType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { landOccupationCost } from "@openfront/engine/configuration/EngineConfig";
import { PlayerExecution } from "@openfront/engine/execution/PlayerExecution";
import { describe, expect, it } from "vitest";
import { setup } from "../util/Setup";
import { UseRealAttackLogic } from "../util/TestConfig";

const TROOPS = 200_000;
const TICKS_PER_SECOND = 10;

async function plains({ growth = false } = {}) {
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
  west.setTroops(TROOPS);
  east.setTroops(TROOPS);
  if (growth) {
    west.setSpawnTile(g.ref(40, 100));
    east.setSpawnTile(g.ref(160, 100));
    for (const p of [west, east]) g.addExecution(new PlayerExecution(p));
  } else {
    g.config().troopIncreaseRate = () => 0;
  }
  const tick = (n = 1) => {
    for (let i = 0; i < n; i++) g.executeNextTick();
  };
  tick(); // Initialize the field before issuing any orders.
  const flow = g.flowV2!;
  const push = (
    player = west,
    focus = 100,
    budget = 120_000,
    aimX = player === west ? 115 : 84,
  ) => {
    const target = player === west ? east : west;
    const aim = g.ref(aimX, 100);
    return flow.issuePush(player, target.smallID(), budget, aim, focus)!;
  };
  const frontChanges = () => {
    // Net territory alone hides two opposing captures on the same edge.
    let flips = 0;
    for (let y = 0; y < g.height(); y++) {
      if (g.owner(g.ref(99, y)) !== west) flips++;
      if (g.owner(g.ref(100, y)) !== east) flips++;
    }
    return flips;
  };
  return { g, west, east, flow, tick, push, frontChanges };
}

async function duel(reverse: boolean) {
  const { west, east, tick, push, frontChanges } = await plains();
  for (const p of reverse ? [east, west] : [west, east]) push(p, 100, TROOPS);
  const trace: { west: number; east: number; flips: number }[] = [];
  for (let i = 0; i < TICKS_PER_SECOND; i++) {
    tick();
    trace.push({
      west: west.troops(),
      east: east.troops(),
      flips: frontChanges(),
    });
  }
  return trace;
}

async function advance(focus: number, guard = false) {
  const { g, west, east, flow, tick, push } = await plains();
  if (guard) flow.issueHold(east, g.ref(105, 100), 140_000, 100, "quick");
  tick(20);
  const before = west.numTilesOwned();
  push(west, focus);
  tick(TICKS_PER_SECOND);
  let depth = 0;
  west.tiles().forEach((t) => {
    depth = Math.max(depth, g.x(t) - 99);
  });
  return { area: west.numTilesOwned() - before, depth };
}

describe("FlowV2 combat on an equal plains front", () => {
  it("resolves mirrored pushes in either order without trading rows of land", async () => {
    const forward = await duel(false);
    const reverse = await duel(true);
    expect(forward[0].west).toBeLessThan(TROOPS);
    expect(forward[0].east).toBeLessThan(TROOPS);
    expect
      .soft(forward.map((t) => t.flips))
      .toEqual(Array(TICKS_PER_SECOND).fill(0));
    expect(reverse).toEqual(forward);
  });

  it("drains both armies and attack budgets despite normal troop growth", async () => {
    const { west, east, tick, push, frontChanges } = await plains({
      growth: true,
    });
    const budget = 120_000;
    const orders = [
      [west, push(west, 100, budget, 152)],
      [east, push(east, 100, budget, 47)],
    ] as const;
    for (let i = 0; i < TICKS_PER_SECOND; i++) {
      tick();
      expect(frontChanges()).toBe(0);
    }
    for (const [player, order] of orders) {
      const netLoss = TROOPS - player.troops();
      expect(netLoss).toBeGreaterThan(0);
      // Replenishment should offset more than a rounding error in the losses.
      expect(budget - order.budgetRemaining).toBeGreaterThan(netLoss + 1);
    }
  });

  it("favors a stationary defender at equal local density", async () => {
    const { g, west, east, flow, push } = await plains();
    const before = west.numTilesOwned();
    // Send the full 200K army across the front so force === defender home at 1:1.
    const order = push(west, 0, TROOPS);
    flow.combat.resolve(g.players(), new Map([[west.smallID(), [order]]]));
    const lostWest = TROOPS - flow.field.totalMass(west.smallID());
    const lostEast = TROOPS - flow.field.totalMass(east.smallID());
    expect(west.numTilesOwned()).toBe(before);
    expect(lostEast).toBeGreaterThan(0);
    expect(lostWest / lostEast).toBeGreaterThan(1.25);
    expect(lostWest / lostEast).toBeLessThan(1.35);
    expect(order.budgetInitial - order.budgetRemaining).toBeCloseTo(
      lostWest,
      6,
    );
  });

  it("reverses the exchange at 3:1 local density without changing national totals", async () => {
    const { g, west, east, flow, push } = await plains();
    const id = west.smallID();
    // Move two ranks from each of two rear blocks to the four-column mixed
    // beachhead. Keep the opposing national totals exactly identical.
    for (let y = 80; y < 120; y++) {
      for (let x = 96; x < 100; x++) {
        flow.field.addTileMass(g.ref(x - 16, y), id, -10);
        flow.field.addTileMass(g.ref(x - 32, y), id, -10);
        flow.field.addTileMass(g.ref(x, y), id, 20);
      }
    }
    expect(flow.field.totalMass(id)).toBe(TROOPS);
    const order = push();
    flow.combat.resolve(g.players(), new Map([[id, [order]]]));
    const gained = west.numTilesOwned() - 20_000;
    const lostWest = TROOPS - flow.field.totalMass(id);
    const combatLossWest =
      lostWest - gained * landOccupationCost(TerrainType.Plains);
    const lostEast = TROOPS - flow.field.totalMass(east.smallID());
    expect(gained).toBeGreaterThan(0);
    expect(combatLossWest).toBeGreaterThan(0);
    expect(combatLossWest).toBeLessThan(lostEast);
    expect(order.budgetInitial - order.budgetRemaining).toBeCloseTo(
      lostWest,
      6,
    );
  });

  it("penetrates less deeply against a prepared guard", async () => {
    const idle = await advance(100);
    const guarded = await advance(100, true);
    expect(guarded.depth).toBeLessThan(idle.depth);
  });

  it("keeps first-second area continuous from 98% to 99% focus", async () => {
    const area98 = (await advance(98)).area;
    const area99 = (await advance(99)).area;
    expect(area98).toBeGreaterThan(0);
    expect(Math.abs(area99 - area98)).toBeLessThan(area98 * 0.25);
  });

  it("trades first-second area for depth against the same enemy", async () => {
    // At 2:1 (400K vs 200K), 0% flat sweep claims broader area while 100% focus tears deeper.
    const run = async (focus: number) => {
      const { g, west, tick, push } = await plains();
      west.setTroops(400_000);
      tick(1);
      const before = west.numTilesOwned();
      push(west, focus, 400_000);
      tick(TICKS_PER_SECOND);
      let depth = 0;
      west.tiles().forEach((t) => {
        depth = Math.max(depth, g.x(t) - 99);
      });
      return { area: west.numTilesOwned() - before, depth };
    };
    const uniform = await run(0);
    const focused = await run(100);
    expect(uniform.area).toBeGreaterThan(focused.area);
    expect(focused.depth).toBeGreaterThan(uniform.depth);
  });
});
