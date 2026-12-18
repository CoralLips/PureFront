import { PlayerInfo, PlayerType } from "@openfront/engine-api/game/GameTypes";
import { GameMapImpl } from "@openfront/engine-lib/game/GameMapImpl";
import { Executor } from "@openfront/engine/execution/ExecutionManager";
import { PlayerExecution } from "@openfront/engine/execution/PlayerExecution";
import { createGame } from "@openfront/engine/game/GameImpl";
import { expect, it } from "vitest";
import { quickBoard } from "./util/QuickBoard";

function plains(width: number, height: number) {
  const size = width * height;
  return new GameMapImpl(
    width,
    height,
    new Uint8Array(size).fill(0x80 | 5),
    size,
  );
}

// The original large-map report. 1.6M cells versus 400k. The engine
// stores ten units per displayed soldier. Include normal recruitment.
async function battle(sent: number, defense: "even" | "face" | "flank") {
  const { g: template } = await quickBoard();
  const game = createGame(
    [
      new PlayerInfo("West", PlayerType.Human, "client01", "player01"),
      new PlayerInfo("East", PlayerType.Human, "client02", "player02"),
    ],
    [],
    plains(2000, 1000),
    plains(1000, 500),
    template.config(),
  );
  game.endSpawnPhase();
  const west = game.player("player01"),
    east = game.player("player02");
  game.forEachTile((t) => (game.x(t) < 1600 ? west : east).conquer(t));
  west.setTroops(10_400_000);
  east.setTroops(4_200_000);
  const tick = () => game.executeNextTick();
  tick();
  const executor = new Executor(game, "game0001", "client01");
  const point = game.ref(1603, 245);
  if (defense !== "even")
    game.addExecution(
      executor.createExec({
        type: "attack",
        clientID: "client02",
        targetID: east.id(),
        focusTile: point,
        troops: east.troops(),
        focusStrength: 100,
        paint: "quick",
      }),
    );
  for (let i = 0; i < 18; i++) tick();
  if (defense !== "even") {
    const mean = east.troops() / east.numTilesOwned();
    expect(game.troopFlow!.density(east, point) / mean).toBeCloseTo(4, 8);
    expect(
      game.troopFlow!.density(east, game.ref(1603, 765)) / mean,
    ).toBeCloseTo(0.3, 8);
  }
  const row = defense === "flank" ? 765 : 245;
  game.addExecution(new PlayerExecution(west));
  game.addExecution(new PlayerExecution(east));
  game.addExecution(
    executor.createExec({
      type: "attack",
      clientID: "client01",
      targetID: east.id(),
      focusTile: game.ref(1900, row),
      troops: sent * 10,
      focusStrength: 100,
    }),
  );
  tick();
  const [column] = west.outgoingAttacks();
  expect(column.troops()).toBe(sent * 10);
  const start = west.numTilesOwned();
  for (let i = 0; i < 10; i++) tick();
  const area = west.numTilesOwned() - start;
  const cost = (sent * 10 - column.troops()) / (area * 10);
  let total = 0;
  east.tiles().forEach((t) => (total += game.troopFlow!.density(east, t)));
  expect(total).toBeCloseTo(east.troops(), 3);
  return { area, cost };
}

it("breaks through a fully charged line with overwhelming force but rewards flanking at parity", async () => {
  const even = await battle(420_000, "even");
  const face = await battle(420_000, "face");
  const flank = await battle(420_000, "flank");
  expect(face.area).toBeLessThan(even.area * 0.75);
  expect(face.cost).toBeGreaterThan(even.cost * 1.25);
  expect(flank.area).toBeGreaterThan(even.area);
  expect(flank.cost).toBeLessThan(even.cost);
  const open = await battle(1_000_000, "even");
  const assault = await battle(1_000_000, "face");
  expect(assault.area).toBeGreaterThan(open.area * 0.65);
  expect(assault.area).toBeLessThan(open.area);
  expect(assault.area).toBeGreaterThan(face.area * 2);
  expect(assault.cost).toBeLessThan(face.cost);
}, 60_000);
