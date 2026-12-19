import type { TileRef } from "@openfront/engine-api/game/GameMap";
import { PlayerType } from "@openfront/engine-api/game/GameTypes";
import { pow } from "@openfront/engine-lib/DetMath";
import type { Player } from "../game/Game";
import type { HoldDirective, PushDirective } from "./FlowDirectives";
import type { FlowField, Region } from "./FlowField";

export const FLOW_MAX_HOLD_DENSITY_RATIO = 4;
const GATHER_TICKS = 4;
const RELEASE_TICKS = 30;
const HUMAN_COMBAT_GLOW_FALLOFF = [1, 0.82, 0.64, 0.46, 0.3, 0.16] as const;
const AI_COMBAT_GLOW_FALLOFF = [1, 0.72, 0.48, 0.28] as const;
const WILDERNESS_GLOW_FALLOFF = [1, 0.58] as const;

export interface Contact {
  srcTile: TileRef;
  dstTile: TileRef;
  attackerID: number;
  defenderID: number;
  directive: PushDirective;
  weight: number;
  force: number;
  /** Fraction of this tick still available on a continuing lane. */
  remaining?: number;
  counter?: number;
  /** Density at departure for the local wilderness muster check. */
  muster?: number;
}

export interface Front {
  line: Contact[];
  extra: Map<TileRef, number>;
  backing: number;
}

export interface Projection {
  base: number;
  local: Map<TileRef, number>;
  holds: HoldDirective[];
  fronts: Map<PushDirective, Front>;
}

// Collect the real bank's edges once, including when several orders
// concentrate on different parts of the same border.
function departureEdges(field: FlowField, player: Player, source?: TileRef) {
  const { map } = field;
  const id = player.smallID();
  const labels = field.supply.labels(player);
  const sides = [0, 0, 0, 0];
  const edges = new Map<number, TileRef[]>();
  for (const src of field.borderSources(player)) {
    if (labels && source !== undefined && labels[src] !== labels[source])
      continue;
    const count = map.neighbors4(src, sides);
    for (let i = 0; i < count; i++) {
      const dst = sides[i];
      const target = map.ownerID(dst);
      if (target === id || !map.isLand(dst) || map.isImpassable(dst)) continue;
      const group = edges.get(target);
      if (group) group.push(src, dst);
      else edges.set(target, [src, dst]);
    }
  }
  return edges;
}

