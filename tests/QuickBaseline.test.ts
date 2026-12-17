import { GameUpdateType } from "@openfront/engine-api/game/GameUpdates";
import { snapshotGame } from "@openfront/engine/snapshot/GameSnapshot";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { quickBoard } from "./util/QuickBoard";
import { expectSnapshotRoundTrip } from "./util/Snapshot";

// Golden traces recorded before the architecture split, commit 4288fb3.
// Keep the tick-by-tick order (including the first, dispatch-only tick).
// Never update these snapshots to make a refactor pass.
const scenarios = [
  "ordinary",
  "focused",
  "flank",
  "held",
  "line",
  "breakout",
  "split",
  "live-slider",
  "wilderness",
  "classic",
] as const;

describe("quick-play behavior at the refactor boundary", () => {
  it.each(scenarios)("%s", async (scenario) => {
    const { g, west, east, tick, flow, order, draw } = await quickBoard({
      classic: scenario === "classic",
      empty: scenario === "wilderness",
    });
    if (scenario === "held" || scenario === "flank") draw(east, 103, 45);
    else if (scenario === "line") draw(east, 103, 25, 65);
    else if (scenario === "breakout") draw(west, 97, 45);
    else tick(30);

    const wild = scenario === "wilderness";
    const focus = scenario === "ordinary" ? 0 : 100;
    const y = scenario === "flank" ? 155 : 45;
    order(
      west,
      scenario === "focused" ? 110 : 170,
      y,
      wild ? 5_000 : 100_000,
      focus,
    );
    if (scenario === "split") order(west, 170, 155, 50_000);
    tick();
    const trace = createHash("sha256");
    const counts: number[] = [];
    let lastSnapshot = "";
    for (let i = 1; i <= 25; i++) {
      if (scenario === "live-slider") {
        if (i === 3) g.config().quickFocusStrength = 0;
        if (i === 7) g.config().quickFocusStrength = 95;
        if (i === 14) g.config().quickFocusStrength = 100;
      }
      const updates = tick();
      const attacks = west
        .outgoingAttacks()
        .map((a) => [a.troops(), a.clusteredPositions()]);
      const area = west.numTilesOwned() - 20_000;
      trace.update(
        JSON.stringify([
          area,
          west.troops(),
          east.troops(),
          attacks,
          updates[GameUpdateType.QuickOccupation],
          updates[GameUpdateType.QuickEnclosure],
          updates[GameUpdateType.QuickRally],
        ]),
      );
      const density = flow?.view();
      if (density) trace.update(density);
      if (i === 1 || i === 10 || i === 20 || i === 25) {
        counts.push(area);
        const bytes = snapshotGame(g);
        trace.update(bytes);
        lastSnapshot = createHash("sha256").update(bytes).digest("hex");
      }
    }
    const paid =
      200_000 -
      west.troops() -
      west.outgoingAttacks().reduce((sum, a) => sum + a.troops(), 0);
    expect({
      cells: counts,
      spent: paid / 10,
      defender: east.troops() / 10,
      trace: trace.digest("hex"),
      lastSnapshot,
    }).toMatchSnapshot();
    if (
      scenario === "live-slider" ||
      scenario === "breakout" ||
      scenario === "focused"
    )
      await expectSnapshotRoundTrip(g, "big_plains", 10);
  });
});
