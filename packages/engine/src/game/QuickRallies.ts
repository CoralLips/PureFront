import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import { zTile } from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import type { Player } from "./Game";
import type { ReportAnchor } from "./QuickDefenseOrders";
import type { LandSplit } from "./QuickLandLinks";
import type { QuickLandTraversal } from "./QuickLandTraversal";
import type { QuickMassField } from "./QuickMassField";
import {
  MAX_LOCAL_DENSITY_RATIO,
  MIN_LOCAL_DENSITY_RATIO,
  reserveShare,
} from "./QuickReserveLimits";

// Normal speed is ten ticks/second. Gathering starts immediately, the
// initial concentration lasts a few seconds, then relaxes without input.
export const HOLD_TICKS = 40;
export const RELEASE_TICKS = 60;
export const RALLY_ADJUST_DISTANCE = 12;

function remainingWave(ticks: number) {
  const t = ticks / RELEASE_TICKS;
  return t * t * (3 - 2 * t);
}

export const rallySchema = z.object({
  tile: zTile(),
  strength: z.number(),
  share: z.number(),
  age: z.number(),
  reach: z.number(),
  gathered: z.boolean(),
  radius: z.number(),
  speed: z.number(),
});
export type Rally = z.infer<typeof rallySchema>;
type RegionLookup = NonNullable<ReturnType<QuickMassField["regionAt"]>>;
type Release = { total: number; count: number; blend: number };
type WaveTick = {
  regions: Map<Player, RegionLookup>;
  releases: Map<Player, Map<number, Release>>;
};

export function concentration(share: number, focus: number) {
  return reserveShare(share * focus * (2 - focus));
}

export class QuickRallies {
  readonly rallies = new Map<Rally, Player>();
  // A rally already discovers its connected land on the first click. Keep
  // that traversal while the owner's land is unchanged. Never serialize it.
  private readonly routes = new WeakMap<
    Rally,
    {
      version: number;
      origin: TileRef;
      tiles: Uint32Array;
      distance: Float32Array;
      reached: number;
    }
  >();
  private readonly map: GameMap;

  constructor(
    private readonly land: QuickLandTraversal,
    private readonly field: QuickMassField,
    private readonly changed: () => void,
  ) {
    this.map = land.map;
  }

  // A second, separate point needs a shared reserve. Leave the old wave
  // intact until the caller has stamped both points in the guard field.
  rally(
    player: Player,
    tile: TileRef,
    troops: number,
    strength: number,
  ): Rally | undefined {
    if (
      this.map.ownerID(tile) !== player.smallID() ||
      !player.troops() ||
      !(troops > 0)
    )
      return;
    const share = Math.min(1, troops / player.troops());
    for (const [old, owner] of this.rallies) {
      // Holding the same point extends the order, never its travel allowance.
      if (
        owner === player &&
        old.tile === tile &&
        old.share === share &&
        old.strength === strength &&
        old.age <= HOLD_TICKS
      ) {
        old.age = 1;
        return;
      }
    }
    this.field.settleNewLand(player);
    const count = this.land.flood(player.smallID(), tile);
    if (!count) return;
    const scale = Math.sqrt(count);
    const rally: Rally = {
      tile,
      strength,
      share,
      age: 0,
      reach: 0,
      gathered: false,
      radius: scale,
      speed: Math.max(3, Math.ceil(scale / 10)),
    };
    for (const [old, owner] of this.rallies) {
      if (owner === player && this.land.marks[old.tile] === this.land.stamp) {
        const step = this.land.distance[old.tile];
        if (
          old.age <= HOLD_TICKS &&
          old.strength > 0 &&
          step > Math.max(RALLY_ADJUST_DISTANCE, old.speed * 2)
        )
          return old;
        // A move within one tick's march redirects the existing wave.
        // Repeated clicks must not stack small peaks inside a mature rally.
        if (old.speed && step <= rally.speed) {
          // The previous wave already moved this tick. Refresh the order,
          // not its travel allowance, even when several inputs arrive together.
          rally.reach = Math.max(0, old.reach - step - rally.speed);
        }
        this.rallies.delete(old);
      }
    }
    const tiles = this.land.order.slice(0, count);
    const distance = new Float32Array(count);
    for (let i = 0; i < count; i++) distance[i] = this.land.distance[tiles[i]];
    this.routes.set(rally, {
      version: player.tileChangeVersion(),
      origin: tile,
      tiles,
      distance,
      reached: 0,
    });
    this.rallies.set(rally, player);
    this.advance(player, rally);
  }

