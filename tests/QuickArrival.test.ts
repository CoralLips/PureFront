import {
  PlayerInfo,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { readVersioned } from "@openfront/engine-lib/snapshot/SnapshotType";
import { AttackExecutionSnapshot } from "@openfront/engine/execution/AttackExecution";
import { Executor } from "@openfront/engine/execution/ExecutionManager";
import { snapshotGameData } from "@openfront/engine/snapshot/GameSnapshot";
import { encodeSnapshotValue } from "@openfront/engine/snapshot/SnapshotCodec";
import { describe, expect, it } from "vitest";
import { QuickTroopFlowConfig } from "./util/QuickBoard";
import { setup } from "./util/Setup";
import { expectSnapshotRoundTrip, restoreTestGame } from "./util/Snapshot";

const reserves = 600_000;
const sent = 360_000;

// Real enemy combat, without production, AI decisions or a second dispatch.
async function field(terrain: "flat" | "wide" | "detour" | "road" = "flat") {
  const wide = terrain === "wide";
  const game = await setup(
    wide ? "big_plains" : "plains",
    { customAllianceDuration: 0, disabledUnits: Object.values(UnitType) },
    [
      new PlayerInfo("West", PlayerType.Human, "client01", "player01"),
      new PlayerInfo("East", PlayerType.Nation, null, "player02"),
    ],
    undefined,
    QuickTroopFlowConfig,
  );
  game.config().quickPlay = true;
  const west = game.player("player01");
  const east = game.player("player02");
  const aim = wide ? game.ref(70, 100) : game.ref(65, 50);
  const distance = (t: number) => game.euclideanDistSquared(t, aim);
  game.forEachTile((tile) => {
    const x = game.x(tile);
    const y = game.y(tile);
    if (wide) {
      // A long frontier gives more work than the tip can use in one tick.
      // Keep an outlet on the east so this never becomes a sealed pocket.
      const rim = x < 10 || y < 10 || y >= 190 || (x >= 190 && y !== 100);
      (rim ? west : east).conquer(tile);
    } else if (x < 30) west.conquer(tile);
    else if (
      (terrain === "detour" && x === 45 && y < 67) ||
      (terrain === "road" && Math.abs(y - 50) === 1)
    )
      game.setWater(tile);
    else east.conquer(tile);
  });
  west.setTroops(reserves);
  east.setTroops(60_000);
  const executor = new Executor(game, "game0001", "client01");
  game.addExecution(
    executor.createExec({
      type: "attack",
      clientID: "client01",
      targetID: east.id(),
      focusTile: aim,
      focusStrength: 100,
      troops: sent,
    }),
  );
  game.executeNextTick();
  const order = west.outgoingAttacks()[0];
  expect(order.troops()).toBe(sent);
  function reach() {
    for (let t = 0; t < 60 && !west.tiles().has(aim); t++)
      game.executeNextTick();
    expect(west.tiles().has(aim)).toBe(true);
    expect(order.isActive()).toBe(true);
  }
  function advance(count = 1) {
    const before = west.numTilesOwned();
    for (let t = 0; t < count; t++) game.executeNextTick();
    return [...west.tiles()].slice(before);
  }
  return { game, west, east, order, aim, distance, reach, advance };
}

describe("quick-play enemy point orders after arrival", () => {
  it.each(["flat", "wide", "detour"] as const)(
    "fills a disk around a distant click after a continuous %s approach",
    async (terrain) => {
      const { game, west, east, order, aim, distance, reach, advance } =
        await field(terrain);
      const start = west.numTilesOwned();
      advance(2);
      expect(game.owner(aim)).toBe(east);
      reach();
      const remaining = order.troops();
      const count = west.numTilesOwned();
      for (let i = 0; i < 30 && west.numTilesOwned() < count + 300; i++)
        advance();
      const gained = [...west.tiles()].slice(start);
      const hit = gained.indexOf(aim);
      if (terrain === "detour")
        expect(gained.slice(0, hit)).toContain(game.ref(45, 67));
      const around = gained.slice(hit + 1, hit + 301);
      expect(around).toHaveLength(300);
      expect(
        Math.max(...around.slice(0, 120).map(distance)),
      ).toBeLessThanOrEqual(12 ** 2);
      expect(Math.max(...around.map(distance))).toBeLessThanOrEqual(16 ** 2);
      // The incoming column already occupies part of the western arc.
      // Verify the rest of the disk directly, including both flanks.
      expect([...east.tiles()].every((t) => distance(t) > 8 ** 2)).toBe(true);
      expect(order.troops()).toBeLessThan(remaining);
      expect(west.troops()).toBe(reserves - sent);
      expect(west.outgoingAttacks()).toEqual([order]);
    },
  );

  it.each(["entrance", "click", "edge", "several ranks"] as const)(
    "keeps fighting locally when a friendly wave takes the %s",
    async (point) => {
      const { game, west, east, order, aim, distance, reach, advance } =
        await field();
      if (point === "edge" || point === "several ranks") {
        reach();
        let edge = [...order.borderTiles()];
        for (let i = 0; i < (point === "edge" ? 1 : 4); i++) {
          const next = new Set<number>();
          for (const tile of edge) {
            if (game.owner(tile) !== east || distance(tile) > 15 ** 2) continue;
            west.conquer(tile);
            for (const neighbor of game.neighbors(tile)) next.add(neighbor);
          }
          edge = [...next];
        }
      } else {
        const end = point === "entrance" ? 30 : game.x(aim);
        for (let x = 30; x <= end; x++) west.conquer(game.ref(x, 50));
      }
      const remaining = order.troops();
      const gained = advance();
      expect(gained.length).toBeGreaterThan(0);
      expect(order.troops()).toBeLessThan(remaining);
      expect(west.outgoingAttacks()[0]).toBe(order);
      if (point === "entrance") reach();
      else expect(gained.every((tile) => distance(tile) <= 15 ** 2)).toBe(true);
    },
  );

  it("returns the surviving force once when only unrelated shores remain", async () => {
    const { game, west, order, reach, advance } = await field("road");
    reach();
    for (let t = 0; t < 20 && !west.tiles().has(game.ref(99, 50)); t++)
      advance();
    expect(west.numTilesOwned()).toBe(3_070);
    const refund = Math.floor(order.troops());
    expect(refund).toBeGreaterThan(0);
    expect(advance(3)).toHaveLength(0);
    expect(west.outgoingAttacks()).toHaveLength(0);
    expect(west.troops()).toBe(reserves - sent + refund);
  });

  it("does not send a column across a cut to a friendly but isolated click", async () => {
    const { west, aim, advance } = await field();
    west.conquer(aim);
    expect(advance(3)).toHaveLength(0);
    expect(west.outgoingAttacks()).toHaveLength(0);
    expect(west.troops()).toBe(reserves);
  });

  it("retakes the centre without abandoning the active ring", async () => {
    const { west, east, aim, order, reach, advance } = await field();
    reach();
    advance(2);
    east.conquer(aim);
    expect(advance(3).length).toBeGreaterThan(1);
    expect(west.tiles().has(aim)).toBe(true);
    expect(west.outgoingAttacks()[0]).toBe(order);
  });

  it("recognises an occupied click in a save from before arrival was recorded", async () => {
    const { game, reach, distance } = await field();
    reach();
    const data = snapshotGameData(game);
    const record = data.execs.find((e) => e.t === "Attack")!;
    const state = readVersioned(AttackExecutionSnapshot, record);
    expect(state.toConquer.focus?.arrived).toBe(true);
    delete state.toConquer.focus!.arrived;
    record.d = state;
    const restored = await restoreTestGame(
      encodeSnapshotValue(data),
      "plains",
      QuickTroopFlowConfig,
    );
    const west = restored.player("player01");
    const start = west.numTilesOwned();
    restored.executeNextTick();
    const gained = [...west.tiles()].slice(start);
    expect(gained.length).toBeGreaterThan(0);
    expect(gained.every((tile) => distance(tile) <= 15 ** 2)).toBe(true);
  });

  it("keeps a restored radial front local even after the slider widens", async () => {
    const { game, west, order, distance, reach, advance } = await field();
    reach();
    await expectSnapshotRoundTrip(game, "plains", 3);
    game.config().quickFocusStrength = 0;
    const first = advance();
    expect(first.length).toBeGreaterThan(0);
    expect(first.every((t) => distance(t) <= 25 ** 2)).toBe(true);
    await expectSnapshotRoundTrip(game, "plains", 2, (g) => {
      g.config().quickFocusStrength = 100;
    });
    const gained = advance();
    expect(gained.length).toBeGreaterThan(0);
    expect(gained.every((t) => distance(t) <= 25 ** 2)).toBe(true);
    expect(west.troops()).toBe(reserves - sent);
    expect(west.outgoingAttacks()[0]).toBe(order);
  });
});
