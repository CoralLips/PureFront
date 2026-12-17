import {
  Difficulty,
  Nation,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { AttackExecution } from "@openfront/engine/execution/AttackExecution";
import { NationExecution } from "@openfront/engine/execution/NationExecution";
import { describe, expect, it } from "vitest";
import { playerInfo, setup } from "./util/Setup";
import { expectSnapshotRoundTrip } from "./util/Snapshot";
import { UseRealAttackLogic } from "./util/TestConfig";

const north = 14;
const south = 88;

// Keep open land on the AI's eastern edge. A nation without a compelling
// reason to defend would take that land instead of answering a human.
async function board(
  difficulty: Difficulty,
  { quick = true, active = true } = {},
) {
  const game = await setup(
    "plains",
    {
      difficulty,
      customAllianceDuration: 0,
      disabledUnits: Object.values(UnitType),
    },
    [],
    undefined,
    UseRealAttackLogic,
  );
  game.config().quickPlay = quick;
  const human = game.addPlayer(playerInfo("West", PlayerType.Human));
  const info = playerInfo("East", PlayerType.Nation);
  const nation = game.addPlayer(info);
  game.forEachTile((t) => {
    if (game.x(t) < 50) human.conquer(t);
    else if (game.x(t) < 95) nation.conquer(t);
  });
  // No recruitment or opening expansion while we approach a scheduled turn.
  human.setTroops(400_000);
  nation.setTroops(0);
  const ai = new NationExecution("quick-defense", new Nation(undefined, info));
  if (active) game.addExecution(ai);
  else ai.init(game); // Identical decision schedule, but an idle control army.
  function tick(n = 1) {
    for (let i = 0; i < n; i++) game.executeNextTick();
  }
  tick(3);
  const rate = ai["attackRate"];
  let wait = (ai["attackTick"] - game.ticks() + rate) % rate;
  if (wait < 24) wait += rate;
  tick(wait - 24);
  function invade(troops = 120_000, strength = 100, y = north) {
    game.addExecution(
      new AttackExecution(troops, human, nation.id(), null, true, {
        map: game.map(),
        tile: game.ref(85, y),
        strength,
      }),
    );
  }
  const peak = (y: number) => {
    let highest = 0;
    for (let row = y - 10; row <= y + 10; row++)
      for (let x = 50; x < 95; x++)
        highest = Math.max(
          highest,
          game.troopFlow!.density(nation, game.ref(x, row)),
        );
    return highest;
  };
  return { game, human, nation, ai, tick, invade, peak, rate };
}

describe("quick nation defense", () => {
  it.each([
    Difficulty.Easy,
    Difficulty.Medium,
    Difficulty.Hard,
    Difficulty.Impossible,
  ])(
    "chooses the exposed side of an idle defender only at high difficulty (%s)",
    async (difficulty) => {
      async function attack(rallyAt?: number) {
        const { game, human, nation, ai, tick } = await board(difficulty);
        const flow = game.troopFlow!;
        if (rallyAt !== undefined)
          flow.rally(human, game.ref(47, rallyAt), human.troops() * 0.8, 100);
        tick(20);
        nation.setTroops(1_000_000);
        expect(ai["attackBehavior"].sendAttack(human, true)).toBe(true);
        tick();
        const [push] = nation.outgoingAttacks();
        expect(push.target()).toBe(human);
        const spot = flow.visibleFront(push);
        return {
          troops: push.troops(),
          y: spot === undefined ? undefined : game.y(spot),
        };
      }
      const normal = await attack();
      const reinforcedNorth = await attack(north);
      const reinforcedSouth = await attack(south);
      expect(normal.y).toBeUndefined();
      expect(reinforcedNorth.troops).toBe(normal.troops);
      expect(reinforcedSouth.troops).toBe(normal.troops);
      if (
        difficulty === Difficulty.Hard ||
        difficulty === Difficulty.Impossible
      ) {
        expect(reinforcedNorth.y).toBeGreaterThan(50);
        expect(reinforcedSouth.y).toBeLessThan(50);
      } else {
        expect(reinforcedNorth.y).toBeUndefined();
        expect(reinforcedSouth.y).toBeUndefined();
      }
    },
  );

  it.each([
    [Difficulty.Easy, 65, 100],
    [Difficulty.Medium, 55, 70],
    [Difficulty.Hard, 45, 60],
    [Difficulty.Impossible, 30, 50],
  ] as const)(
    "waits for the usual %s turn and rallies on the invaded edge",
    async (difficulty, min, max) => {
      const { game, nation, human, tick, invade, peak, rate } =
        await board(difficulty);
      expect(rate).toBeGreaterThanOrEqual(min);
      expect(rate).toBeLessThan(max);
      tick(20);
      nation.setTroops(300_000);
      invade();
      tick(4);
      expect(human.outgoingAttacks()).toHaveLength(1);
      expect(nation.outgoingAttacks()).toHaveLength(0);
      expect(peak(north)).toBeCloseTo(peak(south), 5);
      const before = nation.troops();
      tick();
      expect(peak(north)).toBeGreaterThan(peak(south));
      const counter = nation.outgoingAttacks();
      if (difficulty === Difficulty.Easy || difficulty === Difficulty.Medium) {
        expect(counter).toHaveLength(0);
      } else {
        expect(counter).toHaveLength(1);
        expect(counter[0].target()).toBe(human);
        expect(counter[0].troops()).toBeLessThanOrEqual(before / 4);
        expect(
          game.y(game.troopFlow!.visibleFront(counter[0])!),
        ).toBeGreaterThan(60);
      }
      expect(nation.troops() + (counter[0]?.troops() ?? 0)).toBeLessThanOrEqual(
        before,
      );
      // Changing the human slider must not dissolve the nation's orders.
      human.outgoingAttacks()[0].orderRetreat();
      game.config().quickFocusStrength = 0;
      tick(5);
      expect(peak(north)).toBeGreaterThan(peak(south));
      if (counter.length) {
        expect(game.troopFlow!.visibleFront(counter[0])).toBeDefined();
        expect(
          [...nation.tiles()].some((t) => game.x(t) < 50 && game.y(t) > 60),
        ).toBe(true);
      }
      let total = 0;
      for (const t of nation.tiles())
        total += game.troopFlow!.density(nation, t);
      expect(total).toBeCloseTo(nation.troops(), 4);
    },
  );

  it("makes a real push slower and more expensive per tile than leaving the line idle", async () => {
    async function push(defend: boolean) {
      const { human, nation, tick, invade } = await board(Difficulty.Medium, {
        active: defend,
      });
      tick(20);
      nation.setTroops(300_000);
      invade();
      tick(4);
      const start = human.numTilesOwned();
      const attack = human.outgoingAttacks()[0];
      const troops = attack.troops();
      tick(15);
      const gain = human.numTilesOwned() - start;
      expect(gain).toBeGreaterThan(0);
      return { gain, cost: (troops - attack.troops()) / gain };
    }
    const idle = await push(false);
    const defended = await push(true);
    expect(defended.gain).toBeLessThan(idle.gain);
    expect(defended.cost).toBeGreaterThan(idle.cost);
  });

  it.each(["probe", "withdrawal", "full line", "classic"])(
    "keeps normal expansion for a %s",
    async (kind) => {
      const { nation, tick, invade, human } = await board(Difficulty.Hard, {
        quick: kind !== "classic",
      });
      tick(23);
      nation.setTroops(300_000);
      invade(
        kind === "probe" ? 1_000 : 120_000,
        kind === "full line" ? 0 : 100,
      );
      tick();
      expect(human.outgoingAttacks()).toHaveLength(1);
      if (kind === "withdrawal") human.outgoingAttacks()[0].orderRetreat();
      tick();
      expect(nation.outgoingAttacks()).toHaveLength(1);
      expect(nation.outgoingAttacks()[0].target().isPlayer()).toBe(false);
    },
  );

  it("does not send a flank when its reserves are exhausted", async () => {
    const { nation, tick, invade, peak } = await board(Difficulty.Impossible);
    tick(23);
    nation.setTroops(70_000);
    invade(120_000, 60, south);
    tick(3);
    expect(nation.outgoingAttacks()).toHaveLength(0);
    expect(peak(south)).toBeGreaterThan(peak(north));
  });

  it("defends the larger of two simultaneous pushes without opening a third front", async () => {
    const { nation, human, tick, invade, peak } = await board(Difficulty.Hard);
    tick(23);
    nation.setTroops(300_000);
    invade(140_000, 100, south);
    invade(65_000, 100, north);
    tick();
    expect(human.outgoingAttacks()).toHaveLength(2);
    tick();
    expect(nation.outgoingAttacks()).toHaveLength(0);
    expect(peak(south)).toBeGreaterThan(peak(north));
  });

  it.each([0, 1])(
    "does not redirect a lost contact across a channel (distant bridges %i)",
    async (start) => {
      const { game, nation, human, tick, invade } = await board(
        Difficulty.Hard,
      );
      tick(23);
      for (let x = start; x < 95; x++) {
        const t = game.ref(x, 16);
        (x < 50 ? human : nation).relinquish(t);
        game.setWater(t);
      }
      nation.setTroops(300_000);
      invade(60_000);
      tick();
      expect(human.outgoingAttacks()).toHaveLength(1);
      for (let y = 0; y < 16; y++) nation.relinquish(game.ref(50, y));
      tick();
      expect(nation.outgoingAttacks()).toHaveLength(1);
      expect(nation.outgoingAttacks()[0].target().isPlayer()).toBe(false);
    },
  );

  it("rallies behind a notch even when the exposed border cell falls on the decision tick", async () => {
    const { game, nation, human, tick, peak } = await board(Difficulty.Medium);
    tick(23);
    nation.setTroops(300_000);
    const tip = game.ref(50, north);
    human.conquer(game.ref(50, north - 1));
    human.conquer(game.ref(50, north + 1));
    game.addExecution(
      new AttackExecution(120_000, human, nation.id(), null, true, {
        map: game.map(),
        tile: tip,
        strength: 100,
      }),
    );
    tick();
    expect(game.owner(tip)).toBe(nation);
    tick();
    expect(game.owner(tip)).toBe(human);
    expect(peak(north)).toBeGreaterThan(peak(south));
  });

  it("avoids a reinforced flank and preserves the decision across a save", async () => {
    const { game, nation, human, tick, invade } = await board(
      Difficulty.Impossible,
    );
    const flow = game.troopFlow!;
    flow.rally(human, game.ref(49, 98), human.troops(), 100);
    tick(22);
    nation.setTroops(300_000);
    invade();
    tick(2);
    expect(flow.density(human, game.ref(49, 98))).toBeGreaterThan(
      human.troops() / human.numTilesOwned(),
    );
    await expectSnapshotRoundTrip(game, "plains", 2);
    const [counter] = nation.outgoingAttacks();
    expect(counter.target()).toBe(human);
    const y = game.y(flow.visibleFront(counter)!);
    expect(y).toBeGreaterThan(45);
    expect(y).toBeLessThan(85);
  });
});