  // A double-click can arrive without a separate first tap. Preserve a
  // different live wave on this shore when upgrading the clicked point.
  distantRally(player: Player, tile: TileRef) {
    for (const [old, owner] of this.rallies) {
      if (
        owner === player &&
        old.age <= HOLD_TICKS &&
        old.strength > 0 &&
        this.map.euclideanDistSquared(old.tile, tile) >
          RALLY_ADJUST_DISTANCE ** 2 &&
        this.land.links.connected(player, old.tile, tile)
      )
        return old;
    }
  }

  hasOrder(player: Player) {
    for (const owner of this.rallies.values())
      if (owner === player) return true;
    return false;
  }

  // An idle wave has no order or travel allowance. Its only purpose is
  // to let the existing garrison relax when the hold period ends.
  private idleWave(player: Player, tile: TileRef, age: number) {
    this.rallies.set(
      {
        tile,
        strength: 0,
        share: 0,
        age,
        reach: 0,
        gathered: true,
        radius: 0,
        speed: 0,
      },
      player,
    );
  }

  // All friendly neighbours of the lost tile were connected through it.
  // Only newly separated pieces of an active wave inherit its release.
  afterCut(player: Player, split: LandSplit, guarded?: ReadonlySet<number>) {
    if (!guarded?.size && !this.hasOrder(player)) return;
    const labels = this.land.links.islandLabels(player)!;
    const pieces = new Map(split.edges);
    let age: number | undefined;
    for (const [rally, owner] of this.rallies) {
      if (
        owner === player &&
        this.map.ownerID(rally.tile) === player.smallID() &&
        pieces.delete(labels[rally.tile])
      )
        age = rally.age;
    }
    // A wide guard can spill past its last brush mark. Its separated
    // fringe has no order to hold it, so begin relaxing immediately.
    if (guarded)
      for (const label of guarded) if (pieces.delete(label)) age ??= HOLD_TICKS;
    if (age !== undefined)
      for (const t of pieces.values()) this.idleWave(player, t, age);
  }

  forEachAnchor(player: Player, report: ReportAnchor) {
    for (const [rally, owner] of this.rallies) {
      if (owner !== player || !rally.strength) continue;
      const remaining = HOLD_TICKS + RELEASE_TICKS - rally.age;
      const fading = rally.age > HOLD_TICKS;
      report(
        rally.tile,
        "rally",
        concentration(rally.share, rally.strength / 100) *
          (fading ? remainingWave(remaining) : 1),
        fading ? "fading" : rally.gathered ? "holding" : "gathering",
        remaining,
      );
    }
  }

  prepare(p: Player) {
    // When two isolated armies meet, only the last order on this land
    // is active. An idle reunited army also takes time to spread out.
    let latest: Rally | undefined;
    let separated: Map<number, Rally> | undefined;
    for (const [rally, owner] of this.rallies) {
      if (owner !== p) continue;
      if (latest) {
        const labels = this.land.links.islandLabels(p);
        if (labels) separated ??= new Map([[labels[latest.tile], latest]]);
        const prior = labels ? separated!.get(labels[rally.tile]) : latest;
        if (prior) {
          // A reunited idle fragment cannot supersede its own live order.
          if (!rally.speed && prior.speed) {
            this.rallies.delete(rally);
            continue;
          }
          this.rallies.delete(prior);
        }
        if (labels) separated!.set(labels[rally.tile], rally);
      }
      latest = rally;
    }
  }

  // Only a real land bridge can reunite reserves. Losing an unrelated
  // island must not relax an otherwise idle mainland.
  rejoin(player: Player, tile: TileRef) {
    for (const [rally, owner] of this.rallies) {
      if (
        owner === player &&
        this.land.links.connected(player, rally.tile, tile)
      )
        return;
    }
    this.idleWave(player, tile, HOLD_TICKS);
  }

