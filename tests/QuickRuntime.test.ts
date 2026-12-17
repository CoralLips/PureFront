import { Executor } from "@openfront/engine/execution/ExecutionManager";
import { GameRunner } from "@openfront/engine/GameRunner";
import { quickBoard } from "./util/QuickBoard";
import { roundTrip } from "./util/Snapshot";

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
