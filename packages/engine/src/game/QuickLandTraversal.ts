import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import type { Player } from "./Game";
import { QuickLandLinks } from "./QuickLandLinks";

// Shared only within one game. Flood results are scratch space: consume them
// before the next traversal. The connectivity index reuses the same queue.
export class QuickLandTraversal {
  readonly #links: QuickLandLinks;
  readonly #sides = [0, 0, 0, 0];
  readonly #order: Uint32Array;
  readonly #distance: Float32Array;
  readonly #marks: Uint32Array;
  #stamp = 0;

  constructor(readonly map: GameMap) {
    const size = this.map.width() * this.map.height();
    this.#order = new Uint32Array(size);
    this.#links = new QuickLandLinks(this.map, this.#order);
    this.#distance = new Float32Array(size);
    this.#marks = new Uint32Array(size);
  }

  // The scratch buffers are derived and must stay outside the saved state.
  get links() {
    return this.#links;
  }

  get sides() {
    return this.#sides;
  }

  get order() {
    return this.#order;
  }

  get distance() {
    return this.#distance;
  }

  get marks() {
    return this.#marks;
  }

  get stamp() {
    return this.#stamp;
  }

  // Use cardinal land paths, not straight-line circles. A one-cell bridge
  // taken between ticks stops a march on that very tick.
  flood(
    id: number,
    from: TileRef,
    limit = Infinity,
    canEnter?: (tile: TileRef) => boolean,
  ) {
    const { map } = this;
    const marks = this.#marks,
      order = this.#order,
      distance = this.#distance,
      sides = this.#sides;
    if (++this.#stamp === 0xffffffff) {
      marks.fill(0);
      this.#stamp = 1;
    }
    if (
      map.ownerID(from) !== id ||
      !map.isLand(from) ||
      (canEnter && !canEnter(from))
    )
      return 0;
    const stamp = this.#stamp;
    let tail = 1;
    order[0] = from;
    marks[from] = stamp;
    distance[from] = 0;
    for (let head = 0; head < tail; head++) {
      const tile = order[head];
      const d = distance[tile] + 1;
      if (d > limit) break;
      const n = map.neighbors4(tile, sides);
      for (let j = 0; j < n; j++) {
        const next = sides[j];
        if (
          marks[next] === stamp ||
          map.ownerID(next) !== id ||
          !map.isLand(next) ||
          (canEnter && !canEnter(next))
        )
          continue;
        marks[next] = stamp;
        distance[next] = d;
        order[tail++] = next;
      }
    }
    return tail;
  }

  // AI orders have no pointer. Pick an actual point on the shared border
  // near its centre. An ordinary untargeted army covers the whole line.
  contact(player: Player, target: number) {
    const map = this.map,
      sides = this.#sides;
    let x = 0,
      y = 0;
    const borders: number[] = [];
    player.borderTiles().forEach((tile) => {
      const n = map.neighbors4(tile, sides);
      for (let i = 0; i < n; i++) {
        if (
          map.ownerID(sides[i]) !== target ||
          !map.isLand(sides[i]) ||
          map.isImpassable(sides[i])
        )
          continue;
        borders.push(tile);
        x += map.x(tile);
        y += map.y(tile);
        break;
      }
    });
    if (!borders.length) return null;
    x /= borders.length;
    y /= borders.length;
    let best = Infinity,
      origin = borders[0];
    for (const tile of borders) {
      const d = (map.x(tile) - x) ** 2 + (map.y(tile) - y) ** 2;
      if (d < best) {
        best = d;
        origin = tile;
      }
    }
    return origin;
  }
}
