import { GameMapSize } from "@openfront/engine-api/game/GameTypes";
import type {
  MapFiles,
  MapMetadata,
} from "@openfront/engine-api/game/MapFiles";

// Packed terrain from map-generator's packTerrain. Impassable terrain has
// the land bit set, but doesn't participate in attacks or the victory count.
const LAND = 0x80;
const SHORE = 0x40;
const OCEAN = 0x20;
const MAGNITUDE = 0x1f;

function playable(tile: number): boolean {
  return (tile & LAND) !== 0 && (tile & MAGNITUDE) !== MAGNITUDE;
}

function neighbors(
  i: number,
  width: number,
  size: number,
  visit: (n: number) => void,
) {
  const x = i % width;
  if (x > 0) visit(i - 1);
  if (x + 1 < width) visit(i + 1);
  if (i >= width) visit(i - width);
  if (i + width < size) visit(i + width);
}

// Store the components back to back in one queue. Keeping the first longest
// range also breaks ties identically on the page and the simulation worker.
function mainland(data: Uint8Array, width: number, queue: Int32Array) {
  const seen = new Uint8Array(data.length);
  let tail = 0;
  let start = 0;
  let count = 0;
  const visit = (i: number) => {
    if (seen[i] || !playable(data[i])) return;
    seen[i] = 1;
    queue[tail++] = i;
  };
  for (let i = 0; i < data.length; i++) {
    if (seen[i] || !playable(data[i])) continue;
    const first = tail;
    visit(i);
    for (let head = first; head < tail; head++) {
      neighbors(queue[head], width, data.length, visit);
    }
    if (tail - first > count) {
      start = first;
      count = tail - first;
    }
  }
  if (count === 0) throw new Error("Quick-play map has no playable land");
  for (let i = 0; i < tail; i++) {
    if (i < start || i >= start + count) data[queue[i]] = 0;
  }
  return count;
}

// Removing an island must also remove its bright outline and shallow-water
// halo. Flood out from the surviving coast using the generator's depth scale.
function refreshWater(data: Uint8Array, width: number, queue: Int32Array) {
  let tail = 0;
  // Continue the ocean across removed islands. Islands in enclosed lakes
  // must remain lake water, so seed only from the original ocean coast.
  const flood = (i: number) => {
    if (data[i] & (LAND | OCEAN)) return;
    data[i] |= OCEAN;
    queue[tail++] = i;
  };
  for (let i = 0; i < data.length; i++) {
    if ((data[i] & (OCEAN | SHORE)) === (OCEAN | SHORE)) queue[tail++] = i;
  }
  for (let head = 0; head < tail; head++) {
    neighbors(queue[head], width, data.length, flood);
  }
  tail = 0;
  let depth = 0;
  const visit = (i: number) => {
    if ((data[i] & LAND) !== 0 || (data[i] & MAGNITUDE) !== MAGNITUDE) return;
    data[i] = (data[i] & OCEAN) | (depth === 0 ? SHORE : Math.ceil(depth / 2));
    queue[tail++] = i;
  };
  for (let i = 0; i < data.length; i++) {
    if (!(data[i] & LAND)) data[i] = (data[i] & OCEAN) | MAGNITUDE;
    else if (playable(data[i]) && data[i] & SHORE) queue[tail++] = i;
  }
  // Depth 31 doubles as the unvisited marker. Beyond 60 steps the
  // packed depth is saturated, so the rest of the ocean is already done.
  for (let head = 0; head < tail && depth <= 60; depth++) {
    const end = tail;
    for (; head < end; head++)
      neighbors(queue[head], width, data.length, visit);
  }
  // Match the generator's deep-water border around unplayable terrain.
  const deepen = (i: number) => {
    if (!(data[i] & LAND)) data[i] = (data[i] & ~MAGNITUDE) | 10;
  };
  for (let i = 0; i < data.length; i++) {
    if (data[i] === (LAND | MAGNITUDE))
      neighbors(i, width, data.length, deepen);
  }
}

function checkSize(
  data: Uint8Array | undefined,
  meta: MapMetadata,
): asserts data is Uint8Array {
  if (!data || data.length !== meta.width * meta.height) {
    throw new Error("Invalid quick-play terrain dimensions");
  }
}

/** Make an owned copy: both loadTerrainMap and transferring buffers to a worker consume it. */
export function prepareQuickMap(files: MapFiles): MapFiles {
  const result = structuredClone(files);
  const { manifest } = result;
  const compact = files.mapSize === GameMapSize.Compact;
  const data = compact ? result.map4xBin : result.mapBin;
  const mini = compact ? result.map16xBin : result.map4xBin;
  const fullMeta = compact ? manifest.map4x : manifest.map;
  const miniMeta = compact ? manifest.map16x : manifest.map4x;
  checkSize(data, fullMeta);
  checkSize(mini, miniMeta);
  const queue = new Int32Array(data.length);
  const count = mainland(data, fullMeta.width, queue);
  if (count !== fullMeta.num_land_tiles) {
    fullMeta.num_land_tiles = count;
    refreshWater(data, fullMeta.width, queue);
    // A miniature land tile represents four adjacent land tiles. A thin
    // bridge may vanish at this scale, so never select a second mainland.
    let kept = 0;
    for (let i = 0; i < mini.length; i++) {
      if (!playable(mini[i])) continue;
      const x = i % miniMeta.width;
      const y = Math.floor(i / miniMeta.width);
      if (playable(data[2 * y * fullMeta.width + 2 * x])) kept++;
      else mini[i] = 0;
    }
    if (kept !== miniMeta.num_land_tiles) {
      miniMeta.num_land_tiles = kept;
      refreshWater(mini, miniMeta.width, queue);
    }
  }

  // Let the engine pick spaced, playable starts for every nation, including
  // fallback names whose original capital may now be in the sea.
  for (const nation of manifest.nations) delete nation.coordinates;
  for (const nation of manifest.additionalNations ?? [])
    delete nation.coordinates;
  return result;
}