/** Dispatch, projection and combat must agree on the actual departure band. */
export function contacts(
  field: FlowField,
  attacker: Player,
  dir: PushDirective,
  edges = departureEdges(field, attacker, dir.sourceTile),
): Contact[] {
  const { map } = field;
  const ownerID = attacker.smallID();
  const source = dir.sourceTile;
  if (source !== undefined && map.ownerID(source) !== ownerID) return [];
  const targetID = dir.targetID;
  const directions = new Map<TileRef, number>();
  const raw: {
    src: TileRef;
    dst: TileRef;
    dist: number;
    radialGap: number;
    wrap: number;
  }[] = [];
  let minDist = Infinity;

  const group = edges.get(targetID);
  if (!group) return [];
  for (let i = 0; i < group.length; i += 2) {
    const src = group[i],
      dst = group[i + 1];
    const dx = dir.aimTile !== undefined ? map.x(dst) - dir.aimX : 0;
    const dy = dir.aimTile !== undefined ? map.y(dst) - dir.aimY : 0;
    const dist = dir.aimTile !== undefined ? Math.sqrt(dx * dx + dy * dy) : 0;
    if (dist < minDist) minDist = dist;
    raw.push({ src, dst, dist, radialGap: 0, wrap: 0 });
    if (targetID) directions.set(src, (directions.get(src) ?? 0) + 1);
  }

  const result: Contact[] = [];
  const focus = dir.aimTile === undefined ? 0 : dir.focus;
  const nearest = raw.find((c) => c.dist === minDist)!;
  const nearX = map.x(nearest.dst);
  const nearY = map.y(nearest.dst);
  const nearDx = nearX - dir.aimX;
  const nearDy = nearY - dir.aimY;
  const hasDirection = focus > 0 && !dir.arrived && minDist > 0.5;
  const nearUx = hasDirection ? nearDx / minDist : 0;
  const nearUy = hasDirection ? nearDy / minDist : 0;

  // Concentration selects a continuous gravity-weighted band of the frontier.
  // - Outside the supporting tangent hyperplane at the closest contact
  //   (flat straight borders, convex fronts, advancing spearheads): proj >= minDist,
  //   so separation equals exact Euclidean distance from the closest contact,
  //   keeping 100% focus a razor-sharp 5-12px spearhead invariant to click depth.
  // - Inside the tangent hyperplane (concave bays, C-shapes, O-ring encirclements
  //   wrapping around the click): proj < minDist switches smoothly to a true
  //   long-tail inverse-square gravity well (no 12px hard cutoff), so asymmetric
  //   real-map encirclements pull all surrounding sides inward by proximity.
  const reach = targetID
    ? Math.max(5, Math.min(12, Math.sqrt(dir.budgetInitial / 1500)))
    : Math.max(8, Math.min(24, Math.sqrt(dir.budgetInitial / 600))) *
      (dir.arrived ? 2 : 1);
  // Compute the distance once, using only deterministic arithmetic.
  let span = reach;
  for (const c of raw) {
    const radialGap = Math.max(0, c.dist - minDist);
    c.radialGap = radialGap;
    if (!focus) {
      c.dist = 0;
    } else if (dir.arrived || !hasDirection) {
      c.dist = radialGap;
    } else {
      const cx = map.x(c.dst);
      const cy = map.y(c.dst);
      const proj = (cx - dir.aimX) * nearUx + (cy - dir.aimY) * nearUy;
      const nearDist = Math.sqrt((cx - nearX) ** 2 + (cy - nearY) ** 2);
      if (proj >= minDist) {
        c.dist = nearDist;
      } else {
        const w = Math.min(1, (minDist - proj) / Math.max(1, minDist * 0.5));
        const smooth = w * w * (3 - 2 * w);
        c.wrap = smooth;
        c.dist = targetID
          ? nearDist
          : nearDist + smooth * (radialGap * 0.75 - nearDist);
      }
    }
    span = Math.max(span, c.dist);
  }
  const spread = 1 - focus;
  const width = !focus
    ? Infinity
    : targetID
      ? reach + (span * spread * spread) / focus
      : reach +
        Math.sqrt(map.width() ** 2 + map.height() ** 2) *
          (spread * spread) ** 2;
  const gravScale = Math.max(14, reach * 1.8) + spread * 48;
  let totalWeight = 0;
  for (const { src, dst, dist: separation, radialGap, wrap } of raw) {
    // A corner shares one source pixel across its outgoing edges. The
    // compact kernel reaches zero with zero slope at the edge of the band.
    let weight: number;
    if (targetID) {
      let flatWeight = 0;
      if (separation <= width) {
        const distanceSquared = (separation / width) ** 2;
        flatWeight = (1 - distanceSquared ** 2) ** 2;
      }
      if (wrap > 0) {
        const gravWeight = 1 / (1 + (radialGap / gravScale) ** 2);
        weight =
          (flatWeight + wrap * (gravWeight - flatWeight)) /
          directions.get(src)!;
      } else {
        weight = flatWeight / directions.get(src)!;
      }
      if (!(weight > 1e-6)) continue;
      totalWeight += weight;
    } else {
      if (separation > width) continue;
      weight = 1 - focus + focus / (1 + (separation / (reach * 0.6)) ** 2);
    }
    result.push({
      srcTile: src,
      dstTile: dst,
      attackerID: ownerID,
      defenderID: targetID,
      directive: dir,
      weight,
      force: 0,
    });
  }
  if (targetID) {
    // True per-border-pixel attacking troops: sum(ct.force) === budgetRemaining.
    // Focus redistributes the locked column along the contact band without
    // diluting it across rear territory area.
    for (const ct of result) {
      ct.weight /= totalWeight;
      ct.force = dir.budgetRemaining * ct.weight;
    }
  }
  return result;
}

