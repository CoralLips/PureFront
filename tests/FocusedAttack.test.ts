import { TileRef } from "@openfront/engine-api/game/GameMap";
import {
  DEFAULT_FOCUS_STRENGTH,
  GameMapSize,
  GameMode,
  GameType,
  PlayerInfo,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { GameConfig } from "@openfront/engine-api/Schemas";
import { readVersioned } from "@openfront/engine-lib/snapshot/SnapshotType";
import {
  AttackExecution,
  AttackExecutionSnapshot,
} from "@openfront/engine/execution/AttackExecution";
import { Executor } from "@openfront/engine/execution/ExecutionManager";
import { GameRunner } from "@openfront/engine/GameRunner";
import { snapshotGameData } from "@openfront/engine/snapshot/GameSnapshot";
import { encodeSnapshotValue } from "@openfront/engine/snapshot/SnapshotCodec";
import { setup } from "./util/Setup";
import { expectSnapshotRoundTrip, restoreTestGame } from "./util/Snapshot";
import { UseRealAttackLogic } from "./util/TestConfig";

// Same terrain, spawn, troops, random seed and real attack formula in every
// run. Only the click changes. Keep a wide frontier on both sides.
async function arena(
  enemy = false,
  {
    config = {},
    type = PlayerType.Human,
    front = "square",
  }: {
    config?: Partial<GameConfig>;
    type?: PlayerType;
    front?: "square" | "long" | "short";
  } = {},
) {
  const game = await setup(
    "plains",
    {
      gameType: GameType.Singleplayer,
      gameMode: GameMode.FFA,
      gameMapSize: GameMapSize.Normal,
      bots: 0,
      customAllianceDuration: 0,
      disabledUnits: Object.values(UnitType),
      ...config,
    },
    [
      new PlayerInfo("mine", type, "client01", "player01"),
      new PlayerInfo("rival", PlayerType.Nation, null, "player02"),
    ],
    undefined,
    UseRealAttackLogic,
  );
  game.config().quickPlay = true;
  const player = game.player("player01");
  const rival = game.player("player02");
  game.forEachTile((tile) => {
    const y = game.y(tile);
    if (front === "short" && game.x(tile) >= 50 && (y < 38 || y >= 62)) {
      game.setWater(tile);
    } else if (enemy) rival.conquer(tile);
  });
  const [x0, x1, y0, y1] =
    front === "square" ? [44, 56, 44, 56] : [0, 50, 0, 100];
  for (let x = x0; x < x1; x++) {
    for (let y = y0; y < y1; y++) player.conquer(game.ref(x, y));
  }
  player.setTroops(20_000);
  rival.setTroops(9_000);
  const executor = new Executor(game, "game0001", "client01");
  function attack(focusTile?: TileRef, focusStrength?: number, troops = 4_000) {
    game.addExecution(
      executor.createExec({
        type: "attack",
        clientID: "client01",
        troops,
        targetID: enemy ? rival.id() : null,
        focusTile,
        focusStrength,
      }),
    );
  }
  function advance(ticks = 8) {
    const before = new Set(player.tiles());
    for (let i = 0; i < ticks; i++) game.executeNextTick();
    const gained = [...player.tiles()].filter((t) => !before.has(t));
    return {
      gained,
      left: gained.filter((tile) => game.x(tile) < x0).length,
      right: gained.filter((tile) => game.x(tile) >= x1).length,
      top: gained.filter((tile) => game.y(tile) < y0).length,
      bottom: gained.filter((tile) => game.y(tile) >= y1).length,
      total: gained.length,
    };
  }
  return {
    game,
    executor,
    player,
    rival,
    left: game.ref(5, 50),
    right: game.ref(94, 50),
    attack,
    advance,
  };
}

async function dividedPlain(easternShore: boolean) {
  const field = await arena();
  const { game, player, rival } = field;
  game.forEachTile((tile) => {
    const x = game.x(tile),
      y = game.y(tile);
    const west = x >= 29 && x <= 44;
    const east = easternShore && x >= 85 && x <= 92;
    if (x === 50) rival.conquer(tile);
    else if (y >= 25 && y < 75 && (west || east)) player.conquer(tile);
    else if (player.tiles().has(tile)) player.relinquish(tile);
  });
  return { ...field, click: game.ref(52, 50) };
}

describe("quick-play attack direction", () => {
  it.each([GameMapSize.Normal, GameMapSize.Compact])(
    "keeps directional targeting in new games and old quick saves (%s)",
    async (gameMapSize) => {
      const { attack, right, advance, game } = await arena(false, {
        config: { gameMapSize },
      });
      attack(right, 100);
      const gained = advance();
      expect(game.troopFlow).toBeDefined();
      expect(gained.total).toBeGreaterThan(0);
      expect(gained.right).toBe(gained.total);
    },
  );

  it("accepts a distant neutral click without jumping to it or changing classic or AI range", async () => {
    const game = await setup(
      "big_plains",
      {
        gameMapSize: GameMapSize.Compact,
        customAllianceDuration: 0,
        disabledUnits: Object.values(UnitType),
      },
      [
        new PlayerInfo("mine", PlayerType.Human, "client01", "player01"),
        new PlayerInfo("rival", PlayerType.Nation, null, "player02"),
      ],
      undefined,
      UseRealAttackLogic,
    );
    const player = game.player("player01");
    const rival = game.player("player02");
    const target = game.ref(180, 180);
    player.conquer(game.ref(10, 10));
    rival.conquer(game.ref(10, 20));
    player.setTroops(20_000);
    expect(player.canAttack(target)).toBe(false);
    game.config().quickPlay = true;
    expect(rival.canAttack(target)).toBe(false);
    expect(player.canAttack(target)).toBe(true);
    const executor = new Executor(game, "game0001", "client01");
    game.addExecution(
      executor.createExec({
        type: "attack",
        clientID: "client01",
        troops: 4_000,
        targetID: null,
        focusTile: target,
      }),
    );
    for (let i = 0; i < 6; i++) game.executeNextTick();
    expect(player.numTilesOwned()).toBeGreaterThan(1);
    expect(game.hasOwner(target)).toBe(false);
  });

  it("accepts distant enemy land only when its own region touches our border in quick play", async () => {
    const game = await setup(
      "big_plains",
      {
        customAllianceDuration: 0,
        disabledUnits: Object.values(UnitType),
      },
      [
        new PlayerInfo("mine", PlayerType.Human, "client01", "player01"),
        new PlayerInfo("rival", PlayerType.Nation, null, "player02"),
        new PlayerInfo("third", PlayerType.Nation, null, "player03"),
      ],
    );
    const player = game.player("player01");
    const rival = game.player("player02");
    const third = game.player("player03");
    const runner = new GameRunner(
      game,
      new Executor(game, "game0001", "client01"),
      vi.fn(),
    );
    const canOrder = () =>
      runner.playerActions(player.id(), 180, 180, null).canAttack;
    game.config().quickPlay = true;
    player.conquer(game.ref(10, 10));
    for (let y = 10; y <= 180; y++) rival.conquer(game.ref(180, y));
    const probes = vi.spyOn(game.map(), "neighbors4");
    expect(canOrder()).toBe(false);
    // A non-neighbour requires only our border, never a flood of their land.
    expect(
      probes.mock.calls.every(([tile]) => player.borderTiles().has(tile)),
    ).toBe(true);
    probes.mockRestore();
    for (let x = 11; x < 180; x++) rival.conquer(game.ref(x, 10));
    expect(canOrder()).toBe(true);
    const gate = game.ref(180, 100);
    third.conquer(gate);
    expect(canOrder()).toBe(false);
    rival.conquer(game.ref(179, 100));
    expect(canOrder()).toBe(false); // Diagonal contact does not reopen the path.
    rival.conquer(gate);
    expect(canOrder()).toBe(true);
    rival.relinquish(gate);
    game.setWater(gate);
    expect(canOrder()).toBe(false);
    game.config().quickPlay = false;
    expect(canOrder()).toBe(true);
  });

  it("rechecks neutral connectivity when a passage opens or closes", async () => {
    const { game, player, rival, left } = await arena();
    const gate = game.ref(30, 85);
    for (let y = 0; y < game.height(); y++) {
      const tile = game.ref(30, y);
      if (tile !== gate) game.setWater(tile);
    }
    rival.conquer(gate);
    expect(player.canAttack(left)).toBe(false);
    rival.relinquish(gate);
    expect(player.canAttack(left)).toBe(true);
    game.setWater(gate);
    expect(player.canAttack(left)).toBe(false);
    expect(player.canAttack(game.ref(43, 50))).toBe(true);
  });

  it.each([0, 65, 100])(
    "launches from the shore connected to the neutral click at %i percent",
    async (strength) => {
      // The nearer western land cannot reach the click through the rival.
      const { game, player, rival, attack, advance, click } =
        await dividedPlain(true);
      expect(player.canAttack(click)).toBe(true);
      attack(click, strength);
      advance(1);
      const record = snapshotGameData(game).execs.find((e) => e.t === "Attack");
      const { focus } = readVersioned(
        AttackExecutionSnapshot,
        record,
      ).toConquer;
      expect(focus?.origin).toBe(game.ref(85, 50));
      if (strength < 100) expect(focus?.route).toBeUndefined();

      const { gained } = advance();
      expect(gained.length).toBeGreaterThan(0);
      expect(gained.every((tile) => game.x(tile) > 50)).toBe(true);
      if (strength === 0)
        expect(gained.some((tile) => game.x(tile) > 92)).toBe(true);
      if (strength === 100) expect(gained[0]).toBe(game.ref(84, 50));

      // Opening a nearer contact cannot move a paid army to another shore.
      rival.relinquish(game.ref(50, 50));
      game.config().quickFocusStrength = 100;
      const aimed = advance(1);
      expect(aimed.total).toBeGreaterThan(0);
      expect(aimed.gained.every((tile) => game.x(tile) > 50)).toBe(true);
    },
  );

  it.each([0, 65, 100])(
    "does not spend troops when the last passage closes before dispatch at %i percent",
    async (strength) => {
      const { game, player, rival, attack, advance, click } =
        await dividedPlain(false);
      const gate = game.ref(50, 35);
      rival.relinquish(gate);
      expect(player.canAttack(click)).toBe(true);
      const before = player.troops();
      attack(click, strength);
      rival.conquer(gate);
      expect(advance(2).total).toBe(0);
      expect(player.troops()).toBe(before);
      expect(player.outgoingAttacks()).toHaveLength(0);
    },
  );

  it.each([false, true])(
    "routes one continuous push through a distant gate and preserves its path on restore (enemy: %s)",
    async (enemy) => {
      const { game, player, rival, right, attack, advance } =
        await arena(enemy);
      const gate = game.ref(65, 66);
      for (let y = 0; y < 100; y++) {
        const tile = game.ref(65, y);
        if (tile === gate) continue;
        if (enemy) rival.relinquish(tile);
        if (y < 66) game.setWater(tile);
        else game.map().setMagnitude(tile, 31);
      }
      player.setTroops(600_000);
      rival.setTroops(100_000);
      const start = player.numTilesOwned();
      attack(right, 100, 180_000);
      advance(3);
      await expectSnapshotRoundTrip(game, "plains", 4);
      for (let i = 0; i < 40 && !player.tiles().has(right); i++) advance(1);
      const gained = [...player.tiles()].slice(start);
      const crossing = gained.indexOf(gate);
      expect(crossing).toBeGreaterThan(0);
      expect(gained.slice(0, crossing).every((t) => game.x(t) < 65)).toBe(true);
      expect(gained.filter((t) => game.x(t) === 65)).toEqual([gate]);
      expect(gained.indexOf(right)).toBeGreaterThan(crossing);
      expect(gained.indexOf(right)).toBeLessThan(600);
    },
  );

  it.each([
    [false, 0],
    [false, 65],
    [false, 100],
    [true, 100],
  ] as const)(
    "ignores an unreachable click without redirecting or charging the existing order (enemy: %s, focus: %i)",
    async (enemy, strength) => {
      const { game, player, rival, right, left, attack, advance } =
        await arena(enemy);
      for (const tile of game.neighbors(right)) {
        if (enemy) rival.relinquish(tile);
        game.setWater(tile);
      }
      attack(left, 100);
      advance(2);
      const previous = player.outgoingAttacks()[0];
      const before = player.troops();
      attack(right, strength);
      const steered = advance(2);
      expect(player.troops()).toBe(before);
      expect(player.outgoingAttacks()[0]).toBe(previous);
      expect(steered.left).toBeGreaterThan(0);
      expect(steered.right).toBe(0);
    },
  );

  it.each([false, true])(
    "zero matches the original tile order, troops and timing even after retargeting (enemy: %s)",
    async (enemy) => {
      const even = await arena(enemy);
      const natural = await arena(enemy);
      for (const tile of [even.left, even.right]) {
        even.attack(tile, 0);
        natural.attack();
        expect(even.advance()).toEqual(natural.advance());
        expect(even.player.troops()).toBe(natural.player.troops());
        expect(even.rival.troops()).toBe(natural.rival.troops());
        expect(even.player.outgoingAttacks().map((a) => a.troops())).toEqual(
          natural.player.outgoingAttacks().map((a) => a.troops()),
        );
      }
    },
  );

  it.each([false, true])(
    "increases pressure across the slider range on the same battlefield (enemy: %s)",
    async (enemy) => {
      const shares: number[] = [];
      for (const strength of [0, 20, 40, 60, 70, 80, 85, 90, 95, 99, 100]) {
        const { attack, game, player, right, rival } = await arena(enemy);
        player.setTroops(600_000);
        rival.setTroops(100_000);
        attack(right, strength, 180_000);
        const start = player.numTilesOwned();
        for (let n = 0; n < 100 && player.numTilesOwned() - start < 1200; n++)
          game.executeNextTick();
        const tiles = [...player.tiles()].slice(start, start + 1200);
        expect(tiles).toHaveLength(1200);
        shares.push(tiles.filter((t) => game.x(t) >= 50).length / tiles.length);
      }
      for (let i = 1; i < shares.length; i++) {
        expect(shares[i]).toBeGreaterThan(shares[i - 1] + 0.015);
      }
      expect(shares[shares.length - 3]).toBeGreaterThan(0.9);
      expect(shares[shares.length - 1]).toBe(1);
    },
  );

  it.each([false, true])(
    "updates a live attack without resending troops, even past the click (enemy: %s)",
    async (enemy) => {
      const { attack, player, rival, game, executor } = await arena(enemy);
      const runner = new GameRunner(game, executor, vi.fn());
      let i = 0;
      const tick = (strength: number) => {
        runner.addTurn({ turnNumber: i++, intents: [] }, strength);
        expect(runner.executeNextTick()).toBe(true);
      };
      const target = game.ref(56, 50);
      player.setTroops(600_000);
      rival.setTroops(100_000);
      attack(target, 0, 180_000);
      tick(0);
      const order = player.outgoingAttacks()[0];
      for (let n = 0; n < 8 && !player.tiles().has(target); n++) tick(0);
      expect(player.tiles().has(target)).toBe(true);
      const reserve = player.troops();
      const share = (strength: number) => {
        const start = player.numTilesOwned();
        for (let n = 0; n < 50 && player.numTilesOwned() - start < 650; n++)
          tick(strength);
        const gained = [...player.tiles()].slice(start, start + 650);
        expect(gained).toHaveLength(650);
        expect(player.outgoingAttacks()).toHaveLength(1);
        expect(player.outgoingAttacks()[0]).toBe(order);
        expect(player.troops()).toBe(reserve);
        return gained.filter((t) => game.x(t) >= 50).length / gained.length;
      };
      const focused = share(100);
      const spread = share(0);
      expect(focused).toBeGreaterThan(0.65);
      expect(focused).toBeGreaterThan(spread + 0.1);
    },
  );

  it.each([false, true])(
    "immediately discards off-axis candidates when sliding to 100 (enemy: %s)",
    async (enemy) => {
      const { game, player, rival, attack, right, advance } =
        await arena(enemy);
      player.setTroops(600_000);
      rival.setTroops(100_000);
      attack(right, 40, 180_000);
      advance(3);
      const previous = player.outgoingAttacks()[0];
      const before = player.troops();
      for (const strength of [100, 0, 100, 30, 100]) {
        game.config().quickFocusStrength = strength;
        const result = advance(1);
        expect(player.outgoingAttacks()[0]).toBe(previous);
        expect(player.troops()).toBe(before);
        expect(result.total).toBeGreaterThan(0);
        if (strength === 100) expect(result.right).toBe(result.total);
        else expect(result.left).toBeGreaterThan(0);
      }
    },
  );

  it.each([false, true])(
    "keeps a broad front at low and medium strength through repeated orders (enemy: %s)",
    async (enemy) => {
      // An area split alone misses the regression: the old second heap sent
      // a thin finger dozens of cells ahead while most tiles grew normally.
      for (const strength of [undefined, 60]) {
        const { game, player, rival, attack, right } = await arena(enemy);
        player.setTroops(600_000);
        rival.setTroops(100_000);
        const initial = player.numTilesOwned();
        attack(right, strength, 180_000);
        let next = 200;
        for (let tick = 0; tick < 120; tick++) {
          game.executeNextTick();
          const gained = player.numTilesOwned() - initial;
          if (gained >= 2500) break;
          if (next <= 2000 && gained >= next) {
            attack(right, strength, 1);
            next += 200;
          }
        }
        expect(next).toBe(2200);
        const gained = [...player.tiles()].slice(initial, initial + 2500);
        expect(gained).toHaveLength(2500);
        const depth = gained.map((t) => game.x(t) - 55);
        // A uniform cover of this area around the 12x12 seed adds ~22
        // cells on each side. A moderate bias still grows on both sides.
        expect(Math.max(...depth)).toBeLessThanOrEqual(strength ? 34 : 29);
        const leadingEdge = Math.max(...depth) * 0.7;
        const width = new Set(
          gained
            .filter((_, i) => depth[i] >= leadingEdge)
            .map((t) => game.y(t)),
        ).size;
        expect(width).toBeGreaterThan(30);
        const toward =
          gained.filter((t) => game.x(t) >= 50).length / gained.length;
        expect(toward).toBeGreaterThan(0.5);
        expect(toward).toBeLessThan(strength ? 0.75 : 0.65);
      }
    },
  );

  it.each([false, true])(
    "keeps the original first tick budget and losses on flat ground (enemy: %s)",
    async (enemy) => {
      const focused = await arena(enemy);
      const ordinary = await arena(enemy);
      focused.attack(focused.left);
      ordinary.attack();
      // Tick one initializes the execution. Tick two spends the first budget.
      const directed = focused.advance(2);
      const natural = ordinary.advance(2);
      expect(directed.total).toBeGreaterThan(0);
      expect(directed.total).toBe(natural.total);
      expect(focused.player.outgoingAttacks()[0].troops()).toBe(
        ordinary.player.outgoingAttacks()[0].troops(),
      );
      expect(focused.rival.troops()).toBe(ordinary.rival.troops());
    },
  );

  it.each([false, true])(
    "at full strength opens only the clicked side and advances a continuous strip (enemy: %s)",
    async (enemy) => {
      const left = await arena(enemy);
      const right = await arena(enemy);
      const natural = await arena(enemy);
      left.attack(left.left, 100);
      right.attack(right.right, 100);
      natural.attack();
      const before = left.rival.numTilesOwned();
      const west = left.advance();
      const east = right.advance();
      const normal = natural.advance();
      expect(west.left).toBeGreaterThan(normal.left);
      expect(east.right).toBeGreaterThan(normal.right);
      expect(west.left).toBe(west.total);
      expect(east.right).toBe(east.total);
      for (const [result, x] of [
        [west, 43],
        [east, 56],
      ] as const) {
        const { game } = left;
        expect(result.gained[0]).toBe(game.ref(x, 50));
        const wave = new Set<TileRef>([result.gained[0]]);
        for (const tile of result.gained.slice(1)) {
          expect(game.neighbors(tile).some((n) => wave.has(n))).toBe(true);
          wave.add(tile);
        }
        const rows = new Set(result.gained.map((t) => game.y(t)));
        expect(rows.size).toBeGreaterThanOrEqual(5);
        expect([...rows].every((y) => Math.abs(y - 50) <= 3)).toBe(true);
      }
      if (enemy) expect(before - left.rival.numTilesOwned()).toBe(west.total);
    },
  );

  it.each([80, 95, 100])(
    "limits the distance a large army can advance in one tick at %s percent",
    async (strength) => {
      const { attack, advance, right, player, game } = await arena(false, {
        front: "long",
      });
      player.setTroops(600_000);
      attack(right, strength, 180_000);
      advance(1);
      const order = player.outgoingAttacks()[0];
      let tip = 49;
      for (let i = 0; i < 5; i++) {
        const { gained } = advance(1);
        const next = Math.max(tip, ...gained.map((t) => game.x(t)));
        expect(next - tip).toBeLessThanOrEqual(2);
        expect(player.outgoingAttacks()[0]).toBe(order);
        expect(player.troops()).toBe(420_000);
        tip = next;
      }
      expect(tip).toBeGreaterThan(54);
      expect(player.tiles().has(right)).toBe(false);
    },
  );

  it.each([false, true])(
    "caps a one-cell crossing, preserves pending steps and returns the unused force (enemy: %s)",
    async (enemy) => {
      const { attack, advance, player, rival, game, right } = await arena(
        enemy,
        {
          front: "long",
        },
      );
      // A wide border elsewhere must not buy instant passage down this road.
      for (let x = 50; x < 100; x++) {
        for (const y of [49, 51]) {
          const t = game.ref(x, y);
          if (enemy) rival.relinquish(t);
          game.setWater(t);
        }
      }
      player.setTroops(600_000);
      attack(right, 100, 180_000);
      advance(1);
      const order = player.outgoingAttacks()[0];
      for (let i = 0; i < 5; i++) {
        const { gained } = advance(1);
        expect(gained.length).toBeGreaterThan(0);
        expect(gained.length).toBeLessThanOrEqual(enemy ? 6 : 2);
        expect(gained.every((t) => game.y(t) === 50)).toBe(true);
        expect(player.outgoingAttacks()[0]).toBe(order);
      }
      expect(player.tiles().has(right)).toBe(false);
      const remaining = order.troops();
      // A 50-cell passage needs 25 marching ticks plus one tick to
      // settle the last tile and refund any survivors.
      advance(enemy ? 20 : 21);
      expect(player.tiles().has(right)).toBe(true);
      expect(player.numTilesOwned()).toBe(5050);
      expect(player.outgoingAttacks()).toHaveLength(0);
      expect(player.troops()).toBeGreaterThan(420_000);
      expect(player.troops()).toBeLessThan(420_000 + remaining);
    },
  );

  it.each([false, true])(
    "advances a widening diagonal front before spreading around the click (enemy: %s)",
    async (enemy) => {
      const { game, player, rival, attack, advance } = await arena(enemy);
      player.setTroops(600_000);
      rival.setTroops(100_000);
      const target = game.ref(80, 80);
      attack(target, 100, 180_000);
      const { gained } = advance(40);
      const hit = gained.indexOf(target);
      // A 35-tile diagonal used to be crossed by a narrow rail in <300
      // captures. A directed wave must fund the land on its sides as well.
      expect(hit).toBeGreaterThan(450);
      expect(hit).toBeLessThan(800);
      const before = gained.slice(0, hit);
      const width = Math.max(
        ...before.map((t) => Math.abs(game.x(t) - game.y(t))),
      );
      expect(width).toBeGreaterThan(10);
      expect(width).toBeLessThanOrEqual(20);
      // The wave rounds off at the launch corner (55,55), never starting
      // a second column on the other side of the player's territory.
      expect(before.every((t) => game.x(t) + game.y(t) >= 106)).toBe(true);
      expect(
        before.filter((t) => game.x(t) + game.y(t) >= 111).length,
      ).toBeGreaterThan(hit * 0.9);
      const after = gained.slice(hit + 1, hit + 101);
      expect(after).toHaveLength(100);
      expect(
        after.every((t) => game.euclideanDistSquared(t, target) <= 100),
      ).toBe(true);
    },
  );

  it.each([false, true])(
    "nudges a quarter of a long front while the other three keep moving (enemy: %s)",
    async (enemy) => {
      for (const y of [25, 75]) {
        const { attack, game, advance } = await arena(enemy, { front: "long" });
        attack(game.ref(94, y));
        const { gained, total } = advance();
        const rows = gained.map((tile) => game.y(tile));
        const near = rows.filter((row) => Math.abs(row - y) <= 12).length;
        expect(near / total).toBeGreaterThan(0.25);
        expect(near / total).toBeLessThan(0.45);
        expect(new Set(rows).size).toBeGreaterThanOrEqual(
          0.9 * Math.min(total, game.height()),
        );
      }
    },
  );

  it.each([
    [false, 400],
    [true, 1600],
  ] as const)(
    "spends even a small full-focus order at a single point on a long line (enemy: %s)",
    async (enemy, troops) => {
      const { attack, game, advance } = await arena(enemy, { front: "long" });
      attack(game.ref(94, 50), 100, troops);
      const { gained, total } = advance(30);
      expect(total).toBeLessThan(30);
      const rows = gained.map((t) => game.y(t));
      expect(gained[0]).toBe(game.ref(50, 50));
      expect(rows.every((y) => Math.abs(y - 50) <= 3)).toBe(true);
    },
  );

  it.each([false, true])(
    "keeps the full 24-tile opening active when clicking one end (enemy: %s)",
    async (enemy) => {
      const { attack, game, advance } = await arena(enemy, { front: "short" });
      attack(game.ref(50, 38));
      const { gained, total } = advance();
      const rows = gained.map((tile) => game.y(tile));
      expect(new Set(rows).size).toBe(24);
      expect(rows.filter((row) => row < 44).length).toBeLessThan(total / 2);
    },
  );

  it.each([false, true])(
    "merges repeated orders and follows a change of direction (enemy: %s)",
    async (enemy) => {
      const { attack, advance, left, right, player, game } = await arena(enemy);
      attack(left, 100);
      const first = advance();
      attack(right, 100);
      game.executeNextTick();
      expect(player.outgoingAttacks()).toHaveLength(1);
      expect(player.outgoingAttacks()[0].troops()).toBeGreaterThan(4_000);
      const second = advance();
      expect(first.left).toBeGreaterThan(first.right);
      expect(second.right).toBe(second.total);
      expect(second.total).toBeGreaterThan(0);
    },
  );

  it("can turn around at a shared launch point even with a smaller second order", async () => {
    const { game, player, attack, left, right, advance } = await arena();
    const launch = game.ref(50, 50);
    for (const tile of [...player.tiles()])
      if (tile !== launch) player.relinquish(tile);
    attack(left, 100);
    attack(right, 100, 2_000);
    const { gained } = advance(2);
    expect(player.outgoingAttacks()).toHaveLength(1);
    expect(gained[0]).toBe(game.ref(51, 50));
  });

  it.each([
    [false, 16_000],
    [true, 20_000],
  ] as const)(
    "can pay for a pocket by closing a narrow gap without exceeding the order (enemy: %s)",
    async (enemy, troops) => {
      async function push(strength: number) {
        const { game, player, rival, attack, advance } = await arena(enemy);
        // A loop extending east from the spawn, open for five tiles on the
        // far side. The pocket is connected to the rest of the map at first.
        for (let x = 55; x <= 85; x++) {
          for (let y = 35; y <= 65; y++) {
            if (x === 85 && Math.abs(y - 50) <= 2) continue;
            if (x === 55 || x === 85 || y === 35 || y === 65)
              player.conquer(game.ref(x, y));
          }
        }
        attack(game.ref(85, 50), strength, troops);
        const { total } = advance(60);
        expect(player.outgoingAttacks()).toHaveLength(0);
        if (enemy) expect(rival.isAlive()).toBe(true);
        return { total, enclosed: player.tiles().has(game.ref(70, 50)) };
      }
      const even = await push(0);
      const aimed = await push(100);
      expect(even.enclosed).toBe(false);
      expect(aimed.enclosed).toBe(true);
      expect(aimed.total).toBeGreaterThanOrEqual(29 * 29);
      expect(aimed.total).toBeLessThanOrEqual(Math.floor(troops / 16));
      expect(even.total).toBeLessThanOrEqual(Math.floor(troops / 16));
    },
  );

  it("does not infer quick play from a matching custom game", async () => {
    const classic = await arena();
    classic.game.config().quickPlay = false;
    const normal = await arena();
    normal.game.config().quickPlay = false;
    classic.attack(classic.left);
    normal.attack();
    classic.advance();
    normal.advance();
    expect([...classic.player.tiles()]).toEqual([...normal.player.tiles()]);
  });

  it("ignores an invalid or stale click without spending troops", async () => {
    const { game, player, attack, left } = await arena();
    game.setWater(left);
    for (const tile of [-1, 1.5, 10_000, NaN, left, game.ref(50, 50)]) {
      expect(player.canAttack(tile)).toBe(false);
      attack(tile);
    }
    game.executeNextTick();
    expect(player.troops()).toBe(20_000);
    expect(player.outgoingAttacks()).toHaveLength(0);
  });

  it.each([
    [GameType.Private, GameMapSize.Compact, PlayerType.Human],
    [GameType.Public, GameMapSize.Compact, PlayerType.Human],
    [GameType.Private, GameMapSize.Normal, PlayerType.Human],
    [GameType.Public, GameMapSize.Normal, PlayerType.Human],
    [GameType.Singleplayer, GameMapSize.Normal, PlayerType.Nation],
    [GameType.Singleplayer, GameMapSize.Compact, PlayerType.Nation],
  ] as const)(
    "keeps ordinary behavior for %s, %s, %s",
    async (gameType, gameMapSize, type) => {
      const options = { config: { gameType, gameMapSize }, type };
      const clicked = await arena(false, options);
      const normal = await arena(false, options);
      clicked.attack(clicked.left);
      normal.attack();
      clicked.advance();
      normal.advance();
      expect([...clicked.player.tiles()]).toEqual([...normal.player.tiles()]);
      expect(clicked.player.outgoingAttacks()).toHaveLength(1);
    },
  );

  it("reads v1 ordinary attacks and migrates the v2, v3 and v4 focus formats", async () => {
    const { game, attack, right } = await arena();
    attack(right);
    const record = snapshotGameData(game).execs.find((e) => e.t === "Attack");
    const data = readVersioned(AttackExecutionSnapshot, record);
    const { focus, ...heap } = data.toConquer;
    const v1 = readVersioned(AttackExecutionSnapshot, {
      v: 1,
      d: { ...data, toConquer: heap },
    });
    expect(v1.toConquer).toEqual(heap);
    expect(focus?.strength).toBe(DEFAULT_FOCUS_STRENGTH);
    const v4 = readVersioned(AttackExecutionSnapshot, {
      v: 4,
      d: {
        ...data,
        toConquer: {
          ...heap,
          focus: { tile: right, anchor: null, radiusSquared: 1, strength: 65 },
        },
      },
    });
    expect(v4.toConquer.focus).toEqual({ ...focus, strength: 65 });
    const anchor = game.ref(56, 50);
    const active = readVersioned(AttackExecutionSnapshot, {
      v: 4,
      d: {
        ...data,
        initialized: true,
        toConquer: {
          ...heap,
          focus: { tile: right, anchor, radiusSquared: 64, strength: 55 },
        },
      },
    });
    expect(active.toConquer.focus).toEqual({
      tile: right,
      strength: 55,
      anchor,
      origin: anchor,
      radius: 8,
    });
    const old = { tile: right, aimed: heap, depth: [], nextDepth: 0 };
    for (const v of [2, 3]) {
      const legacy =
        v === 2 ? { ...old, useAim: true } : { ...old, normalRemaining: 2 };
      const upgraded = readVersioned(AttackExecutionSnapshot, {
        v,
        d: { ...data, toConquer: { ...heap, focus: legacy } },
      });
      expect(upgraded.toConquer).toEqual(data.toConquer);
    }
  });

  it.each([65, 100])(
    "restores pending and active attacks at strength %s without changing their next tiles",
    async (strength) => {
      const { game, attack, right } = await arena();
      attack(right, strength);
      await expectSnapshotRoundTrip(game, "plains", 4);
      await expectSnapshotRoundTrip(game, "plains", 5);
    },
  );

  it("resumes a partially widened detour from a saved front", async () => {
    const { game, attack, advance, right, player } = await arena();
    game.setWater(game.ref(65, 50));
    player.setTroops(100_000);
    attack(right, 100, 40_000);
    advance(4);
    game.config().quickFocusStrength = 95;
    advance(2);
    const before = player.numTilesOwned();
    await expectSnapshotRoundTrip(game, "plains", 10, (g, i) => {
      g.config().quickFocusStrength = i % 2 ? 0 : 100;
    });
    expect(player.numTilesOwned()).toBeGreaterThan(before);
    expect(player.outgoingAttacks()).toHaveLength(1);
  });

  it.each([PlayerType.Nation, PlayerType.Bot])(
    "keeps an explicit %s direction independent of the human slider",
    async (type) => {
      const { game, player, advance, right } = await arena(false, { type });
      game.addExecution(
        new AttackExecution(4_000, player, null, null, true, {
          map: game.map(),
          tile: right,
          strength: 100,
        }),
      );
      game.config().quickFocusStrength = 0;
      const gained = advance(8);
      expect(gained.total).toBeGreaterThan(0);
      expect(gained.right).toBe(gained.total);
    },
  );

  it("re-seeds an active v5 full-focus heap instead of replaying distant candidates", async () => {
    const { game, attack, advance, right } = await arena();
    attack(right, 40);
    advance(2);
    const data = snapshotGameData(game);
    const record = data.execs.find((e) => e.t === "Attack")!;
    const state = readVersioned(AttackExecutionSnapshot, record);
    state.toConquer.focus!.strength = 100;
    Object.assign(record, { v: 5, d: state });
    const restored = await restoreTestGame(
      encodeSnapshotValue(data),
      "plains",
      UseRealAttackLogic,
    );
    const player = restored.player("player01");
    const start = player.numTilesOwned();
    restored.executeNextTick();
    const gained = [...player.tiles()].slice(start);
    expect(gained.length).toBeGreaterThan(0);
    expect(gained.every((t) => restored.x(t) >= 56)).toBe(true);
  });
});
