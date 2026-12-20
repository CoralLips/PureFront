import { PlayerType, UnitType } from "@openfront/engine-api/game/GameTypes";
import { AttackExecution } from "@openfront/engine/execution/AttackExecution";
import { getSpawnTiles } from "@openfront/engine/execution/Util";
import { beforeAll, describe, expect, it } from "vitest";
import { QuickTroopFlowConfig } from "./util/QuickBoard";
import { playerInfo, setup } from "./util/Setup";
import { expectSnapshotRoundTrip } from "./util/Snapshot";

// No recruitment or AI decision ticks. All troop counts use simulation units
// (10 per displayed soldier), including the force still in the field.
async function arena(map: string, type = PlayerType.Human) {
  const game = await setup(
    map,
    { customAllianceDuration: 0, disabledUnits: Object.values(UnitType) },
    [],
    undefined,
    QuickTroopFlowConfig,
  );
  game.config().quickPlay = true;
  const west = game.addPlayer(playerInfo("West", type));
  const east = game.addPlayer(playerInfo("East", PlayerType.Human));
  function order(troops: number, tile: number, strength: number) {
    game.addExecution(
      new AttackExecution(
        troops,
        west,
        game.owner(tile).id(),
        null,
        true,
        type === PlayerType.Human
          ? { map: game.map(), tile, strength }
          : undefined,
      ),
    );
  }
  return { game, west, east, order };
}

async function expansion(
  army: number,
  focus: number,
  { type = PlayerType.Human, x = 100 } = {},
) {
  const { game, west, order } = await arena("big_plains", type);
  for (const t of getSpawnTiles(game, game.ref(x, 100))) west.conquer(t);
  west.setTroops(army);
  const start = west.numTilesOwned();
  const target = game.ref(190, 100);
  function advance(troops = 0) {
    if (troops) {
      expect(game.hasOwner(target)).toBe(false);
      order(troops, target, focus);
    }
    game.executeNextTick();
    const active = west.outgoingAttacks();
    expect(active.length).toBeLessThanOrEqual(1);
    const gained = west.numTilesOwned() - start;
    const field = active[0]?.troops() ?? 0;
    expect(army - west.troops() - field).toBe(gained * 16);
    return gained;
  }
  function complete(extra = 0) {
    const before = west.numTilesOwned();
    const ticks = [advance(5_000)];
    for (let t = 1; t < 200 && west.outgoingAttacks().length; t++)
      ticks.push(advance(t === 4 ? extra : 0));
    expect(west.outgoingAttacks()).toHaveLength(0);
    expect(west.numTilesOwned() - before).toBe(
      Math.floor((5_000 + extra) / 16),
    );
    return ticks;
  }
  return { game, west, advance, complete };
}

