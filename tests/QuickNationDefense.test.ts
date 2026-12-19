import {
  Difficulty,
  Nation,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { AttackExecution } from "@openfront/engine/execution/AttackExecution";
import { NationExecution } from "@openfront/engine/execution/NationExecution";
import { RetreatExecution } from "@openfront/engine/execution/RetreatExecution";
import type { GameImpl, GameState } from "@openfront/engine/game/GameImpl";
import { snapshotGameData } from "@openfront/engine/snapshot/GameSnapshot";
import { describe, expect, it } from "vitest";
import { QuickTroopFlowConfig } from "./util/QuickBoard";
import { playerInfo, setup } from "./util/Setup";
import { expectSnapshotRoundTrip, roundTrip } from "./util/Snapshot";
import { UseRealAttackLogic } from "./util/TestConfig";

const north = 14;
const south = 88;

// Keep open land on the AI's eastern edge. A nation without a compelling
// reason to defend would take that land instead of answering a human.
async function board(
  difficulty: Difficulty,
  {
    quick = true,
    active = true,
    flowV2 = false,
    river = -1,
    gameID = "quick-defense",
    nationID = "East",
  } = {},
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
    flowV2 ? UseRealAttackLogic : QuickTroopFlowConfig,
  );
  game.config().quickPlay = quick;
  const human = game.addPlayer(playerInfo("West", PlayerType.Human));
  const info = playerInfo(nationID, PlayerType.Nation);
  const nation = game.addPlayer(info);
  game.forEachTile((t) => {
    if (game.y(t) === river) game.setWater(t);
    else if (game.x(t) < 50) human.conquer(t);
    else if (game.x(t) < 95) nation.conquer(t);
  });
  // No recruitment or opening expansion while we approach a scheduled turn.
  human.setTroops(400_000);
  nation.setTroops(0);
  const ai = new NationExecution(gameID, new Nation(undefined, info));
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

describe("FlowV2 scheduled nation defense", () => {
  it.each([
    [Difficulty.Easy, false],
    [Difficulty.Medium, false],
    [Difficulty.Hard, true],
    [Difficulty.Impossible, true],
  ] as const)(
    "%s waits for its turn, holds the north and flanks only with spare troops",
    async (difficulty, flanks) => {
      const { game, nation, human, tick, invade } = await board(difficulty, {
        flowV2: true,
      });
      const flow = game.flowV2!;
      const id = nation.smallID();
      tick(20);
      nation.setTroops(300_000);
      invade();
      tick(4);
      expect(nation.incomingAttacks()).toHaveLength(0);
      expect(flow.incomingPressure(nation)).toHaveLength(1);
      expect(flow.activeHolds(id)).toHaveLength(0);
      expect(flow.activePushes(id)).toHaveLength(0);
      tick();
      const [hold] = flow.activeHolds(id);
      expect(game.y(hold.anchorTile)).toBeLessThan(35);
      expect(hold.reserve).toBeGreaterThan(0);
      const pushes = flow.activePushes(id);
      expect(pushes).toHaveLength(flanks ? 1 : 0);
      if (flanks) {
        const [push] = pushes;
        expect(push.targetID).toBe(human.smallID());
        expect(game.y(push.aimTile!)).toBeGreaterThan(60);
        // Smaller than the 20% peacetime minimum. This is a retaliation.
        expect(push.budgetInitial).toBeLessThan(human.troops() * 0.2);
        expect(push.budgetInitial).toBe(Math.floor(nation.troops() / 4));
      }
      tick(8);
      expect(flow.defenseAt(hold.anchorTile)).toBeGreaterThan(
        flow.defenseAt(game.ref(55, south)),
      );
      if (flanks)
        expect(
          [...nation.tiles()].some((t) => game.x(t) < 50 && game.y(t) > 60),
        ).toBe(true);
      expect(flow.field.computeExactMassByPlayer().get(id)).toBeCloseTo(
        flow.field.totalMass(id),
        5,
      );
    },
  );

  it("holds the main attack without opening a third front in the wilderness", async () => {
    const { game, nation, tick, invade } = await board(Difficulty.Hard, {
      flowV2: true,
    });
    tick(23);
    nation.setTroops(300_000);
    invade(140_000, 100, south);
    invade(65_000, 100, north);
    tick(2);
    const flow = game.flowV2!;
    expect(flow.incomingPressure(nation)).toHaveLength(2);
    const holds = flow.activeHolds(nation.smallID());
    expect(holds).toHaveLength(1);
    expect(game.y(holds[0].anchorTile)).toBeGreaterThan(65);
    expect(flow.activePushes(nation.smallID())).toHaveLength(0);
  });

  it("does not send a flank from depleted reserves", async () => {
    const { game, nation, tick, invade } = await board(Difficulty.Impossible, {
      flowV2: true,
    });
    tick(23);
    nation.setTroops(70_000);
    invade();
    tick(2);
    expect(game.flowV2!.activeHolds(nation.smallID())).toHaveLength(1);
    expect(game.flowV2!.activePushes(nation.smallID())).toHaveLength(0);
  });

  it("lets an Expander keep expanding against a minor probe", async () => {
    const { game, nation, tick, invade } = await board(Difficulty.Hard, {
      flowV2: true,
    });
    tick(23);
    nation.setTroops(300_000);
    invade(18_000);
    tick(2);
    const flow = game.flowV2!;
    expect(flow.incomingPressure(nation)).toHaveLength(1);
    expect(flow.activeHolds(nation.smallID())).toHaveLength(0);
    const [push] = flow.activePushes(nation.smallID());
    expect(push.targetID).toBe(0);
    expect(push.aimTile).toBeUndefined();
  });

  it.each([
    [48, 230_000],
    [70, 270_000],
  ])(
    "leaves the full defense budget on the invaded bank before flanking (river %i)",
    async (river, troops) => {
      const { game, nation, tick, invade } = await board(
        Difficulty.Impossible,
        {
          flowV2: true,
          river,
        },
      );
      tick(23);
      nation.setTroops(300_000);
      invade(troops, 100, 1);
      tick(2);
      const flow = game.flowV2!;
      const id = nation.smallID();
      const [attack] = flow.incomingPressure(nation);
      const [hold] = flow.activeHolds(id);
      const [flank] = flow.activePushes(id);
      if (river === 70)
        expect(attack.remaining).toBeGreaterThan(nation.troops() / 2);
      expect(game.y(flank.aimTile!)).toBeLessThan(river);
      expect(flank.budgetInitial).toBeLessThan(nation.troops() / 4);
      const left = flow.field.freeMass(id, hold.anchorTile) + hold.reserve;
      expect(left).toBeGreaterThanOrEqual(attack.remaining);
      expect(left).toBeLessThan(attack.remaining + 1);
    },
  );

  it.each(["withdrawn", "cut", "depleted"])(
    "keeps a Counter's north anchor past rally expiry and rechecks before replying (%s)",
    async (outcome) => {
      const { game, nation, human, tick, invade, rate } = await board(
        Difficulty.Hard,
        { flowV2: true, gameID: "tactics-0" },
      );
      const flow = game.flowV2!;
      const id = nation.smallID();
      tick(23);
      nation.setTroops(300_000);
      invade(18_000);
      tick(2);
      const [hold] = flow.activeHolds(id);
      expect(rate).toBeGreaterThan(hold.holdTicks);
      expect(game.y(hold.anchorTile)).toBeLessThan(35);
      expect(flow.activePushes(id)).toHaveLength(0);
      const [order] = flow.pushOrders(human);
      game.addExecution(new RetreatExecution(human, order.id));
      if (outcome === "cut") {
        for (let y = 0; y < 35; y++) {
          const tile = game.ref(49, y);
          human.relinquish(tile);
          game.setWater(tile);
        }
      }
      tick(rate - 1);
      expect(flow.incomingPressure(nation)).toHaveLength(0);
      expect(flow.activeHolds(id)).toHaveLength(0);
      expect(flow.activePushes(id)).toHaveLength(0);
      if (outcome === "depleted") nation.setTroops(70_000);
      const saved =
        outcome === "withdrawn" ? await roundTrip(game, "plains") : null;
      tick();
      const [push] = flow.activePushes(id);
      if (saved) {
        expect(push.targetID).toBe(human.smallID());
        expect(game.y(push.aimTile!)).toBeLessThan(35);
        expect(push.budgetInitial).toBe(Math.floor(order.remaining));
        saved.restored.executeNextTick();
        const [resumed] = saved.restored.flowV2!.activePushes(id);
        expect(resumed.aimTile).toBe(push.aimTile);
        expect(resumed.budgetInitial).toBe(push.budgetInitial);
      } else {
        expect(push?.targetID).not.toBe(human.smallID());
      }
    },
  );

  it.each([false, true])(
    "keeps a Breaker on the breach after a focused flank (detached bank %s)",
    async (split) => {
      const { game, nation, human, tick, invade, rate } = await board(
        Difficulty.Hard,
        { flowV2: true, gameID: "quick-one" },
      );
      // An advance through the narrow enemy strip would be closer to the
      // disconnected western army than to the current launch position.
      if (split) {
        for (let y = 0; y < 100; y++)
          for (let x = 0; x < 45; x++) nation.conquer(game.ref(x, y));
      }
      tick(23);
      nation.setTroops(300_000);
      invade(65_000);
      tick(2);
      const flow = game.flowV2!;
      const id = nation.smallID();
      const [first] = flow.activePushes(id);
      expect(first.focus).toBe(1);
      expect(game.y(first.aimTile!)).toBeGreaterThan(60);
      game.addExecution(
        new RetreatExecution(human, flow.pushOrders(human)[0].id),
      );
      tick(rate - 1);
      const before = flow.armyBreakdown(nation).attacking;
      expect(before).toBeGreaterThan(0);
      if (split) nation.setTroops(500_000);
      tick();
      expect(flow.armyBreakdown(nation).attacking).toBeGreaterThan(before);
      for (const push of flow.activePushes(id)) {
        expect(push.targetID).toBe(human.smallID());
        expect(game.y(push.aimTile!)).toBeGreaterThan(60);
        if (split) expect(game.x(push.sourceTile!)).toBeGreaterThan(44);
      }
    },
  );

  it("does not treat an unsaved live push as an enemy withdrawal on load", async () => {
    const { game, nation, human, tick, invade, rate } = await board(
      Difficulty.Hard,
      { flowV2: true, gameID: "tactics-0" },
    );
    tick(23);
    nation.setTroops(300_000);
    invade(18_000);
    tick(2);
    expect(game.flowV2!.activeHolds(nation.smallID())).toHaveLength(1);
    expect(game.flowV2!.incomingPressure(nation)).toHaveLength(1);
    const { restored } = await roundTrip(game, "plains");
    for (let i = 0; i < rate; i++) restored.executeNextTick();
    expect(
      restored.flowV2!.activePushes(nation.smallID()).map((p) => p.targetID),
    ).not.toContain(human.smallID());
  });

  it.each([false, true])(
    "never projects a northern defense across a river (lost contact %s)",
    async (cut) => {
      const river = 16;
      const { game, nation, tick, invade } = await board(Difficulty.Hard, {
        flowV2: true,
        river,
      });
      tick(23);
      nation.setTroops(300_000);
      invade(280_000);
      tick();
      const flow = game.flowV2!;
      expect(flow.incomingPressure(nation)).toHaveLength(1);
      if (cut) {
        for (let y = 0; y < river; y++)
          for (let x = 50; x < 55; x++) {
            const t = game.ref(x, y);
            if (game.owner(t) === nation) nation.relinquish(t);
          }
      }
      tick();
      const holds = flow.activeHolds(nation.smallID());
      if (cut) {
        expect(flow.incomingPressure(nation)).toHaveLength(0);
        expect(holds).toHaveLength(0);
      } else {
        expect(holds).toHaveLength(1);
        expect([...holds[0].tiles].every((t) => game.y(t) < river)).toBe(true);
        expect(flow.activePushes(nation.smallID())).toHaveLength(0);
      }
    },
  );

  it.each([
    Difficulty.Easy,
    Difficulty.Medium,
    Difficulty.Hard,
    Difficulty.Impossible,
  ])(
    "%s preserves more of its starting land than an idle defender",
    async (difficulty) => {
      async function lost(active: boolean) {
        const { game, nation, tick, invade } = await board(difficulty, {
          flowV2: true,
          active,
        });
        tick(23);
        nation.setTroops(300_000);
        const start = [...nation.tiles()];
        invade();
        tick(20);
        // A successful counter on the far flank must not hide a failed defense.
        return {
          original: start.filter((t) => game.owner(t) !== nation).length,
          net: start.length - nation.numTilesOwned(),
        };
      }
      const idle = await lost(false);
      const defended = await lost(true);
      expect(idle.original).toBeGreaterThan(0);
      expect(defended.original).toBeLessThan(idle.original * 0.85);
      expect(defended.net).toBeLessThan(idle.net * 0.8);
    },
  );
});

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

type Battlefield = Awaited<ReturnType<typeof board>>;

function latestOrder({ game }: Battlefield) {
  const state = snapshotGameData(game).game.d as GameState;
  const fronts = state.troopFlow!.fronts;
  const [, { aim, strength }] = fronts[fronts.length - 1];
  return { y: aim === undefined ? undefined : game.y(aim), strength };
}

const personalities = [
  ["quick-defense", "Expander"],
  ["quick-one", "Breaker"],
  ["tactics-0", "Counter"],
] as const;

describe("quick nation tactics", () => {
  it("assigns by match and player independently of difficulty, turns and shared RNG use", async () => {
    for (const [gameID, tactic] of personalities) {
      for (const level of [Difficulty.Easy, Difficulty.Impossible]) {
        const { ai } = await board(level, { gameID });
        const random = ai["random"];
        const before = random.getState();
        expect(ai["attackBehavior"].quickTactic).toBe(tactic);
        expect(random.getState()).toEqual(before);
        random.next();
        expect(ai["attackBehavior"].quickTactic).toBe(tactic);
      }
    }
    const other = await board(Difficulty.Hard, { nationID: "South" });
    expect(other.ai["attackBehavior"].quickTactic).toBe("Breaker");
  });

  it.each(personalities)(
    "takes a distinct decision on the same invaded board and replays it (%s, %s)",
    async (gameID, tactic) => {
      const b = await board(Difficulty.Hard, { gameID });
      const { game, nation, human, tick, invade, peak } = b;
      tick(23);
      nation.setTroops(300_000);
      invade();
      tick();
      expect(nation.outgoingAttacks()).toHaveLength(0);
      const restored = await expectSnapshotRoundTrip(game, "plains", 1);
      const savedAI = (restored as GameImpl)
        .executions()
        .find((e): e is NationExecution => e instanceof NationExecution);
      expect(savedAI!["attackBehavior"].quickTactic).toBe(tactic);
      expect(peak(north)).toBeGreaterThan(peak(south));
      if (tactic === "Counter") {
        expect(nation.outgoingAttacks()).toHaveLength(0);
      } else {
        expect(nation.outgoingAttacks()).toHaveLength(1);
        expect(nation.outgoingAttacks()[0].target()).toBe(human);
        const flank = latestOrder(b);
        expect(flank.y).toBeGreaterThan(60);
        expect(flank.strength).toBe(tactic === "Breaker" ? 100 : 50);
      }
    },
  );

  it.each(["withdrawn", "spent"])(
    "rallies against a small incursion, then retakes that edge when it is %s",
    async (outcome) => {
      const b = await board(Difficulty.Hard, { gameID: "tactics-0" });
      const { game, nation, human, tick, invade, peak, rate } = b;
      tick(23);
      nation.setTroops(300_000);
      invade(18_000);
      tick(2);
      expect(peak(north)).toBeGreaterThan(peak(south));
      expect(nation.outgoingAttacks()).toHaveLength(0);
      if (outcome === "withdrawn") {
        human.outgoingAttacks()[0].orderRetreat();
        await expectSnapshotRoundTrip(game, "plains", rate);
      } else {
        // Stop on the first reply after exhaustion. The attack and AI
        // can both act on the same tick, including after a reload.
        for (let i = 0; i < 4 && !nation.outgoingAttacks().length; i++) {
          await expectSnapshotRoundTrip(game, "plains", rate);
        }
        expect(human.outgoingAttacks()).toHaveLength(0);
      }
      expect(nation.outgoingAttacks()).toHaveLength(1);
      expect(nation.outgoingAttacks()[0].target()).toBe(human);
      expect(latestOrder(b).y).toBeLessThan(40);
    },
  );

  it("opens on the thin flank and keeps pressure on the live breach", async () => {
    const b = await board(Difficulty.Hard, { gameID: "quick-one" });
    const { game, nation, human, tick, ai } = b;
    const flow = game.troopFlow!;
    flow.rally(human, game.ref(47, north), human.troops() * 0.8, 100);
    tick(20);
    nation.setTroops(1_000_000);
    expect(ai["attackBehavior"].sendAttack(human, true)).toBe(true);
    tick();
    const first = latestOrder(b);
    expect(first.y).toBeGreaterThan(50);
    expect(first.strength).toBeGreaterThanOrEqual(75);
    // New reserves are available at the next decision. The east still
    // offers free land, but a Breaker keeps pushing the southern breach.
    nation.setTroops(1_000_000);
    await expectSnapshotRoundTrip(game, "plains", 4);
    expect(nation.outgoingAttacks().length).toBeGreaterThan(0);
    for (const order of nation.outgoingAttacks())
      expect(order.target()).toBe(human);
    expect(nation.troops()).toBeLessThan(1_000_000);
    const continued = latestOrder(b);
    expect(continued.y).toBeGreaterThan(50);
    expect(continued.strength).toBeGreaterThanOrEqual(75);
  });

  it("does not keep a Breaker on a withdrawn attack", async () => {
    const b = await board(Difficulty.Hard, { gameID: "quick-one" });
    const { nation, human, tick, ai } = b;
    tick(23);
    nation.setTroops(1_000_000);
    expect(ai["attackBehavior"].sendAttack(human, true)).toBe(true);
    tick();
    expect(latestOrder(b).strength).toBeGreaterThanOrEqual(75);
    // Retreat takes two steps. Pending withdrawal stays in the attack list,
    // but must not attract reinforcements while the execution winds down.
    const [withdrawn] = nation.outgoingAttacks();
    const committed = withdrawn.troops();
    withdrawn.orderRetreat();
    nation.setTroops(1_000_000);
    tick();
    expect(withdrawn.troops()).toBe(committed);
    const active = nation.outgoingAttacks().filter((a) => a !== withdrawn);
    expect(active).toHaveLength(1);
    expect(active[0].target().isPlayer()).toBe(false);
  });

  it("keeps expanding across open land in response to a minor probe", async () => {
    const { nation, tick, invade } = await board(Difficulty.Hard);
    tick(23);
    nation.setTroops(300_000);
    invade(18_000);
    tick(2);
    expect(nation.outgoingAttacks()).toHaveLength(1);
    expect(nation.outgoingAttacks()[0].target().isPlayer()).toBe(false);
  });
});
