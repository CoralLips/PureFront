import { TerrainType } from "@openfront/engine-api/game/GameTypes";
import { GameUpdateType } from "@openfront/engine-api/game/GameUpdates";
import { landOccupationCost } from "@openfront/engine/configuration/EngineConfig";
import { describe, expect, it, vi } from "vitest";
import { quickBoard as board } from "./util/QuickBoard";
import { expectSnapshotRoundTrip } from "./util/Snapshot";
describe("quick-play painted defense", () => {
  it("places real troops gradually with no extra indicator and returns them over time", async () => {
    const { tile, flow, west, order, tick, at, total } = await board();
    let previous = 128;
    for (let i = 0; i < 30; i++) {
      order(west, 55, 55, 40_000, 100, i ? "move" : "start");
      const updates = tick();
      expect(updates[GameUpdateType.QuickRally]).toHaveLength(0);
      const pixels = flow.view()!;
      const current = pixels[tile(55, 55)];
      expect(current).toBeGreaterThanOrEqual(previous);
      if (i === 0) expect(current).toBeLessThan(160);
      if (i === 14) expect(current).toBeGreaterThan(155);
      previous = current;
    }
    // The density encoder maps 4x to 128 + round(127 * 3 / 7).
    expect(previous).toBe(182);
    expect(at(55, 55)).toBeCloseTo(40, 8);
    expect(at(55, 55)).toBeGreaterThan(at(60, 55));
    expect(at(60, 55)).toBeCloseTo(at(55, 60));
    expect(at(65, 65)).toBeLessThan(at(65, 55));
    expect(at(10, 10)).toBeCloseTo(8);
    const peak = at(55, 55);
    expect(total()).toBeCloseTo(west.troops(), 5);
    tick(199);
    expect(at(55, 55)).toBeCloseTo(peak);
    tick(51);
    // The 4x core is still full, but half the requested reserve
    // has returned to the rest of the territory.
    expect(at(55, 55)).toBeCloseTo(peak);
    expect(at(10, 10)).toBeCloseTo(9);
    expect(flow.defenseAnchors(west)[0].strength).toBeCloseTo(10);
    tick(50);
    expect(at(55, 55)).toBeCloseTo(10);
    expect(at(10, 10)).toBeCloseTo(10);
    expect(total()).toBeCloseTo(west.troops(), 5);
  });
  it("stretches one reserve over both ends and the middle of a line, not one army per sample", async () => {
    const { g, west, draw, at, total, order, tick } = await board();
    draw(west, 85, 30, 30);
    const peak = at(85, 30);
    draw(west, 85, 30, 80);
    expect(at(85, 30)).toBeLessThan(peak);
    for (const y of [30, 42, 55, 68, 80]) expect(at(85, y)).toBeGreaterThan(10);
    draw(west, 85, 165);
    expect(at(85, 165)).toBeGreaterThan(10);
    expect(at(85, 30)).toBeGreaterThan(10);
    expect(at(30, 120)).toBeCloseTo(8);
    expect(total()).toBeCloseTo(200_000, 5);
    const north = at(85, 30),
      south = at(85, 165);
    order(west, 150, 30, 100_000);
    tick();
    expect(at(85, 30)).toBeCloseTo(north / 2);
    expect(at(85, 165)).toBeCloseTo(south / 2);
    expect(total()).toBeCloseTo(100_000, 5);
    expect(west.outgoingAttacks()[0].troops()).toBe(100_000);
    expect(g.troopFlow).toBeDefined();
  });
  it("keeps a stationary line through recruitment without a snap on the first fade tick", async () => {
    const { west, tick, draw, at, total } = await board();
    draw(west, 90, 35, 65);
    const before = at(90, 45);
    west.addTroops(100_000);
    tick(200);
    expect(total()).toBeCloseTo(west.troops(), 4);
    const held = at(90, 45);
    expect(held).toBeCloseTo(1.5 * before);
    const flank = at(0, 199);
    tick();
    // A saturated centre stays at the limit as the edges start fading.
    expect(at(0, 199)).toBeGreaterThan(flank);
    expect(at(0, 199)).toBeLessThan(flank * 1.01);
    expect(at(90, 45)).toBeLessThanOrEqual(held);
    expect(at(90, 45)).toBeGreaterThan(0.99 * held);
  });
  it("does not transfer troops across a river or draw a line across a skipped sample", async () => {
    const { g, west, order, tick, draw, at, total } = await board({
      river: true,
    });
    const far = (t: number) => g.y(t) > 100;
    const before = total(west, far);
    draw(west, 78, 95);
    expect(at(78, 95)).toBeGreaterThan(20);
    expect(at(78, 101)).toBeCloseTo(before / 9900);
    expect(total(west, far)).toBeCloseTo(before, 5);
    order(west, 78, 24, 40_000, 100, "resume");
    tick();
    expect(at(78, 24)).toBeGreaterThan(20);
    expect(at(78, 60)).toBeLessThan(10);
    expect(total(west, far)).toBeCloseTo(before, 5);
    expect(total()).toBeCloseTo(200_000, 5);
  });
  it("never treats an overrun stroke or enemy target as an attack", async () => {
    const { west, east, tick, order, draw, tile, total, at } = await board();
    draw(west, 95, 45);
    const old = at(95, 45);
    order(west, 95, 45, 40_000, 100, "move");
    east.conquer(tile(95, 45));
    order(west, 120, 45, 40_000, 100, "start");
    tick(2);
    expect(west.outgoingAttacks()).toHaveLength(0);
    expect(east.numTilesOwned()).toBe(20_001);
    expect(total()).toBeCloseTo(west.troops(), 5);
    west.conquer(tile(95, 45));
    tick();
    expect(at(95, 45)).toBeLessThan(old / 2);
  });
  it("ignores paint tokens in normal games", async () => {
    const { g, west, order, tick } = await board({ classic: true });
    order(west, 55, 50, 40_000, 100, "start");
    tick(4);
    expect(g.troopFlow).toBeUndefined();
    expect(west.troops()).toBe(200_000);
    expect(west.outgoingAttacks()).toHaveLength(0);
  });
  it("round-trips an active line, orders and the subsequent fade", async () => {
    const { g, west, draw, order, tick } = await board();
    draw(west, 96, 30, 65);
    tick(191);
    order(west, 160, 48, 100_000);
    tick(2);
    await expectSnapshotRoundTrip(g, "big_plains", 18);
  });
});

