import { Executor } from "@openfront/engine/execution/ExecutionManager";
import type { GameState } from "@openfront/engine/game/GameImpl";
import { snapshotGameData } from "@openfront/engine/snapshot/GameSnapshot";
import { describe, expect, it } from "vitest";
import { quickBoard } from "./util/QuickBoard";
import { expectSnapshotRoundTrip } from "./util/Snapshot";

type Board = Awaited<ReturnType<typeof quickBoard>>;

function fronts(b: Board) {
  const data = snapshotGameData(b.g).game.d as GameState;
  return data.troopFlow!.fronts.map(([, f]) => [f.aim, f.strength]);
}

function deployed(b: Board) {
  return b.west.outgoingAttacks().reduce((sum, a) => sum + a.troops(), 0);
}

it("locates each partially focused attack on its own front", async () => {
  const b = await quickBoard();
  const rows = [15, 70, 125, 180];
  for (const y of rows) b.order(b.west, 180, y, 40_000, 90);
  b.tick(5);
  expect(b.west.outgoingAttacks()).toHaveLength(rows.length);
  for (const [i, attack] of b.west.outgoingAttacks().entries()) {
    const positions = attack.clusteredPositions();
    expect(positions).toHaveLength(1);
    expect(Math.abs(b.g.y(positions[0]) - rows[i])).toBeLessThan(20);
  }
});

it("takes the slider only as a default for an order without explicit focus", async () => {
  const b = await quickBoard({ empty: true });
  const executor = new Executor(b.g, "game0001", "client01");
  b.g.quickRuntime.focusStrength = 65;
  b.g.addExecution(
    executor.createExec({
      type: "attack",
      clientID: "client01",
      targetID: null,
      troops: 20_000,
      focusTile: b.tile(180, 50),
    }),
  );
  b.order(b.west, 180, 155, 20_000, 0);
  b.g.quickRuntime.focusStrength = 100;
  b.tick(3);
  expect(fronts(b)).toEqual([
    [b.tile(180, 50), 65],
    [b.tile(180, 155), 0],
  ]);
});

it("shares a one-cell combat turn across three affordable fronts, including after restore", async () => {
  const b = await quickBoard();
  const rows = [15, 95, 180];
  // Full focus doubles combat strength on this uniform line. Keep this
  // fixture at one affordable step per tick for all three orders together.
  for (const y of rows) b.order(b.west, 180, y, 250);
  b.tick();
  expect(b.west.outgoingAttacks()).toHaveLength(3);
  const counts = () =>
    rows.map(
      (y) =>
        [...b.west.tiles()].filter(
          (t) => b.g.x(t) >= 100 && Math.abs(b.g.y(t) - y) < 30,
        ).length,
    );
  b.tick(3);
  expect(counts()).toEqual([1, 1, 1]);
  await expectSnapshotRoundTrip(b.g, "big_plains", 3);
  expect(counts()).toEqual([2, 2, 2]);
  expect(b.west.troops()).toBe(199_250);
});

it("does not relay three point orders down the same one-cell passage in one turn", async () => {
  const b = await quickBoard();
  for (let x = 100; x < 200; x++) {
    for (const y of [49, 51]) {
      const tile = b.tile(x, y);
      b.east.relinquish(tile);
      b.g.setWater(tile);
    }
  }
  for (const x of [110, 151, 195]) b.order(b.west, x, 50, 60_000);
  b.tick();
  expect(b.west.outgoingAttacks()).toHaveLength(3);
  const tip = () =>
    Math.max(
      ...[...b.west.tiles()]
        .filter((t) => b.g.y(t) === 50)
        .map((t) => b.g.x(t)),
    );
  for (let turn = 0; turn < 5; turn++) {
    const before = tip();
    b.tick();
    const march = tip() - before;
    expect(march).toBeGreaterThan(0);
    expect(march).toBeLessThanOrEqual(5); // combatStride(60_000)
  }
});

describe.each([false, true])(
  "independent quick orders (wilderness: %s)",
  (empty) => {
    it.each(["equal", "remaining"] as const)(
      "opens four fronts on one connected border with %s troops and advances every one",
      async (size) => {
        const b = await quickBoard({ empty });
        const rows = [15, 70, 125, 180];
        for (const [index, y] of rows.entries()) {
          const before = b.west.troops();
          const sent = size === "equal" ? 40_000 : Math.floor(before / 5);
          b.order(b.west, 180, y, sent);
          b.tick();
          expect(b.west.troops()).toBe(before - sent);
          expect(b.west.outgoingAttacks()).toHaveLength(index + 1);
        }
        expect(fronts(b)).toEqual(rows.map((y) => [b.tile(180, y), 100]));
        await expectSnapshotRoundTrip(b.g, "big_plains", 6);
        for (const y of rows) {
          expect(b.g.owner(b.tile(100, y))).toBe(b.west);
        }
        const tiles = b.west.numTilesOwned() - 20_000;
        const paid = 200_000 - b.west.troops() - deployed(b);
        if (empty) expect(paid).toBe(tiles * 16);
        else expect(paid).toBeGreaterThanOrEqual(tiles * 16);
      },
    );

    it("opens nearby parallel lanes on a long border and reinforces their own aims", async () => {
      const b = await quickBoard({ empty });
      const rows = [50, 75, 100, 125];
      for (const y of rows) b.order(b.west, 190, y, 40_000);
      b.order(b.west, 190, 100, 10_000);
      b.tick();
      expect(b.west.outgoingAttacks().map((a) => a.troops())).toEqual([
        40_000, 40_000, 50_000, 40_000,
      ]);
      b.tick(8);
      for (const y of rows) expect(b.g.owner(b.tile(100, y))).toBe(b.west);
    });

    it("keeps a distant new objective on the same bearing even if the second army is smaller", async () => {
      const b = await quickBoard({ empty });
      b.order(b.west, 130, 50, 40_000);
      b.tick();
      b.order(b.west, 190, 50, 32_000);
      b.tick();
      expect(fronts(b)).toEqual([
        [b.tile(130, 50), 100],
        [b.tile(190, 50), 100],
      ]);
      expect(b.west.troops()).toBe(128_000);
      expect(b.west.outgoingAttacks()[1].troops()).toBe(32_000);
    });

    it("leaves an active point attack alone and sends the next order wide", async () => {
      const b = await quickBoard({ empty });
      b.order(b.west, 180, 15, 60_000, 100);
      b.tick(4);
      const tip = b.west.outgoingAttacks()[0];
      b.g.quickRuntime.focusStrength = 0;
      b.tick(3);
      expect(fronts(b)).toEqual([[b.tile(180, 15), 100]]);
      expect(
        [...b.west.tiles()].some((t) => b.g.x(t) >= 100 && b.g.y(t) > 100),
      ).toBe(false);
      b.order(b.west, 180, 15, 40_000, 0);
      b.tick();
      b.g.quickRuntime.focusStrength = 100;
      b.tick(4);
      expect(b.west.outgoingAttacks()[0]).toBe(tip);
      expect(b.west.troops()).toBe(100_000);
      expect(fronts(b)).toEqual([
        [b.tile(180, 15), 100],
        [b.tile(180, 15), 0],
      ]);
      expect(
        [...b.west.tiles()].some((t) => b.g.x(t) >= 100 && b.g.y(t) > 100),
      ).toBe(true);
      await expectSnapshotRoundTrip(b.g, "big_plains", 4);
    });
  },
);
