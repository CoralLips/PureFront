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

export interface LandSplit {
  retained: number;
  // Only the pieces cut off from the largest surviving component.
  detached: Map<number, TileRef[]>;
  edges: Map<number, TileRef>;
}

type LandChange = {
  split?: LandSplit;
  joined?: boolean;
  /** Peak tile count of a detached component that just vanished while owner survives elsewhere. */
  vanishedTiles?: number;
};

type LandOwner = Pick<Player, "smallID" | "tiles">;

// Connectivity is derived from ownership. Labels are opaque and never saved.
// Ordinary gains and losses leave the rest of the index untouched.
export class QuickLandLinks {
  private readonly labels: Uint32Array;
  private readonly components = new Map<number, number>();
  private readonly detachedPeak = new Map<number, number>();
  private readonly sides = [0, 0, 0, 0];
  private nextLabel = 1;

  constructor(
    private readonly map: GameMap,
    private readonly queue: Uint32Array,
  ) {
    this.labels = new Uint32Array(map.width() * map.height());
  }

  private index(player: LandOwner) {
    const { map, labels, queue, sides } = this;
    const id = player.smallID();
    if (this.components.has(id)) return;
    player.tiles().forEach((t) => {
      labels[t] = 0;
    });
    let components = 0;
    let largestLabel = 0;
    let largestSize = 0;
    const sizes: [number, number][] = [];
    player.tiles().forEach((seed) => {
      if (labels[seed]) return;
      components++;
      const label = this.nextLabel++;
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
      sizes.push([label, tail]);
      if (tail > largestSize) {
        largestSize = tail;
        largestLabel = label;
      }
    });
    if (components > 1) {
      for (const [label, size] of sizes) {
        if (label !== largestLabel) this.detachedPeak.set(label, size);
      }
    }
    this.components.set(id, components);
  }

  label(tile: TileRef) {
    return this.labels[tile];
  }

  hasIslands(player: LandOwner): boolean {
    this.index(player);
    return this.components.get(player.smallID())! > 1;
  }

  islandLabels(player: LandOwner): Readonly<Uint32Array> | undefined {
    return this.hasIslands(player) ? this.labels : undefined;
  }

  connected(player: LandOwner, a: TileRef, b: TileRef) {
    if (
      this.map.ownerID(a) !== player.smallID() ||
      this.map.ownerID(b) !== player.smallID()
    )
      return false;
    this.index(player);
    return this.labels[a] === this.labels[b];
  }

  // Search the sides of a possible cut in parallel. As soon as at most
  // one search is unfinished, all other components are fully known. In
  // particular, clipping one cell off a continent visits only a few cells.
  private split(
    tile: TileRef,
    owner: number,
    retained: number,
  ): LandSplit | undefined {
    const { labels, map, sides } = this;
    type Part = { tiles: TileRef[]; head: number; mark: number };
    const parts = new Map<number, Part>();
    const n = map.neighbors4(tile, sides);
    for (let i = 0; i < n; i++) {
      const seed = sides[i];
      if (map.ownerID(seed) !== owner) continue;
      const mark = 0xffffffff - i;
      labels[seed] = mark;
      parts.set(mark, { tiles: [seed], head: 0, mark });
    }
    let main: Part | undefined;
    for (;;) {
      let open = 0;
      for (const p of parts.values()) {
        if (p.head === p.tiles.length) continue;
        main = p;
        open++;
      }
      if (open < 2) break;
      for (const p of parts.values()) {
        if (p.head === p.tiles.length) continue;
        const count = map.neighbors4(p.tiles[p.head++], sides);
        for (let i = 0; i < count; i++) {
          const t = sides[i];
          if (labels[t] === retained) {
            labels[t] = p.mark;
            p.tiles.push(t);
          } else {
            const other = parts.get(labels[t]);
            if (!other || other === p) continue;
            // A detour exists. Finish exploring the union only if another
            // neighbouring group has yet to prove it can reach this one.
            for (const v of other.tiles) {
              labels[v] = p.mark;
              p.tiles.push(v);
            }
            parts.delete(other.mark);
            if (parts.size === 1) {
              for (const v of p.tiles) labels[v] = retained;
              return;
            }
          }
        }
      }
    }
    // If all searches ended together, any completed part can retain the label.
    if (!main || !parts.has(main.mark)) main = parts.values().next().value!;
    const edges = new Map<number, TileRef>();
    const detached = new Map<number, TileRef[]>();
    for (const p of parts.values()) {
      const id = p === main ? retained : this.nextLabel++;
      for (const t of p.tiles) labels[t] = id;
      edges.set(id, p.tiles[0]);
      if (id !== retained) {
        detached.set(id, p.tiles);
        this.detachedPeak.set(id, p.tiles.length);
      }
    }
    this.components.set(owner, this.components.get(owner)! + detached.size);
    return { retained, detached, edges };
  }

  // Called once the owner and both tile sets agree. Diagonal-only contact
  // does not connect land. A local corner often proves a cut impossible.
  change(tile: TileRef, oldId: number, newId: number): LandChange | undefined {
    const { map, sides, labels, components } = this;
    const retained = labels[tile];
    labels[tile] = 0;
    const n = map.neighbors4(tile, sides);
    let first = -1,
      count = 0,
      links = 0;
    let change: LandChange | undefined;
    for (let i = 0; i < n; i++) {
      const neighbour = sides[i];
      const id = map.ownerID(neighbour);
      if (newId && id === newId && components.has(newId)) {
        if (!labels[tile]) labels[tile] = labels[neighbour];
        else if (labels[tile] !== labels[neighbour]) {
          components.delete(newId);
          change = { joined: true };
        }
      }
      if (!oldId || id !== oldId) continue;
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
    if (newId && components.has(newId) && !labels[tile]) {
      const current = components.get(newId)!;
      labels[tile] = this.nextLabel++;
      components.set(newId, current + 1);
    }
    if (oldId && components.has(oldId)) {
      if (!count) {
        const remaining = components.get(oldId)! - 1;
        components.set(oldId, remaining);
        const peak = this.detachedPeak.get(retained) ?? 1;
        this.detachedPeak.delete(retained);
        if (remaining > 0) (change ??= {}).vanishedTiles = peak;
      } else if (count > 1 && links < count - 1) {
        const split = this.split(tile, oldId, retained);
        if (split) (change ??= {}).split = split;
      }
    }
    return change;
  }
}