describe("front-local expense and counterattacks", () => {
  it("does not share combat power between distant simultaneous thrusts", async () => {
    async function push(extra: number) {
      const { g, west, order, tick } = await board();
      order(west, 165, 35, 100_000);
      if (extra) order(west, 165, 165, extra);
      tick();
      expect(west.outgoingAttacks().length).toBe(extra ? 2 : 1);
      const trace = vi.spyOn(g.config(), "attackLogic");
      tick();
      expect(trace.mock.calls[0][0].attackTroops).toBe(100_000);
      return trace.mock.results[0].value;
    }
    expect(await push(50_000)).toEqual(await push(0));
  });
  it("uses only the defending land mass, even if the other shore is mobilized", async () => {
    async function push(south: boolean) {
      const { g, west, east, order, tick } = await board({ river: true });
      order(west, 165, 35, 70_000);
      if (south) order(east, 35, 165, 85_000);
      tick();
      const trace = vi.spyOn(g.config(), "attackLogic");
      tick();
      expect(trace.mock.calls[0][0].defender!.numTiles).toBe(10_000);
      return trace.mock.results[0].value;
    }
    expect(await push(true)).toEqual(await push(false));
  });
  it("charges the same real force at every focus and never discounts land", async () => {
    const { g, west, east } = await board();
    const defender = {
      type: east.type(),
      numTiles: east.numTilesOwned(),
      troops: east.troops(),
      isTraitor: false,
      isDisconnectedTeammate: false,
    };
    const average = defender.troops / defender.numTiles;
    for (const terrain of [
      TerrainType.Plains,
      TerrainType.Highland,
      TerrainType.Mountain,
    ]) {
      const input = {
        terrain,
        attacker: { type: west.type(), numTiles: west.numTilesOwned() },
        attackTroops: 100_000,
        borderSize: 200,
        defenderHasDefensePost: false,
        falloutRatio: null,
        defender,
      };
      const fight = (focus: number, garrison: number) =>
        g.config().attackLogic({
          ...input,
          focus,
          defender: { ...defender, garrison },
        });
      const unopposed = { ...input, defender: null };
      expect(g.config().attackLogic({ ...unopposed, focus: 1 })).toEqual(
        g.config().attackLogic(unopposed),
      );
      expect(fight(0, average)).toEqual(g.config().attackLogic(input));
      for (const density of [0, 0.5, 1, 1.5, 2, 10]) {
        const local = density * average;
        const unsteered = fight(0, local);
        for (const focus of [0.25, 0.5, 0.75, 1]) {
          const result = fight(focus, local);
          expect(result.attackerTroopLoss).toBeGreaterThanOrEqual(
            landOccupationCost(terrain),
          );
          expect(result).toEqual(unsteered);
        }
      }
    }
  });
  it("allows all three deployments the same single lane in a one-cell pass", async () => {
    async function passage(focus: number) {
      const { west, east, g, tick, order, tile } = await board();
      for (let y = 0; y < g.height(); y++) {
        if (y === 100) continue;
        for (const x of [99, 100]) {
          const t = tile(x, y);
          (x === 99 ? west : east).relinquish(t);
          g.setWater(t);
        }
      }
      const start = west.numTilesOwned();
      order(west, 170, 100, 100_000, focus);
      tick(2);
      expect(g.ownerID(tile(100, 100))).toBe(west.smallID());
      return [west.numTilesOwned() - start, west.outgoingAttacks()[0].troops()];
    }
    const line = await passage(0);
    expect(await passage(50)).toEqual(line);
    expect(await passage(100)).toEqual(line);
  });

  it("lets one prepared line stop a frontal push but leaves the far flank vulnerable", async () => {
    async function push(
      mode: "even" | "hold" | "thin" | "break" | "elsewhere",
      empty = false,
      focus = 100,
    ) {
      const { west, east, draw, order, tick, total, tile } = await board({
        empty,
      });
      if (mode === "hold" || mode === "thin") draw(east, 103, 45);
      else if (mode === "break" || mode === "elsewhere") draw(west, 97, 45);
      else tick(30);
      const row = mode === "thin" || mode === "elsewhere" ? 155 : 45;
      order(west, 170, row, 100_000, focus);
      tick(11);
      const area = west.numTilesOwned() - 20_000;
      const spent = 100_000 - west.outgoingAttacks()[0].troops();
      expect(total()).toBeCloseTo(west.troops(), 4);
      if (!empty) expect(total(east)).toBeCloseTo(east.troops(), 4);
      let depth = 0;
      while (depth < 100 && west.tiles().has(tile(100 + depth, row))) depth++;
      return { area, price: spent / area, depth };
    }
    const ordinary = await push("even");
    const hold = await push("hold"),
      flank = await push("thin");
    const report = ({
      area,
      price,
      depth,
    }: Awaited<ReturnType<typeof push>>) => [
      area,
      depth,
      Number((price / 10).toFixed(2)),
    ];
    const rows = {
      broad: report(await push("even", false, 0)),
      partial: report(await push("even", false, 50)),
      point: report(ordinary),
      guard: report(hold),
      flank: report(flank),
      wild: report(await push("even", true)),
    };
    expect(rows).toEqual({
      broad: [436, 2, 8.02],
      partial: [395, 11, 8.02],
      point: [314, 25, 8.02],
      guard: [179, 19, 13.25],
      flank: [366, 27, 7.46],
      wild: [185, 19, 1.6],
    });
    expect(hold.area).toBeLessThan(ordinary.area * 0.75);
    expect(hold.price).toBeGreaterThan(ordinary.price);
    expect(flank.area).toBeGreaterThan(ordinary.area);
    expect(flank.price).toBeLessThan(ordinary.price);
    const counter = await push("break");
    expect(counter.area).toBeGreaterThan(ordinary.area);
    expect(counter.price).toBeLessThan(ordinary.price);
    expect(counter.price).toBeGreaterThanOrEqual(16);
    expect(await push("elsewhere")).toEqual(ordinary);
    expect(await push("break", true)).toEqual(await push("even", true));
  });
});
