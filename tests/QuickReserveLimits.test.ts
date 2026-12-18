import { limitRegionMass } from "@openfront/engine/game/QuickReserveLimits";
import { describe, expect, it } from "vitest";
import { quickBoard } from "./util/QuickBoard";
import { expectSnapshotRoundTrip } from "./util/Snapshot";

type Board = Awaited<ReturnType<typeof quickBoard>>;

function readRegion(b: Board, include = (_tile: number) => true) {
  let total = 0;
  let count = 0;
  let minimum = Infinity;
  let maximum = 0;
  for (const tile of b.west.tiles()) {
    if (!include(tile)) continue;
    const mass = b.flow.density(b.west, tile);
    total += mass;
    count++;
    minimum = Math.min(minimum, mass);
    maximum = Math.max(maximum, mass);
  }
  const mean = total / count;
  expect(minimum).toBeGreaterThanOrEqual(0.3 * mean - 1e-8);
  expect(maximum).toBeLessThanOrEqual(4 * mean + 1e-8);
  return { total, minimum, maximum, mean };
}

describe("connected quick-play reserve limits", () => {
  it("clears stale garrisons on a shore whose remaining force is zero", () => {
    const mass = Float64Array.from([8, 7, 0, 9]);
    limitRegionMass(mass, [0, 2, 3, 1], 3, 0);
    expect(mass).toEqual(Float64Array.from([0, 7, 0, 0]));
  });

  it("leaves a garrison exactly on either bound bit-for-bit unchanged", () => {
    const mass = Float64Array.from([3, 3, 4, 5, 5, 40]);
    const original = mass.slice();
    limitRegionMass(mass, [0, 1, 2, 3, 4, 5], 6, 10);
    expect(mass).toEqual(original);
  });

  it.each([
    [80, 4, 4, 4, 4, 4, 0, 0, 0, 0],
    [35, 35, 30, 0, 0, 0, 0, 0, 0, 0],
  ])(
    "settles a newly cut region with a %i-unit peak without touching other land",
    (...values) => {
      const mass = Float64Array.from([...values, 99]);
      const order = Uint32Array.from(mass.keys());
      limitRegionMass(mass, order, values.length, 10);
      const bounded = mass.slice(0, values.length);
      expect(Math.min(...bounded)).toBeGreaterThanOrEqual(3 - 1e-8);
      expect(Math.max(...bounded)).toBeLessThanOrEqual(40 + 1e-8);
      expect(bounded.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 9);
      expect(mass[values.length]).toBe(99);
      limitRegionMass(mass, order, values.length, 10);
      expect(mass.slice(0, values.length)).toEqual(bounded);
    },
  );

  it.each(["start", "quick"] as const)(
    "widens an overloaded %s point as it charges and releases the reserve",
    async (kind) => {
      const b = await quickBoard();
      const { flow, west, tile, at, tick } = b;
      const center = tile(50, 50);
      flow.paint(west, center, west.troops(), 100, kind);
      const first = readRegion(b);
      const nearby = at(50, 85);
      expect(first.total).toBeCloseTo(west.troops(), 5);
      if (kind === "start") {
        for (let i = 1; i < 30; i++)
          flow.paint(west, center, west.troops(), 100, "move");
      } else tick(10);
      const full = readRegion(b);
      expect(full.total).toBeCloseTo(west.troops(), 5);
      expect(full.minimum).toBeCloseTo(3, 7);
      expect(at(50, 50)).toBeGreaterThan(at(50, 60));
      expect(at(50, 60)).toBeGreaterThan(at(50, 85));
      expect(at(50, 85)).toBeGreaterThan(nearby);
      expect(flow.defenseAnchors(west)[0].strength).toBeCloseTo(70);
      tick(kind === "quick" ? 240 : 250);
      const fading = readRegion(b);
      expect(fading.minimum).toBeCloseTo(6.5, 7);
      expect(fading.total).toBeCloseTo(west.troops(), 5);
      tick(40);
      let last = at(50, 50);
      for (let i = 0; i < 10; i++) {
        tick();
        const current = at(50, 50);
        expect(current).toBeLessThan(last);
        if (i === 9) expect(last - current).toBeLessThan(0.11);
        last = current;
      }
      expect(at(50, 50)).toBeCloseTo(10);
      expect(at(0, 199)).toBeCloseTo(10);
    },
  );

  it("keeps a small point's exact compact kernel while it fits", async () => {
    const b = await quickBoard();
    const { flow, west, tile, at, tick } = b;
    flow.paint(west, tile(50, 50), 2_000, 100, "quick");
    const initial = at(50, 50);
    tick(10);
    const radius = Math.sqrt(west.numTilesOwned()) * 0.14;
    let area = 0;
    for (let x = -20; x <= 20; x++)
      for (let y = -20; y <= 20; y++)
        area += Math.max(0, 1 - (x * x + y * y) / radius ** 2) ** 2;
    expect(at(50, 50)).toBeCloseTo(9.9 + 2_000 / area, 8);
    expect(at(50, 50) - 10).toBeCloseTo(3 * (initial - 10), 8);
    expect(at(50, 70)).toBeCloseTo(9.9, 8);
    expect(readRegion(b).total).toBeCloseTo(west.troops(), 5);
  });

  it("shares the budget across overlapping strokes and converted pulses", async () => {
    const b = await quickBoard();
    const { g, flow, west, tile, tick, at } = b;
    flow.rally(west, tile(50, 25), west.troops(), 100);
    flow.rally(west, tile(50, 160), west.troops(), 100);
    flow.paint(west, tile(48, 45), west.troops(), 100, "quick");
    flow.paint(west, tile(52, 45), west.troops(), 100, "quick");
    flow.paint(west, tile(52, 85), west.troops(), 100, "move");
    tick(3);
    await expectSnapshotRoundTrip(g, "big_plains", 8);
    const region = readRegion(b);
    expect(region.total).toBeCloseTo(west.troops(), 5);
    expect(region.minimum).toBeCloseTo(3, 7);
    for (const y of [25, 45, 65, 85, 160])
      expect(at(50, y)).toBeGreaterThan(10);
    expect(flow.defenseAnchors(west)).toHaveLength(4);
  });

  it("apportions an eroded line on both sides of a new cut using only survivors there", async () => {
    const b = await quickBoard();
    const { g, flow, west, east, tile, tick, total, at } = b;
    const north = (t: number) => g.y(t) < 100;
    const south = (t: number) => g.y(t) > 100;
    flow.paint(west, tile(50, 35), west.troops(), 100, "quick");
    flow.paint(west, tile(50, 165), west.troops(), 100, "move");
    tick(10);
    for (let x = 0; x < 100; x++) east.conquer(tile(x, 100));
    east.conquer(tile(50, 165));
    const above = total(west, north);
    const below = total(west, south);
    tick();
    expect(readRegion(b, north).total).toBeCloseTo(above, 5);
    expect(readRegion(b, south).total).toBeCloseTo(below, 5);
    expect(at(50, 35)).toBeGreaterThan(at(0, 0));
    expect(at(50, 164)).toBeGreaterThan(at(0, 199));
    await expectSnapshotRoundTrip(g, "big_plains", 3);
  });

  it("leaves a one-cell island at its own mean under a rally and its upgrade", async () => {
    const b = await quickBoard();
    const { flow, west, east, tile, tick, at, total } = b;
    east.conquer(tile(0, 1));
    east.conquer(tile(1, 0));
    const before = at(0, 0);
    const mainland = at(50, 50);
    flow.rally(west, tile(0, 0), west.troops(), 100);
    tick();
    expect(at(0, 0)).toBeCloseTo(before, 8);
    flow.paint(west, tile(0, 0), west.troops(), 100, "quick");
    tick(10);
    expect(at(0, 0)).toBeCloseTo(before, 8);
    expect(at(50, 50)).toBeCloseTo(mainland, 8);
    expect(total()).toBeCloseTo(west.troops(), 5);
  });

  it("does not replace the mainland order with a later, overrun island rally", async () => {
    const { flow, west, east, tile, tick } = await quickBoard();
    east.conquer(tile(0, 1));
    east.conquer(tile(1, 0));
    const mainland = tile(50, 150);
    flow.rally(west, mainland, west.troops(), 100);
    flow.rally(west, tile(0, 0), west.troops(), 100);
    tick(5);
    expect(flow.defenseAnchors(west)).toHaveLength(2);
    east.conquer(tile(0, 0));
    tick();
    expect(flow.defenseAnchors(west)).toMatchObject([
      { tile: mainland, kind: "rally", remainingTicks: 93 },
    ]);
  });

  it("releases the severed edge of an expanded guard even without ink there", async () => {
    const b = await quickBoard();
    const { g, flow, west, east, tile, tick, at, total } = b;
    flow.paint(west, tile(50, 35), west.troops(), 100, "quick");
    tick(10);
    // The painted radius is under 20 cells. Only the redistributed
    // surplus has reached the lower side of this line.
    for (let x = 0; x < 100; x++) east.conquer(tile(x, 60));
    tick();
    const south = (t: number) => g.y(t) > 60;
    const before = total(west, south);
    expect(at(50, 65)).toBeGreaterThan(at(0, 199));
    tick(60);
    expect(at(50, 65)).toBeCloseTo(at(0, 199), 8);
    expect(at(50, 35)).toBeGreaterThan(at(0, 0));
    expect(readRegion(b, south).total).toBeCloseTo(before, 5);
    expect(flow.defenseAnchors(west)).toHaveLength(1);
  });

  it("limits only the arriving wave and resumes mid-march without borrowing from the far shore", async () => {
    const b = await quickBoard({ river: true });
    const { g, flow, west, tile, tick, at } = b;
    const north = (t: number) => g.y(t) < 100;
    const south = (t: number) => g.y(t) > 100;
    flow.dispatch(west, 65_000, tile(50, 50), 100, 10);
    const before = readRegion(b, north);
    const other = readRegion(b, south);
    expect(before.mean).toBeLessThan(other.mean / 2);
    flow.rally(west, tile(50, 50), west.troops(), 100);
    expect(flow.defenseAnchors(west)[0].strength).toBeCloseTo(70);
    expect(at(50, 50)).toBeGreaterThan(before.mean);
    expect(at(50, 90)).toBeCloseTo(before.mean, 8);
    tick(2);
    expect(at(50, 90)).toBeCloseTo(before.mean, 8);
    expect(readRegion(b, north).total).toBeCloseTo(before.total, 5);
    await expectSnapshotRoundTrip(g, "big_plains", 6);
    expect(readRegion(b, north).total).toBeCloseTo(before.total, 5);
    expect(at(50, 90)).toBeLessThan(before.mean);
    expect(at(50, 150)).toBeCloseTo(other.mean, 8);
    expect(readRegion(b, south).total).toBeCloseTo(other.total, 5);
    flow.rally(west, tile(50, 150), west.troops(), 100);
    tick();
    expect(at(50, 150)).toBeGreaterThan(other.mean);
    expect(at(50, 190)).toBeCloseTo(other.mean, 8);
    expect(readRegion(b, north).total).toBeCloseTo(before.total, 5);
    flow.paint(west, tile(50, 150), west.troops(), 100, "quick");
    tick(10);
    expect(readRegion(b, north).total).toBeCloseTo(before.total, 5);
    expect(readRegion(b, south).total).toBeCloseTo(other.total, 5);
    expect(at(50, 150)).toBeGreaterThan(2 * other.mean);
  });

  it("does not pull a distant garrison down a one-cell corridor ahead of the wave", async () => {
    const b = await quickBoard();
    const { g, flow, west, east, tile, tick, at } = b;
    for (let x = 0; x < 100; x++) east.conquer(tile(x, 1));
    const strip = (t: number) => g.y(t) === 0;
    const original = readRegion(b, strip);
    flow.rally(west, tile(0, 0), west.troops(), 100);
    tick(19);
    expect(readRegion(b, strip).total).toBeCloseTo(original.total, 6);
    expect(at(99, 0)).toBeCloseTo(original.mean, 8);
    expect(at(0, 0)).toBeGreaterThan(at(1, 0));
    expect(at(1, 0)).toBeGreaterThan(at(30, 0));
    tick(20);
    expect(at(99, 0)).toBeLessThan(original.mean);
    expect(at(80, 0)).toBeLessThan(original.mean * 0.95);
    expect(readRegion(b, strip).total).toBeCloseTo(original.total, 6);
  });

  it("does not compound the levy on redirects or release", async () => {
    const b = await quickBoard();
    const { flow, west, tile, tick, at } = b;
    for (let i = 0; i < 18; i++) {
      flow.rally(west, tile(50 + (i % 2), 50), west.troops(), 100);
      tick();
      expect(readRegion(b).total).toBeCloseTo(west.troops(), 5);
    }
    tick(39);
    const held = at(51, 50);
    expect(at(0, 199)).toBeLessThan(8);
    tick(30);
    expect(at(51, 50)).toBeLessThan(held);
    expect(readRegion(b).total).toBeCloseTo(west.troops(), 5);
    tick(30);
    expect(at(51, 50)).toBeCloseTo(10, 8);
  });

  it("leaves a nonuniform idle shore untouched even as the other guard expires", async () => {
    const b = await quickBoard({ river: true });
    const { g, flow, west, east, at, tile, tick } = b;
    flow.dispatch(west, 20_000, tile(50, 50), 100, 10);
    east.conquer(tile(70, 150));
    tick();
    const near = at(70, 151);
    const far = at(0, 199);
    expect(near).toBeGreaterThan(far);
    flow.paint(west, tile(50, 50), west.troops(), 100, "quick");
    tick(10);
    expect(at(70, 151)).toBe(near);
    expect(at(0, 199)).toBe(far);
    tick(290);
    expect(at(70, 151)).toBe(near);
    expect(at(0, 199)).toBe(far);
    expect(at(50, 50)).toBeCloseTo(at(0, 0), 8);
    expect(readRegion(b, (t) => g.y(t) < 100).mean).toBeLessThan(far);
  });

  it("fades both halves of a severed wave without smoothing an unrelated island", async () => {
    const b = await quickBoard({ river: true });
    const { g, flow, west, east, at, tile, tick } = b;
    flow.dispatch(west, 20_000, tile(50, 50), 100, 10);
    east.conquer(tile(70, 150));
    tick();
    const idle = at(70, 151);
    expect(idle).toBeGreaterThan(at(0, 199));
    flow.rally(west, tile(45, 50), west.troops(), 100);
    tick(20);
    for (let y = 0; y < 100; y++) east.conquer(tile(50, y));
    tick();
    expect(at(51, 50)).toBeGreaterThan(at(99, 0));
    await expectSnapshotRoundTrip(g, "big_plains", 3);
    tick(75);
    expect(at(51, 50)).toBeCloseTo(at(99, 0), 8);
    expect(at(45, 50)).toBeCloseTo(at(0, 0), 8);
    expect(at(70, 151)).toBe(idle);
  });

  it("prioritizes a live order when the detached garrison rejoins it", async () => {
    const b = await quickBoard();
    const { flow, west, east, at, tile, tick } = b;
    const point = tile(50, 85);
    flow.rally(west, point, west.troops(), 100);
    tick(18);
    for (let x = 0; x < 100; x++) east.conquer(tile(x, 100));
    tick();
    expect(flow.defenseAnchors(west)).toMatchObject([
      { tile: point, kind: "rally", remainingTicks: 80 },
    ]);
    west.conquer(tile(50, 100));
    tick();
    expect(flow.defenseAnchors(west)).toMatchObject([
      { tile: point, kind: "rally", remainingTicks: 79 },
    ]);
    expect(at(50, 85)).toBeGreaterThan(at(0, 199));
    expect(readRegion(b).total).toBeCloseTo(west.troops(), 5);
  });
});
