import type { TileRef } from "@openfront/engine-api/game/GameMap";
import type { Player } from "../game/Game";
import { QuickLandLinks } from "../game/QuickLandLinks";
import type { PushDirective } from "./FlowDirectives";
import type { FlowField } from "./FlowField";

interface Region {
  mass: number;
  tiles: number;
}

// Reserve each soldier at most once. Resolve the whole input batch together
// so swapping the order of three simultaneous clicks cannot favour the last.
function shareReserve(pushes: readonly PushDirective[], mass: number) {
  let sum = 0;
  for (const push of pushes) sum += push.budgetRemaining;
  if (sum <= mass || sum <= 0) return;
  const fraction = Math.max(0, mass) / sum;
  for (const push of pushes) {
    const spent = push.budgetInitial - push.budgetRemaining;
    push.budgetRemaining *= fraction;
    push.budgetInitial = spent + push.budgetRemaining;
  }
}

/** Reuse the incremental four-neighbour ownership index, never a second troop ledger. */
export class FlowSupply {
  private links?: QuickLandLinks;
  private readonly sides = [0, 0, 0, 0];

  constructor(private readonly field: FlowField) {}

  change(tile: TileRef, oldID: number, newID: number) {
    return this.links?.change(tile, oldID, newID);
  }

  // Allocate the pixel index only for a match with spatial commands.
  track(player: Player) {
    this.links ??= new QuickLandLinks(
      this.field.map,
      new Uint32Array(this.field.topo.cellTiles.length),
    );
    return this.links.islandLabels(player);
  }

  labels(player: Player) {
    return this.links?.islandLabels(player);
  }

  // Only fragmented owners need sums. Read whole interior blocks at once
  // and retain pixel precision for cuts that pass through mixed blocks.
  regions(player: Player, labels: Readonly<Uint32Array>) {
    const { cellOwner, cellTroops, tileTroops, topo, map } = this.field;
    const id = player.smallID();
    const result = new Map<number, Region>();
    const add = (tile: TileRef, mass: number, count: number) => {
      const label = labels[tile];
      let region = result.get(label);
      if (!region) {
        region = { mass: 0, tiles: 0 };
        result.set(label, region);
      }
      region.mass += mass;
      region.tiles += count;
    };
    for (const c of this.field.cellsOf(id) ?? []) {
      const start = topo.cellTileOffset[c],
        end = topo.cellTileOffset[c + 1];
      if (cellOwner[c] === id)
        add(topo.cellTiles[start], cellTroops[c], end - start);
      else
        for (let i = start; i < end; i++) {
          const t = topo.cellTiles[i];
          if (map.ownerID(t) === id) add(t, tileTroops[t], 1);
        }
    }
    return result;
  }

  limitBudgets(
    pushes: readonly PushDirective[],
    total: number,
    labels?: Readonly<Uint32Array>,
    regions?: ReadonlyMap<number, Region>,
  ) {
    if (labels && regions) {
      const byBank = new Map<number, PushDirective[]>();
      for (const push of pushes) {
        const src = push.sourceTile;
        if (src === undefined) continue;
        const bank =
          this.field.map.ownerID(src) === push.ownerID ? labels[src] : 0;
        const group = byBank.get(bank);
        if (group) group.push(push);
        else byBank.set(bank, [push]);
      }
      for (const [bank, group] of byBank) {
        shareReserve(group, regions.get(bank)?.mass ?? 0);
      }
    }
    // Includes aimless orders which can draw on more than one bank.
    shareReserve(pushes, total);
  }

