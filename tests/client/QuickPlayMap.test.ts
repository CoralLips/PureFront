// @vitest-environment node
import { GameMapSize, GameMapType } from "@openfront/engine-api/game/GameTypes";
import type { MapFiles } from "@openfront/engine-api/game/MapFiles";
import type { InitMessage } from "@openfront/engine-api/worker/WorkerMessages";
import { loadTerrainMap } from "@openfront/engine-lib/game/TerrainMapLoader";
import {
  loadMapFiles,
  mapFilesTransfer,
} from "@openfront/shared/GameMapLoader";
import { afterEach, expect, it, vi } from "vitest";
import { prepareQuickMap } from "../../src/client/QuickPlayMap";
import {
  loadCachedTerrainMap,
  terrainMapFileLoader,
} from "../../src/client/TerrainMapFileLoader";
import {
  QUICK_LAND_TILES,
  QUICK_MAPS,
  quickMapFor,
  quickOpponentCount,
} from "../../src/client/utilities/GameConfigHelpers";
import { WorkerClient } from "../../src/client/WorkerClient";
import { NodeGameMapLoader } from "../perf/fullgame/NodeGameMapLoader";
import { scriptedGameStart } from "../util/ScriptedGame";

const compact = GameMapSize.Compact;
const normal = GameMapSize.Normal;
const maps = new NodeGameMapLoader("resources/maps");
let posted: MapFiles;

vi.mock("@openfront/engine/worker/Worker.worker?worker&inline", () => ({
  default: class extends EventTarget {
    postMessage(message: InitMessage, transfer: ArrayBuffer[]) {
      posted = structuredClone(message, { transfer }).map;
      this.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "initialized", id: message.id },
        }),
      );
    }
    terminate() {}
  },
}));

function islands(): MapFiles {
  // A 2x2 island at the left, void below it, and a 4x4 mainland at the right.
  const land = 0xc7;
  const sea = 0x60;
  const wall = 0x9f;
  const top = [land, land, sea, sea, land, 128, 129, 130];
  const bottom = [wall, wall, sea, sea, land, 128, 129, 130];
  return {
    map: GameMapType.Asia,
    mapSize: compact,
    map4xBin: Uint8Array.from([...top, ...top, ...bottom, ...bottom]),
    map16xBin: Uint8Array.from([land, sea, land, 130, wall, sea, land, 130]),
    manifest: {
      name: "islands",
      map: { width: 16, height: 8, num_land_tiles: 80 },
      map4x: { width: 8, height: 4, num_land_tiles: 20 },
      map16x: { width: 4, height: 2, num_land_tiles: 5 },
      nations: [{ name: "Main", flag: "a", coordinates: [8, 2] }],
      additionalNations: [{ name: "Island", coordinates: [0, 0] }],
    },
  };
}

afterEach(() => vi.restoreAllMocks());

it("preserves land, void and country identities, removing the island at both scales", () => {
  const original = islands();
  const quick = prepareQuickMap(original);
  expect(quick.manifest.map4x.num_land_tiles).toBe(16);
  expect(quick.manifest.map16x.num_land_tiles).toBe(4);
  expect(quick.map4xBin!.slice(0, 8)).toEqual(
    Uint8Array.of(0x22, 0x21, 0x21, 0x60, 0xc7, 128, 129, 130),
  );
  expect(quick.map4xBin![16]).toBe(0x9f);
  expect(quick.map16xBin).toEqual(
    Uint8Array.of(0x2a, 0x60, 0xc7, 130, 0x9f, 0x6a, 0xc7, 130),
  );
  expect(quick.manifest.nations).toEqual([{ name: "Main", flag: "a" }]);
  expect(quick.manifest.additionalNations).toEqual([{ name: "Island" }]);
  expect(prepareQuickMap(quick)).toEqual(quick);
  structuredClone(quick, { transfer: mapFilesTransfer(quick) });
  expect(original).toEqual(islands());
});

it("keeps an enclosed lake separate from the ocean when an island is removed", () => {
  const files = islands();
  files.map4xBin = files.map4xBin!.map((tile) => (tile === 0x60 ? 0x40 : tile));
  files.map16xBin = files.map16xBin!.map((tile) =>
    tile === 0x60 ? 0x40 : tile,
  );
  const quick = prepareQuickMap(files);
  expect(quick.map4xBin![0]).toBe(2);
  expect(quick.map16xBin![0]).toBe(10);
});

it("keeps the first tied landmass without crossing row ends, diagonals or void", () => {
  const files = islands();
  files.map4xBin = Uint8Array.of(0, 0, 0, 192, 192, 159, 192, 0);
  files.map16xBin = Uint8Array.of(0, 0);
  files.manifest.map4x = { width: 4, height: 2, num_land_tiles: 3 };
  files.manifest.map16x = { width: 2, height: 1, num_land_tiles: 0 };
  const quick = prepareQuickMap(files);
  expect(quick.manifest.map4x.num_land_tiles).toBe(1);
  expect(quick.map4xBin![3]).toBe(192);
  expect(quick.map4xBin![5]).toBe(159);
  expect(quick.map4xBin![4] & 128).toBe(0);
  expect(quick.map4xBin![6] & 128).toBe(0);
});

it("rejects malformed or unplayable maps before passing them to the engine", () => {
  expect(() => prepareQuickMap({ ...islands(), map16xBin: undefined })).toThrow(
    /dimensions/,
  );
  const empty = islands();
  empty.map4xBin!.fill(0x9f);
  expect(() => prepareQuickMap(empty)).toThrow(/no playable land/);
});

