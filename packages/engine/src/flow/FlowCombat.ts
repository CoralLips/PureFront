import type { TileRef } from "@openfront/engine-api/game/GameMap";
import { TerrainType } from "@openfront/engine-api/game/GameTypes";
import { landOccupationCost } from "../configuration/EngineConfig";
import type { Game, Player } from "../game/Game";
import type { HoldDirective, PushDirective } from "./FlowDirectives";
import type { FlowField, Region } from "./FlowField";
import type { Contact as FrontContact } from "./FlowTransport";
import { WildernessWave, wildernessTilesPerTick } from "./FlowWilderness";

const FRONT_BACKING_DEPTH = 4;
const MAX_MARCH_CARRY = terrainResistance(TerrainType.Mountain);
const MIN_COST = landOccupationCost(TerrainType.Plains);
// Only the stationary part of a defending force benefits from cover.
const CLASH_RATE = 0.5;
const ASSAULT_RATE = 0.35;
const HOLDING_ADVANTAGE = 1.2;

interface Capture {
  primary: FrontContact;
  cost: number;
  priority: number;
  marchTime: number;
  arrival?: number;
  carry: number;
}

function terrainResistance(terrain: TerrainType) {
  return terrain === TerrainType.Plains
    ? 1
    : terrain === TerrainType.Highland
      ? 1.2
      : 1.45;
}

// Time to dislodge a defender is based on local pressure. A live opponent
// always gets a collision step before another tile can change hands.
function advanceSpeed(advantage: number) {
  if (advantage < 0) return 0.18 * Math.max(0, 1 + advantage / 0.45) ** 2;
  return Math.min(1, 0.18 + 2.1 * advantage ** 2 * advantage);
}

