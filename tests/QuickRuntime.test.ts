import { Executor } from "@openfront/engine/execution/ExecutionManager";
import type { Game } from "@openfront/engine/game/Game";
import { GameRunner } from "@openfront/engine/GameRunner";
import { createHash } from "node:crypto";
import { quickBoard } from "./util/QuickBoard";
import { restoreTestGame, roundTrip } from "./util/Snapshot";
import { UseRealAttackLogic } from "./util/TestConfig";

describe("quick-play turn input", () => {
  it("samples only at execution, preserves zero and clears a missing value", async () => {
    const { g } = await quickBoard();
    const runner = new GameRunner(
      g,
      new Executor(g, "game0001", "client01"),
      () => {},
    );
    g.config().quickFocusStrength = 61;
    runner.addTurn({ turnNumber: 0, intents: [] }, 0);
    runner.addTurn({ turnNumber: 1, intents: [] });
    expect(g.quickRuntime.focusStrength).toBe(61);
    expect(runner.executeNextTick()).toBe(true);
    expect(g.quickRuntime.focusStrength).toBe(0);
    expect(g.config().quickFocusStrength).toBe(0);
    expect(runner.executeNextTick()).toBe(true);
    expect(g.quickRuntime.focusStrength).toBeUndefined();
    expect(g.config().quickFocusStrength).toBeUndefined();
  });

  it("restores an independent slider through the original snapshot slot", async () => {
    const { g } = await quickBoard();
    g.quickRuntime.focusStrength = 0;
    const { restored, bytes, again } = await roundTrip(g, "big_plains");
    expect(Buffer.compare(bytes, again)).toBe(0);
    expect(restored.quickRuntime).not.toBe(g.quickRuntime);
    expect(restored.quickRuntime.focusStrength).toBe(0);
    restored.config().quickFocusStrength = 100;
    expect(restored.quickRuntime.focusStrength).toBe(100);
    expect(g.quickRuntime.focusStrength).toBe(0);
  });

  it("restores the locked front and subsequent turns during a guarded breakout", async () => {
    const { g, west, draw, order, tick } = await quickBoard();
    draw(west, 97, 25, 65);
    order(west, 150, 45, 100_000, 100);
    tick(4);

    const runner = (game: Game) =>
      new GameRunner(
        game,
        new Executor(game, "game0001", "client01"),
        () => {},
      );
    const live = runner(g);
    live.addTurn({ turnNumber: 0, intents: [] }, 0);
    expect(live.executeNextTick()).toBe(true);
    // Slider input remains serialized, independently of the active point order.
    const bytes = live.snapshot("4288fb3");
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      "93edfd4f006b36bc1249120be7ab97ca6a0b46a0c8264195a53d99d64e4bf5f5",
    );
    const game = await restoreTestGame(bytes, "big_plains", UseRealAttackLogic);
    const loaded = runner(game);
    expect(game.quickRuntime.focusStrength).toBe(0);
    expect(Buffer.compare(loaded.snapshot("4288fb3"), bytes)).toBe(0);

    const trace = createHash("sha256");
    const inputs = [undefined, 30, 100, 0, 50, 100, undefined];
    for (const [i, strength] of inputs.entries()) {
      for (const current of [live, loaded]) {
        current.addTurn({ turnNumber: i + 1, intents: [] }, strength);
        expect(current.executeNextTick()).toBe(true);
      }
      const saved = loaded.snapshot("4288fb3");
      expect(Buffer.compare(live.snapshot("4288fb3"), saved)).toBe(0);
      trace.update(saved);
    }
    expect(trace.digest("hex")).toBe(
      "cfd49157e1af23db5420f2b3542a1b38e005ff3705041e192dbbca210ecaf493",
    );
  });

  it("does not apply a local slider in classic mode", async () => {
    const { g } = await quickBoard({ classic: true });
    const runner = new GameRunner(
      g,
      new Executor(g, "game0001", "client01"),
      () => {},
    );
    runner.addTurn({ turnNumber: 0, intents: [] }, 100);
    expect(runner.executeNextTick()).toBe(true);
    expect(g.quickRuntime.focusStrength).toBeUndefined();
  });
});