describe("quick-play area per tick", () => {
  it.each([0, 100, "switch"] as const)(
    "uses the current wilderness border after taking land from a rival (focus %s)",
    async (focus) => {
      async function push(history: boolean) {
        const { game, west, east, order } = await arena("plains");
        game.forEachTile((t) => {
          const x = game.x(t),
            y = game.y(t);
          if (x < 20) west.conquer(t);
          else if (x < 24 && !(x === 20 && (y === 10 || y === 85)))
            east.conquer(t);
        });
        west.setTroops(1_000_000);
        east.setTroops(100_000);
        const tip = game.ref(20, 85);
        if (history) order(16, tip, 100);
        else west.conquer(tip);
        for (let i = 0; i < 3; i++) game.executeNextTick();
        expect(west.tiles().has(tip)).toBe(true);
        east.conquer(game.ref(20, 10));
        // This new 41-cell contact didn't exist on the first order.
        for (let x = 20; x < 24; x++)
          for (let y = 30; y <= 70; y++) west.conquer(game.ref(x, y));
        const start = west.numTilesOwned();
        order(555_000, game.ref(90, 50), focus === "switch" ? 100 : focus);
        game.executeNextTick();
        const samples = [];
        for (let i = 0; i < 50; i++) {
          if (focus === "switch" && i === 10)
            game.config().quickFocusStrength = 0;
          game.executeNextTick();
          const gained = west.numTilesOwned() - start;
          expect(west.outgoingAttacks()[0].troops()).toBe(
            555_000 - gained * 16,
          );
          if (i === 9 || i === 49) samples.push(gained);
        }
        return samples;
      }
      const fresh = await push(false);
      expect(fresh[1]).toBeGreaterThan(1_000);
      expect(await push(true)).toEqual(fresh);
    },
  );

  it.each([false, true])(
    "rechecks an exhausted wilderness front once and refunds when cut off (new contact: %s)",
    async (opened) => {
      const { game, west, east, order } = await arena("plains");
      game.forEachTile((t) => {
        if (game.x(t) < 20) west.conquer(t);
        else if (game.x(t) === 20 && game.y(t) !== 10) east.conquer(t);
      });
      const first = game.ref(20, 10);
      west.setTroops(600_000);
      order(555_000, first, 0);
      game.executeNextTick();
      east.conquer(first);
      if (opened) for (let y = 30; y <= 70; y++) west.conquer(game.ref(20, y));
      const start = west.numTilesOwned();
      game.executeNextTick();
      expect(west.outgoingAttacks()).toHaveLength(opened ? 1 : 0);
      if (opened) expect(west.numTilesOwned()).toBeGreaterThan(start);
      else expect(west.troops()).toBe(600_000);
    },
  );

  it.each(["ours", "detour", "sealed", "taken"] as const)(
    "recovers an overtaken point order only toward its original wilderness target (%s)",
    async (change) => {
      const { game, west, east, order } = await arena("plains");
      game.forEachTile((t) => {
        if (game.x(t) < 20) west.conquer(t);
        if (change !== "sealed") return;
        const x = game.x(t),
          y = game.y(t);
        if ((y === 60 && x >= 20) || (x === 20 && y < 60 && y !== 25))
          east.conquer(t);
      });
      const target = game.ref(70, 25),
        entry = game.ref(20, 25);
      west.setTroops(600_000);
      east.setTroops(600_000);
      order(555_000, target, 100);
      game.executeNextTick();
      expect(west.troops()).toBe(45_000);
      if (change === "ours") west.conquer(entry);
      else if (change === "taken") {
        for (let x = 20; x <= 70; x++) west.conquer(game.ref(x, 25));
      } else if (change === "detour") {
        // Keep the rival connected so this is not an instant one-cell enclosure.
        for (let y = 0; y <= 25; y++) east.conquer(game.ref(20, y));
      } else east.conquer(entry);
      const start = west.numTilesOwned();
      game.executeNextTick();
      if (change === "sealed" || change === "taken") {
        expect(west.numTilesOwned()).toBe(start);
        expect(west.outgoingAttacks()).toHaveLength(0);
        expect(west.troops()).toBe(600_000);
        return;
      }
      expect(west.numTilesOwned()).toBeGreaterThan(start);
      expect(west.outgoingAttacks()[0].troops()).toBe(
        555_000 - (west.numTilesOwned() - start) * 16,
      );
      expect(game.owner(entry).id()).toBe(
        (change === "ours" ? west : east).id(),
      );
      expect(game.hasOwner(game.ref(20, 85))).toBe(false);
      for (let t = 0; t < 30 && !game.hasOwner(target); t++)
        game.executeNextTick();
      expect(game.owner(target).id()).toBe(west.id());
    },
  );

  it("keeps a point order out of unrelated pockets after a lost aim and a slider change", async () => {
    const { game, west, east, order } = await arena("plains");
    game.forEachTile((t) => {
      const x = game.x(t),
        y = game.y(t);
      if (x < 20) west.conquer(t);
      else if (y === 60 || (x === 20 && y < 60 && y !== 25)) east.conquer(t);
    });
    west.setTroops(600_000);
    east.setTroops(600_000);
    const aim = game.ref(21, 25);
    order(555_000, aim, 100);
    game.executeNextTick();
    east.conquer(game.ref(20, 25));
    east.conquer(aim);
    game.config().quickFocusStrength = 0;
    game.executeNextTick();
    expect(west.numTilesOwned()).toBe(2000);
    expect(west.troops()).toBe(600_000);
    expect(west.outgoingAttacks()).toHaveLength(0);
  });

  it.each([0, 60, 100, "switch"] as const)(
    "updates a live wilderness order after a second front opens (focus %s)",
    async (focus) => {
      const { game, west, east, order } = await arena("plains");
      game.forEachTile((t) => {
        const x = game.x(t),
          y = game.y(t);
        if (x < 20) west.conquer(t);
        else if (y !== 10 && (x < 24 || y === 9 || y === 11)) east.conquer(t);
      });
      west.setTroops(600_000);
      east.setTroops(600_000);
      order(555_000, game.ref(90, 10), focus === "switch" ? 100 : focus);
      for (let t = 0; t < 3; t++) game.executeNextTick();
      const remaining = west.outgoingAttacks()[0].troops();
      // The original one-cell passage is still open. A simultaneous attack
      // has reached 41 more wilderness cells on the other side of the wall.
      for (let x = 20; x < 24; x++)
        for (let y = 30; y <= 70; y++) west.conquer(game.ref(x, y));
      if (focus === "switch") game.config().quickFocusStrength = 0;
      const start = west.numTilesOwned();
      if (focus === 0) await expectSnapshotRoundTrip(game, "plains", 10);
      else for (let t = 0; t < 10; t++) game.executeNextTick();
      const gained = west.numTilesOwned() - start;
      expect(west.outgoingAttacks()[0].troops()).toBe(remaining - gained * 16);
      if (focus === 100 || focus === "switch") {
        expect(gained).toBeGreaterThan(0);
        expect(gained).toBeLessThanOrEqual(70);
        expect(game.hasOwner(game.ref(24, 50))).toBe(false);
      } else {
        expect(gained).toBeGreaterThan(250);
        expect(game.owner(game.ref(24, 50))).toBe(west);
      }
    },
  );

  it.each([0, 100, "switch"] as const)(
    "picks up the far shore only after a bridge is recovered (focus %s)",
    async (focus) => {
      const { game, west, east, order } = await arena("plains");
      const bridge = game.ref(10, 50);
      game.forEachTile((tile) => {
        const x = game.x(tile),
          y = game.y(tile);
        if (tile === bridge) east.conquer(tile);
        else if (y === 50) game.setWater(tile);
        else if (x < 20) west.conquer(tile);
        else if (y < 50 && y !== 10 && (x === 20 || y === 9 || y === 11))
          east.conquer(tile);
      });
      west.setTroops(2_000_000);
      east.setTroops(500_000);
      order(555_000, game.ref(90, 10), focus === 0 ? 0 : 100);
      const far = () =>
        [...west.tiles()].filter((t) => game.x(t) >= 20 && game.y(t) > 50)
          .length;
      for (let t = 0; t < 4; t++) game.executeNextTick();
      expect(far()).toBe(0);
      const remaining = west.outgoingAttacks()[0].troops();
      west.conquer(bridge);
      if (focus === "switch") game.config().quickFocusStrength = 0;
      const start = west.numTilesOwned();
      for (let t = 0; t < 8; t++) game.executeNextTick();
      const gained = west.numTilesOwned() - start;
      expect(west.outgoingAttacks()[0].troops()).toBe(remaining - gained * 16);
      if (focus === 100 || focus === "switch") expect(far()).toBe(0);
      else expect(far()).toBeGreaterThan(200);
    },
  );

  it.each([5_000, 50_000])(
    "keeps both point orders moving on adjacent disconnected paths (%i)",
    async (extra) => {
      const { game, west, order } = await arena("plains");
      game.forEachTile((tile) => {
        const y = game.y(tile);
        if (game.x(tile) < 20) west.conquer(tile);
        else if (y !== 49 && y !== 51) game.setWater(tile);
      });
      west.setTroops(100_000);
      order(50_000, game.ref(90, 49), 100);
      order(extra, game.ref(90, 51), 100);
      game.executeNextTick();
      expect(west.outgoingAttacks().map((a) => a.troops())).toEqual([
        50_000,
        extra,
      ]);
      for (let tick = 1; tick <= 6; tick++) {
        game.executeNextTick();
        for (const y of [49, 51]) {
          expect(game.hasOwner(game.ref(19 + tick, y))).toBe(true);
          expect(game.hasOwner(game.ref(20 + 2 * tick, y))).toBe(false);
        }
        const active = west
          .outgoingAttacks()
          .reduce((sum, order) => sum + order.troops(), 0);
        expect(
          west.troops() + active + (west.numTilesOwned() - 2_000) * 16,
        ).toBe(100_000);
      }
    },
  );

  it("deploys along parallel lanes and limits travel, not total area", async () => {
    async function push(
      troops: number,
      strength: number,
      quick = true,
      lanes = 200,
    ) {
      const { game, west, order } = await arena("big_plains");
      game.config().quickPlay = quick;
      game.forEachTile((t) => {
        if (Math.abs(game.y(t) + 0.5 - 100) > lanes / 2) game.setWater(t);
        else if (game.x(t) < 100) west.conquer(t);
      });
      const start = west.numTilesOwned();
      west.setTroops(troops);
      order(troops, game.ref(190, 100), strength);
      game.executeNextTick();
      let gained = 0;
      for (let i = 1; i <= 20; i++) {
        game.executeNextTick();
        const now = west.numTilesOwned() - start;
        expect(now).toBeGreaterThan(gained);
        gained = now;
        expect(west.outgoingAttacks()[0].troops()).toBe(troops - gained * 16);
      }
      if (quick) {
        const tiles = [...west.tiles()].slice(start);
        expect(tiles.every((t) => game.x(t) < 100 + 20 * 2)).toBe(true);
        if (!strength)
          expect(new Set(tiles.map((t) => game.y(t))).size).toBe(lanes);
      }
      return gained;
    }
    const classic = await push(555_000, 0, false);
    const small = await push(120_000, 0);
    const medium = await push(180_000, 0);
    const massive = await push(555_000, 0);
    expect(small).toBeGreaterThan(classic);
    expect(medium).toBeGreaterThan(small);
    expect(massive).toBeGreaterThan(medium);
    expect(massive).toBeGreaterThan(3 * classic);
    expect(massive).toBeLessThanOrEqual(200 * 20 * 2);
    const narrow = await push(555_000, 0, true, 50);
    expect(narrow).toBeGreaterThan(50 * 20);
    expect(narrow).toBeLessThanOrEqual(50 * 20 * 2);
    expect(massive).toBeGreaterThan(narrow * 3);
    expect(await push(555_000, 100)).toBeLessThan(narrow);
  });

  it("trades early area for depth and pays the same final terrain cost", async () => {
    const opening = [];
    let east = 0;
    for (const focus of [0, 20, 50, 95, 99, 100]) {
      const { game, west, complete } = await expansion(5_000, focus, { x: 50 });
      const start = new Set(west.tiles());
      const area = complete();
      // cf23f4e, same starting tiles and terrain. No credit for the
      // original final tile when only 8 internal troop units remain.
      if (!focus) {
        expect([1, 5, 15, 30, 45, 55].map((t) => area[t])).toEqual([
          9, 47, 147, 249, 294, 312,
        ]);
      }
      const paid = [...west.tiles()].filter((t) => !start.has(t));
      if (focus === 0 || focus === 50 || focus === 100) {
        const depth =
          Math.max(...paid.slice(0, area[20]).map((t) => game.x(t))) - 53;
        opening.push([focus, area[20], depth]);
      }
      expect(area[area.length - 1]).toBe(312);
      expect(west.troops()).toBe(8);
      const toward = paid.filter((t) => game.x(t) > 50).length;
      expect(toward).toBeGreaterThan(east);
      east = toward;
      if (focus === 100) {
        expect(toward).toBe(312);
        expect(Math.max(...paid.map((t) => game.x(t))) - 53).toBeLessThan(30);
        expect(new Set(paid.map((t) => game.y(t))).size).toBeGreaterThan(10);
      }
    }
    // Locked focus, cells after two seconds, furthest paid eastward step.
    expect(opening).toEqual([
      [0, 189, 4],
      [50, 168, 6],
      [100, 118, 15],
    ]);
  });

  it("does not restart a narrow tip for each token reinforcement", async () => {
    async function run(extra: number) {
      const { game, west, advance } = await expansion(21_000, 100, { x: 50 });
      advance(20_000);
      let ticks = 0;
      while (west.outgoingAttacks().length && ++ticks <= 120)
        advance(ticks <= 48 && ticks % 6 === 0 ? extra : 0);
      expect(west.outgoingAttacks()).toHaveLength(0);
      return {
        ticks,
        area: west.numTilesOwned(),
        tip: Math.max(...[...west.tiles()].map((t) => game.x(t))),
      };
    }
    const original = await run(0);
    const reinforced = await run(1);
    expect(reinforced.area).toBe(original.area);
    expect(Math.abs(reinforced.ticks - original.ticks)).toBeLessThanOrEqual(1);
    // Tick rounding can change which equal-priority tile is taken last.
    expect(Math.abs(reinforced.tip - original.tip)).toBeLessThanOrEqual(1);
  });

  it.each([0, 95])(
    "preserves each launch trajectory while alternating %i and full focus",
    async (lower) => {
      async function run(first: number, second: number) {
        const { game, west, advance } = await expansion(25_000, first, {
          x: 50,
        });
        const start = new Set(west.tiles());
        const ticks = [advance(5_000)];
        for (let t = 1; t < 100 && west.outgoingAttacks().length; t++) {
          game.config().quickFocusStrength = t % 2 ? first : second;
          ticks.push(advance());
        }
        const gains = [...west.tiles()].filter((tile) => !start.has(tile));
        const tip = Math.max(...gains.map((tile) => game.x(tile))) - 53;
        const width = new Set(
          gains
            .filter((t) => game.x(t) - 53 >= tip * 0.7)
            .map((t) => game.y(t)),
        ).size;
        expect(gains).toHaveLength(312);
        return { ticks, tip, width };
      }
      expect(await run(100, lower)).toEqual(await run(100, 100));
      expect(await run(lower, 100)).toEqual(await run(lower, lower));
    },
  );

  it("retains the live wave across small corrections to reinforcement clicks", async () => {
    async function run(dx: number, dy: number) {
      const { game, west, east, order } = await arena("big_plains");
      game.forEachTile((t) => {
        const x = game.x(t),
          y = game.y(t);
        (x >= 10 && x < 20 && y >= 95 && y < 105 ? west : east).conquer(t);
      });
      west.setTroops(25_000);
      east.setTroops(25_000);
      const aim = game.ref(190, 100);
      order(5_000, aim, 100);
      game.executeNextTick();
      const ticks = [];
      for (let t = 1; t <= 40; t++) {
        if (t % 4 === 0) {
          const tile = t % 8 ? game.ref(190 - dx, 100 + dy) : aim;
          order(Math.floor(west.troops() / 100), tile, 100);
        }
        game.executeNextTick();
        ticks.push([
          west.numTilesOwned() - 100,
          west.troops(),
          east.troops(),
          ...west.outgoingAttacks().map((a) => a.troops()),
        ]);
      }
      const tip = Math.max(...[...west.tiles()].map((t) => game.x(t))) - 19;
      return { ticks, tip };
    }
    const steady = await run(0, 0);
    expect(steady.ticks[steady.ticks.length - 1][0]).toBe(90);
    expect(steady.tip).toBeGreaterThan(10);
    for (const [dx, dy] of [
      [4, 0],
      [0, 4],
      [12, 4],
      [0, 6],
      [0, 10],
      [0, 18],
    ]) {
      const changing = await run(dx, dy);
      expect(changing.ticks).toEqual(steady.ticks);
      expect(changing.tip).toBeLessThanOrEqual(steady.tip + 1);
    }
  });

  it("keeps the wave broad and fully paid when one water tile blocks a distant click", async () => {
    const { game, west, complete } = await expansion(5_000, 100, { x: 50 });
    game.setWater(game.ref(135, 100));
    const start = new Set(west.tiles());
    complete();
    const taken = [...west.tiles()].filter((t) => !start.has(t));
    expect(taken).toHaveLength(312);
    expect(Math.max(...taken.map((t) => game.x(t))) - 53).toBeLessThan(32);
    expect(new Set(taken.map((t) => game.y(t))).size).toBeGreaterThan(10);
  });

  describe.each([
    ["500 displayed troops", 5_000, 0, false],
    ["2,400 displayed troops", 24_000, 0, false],
    ["reinforcement on the same front", 4_000, 4_000, false],
    ["even armies on a straight 200-tile front", 120_000, 0, true],
  ] as const)("%s", (_, troops, extra, enemy) => {
    async function run(focus: number | "live") {
      const { game, west, east, order } = await arena("big_plains");
      if (enemy) {
        game.forEachTile((t) => (game.x(t) < 100 ? west : east).conquer(t));
      } else {
        for (const t of getSpawnTiles(game, game.ref(100, 100)))
          west.conquer(t);
      }
      const start = new Set(west.tiles());
      const target = game.ref(190, 100);
      const army = troops + extra;
      west.setTroops(army);
      east.setTroops(enemy ? troops : 0);
      const defenders = east.troops();
      const strengths = focus === "live" ? [0, 100, 50, 95] : [focus];
      order(troops, target, strengths[0]);
      const ticks = [];
      for (let tick = 0; tick < 200; tick++) {
        const strength = strengths[Math.floor(tick / 3) % strengths.length];
        if (focus === "live") game.config().quickFocusStrength = strength;
        if (extra && tick === 4) {
          expect(game.hasOwner(target)).toBe(false);
          expect(west.outgoingAttacks()).toHaveLength(1);
          order(extra, target, strength);
        }
        game.executeNextTick();
        const active = west.outgoingAttacks();
        if (tick === 0 || (extra && tick === 4)) {
          expect(active).toHaveLength(tick === 4 && focus === "live" ? 2 : 1);
          expect(west.troops()).toBe(tick === 0 ? extra : 0);
        }
        const field = active.reduce((sum, a) => sum + a.troops(), 0);
        const gained = west.numTilesOwned() - start.size;
        const spent = army - west.troops() - field;
        if (!enemy) expect(spent).toBe(gained * 16);
        ticks.push({ gained, spent, lost: defenders - east.troops() });
        if (!active.length) break;
      }
      expect(west.outgoingAttacks()).toHaveLength(0);
      const gained = [...west.tiles()].filter((t) => !start.has(t));
      if (enemy) {
        expect(gained.length).toBeGreaterThan(0);
        expect(east.troops()).toBeLessThan(defenders);
      } else {
        expect(gained).toHaveLength(Math.floor(army / 16));
      }
      // On the straight front measure the share near the clicked row.
      // From the central spawn measure the share on the clicked side.
      const toward =
        gained.filter((t) =>
          enemy ? Math.abs(game.y(t) - 100) < 40 : game.x(t) > 100,
        ).length / gained.length;
      return { ticks, toward };
    }
    let baseline: Awaited<ReturnType<typeof run>>;
    beforeAll(async () => {
      baseline = await run(0);
    });
    it.each([50, 95, 100, "live"] as const)(
      "keeps direction locked and pays for every tile at %s focus",
      async (focus) => {
        const result = await run(focus);
        if (focus === 100)
          expect(result.toward).toBeGreaterThan(baseline.toward + 0.3);
        if (enemy) {
          // The slider cannot change an order already in flight.
          if (focus === "live") expect(result.ticks).toEqual(baseline.ticks);
          else {
            expect(result.ticks[1].gained).toBeLessThan(
              baseline.ticks[1].gained,
            );
            expect(result.ticks.length).toBeGreaterThan(baseline.ticks.length);
            const end = result.ticks[result.ticks.length - 1];
            const ordinary = baseline.ticks[baseline.ticks.length - 1];
            // The point route severs a pocket at cell 133. Six contacts
            // then fight their own island, which saves two cells' cost.
            // The other routes do not cut the line and must match exactly.
            const extraTiles = focus === 100 ? 2 : 0;
            expect(end.gained).toBe(ordinary.gained + extraTiles);
            expect(end.lost).toBe(
              ordinary.lost + extraTiles * (troops / 20_000),
            );
            // A different last engagement can leave a different balance.
            expect(Math.abs(end.spent - ordinary.spent)).toBeLessThan(
              ordinary.spent / ordinary.gained,
            );
          }
          for (const { gained, spent } of result.ticks) {
            expect(spent).toBeGreaterThanOrEqual(gained * 16);
            expect(spent).toBeLessThanOrEqual(troops);
          }
        } else {
          expect(result.ticks[result.ticks.length - 1]).toEqual(
            baseline.ticks[baseline.ticks.length - 1],
          );
          expect(result.ticks.length).toBeGreaterThan(
            baseline.ticks.length * 0.75,
          );
          // A fresh, independently aimed reinforcement pays for a
          // separate one-cell start and a second trail of residual troops.
          const independent = focus === "live" && extra > 0;
          expect(result.ticks.length).toBeLessThan(
            baseline.ticks.length * (independent ? 1.75 : 1.5),
          );
        }
      },
    );
  });

  it("keeps the cost and travel limit across four completed orders toward the same tile", async () => {
    // Leave enough distance to keep the click unowned at all four dispatches.
    const boards = await Promise.all(
      [0, 95, 100].map((focus) => expansion(20_000, focus, { x: 30 })),
    );
    for (let round = 1; round <= 4; round++) {
      const [even, narrow, full] = boards.map((board) => board.complete());
      expect(narrow[narrow.length - 1]).toBe(even[even.length - 1]);
      expect(full[full.length - 1]).toBe(round * 312);
      expect(full[1] - full[0]).toBeLessThanOrEqual(2);
    }
  });

  it.each([
    [120_000, false],
    [3_000, false],
    [120_000, true],
  ] as const)(
    "shares a single %i troop budget across a split front (enemy: %s)",
    async (army, enemy) => {
      async function run(focus: number, split = true) {
        const { game, west, east, order } = await arena("big_plains");
        game.forEachTile((t) => {
          if (game.x(t) < 100) west.conquer(t);
          else if (enemy) east.conquer(t);
        });
        west.setTroops(army);
        east.setTroops(army);
        const start = west.numTilesOwned();
        if (split) {
          order((army * 2) / 3, game.ref(190, 36), focus);
          order(army / 3, game.ref(190, 163), focus);
        } else order(army, game.ref(190, 36), focus);
        game.executeNextTick();
        expect(west.troops()).toBe(0);
        const ticks = [];
        for (let t = 0; t < 5; t++) {
          game.executeNextTick();
          const inField = west
            .outgoingAttacks()
            .reduce((sum, order) => sum + order.troops(), 0);
          ticks.push({
            area: west.numTilesOwned() - start,
            lost: Math.round((army - west.troops() - inField) * 1e6),
            defender: east.troops(),
          });
        }
        expect(ticks[0].area).toBeGreaterThan(0);
        if (focus === 100) {
          for (const y of split ? [36, 163] : [36])
            expect(west.tiles().has(game.ref(101, y))).toBe(true);
        }
        return ticks;
      }
      const even = await run(0);
      const full = await run(100);
      const broad = await run(1);
      if (enemy) {
        // Compare the same locked strength. Splitting cannot borrow
        // another column's troops or duplicate its combat clock.
        for (const [focus, split] of [
          [100, full],
          [1, broad],
          [0, even],
        ] as const) {
          const single = await run(focus, false);
          split.forEach(({ area, lost }, i) => {
            expect(area).toBeLessThanOrEqual(single[i].area);
            expect(lost / area).toBeGreaterThanOrEqual(
              single[i].lost / single[i].area,
            );
          });
        }
      } else {
        for (const progress of [full, broad, even]) {
          for (const { area, lost } of progress) {
            expect(lost).toBe(area * 16 * 1e6);
          }
        }
        // Two point launches can run in parallel, each up to two steps.
        expect(full[0].area).toBeLessThanOrEqual(2 * 2);
        expect(full[4].area).toBeLessThan(even[4].area);
        expect(broad[4].area).toBeLessThanOrEqual(even[4].area + 5);
        expect(broad[4].area).toBeGreaterThan(even[4].area / 2);
      }
    },
  );

  it("does not mint extra progress from the flanks when a different opponent attacks the rear", async () => {
    async function run(focus: number, counter: boolean) {
      const { game, west, east, order } = await arena("big_plains");
      game.forEachTile((t) => {
        if (game.x(t) < 30) east.conquer(t);
        else if (game.x(t) < 100) west.conquer(t);
      });
      west.setTroops(400_000);
      east.setTroops(400_000);
      order(120_000, game.ref(190, 100), focus);
      if (counter)
        game.addExecution(new AttackExecution(40_000, east, west.id()));
      game.executeNextTick();
      const progress = [];
      for (let t = 1; t <= 40; t++) {
        game.executeNextTick();
        const rear = east.numTilesOwned() - 6_000;
        progress.push({ rear, forward: west.numTilesOwned() - 14_000 + rear });
      }
      if (counter) expect(progress[39].rear).toBeGreaterThan(300);
      expect(progress[39].forward).toBeGreaterThan(2_000);
      return progress.map(({ forward }) => forward);
    }
    for (const focus of [0, 100]) {
      expect(await run(focus, true)).toEqual(await run(focus, false));
    }
  });

  it("removes only the disconnected shore's contribution after a bridge falls", async () => {
    async function run(focus: number) {
      const { game, west, east, order } = await arena("big_plains");
      const bridge = game.ref(20, 100);
      game.forEachTile((t) => {
        if (game.y(t) === 100 && t !== bridge) game.setWater(t);
        else if (game.x(t) < 100) west.conquer(t);
      });
      west.setTroops(80_000);
      order(80_000, game.ref(190, 50), focus);
      game.executeNextTick();
      const deltas = [];
      const far = () => [...west.tiles()].filter((t) => game.y(t) > 100).length;
      let stranded = 0;
      for (let t = 0; t < 45; t++) {
        if (t === 24) {
          stranded = far();
          east.conquer(bridge);
        }
        const before = west.numTilesOwned();
        game.executeNextTick();
        deltas.push(west.numTilesOwned() - before);
      }
      expect(far()).toBe(stranded);
      expect(deltas.slice(24).every((d) => d > 0)).toBe(true);
      if (focus === 0) {
        expect(stranded).toBeGreaterThan(9900);
        expect(deltas[24]).toBeLessThan(deltas[23] * 0.75);
      } else {
        expect(stranded).toBe(9900);
        expect(deltas[24]).toBeGreaterThan(deltas[23] * 0.8);
      }
    }
    await run(100);
    await run(0);
  });

  it("matches AI pace when a zero-focus human reinforces every four ticks", async () => {
    async function run(type: PlayerType) {
      const { advance, west } = await expansion(64_000, 0, { type });
      const ticks = [];
      for (let t = 0; t < 30; t++) ticks.push(advance(t % 4 === 0 ? 8_000 : 0));
      expect(west.troops()).toBe(0);
      expect(ticks[29]).toBeGreaterThan(0);
      return ticks;
    }
    expect(await run(PlayerType.Human)).toEqual(await run(PlayerType.Nation));
  });

  it("merges a smaller reinforcement at 95% focus without granting a second area budget", async () => {
    const even = await expansion(9_000, 0);
    const narrow = await expansion(9_000, 95);
    const reference = even.complete(4_000);
    const result = narrow.complete(4_000);
    expect(result[result.length - 1]).toBe(reference[reference.length - 1]);
    expect(result.length).toBeGreaterThan(reference.length);
    expect(result.length).toBeLessThan(1.5 * reference.length);
  });

  it("applies the same depth limit to an AI and a zero-focus human when a broad front narrows to one tile", async () => {
    async function advance(type: PlayerType) {
      const { game, west, east, order } = await arena("plains", type);
      game.forEachTile((t) => {
        if (game.x(t) < 20) west.conquer(t);
        else if (game.x(t) > 20 && game.y(t) !== 50) game.setWater(t);
      });
      const start = west.numTilesOwned();
      west.setTroops(200_000);
      order(200_000, game.ref(90, 50), 0);
      game.executeNextTick(); // Queue the whole border before closing it.
      for (let y = 0; y < 100; y++) if (y !== 50) east.conquer(game.ref(20, y));
      game.executeNextTick();
      return west.numTilesOwned() - start;
    }
    const human = await advance(PlayerType.Human);
    expect(human).toBeGreaterThan(0);
    expect(human).toBeLessThanOrEqual(2);
    expect(await advance(PlayerType.Nation)).toBe(human);
  });
});
