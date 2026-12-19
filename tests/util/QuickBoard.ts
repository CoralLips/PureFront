import {
  PlayerInfo,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import type { GuardPaint } from "@openfront/engine-api/game/QuickGuard";
import { Executor } from "@openfront/engine/execution/ExecutionManager";
import type { Player } from "@openfront/engine/game/Game";
import { setup } from "./Setup";
import { UseRealAttackLogic } from "./TestConfig";

// This fixture exposes g.troopFlow. Pin the classic implementation on
// construction so snapshot round trips recreate the same engine as well.
export class QuickTroopFlowConfig extends UseRealAttackLogic {
  override flowV2 = false;
}

// Two 20,000-cell territories, 20,000 displayed troops each. No growth,
// decisions, protection or extra executions during these combat comparisons.
export async function quickBoard({
  classic = false,
  river = false,
  empty = false,
} = {}) {
  const g = await setup(
    "big_plains",
    { customAllianceDuration: 0, disabledUnits: Object.values(UnitType) },
    [
      new PlayerInfo("West", PlayerType.Human, "client01", "player01"),
      new PlayerInfo("East", PlayerType.Human, "client02", "player02"),
    ],
    undefined,
    QuickTroopFlowConfig,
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
