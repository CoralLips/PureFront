import { describe, expect, it } from "vitest";
import { quickBoard } from "./util/QuickBoard";
import { expectSnapshotRoundTrip } from "./util/Snapshot";

describe("quick-play guard charging", () => {
  it("starts at ten samples and charges on each of the next ten ticks, across a save", async () => {
    const { g, west, order, tick, at, total, flow } = await quickBoard();
    const anchor = () => flow.defenseAnchors(west)[0];
    order(west, 50, 50, 60_000, 100, "quick");
    tick();
    // The first ten samples already fill the centre. The next twenty
    // keep drawing the same two percent per tick into the surrounding land.
    let shoulder = 0;
    for (let i = 0; i <= 5; i++) {
      if (i) tick();
      expect(anchor()).toMatchObject({
        kind: "guard",
        phase: "gathering",
        strength: expect.closeTo(10 + 2 * i),
        remainingTicks: 300 - i,
      });
      expect(at(50, 50)).toBeCloseTo(40, 7);
      expect(at(50, 70)).toBeGreaterThan(shoulder);
      shoulder = at(50, 70);
      expect(at(0, 199)).toBeCloseTo(9 - 0.2 * i, 7);
      expect(total()).toBeCloseTo(west.troops(), 5);
    }
    await expectSnapshotRoundTrip(g, "big_plains", 4);
    expect(anchor().strength).toBeCloseTo(28);
    tick();
    expect(anchor()).toMatchObject({
      phase: "holding",
      strength: 30,
      remainingTicks: 290,
    });
    expect(at(50, 50)).toBeCloseTo(40, 7);
    expect(at(50, 70)).toBeGreaterThan(shoulder);
    expect(at(0, 199)).toBeCloseTo(7, 7);
    expect(total()).toBeCloseTo(west.troops(), 5);
    tick(190);
    expect(anchor().strength).toBe(30);
    tick(50);
    expect(anchor()).toMatchObject({ phase: "fading", strength: 15 });
    expect(at(0, 199)).toBeCloseTo(8.5, 7);
    tick(50);
    expect(anchor()).toBeUndefined();
    expect(at(50, 50)).toBeCloseTo(10);
  });

  it("charges a released line after three ticks, leaving a stationary manual point alone", async () => {
    const { g, flow, west, order, tick, at, total } = await quickBoard();
    const levels = () =>
      flow.defenseAnchors(west).map((a) => Math.round(a.strength));
    order(west, 70, 150, 60_000, 100, "start");
    order(west, 30, 20, 60_000, 100, "start");
    order(west, 30, 80, 60_000, 100, "move");
    tick();
    const middle = at(30, 50);
    expect(levels()).toEqual([1, 2]);
    tick(2);
    expect(levels()).toEqual([1, 2]);
    tick();
    expect(levels()).toEqual([1, 3]);
    expect(at(30, 50)).toBeGreaterThan(middle);
    await expectSnapshotRoundTrip(g, "big_plains", 5);
    expect(levels()).toEqual([1, 8]);
    tick(22);
    expect(levels()).toEqual([1, 30]);
    expect(total()).toBeCloseTo(west.troops(), 5);
  });

  it("continues a quick drag at +2 without stacking the idle-line increment", async () => {
    const { g, flow, west, order, tick, at, total } = await quickBoard();
    order(west, 30, 30, 60_000, 100, "quick");
    order(west, 30, 90, 60_000, 100, "move");
    await expectSnapshotRoundTrip(g, "big_plains", 1);
    const [line] = flow.defenseAnchors(west);
    expect(line.strength).toBeCloseTo(11);
    expect(at(30, 60)).toBeGreaterThan(at(70, 60));
    tick(4);
    expect(flow.defenseAnchors(west)[0].strength).toBeCloseTo(19);
    tick(6);
    expect(flow.defenseAnchors(west)[0].strength).toBe(30);
    expect(total()).toBeCloseTo(west.troops(), 5);
  });

  it("renews only the clicked point without losing charge or duplicating a reserve", async () => {
    const { flow, west, tile, order, tick, at, total } = await quickBoard();
    const point = tile(30, 30);
    order(west, 30, 30, 60_000, 100, "quick");
    order(west, 70, 160, 60_000, 100, "quick");
    tick(4);
    expect(at(30, 30)).toBeGreaterThan(at(30, 90));
    expect(at(70, 160)).toBeGreaterThan(at(30, 90));
    flow.paint(west, point, 30_000, 80, "quick");
    const anchors = flow.defenseAnchors(west);
    expect(anchors).toHaveLength(2);
    expect(anchors[1]).toMatchObject({
      tile: point,
      remainingTicks: 300,
      strength: expect.closeTo(8),
    });
    expect(anchors[0].strength).toBeCloseTo(16);
    tick(10);
    expect(flow.defenseAnchors(west).map((a) => a.strength)).toEqual([30, 15]);
    expect(total()).toBeCloseTo(west.troops(), 5);
  });

  it("evicts the oldest of six guards per shore, including paths, but keeps a renewed point", async () => {
    const { flow, west, tile, tick, total } = await quickBoard({ river: true });
    const anchors = () => flow.defenseAnchors(west).map((a) => a.tile);
    const south = tile(50, 150);
    const north = [
      tile(20, 10),
      tile(20, 40),
      tile(20, 80),
      tile(50, 40),
      tile(80, 10),
      tile(80, 40),
      tile(80, 80),
    ];
    flow.paint(west, south, 40_000, 100, "quick");
    for (const t of north.slice(0, 6))
      flow.paint(west, t, 40_000, 100, "quick");
    flow.paint(west, north[0], 40_000, 100, "quick");
    flow.paint(west, tile(55, 80), 40_000, 100, "start");
    flow.paint(west, north[6], 40_000, 100, "move");
    expect(anchors()).toEqual([
      south,
      ...north.slice(2, 6),
      north[0],
      north[6],
    ]);
    tick(12);
    expect(total()).toBeCloseTo(west.troops(), 5);
  });
});
