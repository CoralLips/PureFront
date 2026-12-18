import { describe, expect, it } from "vitest";
import { quickBoard } from "./util/QuickBoard";
import { expectSnapshotRoundTrip } from "./util/Snapshot";

describe("multiple quick-play rally points", () => {
  it("upgrades the first tap of the double-click even when another pulse is closer", async () => {
    const { flow, west, tile, order, tick, total } = await quickBoard();
    order(west, 10, 150, 40_000, 100, "quick");
    order(west, 43, 40, 40_000);
    tick(4);
    order(west, 60, 40, 40_000);
    order(west, 50, 40, 40_000, 100, "quick");
    tick();
    expect(flow.defenseAnchors(west)).toMatchObject([
      { kind: "guard", tile: tile(10, 150) },
      { kind: "rally", tile: tile(43, 40), remainingTicks: 96 },
      { kind: "guard", tile: tile(50, 40) },
    ]);
    expect(total()).toBeCloseTo(west.troops(), 5);
  });

  it.each([12, 13])(
    "upgrades just the nearby wave when a quick order lands %i tiles away",
    async (distance) => {
      const { g, flow, west, tile, tick, total } = await quickBoard();
      const old = tile(40, 40);
      const next = tile(40 + distance, 40);
      flow.rally(west, old, 40_000, 50);
      tick(4);
      const [prior] = flow.defenseAnchors(west);
      flow.paint(west, next, 60_000, 100, "quick");
      const anchors = flow.defenseAnchors(west);
      expect(anchors.filter((a) => a.kind === "rally")).toMatchObject(
        distance === 12
          ? []
          : [
              {
                tile: old,
                strength: prior.strength,
                remainingTicks: prior.remainingTicks,
              },
            ],
      );
      expect(anchors.filter((a) => a.kind === "guard")).toMatchObject([
        { tile: next, phase: "gathering", remainingTicks: 300 },
      ]);
      await expectSnapshotRoundTrip(g, "big_plains", 10);
      expect(total()).toBeCloseTo(west.troops(), 5);
    },
  );

  it("reapplies both quotas when a bridge reconnects two full shores", async () => {
    const { g, flow, west, east, tile, tick, total } = await quickBoard();
    for (let x = 0; x < 100; x++) east.conquer(tile(x, 100));
    const guards: number[] = [];
    const pulses: number[] = [];
    for (const y of [30, 150]) {
      for (const x of [10, 35, 60, 85]) {
        const t = tile(x, y);
        guards.push(t);
        flow.paint(west, t, 40_000, 100, "quick");
      }
      for (const x of [10, 50, 90]) {
        const t = tile(x, y + 30);
        pulses.push(t);
        flow.rally(west, t, 40_000, 100);
      }
    }
    tick(11);
    expect(flow.defenseAnchors(west)).toHaveLength(14);
    west.conquer(tile(50, 100));
    tick();
    const left = flow.defenseAnchors(west);
    expect(left.filter((a) => a.kind === "rally").map((a) => a.tile)).toEqual(
      pulses.slice(-4),
    );
    expect(left.filter((a) => a.kind === "guard").map((a) => a.tile)).toEqual(
      guards.slice(-6),
    );
    await expectSnapshotRoundTrip(g, "big_plains", 2);
    expect(total()).toBeCloseTo(west.troops(), 5);
  });

  it("shares one reserve on the last hold tick without extending the first rally", async () => {
    const { g, flow, west, tile, at, tick, total } = await quickBoard();
    const anchors = () => flow.defenseAnchors(west);
    const a = tile(30, 40),
      b = tile(70, 160);
    flow.rally(west, a, 40_000, 100);
    tick(39);
    const [held] = anchors();
    expect(held.remainingTicks).toBe(60);
    flow.rally(west, b, 40_000, 100);
    expect(anchors()).toHaveLength(2);
    expect(anchors().find((p) => p.tile === a)).toMatchObject({
      kind: "rally",
      remainingTicks: held.remainingTicks,
    });
    expect(anchors().find((p) => p.tile === b)?.kind).toBe("rally");
    // Two 20% orders leave 80% of the original 10 troops per tile at home.
    expect(at(0, 0)).toBeCloseTo(8, 8);
    expect(at(30, 40)).toBeGreaterThan(10);
    expect(at(70, 160)).toBeGreaterThan(10);
    expect(total()).toBeCloseTo(west.troops(), 5);
    await expectSnapshotRoundTrip(g, "big_plains", 5);
    expect(anchors().find((p) => p.tile === a)?.phase).toBe("fading");
    tick(55);
    expect(anchors().map((p) => p.tile)).toEqual([b]);
    expect(at(30, 40)).toBeCloseTo(at(0, 0), 8);
    expect(at(70, 160)).toBeGreaterThan(10);
    tick(40);
    expect(anchors()).toEqual([]);
    expect(at(70, 160)).toBeCloseTo(10, 8);
    expect(total()).toBeCloseTo(west.troops(), 5);
  });

  it("uses a 12-step minimum on a small island", async () => {
    const { flow, west, east, tile, tick, total } = await quickBoard();
    // The northern strip has 1,000 cells, so two marches cover only 8.
    for (let x = 0; x < 100; x++) east.conquer(tile(x, 10));
    const points = () => flow.defenseAnchors(west).map((p) => p.tile);
    flow.rally(west, tile(10, 5), 40_000, 100);
    tick();
    flow.rally(west, tile(22, 5), 40_000, 100);
    expect(points()).toEqual([tile(22, 5)]);
    tick();
    flow.rally(west, tile(35, 5), 40_000, 100);
    expect(points()).toEqual([tile(22, 5), tile(35, 5)]);
    expect(total()).toBeCloseTo(west.troops(), 5);
  });

  it("redirects one wave up to two marches away and never promotes a fading wave", async () => {
    const { flow, west, tile, tick } = await quickBoard();
    const anchors = () => flow.defenseAnchors(west);
    flow.rally(west, tile(40, 40), 40_000, 100);
    tick(2);
    // On 20,000 cells a march is 15 land steps.
    flow.rally(west, tile(40, 70), 40_000, 100);
    expect(anchors()).toMatchObject([
      { tile: tile(40, 70), phase: "gathering" },
    ]);
    tick(40);
    expect(anchors()[0].phase).toBe("fading");
    flow.rally(west, tile(40, 160), 40_000, 100);
    expect(anchors()).toMatchObject([
      { tile: tile(40, 160), phase: "gathering" },
    ]);
  });

  it("counts the land detour between nearby tiles on either side of an enemy line", async () => {
    const { flow, west, east, tile, tick, total } = await quickBoard();
    // A crossing at x=99 joins the two sides, 150 land steps apart.
    for (let x = 0; x < 99; x++) east.conquer(tile(x, 100));
    const a = tile(25, 99),
      b = tile(25, 101);
    flow.rally(west, a, 40_000, 100);
    tick();
    flow.rally(west, b, 40_000, 100);
    tick();
    expect(flow.defenseAnchors(west).map((p) => p.tile)).toEqual([a, b]);
    expect(total()).toBeCloseTo(west.troops(), 5);
  });

  it("refreshes a nearby pulse using its previous radius and keeps distant pulses", async () => {
    const { flow, west, tile, tick, total } = await quickBoard();
    flow.paint(west, tile(20, 170), 40_000, 100, "start");
    const rallies = () =>
      flow.defenseAnchors(west).filter((p) => p.kind === "rally");
    flow.rally(west, tile(30, 40), 40_000, 100);
    flow.rally(west, tile(30, 100), 40_000, 100);
    tick(12);
    // 75% of the original radius is 14.85. A wider new order must
    // not absorb the point 15 steps away.
    flow.rally(west, tile(44, 40), 40_000, 100);
    expect(rallies()).toHaveLength(2);
    expect(
      rallies().find((p) => p.tile === tile(30, 100))?.remainingTicks,
    ).toBe(88);
    expect(rallies().find((p) => p.tile === tile(44, 40))?.remainingTicks).toBe(
      100,
    );
    flow.rally(west, tile(59, 40), 40_000, 50);
    expect(
      rallies()
        .map((p) => p.tile)
        .sort((a, b) => a - b),
    ).toEqual([tile(44, 40), tile(59, 40), tile(30, 100)]);
    expect(total()).toBeCloseTo(west.troops(), 5);
  });

  it("evicts only the oldest local pulse at the four-point limit", async () => {
    const { g, flow, west, tile, order, tick, total, at } = await quickBoard({
      river: true,
    });
    const south = (t: number) => g.y(t) > 100;
    const before = total(west, south);
    order(west, 20, 150, 40_000, 100, "start");
    order(west, 20, 50, 40_000, 100, "start");
    order(west, 80, 150, 40_000);
    tick();
    const held = at(80, 150);
    for (const [x, y] of [
      [20, 20],
      [80, 20],
      [20, 80],
      [80, 80],
      [50, 50],
    ]) {
      order(west, x, y, 40_000);
      tick();
    }
    const anchors = flow.defenseAnchors(west);
    expect(anchors.filter((p) => p.kind === "guard")).toHaveLength(2);
    expect(
      anchors.filter((p) => p.kind === "rally").map((p) => p.tile),
    ).toEqual([
      tile(80, 150),
      tile(80, 20),
      tile(20, 80),
      tile(80, 80),
      tile(50, 50),
    ]);
    expect(at(20, 20)).toBeCloseTo(at(0, 0), 8);
    expect(at(80, 150)).toBeCloseTo(held, 8);
    expect(total(west, south)).toBeCloseTo(before, 5);
    expect(total()).toBeCloseTo(west.troops(), 5);
  });

  it("turns only the first tap within 12 tiles into a quick guard, even near a river", async () => {
    const { g, flow, west, tile, order, tick, total } = await quickBoard({
      river: true,
    });
    const south = (t: number) => g.y(t) > 100;
    const before = total(west, south);
    order(west, 50, 101, 40_000);
    order(west, 63, 95, 40_000);
    tick();
    order(west, 38, 95, 40_000);
    tick();
    order(west, 50, 95, 40_000, 100, "quick");
    tick();
    const anchors = flow.defenseAnchors(west);
    expect(anchors.filter((p) => p.kind === "guard")).toMatchObject([
      { tile: tile(50, 95) },
    ]);
    expect(
      anchors.filter((p) => p.kind === "rally").map((p) => p.tile),
    ).toEqual([tile(50, 101), tile(63, 95)]);
    await expectSnapshotRoundTrip(g, "big_plains", 5);
    expect(total(west, south)).toBeCloseTo(before, 5);
    expect(total()).toBeCloseTo(west.troops(), 5);
  });
});