function localOrders(field: FlowField, id: number, bank: Region) {
  const here = (t: TileRef) =>
    field.map.ownerID(t) === id && field.region(id, t) === bank;
  const holds = (field.holds.get(id) ?? []).filter((h) => here(h.anchorTile));
  const pushes = (field.pushes.get(id) ?? []).filter(
    (d) => d.sourceTile !== undefined && here(d.sourceTile),
  );
  let total = bank.mass;
  for (const h of holds) total += h.reserve;
  for (const d of pushes) total += d.budgetRemaining;
  return { holds, pushes, mean: total / bank.tiles };
}

/**
 * A column's unexposed ranks back the line uniformly on its bank. Only
 * its exposed ranks add contrast at the front. Subtract those ranks from
 * backing so integrating the texture reproduces the actual locked budget.
 */
export function projectRegion(
  field: FlowField,
  player: Player,
  bank: Region,
): Projection {
  const { holds, pushes, mean } = localOrders(field, player.smallID(), bank);
  const fronts = new Map<PushDirective, Front>();
  const local = new Map<TileRef, number>();
  const requested = new Map<TileRef, number>();
  const cap = (FLOW_MAX_HOLD_DENSITY_RATIO - 1) * mean;
  let base = bank.mass / bank.tiles;
  for (const h of holds) {
    if (h.reserve <= 0 || !(h.weightSum > 0)) continue;
    const scale = h.reserve / h.weightSum;
    for (const [t, w] of h.weights) {
      local.set(t, (local.get(t) ?? 0) + w * scale);
    }
  }

  const { map, topo } = field;
  const ownerID = player.smallID();
  const sides = [0, 0, 0, 0];
  const pushGlows = new Map<PushDirective, Map<TileRef, number>>();
  const edges = pushes.length
    ? departureEdges(field, player, pushes[0].sourceTile)
    : undefined;
  for (const d of pushes) {
    const line = contacts(field, player, d, edges);
    const extra = new Map<TileRef, number>();
    for (const ct of line) extra.set(ct.srcTile, 0);
    const density = d.budgetRemaining / bank.tiles;
    // Saturate broad lines gradually. A narrow focused column can
    // concentrate more of the same reserve into its exposed ranks.
    const desired =
      Math.max(1.25 * density, 7 * pow(density, 2 / 3)) +
      2.2 * density * d.focus;
    const bonus = Math.min(
      Math.max(0, desired - density),
      d.budgetRemaining / Math.max(1, extra.size),
    );
    // Spread a conserved 3-ring interior gradient behind the 1px border so
    // attacking troop surges visibly deepen behind the front without crossing rivers.
    const glow = new Map<TileRef, number>();
    let frontier: TileRef[] = [];
    for (const t of extra.keys()) {
      extra.set(t, bonus);
      glow.set(t, bonus);
      frontier.push(t);
    }
    if (bonus > 0 && frontier.length > 0) {
      const falloff = d.targetID
        ? player.type?.() === PlayerType.Human
          ? HUMAN_COMBAT_GLOW_FALLOFF
          : AI_COMBAT_GLOW_FALLOFF
        : WILDERNESS_GLOW_FALLOFF;
      for (let ring = 1; ring < falloff.length; ring++) {
        const ringBonus = bonus * falloff[ring];
        const next: TileRef[] = [];
        for (const t of frontier) {
          const n = map.neighbors4(t, sides);
          for (let i = 0; i < n; i++) {
            const nb = sides[i];
            if (
              glow.has(nb) ||
              map.ownerID(nb) !== ownerID ||
              topo.tileToCell[nb] < 0
            )
              continue;
            glow.set(nb, ringBonus);
            next.push(nb);
          }
        }
        if (!next.length) break;
        frontier = next;
      }
      let glowSum = 0;
      for (const amount of glow.values()) glowSum += amount;
      if (glowSum > d.budgetRemaining && glowSum > 0) {
        const shrink = d.budgetRemaining / glowSum;
        for (const [tile, amount] of glow) glow.set(tile, amount * shrink);
        for (const [tile, amount] of extra) extra.set(tile, amount * shrink);
      }
      for (const [tile, amount] of glow) {
        requested.set(tile, (requested.get(tile) ?? 0) + amount);
      }
    }
    pushGlows.set(d, glow);
    fronts.set(d, { line, extra, backing: 0 });
  }
  // Resolve overlapping columns together so neither click order nor a
  // second front can evict an existing guard from the painted tiles.
  for (const [tile, amount] of requested) {
    const room = Math.max(0, cap - (local.get(tile) ?? 0));
    requested.set(tile, amount > room ? room / amount : 1);
  }
  for (const [d, front] of fronts) {
    const glow = pushGlows.get(d)!;
    let exposed = 0;
    for (const [tile, amount] of glow) {
      const scaled = amount * (requested.get(tile) ?? 1);
      if (front.extra.has(tile)) front.extra.set(tile, scaled);
      exposed += scaled;
      local.set(tile, (local.get(tile) ?? 0) + scaled);
    }
    front.backing = Math.max(0, d.budgetRemaining - exposed) / bank.tiles;
    base += front.backing;
  }
  return { base, local, holds, fronts };
}

