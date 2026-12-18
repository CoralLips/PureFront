import type { Game, Player } from "@openfront/engine/game/Game";
import type { GameState } from "@openfront/engine/game/GameImpl";
import { snapshotGameData } from "@openfront/engine/snapshot/GameSnapshot";
import { describe, expect, it, vi } from "vitest";
import { quickBoard } from "./util/QuickBoard";
import { expectSnapshotRoundTrip } from "./util/Snapshot";

// The order is paid for while West is still one unguarded territory.
// Cut its last crossing after dispatch but before the first combat step.
async function cutAfterDispatch({ dryCrossing = false } = {}) {
  const b = await quickBoard();
  const { g, west, tile, order, tick } = b;
  function flood(x: number) {
    const t = tile(x, 100);
    west.relinquish(t);
    g.setWater(t);
  }
  for (let x = 0; x < 100; x++) if (x !== 15) flood(x);
  order(west, 170, 45, 50_000, 100);
  tick();
  expect(west.outgoingAttacks()[0].troops()).toBe(50_000);
  if (dryCrossing) west.relinquish(tile(15, 100));
  else flood(15);
  return b;
}

function reserve(
  g: Game,
  player: Player,
  include: (t: number) => boolean,
  recruitsPerCell = 0,
) {
  const cells = new Map<number, number>();
  let total = 0;
  for (const t of player.tiles()) {
    if (!include(t)) continue;
    const mass = g.troopFlow!.density(player, t) + recruitsPerCell;
    cells.set(t, mass);
    total += mass;
  }
  // Iterate the original tiles in the same order, even after a loss or
  // reload. Report just the first mismatch instead of dumping 9,900 cells.
  function check(game: Game, savedMass?: Float64Array) {
    const owner = game.player(player.id());
    let sum = 0;
    for (const [t, expected] of cells) {
      const actual = savedMass
        ? savedMass[t]
        : game.troopFlow!.density(owner, t);
      if (!Object.is(actual, expected))
        expect(actual, `tile ${t}`).toBe(expected);
      sum += actual;
    }
    expect(sum).toBe(total);
  }
  return { size: cells.size, total, check };
}

function south(g: Game, recruitsPerCell = 0) {
  return reserve(g, g.player("player01"), (t) => g.y(t) > 100, recruitsPerCell);
}

