import {
  GameType,
  PlayerType,
  TerrainType,
} from "@openfront/engine-api/game/GameTypes";
import type { GameConfig } from "@openfront/engine-api/Schemas";
import { EngineConfig } from "@openfront/engine/configuration/EngineConfig";
import type { Player } from "@openfront/engine/game/Game";
import { describe, expect, it } from "vitest";
import { quickBoard } from "./util/QuickBoard";
import { expectSnapshotRoundTrip } from "./util/Snapshot";

describe("per-tile breakthrough costs", () => {
  const config = { gameType: GameType.Singleplayer } as GameConfig;
  const quick = new EngineConfig(config, false);
  quick.quickPlay = true;
  const classic = new EngineConfig(config, false);

  // Orders and reserves are displayed troops. The two territories support
  // 1.06M and 434k respectively without cities. Losses below are engine units.
  function battle(sent: number, density: number, reserves = 420_000) {
    const troops = reserves * 10;
    const numTiles = 350_000;
    return {
      terrain: TerrainType.Plains,
      attacker: { type: PlayerType.Human, numTiles: 1_600_000 },
      attackTroops: sent * 10,
      defender: {
        type: PlayerType.Human,
        numTiles,
        troops,
        garrison: (troops / numTiles) * density,
        isTraitor: false,
        isDisconnectedTeammate: false,
      },
      borderSize: 100,
      defenderHasDefensePost: false,
      falloutRatio: null,
    };
  }

  it.each([
    // Sent, local / average, attack loss, defending loss, tick fraction.
    [1_000_000, 4, 24.7979323264, 28.2, 0.002814496872],
    [1_000_000, 1, 17.57248, 12, 0.00187055746],
    [1_000_000, 0.25, 16.6552, 3, 0.001300482806],
    [420_000, 4, 32.77504, 28.2, 0.008061211913],
    [420_000, 1, 19.744, 12, 0.004453708239],
    [420_000, 0.25, 17.04832, 3, 0.001300482806],
    [210_000, 4, 43.795155327, 28.2, 0.016122423825],
  ])(
    "resolves %i against 420k at %sx garrison",
    (sent, density, cost, casualties, time) => {
      const result = quick.attackLogic(battle(sent, density));
      expect(result.attackerTroopLoss).toBeCloseTo(cost, 8);
      expect(result.defenderTroopLoss).toBeCloseTo(casualties, 8);
      expect(result.tickFraction).toBeCloseTo(time, 10);
    },
  );

  it.each([
    // 210k reserves against each order, then the loss and speed ratios.
    [1_000_000, 0.25, 0.4],
    [840_000, 0.25, 0.4],
    [700_000, 0.3, 0.4],
    [525_000, 0.4, 0.4],
    [420_000, 0.5, 0.5],
    [350_000, 0.6, 0.6],
    [262_500, 0.8, 0.8],
    [210_000, 1, 1],
  ])("clamps loss and time separately for %i troops", (sent, loss, time) => {
    const result = quick.attackLogic(battle(sent, 1, 210_000));
    // The large-territory discount leaves only land plus density costs.
    expect(result.attackerTroopLoss).toBeCloseTo(16 + 1.872 * loss, 10);
    expect(result.tickFraction).toBeCloseTo(0.004453708239 * time, 10);
  });

  it("uses the raw ratio for a fortified tile even below both floors", () => {
    const input = battle(1_000_000, 4, 210_000);
    const assault = quick.attackLogic(input);
    expect(assault.attackerTroopLoss).toBeCloseTo(21.75571012, 8);
    expect(assault.defenderTroopLoss).toBeCloseTo(14.1, 8);
    expect(assault.tickFraction).toBeCloseTo(0.00248350351, 10);
    const prepared = quick.attackLogic({ ...input, preparedShare: 1 });
    expect(prepared.attackerTroopLoss).toBeCloseTo(18.87785506, 8);
    expect(prepared.tickFraction).toBe(assault.tickFraction / 2);
  });

  it.each([
    [TerrainType.Plains, 16],
    [TerrainType.Highland, 20],
    [TerrainType.Mountain, 24],
  ] as const)("retains the occupation floor on %s", (terrain, land) => {
    const input = { ...battle(1_000_000, 0), terrain, preparedShare: 1 };
    const unguarded = quick.attackLogic(input);
    expect(unguarded.attackerTroopLoss).toBe(land);
    expect(unguarded.defenderTroopLoss).toBe(0);
    const wilderness = { ...input, defender: null };
    expect(quick.attackLogic(wilderness)).toEqual(
      classic.attackLogic(wilderness),
    );
  });

  it.each([
    [1_000_000, 7.914787107194417, 0.0036520407559297017],
    [420_000, 13.19131184532403, 0.00445370823893866],
  ])("keeps Classic unchanged for %i troops", (sent, cost, time) => {
    for (const density of [0.25, 1, 4]) {
      expect(classic.attackLogic(battle(sent, density))).toEqual({
        attackerTroopLoss: cost,
        defenderTroopLoss: 12,
        tickFraction: time,
      });
    }
  });
});

