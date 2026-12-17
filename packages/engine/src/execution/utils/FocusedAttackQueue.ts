import { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import { DEFAULT_FOCUS_STRENGTH } from "@openfront/engine-api/game/GameTypes";
import { ReadonlyTileSet } from "@openfront/engine-api/game/ReadViews";
import type { Attack, Game } from "../../game/Game";
import { tileTraversalScratch } from "../../game/TileTraversalScratch";
import { FlatBinaryHeap } from "./FlatBinaryHeap";
import { combatStride } from "./QuickAttackPace";

const HALF_WIDTH = 3;

// Keep the whole contact line for the combat budget. At full focus only one
// contact enters the heap. Every subsequent candidate comes from a capture.
export class FocusedAttackQueue {
  private anchor: TileRef | null = null;
  private origin: TileRef | null = null;
  private radius = 1;
  private dx = 0;
  private dy = 0;
  // Enemy point orders keep their original bearing for slider changes, but
  // after arrival every pending step radiates from the click.
  private arrived = false;
  // Empty for a straight shot. Only a detour needs explicit waypoints.
  private route?: Uint32Array;
  private corridor?: Map<TileRef, number>;
  private sideStep = 0;
  // A wider order can take cells on the directed front while it is paused.
  // Keep only that front's pending cells, never a second combat budget.
  private paused?: Map<TileRef, number>;

  constructor(
    private readonly map: GameMap,
    readonly focusTile: TileRef,
    private strength = DEFAULT_FOCUS_STRENGTH,
    private readonly normal = new FlatBinaryHeap(),
  ) {}

  clear(): void {
    this.normal.clear();
  }

  get focusStrength(): number {
    return this.strength;
  }

  get source(): TileRef | null {
    return this.origin;
  }

  get frontRadius(): number {
    return this.radius;
  }

  // Restore an already scored candidate deferred by the per-tick depth cap.
  requeue(tile: TileRef, priority: number) {
    // A tile deferred on approach can be put back after reaching the click.
    this.normal.enqueue(
      tile,
      this.arrived && this.strength === 100 ? this.radialScore(tile) : priority,
    );
  }

  // Return true if the caller needs to rebuild from the whole contact line.
  changeStrength(value: number, target: number): boolean {
    if (this.strength === value) return false;
    if (this.strength === 100 && this.route) {
      this.paused = new Map();
      const { tiles, pri } = this.normal.getState();
      for (let i = 0; i < tiles.length; i++) {
        if (this.map.ownerID(tiles[i]) === target)
          this.remember(tiles[i], pri[i]);
      }
    }
    this.strength = value;
    if (value !== 100) return true;
    if (this.paused) {
      this.normal.clear();
      for (const [tile, score] of this.paused)
        if (this.map.ownerID(tile) === target) this.requeue(tile, score);
      this.paused = undefined;
      if (this.normal.size()) return false;
    }
    // First use or a lost front. Only then select a new launch point.
    this.resetRoute();
    return true;
  }

  syncArrival(
    attack: Attack,
    target: number,
    supplied: (tile: TileRef) => boolean,
  ): boolean {
    if (this.strength !== 100) return false;
    const owner = attack.attacker().smallID();
    const occupant = this.map.ownerID(this.focusTile);
    if (occupant === target) {
      if (!this.arrived) return false;
      // A local counterattack can retake the centre without erasing the
      // rest of the ring. Only rebuild the approach if the centre was cut.
      if (
        this.map
          .neighbors(this.focusTile)
          .some((tile) => this.map.ownerID(tile) === owner && supplied(tile))
      ) {
        attack.addBorderTile(this.focusTile);
        this.normal.enqueue(this.focusTile, this.radialScore(this.focusTile));
        return false;
      }
      this.arrived = false;
      this.resetRoute();
      return true;
    }
    if (occupant !== owner || !supplied(this.focusTile)) {
      this.normal.clear();
      return false;
    }

    // Our own conquests already removed their tiles from the border. Only a
    // friendly wave or a pocket settlement can overtake a still queued edge.
    const border = attack.borderTiles();
    let overtaken: Set<TileRef> | undefined;
    this.normal.forEachCandidate((tile) => {
      if (
        this.map.ownerID(tile) === owner &&
        border.has(tile) &&
        supplied(tile)
      )
        (overtaken ??= new Set()).add(tile);
    });
    if (!this.arrived) {
      (overtaken ??= new Set()).add(this.focusTile);
      this.arrive(target);
    }
    if (overtaken) this.recoverEdge(attack, target, overtaken);
    return false;
  }

  // Recover up to one tick of friendly progress from supplied contacts only.
  // Searching through our own land cannot cross a cut or a water barrier.
  private recoverEdge(attack: Attack, target: number, seen: Set<TileRef>) {
    const owner = attack.attacker().smallID();
    const stride = combatStride(attack.troops());
    const queue = [...seen];
    for (const tile of queue) attack.removeBorderTile(tile);
    this.normal.forEachCandidate((tile) => {
      if (this.map.ownerID(tile) === target) seen.add(tile);
    });
    const neighbors = [0, 0, 0, 0];
    let head = 0;
    for (let depth = 0; depth < stride && head < queue.length; depth++) {
      const end = queue.length;
      while (head < end) {
        const n = this.map.neighbors4(queue[head++], neighbors);
        for (let i = 0; i < n; i++) {
          const tile = neighbors[i];
          if (seen.has(tile)) continue;
          seen.add(tile);
          const id = this.map.ownerID(tile);
          if (id === owner) queue.push(tile);
          else if (
            id === target &&
            this.map.isLand(tile) &&
            !this.map.isImpassable(tile)
          ) {
            attack.addBorderTile(tile);
            this.normal.enqueue(tile, this.radialScore(tile));
          }
        }
      }
    }
  }

  private radialScore(tile: TileRef): number {
    return 1 + this.map.euclideanDistSquared(tile, this.focusTile);
  }

  // At the depth cap, finish the nearby arc instead of spending a large
  // army's remaining clock back on the shoulders of the approach.
  beyondArrival(priority: number, deferred: TileRef, stride: number): boolean {
    if (!this.arrived || this.strength !== 100) return false;
    const radius = Math.sqrt(
      this.map.euclideanDistSquared(deferred, this.focusTile),
    );
    return priority > 1 + (radius + stride) ** 2;
  }

  arrive(target: number): void {
    if (this.strength !== 100 || this.arrived) return;
    this.arrived = true;
    const pending = new Set<TileRef>();
    this.normal.forEachCandidate((tile) => {
      if (tile !== this.focusTile && this.map.ownerID(tile) === target)
        pending.add(tile);
    });
    this.normal.clear();
    for (const tile of pending)
      this.normal.enqueue(tile, this.radialScore(tile));
  }

  retryEnemy(target: number): boolean {
    if (
      this.strength !== 100 ||
      this.arrived ||
      this.map.ownerID(this.focusTile) !== target ||
      !this.map.isLand(this.focusTile) ||
      this.map.isImpassable(this.focusTile)
    )
      return false;
    this.resetRoute();
    return true;
  }

  // When another order overtakes our entry, a fresh approach is valid only
  // if it still leads to the clicked wilderness. Never spill into a remote
  // pocket after taking the target or losing it to a rival.
  retryWilderness(): boolean {
    if (this.strength < 100) return true;
    if (
      this.map.ownerID(this.focusTile) !== 0 ||
      !this.map.isLand(this.focusTile) ||
      this.map.isImpassable(this.focusTile)
    )
      return false;
    this.resetRoute();
    return true;
  }

  private resetRoute() {
    this.anchor = null;
    this.route = undefined;
    this.corridor = undefined;
    this.sideStep = 0;
  }

  private remember(tile: TileRef, priority: number) {
    const paused = this.paused;
    if (paused && priority < (paused.get(tile) ?? Infinity))
      paused.set(tile, priority);
  }

  takePaused(tile: TileRef): number | undefined {
    if (!this.paused) return;
    const arrival = this.paused.get(tile);
    if (arrival !== undefined) this.paused.delete(tile);
    return arrival;
  }

  // Older saves at 100% still contain candidates from every border.
  get needsReseed(): boolean {
    return this.strength === 100 && !this.route;
  }

  private setDirection(origin: TileRef) {
    this.origin = origin;
    const dx = this.map.x(this.focusTile) - this.map.x(origin);
    const dy = this.map.y(this.focusTile) - this.map.y(origin);
    const length = Math.sqrt(dx * dx + dy * dy) || 1;
    this.dx = dx / length;
    this.dy = dy / length;
  }

  prepare(
    game: Game,
    border: ReadonlyTileSet,
    target: number,
    supplied?: (tile: TileRef) => boolean,
  ): void {
    // Changing the slider must not turn an ongoing attack around after the
    // original click has been overtaken. Keep the initial bearing even at 0.
    if (this.anchor !== null && !this.needsReseed) return;
    // An existing wave may have passed the click on its own supplied land.
    // If a rival took it or a cut left it stranded, switching to point focus
    // must not redirect this wilderness order to the nearest other pocket.
    if (
      target === 0 &&
      this.strength === 100 &&
      supplied &&
      this.map.ownerID(this.focusTile) !== 0 &&
      !supplied(this.focusTile)
    ) {
      this.anchor = null;
      return;
    }
    const neighbors: TileRef[] = [0, 0, 0, 0];
    let closest = Infinity;
    let origin: TileRef | null = null;
    let x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity;
    border.forEach((tile) => {
      if (supplied && !supplied(tile)) return;
      const n = this.map.neighbors4(tile, neighbors);
      for (let i = 0; i < n; i++) {
        const next = neighbors[i];
        if (
          this.map.ownerID(next) !== target ||
          !this.map.isLand(next) ||
          this.map.isImpassable(next)
        )
          continue;
        const x = this.map.x(next),
          y = this.map.y(next);
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y);
        const d = this.map.euclideanDistSquared(next, this.focusTile);
        if (d < closest) {
          closest = d;
          this.anchor = next;
          origin = tile;
        }
      }
    });
    if (origin === null || this.anchor === null) return;
    // Even a broad wilderness order draws troops from one connected shore.
    // Validate that shore before dispatch, while the click is still neutral.
    const neutralLaunch =
      target === 0 && this.origin === null && game.troopFlow !== undefined;
    const fullFocus = this.strength === 100;
    if (fullFocus) this.route = new Uint32Array();
    if (
      (fullFocus || neutralLaunch) &&
      this.map.ownerID(this.focusTile) === target &&
      !this.straightPath(this.anchor, target)
    ) {
      origin = this.detour(game, border, target, supplied);
      if (origin === null) return;
    }
    if (
      this.origin === null ||
      (fullFocus && this.map.ownerID(this.focusTile) === target)
    )
      this.setDirection(origin);
    const w = x1 - x0,
      h = y1 - y0;
    const short = Math.min(w, h);
    const long = Math.max(w, h);
    // Cover about a third of a straight contact line, or an entire face
    // of a compact territory. A one-tile neck is still usable.
    this.radius = Math.max(6, 0.7 * (0.75 * short + 0.25 * long));
  }

  // Follow cardinal steps along the sight line. Only search the surrounding
  // land if this cheap check hits water, a mountain wall or another player.
  private straightPath(start: TileRef, target: number): boolean {
    const map = this.map;
    let x = map.x(start),
      y = map.y(start);
    const dx = map.x(this.focusTile) - x,
      dy = map.y(this.focusTile) - y;
    let error = 0;
    for (let i = 0; i < Math.abs(dx) + Math.abs(dy); i++) {
      if (Math.abs(error + Math.abs(dy)) < Math.abs(error - Math.abs(dx))) {
        x += Math.sign(dx);
        error += Math.abs(dy);
      } else {
        y += Math.sign(dy);
        error -= Math.abs(dx);
      }
      const t = map.ref(x, y);
      if (map.ownerID(t) !== target || !map.isLand(t) || map.isImpassable(t))
        return false;
    }
    return true;
  }

  private detour(
    game: Game,
    border: ReadonlyTileSet,
    target: number,
    supplied?: (tile: TileRef) => boolean,
  ): TileRef | null {
    // Search back from the click to the first reachable friendly contact.
    // Reuse the game's zeroed scratch and return it clean for cluster scans.
    const { stack, clusterIndexMap: parent } = tileTraversalScratch(game);
    const neighbors = [0, 0, 0, 0];
    stack.length = 0;
    stack.push(this.focusTile);
    parent[this.focusTile] = -1;
    this.anchor = null;
    try {
      for (let head = 0; head < stack.length; head++) {
        const tile = stack[head];
        const count = this.map.neighbors4(tile, neighbors);
        for (let i = 0; i < count; i++) {
          const next = neighbors[i];
          if (
            parent[next] ||
            !this.map.isLand(next) ||
            this.map.isImpassable(next)
          )
            continue;
          if (border.has(next) && (!supplied || supplied(next))) {
            this.anchor = tile;
            // Only a fully focused wave follows the path after dispatch.
            if (this.strength !== 100) return next;
            const path: TileRef[] = [];
            for (let t = tile; t >= 0; t = parent[t] - 1) path.push(t);
            this.setRoute(Uint32Array.from(path));
            return next;
          }
          if (this.map.ownerID(next) !== target) continue;
          parent[next] = tile + 1;
          stack.push(next);
        }
      }
      return null;
    } finally {
      for (const tile of stack) parent[tile] = 0;
      stack.length = 0;
    }
  }

  private setRoute(route: Uint32Array) {
    this.route = route;
    if (!route.length) return;
    // Keep only the centreline. Nearby ground must keep advancing instead
    // of drawing a fixed seven-tile stripe whenever a single lake intervenes.
    const path = new Map<TileRef, number>();
    route.forEach((tile, index) => path.set(tile, index));
    this.corridor = path;
    // Prefer the passage a little more on a long detour, so a front can
    // round a headland without first occupying the entire near shore.
    const direct = Math.max(
      1,
      this.map.manhattanDist(route[0], this.focusTile),
    );
    this.sideStep = Math.min(6, 2.75 * ((route.length - 1) / direct) ** 2);
  }

  size(): number {
    return this.normal.size();
  }

  forEachCandidate(visit: (tile: TileRef, priority: number) => void) {
    this.normal.forEachCandidate(visit);
  }

  enqueue(
    tile: TileRef,
    priority: number,
    tick: number,
    arrival: number,
    pausedArrival?: number,
  ): void {
    if (this.strength === 100 && arrival === 0 && tile !== this.anchor) return;
    if (this.arrived && this.strength === 100) {
      this.normal.enqueue(tile, this.radialScore(tile));
      return;
    }
    if (
      (this.strength > 0 || pausedArrival !== undefined) &&
      this.anchor !== null &&
      this.origin !== null
    ) {
      const x = this.map.x(tile) - this.map.x(this.anchor);
      const y = this.map.y(tile) - this.map.y(this.anchor);
      const forward = x * this.dx + y * this.dy;
      const across = x * this.dy - y * this.dx;
      // A single expanding wave. Its width grows with distance so that a
      // long click takes an area of land, not a seven-cell rail. If water
      // forces a detour, follow the reachable route to the click instead.
      if (this.strength === 100 || pausedArrival !== undefined) {
        const distance = this.route?.length
          ? this.route.length - 1
          : Math.sqrt(
              this.map.euclideanDistSquared(this.anchor, this.focusTile),
            );
        const gap = Math.sqrt(
          this.map.euclideanDistSquared(tile, this.focusTile),
        );
        // Let the shoulders fill in next to the launch point. Forward
        // travel costs one distance unit, retreat costs nine.
        const front = this.corridor
          ? (this.corridor.get(tile) ??
            (pausedArrival ?? arrival) - 1 + this.sideStep)
          : Math.sqrt(
              (forward >= 0 ? 4 : 64) * forward * forward +
                14 * across * across,
            ) - forward;
        const score =
          1 +
          (front < distance ? front : distance + 1 + gap) +
          Math.max(0, priority - tick) / 128;
        if (this.strength === 100) {
          this.normal.enqueue(tile, score);
          return;
        }
        this.remember(tile, score);
        if (this.strength === 0) {
          this.normal.enqueue(tile, priority);
          return;
        }
      }
      const width = this.radius + 1.4 * Math.max(0, forward);
      const offset =
        (across * across + Math.min(0, forward) ** 2) / (width * width);
      const strength = this.strength / 100;
      const bias =
        (arrival === 0 ? Math.sqrt(strength) : strength) /
        (1 + offset * offset);
      const factor = (1 - 0.4 * bias) / (1 + bias);
      // Discount the travel order, never the troop cost or tick budget.
      // A straight plains frontier rolls 10..16. Leave the first 9 points
      // intact so easy cells on both flanks can win even on small orders.
      // Spread out initial priorities to let the chosen side reach row two.
      const cost = Math.max(6, priority - tick);
      // Above 60%, progressively delay distant starts and sideways movement.
      const squeeze = Math.max(0, (this.strength - 60) / 40);
      // Keep the narrowing bounded near 100% so 99% cannot outrun a focused wave.
      const tighten = squeeze ** 2 / (1.25 - squeeze);
      if (arrival === 0) {
        const base = Math.min(9, cost);
        this.normal.enqueue(
          tile,
          1.5 * (base + (cost - base) * factor) +
            4 * tighten * Math.sqrt(x * x + y * y),
        );
      } else {
        const outside = Math.min(
          1,
          Math.max(
            0,
            Math.abs(across) - HALF_WIDTH - 0.45 * Math.max(0, forward),
            -forward,
          ) / 5,
        );
        this.normal.enqueue(
          tile,
          arrival + cost * factor * (1 + tighten * outside),
        );
      }
      return;
    }
    this.normal.enqueue(tile, priority);
  }

  peekPriority(): number {
    return this.normal.peekPriority();
  }

  dequeue(): TileRef {
    return this.normal.dequeue();
  }

  getState() {
    return {
      ...this.normal.getState(),
      focus: {
        tile: this.focusTile,
        strength: this.strength,
        anchor: this.anchor,
        origin: this.origin,
        radius: this.radius,
        ...(this.arrived && { arrived: true }),
        ...(this.route && { route: this.route }),
        ...(this.paused && { paused: [...this.paused] }),
      },
    };
  }

  static fromState(
    map: GameMap,
    normal: FlatBinaryHeap,
    focus: ReturnType<FocusedAttackQueue["getState"]>["focus"],
  ): FocusedAttackQueue {
    const queue = new FocusedAttackQueue(
      map,
      focus.tile,
      focus.strength,
      normal,
    );
    queue.anchor = focus.anchor;
    queue.arrived = focus.arrived ?? false;
    if (focus.origin !== null) queue.setDirection(focus.origin);
    if (focus.route) queue.setRoute(focus.route);
    if (focus.paused) queue.paused = new Map(focus.paused);
    queue.radius = focus.radius;
    return queue;
  }
}
