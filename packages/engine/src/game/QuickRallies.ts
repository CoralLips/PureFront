import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import { zTile } from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import type { Player } from "./Game";
import type { GuardField } from "./GuardField";
import type { ReportAnchor } from "./QuickDefenseOrders";
import type { QuickLandTraversal } from "./QuickLandTraversal";
import type { QuickMassField } from "./QuickMassField";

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

export function concentration(share: number, focus: number) {
  return share * focus * (2 - focus);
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
        if (step <= rally.speed) {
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
        if (!labels) this.rallies.delete(latest);
        else {
          separated ??= new Map([[labels[latest.tile], latest]]);
          const prior = separated.get(labels[rally.tile]);
          if (prior) this.rallies.delete(prior);
          separated.set(labels[rally.tile], rally);
        }
      }
      latest = rally;
    }
    if (!latest && !this.land.links.hasIslands(p)) {
      const tile = p.tiles().values().next().value;
      if (tile !== undefined)
        this.rallies.set(
          {
            tile,
            strength: 0,
            share: 0,
            age: HOLD_TICKS,
            reach: 0,
            gathered: true,
            radius: 0,
            speed: 0,
          },
          p,
        );
    }
  }

  lose(tile: TileRef, oldID: number) {
    for (const [rally, owner] of this.rallies) {
      if (rally.tile !== tile || owner.smallID() !== oldID) continue;
      const n = this.map.neighbors4(tile, this.land.sides);
      for (let j = 0; j < n; j++) {
        if (this.map.ownerID(this.land.sides[j]) === oldID) {
          rally.tile = this.land.sides[j];
          break;
        }
      }
    }
  }

  advanceAll(guards: ReadonlyMap<Player, GuardField>) {
    for (const [rally, player] of this.rallies)
      this.advance(player, rally, guards.get(player));
  }

  private advance(player: Player, rally: Rally, guard?: GuardField) {
    if (!player.isAlive()) {
      this.rallies.delete(rally);
      this.field.stationed.delete(player);
      this.changed();
      return;
    }
    const id = player.smallID();
    if (this.map.ownerID(rally.tile) !== id || !this.map.isLand(rally.tile)) {
      // Fall back to the nearest surviving adjacent line, never a distant
      // pocket. If overrun, let the remaining garrison disperse in place.
      const n = this.map.neighbors4(rally.tile, this.land.sides);
      let adjacent = -1;
      for (let j = 0; j < n; j++)
        if (
          this.map.ownerID(this.land.sides[j]) === id &&
          this.map.isLand(this.land.sides[j])
        ) {
          adjacent = this.land.sides[j];
          break;
        }
      if (adjacent < 0) {
        this.rallies.delete(rally);
        return;
      }
      rally.tile = adjacent;
    }
    const { map } = this;
    const { mass } = this.field;
    rally.age++;
    if (rally.age > HOLD_TICKS) {
      this.relax(player, rally, guard);
      return;
    }
    if (rally.gathered) return;
    const strength = rally.strength;
    this.field.sync(player);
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
    const weight = (d: number) => 1 / (1 + (d / radius) ** 2) ** 2;
    // Compute both the available troops and their destination using the
    // same feather. The advancing edge draws a fraction over several ticks.
    let available = 0,
      area = 0,
      weightedArea = 0;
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
      available += part * mass[t];
      area += part;
      weightedArea += part * weight(distance[index]);
    }
    // Normalize the target so slider changes never compound a levy.
    // Zero focus gives an exactly uniform garrison.
    if (available > 0) {
      const base = (available * (1 - concentrated)) / area;
      const peak = (available * concentrated) / weightedArea;
      for (let i = 0; i < count; i++) {
        const t = order[i],
          d = distance[route ? i : t];
        const target = base + peak * weight(d);
        mass[t] += participation(d) * (target - mass[t]);
      }
      this.changed();
    }
  }

  // Fade deviations from the mean without moving any troops across a cut.
  // New recruits are already uniform and need not be materialized again.
  private relax(player: Player, rally: Rally, guard?: GuardField) {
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
      // A cut can leave part of a wave without a rally centre. Relax that
      // part too, once, while allowing independent orders on other shores.
      const other = guard?.regions(labels) ?? new Set<number>();
      let first: Rally | undefined;
      for (const [r, owner] of this.rallies) {
        if (owner !== player) continue;
        first ??= r;
        if (r !== rally) other.add(labels[r.tile]);
      }
      const regions = new Map<number, { total: number; count: number }>();
      tiles.forEach((t) => {
        const label = labels[t];
        if (first === rally ? other.has(label) : label !== labels[rally.tile])
          return;
        let region = regions.get(label);
        if (!region) {
          region = { total: 0, count: 0 };
          regions.set(label, region);
        }
        region.total += mass[t];
        region.count++;
      });
      tiles.forEach((t) => {
        const region = regions.get(labels[t]);
        if (region) mass[t] += blend * (region.total / region.count - mass[t]);
      });
    }
    if (!remaining) this.rallies.delete(rally);
  }
}
