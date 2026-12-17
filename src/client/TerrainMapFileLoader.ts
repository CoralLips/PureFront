import { GameMapSize, GameMapType } from "@openfront/engine-api/game/GameTypes";
import type { MapFiles } from "@openfront/engine-api/game/MapFiles";
import {
  loadTerrainMap,
  TerrainMapData,
} from "@openfront/engine-lib/game/TerrainMapLoader";
import { assetUrl } from "@openfront/shared/AssetUrls";
import { FetchGameMapLoader } from "@openfront/shared/FetchGameMapLoader";
import { loadMapFiles } from "@openfront/shared/GameMapLoader";
import { prepareQuickMap } from "./QuickPlayMap";

export const terrainMapFileLoader = new FetchGameMapLoader((path) =>
  assetUrl(`maps/${path}`),
);

const terrainMaps = new Map<string, TerrainMapData>();

// Retain only the current selection. A standard map has millions of tiles.
// The preview and both game clients share the download and mainland search,
// but loadTerrainMap and the worker transfer each need their own buffers.
let quickMap: { key: string; files: Promise<MapFiles> } | undefined;

export async function loadQuickMapFiles(
  map: GameMapType,
  mapSize: GameMapSize,
): Promise<MapFiles> {
  const key = `${map}:${mapSize}`;
  if (quickMap?.key !== key) {
    const files = loadMapFiles(terrainMapFileLoader, map, mapSize).then(
      prepareQuickMap,
    );
    quickMap = { key, files };
    void files.catch(() => {
      if (quickMap?.files === files) quickMap = undefined;
    });
  }
  return structuredClone(await quickMap.files);
}

/** Quick play has its own coastline, independent of the regular map cache. */
export async function loadCachedTerrainMap(
  map: GameMapType,
  mapSize: GameMapSize,
  quickPlay = false,
): Promise<TerrainMapData> {
  if (quickPlay) return loadTerrainMap(await loadQuickMapFiles(map, mapSize));
  const key = `${map}:${mapSize}`;
  const cached = terrainMaps.get(key);
  if (cached !== undefined) return cached;
  const files = await loadMapFiles(terrainMapFileLoader, map, mapSize);
  const terrain = await loadTerrainMap(files);
  terrainMaps.set(key, terrain);
  return terrain;
}
