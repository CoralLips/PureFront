import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import type { Game, Player } from "./Game";
import {
  bumpTraversalGeneration,
  tileTraversalScratch,
} from "./TileTraversalScratch";

export function wildernessPath(
  game: Game,
  tile: TileRef,
  goal: TileRef,
  borderOwner?: number,
): boolean {
  const map = game.map();
  if (
    borderOwner === undefined &&
    (map.ownerID(goal) || !map.isLand(goal) || map.isImpassable(goal))
  )
    return false;
  return quickLandPath(game, tile, goal, 0, borderOwner);
}

// Stay in the clicked region. When seeking a border, the nearest contact
// guides the search but a detour to any friendly contact also works.
export function quickLandPath(
  game: Game,
  tile: TileRef,
  goal: TileRef,
  region: number,
  borderOwner?: number,
): boolean {
  const map = game.map();
  const scratch = tileTraversalScratch(game);
  const gen = bumpTraversalGeneration(scratch);
  const { visited, stack } = scratch;
  const neighbors = [0, 0, 0, 0];
  stack.length = 0;
  visited[tile] = gen;
  stack.push(tile);
  while (stack.length > 0) {
    const count = map.neighbors4(stack.pop()!, neighbors);
    let best: TileRef | undefined;
    let distance = Infinity;
    for (let i = 0; i < count; i++) {
      const n = neighbors[i];
      if (visited[n] === gen) continue;
      visited[n] = gen;
      const owner = map.ownerID(n);
      if (borderOwner === undefined ? n === goal : owner === borderOwner) {
        stack.length = 0;
        return true;
      }
      if (owner !== region || !map.isLand(n) || map.isImpassable(n)) continue;
      const d = map.euclideanDistSquared(n, goal);
      if (d < distance) {
        if (best !== undefined) stack.push(best);
        best = n;
        distance = d;
      } else {
        stack.push(n);
      }
    }
    if (best !== undefined) stack.push(best);
  }
  return false;
}

// Derived connectivity index. Flood only on first use or a possible split.
// Ordinary expansion joins an existing component in O(1). No path can cross
// water, an enemy cell or a diagonal-only contact.
export class QuickLandLinks {
  private readonly labels: Uint32Array;
  private readonly ready = new Set<number>();
  private readonly divided = new Set<number>();
  private readonly sides = [0, 0, 0, 0];

  constructor(
    private readonly map: GameMap,
    private readonly queue: Uint32Array,
  ) {
    this.labels = new Uint32Array(map.width() * map.height());
  }

  private index(player: Player) {
    const { map, labels, queue, sides } = this;
    const id = player.smallID();
    if (this.ready.has(id)) return;
    player.tiles().forEach((t) => {
      labels[t] = 0;
    });
    let components = 0;
    player.tiles().forEach((seed) => {
      if (labels[seed]) return;
      components++;
      const label = seed + 1;
      labels[seed] = label;
      queue[0] = seed;
      let tail = 1;
      for (let head = 0; head < tail; head++) {
        const tile = queue[head];
        const n = map.neighbors4(tile, sides);
        for (let j = 0; j < n; j++) {
          const next = sides[j];
          if (labels[next] || map.ownerID(next) !== id) continue;
          labels[next] = label;
          queue[tail++] = next;
        }
      }
    });
    if (components > 1) this.divided.add(id);
    else this.divided.delete(id);
    this.ready.add(id);
  }

  hasIslands(player: Player): boolean {
    this.index(player);
    return this.divided.has(player.smallID());
  }

  // Valid until the next change of ownership. Most players need no labels.
  islandLabels(player: Player): Readonly<Uint32Array> | undefined {
    return this.hasIslands(player) ? this.labels : undefined;
  }

  connected(player: Player, a: TileRef, b: TileRef) {
    if (
      this.map.ownerID(a) !== player.smallID() ||
      this.map.ownerID(b) !== player.smallID()
    )
      return false;
    this.index(player);
    return this.labels[a] === this.labels[b];
  }

  // Called before the owner changes. Losing a tile cannot split a region
  // when its surviving neighbours can still reach one another in its 3x3.
  change(tile: TileRef, oldId: number, newId: number) {
    const { map, sides, labels } = this;
    labels[tile] = 0;
    if (!this.ready.has(oldId) && !this.ready.has(newId)) return;
    const n = map.neighbors4(tile, sides);
    let first = -1,
      count = 0,
      links = 0;
    for (let i = 0; i < n; i++) {
      const neighbour = sides[i];
      const id = map.ownerID(neighbour);
      if (id === newId && this.ready.has(id)) {
        if (!labels[tile]) labels[tile] = labels[neighbour];
        else if (labels[tile] !== labels[neighbour]) this.ready.delete(id);
      }
      if (id !== oldId || !this.ready.has(id)) continue;
      if (first === -1) first = i;
      count++;
      for (let j = first; j < i; j++) {
        const other = sides[j];
        if (
          other + neighbour !== 2 * tile &&
          map.ownerID(other) === oldId &&
          map.ownerID(other + neighbour - tile) === oldId
        )
          links++;
      }
    }
    if (count === 0 || (count > 1 && links < count - 1))
      this.ready.delete(oldId);
    if (this.ready.has(newId) && !labels[tile]) this.ready.delete(newId);
  }
}
