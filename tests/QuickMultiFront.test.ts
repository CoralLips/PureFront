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
