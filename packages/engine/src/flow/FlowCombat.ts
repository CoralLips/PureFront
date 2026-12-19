import type { TileRef } from "@openfront/engine-api/game/GameMap";
import { TerrainType } from "@openfront/engine-api/game/GameTypes";
import type { QuickFrontVisual } from "@openfront/engine-api/game/GameUpdates";
import {
  landOccupationCost,
  STARTING_MANPOWER,
} from "../configuration/EngineConfig";
import type { Game, Player } from "../game/Game";
import type { HoldDirective, PushDirective } from "./FlowDirectives";
import type { FlowField, Region } from "./FlowField";
import { FlowFrontVisuals } from "./FlowFrontVisuals";
import type { Contact as FrontContact, Front } from "./FlowTransport";
import { WildernessWave, wildernessTilesPerTick } from "./FlowWilderness";

const MAX_WILDERNESS_SUBWAVES = 3;
const MAX_COMBAT_SUBWAVES = 4;
const FRONT_BACKING_DEPTH = 4;
const ENGAGE_FRACTION = 0.04;
const MAX_MARCH_CARRY = terrainResistance(TerrainType.Mountain);
const MIN_COST = landOccupationCost(TerrainType.Plains);
// Only the stationary part of a defending force benefits from cover.
const CLASH_RATE = 0.58;
const ASSAULT_RATE = 0.35;
const HOLDING_ADVANTAGE = 1.3;

interface Capture {
  primary: FrontContact;
  cost: number;
  priority: number;
  marchTime: number;
  arrival?: number;
  remaining: number;
  /** An assault can still be stopped during the occupation payment pass. */
  resistedLoss?: number;
  otherLosses?: [FrontContact, number][];
  guarded?: boolean;
}

function terrainResistance(terrain: TerrainType) {
  return terrain === TerrainType.Plains
    ? 1
    : terrain === TerrainType.Highland
      ? 1.25
      : 1.75;
}

// Stationary troops absorb pressure. Opposing columns also cancel forward
// momentum and pin an extra rank per four exposed ranks.
function advanceSpeed(force: number, home: number, reverse: number) {
  const denom = force + home + 1.25 * reverse;
  if (denom <= 0) return 0;
  const share = Math.max(0, force - reverse) / denom;
  // Physics-first high-dynamic-range tactical curve:
  // - Outnumbered <= 1:3 (0.22-0.25): 0 (brick wall while taking casualties)
  // - Outnumbered 1:2 (0.33): ~0.009 px/tick (wall)
  // - Equal 1:1 (0.50): ~0.13 px/tick (~1.3 px/s heavy grind; any hold/counter halts to 0)
  // - 1.5:1 (0.60): ~0.45 px/tick (steady pressure)
  // - 2:1 (0.67): ~1.24 px/tick (12 px/s crisp flat sweep — ~10x faster than 1:1)
  // - 3:1 (0.75): ~2.48 px/tick (25 px/s breakthrough — ~19x faster than 1:1)
  // - 5:1+ (0.83+): ~3.42-3.60 px/tick (35 px/s surgical breach tear across 4 subwaves)
  if (share <= 0.22) return 0;
  const u = (share - 0.22) / 0.78;
  const grind = 2.8 * u * u * u;
  const t = Math.max(0, Math.min(1, (share - 0.56) / 0.34));
  const rout = 3.55 * t * t * (3 - 2 * t);
  return Math.min(3.6, grind + rout * (1 - grind / 3.8));
}

/** Sample the front, balance losses, then pay for captures before changing any owners. */
export class FlowCombat {
  private readonly fronts: FlowFrontVisuals;
  private readonly marchCredit = new WeakMap<PushDirective, number>();
  private readonly waves = new WeakMap<PushDirective, WildernessWave>();
  /** Accumulated fractional capture progress on contested tiles, keyed by dstTile. */
  private readonly progress = new Map<
    TileRef,
    { attackerID: number; value: number }
  >();

  constructor(
    private readonly game: Game,
    private readonly field: FlowField,
  ) {
    this.fronts = new FlowFrontVisuals(field.map);
  }

  frontVisuals(viewerID: number): QuickFrontVisual[] {
    return this.fronts.forViewer(viewerID);
  }

  clearTileProgress(tile: TileRef): void {
    this.progress.delete(tile);
    this.fronts.forget(tile);
  }