/** Sample the front, balance losses, then pay for captures before changing any owners. */
export class FlowCombat {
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
  ) {}

  clearTileProgress(tile: TileRef): void {
    this.progress.delete(tile);
  }

  /**
   * Resolve one tick of simultaneous frontier combat across all active pushes.
   */
  resolve(
    players: readonly Player[],
    pushesByPlayer: Map<number, PushDirective[]>,
  ): void {
    const map = this.game.map();
    const playerByID = new Map<number, Player>();
    for (const p of players) {
      if (p.isAlive()) playerByID.set(p.smallID(), p);
    }

    const byTarget = new Map<TileRef, FrontContact[]>();
    const { blockSize } = this.field.topo;
    // Same local muster window as the old bounded occupation search.
    const musterTiles = blockSize * blockSize * blockSize;
    const engaged = new Map<TileRef, Map<PushDirective, number>>();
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
          const destinations = new Set(line.map((ct) => ct.dstTile)).size;
          let wave = this.waves.get(dir);
          if (!wave) {
            wave = new WildernessWave();
            this.waves.set(dir, wave);
          }
          const width = wave.beginTick(map, line, destinations, dir.focus);
          const pace = wildernessTilesPerTick(
            dir.budgetRemaining,
            width,
            dir.focus,
            dir.budgetInitial,
          );
          // Carry at most one mountain step. A starved tip cannot
          // store up a burst of distance while waiting for supply.
          this.marchCredit.set(
            dir,
            Math.min(MAX_MARCH_CARRY, this.marchCredit.get(dir) ?? 0) + pace,
          );
        }

        const weights = new Map<TileRef, number>();
        for (const ct of line)
          weights.set(ct.srcTile, (weights.get(ct.srcTile) ?? 0) + ct.weight);
        let allocation = 0;
        for (const ct of line) {
          const density = dir.deployed
            ? front.backing + front.extra.get(ct.srcTile)!
            : this.field.deploymentDensity(ct.srcTile);
          ct.force =
            (density * ct.weight) /
            Math.max(1 - dir.focus ** 2, weights.get(ct.srcTile)!);
          allocation += ct.force * FRONT_BACKING_DEPTH;
        }
        // One order pays at most its actual locked strength across the entire line.
        const scale =
          allocation > dir.budgetRemaining
            ? dir.budgetRemaining / allocation
            : 1;
        for (const ct of line) {
          ct.force *= scale;
          const list = byTarget.get(ct.dstTile);
          if (list) list.push(ct);
          else byTarget.set(ct.dstTile, [ct]);
          const outgoing =
            engaged.get(ct.srcTile) ?? new Map<PushDirective, number>();
          outgoing.set(dir, (outgoing.get(dir) ?? 0) + ct.force);
          engaged.set(ct.srcTile, outgoing);
        }
      }
    }

    const pending: Capture[] = [];
    const pushLoss = new Map<PushDirective, number>();
    const holdLoss = new Map<HoldDirective, number>();
    const freeLoss = new Map<Region, { id: number; loss: number }>();
    const charge = (dir: PushDirective, loss: number) => {
      pushLoss.set(dir, (pushLoss.get(dir) ?? 0) + loss);
    };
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
          carry: 0,
        });
        continue;
      }

      const id = primary.defenderID;
      const bank = this.field.region(id, dst);
      const projection = this.field.projection(id, dst);
      const outgoing = engaged.get(dst);
      // Only uncommitted ranks can also hold ground. A column fighting on
      // another edge does not get to fight here a second time.
      const stationary = (d: PushDirective) => {
        const front = projection.fronts.get(d)!;
        return Math.max(
          0,
          front.backing + (front.extra.get(dst) ?? 0) - (outgoing?.get(d) ?? 0),
        );
      };
      let home = bank.mass / bank.tiles;
      for (const h of projection.holds)
        if (h.tiles.has(dst)) home += h.reserve / h.tiles.size;
      for (const d of projection.fronts.keys()) home += stationary(d);
      // Match opposite orders on the same physical edge. Each side pays
      // only its own share of a meeting engagement, never two duels.
      let reverse = 0;
      for (let i = 0; i < list.length; i++) {
        const ct = list[i];
        if (ct.attackerID !== primary.attackerID) continue;
        if (list.findIndex((other) => other.srcTile === ct.srcTile) !== i)
          continue;
        const incoming = byTarget.get(ct.srcTile);
        if (!incoming) continue;
        for (const other of incoming) {
          if (other.srcTile === dst) reverse += other.force;
        }
      }
      // A tiny counter-order must not disable the rest of the garrison.
      const holding = home * resistance * HOLDING_ADVANTAGE;
      const opposition = reverse + holding;
      const counterShare = opposition > 0 ? reverse / opposition : 0;
      const advantage = (force - opposition) / (force + opposition);
      // Both lines are exposed in a head-on collision. Only troops
      // actually holding the position benefit from cover, once.
      const clash =
        FRONT_BACKING_DEPTH *
        Math.min(force, opposition) *
        (ASSAULT_RATE + (CLASH_RATE - ASSAULT_RATE) * counterShare);
      const attackLoss = Math.min(
        force * FRONT_BACKING_DEPTH,
        clash * (1 - 0.58 * advantage),
      );
      if (attackLoss > 0) {
        for (const ct of list) {
          if (ct.attackerID !== primary.attackerID || ct.force <= 0) continue;
          const loss = (attackLoss * ct.force) / force;

          charge(ct.directive, loss);
        }
        if (holding > 0) {
          const loss =
            (clash * (1 - counterShare) * (1 + 0.58 * advantage)) /
            (resistance * HOLDING_ADVANTAGE);
          const ranks = Math.min(FRONT_BACKING_DEPTH, loss / home);
          const account = freeLoss.get(bank) ?? { id, loss: 0 };
          account.loss += (ranks * bank.mass) / bank.tiles;
          freeLoss.set(bank, account);
          for (const h of projection.holds)
            if (h.tiles.has(dst))
              holdLoss.set(
                h,
                (holdLoss.get(h) ?? 0) + (ranks * h.reserve) / h.tiles.size,
              );
          for (const d of projection.fronts.keys())
            charge(d, ranks * stationary(d));
        }
      }

      const speed =
        (counterShare * Math.min(1, Math.max(0, advantage) * 3) +
          (1 - counterShare) * advanceSpeed(advantage)) *
        Math.min(1, (force * FRONT_BACKING_DEPTH) / cost);
      const prev = this.progress.get(dst);
      const next =
        (prev?.attackerID === primary.attackerID ? prev.value : 0) + speed;
      if (next >= 1)
        pending.push({
          primary,
          cost,
          priority: primary.weight,
          marchTime: 0,
          carry: next - 1,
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
    const unfunded = new Set<PushDirective>();
    for (const cap of pending) {
      const ct = cap.primary;
      const dir = ct.directive;
      const credit = this.marchCredit.get(dir) ?? 0;
      if (!ct.defenderID && credit < cap.marchTime) continue;
      if (dir.budgetRemaining < cap.cost) continue;

      // Preserve the finite local muster limit for very thin wilderness
      // fronts. Occupation is paid only from this directive, never the rear.
      if (!ct.defenderID) {
        const front = this.field
          .projection(ct.attackerID, ct.srcTile)
          .fronts.get(dir)!;
        if (
          (front.backing + front.extra.get(ct.srcTile)!) * musterTiles <
          cap.cost
        ) {
          unfunded.add(dir);
          continue;
        }
      }
      dir.budgetRemaining -= cap.cost;
      if (!ct.defenderID) {
        this.marchCredit.set(dir, credit - cap.marchTime);
        this.waves.get(dir)!.capture(ct.dstTile, cap.arrival!);
      }
      paid.push(cap);
    }
    // Count a failed supply attempt once per order, not per pixel. Waiting
    // for terrain or fractional march time is not a failed payment.
    for (const dir of unfunded) dir.idleTicks++;
    for (const { primary: ct, carry } of paid) {
      ct.directive.idleTicks = 0;
      this.progress.delete(ct.dstTile);
      playerByID.get(ct.attackerID)!.conquer(ct.dstTile);

      if (ct.defenderID && carry > 0) {
        // Carry fractional time along the lane, never take a second enemy
        // pixel without first resolving its defenders.
        const next = ct.dstTile + (ct.dstTile - ct.srcTile);
        if (
          map.isValidRef(next) &&
          map.ownerID(next) === ct.defenderID &&
          Math.abs(map.x(next) - map.x(ct.dstTile)) <= 1 &&
          !byTarget.has(next)
        ) {
          this.progress.set(next, { attackerID: ct.attackerID, value: carry });
        }
      }
    }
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
}