/** No rear transport steps. Only guards take time to gather and disperse. */
export class FlowTransport {
  constructor(private readonly field: FlowField) {}

  setHoldTarget(h: HoldDirective) {
    const bank = this.field.region(h.ownerID, h.anchorTile);
    const { mean } = localOrders(this.field, h.ownerID, bank);
    const effectiveArea =
      h.maxWeight > 0 ? h.weightSum / h.maxWeight : h.tiles.size;
    // Keep 5% headroom below the hard 4x safety clamp so distant combat
    // casualties do not trim unrelated holds.
    h.targetReserve = Math.min(
      (bank.mass + h.reserve) * h.share,
      0.95 * (FLOW_MAX_HOLD_DENSITY_RATIO - 1) * mean * effectiveArea,
    );
    this.muster(h);
  }

  private muster(h: HoldDirective) {
    let next = h.reserve;
    const remaining = h.holdTicks - h.age;
    if (remaining < RELEASE_TICKS) next *= remaining / (remaining + 1);
    else if (h.age <= GATHER_TICKS) {
      const frac = 0.4 + 0.6 * (h.age / GATHER_TICKS);
      next = Math.max(next, h.targetReserve * frac);
    }
    this.limitHold(h, next);
  }

  // A cut or distant casualties may reduce the region mean. Return any
  // overflow on this bank without advancing the guard's timer a second time.
  limitHold(h: HoldDirective, next = h.reserve) {
    const id = h.ownerID;
    const bank = this.field.region(id, h.anchorTile);
    const { mean, holds } = localOrders(this.field, id, bank);
    if (!(h.weightSum > 0) || !(h.maxWeight > 0)) {
      if (h.reserve > 0) this.field.adjustFree(id, bank, h.reserve);
      h.reserve = 0;
      return;
    }
    const maxExtra = (FLOW_MAX_HOLD_DENSITY_RATIO - 1) * mean;
    const other = holds.filter(
      (o) => o !== h && o.reserve > 0 && o.weightSum > 0,
    );
    let capReserve = maxExtra * (h.weightSum / h.maxWeight);
    if (other.length) {
      for (const [t, w] of h.weights) {
        if (!(w > 0)) continue;
        let atTile = maxExtra;
        for (const o of other) {
          const ow = o.weights.get(t);
          if (ow) atTile -= (o.reserve * ow) / o.weightSum;
        }
        capReserve = Math.min(
          capReserve,
          (Math.max(0, atTile) * h.weightSum) / w,
        );
      }
    }
    next = Math.min(next, h.reserve + bank.mass, Math.max(0, capReserve));
    if (next !== h.reserve) this.field.adjustFree(id, bank, h.reserve - next);
    h.reserve = next;
  }

  stepAll(
    players: readonly Player[],
    pushesByPlayer: ReadonlyMap<number, PushDirective[]>,
    holdsByPlayer: ReadonlyMap<number, HoldDirective[]>,
  ): void {
    for (const player of players) {
      const id = player.smallID();
      for (const h of holdsByPlayer.get(id) ?? []) this.muster(h);
      for (const d of pushesByPlayer.get(id) ?? []) {
        if (
          d.sourceTile === undefined ||
          this.field.map.ownerID(d.sourceTile) !== id
        )
          continue;
        d.deployed = true;
        this.field.projection(id, d.sourceTile);
      }
    }
  }
}