  /**
   * Resolve one tick of simultaneous frontier combat across all active pushes.
   */
  resolve(
    players: readonly Player[],
    pushesByPlayer: Map<number, PushDirective[]>,
  ): void {
    this.fronts.beginTick();
    const map = this.game.map();
    const playerByID = new Map<number, Player>();
    for (const p of players) {
      if (p.isAlive()) playerByID.set(p.smallID(), p);
    }

    let byTarget = new Map<TileRef, FrontContact[]>();
    for (const [ownerID, directives] of pushesByPlayer) {
      if (!playerByID.has(ownerID)) continue;
      for (const dir of directives) {
        const src = dir.sourceTile;
        if (
          dir.budgetRemaining < MIN_COST ||
          src === undefined ||
          map.ownerID(src) !== ownerID
        )
          continue;
        const front = this.field.projection(ownerID, src).fronts.get(dir)!;
        const { line } = front;
        if (
          !line.length ||
          !line.some(
            (ct) =>
              dir.budgetRemaining >=
              landOccupationCost(map.terrainType(ct.dstTile)),
          )
        ) {
          dir.idleTicks++;
          continue;
        }
        if (dir.targetID) dir.idleTicks = 0;
        if (!dir.targetID) {
          this.beginMarch(dir, front);
        }

        for (const ct of line) addContact(byTarget, ct);
      }
    }

    const unfunded = new Set<PushDirective>();
    const advanced = new Set<PushDirective>();
    const seen = new Set<TileRef>();
    for (let step = 0; step < MAX_COMBAT_SUBWAVES && byTarget.size; step++) {
      const paid = this.resolveWave(byTarget, unfunded);
      for (const { primary: ct, cost } of paid) {
        advanced.add(ct.directive);
        this.progress.delete(ct.dstTile);
        playerByID.get(ct.attackerID)!.conquer(ct.dstTile);
        if (ct.defenderID) this.fronts.captured(ct, cost);
      }
      if (!paid.length || step + 1 === MAX_COMBAT_SUBWAVES) break;
      for (const tile of byTarget.keys()) seen.add(tile);
      byTarget = this.continueFront(paid, byTarget, seen, step + 1);
    }
    for (const dir of unfunded) dir.idleTicks++;
    for (const dir of advanced) dir.idleTicks = 0;
    for (const [ownerID, directives] of pushesByPlayer) {
      for (let i = directives.length - 1; i >= 0; i--) {
        const d = directives[i];
        if (d.budgetRemaining < MIN_COST || d.idleTicks >= 6) {
          directives.splice(i, 1);
          this.field.releasePush(d);
        }
      }
      if (!directives.length) pushesByPlayer.delete(ownerID);
    }
  }

  private beginMarch(dir: PushDirective, front: Front) {
    const { map } = this.field;
    const { line } = front;
    const destinations = new Set(line.map((ct) => ct.dstTile)).size;
    let wave = this.waves.get(dir);
    if (!wave) {
      wave = new WildernessWave();
      this.waves.set(dir, wave);
    }
    const width = wave.beginTick(map, line, destinations, dir.focus);
    const surplus = Math.max(0, dir.budgetRemaining - STARTING_MANPOWER);
    // Scale the two-step march capacity towards three, preserving the
    // opening and the existing limit on a single-lane pass.
    const boost =
      (surplus ** 2 / (surplus ** 2 + STARTING_MANPOWER ** 2)) *
      Math.min(1, width - 1);
    const pace =
      wildernessTilesPerTick(
        dir.budgetRemaining,
        width,
        dir.focus,
        dir.budgetInitial,
      ) *
      (1 + 0.5 * boost);
    // Carry at most one mountain step. A starved tip cannot
    // store up a burst of distance while waiting for supply.
    this.marchCredit.set(
      dir,
      Math.min(MAX_MARCH_CARRY, this.marchCredit.get(dir) ?? 0) + pace,
    );

    const weights = new Map<TileRef, number>();
    for (const ct of line)
      weights.set(ct.srcTile, (weights.get(ct.srcTile) ?? 0) + ct.weight);
    // Arrival times are relative: advancing the clock is equivalent
    // to aging each distinct edge sample once. Keep the same radial
    // factor as beginTick, even over three four-connected steps.
    if (boost) {
      const radial =
        width > destinations
          ? Math.SQRT1_2 + (1 - Math.SQRT1_2) * dir.focus
          : 1;
      const extra = (MAX_WILDERNESS_SUBWAVES - 1) * boost * radial;
      for (const tile of weights.keys())
        wave.capture(tile, wave.at(tile) - extra);
    }
    let allocation = 0;
    for (const ct of line) {
      ct.muster = front.backing + front.extra.get(ct.srcTile)!;
      const density = dir.deployed
        ? ct.muster
        : this.field.deploymentDensity(ct.srcTile);
      ct.force =
        (density * ct.weight) /
        Math.max(1 - dir.focus ** 2, weights.get(ct.srcTile)!);
      allocation += ct.force * FRONT_BACKING_DEPTH;
    }
    // One order pays at most its actual locked strength across the entire line.
    const scale =
      allocation > dir.budgetRemaining ? dir.budgetRemaining / allocation : 1;
    for (const ct of line) ct.force *= scale;
  }

