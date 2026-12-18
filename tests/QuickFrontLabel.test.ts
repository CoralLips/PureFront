import { snapshotGame } from "@openfront/engine/snapshot/GameSnapshot";
import { expect, it } from "vitest";
import { quickBoard } from "./util/QuickBoard";
import { bytesEqual, roundTrip } from "./util/Snapshot";

it.each([170, 110])(
  "follows the actual point front through the approach and expansion (x=%i)",
  async (x) => {
    const { g, west, east, tick, flow, order, tile } = await quickBoard();
    order(west, x, 45, 100_000);
    tick();
    const [attack] = west.outgoingAttacks();
    const expected: number[] = [],
      actual: number[] = [];
    for (let i = 0; i < 10; i++) {
      tick();
      let tip = 99;
      while (g.owner(tile(tip + 1, 45)) === west) tip++;
      expected.push(tile(tip, 45));
      const [position] = attack.clusteredPositions();
      actual.push(position);
    }
    expect(actual).toEqual(expected);
    const [head] = attack.clusteredPositions();
    expect(g.owner(head)).toBe(west);
    expect(g.neighbors(head).some((t) => g.owner(t) === east)).toBe(true);
    expect(g.y(head)).toBe(45);
    const { bytes, restored } = await roundTrip(g, "big_plains");
    const anchor = flow.visibleFront(attack);
    expect(
      restored.player(west.id()).outgoingAttacks()[0].clusteredPositions(),
    ).toEqual([head]);
    expect(attack.clusteredPositions()).toEqual([head]);
    expect(flow.visibleFront(attack)).toBe(anchor);
    expect(bytesEqual(bytes, snapshotGame(g))).toBe(true);

    // Rendering frequency must never affect the next combat turns. Poll
    // only one game, then compare every saved field against the other.
    for (let i = 0; i < 10; i++) {
      attack.clusteredPositions();
      tick();
      restored.executeNextTick();
    }
    expect(bytesEqual(snapshotGame(g), snapshotGame(restored))).toBe(true);
  },
);

it.each([20, 60, 90, 100])(
  "keeps simultaneous lanes on their own contact at %i percent",
  async (focus) => {
    const { g, west, east, tick, order } = await quickBoard();
    const rows = [15, 70, 125, 180];
    for (const y of rows) order(west, 180, y, 40_000, focus);
    tick();
    for (let i = 0; i < 20; i++) {
      const labels = west.outgoingAttacks().map((a) => a.clusteredPositions());
      expect(labels).toHaveLength(rows.length);
      for (const [index, positions] of labels.entries()) {
        expect(positions).toHaveLength(1);
        const [head] = positions;
        expect(g.owner(head)).toBe(west);
        expect(g.neighbors(head).some((t) => g.owner(t) === east)).toBe(true);
        expect(Math.abs(g.y(head) - rows[index])).toBeLessThan(8);
      }
      tick();
    }
  },
);

it("keeps a diagonal advance on its bearing from a corner", async () => {
  const { g, west, east, order, tile, tick } = await quickBoard();
  for (let x = 0; x < 100; x++) {
    for (let y = 60; y < 200; y++) east.conquer(tile(x, y));
  }
  order(west, 150, 110, 100_000);
  tick();
  const [attack] = west.outgoingAttacks();
  let previous = 0;
  for (let i = 0; i < 15; i++) {
    tick();
    const [head] = attack.clusteredPositions();
    const dx = g.x(head) - 99,
      dy = g.y(head) - 59;
    expect(Math.abs(dx - dy)).toBeLessThanOrEqual(1);
    expect(dx + dy).toBeGreaterThanOrEqual(previous);
    previous = dx + dy;
  }
  expect(previous).toBeGreaterThan(10);
});

it("follows the approach through the passage around a wall", async () => {
  const { g, west, east, tick, order, tile } = await quickBoard();
  for (let y = 0; y < 75; y++) {
    east.relinquish(tile(115, y));
    g.setWater(tile(115, y));
  }
  order(west, 130, 45, 100_000);
  tick();
  const [attack] = west.outgoingAttacks();
  let [last] = attack.clusteredPositions();
  let passed = false;
  for (let i = 0; i < 30; i++) {
    tick();
    const [head] = attack.clusteredPositions();
    expect(g.manhattanDist(head, last)).toBeLessThanOrEqual(5);
    if (g.x(head) >= 115 && !passed) {
      expect(g.y(head)).toBeGreaterThanOrEqual(75);
      passed = true;
    }
    last = head;
    expect(g.owner(head)).toBe(west);
    expect(g.neighbors(head).some((t) => g.owner(t) === east)).toBe(true);
  }
  expect(passed).toBe(true);
});

