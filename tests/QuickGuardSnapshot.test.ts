import type { GameState } from "@openfront/engine/game/GameImpl";
import {
  snapshotGame,
  snapshotGameData,
} from "@openfront/engine/snapshot/GameSnapshot";
import { describe, expect, it } from "vitest";
import { quickBoard } from "./util/QuickBoard";
import { bytesEqual, roundTrip } from "./util/Snapshot";

describe("quick-play guard snapshots", () => {
  it.each([
    [25, 65],
    [45, 45],
  ])(
    "continues a guard at y=%i..%i through the first redistribution after a loss",
    async (from, to) => {
      const { g, draw, west, east, order, tick, at, tile } = await quickBoard();
      draw(east, 103, from, to);
      order(west, 170, 45, 100_000);
      tick(9);
      expect(east.numTilesOwned()).toBeLessThan(20_000);

      const { restored, bytes, again } = await roundTrip(g, "big_plains");
      expect(bytesEqual(bytes, again)).toBe(true);
      const defender = restored.player(east.id());
      for (let i = 0; i < 21; i++) {
        tick();
        restored.executeNextTick();
        expect(restored.troopFlow!.density(defender, tile(100, 0))).toBe(
          at(100, 0, east),
        );
        expect(
          bytesEqual(snapshotGame(g), snapshotGame(restored)),
          `resumed tick ${i + 1}`,
        ).toBe(true);
      }
    },
  );

  it("keeps an unencoded mass array independent of later ownership changes", async () => {
    const { g, west, east, draw, tile, tick, at } = await quickBoard();
    draw(west, 50, 50);
    const center = tile(50, 50);
    const before = at(50, 50);
    const saved = snapshotGameData(g).game.d as GameState;
    const mass = saved.troopFlow!.mass;
    expect(mass[center]).toBe(before);
    east.conquer(center);
    tick();
    expect(at(50, 50)).toBe(0);
    expect(mass[center]).toBe(before);
  });
});