  private continueFront(
    paid: Capture[],
    previous: Map<TileRef, FrontContact[]>,
    seen: Set<TileRef>,
    nextStep: number,
  ) {
    const { map } = this.field;
    const next = new Map<TileRef, FrontContact[]>();
    const sides = [0, 0, 0, 0];
    for (const { primary: ct, remaining } of paid) {
      const { directive: dir, dstTile: src, defenderID } = ct;
      if (defenderID) {
        // Payment has one owner, but every contributing lane keeps its
        // direction and remaining time. Never duplicate a force at a fork.
        if (remaining <= 0) continue;
        for (const lane of previous.get(src)!) {
          if (
            lane.attackerID !== ct.attackerID ||
            lane.force <= 0 ||
            lane.directive.budgetRemaining < MIN_COST
          )
            continue;
          const dst = src + (src - lane.srcTile);
          if (
            map.isValidRef(dst) &&
            Math.abs(map.x(dst) - map.x(src)) <= 1 &&
            !seen.has(dst) &&
            map.ownerID(dst) === defenderID &&
            map.isLand(dst) &&
            !map.isImpassable(dst)
          )
            addContact(next, {
              ...lane,
              srcTile: src,
              dstTile: dst,
              remaining,
            });
        }
      } else {
        if (
          nextStep >= MAX_WILDERNESS_SUBWAVES ||
          dir.budgetRemaining < MIN_COST ||
          this.marchCredit.get(dir)! < 1
        )
          continue;
        const count = map.neighbors4(src, sides);
        let lanes = 0;
        for (let i = 0; i < count; i++) {
          const dst = sides[i];
          if (
            !seen.has(dst) &&
            !map.ownerID(dst) &&
            map.isLand(dst) &&
            !map.isImpassable(dst)
          )
            sides[lanes++] = dst;
        }
        for (let i = 0; i < lanes; i++)
          addContact(next, {
            ...ct,
            srcTile: src,
            dstTile: sides[i],
            force: ct.force / lanes,
          });
      }
    }
    return next;
  }

