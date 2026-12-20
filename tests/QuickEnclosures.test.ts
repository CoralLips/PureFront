import { PlayerType, UnitType } from "@openfront/engine-api/game/GameTypes";
import { GameUpdateType } from "@openfront/engine-api/game/GameUpdates";
import { EngineConfig } from "@openfront/engine/configuration/EngineConfig";
import { AttackExecution } from "@openfront/engine/execution/AttackExecution";
import { WinCheckExecution } from "@openfront/engine/execution/WinCheckExecution";
import type { Game, Player } from "@openfront/engine/game/Game";
import { describe, expect, it, vi } from "vitest";
import { QuickTroopFlowConfig } from "./util/QuickBoard";
import { playerInfo, setup } from "./util/Setup";

async function board(quickPlay = true) {
  const game = await setup("plains");
  game.config().quickPlay = quickPlay;
  const player = game.addPlayer(playerInfo("A", PlayerType.Human));
  const rival = game.addPlayer(playerInfo("B", PlayerType.Nation));
  const ref = (x: number, y: number) => game.ref(x, y);
  return { game, player, rival, ref };
}

function ring(
  game: Game,
  player: Player,
  x = 20,
  y = 20,
  width = 7,
  height = width,
) {
  const gap = game.ref(x + 1, y);
  for (let i = 0; i < width; i++) {
    for (let j = 0; j < height; j++) {
      if (i && j && i !== width - 1 && j !== height - 1) continue;
      const tile = game.ref(x + i, y + j);
      if (tile !== gap) player.conquer(tile);
    }
  }
  return gap;
}

// A pocket with a neutral gate and open ground outside it. Run
// actual focused attacks, including dispatch, merging and front movement.
async function siege(enemy: boolean, width = 10, height = 10) {
  const game = await setup(
    "plains",
    { customAllianceDuration: 0, disabledUnits: Object.values(UnitType) },
    [],
    undefined,
    QuickTroopFlowConfig,
  );
  game.config().quickPlay = true;
  const player = game.addPlayer(playerInfo("A", PlayerType.Human));
  const rival = game.addPlayer(playerInfo("B", PlayerType.Nation));
  const gate = ring(game, player, 20, 20, width + 2, height + 2);
  if (enemy)
    for (let x = 21; x <= 20 + width; x++)
      for (let y = 21; y <= 20 + height; y++) rival.conquer(game.ref(x, y));
  player.setTroops(10_000);
  rival.setTroops(10_000);
  function order(tile: number, troops: number, strength = 100) {
    game.addExecution(
      new AttackExecution(troops, player, game.owner(tile).id(), null, true, {
        map: game.map(),
        tile,
        strength,
      }),
    );
  }
  const center = game.ref(
    20 + Math.ceil(width / 2),
    20 + Math.ceil(height / 2),
  );
  return { game, player, rival, gate, center, order };
}

// The last cell changes hands in the same stage of the tick as a normal order.
function act(game: Game, change: () => void) {
  game.addExecution({
    init: change,
    activeDuringSpawnPhase: () => false,
    isActive: () => false,
    tick: () => {},
    snapshot: () => {
      throw new Error("test only");
    },
  });
  return game.executeNextTick();
}

