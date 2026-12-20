import {
  Difficulty,
  GameType,
  PlayerType,
  RankedType,
  TerrainType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { Config } from "@openfront/engine-lib/configuration/Config";
import {
  EngineConfig,
  landOccupationCost,
} from "@openfront/engine/configuration/EngineConfig";
import { AttackExecution } from "@openfront/engine/execution/AttackExecution";
import { PlayerExecution } from "@openfront/engine/execution/PlayerExecution";
import { describe, expect, it } from "vitest";
import { playerInfo, setup } from "./util/Setup";

const classic = [
  { difficulty: Difficulty.Easy, scale: 0.5, growth: 0.9 },
  { difficulty: Difficulty.Medium, scale: 0.75, growth: 0.95 },
  { difficulty: Difficulty.Hard, scale: 1, growth: 1 },
  { difficulty: Difficulty.Impossible, scale: 1.25, growth: 1.05 },
];

async function duel(difficulty: Difficulty, quickPlay = true) {
  const game = await setup(
    "plains",
    {
      difficulty,
      customAllianceDuration: 0,
      disabledUnits: Object.values(UnitType),
    },
    [],
    undefined,
    EngineConfig,
  );
  const config = game.config();
  config.quickPlay = quickPlay;
  const human = game.addPlayer(playerInfo("west", PlayerType.Human));
  const nation = game.addPlayer(playerInfo("east", PlayerType.Nation));
  human.conquer(game.ref(49, 50));
  nation.conquer(game.ref(50, 50));
  return { game, config, human, nation };
}

describe.each(classic)(
  "troop rules on $difficulty",
  ({ difficulty, scale, growth }) => {
    it("uses the same initial army, cap and recruitment on the worker and HUD", async () => {
      const { game, config, human, nation } = await duel(difficulty);
      expect(config.usesFlowV2()).toBe(true);
      expect(config.usesTroopFlow()).toBe(false);
      expect(config.gameConfig().difficulty).toBe(difficulty);
      expect(human.troops()).toBe(25_000);
      expect(nation.troops()).toBe(human.troops());
      const hud = new Config(config.gameConfig(), false);
      hud.quickPlay = true;
      // Quick play has its own cap and growth curve on both worker and HUD.
      const cap = 70_320; // One tile.
      for (const rules of [config, hud]) {
        for (const player of [human, nation]) {
          expect(rules.maxTroops(player)).toBe(cap);
          expect(rules.maxTroopsWithoutCities(player)).toBe(cap);
        }
      }
      for (const player of [human, nation])
        game.addExecution(new PlayerExecution(player));
      for (let tick = 0; tick < 30; tick++) game.executeNextTick();
      expect(human.troops()).toBeGreaterThan(25_000);
      expect(nation.troops()).toBe(human.troops());

      // A lost front can leave either side over cap. Both must settle identically.
      for (const troops of [0, 1, 25_000, cap - 1, cap, 1_000_000_000]) {
        human.setTroops(troops);
        nation.setTroops(troops);
        const expected = config.troopIncreaseRate(human);
        // Math.pow and the deterministic simulation pow differ by a few
        // ULPs for huge over-cap armies. Worker and HUD must agree exactly.
        const rate = Math.min(
          (18 + troops ** 0.84 / 22) * (1 - troops / cap),
          cap - troops,
        );
        expect(Math.abs(expected - rate)).toBeLessThan(
          1e-10 * Math.max(1, Math.abs(rate)),
        );
        expect(config.troopIncreaseRate(nation)).toBe(expected);
        expect(hud.troopIncreaseRate(human)).toBe(expected);
        expect(hud.troopIncreaseRate(nation)).toBe(expected);
      }
    });

    it("charges equal occupation costs, combat losses and time for either side", async () => {
      const { config } = await duel(difficulty);
      const reference = new EngineConfig(config.gameConfig(), false);
      for (const [terrain, cost] of [
        [TerrainType.Plains, 16],
        [TerrainType.Highland, 20],
        [TerrainType.Mountain, 24],
      ] as const) {
        expect(landOccupationCost(terrain)).toBe(cost);
        for (const attackTroops of [1, 25_000, 1_000_000_000]) {
          const input = {
            terrain,
            attackTroops,
            attacker: { type: PlayerType.Human, numTiles: 300_000 },
            defender: null,
            defenderHasDefensePost: false,
            falloutRatio: null,
            borderSize: 100,
          };
          const defender = {
            type: PlayerType.Human,
            numTiles: 300_000,
            troops: 25_000,
            isTraitor: false,
            isDisconnectedTeammate: false,
          };
          const neutral = reference.attackLogic(input);
          const combat = reference.attackLogic({ ...input, defender });
          expect(neutral.attackerTroopLoss).toBe(cost);
          const overwhelming = attackTroops === 1_000_000_000;
          const guarded = config.attackLogic({ ...input, defender });
          expect(guarded).toEqual({
            ...combat,
            attackerTroopLoss: overwhelming
              ? cost + cost * 5 * 0.25 * (0.0039 * (25_000 / 300_000))
              : combat.attackerTroopLoss,
            tickFraction: overwhelming
              ? expect.closeTo((combat.tickFraction * 0.4) / 0.82, 14)
              : combat.tickFraction,
          });
          for (const type of Object.values(PlayerType)) {
            const attacker = { ...input.attacker, type };
            expect(config.attackLogic({ ...input, attacker })).toEqual(neutral);
            expect(
              config.attackLogic({ ...input, attacker, defender }),
            ).toEqual(guarded);
            expect(
              config.attackLogic({ ...input, defender: { ...defender, type } }),
            ).toEqual(guarded);
            expect(
              config.attackLogic({
                ...input,
                attacker,
                defender: { ...defender, garrison: 0 },
              }).attackerTroopLoss,
            ).toBe(cost);
          }
        }
      }
    });

    it("protects both players up to the same spawn tick", async () => {
      const { game, human, nation } = await duel(difficulty);
      for (let tick = 0; tick < 50; tick++) {
        expect(human.canAttackPlayer(nation)).toBe(false);
        expect(nation.canAttackPlayer(human)).toBe(false);
        game.executeNextTick();
      }
      expect(human.canAttackPlayer(nation)).toBe(true);
      expect(nation.canAttackPlayer(human)).toBe(true);
    });

    it.each([
      { flowV2: false, troops: null },
      { flowV2: true, troops: null },
      { flowV2: true, troops: 25_000 },
    ])(
      "settles a real attack identically when the sides swap (FlowV2=$flowV2, troops=$troops)",
      async ({ flowV2, troops }) => {
        async function firstAdvance(attackWithAI: boolean) {
          const { game, config, human, nation } = await duel(difficulty);
          config.flowV2 = flowV2;
          game.forEachTile((tile) => {
            if (!game.hasOwner(tile))
              (game.x(tile) < 50 ? human : nation).conquer(tile);
          });
          const attacker = attackWithAI ? nation : human;
          const defender = attackWithAI ? human : nation;
          expect(attacker.numTilesOwned()).toBe(defender.numTilesOwned());
          expect(config.maxTroops(human)).toBeGreaterThan(102_000);
          expect(config.maxTroops(nation)).toBe(config.maxTroops(human));
          expect(config.troopIncreaseRate(nation)).toBe(
            config.troopIncreaseRate(human),
          );
          const start = attacker.numTilesOwned();
          for (let tick = 0; tick < 50; tick++) game.executeNextTick();
          game.addExecution(
            new AttackExecution(troops, attacker, defender.id()),
          );
          game.executeNextTick();
          if (flowV2) {
            // Committed troops remain in the displayed total; measure the
            // actual losses and the default allocation on the spatial ledger.
            const flow = game.flowV2!;
            const id = attacker.smallID();
            const [push] = flow.activePushes(id);
            const budget = troops ?? 5_000;
            expect(push.budgetInitial).toBe(budget);
            expect(flow.field.freeMass(id, push.sourceTile!)).toBeCloseTo(
              25_000 - budget,
              6,
            );
            for (let tick = 1; tick < 10; tick++) game.executeNextTick();
            const spent = 25_000 - flow.field.totalMass(id);
            expect(push.budgetRemaining).toBeCloseTo(budget - spent, 6);
            return {
              gained: attacker.numTilesOwned() - start,
              spent: Math.round(spent),
              lost: 25_000 - defender.troops(),
            };
          }
          expect(attacker.troops()).toBe(20_000);
          game.executeNextTick();
          return {
            gained: attacker.numTilesOwned() - start,
            spent: 5_000 - attacker.outgoingAttacks()[0].troops(),
            lost: 25_000 - defender.troops(),
          };
        }
        const human = await firstAdvance(false);
        // A 20% probe into an equally sized army is pinned in FlowV2.
        // An all-in push must actually advance on either side.
        if (flowV2 && troops === null) expect(human.gained).toBe(0);
        else expect(human.gained).toBeGreaterThan(0);
        expect(human.spent).toBeGreaterThan(0);
        expect(human.lost).toBeGreaterThan(0);
        expect(await firstAdvance(true)).toEqual(human);
      },
    );

    it("retains classic bonuses and immunity with otherwise identical settings", async () => {
      const { config, nation, human } = await duel(difficulty, false);
      expect(config.usesTroopFlow()).toBe(false);
      expect(human.troops()).toBe(25_000);
      expect(nation.troops()).toBe(25_000 * scale);
      expect(config.maxTroops(human)).toBe(102_000);
      expect(config.maxTroops(nation)).toBe(102_000 * scale);
      expect(config.maxTroopsWithoutCities(nation)).toBe(102_000 * scale);
      nation.setTroops(0);
      expect(config.troopIncreaseRate(nation)).toBe(10 * growth);
      expect(human.canAttackPlayer(nation)).toBe(false);
      expect(nation.canAttackPlayer(human)).toBe(true);
    });
  },
);

it("shares custom spawn protection and ignores infinite troops in quick play", async () => {
  const { config, human, nation } = await duel(Difficulty.Easy);
  const rules = new EngineConfig(
    { ...config.gameConfig(), infiniteTroops: true, spawnImmunityDuration: 70 },
    false,
  );
  expect(rules.startManpower(human.info())).toBe(1_000_000);
  expect(rules.maxTroops(human)).toBe(1_000_000_000);
  expect(rules.nationSpawnImmunityDuration()).toBe(50);
  rules.quickPlay = true;
  expect(rules.startManpower(human.info())).toBe(25_000);
  expect(rules.maxTroops(human)).toBe(rules.maxTroops(nation));
  expect(rules.nationSpawnImmunityDuration()).toBe(
    rules.spawnImmunityDuration(),
  );
});

it("never enables quick troop rules in multiplayer or ranked games", async () => {
  const { config } = await duel(Difficulty.Easy);
  for (const mode of [
    { gameType: GameType.Private },
    { gameType: GameType.Public },
    { gameType: GameType.Singleplayer, rankedType: RankedType.FreeForAll },
  ]) {
    const rules = new EngineConfig({ ...config.gameConfig(), ...mode }, false);
    rules.quickPlay = true;
    expect(rules.quickPlay).toBe(false);
    expect(rules.startManpower(playerInfo("ai", PlayerType.Nation))).toBe(
      12_500,
    );
  }
});
