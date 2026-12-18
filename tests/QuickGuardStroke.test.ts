import { Executor } from "@openfront/engine/execution/ExecutionManager";
import { snapshotGame } from "@openfront/engine/snapshot/GameSnapshot";
import { describe, expect, it } from "vitest";
import { quickBoard } from "./util/QuickBoard";
import { bytesEqual, roundTrip } from "./util/Snapshot";

describe("interrupted quick-play brush strokes", () => {
  it.each(["start", "quick"] as const)(
    "starts from the first surviving move after a %s is overrun, even across a save",
    async (start) => {
      const b = await quickBoard();
      b.draw(b.west, 30, 30);
      b.order(b.west, 95, 150, 40_000, 100, start);
      b.east.conquer(b.tile(95, 150));
      b.tick();
      b.order(b.west, 90, 150, 40_000, 100, "move");
      const { restored, bytes, again } = await roundTrip(b.g, "big_plains");
      expect(bytesEqual(bytes, again)).toBe(true);
      b.tick();
      restored.executeNextTick();
      expect(bytesEqual(snapshotGame(b.g), snapshotGame(restored))).toBe(true);
      expect(b.at(60, 90)).toBeCloseTo(b.at(5, 190), 9);
      expect(b.at(30, 30)).toBeCloseTo(
        (4 * b.west.troops()) / b.west.numTilesOwned(),
        7,
      );
      expect(b.at(90, 150)).toBeGreaterThan(b.at(5, 190));
      b.order(b.west, 20, 150, 40_000, 100, "move");
      b.tick();
      expect(b.at(55, 150)).toBeGreaterThan(b.at(5, 190));
      expect(b.at(60, 90)).toBeCloseTo(b.at(5, 190), 9);
      expect(b.west.outgoingAttacks()).toHaveLength(0);
      expect(b.total()).toBeCloseTo(b.west.troops(), 5);
    },
  );

  it("persists a queued rejection, then a closed and eroded stroke, without losing its ink", async () => {
    const b = await quickBoard();
    b.draw(b.west, 30, 30);
    b.order(b.west, 140, 150, 40_000, 100, "start");
    const queued = await roundTrip(b.g, "big_plains");
    b.tick();
    queued.restored.executeNextTick();
    expect(bytesEqual(snapshotGame(b.g), snapshotGame(queued.restored))).toBe(
      true,
    );
    b.east.conquer(b.tile(30, 31));
    const closed = await roundTrip(b.g, "big_plains");
    expect(bytesEqual(closed.bytes, closed.again)).toBe(true);
    b.tick();
    closed.restored.executeNextTick();
    expect(bytesEqual(snapshotGame(b.g), snapshotGame(closed.restored))).toBe(
      true,
    );
    b.order(b.west, 30, 30, 40_000, 100, "start");
    b.order(b.west, 90, 150, 40_000, 100, "move");
    b.tick();
    expect(b.at(60, 90)).toBeGreaterThan(b.at(5, 190));
    expect(b.total()).toBeCloseTo(b.west.troops(), 5);
  });

  describe.each(["start", "quick"] as const)("rejected %s", (start) => {
    it.each(["wrong owner", "no troops", "water"])(
      "respects the order of same-tick samples (%s)",
      async (reason) => {
        const b = await quickBoard({ empty: reason === "water" });
        b.order(b.west, 30, 30, 40_000, 100, "start");
        if (reason === "no troops") b.order(b.west, 95, 150, 0, 100, start);
        else if (reason === "water") {
          const focusTile = b.tile(140, 150);
          b.g.setWater(focusTile);
          b.g.addExecution(
            new Executor(b.g, "game0001", "client01").createExec({
              type: "attack",
              clientID: b.west.clientID()!,
              targetID: b.west.id(),
              focusTile,
              troops: 40_000,
              focusStrength: 100,
              paint: start,
            }),
          );
        } else b.order(b.west, 140, 150, 40_000, 100, start);
        b.order(b.west, 90, 150, 40_000, 100, "move");
        b.tick();
        expect(b.at(60, 90)).toBeCloseTo(b.at(5, 190), 9);
        expect(b.at(90, 150)).toBeGreaterThan(b.at(5, 190));
        expect(b.at(30, 30)).toBeGreaterThan(b.at(5, 190));
        expect(b.west.outgoingAttacks()).toHaveLength(0);
        expect(b.total()).toBeCloseTo(b.west.troops(), 5);
      },
    );
  });
});
