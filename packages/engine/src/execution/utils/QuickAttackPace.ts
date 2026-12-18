import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import { TerrainType } from "@openfront/engine-api/game/GameTypes";
import { PseudoRandom } from "@openfront/engine-lib/PseudoRandom";
import {
  zInt,
  zRandom,
  zTile,
  zTiles,
} from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import type { Attack } from "../../game/Game";
import { FlatBinaryHeap } from "./FlatBinaryHeap";

// A point attack trades up to a third of the parallel lanes for depth.
// Keep the first lane in full, even in a one-cell pass. Both wilderness
// and combat use the order's locked strength, never the live slider.
export function parallelFrontage(contacts: number, strength: number) {
  if (contacts <= 1 || !strength) return contacts;
  const focus = strength / 100;
  return contacts - (contacts - 1) * ((focus * Math.sqrt(focus)) / 3);
}

// Maximum land depth reached in one combat tick, shared by the column
// and the search for a friendly wave that just overtook it.
export function combatStride(troops: number) {
  return 4 + Math.min(3, Math.floor(Math.sqrt(troops / 40_000)));
}

export function attackPriority(
  terrain: TerrainType,
  owned: number,
  random: PseudoRandom,
  tick: number,
): number {
  const mag =
    terrain === TerrainType.Plains
      ? 1
      : terrain === TerrainType.Highland
        ? 1.5
        : terrain === TerrainType.Mountain
          ? 2
          : 0;
  return (random.nextInt(0, 7) + 10) * (1 - owned * 0.5 + mag / 2) + tick;
}

export const paceSchema = z.object({
  owner: zInt(),
  target: zInt(),
  origin: zTile(),
  idle: z.boolean(),
  lostLand: z.boolean().optional(),
  queue: z.object({
    pri: z.custom<Float32Array>((v) => v instanceof Float32Array),
    tiles: zTiles(),
    capacity: zInt(),
  }),
  border: zTiles(),
  sources: zTiles(),
  evenOnly: zTiles(),
  aimedOnly: zTiles(),
  random: zRandom(),
});
type State = z.infer<typeof paceSchema>;

// Measure contact as if this order had kept the ordinary, unsteered heap.
// A long directed front must not generate extra moves from its two flanks.
// One paid step advances this counter once. It never writes to the map,
// simulates combat or changes prices. Only deviations from real ownership
// need storage, not another copy of the world.
export class QuickAttackPace {
  // Per-tick scratch. Multiple directions divide one tick, including its
  // fractional cost on the last tile. Never bank an unused tick.
  idle = false;
  lostLand = false;
  // A second column cannot use this tick's gains as a fresh launch site.
  readonly depth = new Map<TileRef, number>();
  #tick = -1;
  #priority?: Attack;
  #remaining = 0;
  #width = 0;
  #contacts = 0;
  #allocated = 0;
  #total = 0;
  private readonly sources = new Set<TileRef>();
  readonly #adjacent = [0, 0, 0, 0];
  readonly #around = [0, 0, 0, 0];
  private readonly border = new Set<TileRef>();
  private readonly evenOnly = new Set<TileRef>();
  private readonly aimedOnly = new Set<TileRef>();
  private queue = new FlatBinaryHeap();
  private random = new PseudoRandom(123);

  constructor(
    private readonly map: GameMap,
    readonly owner: number,
    readonly target: number,
    public origin: TileRef,
  ) {}