it("keeps a one-cell road on the tip, then clears an exhausted contact", async () => {
  const { g, west, east, order, tile, tick } = await quickBoard();
  for (let x = 100; x < 200; x++) {
    for (const y of [49, 51]) {
      east.relinquish(tile(x, y));
      g.setWater(tile(x, y));
    }
  }
  order(west, 110, 50, 100_000);
  tick();
  const [attack] = west.outgoingAttacks();
  tick(5);
  let x = 99;
  while (g.owner(tile(x + 1, 50)) === west) x++;
  expect(x).toBeGreaterThan(110);
  expect(attack.clusteredPositions()).toEqual([tile(x, 50)]);
  // Another wave overtook the road before the next simulation tick.
  while (x < 199) west.conquer(tile(++x, 50));
  expect(attack.clusteredPositions()).toEqual([]);
});

it("drops a severed tip even if its tiles are still friendly", async () => {
  const { g, west, east, order, tile, tick, flow } = await quickBoard();
  order(west, 170, 45, 100_000);
  tick();
  const [attack] = west.outgoingAttacks();
  // Wait for the label to be ahead of its supporting shoulder. Its exact
  // frame depends on the width available to the advance.
  let cut = 0;
  let tip = 0;
  for (let i = 0; i < 20; i++) {
    tick();
    tip = attack.clusteredPositions()[0];
    cut = g.x(flow.visibleFront(attack)!) + 1;
    if (g.x(tip) > cut) break;
  }
  expect(g.x(tip)).toBeGreaterThan(cut);
  for (let y = 0; y < 100; y++) {
    const t = tile(cut, y);
    if (g.owner(t) === west) east.conquer(t);
  }
  expect(flow.supplies(attack, tip)).toBe(false);
  const [remaining] = attack.clusteredPositions();
  expect(flow.supplies(attack, remaining)).toBe(true);
  expect(g.x(remaining)).toBeLessThan(cut);
  expect(g.neighbors(remaining).some((t) => g.owner(t) === east)).toBe(true);
});

it("does not put a partial order on the far side of an encircled enemy", async () => {
  const { g, west, order, tile, tick } = await quickBoard();
  for (let y = 0; y < 180; y++) west.conquer(tile(190, y));
  for (let x = 100; x < 190; x++) west.conquer(tile(x, 0));
  order(west, 110, 45, 100_000, 60);
  tick();
  const [attack] = west.outgoingAttacks();
  const [head] = attack.clusteredPositions();
  expect(g.x(head)).toBe(99);
  expect(g.y(head)).toBe(45);
});

it.each([false, true])(
  "preserves ordinary border clusters (classic=%s)",
  async (classic) => {
    const { west, order, tile, tick } = await quickBoard({ classic });
    order(west, 170, 45, 100_000, 0);
    tick();
    const [attack] = west.outgoingAttacks();
    expect(attack.clusteredPositions()).toEqual([tile(100, 99)]);
  },
);

it.each([
  [119, 45],
  [121, 155],
])(
  "stays on one arc as a disk reaches a shore (wall x=%i, aim y=%i)",
  async (wall, row) => {
    const { g, west, east, tick, order, tile } = await quickBoard();
    for (let y = 0; y < 110; y++) {
      const water = tile(wall, row < 100 ? y : 199 - y);
      east.relinquish(water);
      g.setWater(water);
    }
    order(west, 110, row, 100_000);
    tick();
    const [attack] = west.outgoingAttacks();
    let [last] = attack.clusteredPositions();
    for (let i = 0; i < 35; i++) {
      tick();
      const [head] = attack.clusteredPositions();
      // At a shore the advancing disk can lose an entire arc in one tick.
      // A larger move is legitimate only when no nearer contact survives.
      const distance = g.manhattanDist(head, last);
      if (distance > 5) {
        expect(g.x(last)).toBeGreaterThanOrEqual(wall - 2);
        expect(Math.sign(g.y(head) - row)).toBe(row < 100 ? 1 : -1);
        let closest = Infinity;
        for (const t of west.borderTiles())
          if (g.neighbors(t).some((n) => g.owner(n) === east))
            closest = Math.min(closest, g.manhattanDist(t, last));
        expect(closest).toBeGreaterThan(5);
        expect(distance).toBeLessThanOrEqual(closest + 1);
      }
      expect(g.owner(head)).toBe(west);
      expect(g.neighbors(head).some((t) => g.owner(t) === east)).toBe(true);
      last = head;
    }
    expect(Math.abs(g.y(last) - row)).toBeGreaterThan(20);
  },
);
