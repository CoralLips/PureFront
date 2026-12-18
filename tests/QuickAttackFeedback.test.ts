import type { GameUpdateViewData } from "@openfront/engine-api/game/GameUpdates";
import { Executor } from "@openfront/engine/execution/ExecutionManager";
import { GameRunner } from "@openfront/engine/GameRunner";
import { snapshotGame } from "@openfront/engine/snapshot/GameSnapshot";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { quickBoard } from "./util/QuickBoard";

type Board = Awaited<ReturnType<typeof quickBoard>>;

function viewTick({ g }: Board, client?: string) {
  let frame: GameUpdateViewData | undefined;
  const runner = new GameRunner(
    g,
    new Executor(g, "game0001", client),
    (data) => {
      if ("errMsg" in data) throw new Error(data.errMsg);
      frame = data;
    },
  );
  runner.addTurn({ turnNumber: g.ticks(), intents: [] });
  expect(runner.executeNextTick()).toBe(true);
  return frame!;
}

describe("quick attack receipts", () => {
  it("publishes only this client's orders and anchors, without aliasing state or old frames", async () => {
    const b = await quickBoard();
    const { order, west, east, flow, g } = b;
    order(west, 85, 60, 30_000);
    order(east, 125, 130, 30_000);
    order(west, 165, 20, 60_000);
    order(east, 35, 180, 60_000);
    const first = viewTick(b, "client01");
    expect(first.quickDefenseAnchors?.map((a) => a.playerID)).toEqual([
      west.id(),
    ]);
    expect(first.quickAttackFeedback?.map((a) => a.playerID)).toEqual([
      west.id(),
    ]);
    expect(first.quickAttackFeedback?.[0].advancedTiles).toBe(0);
    const digest = () =>
      createHash("sha256").update(snapshotGame(g)).digest("hex");
    const before = digest();
    flow.attackFeedback(west)[0].spentTroops++;
    expect(flow.attackFeedback(west)[0].spentTroops).toBe(0);
    expect(digest()).toBe(before);
    const next = viewTick(b, "client02");
    expect(next.quickDefenseAnchors?.map((a) => a.playerID)).toEqual([
      east.id(),
    ]);
    expect(next.quickAttackFeedback?.map((a) => a.playerID)).toEqual([
      east.id(),
    ]);
    expect(next.quickAttackFeedback![0].advancedTiles).toBeGreaterThan(0);
    expect(first.quickAttackFeedback?.[0].advancedTiles).toBe(0);
    const spectator = viewTick(b);
    expect(spectator.quickDefenseAnchors).toBeUndefined();
    expect(spectator.quickAttackFeedback).toBeUndefined();
  });

  it("ends both sides of a head-on cancellation in the dispatch frame", async () => {
    const { west, east, order, tick, flow } = await quickBoard();
    order(west, 170, 45, 10_000);
    order(east, 30, 45, 10_000);
    tick();
    for (const side of [west, east]) {
      expect(flow.attackFeedback(side)).toMatchObject([
        {
          playerID: side.id(),
          reason: "counter_clash",
          state: "ended",
          advancedTiles: 0,
          spentTroops: 10_000,
          returnedTroops: 0,
        },
      ]);
      expect(side.outgoingAttacks()).toHaveLength(0);
    }
    tick();
    expect(flow.attackFeedback(west)).toEqual([]);
    expect(flow.attackFeedback(east)).toEqual([]);
  });

  it("returns survivors on the very frame a border tile eliminates the defender", async () => {
    const { west, east, order, tick, flow, tile } = await quickBoard({
      empty: true,
    });
    east.conquer(tile(100, 0));
    east.setTroops(0);
    order(west, 100, 0, 10_000);
    tick(2);
    expect(east.numTilesOwned()).toBe(0);
    expect(flow.attackFeedback(west)).toMatchObject([
      {
        state: "ended",
        reason: "completed",
        contactTile: tile(100, 0),
        advancedTiles: 1,
        spentTroops: 16,
        returnedTroops: 9_984,
      },
    ]);
    expect(west.outgoingAttacks()).toHaveLength(0);
    expect(west.troops()).toBe(199_984);
    tick();
    expect(flow.attackFeedback(west)).toEqual([]);
  });

  it.each([0, 0.5])(
    "distinguishes an empty request (%s) from a disconnected reserve",
    async (amount) => {
      const { west, order, tick, flow } = await quickBoard();
      order(west, 170, 45, amount);
      tick();
      expect(flow.attackFeedback(west)).toMatchObject([
        {
          state: "ended",
          reason: "insufficient_troops",
          availableTroops: west.troops(),
        },
      ]);
    },
  );

  it("reports a capped launch and a rejected reinforcement on an empty shore", async () => {
    const { west, tick, order, flow, tile } = await quickBoard({ river: true });
    const local = Math.floor((west.troops() * 100) / 199);
    order(west, 170, 35, west.troops());
    order(west, 150, 65, 4000);
    tick();
    expect(west.outgoingAttacks().map((a) => a.troops())).toEqual([local]);
    expect(flow.attackFeedback(west)).toMatchObject([
      { availableTroops: local, contactTile: tile(99, 35) },
      {
        reason: "cut_off",
        state: "ended",
        contactTile: tile(150, 65),
        spentTroops: 0,
        returnedTroops: 0,
        availableTroops: 0,
      },
    ]);
    expect(west.troops()).toBe(200_000 - local);
  });

  it("refuses a stale target across a river and an unreachable click without debiting either", async () => {
    const { west, order, flow, tick, tile, g } = await quickBoard({
      river: true,
    });
    order(west, 145, 140, 30_000);
    tick();
    order(west, 100, 30, 50_000);
    west.conquer(tile(100, 30));
    order(west, 170, 100, 50_000);
    expect(g.isWater(tile(170, 100))).toBe(true);
    const reserves = west.troops();
    tick();
    const receipts = flow
      .attackFeedback(west)
      .filter((r) => r.state === "ended");
    expect(receipts).toMatchObject([
      { reason: "target_lost", contactTile: tile(100, 30), returnedTroops: 0 },
      { reason: "no_path", contactTile: tile(170, 100), returnedTroops: 0 },
    ]);
    expect(west.troops()).toBe(reserves);
    expect(west.outgoingAttacks()).toHaveLength(1);
  });

  it.each([
    [15, 0, 15, "insufficient_troops"],
    [16, 1, 0, "completed"],
  ] as const)(
    "accounts for a final wilderness payment of %i",
    async (amount, count, returned, reason) => {
      const { west, order, tick, flow, tile } = await quickBoard({
        empty: true,
      });
      order(west, 170, 45, amount);
      tick();
      const [attack] = west.outgoingAttacks();
      tick();
      expect(flow.attackFeedback(west)).toMatchObject([
        {
          attackID: attack.id(),
          contactTile: tile(100, 45),
          advancedTiles: count,
          spentTroops: amount - returned,
          returnedTroops: returned,
          state: "ended",
          reason,
        },
      ]);
      expect(west.troops()).toBe(200_000 - amount + returned);
      expect(west.outgoingAttacks()).toHaveLength(0);
      tick();
      expect(flow.attackFeedback(west)).toEqual([]);
    },
  );

  it("reports actual payments without announcing the first contact", async () => {
    for (const row of [45, 155]) {
      const { west, east, order, tick, flow, draw, g } = await quickBoard();
      draw(east, 103, 45);
      order(west, 170, row, 100_000);
      tick(2);
      const [column] = west.outgoingAttacks();
      const [frame] = flow.attackFeedback(west);
      expect(frame.reason).toBe("advancing");
      expect(frame.state).toBe("advancing");
      expect(g.ownerID(frame.contactTile)).toBe(west.smallID());
      expect(frame.advancedTiles).toBe(west.numTilesOwned() - 20_000);
      expect(frame.spentTroops).toBeCloseTo(100_000 - column.troops());
      const reserve = west.troops();
      column.orderRetreat();
      column.executeRetreat();
      tick();
      const [end] = flow.attackFeedback(west);
      expect(end.state).toBe("ended");
      expect(end.returnedTroops).toBe(west.troops() - reserve);
      expect(end.returnedTroops).toBe(Math.floor(column.troops() * 0.75));
      expect(end.spentTroops + end.returnedTroops).toBeCloseTo(column.troops());
    }
  });

  it.each([
    ["even", 100_000, 45, []],
    ["moving through a guard", 100_000, 45, []],
    ["thin flank", 100_000, 155, ["breakthrough"]],
    ["stalled in a guard", 5_000, 45, ["heavy_defense"]],
    ["wilderness", 100_000, 45, []],
  ] as const)(
    "reports a sustained change once (%s)",
    async (mode, force, row, expected) => {
      const { west, east, order, tick, flow, draw } = await quickBoard({
        empty: mode === "wilderness",
      });
      if (mode !== "even" && mode !== "wilderness") draw(east, 103, 45);
      order(west, 170, row, force);
      tick();
      const signals: string[] = [];
      const samples: number[] = [];
      for (let step = 1; step <= 20; step++) {
        tick();
        const [frame] = flow.attackFeedback(west);
        if (!frame) break;
        samples.push(frame.advancedTiles);
        if (
          frame.reason === "heavy_defense" ||
          frame.reason === "breakthrough"
        ) {
          expect(step).toBeGreaterThanOrEqual(
            frame.reason === "heavy_defense" ? 10 : 3,
          );
          expect(flow.attackFeedback(west)[0]).toEqual(frame);
          signals.push(frame.reason);
        }
      }
      expect(signals, samples.join(",")).toEqual(expected);
    },
  );

  it.each(["wide first rank", "severed thrust", "one-cell pass"] as const)(
    "does not misread the shape of a %s",
    async (shape) => {
      const { g, west, east, tile, order, flow, tick } = await quickBoard();
      order(west, 170, 100, 10_000);
      tick();
      const [attack] = west.outgoingAttacks();
      const guard = shape === "one-cell pass";
      const count = guard ? 1 : 4;
      for (let step = 0; step < 15; step++) {
        flow.feedback.clear();
        for (let j = 0; j < count; j++) {
          const offset = count * step + j;
          const t =
            shape === "wide first rank"
              ? tile(100, offset)
              : tile(100 + offset, 100);
          west.conquer(t);
          flow.advanced(attack, t, 1);
          flow.feedback.advance(attack, t, 1, 1, guard ? 0.6 : -0.4);
        }
        if (shape === "severed thrust" && step === 1)
          east.conquer(tile(100, 100));
        flow.feedback.finishTick(g.map());
        expect(flow.attackFeedback(west)[0].reason).toBe("advancing");
      }
    },
  );

  it("recognizes a stall with waiting ticks, then a real breakthrough on the same order", async () => {
    const { g, west, tile, order, flow, tick } = await quickBoard();
    order(west, 170, 45, 10_000);
    tick();
    const [attack] = west.outgoingAttacks();
    const events: string[] = [];
    for (let step = 0; step < 20; step++) {
      const stalled = step < 10;
      const count = stalled ? Number(step % 3 !== 1) : 2;
      flow.feedback.clear();
      for (let j = 0; j < count; j++) {
        const t = stalled
          ? tile(100, 40 + step)
          : tile(101 + (step - 10) * 2 + j, 45);
        west.conquer(t);
        flow.feedback.advance(attack, t, 1, 1, stalled ? 0.3 : -0.4);
      }
      flow.feedback.wait(attack);
      flow.feedback.finishTick(g.map());
      const { reason } = flow.attackFeedback(west)[0];
      if (reason !== "advancing") events.push(reason);
    }
    expect(events).toEqual(["heavy_defense", "breakthrough"]);
  });
});