  // Called before the map changes. Losing a tile at the rear does not
  // turn the two sides of a directed push into new unsteered contact.
  lose(tile: TileRef) {
    this.lostLand = true;
    this.sources.delete(tile);
    this.border.delete(tile);
    this.evenOnly.delete(tile);
    this.aimedOnly.delete(tile);
    const n = this.map.neighbors4(tile, this.#adjacent);
    for (let i = 0; i < n; i++) {
      const t = this.#adjacent[i];
      if (tile === this.origin && this.map.ownerID(t) === this.owner)
        this.origin = t;
      if (this.ownerAt(t) === this.owner) this.sources.add(t);
    }
  }

  // A cut bridge removes the stranded part of the ordinary front, not
  // the whole speed history. Projected cells can be ahead of the real
  // coast, so include them only when attached to the supplied side.
  restrict(supplied: (tile: TileRef) => boolean) {
    const reachable = new Set<TileRef>();
    const touches = (tile: TileRef) => {
      const n = this.map.neighbors4(tile, this.#adjacent);
      for (let i = 0; i < n; i++) {
        const t = this.#adjacent[i];
        if (
          reachable.has(t) ||
          (this.map.ownerID(t) === this.owner &&
            !this.aimedOnly.has(t) &&
            supplied(t))
        )
          return true;
      }
      return false;
    };
    for (const t of this.evenOnly) if (touches(t)) reachable.add(t);
    for (const tile of reachable) {
      const n = this.map.neighbors4(tile, this.#adjacent);
      for (let i = 0; i < n; i++) {
        const t = this.#adjacent[i];
        if (this.evenOnly.has(t) && this.ownerAt(t) === this.owner)
          reachable.add(t);
      }
    }
    for (const t of this.sources)
      if (!reachable.has(t) && !supplied(t)) this.sources.delete(t);
    for (const t of this.border) if (!touches(t)) this.border.delete(t);
  }

  start(tick: number, sources?: Iterable<TileRef>) {
    this.idle = false;
    this.random = new PseudoRandom(123);
    this.border.clear();
    this.queue.clear();
    if (sources)
      for (const tile of sources)
        if (!this.aimedOnly.has(tile)) this.sources.add(tile);
    for (const tile of this.sources) {
      if (this.ownerAt(tile) !== this.owner) this.sources.delete(tile);
      else this.enqueueNeighbors(tile, tick);
    }
  }

  // A completed unsteered order has no geometry to carry into the next one.
  retain() {
    if (!this.evenOnly.size && !this.aimedOnly.size) return false;
    this.idle = true;
    this.queue.clear();
    this.border.clear();
    return true;
  }

  beginTick(tick: number, attack: Attack, lanes: () => Attack[], strength = 0) {
    if (this.#tick !== tick) {
      this.#tick = tick;
      this.#contacts = this.border.size;
      this.#width = Math.max(1, this.#contacts + this.random.nextInt(0, 5));
      this.#remaining = 1;
      const orders = lanes();
      this.#total = orders.reduce((sum, order) => sum + order.troops(), 0);
      // A tile is indivisible. Rotate who gets a chance at the last one
      // using the saved tick, without adding time or carrying debt forward.
      this.#priority =
        orders.length > 1 ? orders[tick % orders.length] : undefined;
      this.#allocated = 0;
    }
    if (attack === this.#priority) this.#priority = undefined;
    const troops = attack.troops();
    this.#allocated += troops;
    const time =
      this.#allocated >= this.#total
        ? this.#remaining
        : Math.min(this.#remaining, troops / this.#total);
    // Keep the unsteered width as a ceiling: flanks created by a
    // column cannot accelerate its next step. A narrow live contact
    // cannot deploy a wider line than it actually has.
    const contacts = strength
      ? Math.min(this.#contacts, attack.borderSize())
      : this.#contacts;
    return {
      pace: this,
      borderSize: Math.max(
        1,
        parallelFrontage(contacts, strength) + (this.#width - this.#contacts),
      ),
      time,
    };
  }

  yieldLastTile(fraction: number) {
    return fraction >= this.#remaining && this.#priority?.isActive();
  }

  private ownerAt(tile: TileRef): number {
    const id = this.map.ownerID(tile);
    if (id === this.target && this.evenOnly.has(tile)) return this.owner;
    if (id === this.owner && this.aimedOnly.has(tile)) return this.target;
    return id;
  }

  private enqueueNeighbors(tile: TileRef, tick: number) {
    const { map } = this;
    const adjacent = this.#adjacent,
      around = this.#around;
    const count = map.neighbors4(tile, adjacent);
    for (let i = 0; i < count; i++) {
      const n = adjacent[i];
      if (
        !map.isLand(n) ||
        map.isImpassable(n) ||
        this.ownerAt(n) !== this.target
      )
        continue;
      const m = map.neighbors4(n, around);
      let owned = 0;
      for (let j = 0; j < m; j++) {
        if (this.ownerAt(around[j]) === this.owner) owned++;
      }
      this.border.add(n);
      this.queue.enqueue(
        n,
        attackPriority(map.terrainType(n), owned, this.random, tick),
      );
    }
  }

  private updateSource(tile: TileRef) {
    if (this.ownerAt(tile) !== this.owner) return;
    const n = this.map.neighbors4(tile, this.#around);
    for (let i = 0; i < n; i++) {
      if (this.ownerAt(this.#around[i]) !== this.owner) {
        this.sources.add(tile);
        return;
      }
    }
    this.sources.delete(tile);
  }

  // Map ownership has already changed. Restore the real tile's former
  // owner in this overlay before scoring neighbours of the ordinary tile.
  advance(real: TileRef, tick: number, fraction: number) {
    this.#remaining -= fraction;
    if (!this.evenOnly.delete(real)) this.aimedOnly.add(real);
    const { map, queue } = this;
    const adjacent = this.#adjacent;
    while (queue.size()) {
      const tile = queue.dequeue();
      if (!this.border.delete(tile) || this.ownerAt(tile) !== this.target)
        continue;
      const count = map.neighbors4(tile, adjacent);
      let connected = false;
      for (let i = 0; i < count; i++) {
        if (this.ownerAt(adjacent[i]) === this.owner) {
          connected = true;
          break;
        }
      }
      if (!connected) continue;
      this.enqueueNeighbors(tile, tick);
      if (!this.aimedOnly.delete(tile)) this.evenOnly.add(tile);
      this.updateSource(tile);
      for (let i = 0; i < count; i++) this.updateSource(adjacent[i]);
      break;
    }
  }

  getState(): State {
    return {
      owner: this.owner,
      target: this.target,
      origin: this.origin,
      idle: this.idle,
      lostLand: this.lostLand,
      sources: Uint32Array.from(this.sources),
      queue: this.queue.getState(),
      border: Uint32Array.from(this.border),
      evenOnly: Uint32Array.from(this.evenOnly),
      aimedOnly: Uint32Array.from(this.aimedOnly),
      random: this.random.getState(),
    };
  }

  restore(state: State) {
    this.idle = state.idle;
    this.lostLand = state.lostLand ?? false;
    for (const t of state.sources) this.sources.add(t);
    this.queue = FlatBinaryHeap.fromState(state.queue);
    for (const t of state.border) this.border.add(t);
    for (const t of state.evenOnly) this.evenOnly.add(t);
    for (const t of state.aimedOnly) this.aimedOnly.add(t);
    this.random = PseudoRandom.fromState(state.random);
  }
}
