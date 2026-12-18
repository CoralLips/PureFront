import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import {
  GUARD_FULL_SAMPLES,
  type GuardPaint,
} from "@openfront/engine-api/game/QuickGuard";
import { zTile, zTiles } from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import type { Game, Player } from "./Game";
import type { ReportAnchor } from "./QuickDefenseOrders";
import type { LandSplit, QuickLandLinks } from "./QuickLandLinks";
import {
  concentration,
  HOLD_TICKS,
  RALLY_ADJUST_DISTANCE,
  RELEASE_TICKS,
  type Rally,
} from "./QuickRallies";
import { MAX_LOCAL_DENSITY_RATIO, reserveShare } from "./QuickReserveLimits";
import {
  bumpTraversalGeneration,
  tileTraversalScratch,
} from "./TileTraversalScratch";

// A stroke is a request to apportion the existing reserve, not another army.
// Manual points charge with input. Quick points and released lines can
// finish charging in game time, drawing from that same reserve.
const HOLD = 200;
const FADE = 100;
const QUICK_SAMPLES = 10;
const GUARD_LIMIT = 6;
const PULSE_LIMIT = 4;
const strokeState = z.object({
  tile: zTile(),
  samples: z.number(),
  share: z.number(),
  age: z.number(),
  radius: z.number(),
  pulse: z.boolean(),
  path: z.boolean(),
  area: z.number(),
  lost: z.number(),
  // A capture after this tick's redistribution must wake the next tick.
  // Older snapshots and unmodified strokes have no pending work.
  eroded: z.literal(true).optional(),
  autoCharge: z.literal(true).optional(),
  closed: z.literal(true).optional(),
  tiles: zTiles(),
  weights: z.custom<Float64Array>((a) => a instanceof Float64Array),
});
export const guardState = z.array(strokeState);
type State = z.infer<typeof guardState>;
type Stroke = Omit<State[number], "tiles" | "weights"> & {
  ink: Map<TileRef, number>;
};
type Region = {
  total: number;
  count: number;
  paint: number;
  share: number;
  peak: number;
  weights?: Map<TileRef, number>;
};
function garrison({ total, share, count }: Region) {
  return (total - total * share) / count;
}
type Visit = (
  owner: number,
  tile: TileRef,
  radius: number,
  visit: (t: TileRef) => void,
) => void;
function hold(s: Stroke) {
  return s.pulse ? HOLD_TICKS : HOLD;
}
function fade(s: Stroke) {
  return s.pulse ? RELEASE_TICKS : FADE;
}
function charge(s: Stroke) {
  const t = Math.min(1, Math.max(0, 1 - (s.age - hold(s)) / fade(s)));
  return (
    reserveShare(s.share) *
    (s.samples / GUARD_FULL_SAMPLES) *
    t *
    t *
    (3 - 2 * t)
  );
}
function available(s: Stroke) {
  // If the line is overrun its survivors rejoin the reserve. Never compress
  // the same army into the very last surviving pixel of a long stroke.
  return s.area ? s.area / (s.area + s.lost) : 0;
}
function point(
  tile: TileRef,
  radius: number,
  share: number,
  phase: GuardPaint | "pulse",
  age = 0,
): Stroke {
  const pulse = phase === "pulse";
  const quick = phase === "quick";
  return {
    tile,
    samples: pulse ? GUARD_FULL_SAMPLES : quick ? QUICK_SAMPLES : 1,
    share,
    age,
    radius,
    pulse,
    path: false,
    area: 0,
    lost: 0,
    ...(quick && { autoCharge: true as const }),
    ink: new Map(),
  };
}

// An overrun endpoint can leave ink elsewhere. Use a surviving peak for
// display and shore limits without changing where the gesture ended.
function anchor(s: Stroke) {
  if (s.ink.has(s.tile)) return s.tile;
  let tile: TileRef | undefined;
  let best = 0;
  for (const [t, weight] of s.ink) {
    if (weight <= best) continue;
    tile = t;
    best = weight;
    if (best === 1) break;
  }
  return tile;
}

export class GuardField {
  private strokes: Stroke[] = [];
  private readonly map: GameMap;
  // Consumed synchronously by distribute(). Once the final point fades
  // only its own shore should return to a uniform garrison.
  private readonly released: Stroke[] = [];

