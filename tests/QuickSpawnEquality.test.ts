import { TileRef } from "@openfront/engine-api/game/GameMap";
import { GameType, PlayerType } from "@openfront/engine-api/game/GameTypes";
import { EngineConfig } from "@openfront/engine/configuration/EngineConfig";
import { SpawnExecution } from "@openfront/engine/execution/SpawnExecution";
import { getSpawnTiles } from "@openfront/engine/execution/Util";
import { Game } from "@openfront/engine/game/Game";
import { describe, expect, it } from "vitest";
import { playerInfo, setup } from "./util/Setup";

async function board(gameType = GameType.Singleplayer, quickPlay = true) {
  const game = await setup(
    "plains",
    { gameType },
    [],
    undefined,
    EngineConfig,
    false,
  );
  game.config().quickPlay = quickPlay;
  return game;
}

function spawn(game: Game, type: PlayerType, tile?: TileRef) {
  const info = playerInfo(type, type);
  const exec = new SpawnExecution(
    "quick-spawn",
    info,
    tile,
    type === PlayerType.Human,
  );
  exec.init(game, 0);
  exec.tick(0);
  return game.player(info.id);
}

describe("Quick Play starting territory", () => {
  it("gives an edge nation and a corner human equal territory, cap and growth", async () => {
    const game = await board();
    const edge = game.ref(0, 50);
    const corner = game.ref(0, 0);
    const nation = spawn(game, PlayerType.Nation, edge);
    const human = spawn(game, PlayerType.Human, corner);
    for (const [player, center] of [
      [nation, edge],
      [human, corner],
    ] as const) {
      expect(player.spawnTile()).toBe(center);
      expect(player.numTilesOwned()).toBe(52);
      expect(
        game.bfs(center, (_, tile) => game.owner(tile) === player).size,
      ).toBe(52);
    }
    const config = game.config();
    expect(config.maxTroops(human)).toBe(config.maxTroops(nation));
    expect(config.troopIncreaseRate(human)).toBe(
      config.troopIncreaseRate(nation),
    );
    expect(human.canAttackPlayer(nation)).toBe(false);
    expect(nation.canAttackPlayer(human)).toBe(false);
  });

  it("retains an unobstructed spawn exactly", async () => {
    const game = await board();
    const center = game.ref(50, 50);
    const original = getSpawnTiles(game, center, false);
    expect(original).toHaveLength(52);
    expect(Array.from(spawn(game, PlayerType.Human, center).tiles())).toEqual(
      original,
    );
  });

  it("fills reachable land without crossing water, impassable terrain or enemy tiles", async () => {
    const game = await board();
    const enemy = game.addPlayer(playerInfo("enemy", PlayerType.Nation));
    for (let y = 0; y < game.height(); y++) {
      const t = game.ref(50, y);
      if (y < 50) game.map().setWater(t);
      else if (y === 50) game.map().setMagnitude(t, 31);
      else enemy.conquer(t);
    }
    const player = spawn(game, PlayerType.Human, game.ref(49, 50));
    expect(player.numTilesOwned()).toBe(52);
    expect([...player.tiles()].every((t) => game.x(t) < 50)).toBe(true);
    expect(enemy.numTilesOwned()).toBe(49);
  });

  it("stops when only a small connected island is available", async () => {
    const game = await board();
    for (let i = 0; i < 3; i++) {
      game.map().setWater(game.ref(i, 3));
      game.map().setWater(game.ref(3, i));
    }
    const player = spawn(game, PlayerType.Nation, game.ref(2, 2));
    expect(player.numTilesOwned()).toBe(9);
    expect(
      [...player.tiles()].every((t) => game.x(t) < 3 && game.y(t) < 3),
    ).toBe(true);
  });

  it("allows a random AI spawn on a narrow strip of land", async () => {
    const game = await board();
    game.forEachTile((t) => {
      if (game.x(t) % 4 === 0) game.map().setWater(t);
    });
    const player = spawn(game, PlayerType.Nation);
    expect(player.numTilesOwned()).toBe(52);
    const center = player.spawnTile()!;
    expect(game.bfs(center, (_, t) => game.owner(t) === player).size).toBe(52);
  });

  it("rejects invalid centers and a late intent without moving the player", async () => {
    const game = await board();
    const water = game.ref(1, 0);
    game.map().setWater(water);
    const player = spawn(game, PlayerType.Human, water);
    expect(player.hasSpawned()).toBe(false);
    expect(game.inSpawnPhase()).toBe(true);
    spawn(game, PlayerType.Human, game.ref(0, 0));
    expect(game.inSpawnPhase()).toBe(false);
    spawn(game, PlayerType.Human, game.ref(90, 90));
    expect(player.spawnTile()).toBe(game.ref(0, 0));
    expect(player.numTilesOwned()).toBe(52);
  });

  it.each([GameType.Singleplayer, GameType.Public, GameType.Private])(
    "retains the classic clipped footprint in %s",
    async (gameType) => {
      const game = await board(gameType, gameType !== GameType.Singleplayer);
      expect(game.config().quickPlay).toBe(false);
      const player = spawn(game, PlayerType.Human, game.ref(0, 0));
      expect(player.numTilesOwned()).toBe(13);
    },
  );
});
