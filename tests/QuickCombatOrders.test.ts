import { describe, expect, it } from "vitest";
import { quickBoard } from "./util/QuickBoard";
import { expectSnapshotRoundTrip } from "./util/Snapshot";

// The two orders initially attack separate shores. They meet only when
// the west column reaches the end of a one-cell corridor.
async function bottleneck(eastTroops: number, reverse = false) {
  const b = await quickBoard();
  const { east, g, order, tick, tile, west } = b;
  for (const t of [tile(100, 1), tile(102, 1), tile(101, 2)]) {
    east.relinquish(t);
    g.setWater(t);
  }
  west.conquer(tile(101, 1));
  if (reverse) order(east, 101, 1, eastTroops);
  order(west, 100, 0, 100_000);
  if (!reverse) order(east, 101, 1, eastTroops);
  tick();
  expect(west.outgoingAttacks()[0].troops()).toBe(100_000);
  expect(east.outgoingAttacks()[0].troops()).toBe(eastTroops);
  return b;
}

describe("quick combat orders", () => {
  it("breaks a mutual one-cell blockade without charging the clash twice", async () => {
    const { g, order, west, east, tick, tile, flow } = await quickBoard();
    for (let y = 1; y < 200; y++) {
      east.relinquish(tile(100, y));
      g.setWater(tile(100, y));
    }
    for (const t of [tile(102, 1), tile(101, 2)]) {
      east.relinquish(t);
      g.setWater(t);
    }
    west.conquer(tile(101, 1));
    order(west, 100, 0, 100_000);
    order(east, 101, 1, 100_000);
    tick();
    // Friendly waves reach both destinations before the orders step.
    west.conquer(tile(100, 0));
    east.conquer(tile(101, 1));
    const [a] = west.outgoingAttacks();
    const [b] = east.outgoingAttacks();
    // Put the active head on its new contact just as a paid advance does.
    flow.advanced(a, tile(100, 0), 0);
    expect(flow.blockedByCounter(a, tile(101, 0))).toBe(true);
    expect(flow.blockedByCounter(b, tile(100, 0))).toBe(true);
    tick();
    // Both can pay for steps, even retaking the same tile within a tick.
    // Net area can remain unchanged, so check actual paid movement.
    expect(a.troops() + b.troops()).toBeLessThan(200_000);
    for (const army of [a, b]) {
      const [receipt] = flow.attackFeedback(army.attacker());
      expect(receipt.spentTroops).toBeCloseTo(100_000 - army.troops());
      if (!receipt.advancedTiles)
        expect(receipt).toMatchObject({
          state: "waiting",
          reason: "counter_clash",
        });
    }
    await expectSnapshotRoundTrip(g, "big_plains", 2);
    expect(a.troops() + b.troops()).toBeGreaterThan(180_000);
  });

  it.each([false, true])(
    "keeps the only paid route after a transient counter (reverse %s)",
    async (reverse) => {
      const { g, west, east, tile, tick } = await bottleneck(1, reverse);
      const [column] = west.outgoingAttacks();
      tick();
      expect(g.ownerID(tile(100, 0))).toBe(west.smallID());
      expect(east.outgoingAttacks()).toHaveLength(0);
      await expectSnapshotRoundTrip(g, "big_plains", 1);
      expect(g.ownerID(tile(101, 0))).toBe(west.smallID());
      expect(column.isActive()).toBe(true);
      expect(column.troops()).toBeGreaterThan(90_000);
    },
  );

  it.each([false, true])(
    "reinforces a click overtaken on the dispatch tick (empty %s)",
    async (empty) => {
      const { g, order, west, tick, tile } = await quickBoard({ empty });
      order(west, 170, 45, 100_000);
      tick();
      const [kept] = west.outgoingAttacks();
      order(west, 100, 45, 20_000);
      tick();
      expect(g.ownerID(tile(100, 45))).toBe(west.smallID());
      expect(west.troops()).toBe(80_000);
      expect(west.outgoingAttacks().map((a) => a.id())).toEqual([kept.id()]);
      expect(kept.troops()).toBeGreaterThan(100_000);
      expect(g.troopFlow!.attackFeedback(west)).toMatchObject([
        { attackID: kept.id(), reason: "merged", returnedTroops: 0 },
      ]);
      await expectSnapshotRoundTrip(g, "big_plains", 2);
    },
  );

  it("matches a delayed click to its local supplied wave even after a save", async () => {
    const { g, order, west, tick, flow, tile } = await quickBoard({
      empty: true,
    });
    order(west, 170, 35, 60_000);
    order(west, 170, 165, 60_000);
    tick();
    const [north, south] = west.outgoingAttacks();
    // By dispatch the click was crossed just before this tick, so the
    // in-tick payment record is no longer present.
    order(west, 100, 165, 20_000);
    west.conquer(tile(100, 165));
    await expectSnapshotRoundTrip(g, "big_plains", 1);
    expect(west.troops()).toBe(60_000);
    expect(north.troops()).toBeLessThan(60_000);
    expect(south.troops()).toBeGreaterThan(60_000);
    expect(flow.attackFeedback(west)).toContainEqual(
      expect.objectContaining({
        attackID: south.id(),
        reason: "merged",
        returnedTroops: 0,
      }),
    );
  });

  it("does not divert an overtaken click to a remote front on the same shore", async () => {
    const { west, order, tick, tile, flow } = await quickBoard({ empty: true });
    order(west, 170, 20, 60_000);
    order(west, 100, 170, 16);
    tick();
    order(west, 100, 170, 20_000);
    tick();
    expect(west.troops()).toBe(139_984);
    expect(west.outgoingAttacks()).toHaveLength(1);
    expect(flow.attackFeedback(west)).toContainEqual(
      expect.objectContaining({
        state: "ended",
        reason: "target_lost",
        contactTile: tile(100, 170),
      }),
    );
  });

  it.each([false, true])(
    "returns a lost tip's survivors only to its launch shore (rerouted %s)",
    async (rerouted) => {
      const { g, order, flow, west, east, tick, tile, total } =
        await quickBoard({
          river: true,
          empty: true,
        });
      order(west, 170, 45, 50_000);
      tick();
      if (rerouted) west.conquer(tile(100, 45));
      tick(2);
      await expectSnapshotRoundTrip(g, "big_plains", 1);
      const [column] = west.outgoingAttacks();
      const tip = flow.visibleFront(column)!;
      expect(g.x(tip)).toBeGreaterThan(100);
      const south = () => total(west, (t) => g.y(t) > 100);
      const cost = (west.numTilesOwned() - 19_900 - Number(rerouted)) * 16;
      // Cut off the head first, then overrun it. The original launch shore
      // still exists. Crossing the river to return to other land is forbidden.
      for (const t of [...west.tiles()])
        if (g.x(t) >= 100 && t !== tip) east.conquer(t);
      east.conquer(tip);
      expect(g.owner(tile(99, 45))).toBe(west);
      column.orderRetreat();
      column.executeRetreat();
      // Measure the surviving garrisons after the territory changes,
      // immediately before the refund.
      const isolated = south();
      const reserve = west.troops();
      const survivors = column.troops();
      expect(column.troops() + cost).toBe(50_000);
      tick();
      expect(flow.attackFeedback(west)).toMatchObject([
        { reason: "cut_off", state: "ended", returnedTroops: survivors },
      ]);
      tick();
      expect(flow.attackFeedback(west)).toEqual([]);
      expect(west.outgoingAttacks()).toHaveLength(0);
      expect(west.troops()).toBe(reserve + survivors);
      expect(total()).toBeCloseTo(west.troops());
      expect(south()).toBeCloseTo(isolated);
    },
  );
});