  constructor(private readonly game: Game) {
    this.map = game.map();
  }

  private release(index: number) {
    this.released.push(this.strokes[index]);
    this.strokes.splice(index, 1);
  }

  get empty() {
    return this.strokes.length === 0;
  }

  hasInk() {
    return this.strokes.some((s) => s.ink.size);
  }

  // An overrun endpoint need not be on the same shore as the remaining ink.
  regions(labels: Readonly<Uint32Array>) {
    const regions = new Set<number>();
    for (const s of this.strokes)
      for (const t of s.ink.keys()) regions.add(labels[t]);
    return regions;
  }

  // Reuse the same land traversal as rallies. The compact, smooth kernel
  // reaches zero at the edge, with no border or cursor drawn over the map.
  private stamp(s: Stroke, at: TileRef, owner: number, visit: Visit) {
    const map = this.map;
    const r2 = s.radius * s.radius;
    visit(owner, at, s.radius, (t) => {
      const d2 = map.euclideanDistSquared(at, t);
      if (d2 >= r2) return;
      const w = (1 - d2 / r2) ** 2;
      const prev = s.ink.get(t) ?? 0;
      if (prev >= w) return;
      s.ink.set(t, w);
      s.area += w - prev;
    });
  }

  // A rejected start ends the previous gesture, not its defense. If the
  // latest ink is overrun before the next sample, older lines stay closed too.
  interruptStroke() {
    for (const s of this.strokes) s.closed = true;
  }

  // A double-click upgrades its most recent local tap, which need not
  // be the closest. Otherwise redirect only the nearest matching pulse.
  private replaceLocalPulse(
    tile: TileRef,
    quick: boolean,
    sameShore: (s: Stroke) => boolean,
  ) {
    let nearest = Infinity;
    let replace = -1;
    for (let i = this.strokes.length - 1; i >= 0; i--) {
      const s = this.strokes[i];
      if (!s.pulse || !sameShore(s)) continue;
      const d2 = this.map.euclideanDistSquared(s.tile, tile);
      const limit = quick ? RALLY_ADJUST_DISTANCE : s.radius * 0.75;
      if (d2 > limit ** 2 || d2 >= nearest) continue;
      replace = i;
      if (quick || d2 === 0) break;
      nearest = d2;
    }
    if (replace >= 0) this.release(replace);
  }

  // New and renewed orders are at the end. Recheck the two quotas when
  // shores rejoin, not just when a new point is added.
  enforceLimits(player: Player, links: QuickLandLinks) {
    if (this.strokes.length <= PULSE_LIMIT) return false;
    const labels = links.islandLabels(player);
    const counts = new Map<number, number>();
    let removed = false;
    for (let i = this.strokes.length - 1; i >= 0; i--) {
      const s = this.strokes[i];
      const tile = anchor(s);
      if (tile === undefined) continue;
      const shore = labels?.[tile] ?? 0;
      const key = shore * 2 + Number(s.pulse);
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      if (count > (s.pulse ? PULSE_LIMIT : GUARD_LIMIT)) {
        this.release(i);
        removed = true;
      }
    }
    return removed;
  }