  lose(tile: TileRef, oldID: number) {
    for (const [rally, owner] of this.rallies)
      if (rally.tile === tile && owner.smallID() === oldID)
        this.retreat(rally, oldID);
  }

  // Retreat only onto adjacent land. A defeated island must disappear
  // before prepare() chooses the newest order on the surviving mainland.
  private retreat(rally: Rally, id: number) {
    const n = this.map.neighbors4(rally.tile, this.land.sides);
    for (let i = 0; i < n; i++) {
      const t = this.land.sides[i];
      if (this.map.ownerID(t) === id && this.map.isLand(t)) {
        rally.tile = t;
        return true;
      }
    }
    this.rallies.delete(rally);
    this.changed();
    return false;
  }

  advanceAll() {
    if (!this.rallies.size) return;
    // Every wave conserves its shore's total. Sample an island chain
    // only once per tick even when several independent waves are moving.
    const tick: WaveTick = { regions: new Map(), releases: new Map() };
    for (const [rally, player] of this.rallies)
      this.advance(player, rally, tick);
    for (const [player, regions] of tick.releases)
      this.relaxShores(player, regions);
  }

  private advance(player: Player, rally: Rally, tick?: WaveTick) {
    if (!player.isAlive()) {
      this.rallies.delete(rally);
      this.field.stationed.delete(player);
      this.changed();
      return;
    }
    const id = player.smallID();
    if (
      (this.map.ownerID(rally.tile) !== id || !this.map.isLand(rally.tile)) &&
      !this.retreat(rally, id)
    )
      return;
    const { map } = this;
    const { mass } = this.field;
    rally.age++;
    if (rally.age > HOLD_TICKS) {
      // An immediate click starts at age one; only a tick can release it.
      this.relax(player, rally, tick!.releases);
      return;
    }
    if (rally.gathered) return;
    const strength = rally.strength;
    this.field.sync(player);
    // Read the shore before flooding: indexing a new cut shares the queue.
    const lookup = tick?.regions.get(player) ?? this.field.regionAt(player);
    if (lookup) tick?.regions.set(player, lookup);
    const region = lookup?.(rally.tile);
    const mean = region
      ? region.troops / region.numTiles
      : player.troops() / player.numTilesOwned();
    rally.reach += rally.speed;
    const reach = rally.reach;
    // Visit the full circle, including its diagonals. Only cardinal paths
    // through friendly land are eligible, even at the edge of the wave.
    const limit = Math.ceil(reach * Math.SQRT2);
    let route = this.routes.get(rally);
    if (
      route &&
      (route.version !== player.tileChangeVersion() ||
        route.origin !== rally.tile)
    ) {
      this.routes.delete(rally);
      route = undefined;
    }
    const order = route?.tiles ?? this.land.order;
    const distance = route?.distance ?? this.land.distance;
    // The breadth-first order is sorted by land distance. As reach grows,
    // convert only the newly reached suffix to smooth radial distances.
    const previous = route?.reached ?? 0;
    let count = previous;
    if (route) {
      while (count < order.length && distance[count] <= limit) count++;
      route.reached = count;
    } else {
      count = this.land.flood(id, rally.tile, limit);
    }
    if (!count) return;
    rally.gathered = route
      ? count === order.length
      : distance[order[count - 1]] < limit;
    // The width should grow with the land actually reached. Otherwise a
    // small start followed by rapid expansion piles a country into a pixel.
    rally.radius = Math.max(rally.radius, Math.sqrt(count));
    const focus = strength / 100;
    const concentrated = concentration(rally.share, focus);
    const radius = Math.max(
      1.5,
      (0.34 - 0.15 * focus) * Math.min(rally.radius, 1.5 * reach),
    );
    const feather = Math.min(reach, Math.max(3 * rally.speed, 0.3 * reach));
    const participation = (d: number) => {
      const x = Math.min(1, Math.max(0, (reach - d) / feather));
      return x * x * (3 - 2 * x);
    };
    const weight = (d: number, width: number) =>
      1 / (1 + (d / width) ** 2) ** 2;
    // Compute both the available troops and their destination using the
    // same feather. The advancing edge draws a fraction over several ticks.
    let available = 0,
      area = 0,
      weightedArea = 0,
      widerArea = 0;
    for (let i = 0; i < count; i++) {
      const t = order[i];
      const index = route ? i : t;
      // Remove only the diagonal grid penalty, retaining every detour.
      if (i >= previous) {
        distance[index] =
          Math.sqrt(map.euclideanDistSquared(rally.tile, t)) +
          (distance[index] - map.manhattanDist(rally.tile, t));
      }
      const part = participation(distance[index]);
      if (part < 1) rally.gathered = false;
      if (!part) continue;
      available += part * mass[t];
      area += part;
      weightedArea += part * weight(distance[index], radius);
      widerArea += part * weight(distance[index], 2 * radius);
    }
    // Normalize the target so slider changes never compound a levy.
    // Zero focus gives an exactly uniform garrison.
    if (available > 0) {
      const floor = mean * MIN_LOCAL_DENSITY_RATIO;
      const desired = (available * (1 - concentrated)) / area;
      const base = Math.max(floor, desired);
      const room = mean * MAX_LOCAL_DENSITY_RATIO - base;
      const reserve =
        desired >= floor
          ? available * concentrated
          : Math.max(0, available - floor * area);
      let peak = reserve / weightedArea;
      let wide = 0;
      let uniform = base;
      // Mix two profiles, both 1 at the centre. Their measured areas
      // include the feather, so the wider profile only receives troops
      // from tiles the wave can reach this tick. A long thin peninsula
      // can require a further blend toward the local uniform garrison.
      if (peak > room) {
        peak = Math.max(0, room);
        if (reserve <= peak * widerArea && widerArea > weightedArea) {
          wide = (reserve - peak * weightedArea) / (widerArea - weightedArea);
          peak -= wide;
        } else {
          const extra =
            area > widerArea
              ? (reserve - peak * widerArea) / (area - widerArea)
              : 0;
          uniform += extra;
          wide = peak - extra;
          peak = 0;
        }
      }
      for (let i = 0; i < count; i++) {
        const t = order[i],
          d = distance[route ? i : t];
        const part = participation(d);
        if (!part) continue;
        const target =
          uniform +
          peak * weight(d, radius) +
          (wide ? wide * weight(d, 2 * radius) : 0);
        mass[t] += part * (target - mass[t]);
      }
      this.changed();
    }
  }

