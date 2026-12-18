import { GUARD_FULL_SAMPLES } from "@openfront/engine-api/game/QuickGuard";
import { snapshotGame } from "@openfront/engine/snapshot/GameSnapshot";
import { describe, expect, it } from "vitest";
import { quickBoard } from "./util/QuickBoard";
import { bytesEqual } from "./util/Snapshot";

describe("quick defense anchors", () => {
  it("tracks rally phases and the current garrison", async () => {
    const { flow, west, tile, tick, at } = await quickBoard();
    const anchors = () => flow.defenseAnchors(west);
    flow.rally(west, tile(50, 50), 80_000, 50);
    expect(anchors()).toEqual([
      {
        playerID: west.id(),
        tile: tile(50, 50),
        kind: "rally",
        phase: "gathering",
        remainingTicks: 99,
        strength: expect.closeTo(30),
        densityRatio: expect.closeTo(at(50, 50) / 10),
      },
    ]);
    tick(39);
    expect(anchors()[0]).toMatchObject({
      phase: "holding",
      remainingTicks: 60,
    });
    tick(30);
    expect(anchors()[0]).toMatchObject({
      phase: "fading",
      remainingTicks: 30,
      strength: expect.closeTo(15),
      densityRatio: expect.closeTo(at(50, 50) / 10),
    });
    tick(30);
    expect(anchors()).toEqual([]);
    flow.rally(west, tile(50, 50), 80_000, 0);
    expect(anchors()).toEqual([]);
  });

  it("keeps both shores, strokes and pulses private", async () => {
    const { flow, west, east, tile, tick } = await quickBoard({ river: true });
    const anchors = () => flow.defenseAnchors(west);
    const north = tile(30, 20);
    const south = tile(30, 150);
    const pulse = tile(80, 50);
    flow.rally(west, north, 40_000, 100);
    flow.rally(west, south, 40_000, 100);
    flow.rally(east, tile(150, 20), 40_000, 100);
    flow.paint(east, tile(150, 150), 40_000, 100, "start");
    expect(anchors().map((a) => a.tile)).toEqual([north, south]);
    flow.paint(west, north, 40_000, 100, "start");
    expect(anchors()).toContainEqual(
      expect.objectContaining({
        tile: north,
        kind: "guard",
        strength: expect.closeTo(20 / GUARD_FULL_SAMPLES),
        phase: "gathering",
        remainingTicks: 300,
      }),
    );
    flow.rally(west, pulse, 40_000, 100);
    expect(anchors().map((a) => [a.tile, a.kind])).toEqual([
      [south, "rally"],
      [north, "guard"],
      [pulse, "rally"],
    ]);
    expect(flow.defenseAnchors(east).map((a) => a.playerID)).toEqual([
      east.id(),
      east.id(),
    ]);
    tick(70);
    expect(anchors().find((a) => a.tile === pulse)).toMatchObject({
      phase: "fading",
      strength: 10,
      remainingTicks: 30,
    });
    tick(30);
    expect(anchors()).toHaveLength(1);
    expect(anchors()[0]).toMatchObject({ tile: north, phase: "holding" });
    tick(150);
    expect(anchors()[0]).toMatchObject({
      phase: "fading",
      strength: expect.closeTo(10 / GUARD_FULL_SAMPLES),
      remainingTicks: 50,
    });
    tick(50);
    expect(anchors()).toEqual([]);
  });

  it("finds surviving ink without settling or modifying land", async () => {
    const { g, west, east, flow, draw, tile } = await quickBoard();
    draw(west, 90, 20, 70);
    const end = tile(90, 70);
    expect(flow.defenseAnchors(west)[0]).toMatchObject({
      tile: end,
      phase: "holding",
      strength: 20,
    });
    east.conquer(end);
    west.conquer(tile(100, 50));
    const before = snapshotGame(g);
    const [anchor] = flow.defenseAnchors(west);
    expect(g.owner(anchor.tile)).toBe(west);
    expect(anchor.strength).toBeGreaterThan(0);
    expect(anchor.strength).toBeLessThan(20);
    anchor.tile = end;
    expect(flow.defenseAnchors(west)[0].tile).not.toBe(end);
    expect(bytesEqual(before, snapshotGame(g))).toBe(true);
    west.setTroops(0);
    expect(flow.defenseAnchors(west)).toEqual([]);
  });
});