describe("quick-play reserves after a bridge is cut", () => {
  it("supplies newly captured northern land without moving a single southern garrison", async () => {
    const { g, west, tick, total } = await cutAfterDispatch();
    const before = south(g);
    expect(before.size).toBe(9_900);
    expect(before.total).toBeGreaterThan(0);
    const area = west.numTilesOwned();
    tick(5);
    expect(west.numTilesOwned()).toBeGreaterThan(area);
    before.check(g);
    expect(total()).toBeCloseTo(west.troops(), 5);
  });

  it("charges northern combat losses only to the cut-off defenders", async () => {
    const { g, west, east, order, tick, total } = await cutAfterDispatch();
    const before = south(g);
    const troops = west.troops();
    const area = west.numTilesOwned();
    order(east, 30, 45, 160_000);
    tick(7);
    expect(west.numTilesOwned()).toBeLessThan(area);
    expect(west.troops()).toBeLessThan(troops);
    before.check(g);
    expect(total()).toBeCloseTo(west.troops(), 5);
  });

  it("raises one recruit per owned cell before the next northern gains", async () => {
    const { g, west, tick, total } = await cutAfterDispatch();
    tick(3);
    const expected = south(g, 1);
    const area = west.numTilesOwned();
    west.addTroops(area);
    expected.check(g);
    tick(4);
    expect(west.numTilesOwned()).toBeGreaterThan(area);
    expected.check(g);
    expect(total()).toBeCloseTo(west.troops(), 5);
  });

  it("can dispatch the southern reserve north only after reclaiming the crossing", async () => {
    const { g, west, order, tick, tile } = await cutAfterDispatch({
      dryCrossing: true,
    });
    const before = south(g);
    order(west, 170, 45, west.troops());
    tick();
    before.check(g);
    expect(west.troops()).toBe(Math.ceil(before.total));
    west.conquer(tile(15, 100));
    order(west, 170, 45, west.troops());
    tick();
    expect(west.troops()).toBe(0);
    expect(south(g).total).toBe(0);
  });

  it("saves real garrisons immediately after the cut and continues the same attack on reload", async () => {
    const { g } = await cutAfterDispatch();
    const state = snapshotGameData(g).game.d as GameState;
    const before = south(g);
    const mass = state.troopFlow!.mass;
    expect(mass[g.ref(10, 45)]).toBeGreaterThan(0);
    before.check(g, mass);
    const restored = await expectSnapshotRoundTrip(g, "big_plains", 8);
    before.check(g);
    before.check(restored);
  });

  it.each([false, true])(
    "retains an idle mainland's exact distribution after its last island is taken (guarded: %s)",
    async (guarded) => {
      const { g, west, east, tick, tile, at, flow } = await quickBoard();
      east.conquer(tile(0, 1));
      east.conquer(tile(1, 0));
      east.conquer(tile(70, 150));
      tick();
      expect(at(70, 151)).toBeGreaterThan(at(99, 199));
      const mainland = reserve(g, west, (t) => t !== tile(0, 0));
      if (guarded) flow.paint(west, tile(0, 0), west.troops(), 100, "quick");
      east.conquer(tile(0, 0));
      tick(2);
      mainland.check(g);
    },
  );

  it("keeps a newly detached gain empty until it obtains a local supply", async () => {
    const { west, tick, tile, at, total } = await quickBoard();
    const home = at(0, 0);
    west.conquer(tile(150, 50));
    tick();
    expect(at(0, 0)).toBe(home);
    expect(at(150, 50)).toBe(0);
    expect(total()).toBeCloseTo(west.troops(), 5);
  });

  it("settles pending reinforcements before the last isolated tile falls", async () => {
    const { west, east, tick, tile, total } = await quickBoard();
    east.conquer(tile(0, 1));
    east.conquer(tile(1, 0));
    tick();
    west.addTroops(1_000);
    east.conquer(tile(0, 0));
    expect(total()).toBeCloseTo(west.troops(), 5);
  });

  it("does not revise a southern recruit when the north mobilizes", async () => {
    const { g, west, flow, tile, total } = await quickBoard({ river: true });
    west.addTroops(1);
    const expected = south(g);
    flow.dispatch(west, 1, tile(50, 50), 100, 10);
    expected.check(g);
    expect(total()).toBeCloseTo(west.troops(), 5);
  });

  it("charges capacity attrition to the overstocked shore only", async () => {
    const { g, west, flow, tile, tick, total } = await quickBoard({
      river: true,
    });
    flow.dispatch(west, 80_000, tile(50, 150), 100, 10);
    const before = south(g);
    expect(before.total).toBeLessThan(20_000);
    west.addTroops(-10_000);
    tick();
    before.check(g);
    expect(total()).toBeCloseTo(west.troops(), 5);
  });

  it("restores pending recruits on a fully charged, connected guard", async () => {
    const { g, west, flow, tile, tick } = await quickBoard();
    flow.paint(west, tile(50, 50), west.troops(), 100, "quick");
    tick(15);
    west.addTroops(1234);
    await expectSnapshotRoundTrip(g, "big_plains", 2);
  });

  it("preserves pending gains saved before the next tick", async () => {
    const { g, west, tile } = await quickBoard({ river: true });
    west.conquer(tile(100, 50));
    await expectSnapshotRoundTrip(g, "big_plains", 2);
  });

  it("keeps one half of a cut guard line still when the other half is eroded", async () => {
    const { g, west, east, flow, tile, tick, total } = await quickBoard();
    flow.paint(west, tile(50, 35), west.troops(), 100, "quick");
    flow.paint(west, tile(50, 165), west.troops(), 100, "move");
    tick(10);
    for (let x = 0; x < 100; x++) east.conquer(tile(x, 100));
    tick();
    const before = south(g);
    east.conquer(tile(50, 35));
    tick();
    before.check(g);
    expect(total()).toBeCloseTo(west.troops(), 5);
    await expectSnapshotRoundTrip(g, "big_plains", 4);
  });

  it("does not rewrite a charged guard when issuing an order across the river", async () => {
    const { g, west, flow, tile, tick } = await quickBoard({ river: true });
    flow.paint(west, tile(50, 150), west.troops(), 100, "quick");
    tick(10);
    const before = south(g);
    flow.paint(west, tile(50, 50), west.troops(), 100, "quick");
    tick(5);
    before.check(g);
  });

  it("takes an isolated army with twice its force regardless of mainland strength", async () => {
    async function invade(mainlandRows: number) {
      const { g, west, east, tile, order, tick } = await quickBoard({
        empty: true,
      });
      east.setTroops(0);
      for (let y = 40; y < 50; y++)
        for (let x = 100; x < 110; x++) east.conquer(tile(x, y));
      for (let y = 100; y < 100 + mainlandRows; y++)
        for (let x = 150; x < 200; x++) east.conquer(tile(x, y));
      // A fractional garrison exercises the survivors left by integer losses.
      east.setTroops(21.5 * east.numTilesOwned());
      tick();
      const initial = east.troops();
      const isolated = 2_150;
      const homeland = reserve(g, east, (t) => g.x(t) >= 150);
      expect(initial - homeland.total).toBe(isolated);
      order(west, 109, 45, 2 * isolated);
      tick();
      const trace = vi.spyOn(g.config(), "attackLogic");
      const path = [];
      for (let i = 0; i < 100 && west.outgoingAttacks().length; i++) {
        tick();
        const active = west.outgoingAttacks()[0]?.troops() ?? 0;
        path.push([
          west.numTilesOwned() - 20_000,
          200_000 - west.troops() - active,
          initial - east.troops(),
        ]);
        homeland.check(g);
      }
      expect(west.outgoingAttacks()).toHaveLength(0);
      expect(west.numTilesOwned()).toBe(20_100);
      expect(east.troops()).toBe(homeland.total);
      const contacts = trace.mock.calls.map(([{ attackTroops, defender }]) => [
        attackTroops,
        defender!.troops,
        defender!.numTiles,
      ]);
      trace.mockRestore();
      expect(contacts[0]).toEqual([2 * isolated, isolated, 100]);
      return { path, contacts };
    }

    expect(await invade(100)).toEqual(await invade(2));
  });
});
