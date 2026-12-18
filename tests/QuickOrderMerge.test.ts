import {
  GameMapSize,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { AttackExecution } from "@openfront/engine/execution/AttackExecution";
import { RetreatExecution } from "@openfront/engine/execution/RetreatExecution";
import { describe, expect, it } from "vitest";
import { quickBoard } from "./util/QuickBoard";
import { playerInfo, setup } from "./util/Setup";
import { expectSnapshotRoundTrip } from "./util/Snapshot";
import { UseRealAttackLogic } from "./util/TestConfig";

const north = 36;
const south = 163;

async function arena({ vacant = false, ai = false } = {}) {
  const game = await setup(
    "big_plains",
    {
      gameMapSize: GameMapSize.Compact,
      customAllianceDuration: 0,
      disabledUnits: Object.values(UnitType),
    },
    [],
    undefined,
    UseRealAttackLogic,
  );
  game.config().quickPlay = true;
  const west = game.addPlayer(
    playerInfo("West", ai ? PlayerType.Nation : PlayerType.Human),
  );
  const east = game.addPlayer(playerInfo("East", PlayerType.Human));
  game.forEachTile((t) => {
    if (game.x(t) < 100) west.conquer(t);
    else if (!vacant) east.conquer(t);
  });
  west.setTroops(400_000);
  east.setTroops(400_000);
  function order(troops: number, y: number, strength = 100, player = west) {
    const target = player === west ? east : west;
    const tile = game.ref(player === west ? 130 : 69, y);
    game.addExecution(
      new AttackExecution(
        troops,
        player,
        vacant ? null : target.id(),
        null,
        true,
        ai ? undefined : { map: game.map(), tile, strength },
      ),
    );
  }
  function advance(ticks = 1) {
    for (let i = 0; i < ticks; i++) game.executeNextTick();
  }
  const active = () => west.outgoingAttacks().map((a) => a.troops());
  return { game, west, east, order, advance, active };
}

async function pocketArena() {
  const game = await setup(
    "plains",
    { customAllianceDuration: 0, disabledUnits: Object.values(UnitType) },
    [],
    undefined,
    UseRealAttackLogic,
  );
  game.config().quickPlay = true;
  const a = game.addPlayer(playerInfo("A", PlayerType.Human));
  const b = game.addPlayer(playerInfo("B", PlayerType.Human));
  a.setTroops(100_000);
  b.setTroops(100_000);
  function send(attacker: typeof a, y: number, troops: number, strength = 100) {
    const tile = game.ref(50, y);
    game.addExecution(
      new AttackExecution(troops, attacker, game.owner(tile).id(), null, true, {
        map: game.map(),
        tile,
        strength,
      }),
    );
  }
  return { game, a, b, send };
}

describe("quick-play order merging", () => {
  it.each([1, 20, 60, 80, 100])(
    "pays and advances as one push for corrections within ten steps (focus %i)",
    async (strength) => {
      async function push(split: boolean) {
        const { west, east, order, tick, g } = await quickBoard();
        order(west, 100, 100, split ? 40_000 : 120_000, strength);
        if (split) {
          order(west, 100, 108, 40_000, strength);
          order(west, 100, 110, 40_000, strength);
        }
        tick();
        const deployed = west.outgoingAttacks().map((a) => a.troops());
        tick(10);
        const area = west.numTilesOwned() - 20_000;
        const tip = Math.max(...[...west.tiles()].map((t) => g.x(t))) - 99;
        return {
          deployed,
          area,
          tip,
          home: west.troops(),
          defender: east.troops(),
          field: west.outgoingAttacks().map((a) => a.troops()),
        };
      }
      const whole = await push(false);
      if (strength === 100) expect(whole).toMatchObject({ area: 381, tip: 16 });
      expect(await push(true)).toEqual(whole);
    },
  );

  it("reinforces only the nearest aim within ten land steps", async () => {
    const { west, order, tick } = await quickBoard();
    order(west, 100, 100, 40_000);
    order(west, 100, 116, 40_000);
    order(west, 100, 110, 30_000);
    order(west, 100, 90, 20_000);
    tick();
    expect(west.outgoingAttacks().map((a) => a.troops())).toEqual([
      60_000, 70_000,
    ]);
  });

  it.each([
    [2, 109, 60],
    [2, 109, 80],
    [2, 109, 100],
    [18, 120, 60],
    [18, 120, 80],
    [18, 120, 100],
  ])(
    "reinforces the live edge after taking the aim and retains its withdrawal ID (tick %i, x %i, focus %i)",
    async (wait, x, strength) => {
      const { west, east, order, tick, g, tile, flow } = await quickBoard();
      order(west, 100, 100, 40_000, strength);
      tick(wait);
      const [kept] = west.outgoingAttacks();
      const before = kept.troops();
      expect(g.owner(tile(100, 100))).toBe(west);
      order(west, x, 100, 80_000, strength);
      await expectSnapshotRoundTrip(g, "big_plains", 1);
      // The new click is still hostile at dispatch. No stale-click payment.
      expect(g.owner(tile(x, 100))).toBe(east);
      expect(west.troops()).toBe(80_000);
      expect(west.outgoingAttacks().map((a) => a.id())).toEqual([kept.id()]);
      const [receipt] = flow.attackFeedback(west);
      expect(receipt).toMatchObject({ attackID: kept.id(), reason: "merged" });
      expect(kept.troops()).toBeCloseTo(before - receipt.spentTroops + 80_000);
      g.addExecution(new RetreatExecution(west, kept.id()));
      tick();
      expect(kept.retreating()).toBe(true);
      await expectSnapshotRoundTrip(g, "big_plains", 3);
    },
  );

  it.each([60, 80, 100])(
    "keeps the original queue when near clicks arrive on successive turns (focus %i)",
    async (strength) => {
      const { west, order, tick, flow, g } = await quickBoard();
      order(west, 100, 100, 40_000, strength);
      tick();
      const [original] = west.outgoingAttacks();
      for (const y of [108, 110]) {
        const before = original.troops();
        order(west, 100, y, 40_000, strength);
        tick();
        const [receipt] = flow.attackFeedback(west);
        expect(west.outgoingAttacks().map((a) => a.id())).toEqual([
          original.id(),
        ]);
        expect(receipt.reason).toBe("merged");
        expect(original.troops()).toBeCloseTo(
          before + 40_000 - receipt.spentTroops,
        );
      }
      await expectSnapshotRoundTrip(g, "big_plains", 6);
    },
  );

  it.each([60, 80, 100])(
    "matches the moving tip beyond the original aim's radius (focus %i)",
    async (strength) => {
      const { west, east, order, tick, g, tile } = await quickBoard();
      order(west, 100, 100, 120_000, strength);
      tick(11);
      const [original] = west.outgoingAttacks();
      let x = 100;
      while (g.owner(tile(x, 100)) === west) x++;
      expect(x - 100).toBeGreaterThan(10);
      order(west, x + 5, 100, 40_000, strength);
      tick();
      expect(g.owner(tile(x + 5, 100))).toBe(east);
      expect(west.outgoingAttacks().map((a) => a.id())).toEqual([
        original.id(),
      ]);
    },
  );

  it("does not redirect a different focus to an order that just took the tile", async () => {
    const { west, order, tick, flow, tile, g } = await quickBoard();
    order(west, 170, 45, 100_000, 100);
    tick();
    order(west, 100, 45, 20_000, 80);
    tick();
    expect(g.owner(tile(100, 45))).toBe(west);
    expect(west.troops()).toBe(100_000);
    expect(flow.attackFeedback(west)).toContainEqual(
      expect.objectContaining({
        reason: "target_lost",
        contactTile: tile(100, 45),
      }),
    );
  });

  it.each([60, 80, 100])(
    "keeps distant aims distinct even when the old angular window is wide (focus %i)",
    async (strength) => {
      const { west, order, tick } = await quickBoard();
      for (const row of [60, 76, 96]) order(west, 190, row, 40_000, strength);
      tick();
      expect(west.outgoingAttacks().map((a) => a.troops())).toEqual([
        40_000, 40_000, 40_000,
      ]);
    },
  );

  it.each([60, 80, 100])(
    "does not confuse an untouched flank with an advancing head (focus %i)",
    async (strength) => {
      const { west, order, tick, g, tile } = await quickBoard();
      order(west, 100, 100, 40_000, strength);
      tick(4);
      expect(g.owner(tile(100, 100))).toBe(west);
      order(west, 105, 132, 40_000, strength);
      tick();
      expect(west.outgoingAttacks()).toHaveLength(2);
    },
  );

  it.each([60, 80, 100])(
    "does not absorb a separate flanking order sixteen rows away (focus %i)",
    async (strength) => {
      const { west, order, tick, g, tile, east } = await quickBoard();
      order(west, 100, 100, 40_000, strength);
      tick(2);
      expect(g.owner(tile(100, 100))).toBe(west);
      expect(g.owner(tile(100, 116))).toBe(east);
      order(west, 100, 116, 40_000, strength);
      tick();
      expect(west.outgoingAttacks()).toHaveLength(2);
    },
  );

  it.each([60, 80, 100])(
    "does not reinforce an unrelated wave from a delayed click on the same shore (focus %i)",
    async (strength) => {
      const { west, order, tick, flow, tile } = await quickBoard();
      order(west, 170, 20, 60_000, strength);
      tick();
      order(west, 100, 170, 20_000, strength);
      west.conquer(tile(100, 170));
      tick();
      expect(west.troops()).toBe(140_000);
      expect(flow.attackFeedback(west)).toContainEqual(
        expect.objectContaining({
          reason: "target_lost",
          contactTile: tile(100, 170),
        }),
      );
    },
  );

  it.each([
    ["mountain", 80],
    ["mountain", 100],
    ["broken bridge", 80],
    ["broken bridge", 100],
    ["island", 80],
    ["island", 100],
  ] as const)(
    "does not join across a %s (focus %i)",
    async (barrier, strength) => {
      const { west, east, order, tick, g, tile } = await quickBoard();
      const bridge = tile(101, 100);
      for (let x = 100; x < 200; x++) {
        const t = tile(x, 100);
        if (barrier === "mountain") {
          g.map().setMagnitude(t, 31);
          continue;
        }
        if (barrier === "broken bridge" && t === bridge) continue;
        east.relinquish(t);
        g.setWater(t);
      }
      order(west, 101, 99, 40_000, strength);
      if (barrier === "broken bridge") {
        tick();
        east.relinquish(bridge);
        g.setWater(bridge);
      }
      order(west, 106, 101, 40_000, strength);
      tick();
      expect(west.outgoingAttacks()).toHaveLength(2);
    },
  );

  it.each([
    [100, 0, 100],
    [100, 2, 100],
    [100, 2, 80],
    [100, 2, 60],
    [120, 0, 100],
  ])(
    "keeps adjacent channels separate despite a distant land bridge (x %i, wait %i, focus %i)",
    async (aim, wait, strength) => {
      const { west, east, order, tick, g, tile } = await quickBoard();
      for (let x = 100; x < 150; x++) {
        east.relinquish(tile(x, 100));
        g.setWater(tile(x, 100));
      }
      order(west, aim, 99, 40_000, strength);
      if (wait) tick(wait);
      const next = wait ? 106 : aim;
      expect(g.owner(tile(next, 101))).toBe(east);
      order(west, next, 101, 80_000, strength);
      tick();
      expect(west.outgoingAttacks()).toHaveLength(2);
      expect(west.outgoingAttacks()[1].troops()).toBe(80_000);
    },
  );

  it("does not pull an untouched flank or a distant objective into an expanding wave", async () => {
    const { west, order, tick } = await quickBoard();
    order(west, 100, 100, 40_000);
    tick(18);
    order(west, 100, 130, 60_000);
    order(west, 150, 100, 80_000);
    tick();
    expect(west.outgoingAttacks().map((a) => a.troops())).toEqual([
      expect.any(Number),
      60_000,
      80_000,
    ]);
  });

  it("keeps close aims separate when the launching shores join only far inland", async () => {
    const { west, order, tick, g, tile } = await quickBoard();
    for (let x = 80; x < 100; x++) {
      west.relinquish(tile(x, 100));
      g.setWater(tile(x, 100));
    }
    order(west, 120, 99, 40_000);
    order(west, 120, 101, 80_000);
    tick();
    expect(west.outgoingAttacks().map((a) => a.troops())).toEqual([
      40_000, 80_000,
    ]);
  });

  it("keeps adjacent clicks against different opponents separate", async () => {
    const { west, order, tick, g, tile } = await quickBoard();
    const third = g.addPlayer(playerInfo("Third", PlayerType.Human));
    third.conquer(tile(100, 101));
    order(west, 100, 100, 40_000);
    order(west, 100, 101, 80_000);
    tick();
    expect(west.outgoingAttacks().map((a) => a.troops())).toEqual([
      40_000, 80_000,
    ]);
  });

  it.each([
    [false, 95, 100],
    [false, 60, 80],
    [true, 100, 100],
  ] as const)(
    "leaves other nearby orders unchanged (vacant %s, focus %i and %i)",
    async (empty, first, second) => {
      const { west, order, tick } = await quickBoard({ empty });
      order(west, 100, 100, 40_000, first);
      order(west, 100, 101, 80_000, second);
      tick();
      expect(west.outgoingAttacks().map((a) => a.troops())).toEqual([
        40_000, 80_000,
      ]);
    },
  );

  it.each([0, 100])(
    "keeps enemy pockets across a one-tile wall separate only on directed orders (%i percent)",
    async (strength) => {
      const { game, a, b, send } = await pocketArena();
      a.conquer(game.ref(50, 19));
      a.conquer(game.ref(50, 21));
      for (let y = 19; y <= 21; y++) a.conquer(game.ref(49, y));
      b.conquer(game.ref(50, 20));
      for (let y = 22; y <= 30; y++) b.conquer(game.ref(50, y));
      send(a, 30, 50_000, strength);
      send(a, 20, 1, strength);
      game.executeNextTick();
      expect(a.outgoingAttacks().map((order) => order.troops())).toEqual(
        strength ? [50_000, 1] : [50_001],
      );
    },
  );

  it("meets a local counterattack before paying for a pocket on the same bearing as a distant push", async () => {
    const { game, a, b, send } = await pocketArena();
    game.forEachTile((tile) => {
      const x = game.x(tile),
        y = game.y(tile);
      if (x < 44 || x > 55 || y < 19) return;
      if (y <= 30) {
        (x === 44 || x === 55 || y === 19 || y === 30 ? a : b).conquer(tile);
      } else if (y >= 80) b.conquer(tile);
      else if (x === 44 || y === 79) a.conquer(tile);
    });
    const start = a.numTilesOwned();
    send(a, 90, 50_000);
    send(b, 19, 5_000);
    send(a, 24, 1);
    game.executeNextTick();
    expect(a.outgoingAttacks().map((order) => order.troops())).toEqual([
      50_000,
    ]);
    expect(b.outgoingAttacks().map((order) => order.troops())).toEqual([4_999]);
    expect(a.numTilesOwned()).toBe(start);
    expect(game.owner(game.ref(50, 24))).toBe(b);
  });

  it.each([false, true])(
    "keeps a token order from moving a distant army (vacant: %s)",
    async (vacant) => {
      const { game, west, order, advance, active } = await arena({ vacant });
      order(200_000, north);
      order(1, south);
      advance();
      expect(active()).toEqual([200_000, 1]);
      expect(west.troops()).toBe(199_999);
      advance(3);
      const gains = [...west.tiles()].filter((t) => game.x(t) >= 100);
      expect(gains.filter((t) => game.y(t) < 100).length).toBeGreaterThan(1);
      expect(gains.filter((t) => game.y(t) > 100).length).toBeLessThanOrEqual(
        1,
      );
    },
  );

  it("reinforces a local push and keeps an independent third order", async () => {
    const { west, order, advance, active } = await arena();
    order(200_000, north);
    order(1, north + 1);
    order(10_000, south);
    order(500, 100);
    advance();
    expect(active()).toEqual([200_001, 10_000, 500]);
    expect(west.troops()).toBe(189_499);
  });

  it("does not divert a point attack when a separate wide order is too small to march", async () => {
    const { game, west, order, advance } = await arena({ vacant: true });
    order(200_000, north);
    advance(4);
    game.config().quickFocusStrength = 0;
    order(10, south, 0);
    advance();
    expect(west.outgoingAttacks().map((a) => a.troops())).toEqual([
      expect.any(Number),
      10,
    ]);
    const before = new Set(west.tiles());
    game.config().quickFocusStrength = 100;
    advance(5);
    const gained = [...west.tiles()].filter((t) => !before.has(t));
    expect(gained.length).toBeGreaterThan(0);
    expect(gained.every((t) => game.y(t) < 100)).toBe(true);
  });

  it.each([false, true])(
    "keeps full-line orders together (AI: %s)",
    async (ai) => {
      const { order, advance, active } = await arena({ ai });
      order(200_000, north, 0);
      order(1, south, 0);
      advance();
      expect(active()).toEqual([200_001]);
    },
  );

  it("locates full-focus orders on their own front, not the whole shared line", async () => {
    const { west, game, order, advance } = await arena();
    order(100_000, north);
    order(5_000, south);
    advance();
    const positions = () =>
      west
        .outgoingAttacks()
        .map((a) => a.clusteredPositions().map((t) => game.y(t)));
    expect(positions()).toEqual([[north], [south]]);
    advance(3);
    const [top, bottom] = positions();
    expect(top[0]).toBeLessThan(70);
    expect(bottom[0]).toBeGreaterThan(130);
  });

  it("meets a counterattack only with the troops on that front", async () => {
    const { east, order, advance, active } = await arena();
    order(1_000, north);
    order(1_500, south, 100, east);
    order(1_000, south);
    advance();
    expect(east.outgoingAttacks().map((a) => a.troops())).toEqual([500]);
    expect(active()).toEqual([1_000]);
  });

  it("charges the same losses when adding one soldier to a rallied column", async () => {
    async function push(reinforce: boolean) {
      const { game, west, east, advance, order, active } = await arena();
      advance();
      game.troopFlow!.rally(west, game.ref(99, north), west.troops(), 100);
      advance(25);
      if (reinforce) {
        order(200_000, north);
        order(1, north);
      } else {
        order(200_001, north);
      }
      advance();
      expect(active()).toEqual([200_001]);
      advance(10);
      return [west.numTilesOwned(), west.troops(), east.troops(), ...active()];
    }
    expect(await push(true)).toEqual(await push(false));
  });

  it.each([8_000, 40_000])(
    "does not charge the same partial collision twice after reinforcements (%i troops)",
    async (sent) => {
      async function clash(parts: number[]) {
        const { east, west, order, advance } = await arena();
        order(10_010, 110, 100, east);
        for (const part of parts) order(part, north);
        advance();
        return [east, west].map((p) => p.outgoingAttacks()[0].troops());
      }
      const whole = await clash([sent]);
      expect(whole[0]).toBeGreaterThan(0);
      expect(whole[0]).toBeLessThan(10_010);
      for (const parts of [
        [sent - 10, ...Array(10).fill(1)],
        [sent / 2, sent / 2],
      ]) {
        const split = await clash(parts);
        expect(split[0]).toBeCloseTo(whole[0], 5);
        expect(split[1]).toBeCloseTo(whole[1], 5);
      }
    },
  );

  it("charges each opposing lane once even when an order is split in one turn", async () => {
    async function clash(parts: number[]) {
      const { east, west, order, advance, active } = await arena();
      for (const row of [42, 158]) order(10_000, row, 100, east);
      for (const part of parts) order(part, 100);
      advance();
      expect(west.troops()).toBe(380_000);
      expect(east.troops()).toBe(380_000);
      return [...active(), ...east.outgoingAttacks().map((a) => a.troops())];
    }
    const whole = await clash([20_000]);
    expect(whole).toHaveLength(3);
    expect(whole[1]).toBeGreaterThan(0);
    expect(whole[1]).toBeLessThan(10_000);
    expect(whole[2]).toBeCloseTo(whole[1], 5);
    for (const parts of [
      [10_000, 10_000],
      [5_000, 4_000, 11_000],
    ]) {
      const split = await clash(parts);
      expect(split).toHaveLength(3);
      split.forEach((n, i) => expect(n).toBeCloseTo(whole[i], 5));
    }
  });

  it("keeps a full-line withdrawal handle through a same-turn reinforcement", async () => {
    const { game, west, order, advance, active } = await arena();
    order(40_000, north, 0);
    advance();
    const existing = west.outgoingAttacks()[0];
    order(40_000, south, 0);
    game.addExecution(new RetreatExecution(west, existing.id()));
    advance();
    expect(existing.retreating()).toBe(true);
    const returning = existing.troops();
    expect(active()).toEqual([returning]);
    advance(21);
    expect(active()).toHaveLength(0);
    expect(west.troops()).toBe(320_000 + Math.floor(returning * 0.75));
  });

  it("honors a withdrawal before a reinforcement in the same turn", async () => {
    const { game, west, order, advance, active } = await arena();
    order(200_000, north);
    advance();
    const old = west.outgoingAttacks()[0];
    game.addExecution(new RetreatExecution(west, old.id()));
    order(50_000, north);
    advance();
    const retiring = old.troops();
    expect(old.retreating()).toBe(true);
    expect(active()).toEqual([retiring, 50_000]);
    advance(21);
    expect(old.isActive()).toBe(false);
    expect(west.troops()).toBe(150_000 + Math.floor(retiring * 0.75));
  });

  it.each([4, 20])(
    "keeps withdrawing troops separate and pays survivors once (tick %i)",
    async (wait) => {
      const { game, west, order, advance, active } = await arena();
      order(200_000, north);
      advance();
      const old = west.outgoingAttacks()[0];
      game.addExecution(new RetreatExecution(west, old.id()));
      advance(wait);
      const remaining = old.troops();
      expect(old.retreating()).toBe(true);
      order(50_000, north);
      advance();
      expect(active()).toEqual([remaining, 50_000]);
      advance(21 - wait);
      expect(old.isActive()).toBe(false);
      expect(west.troops()).toBe(150_000 + Math.floor(remaining * 0.75));
      expect(active().reduce((sum, t) => sum + t, 0)).toBeLessThanOrEqual(
        50_000,
      );
    },
  );

  it("does not counterattack a retreat or refund a deleted order", async () => {
    const { west, east, order, advance } = await arena();
    order(200_000, north);
    advance();
    const old = west.outgoingAttacks()[0];
    old.orderRetreat();
    order(10_000, north, 100, east);
    advance();
    expect(east.outgoingAttacks()[0].troops()).toBe(10_000);
    old.executeRetreat();
    old.delete();
    advance();
    expect(west.troops()).toBeLessThanOrEqual(200_000);
  });
});
