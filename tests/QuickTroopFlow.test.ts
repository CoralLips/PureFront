import {
  GameMapSize,
  GameMode,
  GameType,
  PlayerInfo,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { AttackExecution } from "@openfront/engine/execution/AttackExecution";
import { Executor } from "@openfront/engine/execution/ExecutionManager";
import { PlayerExecution } from "@openfront/engine/execution/PlayerExecution";
import type { Player } from "@openfront/engine/game/Game";
import { settleQuickEnclosures } from "@openfront/engine/game/QuickEnclosures";
import { QuickTroopFlowConfig } from "./util/QuickBoard";
import { setup } from "./util/Setup";
import { expectSnapshotRoundTrip } from "./util/Snapshot";

const north = 36;
const south = 163;
const army = 400_000;
const orderSize = army / 2;

// A straight 200-cell border. With a river, only the west bank can have
// a bridge. No production or AI decision ticks, just the real combat rules.
async function arena({
  quick = true,
  river = false,
  bridge = false,
  ai = false,
  empty = false,
} = {}) {
  const game = await setup(
    "big_plains",
    {
      gameType: GameType.Singleplayer,
      gameMode: GameMode.FFA,
      gameMapSize: GameMapSize.Normal,
      bots: 0,
      customAllianceDuration: 0,
      disabledUnits: Object.values(UnitType),
    },
    [
      new PlayerInfo(
        "West",
        ai ? PlayerType.Nation : PlayerType.Human,
        ai ? null : "client01",
        "player01",
      ),
      new PlayerInfo("East", PlayerType.Human, "client02", "player02"),
    ],
    undefined,
    QuickTroopFlowConfig,
  );
  game.config().quickPlay = quick;
  const west = game.player("player01");
  const east = game.player("player02");
  const ref = (x: number, y: number) => game.ref(x, y);
  const crossing = ref(20, 100);
  game.forEachTile((t) => {
    if (empty) return;
    if (river && game.y(t) === 100 && !(bridge && t === crossing))
      game.setWater(t);
    else if (game.x(t) < 100) west.conquer(t);
    else if (!ai) east.conquer(t);
  });
  for (const p of [west, east]) p.setTroops(20 * p.numTilesOwned());
  const executor = new Executor(game, "game0001", "client01");
  function order(
    from: Player,
    x: number,
    y: number,
    troops = orderSize,
    focusStrength = 100,
  ) {
    const focusTile = ref(x, y);
    game.addExecution(
      executor.createExec({
        type: "attack",
        clientID: from.clientID()!,
        targetID: game.owner(focusTile).id(),
        focusTile,
        focusStrength,
        troops,
      }),
    );
  }
  function advance(count = 1) {
    for (let i = 0; i < count; i++) game.executeNextTick();
  }
  function garrison(p: Player, southOnly = false) {
    let sum = 0;
    for (const t of p.tiles()) {
      if (!southOnly || game.y(t) > 100) sum += game.troopFlow!.density(p, t);
    }
    return sum;
  }
  return {
    game,
    west,
    east,
    ref,
    crossing,
    executor,
    order,
    advance,
    garrison,
  };
}

describe("quick-play troop flow", () => {
  it("keeps newly gained land supplied during a rally without borrowing over water", async () => {
    const { game, west, ref, order, advance, garrison } = await arena({
      empty: true,
    });
    for (let y = 10; y <= 180; y++)
      for (let x = 10; x <= 36; x++) if (y !== 100) west.conquer(ref(x, y));
    for (let x = 0; x < game.width(); x++) game.setWater(ref(x, 100));
    west.setTroops(army);
    order(west, 153, 41, army * 0.2);
    order(west, 18, 48, army * 0.01);
    advance();
    const isolated = garrison(west, true);
    const flow = game.troopFlow!;
    for (let i = 0; i < 20; i++) {
      const before = new Set(west.tiles());
      advance();
      let weakest = Infinity;
      const mainland = west.numTilesOwned() - 80 * 27;
      const average = (west.troops() - isolated) / mainland;
      for (const tile of west.tiles())
        if (!before.has(tile))
          weakest = Math.min(weakest, flow.density(west, tile) / average);
      expect(weakest).toBeGreaterThan(0.9);
      expect(garrison(west, true)).toBeCloseTo(isolated, 4);
      expect(garrison(west)).toBeCloseTo(west.troops(), 4);
    }
    expect(west.numTilesOwned()).toBeGreaterThan(170 * 27 + 100);
  });

  it("preserves both sides' first combat losses and speed on an even front", async () => {
    async function firstTick(quick: boolean) {
      const { game, west, east, order, advance } = await arena({ quick });
      order(west, 130, north, orderSize, 0);
      advance(2); // The first tick only dispatches the order.
      expect(Boolean(game.troopFlow)).toBe(quick);
      return {
        tiles: west.numTilesOwned() - 20_000,
        attackerLoss: army - west.troops() - west.outgoingAttacks()[0].troops(),
        defenderLoss: army - east.troops(),
      };
    }
    const classic = await firstTick(false);
    expect(classic.tiles).toBeGreaterThan(0);
    expect(classic.attackerLoss).toBeGreaterThan(0);
    expect(classic.defenderLoss).toBeGreaterThan(0);
    expect(await firstTick(true)).toEqual(classic);
  });

  it.each([0, 50, 100])(
    "does not multiply attacking power by rallying at the launch point, focus %i",
    async (focus) => {
      async function run(rallyAt?: number) {
        const { game, east, west, order, advance, ref, garrison } =
          await arena();
        if (rallyAt !== undefined) {
          order(west, 97, rallyAt);
        }
        advance(25);
        if (rallyAt !== undefined) {
          expect(
            game.troopFlow!.density(west, ref(97, rallyAt)),
          ).toBeGreaterThan(20);
        }
        expect(garrison(east)).toBeCloseTo(army, 4);
        expect(garrison(west)).toBeCloseTo(army, 4);
        order(west, 130, north, orderSize, focus);
        advance();
        expect(west.outgoingAttacks()[0].troops()).toBe(orderSize);
        const ticks = [];
        for (let i = 0; i < 200 && west.outgoingAttacks().length; i++) {
          advance();
          ticks.push([
            west.numTilesOwned(),
            west.troops(),
            east.troops(),
            west.outgoingAttacks()[0]?.troops(),
          ]);
        }
        expect(west.outgoingAttacks()).toHaveLength(0);
        expect(west.numTilesOwned()).toBeGreaterThan(20_000);
        expect(garrison(east)).toBeCloseTo(east.troops(), 4);
        return ticks;
      }
      const baseline = await run();
      expect(await run(north)).toEqual(baseline);
      expect(await run(south)).toEqual(baseline);
    },
  );

  it.each([0.2, 0.85])(
    "resists a direct push at the cost of exposing the other flank (share %s)",
    async (share) => {
      async function run(where?: number) {
        const { game, east, west, order, advance, garrison } = await arena();
        if (where !== undefined) order(east, 100, where, share * army);
        advance(36);
        expect(garrison(east)).toBeCloseTo(army, 4);
        const sent = 120_000;
        order(west, 155, north, sent);
        advance(31);
        const gained = west.numTilesOwned() - 20_000;
        const lost = sent - (west.outgoingAttacks()[0]?.troops() ?? 0);
        expect(garrison(east)).toBeCloseTo(east.troops(), 4);
        expect(lost).toBeGreaterThanOrEqual(gained * 16);
        expect(game.ownerID(game.ref(100, south))).toBe(east.smallID());
        return { gained, price: lost / gained, losses: army - east.troops() };
      }
      const even = await run();
      const near = await run(north);
      const far = await run(south);
      expect(near.gained).toBeLessThan(even.gained * 0.8);
      expect(far.gained).toBeGreaterThan(even.gained);
      expect(near.price).toBeGreaterThan(even.price);
      expect(far.price).toBeLessThan(even.price);
      // A reinforced tile now commits 45% of its excess garrison.
      // Trading fewer tiles comes at a real cost to defenders too.
      expect(near.losses / near.gained).toBeGreaterThan(
        even.losses / even.gained,
      );
      expect(near.losses / near.gained).toBeLessThan(near.price);
    },
  );

  it("can slow an invasion already under way with a normal 20% home order", async () => {
    async function push(defend: boolean) {
      const { game, west, east, advance, order, ref, garrison } = await arena();
      order(west, 170, north, 120_000);
      advance(8);
      const before = west.numTilesOwned();
      expect(before).toBeGreaterThan(20_000);
      let x = 100;
      while (game.owner(ref(x, north)) === west) x++;
      if (defend) order(east, x + 5, north, east.troops() * 0.2);
      advance(23);
      expect(garrison(east)).toBeCloseTo(east.troops(), 4);
      return west.numTilesOwned() - before;
    }
    expect(await push(true)).toBeLessThan(0.85 * (await push(false)));
  });

  it.each([false, true])(
    "bends an AI's full front around a reinforced position (reactive: %s)",
    async (reactive) => {
      async function clash(share: number) {
        const { game, west, east, order, advance, garrison } = await arena();
        const hold = () => order(west, 96, north, west.troops() * share);
        if (!reactive && share) hold();
        advance(20);
        // No focus tile is the ordinary AI attack path.
        game.addExecution(new AttackExecution(120_000, east, west.id()));
        advance(8);
        if (reactive && share) hold();
        advance(23);
        const lost = (y: number) =>
          [...east.tiles()].filter(
            (t) => game.x(t) < 100 && Math.abs(game.y(t) - y) < 21,
          ).length;
        expect(garrison(west)).toBeCloseTo(west.troops(), 4);
        return { held: lost(north), exposed: lost(south) };
      }
      const normal = await clash(0);
      const guarded = await clash(0.85);
      expect(guarded.held).toBeLessThan(normal.held * 0.8);
      expect(guarded.exposed).toBeGreaterThan(normal.exposed);
      expect(guarded.exposed).toBeGreaterThan(guarded.held * 1.4);
    },
  );

  it.each([0, 100, 199])(
    "only intercepts the paid local share of a full line (y=%i)",
    async (y) => {
      for (const first of [true, false]) {
        const { west, east, order, advance } = await arena();
        if (first) order(west, 130, y, 120_000, 100);
        order(east, 69, 100, 60_000, 0);
        if (!first) order(west, 130, y, 120_000, 100);
        advance();
        const remaining = east.outgoingAttacks()[0].troops();
        expect(remaining).toBeGreaterThan(0);
        expect(remaining).toBeLessThan(60_000);
        expect(west.outgoingAttacks()[0].troops()).toBeCloseTo(
          60_000 + remaining,
        );
        advance();
        expect(west.outgoingAttacks()).toHaveLength(1);
        expect(east.outgoingAttacks()).toHaveLength(1);
      }
    },
  );

  it.each([0, 100, 199])(
    "cancels full-line orders equally wherever clicked (y=%i)",
    async (y) => {
      const { west, east, order, advance } = await arena();
      order(west, 130, y, 100_000, 0);
      order(east, 69, 100, 150_000, 0);
      advance();
      expect(west.outgoingAttacks()).toHaveLength(0);
      expect(east.outgoingAttacks()[0].troops()).toBe(50_000);
    },
  );

  it("does not cancel full-line orders across disconnected shores", async () => {
    const { west, east, order, advance } = await arena({ river: true });
    order(west, 130, 99, 100_000, 0);
    order(east, 69, 101, 150_000, 0);
    advance();
    expect(west.outgoingAttacks()[0].troops()).toBe(100_000);
    expect(east.outgoingAttacks()[0].troops()).toBe(150_000);
  });

  it("meets a counterattack at the moving line, while distant fronts both advance", async () => {
    async function respond(y: number) {
      const a = await arena();
      a.order(a.west, 100, north);
      a.advance(10);
      // The clicked tile is behind the front when the counterattack starts.
      expect(a.game.owner(a.ref(100, north))).toBe(a.west);
      a.order(a.east, 69, y);
      a.advance();
      return a;
    }
    const same = await respond(north);
    const far = await respond(south);
    const incoming = far.west.outgoingAttacks()[0].troops();
    expect(incoming).toBeGreaterThan(0);
    expect(far.east.outgoingAttacks()[0].troops()).toBe(orderSize);
    expect(same.west.outgoingAttacks()).toHaveLength(0);
    expect(same.east.outgoingAttacks()[0].troops()).toBeCloseTo(
      orderSize - incoming,
    );
    far.advance(15);
    expect(far.west.outgoingAttacks()).toHaveLength(1);
    expect(far.east.outgoingAttacks()).toHaveLength(1);
    expect(
      [...far.west.tiles()].some(
        (t) => far.game.x(t) > 103 && far.game.y(t) < 75,
      ),
    ).toBe(true);
    expect(
      [...far.east.tiles()].some(
        (t) => far.game.x(t) < 96 && far.game.y(t) > 125,
      ),
    ).toBe(true);
  });

  it("moves progressively, shares the reserve across distant taps and disperses without creating troops", async () => {
    const { game, west, ref, order, advance, garrison } = await arena();
    const density = (y: number) => game.troopFlow!.density(west, ref(97, y));
    order(west, 97, north);
    advance();
    expect(density(north)).toBeGreaterThan(20);
    expect(density(south)).toBe(20);
    advance(20);
    expect(density(south)).toBeLessThan(20);
    const anchors = () => game.troopFlow!.defenseAnchors(west);
    for (const y of [south, north, south]) {
      const before = density(y);
      const other = y === north ? south : north;
      const previous = anchors().find((a) => a.tile === ref(97, other))!;
      order(west, 97, y);
      advance();
      // An existing point is renewed, not reinforced at the expense of
      // the other equal order. Only the first tap here adds a new peak.
      if (before < 20) expect(density(y)).toBeGreaterThan(before);
      else expect(density(y)).toBeCloseTo(before, 8);
      expect(density(y)).toBeGreaterThan(20);
      expect(density(other)).toBeGreaterThan(20);
      expect(anchors()).toMatchObject([
        { tile: ref(97, other), remainingTicks: previous.remainingTicks - 1 },
        { tile: ref(97, y), remainingTicks: 100 },
      ]);
      advance(10);
      expect(garrison(west)).toBeCloseTo(army, 4);
      expect(west.troops()).toBe(army);
      expect(west.outgoingAttacks()).toHaveLength(0);
    }
    const peak = density(south);
    expect(peak).toBeCloseTo(density(north), 8);
    advance(55);
    expect(density(south)).toBeGreaterThan(20);
    expect(density(south)).toBeGreaterThan(density(north));
    expect(density(south)).toBeLessThanOrEqual(peak);
    advance(31);
    expect(density(south)).toBeLessThan(peak);
    expect(density(south)).toBeGreaterThan(20);
    advance(4);
    expect(anchors()).toEqual([]);
    let deviation = 0;
    for (const t of west.tiles()) {
      deviation = Math.max(
        deviation,
        Math.abs(game.troopFlow!.density(west, t) - 20),
      );
    }
    expect(deviation).toBeCloseTo(0, 5);
  });

  it("holds rally focus until a new order, then relaxes on schedule", async () => {
    const { game, west, ref, order, advance, garrison } = await arena();
    const at = (y: number) => game.troopFlow!.density(west, ref(97, y));
    game.config().quickFocusStrength = 100;
    order(west, 97, north);
    advance(22);
    const peak = at(north);
    const far = at(south);
    expect(peak).toBeGreaterThan(20);
    expect(far).toBeLessThan(20);
    for (const strength of [0, 100, 40, 0]) {
      game.config().quickFocusStrength = strength;
      advance();
      expect(at(north)).toBeCloseTo(peak, 5);
      expect(at(south)).toBeCloseTo(far, 5);
      expect(garrison(west)).toBeCloseTo(army, 4);
    }
    order(west, 97, north, orderSize, 0);
    advance(22);
    expect(at(north)).toBeCloseTo(20, 5);
    expect(at(south)).toBeCloseTo(20, 5);
    order(west, 97, north);
    advance(22);
    expect(at(north)).toBeCloseTo(peak, 5);
    advance(80);
    expect(at(north)).toBeCloseTo(20, 5);
    expect(at(south)).toBeCloseTo(20, 5);
  });

  it("drops a stale rally and keeps a running rally on friendly land when overrun", async () => {
    const { game, west, east, ref, order, advance, garrison } = await arena();
    order(west, 99, north);
    east.conquer(ref(99, north));
    advance(3);
    const flow = game.troopFlow!;
    expect(flow.density(west, ref(98, north))).toBeCloseTo(
      army / west.numTilesOwned(),
    );
    order(west, 99, south);
    advance(8);
    east.conquer(ref(99, south));
    advance(4);
    expect(flow.density(west, ref(99, south))).toBe(0);
    expect(flow.density(west, ref(98, south))).toBeGreaterThan(20);
    expect(garrison(west)).toBeCloseTo(army, 4);
    expect(west.outgoingAttacks()).toHaveLength(0);
  });

  it("cannot draw reinforcements across water and returns retreat survivors to their own shore", async () => {
    const { game, west, order, advance, garrison, executor } = await arena({
      river: true,
    });
    const isolated = 99 * 100 * 20;
    order(west, 97, 99);
    advance(25);
    expect(garrison(west, true)).toBeCloseTo(isolated);
    order(west, 130, 99, west.troops());
    advance();
    const attack = west.outgoingAttacks()[0];
    expect(attack.troops()).toBe(100 * 100 * 20);
    expect(west.troops()).toBe(isolated);
    game.addExecution(
      executor.createExec({
        type: "cancel_attack",
        clientID: "client01",
        attackID: attack.id(),
      }),
    );
    advance(2);
    expect(attack.retreating()).toBe(true);
    const refund = Math.floor(attack.troops() * 0.75);
    advance(21);
    expect(west.outgoingAttacks()).toHaveLength(0);
    expect(west.troops()).toBe(isolated + refund);
    expect(garrison(west, true)).toBeCloseTo(isolated);
    expect(garrison(west)).toBeCloseTo(west.troops());
  });

  it("does not move survivors of an overrun isolated rally to another shore", async () => {
    const { game, west, east, ref, order, advance, garrison } = await arena({
      empty: true,
    });
    for (let x = 100; x < 110; x++) {
      for (let y = 110; y < 120; y++) east.conquer(ref(x, y));
      east.conquer(ref(x, 50));
    }
    for (let x = 0; x < 200; x++) game.setWater(ref(x, 100));
    west.conquer(ref(99, 50));
    west.setTroops(army);
    east.setTroops(11_000);
    order(east, 100, 50, east.troops());
    advance(15);
    for (let x = 109; x > 100; x--) east.relinquish(ref(x, 50));
    expect(game.troopFlow!.density(east, ref(100, 50))).toBeCloseTo(1_000);
    expect(garrison(east, true)).toBeCloseTo(10_000);
    order(west, 100, 50);
    advance(3);
    expect(game.owner(ref(100, 50))).toBe(west);
    expect(east.troops()).toBe(10_000);
    expect(garrison(east, true)).toBeCloseTo(10_000);
  });

  it("loses the actual rallied force in a sealed pocket once, leaving the home army intact", async () => {
    const { game, west, east, ref, order, advance, garrison } = await arena();
    // Carve an eastern pocket in the west, leaving the last gate open.
    const gate = ref(55, 50);
    for (let x = 51; x < 60; x++)
      for (let y = 51; y < 60; y++) east.conquer(ref(x, y));
    east.conquer(gate);
    order(east, 55, 55);
    advance(20);
    west.conquer(gate);
    let trapped = 0;
    for (let x = 51; x < 60; x++)
      for (let y = 51; y < 60; y++)
        trapped += game.troopFlow!.density(east, ref(x, y));
    const home = east.troops() - Math.round(trapped);
    expect(trapped).toBeGreaterThan(0);
    const siege = west.createAttack(
      east,
      west.removeTroops(81 * 16),
      null,
      new Set(),
    );
    game.troopFlow!.advanced(siege, gate, 16);
    settleQuickEnclosures(game, [gate, 0]);
    expect(siege.troops()).toBe(0);
    expect(game.owner(ref(55, 55))).toBe(west);
    expect(east.troops()).toBe(home);
    expect(garrison(east)).toBeCloseTo(home, 4);
    advance(90);
    expect(east.troops()).toBe(home);
    expect(garrison(east)).toBeCloseTo(home, 4);
  });

  it.each([false, true])(
    "does not grant an unpaid pocket on the next territory scan (other land: %s)",
    async (mainland) => {
      const { game, west, east, ref, order, advance } = await arena({
        empty: true,
      });
      // Give the defender an 80x80 island with a single open gate. Running
      // PlayerExecution is crucial: its periodic check used to gift 6,400
      // tiles even after the closing order failed to pay for the pocket.
      const gate = ref(100, 59);
      game.forEachTile((t) => {
        const x = game.x(t),
          y = game.y(t);
        const island = x >= 60 && x <= 139 && y >= 60 && y <= 139;
        const wall = x >= 59 && x <= 140 && y >= 59 && y <= 140;
        if (island || t === gate || (mainland && y < 50)) east.conquer(t);
        else if (wall) west.conquer(t);
      });
      west.setTroops(army);
      east.setTroops(army);
      game.addExecution(new PlayerExecution(east));
      advance(40);
      const before = west.numTilesOwned();
      order(west, 100, 59, 150);
      advance(55);
      expect(game.owner(gate)).toBe(west);
      expect(west.numTilesOwned() - before).toBe(1);
      expect(game.owner(ref(100, 100))).toBe(east);
      expect(east.largestClusterBoundingBox).not.toBeNull();
    },
  );

  it("does not offset opposing orders one water tile apart", async () => {
    const { west, east, order, advance } = await arena({ river: true });
    order(west, 100, 99, 80_000);
    order(east, 99, 101, 80_000);
    advance();
    for (const p of [west, east])
      expect(p.outgoingAttacks()[0].troops()).toBe(80_000);
  });

  it("keeps rallies and attacks on separate shores independent even against the same player", async () => {
    const { game, west, order, advance, ref, garrison } = await arena({
      river: true,
    });
    order(west, 97, 99);
    order(west, 97, 101);
    advance(20);
    for (const y of [99, 101]) {
      expect(game.troopFlow!.density(west, ref(97, y))).toBeGreaterThan(20);
      order(west, 130, y, 50_000);
    }
    advance();
    expect(west.outgoingAttacks().map((a) => a.troops())).toEqual([
      50_000, 50_000,
    ]);
    expect(garrison(west, true)).toBeCloseTo(99 * 100 * 20 - 50_000);
    expect(garrison(west)).toBeCloseTo(west.troops());
  });

  it.each([false, true])(
    "stops supplying the disconnected front when a one-tile bridge is cut (AI expanding into wilderness: %s)",
    async (ai) => {
      const { game, west, order, advance, crossing } = await arena({
        river: true,
        bridge: true,
        ai,
      });
      if (ai) game.addExecution(new AttackExecution(orderSize, west, null));
      else order(west, 130, north);
      advance(); // Queue both shores while the bridge still exists.
      west.relinquish(crossing);
      game.setWater(crossing);
      advance(5);
      const gained = [...west.tiles()].filter((t) => game.x(t) >= 100);
      expect(gained.length).toBeGreaterThan(0);
      const shores = new Set(gained.map((t) => game.y(t) < 100));
      expect(shores.size).toBe(1);
      if (!ai) expect(shores.has(true)).toBe(true);
    },
  );

  it("preserves moving reserves and an active front across save and restore", async () => {
    const { game, east, west, order, advance } = await arena();
    order(east, 140, north);
    advance(3);
    order(west, 130, north);
    advance(3);
    game.config().quickFocusStrength = 65;
    advance();
    expect(west.outgoingAttacks()).toHaveLength(1);
    expect(game.troopFlow!.density(east, game.ref(140, north))).toBeGreaterThan(
      20,
    );
    await expectSnapshotRoundTrip(game, "big_plains", 10);
  });
});