  /**
   * Return the closest departure shore plus any opposing/flanking own banks
   * within gravitational pull of `aim`, each with a continuous pull factor in
   * (0, 1]. Enables wide simultaneous multi-bank pincer attacks (e.g. both ends
   * of a bridge, strait, or asymmetric pocket) while keeping parallel banks
   * across a river strictly independent and never transferring troops over water.
   */
  departures(
    owner: Player,
    target: number,
    aim: TileRef,
    focus: number,
  ): { src: TileRef; pull: number }[] {
    const labels = this.track(owner);
    if (!labels) {
      const single = this.departure(owner, target, aim);
      return single !== undefined ? [{ src: single, pull: 1 }] : [];
    }
    const { map, topo } = this.field;
    const byBank = new Map<number, { src: TileRef; distSq: number }>();
    owner.borderTiles().forEach((src) => {
      const d = map.euclideanDistSquared(aim, src);
      const bank = labels[src];
      const cur = byBank.get(bank);
      if (cur && (d > cur.distSq || (d === cur.distSq && src >= cur.src)))
        return;
      const n = map.neighbors4(src, this.sides);
      for (let i = 0; i < n; i++) {
        const dst = this.sides[i];
        if (topo.tileToCell[dst] < 0 || map.ownerID(dst) !== target) continue;
        byBank.set(bank, { src, distSq: d });
        break;
      }
    });
    if (byBank.size <= 1) {
      const only = byBank.values().next().value;
      return only ? [{ src: only.src, pull: 1 }] : [];
    }
    const sorted = Array.from(byBank.values()).sort(
      (a, b) => a.distSq - b.distSq || a.src - b.src,
    );
    const primary = sorted[0];
    const minDist = Math.sqrt(primary.distSq);
    const aimX = map.x(aim);
    const aimY = map.y(aim);
    const pDx = map.x(primary.src) - aimX;
    const pDy = map.y(primary.src) - aimY;
    const out: { src: TileRef; pull: number }[] = [
      { src: primary.src, pull: 1 },
    ];
    const maxDist = minDist * 4 + 100;
    const gravScale = Math.max(28, minDist * 1.15);
    for (let i = 1; i < sorted.length; i++) {
      const cand = sorted[i];
      const dist = Math.sqrt(cand.distSq);
      if (focus > 0 && dist > maxDist) continue;
      if (minDist > 0.5 && dist > 0.5) {
        const cDx = map.x(cand.src) - aimX;
        const cDy = map.y(cand.src) - aimY;
        const cosTheta = (pDx * cDx + pDy * cDy) / (minDist * dist);
        // Only engage additional disconnected banks when they truly flank or
        // oppose the primary bank around the click (angle >= ~75°). Parallel
        // banks separated by a river remain strictly independent.
        if (cosTheta > 0.25) continue;
      }
      const gap = Math.max(0, dist - minDist - 2);
      const pull =
        focus > 0 ? Math.max(0.3, 1 / (1 + (gap / gravScale) ** 2)) : 1;
      out.push({ src: cand.src, pull });
    }
    return out;
  }

  /** A world-space aim locks to a real departure shore, even at zero focus. */
  departure(owner: Player, target: number, aim: TileRef) {
    const { map, topo } = this.field;
    let best: TileRef | undefined;
    let distance = Infinity;
    owner.borderTiles().forEach((src) => {
      const d = map.euclideanDistSquared(aim, src);
      if (d > distance || (d === distance && best !== undefined && src >= best))
        return;
      const n = map.neighbors4(src, this.sides);
      for (let i = 0; i < n; i++) {
        const dst = this.sides[i];
        if (topo.tileToCell[dst] < 0 || map.ownerID(dst) !== target) continue;
        best = src;
        distance = d;
        break;
      }
    });
    return best;
  }

  // Follow the same friendly retreat edges used by the troop field. If the
  // final pixel falls, a distant surviving island cannot inherit this push.
  displace(push: PushDirective, tile: TileRef) {
    if (push.sourceTile !== tile) return;
    const { map } = this.field;
    const count = map.neighbors4(tile, this.sides);
    for (let i = 0; i < count; i++) {
      const next = this.sides[i];
      if (map.ownerID(next) === push.ownerID) {
        push.sourceTile = next;
        return;
      }
    }
    push.budgetRemaining = 0;
  }

  reinforce(
    owner: Player,
    existing: PushDirective,
    source: TileRef,
    aim: TileRef,
  ) {
    const { map } = this.field;
    const previous = existing.sourceTile;
    const oldAim = existing.aimTile;
    if (
      previous === undefined ||
      oldAim === undefined ||
      !this.links?.connected(owner, previous, source)
    )
      return false;
    // Keep the existing tolerance for nearby clicks. Extend the aim only
    // for a reinforcement in the same lane, independent of click order.
    const near = map.euclideanDistSquared(aim, oldAim) <= 18 * 18;
    if (!existing.focus || existing.arrived) return near;
    if (
      map.euclideanDistSquared(previous, source) >
      this.field.topo.blockSize ** 2
    )
      return near;
    const x = map.x(oldAim) - map.x(previous),
      y = map.y(oldAim) - map.y(previous);
    const dx = map.x(aim) - map.x(source),
      dy = map.y(aim) - map.y(source);
    const dot = x * dx + y * dy;
    // At most 15 degrees from the current line of advance.
    if (dot <= 0) return near;
    if (Math.abs(x * dy - y * dx) > 0.268 * dot) return near;
    if (
      map.euclideanDistSquared(previous, aim) >
      map.euclideanDistSquared(previous, oldAim)
    ) {
      existing.aimTile = aim;
      existing.aimX = map.x(aim);
      existing.aimY = map.y(aim);
    }
    return true;
  }
}