  private resolveWave(
    byTarget: Map<TileRef, FrontContact[]>,
    unfunded: Set<PushDirective>,
  ) {
    const { map, topo } = this.field;
    const { blockSize } = topo;
    const musterTiles = blockSize * blockSize * blockSize;
    const pending: Capture[] = [];
    const pushLoss = new Map<PushDirective, number>();
    const holdLoss = new Map<HoldDirective, number>();
    const freeLoss = new Map<Region, { id: number; loss: number }>();
    const exposedByBank = new Map<Region, number>();
    for (const [dst, list] of byTarget) {
      const defID = list[0].defenderID;
      if (defID > 0) {
        const bank = this.field.region(defID, dst);
        exposedByBank.set(bank, (exposedByBank.get(bank) ?? 0) + 1);
      }
    }
    for (const [dst, list] of byTarget) {
      // Most tiles have a single contender. Sum adjacent sources before
      // comparing different nations, with a stable tie-break on contested land.
      let primary = list[0];
      let force = primary.force;
      if (list.length > 1) {
        const sides = new Map<number, number>();
        for (const ct of list)
          sides.set(ct.attackerID, (sides.get(ct.attackerID) ?? 0) + ct.force);
        for (const ct of list) {
          const f = sides.get(ct.attackerID)!;
          if (
            f > force ||
            (f === force &&
              (ct.attackerID < primary.attackerID ||
                (ct.attackerID === primary.attackerID &&
                  ct.force > primary.force)))
          ) {
            primary = ct;
            force = f;
          }
        }
      }
      if (force <= 0) continue;
      const terrain = map.terrainType(dst);
      const cost = landOccupationCost(terrain);
      const resistance = terrainResistance(terrain);
      if (!primary.defenderID) {
        // Stable per-tile roughness, independent of scan order.
        const noise =
          (Math.imul(dst ^ (dst >>> 9), 0x9e3779b1) >>> 0) / 0x100000000;
        const dir = primary.directive;
        const wave = this.waves.get(dir)!;
        let x = Infinity;
        let y = Infinity;
        for (const ct of list) {
          if (ct.directive !== dir) continue;
          const time = wave.at(ct.srcTile);
          if (Math.abs(ct.srcTile - dst) === 1) x = Math.min(x, time);
          else y = Math.min(y, time);
        }
        const arrival = wave.arrival(x, y, terrain, noise);
        if (!Number.isFinite(arrival)) continue;
        // Bias the same wave toward the click. Once the tip arrives, fill
        // around the goal instead of walking back along the approach.
        const dist =
          dir.aimTile !== undefined && dir.focus
            ? Math.sqrt(map.euclideanDistSquared(dst, dir.aimTile))
            : 0;
        const priority = -(
          (dir.arrived ? 1 - dir.focus : 1) * arrival +
          dir.focus * dist
        );
        pending.push({
          primary,
          cost,
          priority,
          marchTime: resistance,
          arrival,
          remaining: 0,
        });
        continue;
      }

      const id = primary.defenderID;
      const bank = this.field.region(id, dst);
      const holds = this.field.holds.get(id) ?? [];
      const exposedWidth = exposedByBank.get(bank) ?? 1;
      const charWidth = Math.max(8, 1.4 * Math.sqrt(bank.tiles), exposedWidth);
      const freeLine = bank.mass / charWidth;
      let holdLine = 0;
      let guarded = false;
      for (const h of holds) {
        const w = h.weights.get(dst);
        if (w === undefined || !(h.weightSum > 0)) continue;
        const localScale = (w * h.tiles.size) / h.weightSum;
        holdLine +=
          (h.reserve * 4.0 * localScale) / Math.max(4, Math.sqrt(h.tiles.size));
        guarded ||= h.reserve > 0;
      }
      // Guarded lines fight from prepared cover, giving a crisp tactical barrier.
      const home = freeLine + holdLine;

      // Split the stationary ranks once across ALL incoming directions,
      // including other nations. Match push locks only on the reverse edge.
      let incoming = 0;
      for (const ct of list) incoming += ct.force;
      let reverse = 0;
      let available = 1;
      for (const ct of list) {
        available = Math.min(available, ct.remaining ?? 1);
        if (ct.force <= 0) continue;
        // A retreating column still opposes its lane for the rest of
        // this tick. Its own losses were booked on the reverse edge.
        let counter = ct.remaining === undefined ? 0 : ct.counter!;
        const opposite = byTarget.get(ct.srcTile);
        if (opposite) {
          for (const other of opposite)
            if (other.srcTile === dst) counter += other.force;
          if (counter && list.length > 1) {
            let along = 0;
            for (const other of list)
              if (other.srcTile === ct.srcTile) along += other.force;
            counter *= ct.force / along;
          }
        }
        if (ct.attackerID === primary.attackerID) reverse += counter;
        ct.counter = counter;
      }
      const supply = Math.min(1, force / cost);
      const speed =
        (advanceSpeed(force, home * (force / incoming), reverse) / resistance) *
        supply *
        (1 + 0.2 * (1 - supply));
      const prev = this.progress.get(dst);
      const done = prev?.attackerID === primary.attackerID ? prev.value : 0;
      const dt =
        speed > 0 ? Math.min(available, (1 - done) / speed) : available;
      const next = done + speed * available;
      let resistedLoss = 0;
      let otherLosses: Capture["otherLosses"];
      let totalDefLoss = 0;
      for (const ct of list) {
        if (ct.force <= 0) continue;
        const counter = ct.counter!;
        const holding = home * (ct.force / incoming);
        const defense = holding + counter;
        if (!defense) continue;
        const advantage = (ct.force - defense) / (ct.force + defense);
        // Each direction pays its own push casualties. Charge the stationary
        // fraction here too, but leave the counter to its reverse contact.
        const exposed = dt * ENGAGE_FRACTION * Math.min(ct.force, defense);
        const clash = exposed * (counter / defense) * CLASH_RATE;
        const assault = exposed * (holding / defense) * ASSAULT_RATE;
        // Clamp to the column's actual remaining reserve on this lane.
        const loss = Math.min(
          dt * ct.weight * ct.directive.budgetRemaining,
          (clash + assault) * (1 - 0.58 * advantage),
        );
        pushLoss.set(ct.directive, (pushLoss.get(ct.directive) ?? 0) + loss);
        if (loss > 0) {
          // Counterpushes collide even if one eventually breaks through.
          // A stationary defense must also keep its tile to count.
          if (next < 1 || counter > 0)
            this.fronts.resisted(ct, loss, next < 1 && guarded);
          if (next < 1 && guarded && holdLine > 0) {
            for (const h of holds) {
              const w = h.weights.get(dst);
              if (w === undefined || !(h.weightSum > 0)) continue;
              const localScale = (w * h.tiles.size) / h.weightSum;
              const hLine =
                (h.reserve * 4.0 * localScale) /
                Math.max(4, Math.sqrt(h.tiles.size));
              h.absorbedLoss =
                (h.absorbedLoss ?? 0) + loss * (hLine / holdLine);
            }
          }
          // If payment fails, each contender sees only its own losses.
          if (next >= 1 && (!counter || guarded)) {
            if (ct === primary) resistedLoss = loss;
            else (otherLosses ??= []).push([ct, loss]);
          }
        }
        if (holding > 0) {
          totalDefLoss +=
            (assault * (1 + 0.58 * advantage)) /
            (resistance * HOLDING_ADVANTAGE);
        }
      }
      if (totalDefLoss > 0 && home > 0) {
        const account = freeLoss.get(bank) ?? { id, loss: 0 };
        account.loss += totalDefLoss * (freeLine / home);
        freeLoss.set(bank, account);
        for (const h of holds) {
          const w = h.weights.get(dst);
          if (w === undefined || !(h.weightSum > 0)) continue;
          const localScale = (w * h.tiles.size) / h.weightSum;
          const hLine =
            (h.reserve * 4.0 * localScale) /
            Math.max(4, Math.sqrt(h.tiles.size));
          holdLoss.set(
            h,
            (holdLoss.get(h) ?? 0) + totalDefLoss * (hLine / home),
          );
        }
      }

      if (next >= 1)
        pending.push({
          primary,
          cost,
          priority: primary.weight,
          marchTime: 0,
          remaining: available - dt,
          resistedLoss,
          otherLosses,
          guarded,
        });
      else if (speed > 0)
        this.progress.set(dst, { attackerID: primary.attackerID, value: next });
    }

    // Apply all losses to their own snapshot balances before occupation.
    for (const [bank, { id, loss }] of freeLoss)
      this.field.adjustFree(id, bank, -loss);
    for (const [h, loss] of holdLoss) {
      const paid = Math.min(h.reserve, loss);
      h.reserve -= paid;
      h.targetReserve = Math.max(0, h.targetReserve - paid);
    }
    for (const [d, loss] of pushLoss) {
      d.budgetRemaining = Math.max(0, d.budgetRemaining - loss);
      this.field.invalidate(d.ownerID);
    }

    // Reserve the full occupation price before a flip. A failed payment
    // neither burns partial troops nor claims discounted territory.
    pending.sort(
      (a, b) =>
        b.priority - a.priority || a.primary.dstTile - b.primary.dstTile,
    );
    const paid: Capture[] = [];
    for (const cap of pending) {
      const ct = cap.primary;
      const dir = ct.directive;
      const credit = this.marchCredit.get(dir) ?? 0;
      if (!ct.defenderID && credit < cap.marchTime) continue;
      if (dir.budgetRemaining < cap.cost) {
        if (cap.resistedLoss)
          this.fronts.resisted(ct, cap.resistedLoss, !!cap.guarded);
        if (cap.otherLosses)
          for (const [edge, loss] of cap.otherLosses)
            this.fronts.resisted(edge, loss, !!cap.guarded);
        continue;
      }

      // Preserve the finite local muster limit for very thin wilderness
      // fronts. Occupation is paid only from this directive, never the rear.
      if (!ct.defenderID && ct.muster! * musterTiles < cap.cost) {
        unfunded.add(dir);
        continue;
      }
      dir.budgetRemaining -= cap.cost;
      if (!ct.defenderID) {
        this.marchCredit.set(dir, credit - cap.marchTime);
        this.waves.get(dir)!.capture(ct.dstTile, cap.arrival!);
      }
      paid.push(cap);
    }
    return paid;
  }
}

function addContact(byTarget: Map<TileRef, FrontContact[]>, ct: FrontContact) {
  const list = byTarget.get(ct.dstTile);
  if (list) list.push(ct);
  else byTarget.set(ct.dstTile, [ct]);
}