describe("quick land enclosures", () => {
  it.each([true, false])(
    "pays the exact price before a fast order can spill outside the ring (enemy: %s)",
    async (enemy) => {
      const { game, player, gate, center, order } = await siege(enemy);
      order(gate, 1616);
      game.executeNextTick();
      const updates = game.executeNextTick();
      expect(game.owner(gate)).toBe(player);
      expect(game.ownerID(center)).toBe(player.smallID());
      expect(player.numTilesOwned()).toBe(144);
      expect(player.troops()).toBe(10_000 - 1616);
      expect(updates[GameUpdateType.QuickOccupation]).toMatchObject([
        { tiles: 101, spent: 1616 },
      ]);
      expect(updates[GameUpdateType.QuickEnclosure]).toMatchObject([
        { tiles: 100 },
      ]);
    },
  );

  it.each([true, false])(
    "reports an exhausted closer and settles a new interior order exactly once (enemy: %s)",
    async (enemy) => {
      const { game, player, rival, gate, center, order } = await siege(enemy);
      order(gate, 16);
      game.executeNextTick();
      const failed = game.executeNextTick();
      expect(game.owner(gate)).toBe(player);
      expect(game.ownerID(center)).toBe(enemy ? rival.smallID() : 0);
      expect(player.troops()).toBe(9984);
      expect(failed[GameUpdateType.QuickEnclosure]).toEqual([]);
      expect(failed[GameUpdateType.QuickEnclosureShortfall]).toMatchObject([
        { playerID: player.id(), tiles: 100, cost: 1600, missing: 1600 },
      ]);
      order(center, 1600);
      order(center, 1600);
      const retry = game.executeNextTick();
      expect(game.ownerID(center)).toBe(player.smallID());
      expect(player.troops()).toBe(10_000 - 1616);
      expect(retry[GameUpdateType.QuickEnclosure]).toMatchObject([
        { tiles: 100 },
      ]);
      expect(retry[GameUpdateType.QuickOccupation]).toMatchObject([
        { tiles: 100, spent: 1600 },
      ]);
      expect(player.outgoingAttacks()).toHaveLength(0);
      const next = game.executeNextTick();
      expect(next[GameUpdateType.QuickEnclosure]).toEqual([]);
      expect(next[GameUpdateType.QuickOccupation]).toEqual([]);
      expect(player.outgoingAttacks()).toHaveLength(0);
      expect(player.troops()).toBe(10_000 - 1616);
    },
  );

  it.each([false, true])(
    "checks an enemy-held neck during live combat, not just a neutral gate (coast: %s)",
    async (coast) => {
      const { game, player, rival, gate, center, order } = await siege(true);
      rival.conquer(gate);
      // The enemy mainland remains accessible through the neck until it falls.
      for (let x = 20; x < 30; x++)
        for (let y = 4; y < 20; y++) rival.conquer(game.ref(x, y));
      if (coast) {
        const water = game.ref(29, 29);
        rival.relinquish(water);
        game.setWater(water);
      }
      order(gate, 5_000);
      const initial = game.executeNextTick();
      expect(initial[GameUpdateType.QuickEnclosure]).toHaveLength(0);
      const updates = game.executeNextTick();
      expect(game.ownerID(gate)).toBe(player.smallID());
      expect(game.ownerID(center)).toBe((coast ? rival : player).smallID());
      expect(rival.isAlive()).toBe(true);
      const messages = updates[GameUpdateType.QuickEnclosure];
      if (coast) expect(messages).toHaveLength(0);
      else {
        expect(messages).toMatchObject([{ tiles: 100 }]);
        const [paid] = updates[GameUpdateType.QuickOccupation];
        expect(paid.spent).toBeGreaterThan(100 * 16);
        expect(
          player.troops() +
            player.outgoingAttacks().reduce((sum, a) => sum + a.troops(), 0),
        ).toBeCloseTo(10_000 - paid.spent, 4);
      }
    },
  );

  it("pays from the merged field army and returns only the excess", async () => {
    const { game, player, gate, center, order } = await siege(true);
    player.conquer(gate);
    order(center, 1599);
    order(center, 101);
    const updates = game.executeNextTick();
    expect(updates[GameUpdateType.QuickEnclosureShortfall]).toEqual([]);
    expect(game.ownerID(center)).toBe(player.smallID());
    expect(updates[GameUpdateType.QuickOccupation]).toMatchObject([
      { tiles: 100, spent: 1600 },
    ]);
    expect(player.outgoingAttacks()).toHaveLength(0);
    expect(player.troops()).toBe(8400);
    game.executeNextTick();
    expect(player.troops()).toBe(8400);
  });

  it("reports the last gap once after two underfunded clicks in one tick", async () => {
    const { game, player, gate, center, order } = await siege(true);
    player.conquer(gate);
    order(center, 1000);
    order(center, 300);
    const updates = game.executeNextTick();
    expect(updates[GameUpdateType.QuickEnclosureShortfall]).toMatchObject([
      { tiles: 100, cost: 1600, missing: 300 },
    ]);
    expect(player.troops()).toBe(8700);
  });

  it("reports only the difference and never debits home troops on failure", async () => {
    const { game, player, rival, gate, center, order } = await siege(true);
    player.conquer(gate);
    order(center, 1599);
    const failed = game.executeNextTick();
    expect(failed[GameUpdateType.QuickEnclosureShortfall]).toMatchObject([
      { playerID: player.id(), tiles: 100, cost: 1600, missing: 1 },
    ]);
    expect(failed[GameUpdateType.QuickOccupation]).toEqual([]);
    expect(game.ownerID(center)).toBe(rival.smallID());
    expect(player.troops()).toBe(8401);
    expect(player.outgoingAttacks()[0].troops()).toBe(1599);
    expect(rival.troops()).toBe(10_000);
    // Ordinary combat against that same pocket is still allowed.
    const price = vi.spyOn(game.troopFlow!, "payForEnclosure");
    for (let i = 0; i < 25 && player.outgoingAttacks().length; i++) {
      const next = game.executeNextTick();
      expect(next[GameUpdateType.QuickEnclosureShortfall]).toEqual([]);
      expect(next[GameUpdateType.QuickEnclosure]).toEqual([]);
    }
    expect(price).not.toHaveBeenCalled();
    expect(player.outgoingAttacks()).toHaveLength(0);
  });

  it.each(["water", "opening", "protected", "remote"] as const)(
    "rechecks a clicked pocket before paying or showing a shortfall (%s)",
    async (reason) => {
      for (const budget of [80, 1600]) {
        const { game, player, rival, gate, center, order } = await siege(false);
        player.conquer(gate);
        if (reason === "water") game.setWater(game.ref(23, 23));
        if (reason === "opening") player.relinquish(game.ref(28, 31));
        if (reason === "protected") {
          rival.conquer(game.ref(23, 23));
          vi.spyOn(player, "canAttackPlayer").mockReturnValue(false);
        }
        if (reason === "remote") {
          // The click is surrounded by wilderness. The only contact with
          // this enemy is on a different, disconnected piece of land.
          rival.conquer(center);
          player.conquer(game.ref(80, 80));
          rival.conquer(game.ref(81, 80));
          player.setTroops(200_000);
        }
        order(center, budget, 0);
        const updates = game.executeNextTick();
        expect(player.outgoingAttacks()[0].troops()).toBe(budget);
        expect(updates[GameUpdateType.QuickEnclosureShortfall]).toEqual([]);
        expect(updates[GameUpdateType.QuickEnclosure]).toEqual([]);
        expect(updates[GameUpdateType.QuickOccupation]).toEqual([]);
        expect(game.ownerID(center)).not.toBe(player.smallID());
      }
    },
  );

  it.each([0, 319, 320])(
    "charges a 20-cell strip consistently at the gate and on retry (retry %i)",
    async (retry) => {
      const { game, player, rival, gate, center, order } = await siege(
        true,
        1,
        20,
      );
      player.setTroops(100_000);
      rival.setTroops(100_000);
      order(gate, retry ? 16 : 336);
      game.executeNextTick();
      let updates = game.executeNextTick();
      expect(game.ownerID(gate)).toBe(player.smallID());
      if (retry) {
        expect(updates[GameUpdateType.QuickEnclosureShortfall]).toMatchObject([
          { tiles: 20, cost: 320, missing: 320 },
        ]);
        order(center, retry);
        updates = game.executeNextTick();
      }
      if (retry === 319) {
        expect(updates[GameUpdateType.QuickEnclosureShortfall]).toMatchObject([
          { tiles: 20, cost: 320, missing: 1 },
        ]);
        expect(updates[GameUpdateType.QuickOccupation]).toEqual([]);
        expect(rival.numTilesOwned()).toBe(20);
      } else {
        expect(updates[GameUpdateType.QuickEnclosure]).toMatchObject([
          { tiles: 20 },
        ]);
        expect(updates[GameUpdateType.QuickOccupation]).toMatchObject([
          { tiles: retry ? 20 : 21, spent: retry ? 320 : 336 },
        ]);
        expect(player.troops()).toBe(100_000 - 336);
        expect(rival.isAlive()).toBe(false);
      }
    },
  );

  it.each([0, 20, 100])(
    "only lets a full-line army fund a separate neutral pocket (focus %i)",
    async (strength) => {
      const { game, player, center, order } = await siege(false);
      // Both clicks point south from the top wall. The larger attack is
      // actually at y=39, nine rows beyond the pocket on the same mainland.
      for (let x = 0; x < 60; x++)
        for (let y = 0; y < 40; y++) {
          if (x >= 21 && x <= 30 && y >= 21 && y <= 30) continue;
          const t = game.ref(x, y);
          if (!game.hasOwner(t)) player.conquer(t);
        }
      order(game.ref(25, 75), 5000, strength);
      order(game.ref(25, 22), 1, strength);
      const updates = game.executeNextTick();
      const [main] = player.outgoingAttacks();
      expect(main.troops()).toBe(strength ? 5001 : 3401);
      expect(game.hasOwner(center)).toBe(!strength);
      expect(updates[GameUpdateType.QuickEnclosureShortfall]).toEqual([]);
      expect(updates[GameUpdateType.QuickEnclosure]).toHaveLength(
        strength ? 0 : 1,
      );
    },
  );

  it.each([80, 500])(
    "never treats a small queued contact line as a pocket (budget %i)",
    async (budget) => {
      const { game, player, gate, order } = await siege(false);
      player.conquer(gate);
      // A U-shaped, 19-tile remnant, every tile on this order's border.
      for (let x = 21; x <= 30; x++)
        for (let y = 21; y <= 30; y++)
          if (y > 23 || x > 29 || (y === 22 && x !== 29))
            player.conquer(game.ref(x, y));
      order(game.ref(24, 21), budget);
      const updates = game.executeNextTick();
      expect(player.outgoingAttacks()[0].troops()).toBe(budget);
      expect(updates[GameUpdateType.QuickEnclosureShortfall]).toEqual([]);
      expect(updates[GameUpdateType.QuickOccupation]).toEqual([]);
      expect(player.numTilesOwned()).toBe(144 - 19);
    },
  );

  it.each([1, 8, 20])(
    "settles a one-tile-wide neutral pocket at the actual closing step (length %i)",
    async (length) => {
      const { game, player, gate, center, order } = await siege(
        false,
        1,
        length,
      );
      const budget = (length + 1) * 16;
      order(gate, budget);
      game.executeNextTick();
      const updates = game.executeNextTick();
      expect(game.ownerID(gate)).toBe(player.smallID());
      expect(game.ownerID(center)).toBe(player.smallID());
      expect(player.troops()).toBe(10_000 - budget);
      expect(updates[GameUpdateType.QuickOccupation]).toMatchObject([
        { tiles: length + 1, spent: budget },
      ]);
      expect(updates[GameUpdateType.QuickEnclosure]).toMatchObject([
        { tiles: length },
      ]);
    },
  );

  it("accepts a direct payment for a sealed 20-cell neutral strip", async () => {
    const { game, player, gate, center, order } = await siege(false, 1, 20);
    player.conquer(gate);
    order(center, 320);
    const updates = game.executeNextTick();
    expect(updates[GameUpdateType.QuickOccupation]).toMatchObject([
      { tiles: 20, spent: 320 },
    ]);
    expect(player.troops()).toBe(9680);
    expect(game.ownerID(center)).toBe(player.smallID());
    expect(player.outgoingAttacks()).toHaveLength(0);
  });

  it("does not announce a small underfunded gap", async () => {
    const { game, player, gate, order } = await siege(false);
    for (let x = 21; x <= 30; x++)
      for (let y = 21; y <= 30; y++)
        if (x > 23 || y > 23) player.conquer(game.ref(x, y));
    order(gate, 16);
    game.executeNextTick();
    const updates = game.executeNextTick();
    expect(game.ownerID(gate)).toBe(player.smallID());
    expect(game.hasOwner(game.ref(22, 22))).toBe(false);
    expect(updates[GameUpdateType.QuickEnclosureShortfall]).toEqual([]);
  });

  it.each(["coast", "edge"])(
    "never settles or announces a real attack with an off-axis exit to the %s",
    async (exit) => {
      for (const budget of [16, 1616]) {
        const { game, player, order } = await siege(false);
        const gate = ring(game, player, 40, 0, 12);
        if (exit === "edge") player.relinquish(game.ref(48, 0));
        else game.setWater(game.ref(48, 7));
        order(gate, budget);
        game.executeNextTick();
        const updates = game.executeNextTick();
        expect(game.ownerID(gate)).toBe(player.smallID());
        expect(game.hasOwner(game.ref(45, 5))).toBe(false);
        expect(updates[GameUpdateType.QuickEnclosure]).toEqual([]);
        expect(updates[GameUpdateType.QuickEnclosureShortfall]).toEqual([]);
      }
    },
  );

  it("cannot claim a sealed pocket with an empty army", async () => {
    const { game, player, rival, gate, center, order } = await siege(true);
    player.conquer(gate);
    player.setTroops(0);
    order(center, 1600);
    const updates = game.executeNextTick();
    expect(player.outgoingAttacks()).toHaveLength(0);
    expect(game.ownerID(center)).toBe(rival.smallID());
    expect(rival.troops()).toBe(10_000);
    expect(updates[GameUpdateType.QuickOccupation]).toEqual([]);
    expect(updates[GameUpdateType.QuickEnclosure]).toEqual([]);
  });

  it.each([
    { ai: false, immune: true },
    { ai: true, immune: true },
    { ai: false, immune: false },
    { ai: true, immune: false },
  ])(
    "checks spawn protection before charging for an enclosure (AI: $ai, immune: $immune)",
    async ({ ai, immune }) => {
      const game = await setup(
        "plains",
        {
          customAllianceDuration: 0,
          disabledUnits: Object.values(UnitType),
        },
        [],
        undefined,
        EngineConfig,
      );
      // This tests the queued attack's next-tick enclosure charge with
      // production spawn protection, which the test config disables.
      game.config().flowV2 = false;
      game.config().quickPlay = true;
      const human = game.addPlayer(playerInfo("human", PlayerType.Human));
      const nation = game.addPlayer(playerInfo("nation", PlayerType.Nation));
      const [attacker, defender] = ai ? [nation, human] : [human, nation];
      // The gap is the only neutral land tile on this 3x3 island.
      const gap = ring(game, attacker, 0, 0, 3);
      for (let i = 0; i < 3; i++) {
        game.map().setWater(game.ref(3, i));
        game.map().setWater(game.ref(i, 3));
      }
      const center = game.ref(1, 1);
      defender.conquer(center);
      const start = attacker.troops();
      const closeAt = game.config().spawnImmunityDuration() - (immune ? 1 : 0);
      while (game.ticks() < closeAt - 1) game.executeNextTick();
      game.addExecution(new AttackExecution(32, attacker, null));
      game.executeNextTick();
      expect(attacker.canAttackPlayer(defender)).toBe(!immune);
      const updates = game.executeNextTick();
      expect(game.ownerID(gap)).toBe(attacker.smallID());
      expect(game.ownerID(center)).toBe(
        (immune ? defender : attacker).smallID(),
      );
      expect(defender.isAlive()).toBe(immune);
      expect(updates[GameUpdateType.QuickEnclosure]).toHaveLength(
        immune ? 0 : 1,
      );
      game.executeNextTick();
      expect(start - attacker.troops()).toBe(immune ? 16 : 32);
    },
  );

  it.each([false, true])(
    "claims enclosed wilderness on the closing tick for either side (AI: %s)",
    async (ai) => {
      const { game, player, rival, ref } = await board();
      const owner = ai ? rival : player;
      const gap = ring(game, owner);
      owner.setTroops(2500);
      const updates = act(game, () => owner.conquer(gap));
      expect(updates[GameUpdateType.QuickEnclosure]).toEqual(
        ai
          ? []
          : [
              {
                type: GameUpdateType.QuickEnclosure,
                playerID: player.id(),
                tiles: 25,
              },
            ],
      );
      expect(owner.numTilesOwned()).toBe(49);
      expect(game.owner(ref(23, 23))).toBe(owner);
      expect(game.hasOwner(ref(19, 23))).toBe(false);
      expect(owner.troops()).toBe(2500);
      expect(game.drainPackedTileUpdates().length).toBe(2 * (1 + 25));
    },
  );

  it("only reports the human's own loss inside a mixed pocket", async () => {
    const { game, player, rival, ref } = await board();
    const gap = ring(game, rival);
    player.conquer(ref(23, 23));
    player.conquer(ref(24, 23));
    player.conquer(ref(19, 23));
    const updates = act(game, () => rival.conquer(gap));
    expect(updates[GameUpdateType.QuickEnclosure]).toEqual([
      { type: GameUpdateType.QuickEnclosure, playerID: player.id(), tiles: -2 },
    ]);
    expect(player.numTilesOwned()).toBe(1);
  });

  it("takes the surrounded opponent and unclaimed land even when the last step was neutral", async () => {
    const { game, player, rival, ref } = await board();
    const gap = ring(game, player);
    rival.conquer(ref(23, 23));
    const captured = vi.spyOn(game, "conquerPlayer");
    act(game, () => player.conquer(gap));
    expect(captured).toHaveBeenCalledOnce();
    expect(captured).toHaveBeenCalledWith(player, rival);
    expect(rival.isAlive()).toBe(false);
    expect(player.numTilesOwned()).toBe(49);
    const check = new WinCheckExecution();
    check.init(game, 0);
    check.checkWinnerFFA();
    expect(game.getWinner()).toBe(player);
  });

  it("annexes only the cut-off part and never awards a kill for it", async () => {
    const { game, player, rival, ref } = await board();
    const gap = ring(game, player);
    rival.conquer(ref(23, 23));
    rival.conquer(ref(29, 23));
    const captured = vi.spyOn(game, "conquerPlayer");
    act(game, () => player.conquer(gap));
    expect(rival.numTilesOwned()).toBe(1);
    expect(game.owner(ref(29, 23))).toBe(rival);
    expect(captured).not.toHaveBeenCalled();
  });

  it("leaves a one-tile exit open, including around a corner", async () => {
    const { game, player, rival, ref } = await board();
    const gap = ring(game, player);
    rival.conquer(ref(23, 23));
    // Block a straight line but leave a four-connected turn via (22, 19).
    player.conquer(ref(21, 18));
    act(game, () => player.conquer(ref(22, 21)));
    expect(game.hasOwner(gap)).toBe(false);
    expect(game.hasOwner(ref(21, 21))).toBe(false);
    expect(game.owner(ref(23, 23))).toBe(rival);
    act(game, () => player.conquer(gap));
    expect(game.owner(ref(23, 23))).toBe(player);
  });

  it("does not treat a different owner's boundary as part of the closing ring", async () => {
    const { game, player, rival, ref } = await board();
    const gap = ring(game, player);
    rival.conquer(ref(26, 23));
    act(game, () => player.conquer(gap));
    expect(game.hasOwner(ref(23, 23))).toBe(false);
    expect(game.owner(ref(26, 23))).toBe(rival);
  });

  it("works when several independent pockets close on the same tick", async () => {
    const { game, player, rival, ref } = await board();
    const first = ring(game, player);
    const second = ring(game, rival, 40, 40, 30);
    act(game, () => {
      player.conquer(first);
      rival.conquer(second);
    });
    expect(game.owner(ref(23, 23))).toBe(player);
    expect(game.owner(ref(53, 53))).toBe(rival);
    expect(player.numTilesOwned()).toBe(49);
    expect(rival.numTilesOwned()).toBe(900);
  });

  it("keeps the coast open and never treats a lake as a friendly front", async () => {
    const { game, player, ref } = await board();
    const gap = ring(game, player);
    game.setWater(ref(22, 22));
    act(game, () => player.conquer(gap));
    expect(game.hasOwner(ref(23, 23))).toBe(false);
    expect(game.isWater(ref(22, 22))).toBe(true);
  });

  it("does not count the edge of the map as a closing wall", async () => {
    const { game, player, ref } = await board();
    for (let y = 0; y < 7; y++) {
      player.conquer(ref(19, y));
      player.conquer(ref(21, y));
    }
    act(game, () => player.conquer(ref(20, 6)));
    expect(game.hasOwner(ref(20, 5))).toBe(false);
  });

  it("keeps the ordinary game unchanged", async () => {
    const { game, player, ref } = await board(false);
    const gap = ring(game, player);
    const updates = act(game, () => player.conquer(gap));
    expect(updates[GameUpdateType.QuickEnclosure]).toEqual([]);
    expect(game.hasOwner(ref(23, 23))).toBe(false);
  });
});
