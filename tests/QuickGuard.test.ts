import {
  PlayerInfo,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { GameUpdateType } from "@openfront/engine-api/game/GameUpdates";
import type { GuardPaint } from "@openfront/engine-api/game/QuickGuard";
import { Executor } from "@openfront/engine/execution/ExecutionManager";
import type { Player } from "@openfront/engine/game/Game";
import { describe, expect, it, vi } from "vitest";
import { setup } from "./util/Setup";
import { expectSnapshotRoundTrip } from "./util/Snapshot";
import { UseRealAttackLogic } from "./util/TestConfig";

// Two 20,000-cell territories, 20,000 displayed troops each. No growth,
// decisions, protection or extra executions during these combat comparisons.
async function board({ classic = false, river = false, empty = false } = {}) {
  const g = await setup(
    "big_plains",
    { customAllianceDuration: 0, disabledUnits: Object.values(UnitType) },
    [
      new PlayerInfo("West", PlayerType.Human, "client01", "player01"),
      new PlayerInfo("East", PlayerType.Human, "client02", "player02"),
    ],
    undefined,
    UseRealAttackLogic,
  );
  g.config().quickPlay = !classic;
  const west = g.player("player01"),
    east = g.player("player02");
  const tile = (x: number, y: number) => g.ref(x, y);
  g.forEachTile((t) => {
    if (river && g.y(t) === 100) g.setWater(t);
    else if (g.x(t) < 100) west.conquer(t);
    else if (!empty) east.conquer(t);
  });
  for (const p of [west, east]) p.setTroops(200_000);
  function tick(n = 1) {
    for (let i = 1; i < n; i++) g.executeNextTick();
    return g.executeNextTick();
  }
  tick();
  const flow = g.troopFlow!;
  const exe = new Executor(g, "game0001", "client01");
  function order(
    p: Player,
    x: number,
    y: number,
    troops: number,
    focusStrength = 100,
    paint?: GuardPaint,
  ) {
    const focusTile = tile(x, y);
    g.addExecution(
      exe.createExec({
        type: "attack",
        clientID: p.clientID()!,
        targetID: g.owner(focusTile).id(),
        focusTile,
        troops,
        focusStrength,
        paint,
      }),
    );
  }
  const at = (x: number, y: number, p = west) => flow.density(p, tile(x, y));
  const total = (p = west, filter = (t: number) => t >= 0) => {
    let sum = 0;
    p.tiles().forEach((t) => {
      if (filter(t)) sum += flow.density(p, t);
    });
    return sum;
  };
  function draw(
    p: Player,
    x: number,
    y: number,
    end = y,
    focus = 100,
    share = 0.2,
    samples = 30,
  ) {
    for (let i = 0; i < samples; i++) {
      order(
        p,
        x,
        Math.round(y + ((end - y) * i) / Math.max(1, samples - 1)),
        share * p.troops(),
        focus,
        i ? "move" : "start",
      );
      tick();
    }
  }
  return { g, west, east, tick, flow, tile, order, draw, at, total };
}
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
    expect(previous).toBeGreaterThan(190);
    expect(at(55, 55)).toBeGreaterThan(at(60, 55));
    expect(at(60, 55)).toBeCloseTo(at(55, 60));
    expect(at(65, 65)).toBeLessThan(at(65, 55));
    expect(at(10, 10)).toBeCloseTo(8);
    const peak = at(55, 55);
    expect(total()).toBeCloseTo(west.troops(), 5);
    tick(199);
    expect(at(55, 55)).toBeCloseTo(peak);
    tick(51);
    expect(at(55, 55)).toBeCloseTo((peak + 10) / 2);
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
    tick();
    expect(at(90, 45)).toBeLessThan(held);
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
  it("lets one prepared line stop a frontal push but leaves the far flank vulnerable", async () => {
    async function push(
      mode: "even" | "hold" | "thin" | "break" | "elsewhere",
      empty = false,
    ) {
      const { west, east, draw, order, tick, total } = await board({ empty });
      if (mode === "hold" || mode === "thin") draw(east, 103, 45);
      else if (mode === "break" || mode === "elsewhere") draw(west, 97, 45);
      else tick(30);
      order(
        west,
        170,
        mode === "thin" || mode === "elsewhere" ? 155 : 45,
        100_000,
      );
      tick(11);
      const area = west.numTilesOwned() - 20_000;
      const spent = 100_000 - west.outgoingAttacks()[0].troops();
      expect(total()).toBeCloseTo(west.troops(), 4);
      if (!empty) expect(total(east)).toBeCloseTo(east.troops(), 4);
      return { area, price: spent / area };
    }
    const ordinary = await push("even");
    const hold = await push("hold"),
      flank = await push("thin");
    expect(ordinary.area).toBe(436);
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
