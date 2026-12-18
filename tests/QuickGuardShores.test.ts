import { GameUpdateType } from "@openfront/engine-api/game/GameUpdates";
import { snapshotGame } from "@openfront/engine/snapshot/GameSnapshot";
import { describe, expect, it } from "vitest";
import { quickBoard } from "./util/QuickBoard";
import {
  bytesEqual,
  expectSnapshotRoundTrip,
  roundTrip,
} from "./util/Snapshot";

describe("guard and rally orders on disconnected land", () => {
  it("does not reuse an enemy's shore label after losing a stroke endpoint", async () => {
    const b = await quickBoard({ river: true });
    b.order(b.west, 0, 0, 40_000, 100, "start");
    b.tick();
    // The old component keeps its cached label. The enemy can now seed
    // its own component with that very same tile until a save is reloaded.
    b.east.conquer(b.tile(0, 0));
    b.order(b.east, 150, 50, 40_000, 100, "start");
    b.tick();
    b.order(b.west, 50, 50, 40_000, 100, "move");
    const { restored } = await roundTrip(b.g, "big_plains");
    b.tick();
    restored.executeNextTick();
    expect(bytesEqual(snapshotGame(b.g), snapshotGame(restored))).toBe(true);
    expect(b.at(25, 25)).toBeCloseTo(b.at(95, 95), 9);
    expect(b.at(50, 50)).toBeGreaterThan(b.at(25, 25));
  });

  it("replaces only the local rally and leaves the other wave free to fade", async () => {
    const b = await quickBoard({ river: true });
    const control = await quickBoard({ river: true });
    const south = (t: number) => b.g.y(t) > 100;
    const original = b.total(b.west, south);
    b.order(b.west, 15, 25, 40_000);
    for (const game of [b, control]) {
      game.order(game.west, 50, 150, 40_000);
      game.tick(20);
    }
    expect(b.at(15, 25)).toBeGreaterThan(20);
    expect(b.at(50, 150)).toBeGreaterThan(20);
    b.order(b.west, 70, 50, 40_000, 100, "start");
    const updates = b.tick();
    control.tick();
    expect(b.at(50, 150)).toBeCloseTo(control.at(50, 150), 9);
    expect(updates[GameUpdateType.QuickRally]).toHaveLength(1);
    expect(b.at(15, 25)).toBeCloseTo(b.at(0, 0), 9);
    const north = b.at(70, 50);
    for (let i = 0; i < 80; i++) {
      b.tick();
      control.tick();
      expect(b.at(50, 150)).toBeCloseTo(control.at(50, 150), 9);
      expect(b.at(0, 199)).toBeCloseTo(control.at(0, 199), 9);
      expect(b.at(70, 50)).toBeCloseTo(north, 9);
    }
    expect(b.at(50, 150)).toBeCloseTo(b.at(0, 199), 8);
    expect(b.total(b.west, south)).toBeCloseTo(original, 5);
    expect(b.total()).toBeCloseTo(b.west.troops(), 5);
  });

  it("starts a real rally on the unpainted shore and preserves it past guard expiry", async () => {
    const b = await quickBoard({ river: true });
    const control = await quickBoard({ river: true });
    b.draw(b.west, 90, 40);
    b.tick(275);
    const before = b.at(90, 40);
    for (const game of [b, control]) game.order(game.west, 50, 150, 40_000);
    for (let i = 0; i < 35; i++) {
      const updates = b.tick();
      control.tick();
      expect(updates[GameUpdateType.QuickRally]).toHaveLength(1);
      expect(b.at(50, 150)).toBeCloseTo(control.at(50, 150), 9);
      expect(b.at(90, 40)).toBeLessThan(before);
    }
    expect(b.at(90, 40)).toBeCloseTo(b.at(0, 0), 8);
    expect(b.total()).toBeCloseTo(b.west.troops(), 5);
  });

  it("keeps a mixed pair across a save and switches the second bank on its own first stroke", async () => {
    const b = await quickBoard({ river: true });
    b.order(b.west, 50, 150, 40_000);
    b.tick(3);
    b.draw(b.west, 70, 50, 50, 100, 0.2, 3);
    await expectSnapshotRoundTrip(b.g, "big_plains", 8);
    expect(b.at(50, 150)).toBeGreaterThan(20);
    b.order(b.west, 15, 165, 40_000, 100, "start");
    const updates = b.tick();
    expect(updates[GameUpdateType.QuickRally]).toHaveLength(0);
    expect(b.at(50, 150)).toBeCloseTo(b.at(0, 199), 8);
    expect(b.at(15, 165)).toBeGreaterThan(b.at(50, 150));
    expect(b.at(70, 50)).toBeGreaterThan(b.at(0, 0));
  });

  it("keeps a rally on the remaining mainland when the guarded island falls", async () => {
    const b = await quickBoard();
    for (const [x, y] of [
      [0, 1],
      [1, 0],
    ])
      b.east.conquer(b.tile(x, y));
    b.order(b.west, 50, 150, 40_000);
    b.tick(20);
    b.order(b.west, 0, 0, 40_000, 100, "start");
    b.tick();
    const held = b.at(50, 150);
    expect(held).toBeGreaterThan(b.at(99, 199));
    b.east.conquer(b.tile(0, 0));
    const updates = b.tick();
    expect(updates[GameUpdateType.QuickRally]).toHaveLength(1);
    expect(b.at(50, 150)).toBeGreaterThan(b.at(99, 199));
    expect(b.total()).toBeCloseTo(b.west.troops(), 5);
  });

  it("keeps a pulse on a painted shore when starting a stroke across the river", async () => {
    const b = await quickBoard({ river: true });
    b.draw(b.west, 20, 140);
    b.order(b.west, 80, 170, 40_000);
    b.tick();
    const held = b.at(80, 170);
    expect(held).toBeGreaterThan(b.at(0, 199));
    b.draw(b.west, 70, 50, 60, 100, 0.2, 8);
    expect(b.at(80, 170)).toBeCloseTo(held, 9);
    expect(b.total()).toBeCloseTo(b.west.troops(), 5);
  });

  it("gives the painted defense priority when a one-tile crossing reconnects the land", async () => {
    const b = await quickBoard();
    for (let x = 0; x < 100; x++) b.east.conquer(b.tile(x, 100));
    b.order(b.west, 50, 150, 40_000);
    b.tick(20);
    b.draw(b.west, 50, 50);
    expect(b.at(50, 150)).toBeGreaterThan(b.at(0, 199));
    b.west.conquer(b.tile(50, 100));
    const updates = b.tick();
    expect(updates[GameUpdateType.QuickRally]).toHaveLength(0);
    expect(b.at(50, 150)).toBeCloseTo(b.at(0, 199), 8);
    expect(b.at(50, 50)).toBeCloseTo(
      (4 * b.west.troops()) / b.west.numTilesOwned(),
      7,
    );
    b.tick(75);
    expect(b.at(50, 50)).toBeCloseTo(
      (4 * b.west.troops()) / b.west.numTilesOwned(),
      7,
    );
    expect(b.total()).toBeCloseTo(b.west.troops(), 5);
  });
});