  paint(
    p: Player,
    tile: TileRef,
    share: number,
    focus: number,
    phase: GuardPaint | "pulse",
    visit: Visit,
    labels?: Readonly<Uint32Array>,
    carry?: Rally,
  ) {
    const map = this.map;
    const old = this.strokes[this.strokes.length - 1];
    const pulse = phase === "pulse";
    const quick = phase === "quick";
    // A cached component label is meaningful only on the owner's land.
    // A captured endpoint can now carry the same number for another player.
    const sameShore = (s: Stroke) =>
      !labels ||
      (map.ownerID(s.tile) === p.smallID() && labels[s.tile] === labels[tile]);
    const start =
      phase === "start" ||
      quick ||
      pulse ||
      !old ||
      old.closed === true ||
      old.pulse ||
      !sameShore(old);
    let stroke: Stroke;
    if (start) {
      const radiusFor = (f: number) =>
        Math.max(3, Math.sqrt(p.numTilesOwned()) * (0.32 - 0.18 * f));
      const radius = radiusFor(focus);
      this.replaceLocalPulse(tile, quick, sameShore);
      // A land detour can separate two taps that look adjacent. The wave
      // was already classified by route, so don't apply proximity again.
      if (carry) {
        const f = carry.strength / 100;
        const wave = point(
          carry.tile,
          radiusFor(f),
          concentration(carry.share, f),
          "pulse",
          carry.age,
        );
        this.stamp(wave, wave.tile, p.smallID(), visit);
        this.strokes.push(wave);
      }
      // Renew an unchanged point, never an entire old path just because
      // the new press happens to begin at its endpoint.
      const previous =
        !pulse &&
        this.strokes.find(
          (s) =>
            s.tile === tile &&
            !s.pulse &&
            s.ink.has(tile) &&
            !s.path &&
            (quick || (s.radius === radius && s.age <= hold(s))),
        );
      if (previous) {
        this.strokes.splice(this.strokes.indexOf(previous), 1);
        delete previous.closed;
        previous.age = 0;
        if (quick) {
          previous.autoCharge = true;
          previous.samples = Math.max(previous.samples, QUICK_SAMPLES);
        } else {
          delete previous.autoCharge;
          previous.samples = Math.min(GUARD_FULL_SAMPLES, previous.samples + 1);
        }
        previous.share = share;
        this.strokes.push(previous);
        return;
      }
      stroke = point(tile, radius, share, phase);
      this.strokes.push(stroke);
    } else {
      stroke = old;
      stroke.age = 0;
      stroke.samples = Math.min(GUARD_FULL_SAMPLES, stroke.samples + 1);
      if (tile === old.tile && old.ink.has(tile)) return;
    }
    const id = p.smallID();
    if (!start && phase === "move") {
      const x = map.x(stroke.tile),
        y = map.y(stroke.tile);
      const dx = map.x(tile) - x,
        dy = map.y(tile) - y;
      const steps = Math.max(Math.abs(dx), Math.abs(dy));
      // Never interpolate through an inlet, enemy land or a cut in the line.
      const stride = Math.max(1, Math.floor(stroke.radius / 3));
      for (let i = 1; i < steps; i++) {
        const t = map.ref(
          x + Math.round((i * dx) / steps),
          y + Math.round((i * dy) / steps),
        );
        if (map.ownerID(t) !== id) break;
        if (i % stride === 0) this.stamp(stroke, t, id, visit);
      }
    }
    if (!start && stroke.tile !== tile) stroke.path = true;
    this.stamp(stroke, tile, id, visit);
    stroke.tile = tile;
  }

  // A severed line keeps its charge and age on both shores. From here
  // on, erosion, renewal and further input affect only their own ink.
  split(split: LandSplit, links: QuickLandLinks) {
    const guarded = new Set<number>();
    for (let i = this.strokes.length - 1; i >= 0; i--) {
      const s = this.strokes[i];
      const tip = anchor(s);
      if (tip === undefined) continue;
      const label = links.label(tip);
      if (!split.edges.has(label)) continue;
      guarded.add(label);
      const fragments = new Map<number, Stroke>();
      const move = (t: TileRef) => {
        const weight = s.ink.get(t);
        if (!weight) return;
        const other = links.label(t);
        if (other === label) return;
        guarded.add(other);
        let fragment = fragments.get(other);
        if (!fragment)
          fragments.set(
            other,
            (fragment = {
              ...s,
              tile: t,
              ink: new Map(),
              area: 0,
              closed: true,
              eroded: true,
            }),
          );
        fragment.ink.set(t, weight);
        fragment.area += weight;
        s.ink.delete(t);
      };
      if (label === split.retained) {
        for (const tiles of split.detached.values())
          for (const t of tiles) move(t);
      } else {
        for (const t of s.ink.keys()) move(t);
      }
      if (!fragments.size) continue;
      const lostPerArea = s.lost / s.area;
      for (const fragment of fragments.values()) {
        fragment.lost = fragment.area * lostPerArea;
        s.area -= fragment.area;
        this.strokes.splice(i, 0, fragment);
      }
      s.lost = s.area * lostPerArea;
      s.eroded = true;
    }
    return guarded;
  }

  lose(tile: TileRef) {
    for (const s of this.strokes) {
      const w = s.ink.get(tile);
      if (w === undefined) continue;
      s.ink.delete(tile);
      s.lost += w;
      s.area = Math.max(0, s.area - w);
      s.eroded = true;
    }
  }