it.each([GameMapType.Asia, GameMapType.Korea])(
  "isolates quick and normal terrain caches in either loading order on %s",
  async (map) => {
    const load = vi
      .spyOn(terrainMapFileLoader, "getMapData")
      .mockImplementation((name) => maps.getMapData(name));
    const quickFirst = map === GameMapType.Asia;
    await loadCachedTerrainMap(map, compact, quickFirst);
    await loadCachedTerrainMap(map, compact, !quickFirst);
    const regular = await loadCachedTerrainMap(map, compact);
    const quick = await loadCachedTerrainMap(map, compact, true);
    expect(load).toHaveBeenCalledTimes(2);
    expect(quick.gameMap.numLandTiles()).toBeLessThan(
      regular.gameMap.numLandTiles(),
    );
    expect(regular.nations.some((n) => n.coordinates)).toBe(true);
    expect(quick.nations.some((n) => n.coordinates)).toBe(false);
  },
);

it.each(
  QUICK_MAPS.flatMap((map) => [normal, compact].map((size) => ({ map, size }))),
)(
  "makes all playable land reachable by ground on $map ($size)",
  async ({ map, size }) => {
    const source = await loadMapFiles(maps, map, size);
    const { gameMap, miniGameMap } = await loadTerrainMap(
      prepareQuickMap(source),
    );
    const meta = size === normal ? source.manifest.map : source.manifest.map4x;
    const full = size === normal ? source.mapBin! : source.map4xBin!;
    expect(gameMap.width()).toBe(meta.width);
    expect(gameMap.height()).toBe(meta.height);
    const start = full.findIndex(
      (_, i) => gameMap.isLand(i) && !gameMap.isImpassable(i),
    );
    const reachable = gameMap.bfs(
      start,
      (m, i) => m.isLand(i) && !m.isImpassable(i),
    );
    expect(reachable.size).toBe(gameMap.numLandTiles());
    if (size === normal) {
      expect(QUICK_LAND_TILES[quickMapFor(map)]).toBe(reachable.size);
      expect(quickOpponentCount(map)).toBe(
        Math.round(reachable.size / 60_000) - 1,
      );
    }
    expect(reachable.size).toBeGreaterThan(meta.num_land_tiles * 0.8);
    let kept = 0;
    let orphaned = 0;
    miniGameMap.forEachTile((i) => {
      if (!miniGameMap.isLand(i) || miniGameMap.isImpassable(i)) return;
      kept++;
      const tile = gameMap.ref(2 * miniGameMap.x(i), 2 * miniGameMap.y(i));
      if (!reachable.has(tile)) orphaned++;
    });
    expect(orphaned).toBe(0);
    expect(kept).toBe(miniGameMap.numLandTiles());
  },
);

it.each([
  { size: compact, quick: false },
  { size: compact, quick: true },
  { size: normal, quick: true },
])(
  "sends the terrain shown on screen to the worker ($size, quick=$quick)",
  async ({ size, quick }) => {
    const load = vi
      .spyOn(terrainMapFileLoader, "getMapData")
      .mockImplementation((name) => maps.getMapData(name));
    const map = GameMapType.Lemnos;
    const rendered = await loadCachedTerrainMap(map, size, quick);
    const start = scriptedGameStart({ gameMap: map, gameMapSize: size });
    const client = new WorkerClient(start, undefined, undefined, quick);
    await client.initialize();
    client.cleanup();
    const full = size === normal ? posted.mapBin! : posted.map4xBin!;
    const mini = size === normal ? posted.map4xBin! : posted.map16xBin!;
    const meta = size === normal ? posted.manifest.map : posted.manifest.map4x;
    expect(posted.mapSize).toBe(size);
    expect(full.length).toBe(
      rendered.gameMap.width() * rendered.gameMap.height(),
    );
    expect(full.every((b, i) => rendered.gameMap.terrainByte(i) === b)).toBe(
      true,
    );
    expect(
      mini.every((b, i) => rendered.miniGameMap.terrainByte(i) === b),
    ).toBe(true);
    expect(meta.num_land_tiles).toBe(rendered.gameMap.numLandTiles());
    expect(posted.manifest.nations.some((n) => n.coordinates)).toBe(!quick);
    if (quick) {
      const again = await loadCachedTerrainMap(map, size, true);
      expect(again.gameMap.numLandTiles()).toBe(meta.num_land_tiles);
      expect(load).toHaveBeenCalledOnce();
    }
  },
);

it("retries failed previews and shares an in-flight load only for the selected size", async () => {
  const map = GameMapType.Caucasus;
  const load = vi
    .spyOn(terrainMapFileLoader, "getMapData")
    .mockImplementationOnce(() => {
      throw new Error("unavailable");
    })
    .mockImplementation((name) => maps.getMapData(name));
  await expect(loadCachedTerrainMap(map, normal, true)).rejects.toThrow(
    "unavailable",
  );
  const [preview, game] = await Promise.all([
    loadCachedTerrainMap(map, normal, true),
    loadCachedTerrainMap(map, normal, true),
  ]);
  expect(load).toHaveBeenCalledTimes(2);
  expect(preview.miniGameMap.numLandTiles()).toBe(
    game.miniGameMap.numLandTiles(),
  );
  const saved = await loadCachedTerrainMap(map, compact, true);
  expect(saved.gameMap.width()).toBe(game.miniGameMap.width());
  await loadCachedTerrainMap(map, normal, true);
  expect(load).toHaveBeenCalledTimes(4);
});