  // Fade deviations from the mean without moving any troops across a cut.
  // New recruits are already uniform and need not be materialized again.
  private relax(player: Player, rally: Rally, releases: WaveTick["releases"]) {
    const remaining = HOLD_TICKS + RELEASE_TICKS - rally.age;
    const blend = 1 - remainingWave(remaining) / remainingWave(remaining + 1);
    const { mass } = this.field;
    const tiles = player.tiles();
    const labels = this.land.links.islandLabels(player);
    this.changed();
    if (!labels) {
      if (!remaining) {
        tiles.forEach((t) => {
          mass[t] = 0;
        });
        this.field.stationed.delete(player);
      } else {
        const mean = this.field.stationed.get(player)! / tiles.size;
        tiles.forEach((t) => {
          mass[t] += blend * (mean - mass[t]);
        });
      }
    } else {
      let regions = releases.get(player);
      if (!regions) releases.set(player, (regions = new Map()));
      regions.set(labels[rally.tile], { total: 0, count: 0, blend });
    }
    if (!remaining) this.rallies.delete(rally);
  }

  private relaxShores(player: Player, regions: ReadonlyMap<number, Release>) {
    const { mass } = this.field;
    const labels = this.land.links.islandLabels(player)!;
    const tiles = player.tiles();
    tiles.forEach((t) => {
      const region = regions.get(labels[t]);
      if (!region) return;
      region.total += mass[t];
      region.count++;
    });
    tiles.forEach((t) => {
      const region = regions.get(labels[t]);
      if (region)
        mass[t] += region.blend * (region.total / region.count - mass[t]);
    });
  }
}
