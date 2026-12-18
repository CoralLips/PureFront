import { GameUpdateType } from "@openfront/engine-api/game/GameUpdates";
import { snapshotGame } from "@openfront/engine/snapshot/GameSnapshot";
import { describe, expect, it, vi } from "vitest";
import { quickBoard } from "./util/QuickBoard";
import { bytesEqual } from "./util/Snapshot";

describe("the local reference density after a cut", () => {
  it("uses each bank's actual army for the heat map, rally update and defense anchors", async () => {
    const { g, west, flow, tile, tick, at, total } = await quickBoard({
      river: true,
    });
    const north = tile(50, 40),
      south = tile(50, 150);
    flow.dispatch(west, 80_000, north, 100, 10);
    expect(at(50, 150)).toBeGreaterThan(4 * at(50, 40));
    const even = flow.view()!;
    expect([even[north], even[south]]).toEqual([128, 128]);

    flow.rally(west, north, west.troops(), 100);
    const updates = tick(18);
    const northTotal = total(west, (t) => g.y(t) < 100);
    const ratio = at(50, 40) / (northTotal / 10_000);
    expect(ratio).toBeCloseTo(4, 7);
    const saved = snapshotGame(g);
    expect(updates[GameUpdateType.QuickRally][0].densityRatio).toBeCloseTo(
      ratio,
      7,
    );
    expect(flow.defenseAnchors(west)[0].densityRatio).toBeCloseTo(ratio, 7);
    const pixels = flow.view()!;
    expect([pixels[north], pixels[south]]).toEqual([182, 128]);
    expect(bytesEqual(saved, snapshotGame(g))).toBe(true);

    flow.dispatch(west, west.troops(), north, 100, 10);
    const empty = flow.view()!;
    expect([empty[north], empty[south]]).toEqual([1, 128]);
    expect(flow.defenseAnchors(west)[0].densityRatio).toBe(0);
  });

  it("keeps the same northern attack queue and costs when only southern troops leave", async () => {
    async function attack(southernOrder: number) {
      const { g, west, east, flow, tile, tick, order } = await quickBoard({
        river: true,
      });
      flow.paint(west, tile(97, 45), 40_000, 100, "quick");
      tick(12);
      if (southernOrder)
        flow.dispatch(west, southernOrder, tile(80, 150), 100, 10);
      const captures = vi.spyOn(east, "conquer");
      order(east, 35, 45, 50_000, 0);
      tick(9);
      const tiles = captures.mock.calls.map(([t]) => t);
      captures.mockRestore();
      expect(tiles.length).toBeGreaterThan(0);
      expect(tiles.every((t) => g.y(t) < 100)).toBe(true);
      return { tiles, troops: east.outgoingAttacks()[0]?.troops() };
    }
    expect(await attack(80_000)).toEqual(await attack(0));
  });

  it("keeps the combat cap even when several waves step into retreating guards during one tick", async () => {
    const { g, west, east, flow, tile, tick, order } = await quickBoard();
    flow.paint(east, tile(103, 45), east.troops(), 100, "quick");
    tick(12);
    const hits = vi.spyOn(g.config(), "attackLogic");
    order(west, 170, 45, 120_000, 100);
    tick(11);
    const ratios = hits.mock.calls.flatMap(([input]) => {
      const d = input.defender;
      return d?.troops && d.garrison !== undefined
        ? [(d.garrison * d.numTiles) / d.troops]
        : [];
    });
    hits.mockRestore();
    expect(ratios.length).toBeGreaterThan(100);
    expect(Math.max(...ratios)).toBeCloseTo(4, 10);
  });

  it("deploys the entire integer reserve when adding fractional densities rounds slightly down", async () => {
    const { west, flow, tick, tile, at } = await quickBoard({ river: true });
    west.setTroops(0);
    tick();
    west.setTroops(19_900 * 1000.1);
    tick();
    // 10,000 copies of 1,000.1 sum to 10,000,999.999998 in a double.
    const deployed = flow.dispatch(west, west.troops(), tile(90, 40), 100, 10);
    expect(deployed.troops).toBe(10_001_000);
    expect(west.troops()).toBe(9_900_990);
    expect(at(90, 40)).toBe(0);
    expect(at(90, 150)).toBeCloseTo(1000.1, 7);
  });
});