  tick() {
    const dirty: TileRef[] = [];
    for (const s of this.strokes) {
      let changed = false;
      if (s.eroded) {
        changed = true;
        delete s.eroded;
      }
      s.age++;
      if (
        s.samples < GUARD_FULL_SAMPLES &&
        s.age <= hold(s) &&
        (s.autoCharge || (s.path && !s.pulse && s.age >= 3))
      ) {
        s.samples = Math.min(
          GUARD_FULL_SAMPLES,
          s.samples + (s.autoCharge ? 2 : 1),
        );
        changed = true;
      }
      if (s.age > hold(s) || !s.ink.size) changed = true;
      if (changed) dirty.push(anchor(s) ?? s.tile);
    }
    if (dirty.length)
      for (let i = this.strokes.length - 1; i >= 0; i--) {
        const s = this.strokes[i];
        if (!s.ink.size || s.age >= hold(s) + fade(s)) this.release(i);
      }
    return dirty;
  }

  prepared(tile: TileRef) {
    let best;
    for (const s of this.strokes) {
      if (s.pulse) continue;
      const share = charge(s) * available(s) * (s.ink.get(tile) ?? 0);
      if (share > (best?.share ?? 0)) best = { tile, radius: s.radius, share };
    }
    return best;
  }

  forEachAnchor(report: ReportAnchor) {
    for (const s of this.strokes) {
      const tile = anchor(s);
      if (tile === undefined) continue;
      const gathering =
        s.samples < GUARD_FULL_SAMPLES &&
        (s.autoCharge === true ||
          s.path ||
          (s === this.strokes[this.strokes.length - 1] &&
            !s.closed &&
            s.age === 0));
      report(
        tile,
        s.pulse ? "rally" : "guard",
        charge(s) * available(s),
        s.age > hold(s) ? "fading" : gathering ? "gathering" : "holding",
        hold(s) + fade(s) - s.age,
      );
    }
  }

  // When a compact brush would overfill a cell, preserve the shape of
  // the ink up to the ceiling. Let the rest spread around the overloaded
  // cells on this shore, leaving the distant flank at its requested base.
  private placeReserve(owner: number, mass: Float64Array, region: Region) {
    const { total, count, share, weights, paint, peak } = region;
    if (!weights?.size || !share || !total) return;
    const reserved = total * share;
    const base = garrison(region);
    const ceiling = (total / count) * MAX_LOCAL_DENSITY_RATIO;
    const scale = reserved / paint;
    const room = ceiling - base;
    const capped = room / peak;
    const excess = reserved - capped * paint;
    if (scale * peak <= room || excess <= 0) {
      weights.forEach((weight, t) => {
        mass[t] += weight * scale;
      });
      return;
    }

    const scratch = tileTraversalScratch(this.game);
    const gen = bumpTraversalGeneration(scratch);
    const { stack: queue, visited } = scratch;
    queue.length = 0;
    weights.forEach((weight, t) => {
      mass[t] = Math.min(ceiling, mass[t] + capped * weight);
      if (scale * weight > room) {
        visited[t] = gen;
        queue.push(t);
      }
    });

    // Give each ring a fraction (1 - d²/R²)² of its spare capacity.
    // Summing the three coefficients while flooding lets us solve for
    // the exact radius R once, without rescanning the land for each trial.
    const offset = Math.sqrt(paint / peak);
    const ends: number[] = [];
    const sides = [0, 0, 0, 0];
    let capacity = 0;
    let second = 0;
    let fourth = 0;
    for (let start = 0; start < queue.length;) {
      const end = queue.length;
      const d = offset + ends.length;
      const d2 = d * d;
      ends.push(end);
      let spare = 0;
      for (let i = start; i < end; i++) spare += ceiling - mass[queue[i]];
      capacity += spare;
      second += spare * d2;
      fourth += spare * d2 * d2;
      const next = 1 / (d + 1) ** 2;
      if (capacity - next * (2 * second - next * fourth) >= excess) break;
      for (let i = start; i < end; i++) {
        const n = this.map.neighbors4(queue[i], sides);
        for (let j = 0; j < n; j++) {
          const t = sides[j];
          if (
            visited[t] === gen ||
            this.map.ownerID(t) !== owner ||
            !this.map.isLand(t)
          )
            continue;
          visited[t] = gen;
          queue.push(t);
        }
      }
      start = end;
    }
    const unused = capacity - excess;
    // Smaller root of capacity - 2*second/R² + fourth/R⁴ = excess.
    const inverseRadiusSquared =
      unused / (second + Math.sqrt(Math.max(0, second ** 2 - fourth * unused)));
    let index = 0;
    for (let layer = 0; layer < ends.length; layer++) {
      const blend = (1 - (offset + layer) ** 2 * inverseRadiusSquared) ** 2;
      for (; index < ends[layer]; index++) {
        const t = queue[index];
        mass[t] += (ceiling - mass[t]) * blend;
      }
    }
    queue.length = 0;
  }

