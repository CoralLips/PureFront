import {
  GameMapSize,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { describe, expect, it } from "vitest";
import { QuickTroopFlowConfig } from "./util/QuickBoard";
import { playerInfo, setup } from "./util/Setup";
import { expectSnapshotRoundTrip } from "./util/Snapshot";

const baseline = 20;

async function board(barrier?: "river" | "enemy") {
  const game = await setup(
    "plains",
    {
      gameMapSize: GameMapSize.Compact,
      customAllianceDuration: 0,
      disabledUnits: Object.values(UnitType),
    },
    [],
    undefined,
    QuickTroopFlowConfig,
  );
  game.config().quickPlay = true;
  const home = game.addPlayer(playerInfo("Home", PlayerType.Human));
  const enemy = game.addPlayer(playerInfo("Away", PlayerType.Nation));
  const ref = (x: number, y = 50) => game.ref(x, y);
  const gate = ref(50, 10);
  game.forEachTile((tile) => {
    if (!barrier || game.x(tile) !== 50 || tile === gate) home.conquer(tile);
    else if (barrier === "river") game.setWater(tile);
    else enemy.conquer(tile);
  });
  home.setTroops(baseline * home.numTilesOwned());
  game.executeNextTick();
  const flow = game.troopFlow!;
  const at = (x: number, y = 50) => flow.density(home, ref(x, y));
  function tick(count = 1) {
    for (let i = 0; i < count; i++) game.executeNextTick();
  }
  function rally(x = 50, share = 0.5, focus = 100) {
    flow.rally(home, ref(x), home.troops() * share, focus);
  }
  function checkTotal() {
    let sum = 0;
    let smallest = Infinity;
    for (const t of home.tiles()) {
      const value = flow.density(home, t);
      sum += value;
      smallest = Math.min(smallest, value);
    }
    expect(smallest).toBeGreaterThanOrEqual(0);
    expect(sum).toBeCloseTo(home.troops(), 5);
  }
  return { game, home, enemy, ref, gate, at, tick, rally, checkTotal };
}

describe("quick-play rally spread", () => {
  it("does not move the wave faster on repeated clicks within and across ticks", async () => {
    const once = await board();
    const repeated = await board();
    once.rally();
    for (let i = 0; i < 12; i++) {
      for (let j = 0; j < 6; j++) repeated.rally();
      expect(repeated.at(90)).toBeCloseTo(once.at(90), 6);
      expect(repeated.at(50)).toBeCloseTo(once.at(50), 6);
      once.tick();
      repeated.tick();
    }
    repeated.checkTotal();
  });

  it("feathers the moving edge and gives equal radii the same density", async () => {
    const { rally, tick, at, checkTotal } = await board();
    rally();
    expect(at(50)).toBeGreaterThan(baseline);
    expect(at(90)).toBe(baseline);
    tick(3);
    // The 4th tick has reached radius 40. Both the inner field and the
    // partially depleted edge must be round along a 3:4:5 diagonal.
    for (const r of [10, 20, 30, 35, 40]) {
      expect(at(50 + r)).toBeCloseTo(at(50 + r * 0.6, 50 + r * 0.8), 6);
    }
    expect(at(80)).toBeLessThan(at(85));
    expect(at(85)).toBeLessThan(at(90));
    expect(at(90)).toBe(baseline);
    checkTotal();
    tick(16);
    for (let x = 50; x < 99; x++) expect(at(x)).toBeGreaterThan(at(x + 1));
    expect(at(95)).toBeLessThan(baseline * 0.7);
    expect(at(95)).toBeGreaterThan(baseline * 0.5);
    checkTotal();
  });

  it("samples each new rally independently and never stacks repeated orders", async () => {
    const { game, rally, tick, at, checkTotal } = await board();
    rally(50, 0.5, 0);
    tick(18);
    expect(at(50)).toBeCloseTo(baseline, 8);
    expect(at(99)).toBeCloseTo(baseline, 8);
    for (let strength = 5; strength <= 100; strength += 5) {
      const before = at(50);
      game.config().quickFocusStrength = strength;
      expect(at(50)).toBe(before);
      rally(50, 0.5, strength);
      tick();
      if (before < baseline * 4 - 1e-8) expect(at(50)).toBeGreaterThan(before);
      else expect(at(50)).toBeCloseTo(baseline * 4, 8);
      expect(at(50)).toBeLessThanOrEqual(baseline * 4 + 1e-8);
      expect(at(50)).toBeLessThan(before * 1.25);
      checkTotal();
    }
    const peak = at(50);
    const far = at(95);
    expect(peak).toBeCloseTo(baseline * 4, 8);
    for (let i = 0; i < 10; i++) {
      const x = i % 2 === 0 ? 51 : 50;
      rally(x);
      tick();
      expect(at(x)).toBeLessThan(peak * 1.01);
    }
    expect(at(50)).toBeCloseTo(peak, 6);
    expect(at(95)).toBeCloseTo(far, 6);
    rally(50, 0.25);
    const smallerPeak = at(50);
    const smallerFar = at(95);
    expect(smallerPeak).toBeLessThan(peak);
    expect(smallerFar).toBeGreaterThan(far);
    // Once the peak fits, halving the order halves both deviations exactly.
    rally(50, 0.125);
    expect(at(50) - baseline).toBeCloseTo((smallerPeak - baseline) / 2, 6);
    expect(baseline - at(95)).toBeCloseTo((baseline - smallerFar) / 2, 6);
    checkTotal();
  });

  it.each(["river", "enemy"] as const)(
    "respects the detour around a %s and stops at a cut bridge",
    async (barrier) => {
      const { rally, tick, at, gate, enemy, checkTotal } = await board(barrier);
      rally(49);
      tick(5);
      expect(at(47)).toBeGreaterThan(baseline);
      expect(at(51, 10)).toBeLessThan(baseline);
      expect(at(51)).toBe(baseline);
      enemy.conquer(gate);
      tick(20);
      expect(at(51)).toBe(baseline);
      expect(at(75)).toBe(baseline);
      checkTotal();
    },
  );

  it("returns reserves progressively, easing into the uniform garrison", async () => {
    const { rally, tick, at, checkTotal } = await board();
    rally(50, 1);
    tick(39);
    const initial = at(50) - baseline;
    let previousDrop = 0;
    for (let i = 0; i < 60; i++) {
      const peak = at(50);
      const far = at(95);
      tick();
      const drop = peak - at(50);
      expect(drop).toBeGreaterThan(0);
      expect(drop / initial).toBeLessThan(0.026);
      if (i < 30) expect(drop).toBeGreaterThan(previousDrop);
      if (i > 30) expect(drop).toBeLessThan(previousDrop);
      if (i === 29) expect(at(50) - baseline).toBeCloseTo(initial / 2, 6);
      expect(at(95)).toBeGreaterThan(far);
      previousDrop = drop;
    }
    expect(at(50)).toBe(baseline);
    expect(at(95)).toBe(baseline);
    checkTotal();
  });

  it("settles both sides of a severed wave independently and slowly reunites them", async () => {
    const { game, home, enemy, ref, gate, tick, at, checkTotal } =
      await board("river");
    const flow = game.troopFlow!;
    flow.rally(home, ref(42, 10), home.troops() * 0.85, 100);
    tick(22);
    enemy.conquer(gate);
    const east = () => {
      let total = 0;
      for (const t of home.tiles())
        if (game.x(t) > 50) total += flow.density(home, t);
      return total;
    };
    const stranded = east();
    expect(at(51, 10)).toBeGreaterThan(at(99, 99));
    tick(45);
    expect(east()).toBeCloseTo(stranded, 5);
    tick(50);
    expect(east()).toBeCloseTo(stranded, 5);
    expect(at(51, 10)).toBeCloseTo(at(99, 99), 6);
    expect(at(42, 10)).toBeCloseTo(at(1), 6);
    expect(at(1)).toBeGreaterThan(at(99));
    checkTotal();
    home.conquer(gate);
    tick();
    expect(at(1)).toBeGreaterThan(at(99));
    tick(65);
    expect(at(1)).toBeCloseTo(at(99), 6);
    checkTotal();
  });

  it("resumes a receding wave without resetting its age or its distribution", async () => {
    const { game, rally, tick, at, checkTotal } = await board();
    rally(20, 1);
    tick(65);
    const peak = at(20);
    expect(peak).toBeGreaterThan(baseline);
    await expectSnapshotRoundTrip(game, "plains", 12);
    expect(at(20)).toBeLessThan(peak);
    expect(at(20)).toBeGreaterThan(baseline);
    tick(24);
    expect(at(20)).toBeCloseTo(baseline, 6);
    checkTotal();
  });

  it("preserves the advancing wave through save and restore", async () => {
    const { game, rally, tick, at, checkTotal } = await board();
    rally(20, 1);
    tick(2);
    expect(at(95)).toBe(baseline);
    await expectSnapshotRoundTrip(game, "plains", 12);
    expect(at(95)).toBeLessThan(baseline);
    checkTotal();
  });
});