const marching = (p: Player) =>
  p.outgoingAttacks().reduce((total, a) => total + a.troops(), 0);

async function duel(
  strength = 100,
  lineStrength = 0,
  reverse = false,
  sent = 100_000,
  lineRow = 100,
) {
  const b = await quickBoard();
  const { west, east, order, tick } = b;
  if (!reverse) order(west, 170, 100, sent, strength);
  order(east, 30, lineRow, 100_000, lineStrength);
  if (reverse) order(west, 170, 100, sent, strength);
  tick();
  return b;
}

describe("a concentrated attack against a wider push", () => {
  it.each([false, true])(
    "breaks through the centre while the other flank keeps advancing (reverse: %s)",
    async (reverse) => {
      const { west, east, tick, g, tile } = await duel(100, 0, reverse);
      // Each side loses the same troops at the shared section. The wide
      // attack's arbitrary click must not cancel or block the whole column.
      expect(marching(west)).toBeGreaterThan(50_000);
      expect(marching(west)).toBeLessThan(90_000);
      expect(marching(west)).toEqual(marching(east));
      expect(east.troops()).toBe(100_000);
      expect(west.troops()).toBe(100_000);
      tick(10);
      expect(g.owner(tile(115, 100))).toBe(west);
      expect([...east.tiles()].some((t) => g.x(t) < 100 && g.y(t) < 50)).toBe(
        true,
      );
      expect(marching(west)).toBeGreaterThan(0);
      expect(marching(east)).toBeGreaterThan(0);
      await expectSnapshotRoundTrip(g, "big_plains", 5);
    },
  );
  it("does not use the click of a zero-focus order as a wall", async () => {
    const push = async (row: number) => {
      const { west, east, tick } = await duel(100, 0, false, 100_000, row);
      tick(10);
      return [marching(west), marching(east), [...west.tiles()].slice(20_000)];
    };
    const centred = await push(100);
    expect(centred).toEqual(await push(1));
    expect(centred).toEqual(await push(199));
  });
  it.each([false, true])(
    "a small force is stopped outright by the local share (reverse: %s)",
    async (reverse) => {
      const { west, east, tick } = await duel(100, 0, reverse, 5_000);
      expect(west.outgoingAttacks()).toHaveLength(0);
      expect(marching(east)).toBe(95_000);
      tick(5);
      expect(east.numTilesOwned()).toBeGreaterThan(20_000);
    },
  );
  it("keeps full cancellation on matched heads and makes partial interception gradual", async () => {
    const available = async (a: number, b: number) => {
      const { west, east } = await duel(a, b);
      expect(marching(east)).toBeCloseTo(marching(west));
      return marching(west);
    };
    expect(await available(0, 0)).toBe(0);
    expect(await available(100, 100)).toBe(0);
    const full = await available(100, 0);
    expect(full).toBeGreaterThan(0);
    expect(await available(100, 1)).toBeGreaterThan(full * 0.95);
    const mid = await available(50, 0);
    expect(mid).toBeGreaterThan(0);
    expect(mid).toBeLessThan(full);
    expect(await available(100, 75)).toBeLessThan(mid);
  });
  it("does not spend the same intercept twice on repeated, overlapping or deeper clicks", async () => {
    async function send(points: number[][], lineFirst: boolean, parts = 1) {
      const { west, east, tick, order } = await quickBoard();
      const line = () => {
        for (let i = 0; i < parts; i++)
          order(east, 30, 100, 100_000 / parts, 0);
      };
      if (lineFirst) line();
      for (const [x, y, size, f = 100] of points) order(west, x, y, size, f);
      if (!lineFirst) line();
      tick();
      return [marching(west), marching(east)];
    }
    const expected = await send([[180, 100, 100_000]], true);
    expect(expected[0]).toBeGreaterThan(50_000);
    for (const first of [true, false]) {
      for (const points of [
        [
          [180, 100, 50_000],
          [180, 100, 50_000],
        ],
        [
          [180, 100, 50_000],
          [110, 100, 50_000],
        ],
        [
          [180, 100, 5_000],
          [180, 100, 95_000],
        ],
      ]) {
        const result = await send(points, first);
        result.forEach((n, i) => expect(n).toBeCloseTo(expected[i], 5));
      }
      const separate = await send(
        [
          [180, 45, 50_000],
          [180, 155, 50_000],
        ],
        first,
      );
      expect(separate[0]).toBeCloseTo(2 * expected[0] - 100_000, 4);
      expect(separate[0]).toBeCloseTo(separate[1]);
      const split = await send(
        [
          [180, 45, 50_000],
          [180, 155, 50_000],
        ],
        first,
        4,
      );
      split.forEach((n, i) => expect(n).toBeCloseTo(separate[i], 4));
    }
  });
  it("spends only fresh reinforcements when a previous contact survived a tick", async () => {
    for (const who of ["same", "line", "far"]) {
      const { west, east, order, tick } = await duel();
      const { west: refWest, east: refEast, tick: refTick } = await duel();
      tick(2);
      refTick(3);
      if (who === "line") order(east, 30, 100, 10_000, 0);
      else order(west, 170, who === "far" ? 20 : 100, 10_000, 100);
      tick();
      const w =
        marching(refWest) + (who === "line" ? 0 : 10_000) - marching(west);
      const e =
        marching(refEast) + (who === "line" ? 10_000 : 0) - marching(east);
      expect(w).toBeCloseTo(e);
      if (who === "same") expect(w).toBeCloseTo(0);
      if (who === "line") {
        expect(w).toBeGreaterThan(0);
        expect(w).toBeLessThan(5000);
      }
      if (who === "far") expect(w).toBeGreaterThan(5000);
    }
  });
  it("mixed orders never charge the detached part of a one-sided crossing", async () => {
    const { west, east, g, tile, order, tick } = await quickBoard();
    for (let x = 0; x < 100; x++) {
      west.relinquish(tile(x, 100));
      g.setWater(tile(x, 100));
    }
    order(east, 30, 160, 100_000, 0);
    order(west, 170, 50, 90_000, 50);
    tick();
    const lost = 100_000 - marching(east);
    expect(lost).toBeCloseTo(90_000 - marching(west));
    expect(lost).toBeGreaterThan(0);
    expect(lost).toBeLessThanOrEqual((100_000 * 100) / 199);
  });
  it("tracks both wide advances on a river that splits just one army", async () => {
    const { west, east, g, tile, order, tick } = await quickBoard();
    for (let x = 0; x < 100; x++) {
      west.relinquish(tile(x, 100));
      g.setWater(tile(x, 100));
    }
    order(east, 30, 160, 100_000, 0);
    order(west, 170, 50, 90_000, 0);
    tick(6);
    expect([...west.tiles()].filter((t) => g.x(t) >= 100)).toHaveLength(232);
    expect([...east.tiles()].filter((t) => g.x(t) < 100)).toHaveLength(476);
  });
  it("does not drop the common wide share when the two sliders happen to match", async () => {
    const survivors = async (strength: number) => {
      const { west } = await duel(50, strength, false, 100_000, 0);
      return marching(west);
    };
    const same = await survivors(50);
    expect(same).toBeLessThan(60_000);
    for (const value of [49, 51])
      expect(Math.abs((await survivors(value)) - same)).toBeLessThanOrEqual(
        1000,
      );
  });
  it("retains a full clash in a one-tile pass", async () => {
    const { west, east, tick, order, g, tile } = await quickBoard();
    for (let y = 0; y < 200; y++)
      if (y !== 100) {
        east.relinquish(tile(100, y));
        g.setWater(tile(100, y));
      }
    order(east, 30, 100, 90_000, 0);
    order(west, 170, 100, 100_000, 100);
    tick();
    expect(marching(west)).toBe(10_000);
    expect(marching(east)).toBe(0);
  });
  it.each([true, false])(
    "keeps the opposite bank out of the fight (reverse: %s)",
    async (reverse) => {
      const { west, east, order, tick } = await quickBoard({ river: true });
      if (reverse) order(east, 30, 101, 60_000, 0);
      order(west, 170, 99, 60_000, 100);
      if (!reverse) order(east, 30, 101, 60_000, 0);
      tick();
      expect(marching(west)).toBe(60_000);
      expect(marching(east)).toBe(60_000);
    },
  );
});