  distribute(
    p: Player,
    mass: Float64Array,
    links: QuickLandLinks,
    rallied?: ReadonlySet<number>,
    affected?: readonly TileRef[],
  ) {
    const labels = links.islandLabels(p);
    const tiles = p.tiles();
    if (!tiles.size) return;
    // Only visited shores are eligible. An unrelated island may have an
    // uneven garrison even without an active order (for example a retreat).
    const regions = new Map<number, Region>();
    const visit = (label: number) => {
      let g = regions.get(label);
      if (!g) {
        g = { total: 0, count: 0, paint: 0, share: 0, peak: 0 };
        regions.set(label, g);
      }
      return g;
    };
    if (labels) {
      for (const s of this.released) {
        for (const t of s.ink.keys()) visit(labels[t]);
        if (!s.ink.size) {
          const sides = [0, 0, 0, 0];
          const n = this.map.neighbors4(s.tile, sides);
          for (let j = 0; j < n; j++)
            if (this.map.ownerID(sides[j]) === p.smallID())
              visit(labels[sides[j]]);
        }
      }
    }
    this.released.length = 0;
    if (labels && affected) {
      for (const t of affected)
        if (this.map.ownerID(t) === p.smallID()) visit(labels[t]);
    }

    // A single connected stroke can use its own ink directly. Multiple
    // places divide one budget, counting an overlapping brush only once.
    if (!labels && this.strokes.length === 1) {
      const s = this.strokes[0];
      const t = anchor(s);
      if (t !== undefined) {
        const g = visit(0);
        g.share = charge(s) * available(s);
        g.weights = s.ink;
        g.paint = s.area;
        g.peak = s.ink.get(t)!;
      }
    } else {
      for (const s of this.strokes) {
        const strength = charge(s) * available(s);
        if (!strength) continue;
        s.ink.forEach((w, t) => {
          const id = labels?.[t] ?? 0;
          if (labels && affected && !regions.has(id)) return;
          const g = visit(id);
          const weights = (g.weights ??= new Map());
          const prev = weights.get(t) ?? 0;
          const value = w * strength;
          if (value > prev) {
            weights.set(t, value);
            g.paint += value - prev;
            g.peak = Math.max(g.peak, value);
          }
          g.share = Math.max(g.share, strength);
        });
      }
    }
    if (!labels) {
      const g = visit(0);
      g.count = tiles.size;
      g.total = p.troops();
      const base = garrison(g);
      tiles.forEach((t) => {
        mass[t] = base;
      });
    } else {
      if (rallied) for (const label of rallied) regions.delete(label);
      if (!regions.size) return;
      tiles.forEach((t) => {
        const g = regions.get(labels[t]);
        if (!g) return;
        g.count++;
        g.total += mass[t];
      });
      for (const g of regions.values()) g.total = Math.round(g.total);
      tiles.forEach((t) => {
        const g = regions.get(labels[t]);
        if (g) mass[t] = garrison(g);
      });
    }
    for (const g of regions.values()) this.placeReserve(p.smallID(), mass, g);
  }

  snapshot(): State {
    return this.strokes.map(({ ink, autoCharge, closed, ...s }) => ({
      ...s,
      ...(autoCharge && { autoCharge }),
      ...(closed && { closed }),
      tiles: Uint32Array.from(ink.keys()),
      weights: Float64Array.from(ink.values()),
    }));
  }

  restore(state: State) {
    this.strokes = state.map(({ tiles, weights, ...s }) => {
      const ink = new Map<TileRef, number>();
      for (let i = 0; i < tiles.length; i++) ink.set(tiles[i], weights[i]);
      return { ...s, ink };
    });
  }
}
