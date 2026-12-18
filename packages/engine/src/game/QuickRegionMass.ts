import type { Player } from "./Game";
import type { LandSplit } from "./QuickLandLinks";
import type { QuickLandTraversal } from "./QuickLandTraversal";
import {
  MAX_LOCAL_DENSITY_RATIO,
  MIN_LOCAL_DENSITY_RATIO,
  limitRegionMass,
} from "./QuickReserveLimits";

export type Region = { troops: number; numTiles: number };

type Group = Region & { start: number; end: number; min: number; max: number };

// Each army pays whole units. Inside a region its continuous density can
// still be fractional. At a split, round cumulative totals (not individual
// cells) so that taking the last tile of either piece is an exact debit.
function partitionMass(
  player: Player,
  land: QuickLandTraversal,
  mass: Float64Array,
) {
  const labels = land.links.islandLabels(player);
  const groups = new Map<number, Group>();
  const tiles = player.tiles();
  tiles.forEach((t) => {
    const id = labels?.[t] ?? 0;
    let group = groups.get(id);
    if (!group)
      groups.set(
        id,
        (group = {
          troops: 0,
          numTiles: 0,
          start: 0,
          end: 0,
          min: Infinity,
          max: 0,
        }),
      );
    group.min = Math.min(group.min, mass[t]);
    group.max = Math.max(group.max, mass[t]);
    group.troops += mass[t];
    group.numTiles++;
  });
  let next = 0;
  for (const group of groups.values()) {
    group.start = group.end = next;
    next += group.numTiles;
  }
  // As with a flood, consume the scratch queue before another traversal.
  const order = land.order;
  tiles.forEach((t) => {
    const group = groups.get(labels?.[t] ?? 0);
    if (group) order[group.end++] = t;
  });
  return groups;
}

export function balanceRegions(
  player: Player,
  recorded: number,
  land: QuickLandTraversal,
  mass: Float64Array,
) {
  // On an intact continent the common case only needs a single scan.
  if (!land.links.hasIslands(player)) {
    const count = player.numTilesOwned();
    const mean = recorded / count;
    const low = mean * MIN_LOCAL_DENSITY_RATIO - 1e-9;
    const high = mean * MAX_LOCAL_DENSITY_RATIO + 1e-9;
    let outside = false;
    let index = 0;
    player.tiles().forEach((t) => {
      const value = mass[t];
      if (value < low || value > high) outside = true;
      land.order[index++] = t;
    });
    if (outside) limitRegionMass(mass, land.order, count, mean);
    return;
  }
  const groups = partitionMass(player, land, mass);
  for (const { troops, numTiles, start, end, min, max } of groups.values()) {
    const mean = Math.round(troops) / numTiles;
    if (
      min >= mean * MIN_LOCAL_DENSITY_RATIO - 1e-9 &&
      max <= mean * MAX_LOCAL_DENSITY_RATIO + 1e-9
    )
      continue;
    limitRegionMass(mass, land.order.subarray(start, end), numTiles, mean);
  }
}

// Settle whole soldiers only at the broken bridge. The mainland keeps its
// label, so removing a one-cell pocket need never rescan a continent.
export function splitReserve(
  mass: Float64Array,
  split: LandSplit,
  regions?: Map<number, Region>,
) {
  const retained = regions?.get(split.retained);
  const bridge = split.edges.get(split.retained)!;
  let remainder = 0;
  for (const [label, cells] of split.detached) {
    let troops = 0;
    for (const t of cells) troops += mass[t];
    const subtotal = troops + remainder;
    const whole = Math.min(
      Math.round(subtotal),
      Math.floor(subtotal + mass[bridge]),
    );
    remainder += troops - whole;
    const edge = split.edges.get(label)!;
    if (mass[edge] + whole - troops >= 0) mass[edge] += whole - troops;
    else for (const t of cells) mass[t] *= whole / troops;
    limitRegionMass(mass, cells, cells.length, whole / cells.length);
    if (retained) {
      retained.troops -= whole;
      retained.numTiles -= cells.length;
      regions!.set(label, { troops: whole, numTiles: cells.length });
    }
  }
  // Rounding up above is permitted only if the bridge can pay the difference.
  mass[bridge] += remainder;
}

// Assign new recruits by footprint. One cumulative remainder means no
// island needs to borrow a soldier when the other island is wiped out.
export function syncRegionStocks(
  player: Player,
  land: QuickLandTraversal,
  mass: Float64Array,
  delta: number,
) {
  const groups = partitionMass(player, land, mass);
  let assigned = 0;
  const count = player.numTilesOwned();
  if (delta < 0) {
    // Combat and dispatch debit their own shore immediately. External stock
    // reductions (e.g. capacity attrition) only affect regions above quota.
    const quota = (i: number) => Math.floor((i * player.troops()) / count);
    const excess = (group: Group) =>
      Math.max(
        0,
        Math.round(group.troops) - (quota(group.end) - quota(group.start)),
      );
    let totalExcess = 0;
    for (const group of groups.values()) totalExcess += excess(group);
    let consumed = 0;
    for (const group of groups.values()) {
      const surplus = excess(group);
      if (!surplus) continue;
      consumed += surplus;
      const next = Math.floor((-delta * consumed) / totalExcess);
      if (next === assigned) continue;
      const keep = 1 - (next - assigned) / Math.round(group.troops);
      for (let i = group.start; i < group.end; i++) mass[land.order[i]] *= keep;
      assigned = next;
    }
    return;
  }
  for (const { start, end, numTiles } of groups.values()) {
    const next = Math.floor((end * delta) / count);
    const increase = (next - assigned) / numTiles;
    assigned = next;
    for (let i = start; i < end; i++) mass[land.order[i]] += increase;
  }
}
