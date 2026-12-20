import {
  GameMapSize,
  GameMode,
  GameType,
  PlayerInfo,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { GameUpdateType } from "@openfront/engine-api/game/GameUpdates";
import { EngineConfig } from "@openfront/engine/configuration/EngineConfig";
import { Executor } from "@openfront/engine/execution/ExecutionManager";
import { getSpawnTiles } from "@openfront/engine/execution/Util";
import type { Player } from "@openfront/engine/game/Game";
import { QuickTroopFlowConfig } from "./util/QuickBoard";
import { setup } from "./util/Setup";

// Raw simulation units (10 per displayed soldier). No production ticks.
const army = 100_000;

async function board() {
  const game = await setup(
    "plains",
    {
      gameType: GameType.Singleplayer,
      gameMode: GameMode.FFA,
      gameMapSize: GameMapSize.Normal,
      bots: 0,
      customAllianceDuration: 0,
      disabledUnits: Object.values(UnitType),
    },
    [
      new PlayerInfo("West", PlayerType.Human, "client01", "player01"),
      new PlayerInfo("East", PlayerType.Human, "client02", "player02"),
    ],
    undefined,
    QuickTroopFlowConfig,
  );
  game.config().quickPlay = true;
  const west = game.player("player01");
  const east = game.player("player02");
  const executor = new Executor(game, "game0001", "client01");
  const ref = (x: number, y: number) => game.ref(x, y);
  function order(player: Player, tile: number, troops: number, strength = 100) {
    const target = game.owner(tile);
    game.addExecution(
      executor.createExec({
        type: "attack",
        clientID: player.clientID()!,
        targetID: target.isPlayer() ? target.id() : null,
        focusTile: tile,
        focusStrength: strength,
        troops,
      }),
    );
  }
  function attack(tile: number, budget: number, strength = 100, minimum = 16) {
    const start = west.numTilesOwned();
    west.setTroops(army);
    order(west, tile, budget, strength);
    let enclosed = 0;
    let reportedTiles = 0;
    let reportedCost = 0;
    for (let i = 0; i < 100; i++) {
      const updates = game.executeNextTick();
      for (const event of updates[GameUpdateType.QuickEnclosure]) {
        if (event.playerID === west.id()) enclosed += event.tiles;
      }
      for (const event of updates[GameUpdateType.QuickOccupation]) {
        expect(event.playerID).toBe(west.id());
        reportedTiles += event.tiles;
        reportedCost += event.spent;
      }
      const active = west.outgoingAttacks();
      const field = active.reduce((sum, a) => sum + a.troops(), 0);
      const cost = army - west.troops() - field;
      const gained = west.numTilesOwned() - start;
      expect(reportedTiles).toBe(gained);
      // The field retains fractions. On return, the reserve floors the
      // surviving force once, so the final debit rounds up once.
      expect(
        active.length ? reportedCost : Math.ceil(reportedCost),
      ).toBeCloseTo(cost, 6);
      expect(west.troops()).toBeGreaterThanOrEqual(army - budget);
      expect(cost).toBeGreaterThanOrEqual(gained * minimum);
      if (!active.length) return { gained, cost, enclosed };
    }
    throw new Error("The order never settled");
  }
  return { game, west, east, ref, order, attack };
}

describe("quick-play occupation costs", () => {
  it.each([
    [4, 16],
    [10, 20],
    [20, 24],
  ])(
    "pays %i-magnitude terrain in whole tiles at a cost of %i",
    async (magnitude, price) => {
      for (const strength of [0, 50, 100]) {
        for (const budget of [
          1,
          10,
          price - 1,
          price,
          price + 1,
          3 * price - 1,
        ]) {
          const { game, west, ref, attack } = await board();
          game.forEachTile((t) => game.map().setMagnitude(t, magnitude));
          west.conquer(ref(50, 50));
          const gained = Math.floor(budget / price);
          expect(attack(ref(85, 50), budget, strength, price)).toEqual({
            gained,
            cost: gained * price,
            enclosed: 0,
          });
        }
      }
    },
  );

  it.each([0, 50, 100])(
    "buys the same 312 plain tiles for a displayed 500 troops at focus %i",
    async (strength) => {
      const { game, west, ref, attack } = await board();
      for (const tile of getSpawnTiles(game, ref(20, 50), false))
        west.conquer(tile);
      const start = new Set(west.tiles());
      expect(attack(ref(92, 50), 5000, strength)).toEqual({
        gained: 312,
        cost: 4992,
        enclosed: 0,
      });
      expect([...west.tiles()].filter((t) => !start.has(t))).toHaveLength(312);
    },
  );

  it("charges the terrain floor plus resistance on a discounted late-game front", async () => {
    const { game, west, east, ref, order } = await board();
    game.forEachTile((tile) => (game.x(tile) < 50 ? west : east).conquer(tile));
    west.setTroops(army);
    east.setTroops(100);
    // Exercise the genuine large-territory curve without allocating a
    // second million-cell map. Dispatch and target selection use real land.
    order(west, ref(70, 50), 12_000);
    game.executeNextTick();
    const area = vi.spyOn(west, "numTilesOwned").mockReturnValue(600_000);
    try {
      const input = {
        terrain: game.terrainType(ref(50, 50)),
        attackTroops: 12000,
        attacker: { type: west.type(), numTiles: 600_000 },
        defender: {
          type: east.type(),
          numTiles: east.numTilesOwned(),
          troops: east.troops(),
          isTraitor: false,
          isDisconnectedTeammate: false,
        },
        defenderHasDefensePost: false,
        falloutRatio: null,
        borderSize: 100,
      };
      const classic = new EngineConfig(game.config().gameConfig(), false);
      expect(classic.attackLogic(input).attackerTroopLoss).toBeLessThan(16);
      const expected = game.config().attackLogic(input);
      expect(expected.attackerTroopLoss).toBeCloseTo(
        16 + (80 * 0.25 * 0.0039 * 100) / 5000,
        8,
      );
      const charged = vi.spyOn(game.troopFlow!, "advanced");
      game.executeNextTick();
      expect(charged.mock.calls[0][2]).toBeCloseTo(
        expected.attackerTroopLoss,
        8,
      );
      charged.mockRestore();
    } finally {
      area.mockRestore();
    }
  });

  it("still charges for land after the defenders rally to the opposite end", async () => {
    const { game, west, east, ref, order, attack } = await board();
    game.forEachTile((tile) => (game.x(tile) < 50 ? west : east).conquer(tile));
    east.setTroops(army);
    order(east, ref(52, 90), army);
    for (let i = 0; i < 20; i++) game.executeNextTick();
    const thin = game.troopFlow!.density(east, ref(50, 10));
    const mean = army / east.numTilesOwned();
    expect(thin).toBeGreaterThanOrEqual(0.3 * mean);
    expect(thin).toBeLessThan(0.7 * mean);
    const { gained } = attack(ref(85, 10), 100);
    expect(gained).toBeGreaterThan(0);
    expect(gained).toBeLessThanOrEqual(6);
  });

  it("does not award the last 99 enemy tiles for the price of one", async () => {
    const { west, east, ref, attack } = await board();
    west.conquer(ref(49, 50));
    for (let x = 50; x < 60; x++)
      for (let y = 45; y < 55; y++) east.conquer(ref(x, y));
    east.setTroops(10);
    const { gained } = attack(ref(50, 50), 40);
    expect(gained).toBeGreaterThan(0);
    expect(gained).toBeLessThanOrEqual(2);
    expect(east.numTilesOwned()).toBe(100 - gained);
  });

  async function smallRing(twoGates = false) {
    const arena = await board();
    const { west, east, ref } = arena;
    const top = ref(50, 48),
      bottom = ref(50, 52);
    for (let x = 48; x <= 52; x++)
      for (let y = 48; y <= 52; y++) {
        const t = ref(x, y);
        if (t === top || (twoGates && t === bottom)) continue;
        if (x === 48 || y === 48 || x === 52 || y === 52) west.conquer(t);
        else if (!twoGates) east.conquer(t);
      }
    west.setTroops(army);
    east.setTroops(0);
    return { ...arena, top, bottom };
  }

  it.each([true, false])(
    "charges the last of two simultaneous gates (funded: %s)",
    async (funded) => {
      const { game, west, east, ref, order, top, bottom } =
        await smallRing(true);
      east.conquer(bottom);
      east.conquer(ref(80, 80));
      order(west, top, funded ? 16 : 1000);
      order(west, bottom, funded ? 1000 : 26);
      game.executeNextTick();
      const updates = game.executeNextTick();
      expect(game.owner(top)).toBe(west);
      expect(game.owner(bottom)).toBe(west);
      expect(game.owner(ref(50, 50)) === west).toBe(funded);
      expect(updates[GameUpdateType.QuickEnclosure]).toHaveLength(
        funded ? 1 : 0,
      );
    },
  );

  it.each([63, 64, 1000])(
    "settles both pockets before refunding the order that eliminates its target (budget %i)",
    async (budget) => {
      const { game, west, east, ref, attack } = await board();
      const gate = ref(50, 50);
      for (let x = 49; x <= 51; x++)
        for (let y = 47; y <= 52; y++) {
          if (x === 51 && y === 50) continue;
          if (x !== 50 || y === 47 || y === 52) west.conquer(ref(x, y));
        }
      east.conquer(ref(50, 48));
      east.conquer(gate);
      east.setTroops(0);

      // The undefended gate costs 16. The north pocket costs 32 and
      // eliminates East. The southern tile needs another 16 from this order.
      const funded = budget >= 64;
      const result = attack(gate, budget);
      expect(result).toEqual(
        funded
          ? { gained: 4, cost: 64, enclosed: 3 }
          : { gained: 3, cost: 48, enclosed: 2 },
      );
      expect(east.isAlive()).toBe(false);
      expect(game.owner(ref(50, 51)) === west).toBe(funded);
      game.executeNextTick();
      expect(west.troops()).toBe(army - result.cost);
    },
  );

  it.each(["reinforce", "interior"])(
    "settles a ring before the next order (%s)",
    async (next) => {
      const { game, west, east, ref, order, top } = await smallRing();
      order(west, top, 1000);
      if (next === "interior") order(west, ref(50, 51), 24);
      game.executeNextTick();
      if (next === "reinforce") order(west, ref(49, 47), 1);
      const updates = game.executeNextTick();
      expect(updates[GameUpdateType.QuickEnclosure][0]?.tiles).toBe(9);
      expect(game.owner(ref(50, 50))).toBe(west);
      expect(east.isAlive()).toBe(false);
    },
  );

  it("does not return a withdrawing army early when another order seals a pocket", async () => {
    const { game, west, ref, order, top } = await smallRing();
    order(west, ref(50, 51), 400);
    order(west, top, 160);
    game.executeNextTick();
    const withdrawing = west.outgoingAttacks()[0];
    withdrawing.orderRetreat();
    game.executeNextTick();
    expect(game.owner(ref(50, 50))).toBe(west);
    expect(west.troops()).toBe(army - 560);
    withdrawing.executeRetreat();
    game.executeNextTick();
    expect(west.troops()).toBe(army - 160 - 100);
  });

  it.each([-1, 0])(
    "charges only the closing order for a large mixed pocket (budget delta %i)",
    async (delta) => {
      const { game, west, east, ref, attack } = await board();
      const gate = ref(50, 20);
      const hill = ref(50, 49),
        peak = ref(50, 50);
      game.forEachTile((t) => {
        if (t === gate || t === hill || t === peak) return;
        const x = game.x(t),
          y = game.y(t);
        const inside = x >= 20 && x <= 79 && y >= 20 && y <= 79;
        const wall = inside && (x === 20 || x === 79 || y === 20 || y === 79);
        (wall ? west : east).conquer(t);
      });
      game.map().setMagnitude(hill, 10);
      game.map().setMagnitude(peak, 20);
      east.setTroops(army);
      const interior = 58 * 58;
      const cost = 16 + (interior - 2) * 16 + 20 + 24;
      const result = attack(gate, cost + delta);
      expect(game.owner(gate)).toBe(west);
      expect(result).toEqual(
        delta < 0
          ? { gained: 1, cost: 16, enclosed: 0 }
          : { gained: interior + 1, cost, enclosed: interior },
      );
      expect(game.owner(ref(51, 50))).toBe(delta < 0 ? east : west);
      if (delta < 0) expect(east.troops()).toBe(army);
    },
  );
});
