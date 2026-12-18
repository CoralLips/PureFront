import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import { TerrainType } from "@openfront/engine-api/game/GameTypes";
import { landOccupationCost } from "../configuration/EngineConfig";
import type { Game, Player } from "../game/Game";
import type { PushDirective } from "./FlowDirectives";
import { FlowField, MIXED_OWNER } from "./FlowField";

const MAX_PROGRESS_STEPS_PER_TICK = 2;
const WILDERNESS_MAX_SPEED = 1.6;
const COMBAT_MAX_SPEED = 2.0;
const COMBAT_CLASH_RATE = 0.16;
// Effective frontline backing depth (pixels behind each border pixel) when
// comparing local troop density against per-tile occupation cost & wilderness speed.
// Cancels out cleanly in (A - D) / (A + D) for player-vs-player combat.
const FRONT_BACKING_DEPTH = 4;

interface FrontContact {
  srcTile: TileRef;
  dstTile: TileRef;
  srcCompKey: number;
  dstCompKey: number;
  attackerID: number;
  defenderID: number; // 0 for wilderness
  directive: PushDirective;
  weight: number;
}

interface TileComponentPool {
  troops: number;
  cell: number;
  ownerID: number;
  /** Non-null only for mixed cells: the exact pixels belonging to this 4-connected sub-component. */
  tiles: TileRef[] | null;
}

/**
 * Simultaneous pixel-border local combat and land occupation resolver.
 *
 * Design invariants:
 * 1. Every soldier participates at most once per tick (pool troops are divided
 *    across all active combat contacts touching that component).
 * 2. Both sides evaluate losses and capture progress from the tick-start
 *    snapshot simultaneously (zero first-mover bias).
 * 3. Local advantage `(A - D) / (A + D)` directly drives speed & exchange ratio
 *    with NO artificial speedFloor/lossFloor choke on 3:1 / 5:1 superiority.
 * 4. Every captured tile pays real `landOccupationCost(terrain)`.
 * 5. Per-lane max capture speed is capped (~1.8 px/tick), while wide fronts
 *    advance in full parallel.
 */
export class FlowCombat {
  /** Accumulated fractional capture progress on contested tiles, keyed by dstTile. */
  private readonly progress = new Map<
    TileRef,
    { attackerID: number; value: number }
  >();

  private readonly nbuf: TileRef[] = [0, 0, 0, 0];
  private readonly mixedSlot: Int8Array;

  constructor(
    private readonly game: Game,
    private readonly field: FlowField,
  ) {
    const cap = field.topo.blockSize * field.topo.blockSize;
    this.mixedSlot = new Int8Array(cap);
  }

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

    // Build per-tick connected component pools on demand for cells touching combat.
    // Homogeneous cell key = `cell * 64`; mixed sub-component key = `cell * 64 + compIdx`.
    const compPools = new Map<number, TileComponentPool>();
    const mixedTileComp = new Map<TileRef, number>();
    const builtMixedCells = new Set<number>();

    const getComponentKey = (tile: TileRef, ownerID: number): number => {
      const c = this.field.topo.tileToCell[tile];
      if (c < 0) return -1;
      if (this.field.cellOwner[c] === ownerID) {
        const key = c * 64;
        if (!compPools.has(key)) {
          compPools.set(key, {
            troops: this.field.cellTroops[c],
            cell: c,
            ownerID,
            tiles: null,
          });
        }
        return key;
      }
      if (this.field.cellOwner[c] !== MIXED_OWNER) return -1;
      if (!builtMixedCells.has(c)) {
        this.indexMixedCellComponents(c, compPools, mixedTileComp, map);
        builtMixedCells.add(c);
      }
      return mixedTileComp.get(tile) ?? -1;
    };

    // 1. Collect all active attack contacts from every PushDirective.
    const contacts: FrontContact[] = [];
    const compTotalWeight = new Map<number, number>();
    // Count how many active attack contacts leave each attacker pixel `srcTile`
    // and how many hostile contacts hit each defender pixel `dstTile` (grid-invariant single-counting!).
    const srcPixelWeightSum = new Map<TileRef, number>();
    const dstPixelAttackCount = new Map<TileRef, number>();

    for (const [ownerID, directives] of pushesByPlayer) {
      const attacker = playerByID.get(ownerID);
      if (!attacker || !attacker.isAlive()) continue;

      for (const dir of directives) {
        if (dir.budgetRemaining <= 0) continue;

        // Check arrival for 100% orders.
        if (
          !dir.arrived &&
          dir.aimTile !== undefined &&
          map.ownerID(dir.aimTile) === ownerID
        ) {
          dir.arrived = true;
        }

        const dirContacts = this.collectDirectiveContacts(
          attacker,
          dir,
          map,
          getComponentKey,
        );

        if (dirContacts.length === 0) {
          dir.idleTicks++;
          continue;
        }
        dir.idleTicks = 0;

        for (let i = 0; i < dirContacts.length; i++) {
          const ct = dirContacts[i];
          contacts.push(ct);
          compTotalWeight.set(
            ct.srcCompKey,
            (compTotalWeight.get(ct.srcCompKey) ?? 0) + ct.weight,
          );
          srcPixelWeightSum.set(
            ct.srcTile,
            (srcPixelWeightSum.get(ct.srcTile) ?? 0) + ct.weight,
          );
          dstPixelAttackCount.set(
            ct.dstTile,
            (dstPixelAttackCount.get(ct.dstTile) ?? 0) + 1,
          );
        }
      }
    }

    if (contacts.length === 0) return;

    // 2. Group incoming contacts by contested target pixel `dstTile`, so multiple
    //    adjacent attacker pixels pushing the same enemy tile combine naturally.
    const byTarget = new Map<TileRef, FrontContact[]>();
    for (let i = 0; i < contacts.length; i++) {
      const ct = contacts[i];
      let list = byTarget.get(ct.dstTile);
      if (!list) {
        list = [];
        byTarget.set(ct.dstTile, list);
      }
      list.push(ct);
    }

    const compLoss = new Map<number, number>();
    const pendingCaptures: {
      dstTile: TileRef;
      srcTile: TileRef;
      attackerID: number;
      defenderID: number;
      srcCompKey: number;
      contacts: FrontContact[];
      occCost: number;
      carryProgress: number;
    }[] = [];

    // Helper: grid-invariant local troop density at a tile (troops per pixel),
    // computed from its connected component pool so 8x8 block boundaries never
    // distort 1-pixel beachhead vs 64-pixel homogeneous cell comparisons.
    const poolDensity = (pool: TileComponentPool): number => {
      const tiles =
        pool.tiles !== null
          ? pool.tiles.length
          : this.field.topo.cellTileCount(pool.cell);
      return tiles > 0 ? pool.troops / tiles : 0;
    };

    // 3. Simultaneous combat evaluation from tick-start snapshot.
    for (const [dstTile, list] of byTarget) {
      const defenderID = map.ownerID(dstTile);
      const terrain = map.terrainType(dstTile);
      const occCost = landOccupationCost(terrain);

      // Deduplicate by (attackerID, srcTile) so multiple stacked directives on the
      // same pixel pool their budgets without double-counting the pixel's soldiers!
      const forceByAttacker = new Map<
        number,
        {
          force: number;
          budgetAvail: number;
          primary: FrontContact;
          contacts: FrontContact[];
          seenSrc: Map<TileRef, { weight: number; srcPool: TileComponentPool }>;
        }
      >();

      for (let i = 0; i < list.length; i++) {
        const ct = list[i];
        const srcPool = compPools.get(ct.srcCompKey);
        if (!srcPool || srcPool.troops <= 0) continue;
        if (ct.directive.budgetRemaining <= 0) continue;

        let entry = forceByAttacker.get(ct.attackerID);
        if (!entry) {
          entry = {
            force: 0,
            budgetAvail: 0,
            primary: ct,
            contacts: [ct],
            seenSrc: new Map(),
          };
          forceByAttacker.set(ct.attackerID, entry);
        } else {
          entry.contacts.push(ct);
          if (ct.weight > entry.primary.weight) entry.primary = ct;
        }
        entry.budgetAvail += ct.directive.budgetRemaining;

        const prevSrc = entry.seenSrc.get(ct.srcTile);
        if (prevSrc) {
          prevSrc.weight += ct.weight;
        } else {
          entry.seenSrc.set(ct.srcTile, { weight: ct.weight, srcPool });
        }
      }

      // Compute single-counted local density force for each attacker on `dstTile`.
      for (const entry of forceByAttacker.values()) {
        let localForce = 0;
        for (const [srcTile, info] of entry.seenSrc) {
          const totalW = srcPixelWeightSum.get(srcTile) ?? info.weight;
          const share = totalW > 0 ? info.weight / totalW : 0;
          // Each border pixel contributes its local density scaled by its share of
          // active fronts (single-counting: a pixel fighting on 2 sides gives 1/2 each).
          localForce += poolDensity(info.srcPool) * share;
        }
        entry.force = Math.min(localForce, entry.budgetAvail);
      }

      if (forceByAttacker.size === 0) continue;

      // Pick strongest attacker pushing this tile this tick.
      let bestAttackerID = -1;
      let bestEntry:
        | {
            force: number;
            budgetAvail: number;
            primary: FrontContact;
            contacts: FrontContact[];
          }
        | undefined;
      for (const [aid, entry] of forceByAttacker) {
        if (entry.force > 0 && (!bestEntry || entry.force > bestEntry.force)) {
          bestAttackerID = aid;
          bestEntry = entry;
        }
      }
      if (!bestEntry) continue;

      const A = bestEntry.force;
      const primary = bestEntry.primary;

      if (defenderID === 0) {
        // Wilderness capture: bounded march speed, real occupation cost.
        const wildForce = A * FRONT_BACKING_DEPTH;
        if (wildForce < occCost * 0.25 || bestEntry.budgetAvail < occCost) {
          continue;
        }
        const terrainSpeedMod =
          terrain === TerrainType.Plains
            ? 1.0
            : terrain === TerrainType.Highland
              ? 0.8
              : 0.65;
        const speed =
          Math.min(
            WILDERNESS_MAX_SPEED,
            0.55 + (wildForce / (occCost * 2.0)) * 0.95,
          ) * terrainSpeedMod;

        const prev = this.progress.get(dstTile);
        const nextVal =
          (prev && prev.attackerID === bestAttackerID ? prev.value : 0) + speed;

        if (nextVal >= 1.0) {
          this.progress.delete(dstTile);
          pendingCaptures.push({
            dstTile,
            srcTile: primary.srcTile,
            attackerID: bestAttackerID,
            defenderID: 0,
            srcCompKey: primary.srcCompKey,
            contacts: bestEntry.contacts,
            occCost,
            carryProgress: nextVal - 1.0,
          });
        } else {
          this.progress.set(dstTile, {
            attackerID: bestAttackerID,
            value: nextVal,
          });
        }
      } else {
        // Player-vs-Player local combat (grid-invariant density comparison).
        const defCompKey = primary.dstCompKey;
        const defPool = compPools.get(defCompKey);
        const defDensity = defPool ? poolDensity(defPool) : 0;
        // Count how many distinct hostile sides touch `dstTile` (encirclement/pinch!).
        // Even if attacked by 1 attacker from 3 sides, A already sums 3*rho_A while D is 1*rho_D!
        const rawDef = defDensity;

        const terrainDefMod =
          terrain === TerrainType.Plains
            ? 1.0
            : terrain === TerrainType.Highland
              ? 1.2
              : 1.45;
        const D = rawDef * terrainDefMod;

        const denom = A + D;
        const adv = denom > 1e-9 ? (A - D) / denom : 0;

        // Simultaneous combat losses based on local clash & bounded advantage.
        const clash = Math.min(A, D) * COMBAT_CLASH_RATE;
        if (clash > 0) {
          const attLoss = Math.min(A, clash * (1 - 0.58 * adv));
          const defLoss = Math.min(rawDef, clash * (1 + 0.58 * adv));

          // Distribute attacker loss across participating contacts on this tile.
          const perContactLoss = attLoss / bestEntry.contacts.length;
          for (let i = 0; i < bestEntry.contacts.length; i++) {
            const ct = bestEntry.contacts[i];
            compLoss.set(
              ct.srcCompKey,
              (compLoss.get(ct.srcCompKey) ?? 0) + perContactLoss,
            );
            ct.directive.budgetRemaining = Math.max(
              0,
              ct.directive.budgetRemaining - perContactLoss,
            );
          }

          if (defCompKey >= 0) {
            compLoss.set(defCompKey, (compLoss.get(defCompKey) ?? 0) + defLoss);
          }
        }

        // Capture speed from local advantage (smooth, deterministic, zero floor choke!).
        // 1:1 (adv=0) -> 0.22 px/tick; 2:1 (0.33) -> 0.72; 3:1 (0.50) -> 1.14;
        // 5:1 (0.67) -> 1.56; 10:1 (0.82) -> 1.98 (capped at 2.0 px/tick).
        let speed: number;
        if (adv <= -0.45) {
          speed = 0;
        } else if (adv < 0) {
          const u = 1 + adv / 0.45;
          speed = 0.22 * u * u;
        } else {
          speed = Math.min(
            COMBAT_MAX_SPEED,
            0.22 + 1.45 * adv + 0.85 * adv * adv,
          );
        }

        // Starving force below occupation cost (considering backing depth) slows proportionally.
        const backingForce = A * FRONT_BACKING_DEPTH;
        if (backingForce < occCost) {
          speed *= backingForce / occCost;
        }

        if (speed <= 0) continue;

        const prev = this.progress.get(dstTile);
        const nextVal =
          (prev && prev.attackerID === bestAttackerID ? prev.value : 0) + speed;

        if (nextVal >= 1.0 && bestEntry.budgetAvail >= occCost) {
          this.progress.delete(dstTile);
          pendingCaptures.push({
            dstTile,
            srcTile: primary.srcTile,
            attackerID: bestAttackerID,
            defenderID,
            srcCompKey: primary.srcCompKey,
            contacts: bestEntry.contacts,
            occCost,
            carryProgress: nextVal - 1.0,
          });
        } else {
          this.progress.set(dstTile, {
            attackerID: bestAttackerID,
            value: Math.min(0.999, nextVal),
          });
        }
      }
    }

    // 4. Apply all simultaneous combat losses first.
    for (const [compKey, loss] of compLoss) {
      if (loss <= 0) continue;
      const pool = compPools.get(compKey);
      if (!pool) continue;
      this.deductFromPool(pool, loss);
    }

    // 5. Apply captures (paying occupation cost + flowing spearhead mass into new tile).
    const secondWaveCandidates: {
      fromTile: TileRef;
      attackerID: number;
      defenderID: number;
      directive: PushDirective;
      carry: number;
    }[] = [];

    for (let i = 0; i < pendingCaptures.length; i++) {
      const cap = pendingCaptures[i];
      if (map.ownerID(cap.dstTile) !== cap.defenderID) continue;
      const attacker = playerByID.get(cap.attackerID);
      if (!attacker || !attacker.isAlive()) continue;

      // Pick a directive with remaining budget to charge occupation cost.
      let payerDir: PushDirective | undefined;
      for (let j = 0; j < cap.contacts.length; j++) {
        if (cap.contacts[j].directive.budgetRemaining >= cap.occCost) {
          payerDir = cap.contacts[j].directive;
          break;
        }
      }
      if (!payerDir) continue;

      const srcPool = compPools.get(cap.srcCompKey);
      if (!srcPool) continue;
      const paid = this.deductFromPool(srcPool, cap.occCost);
      if (paid < cap.occCost * 0.5) continue;

      payerDir.budgetRemaining = Math.max(0, payerDir.budgetRemaining - paid);

      // Flip tile ownership via GameImpl.conquer (automatically calls FlowField hooks).
      attacker.conquer(cap.dstTile);

      // Move a real forward share of the pushing tile/cell's remaining troops into
      // the newly conquered tile so the advancing wave stays physically hydrated.
      this.hydrateCapturedTile(cap.srcTile, cap.dstTile, cap.attackerID);

      if (cap.carryProgress >= 0.3 && MAX_PROGRESS_STEPS_PER_TICK >= 2) {
        secondWaveCandidates.push({
          fromTile: cap.dstTile,
          attackerID: cap.attackerID,
          defenderID: cap.defenderID,
          directive: payerDir,
          carry: Math.min(1.0, cap.carryProgress),
        });
      }
    }

    // 6. Optional second penetration step on >3:1 steamrolls (bounded to 2 px/tick max).
    for (let i = 0; i < secondWaveCandidates.length; i++) {
      const sw = secondWaveCandidates[i];
      const attacker = playerByID.get(sw.attackerID);
      if (!attacker || !attacker.isAlive()) continue;
      if (map.ownerID(sw.fromTile) !== sw.attackerID) continue;

      const n = map.neighbors4(sw.fromTile, this.nbuf);
      // Pick best exposed neighbor matching targetID (prefer closest to aim if focused).
      let nextTile: TileRef = -1;
      let bestDist = Infinity;
      for (let j = 0; j < n; j++) {
        const nb = this.nbuf[j];
        if (
          !map.isLand(nb) ||
          map.isImpassable(nb) ||
          map.ownerID(nb) !== sw.defenderID
        ) {
          continue;
        }
        const d =
          sw.directive.aimTile !== undefined
            ? (map.x(nb) - sw.directive.aimX) ** 2 +
              (map.y(nb) - sw.directive.aimY) ** 2
            : j;
        if (d < bestDist) {
          bestDist = d;
          nextTile = nb;
        }
      }
      if (nextTile < 0) continue;

      const prev = this.progress.get(nextTile);
      const val =
        (prev && prev.attackerID === sw.attackerID ? prev.value : 0) + sw.carry;
      const occCost = landOccupationCost(map.terrainType(nextTile));
      const srcDensity = this.field.tileDensity(sw.fromTile);
      if (
        val >= 1.0 &&
        sw.directive.budgetRemaining >= occCost &&
        srcDensity * FRONT_BACKING_DEPTH >= occCost * 0.5
      ) {
        this.progress.delete(nextTile);
        const srcCell = this.field.topo.tileToCell[sw.fromTile];
        const actualPaid =
          srcCell >= 0
            ? -this.field.addCellMass(srcCell, sw.attackerID, -occCost)
            : 0;
        if (actualPaid >= occCost * 0.4) {
          sw.directive.budgetRemaining = Math.max(
            0,
            sw.directive.budgetRemaining - actualPaid,
          );
          attacker.conquer(nextTile);
          this.hydrateCapturedTile(sw.fromTile, nextTile, sw.attackerID);
        }
      } else {
        this.progress.set(nextTile, {
          attackerID: sw.attackerID,
          value: Math.min(0.999, val),
        });
      }
    }

    // 7. Prune expired directives.
    for (const [ownerID, directives] of pushesByPlayer) {
      for (let i = directives.length - 1; i >= 0; i--) {
        const d = directives[i];
        if (d.budgetRemaining < 1 || d.idleTicks >= 6) {
          directives.splice(i, 1);
        }
      }
      if (directives.length === 0) pushesByPlayer.delete(ownerID);
    }
  }

  private collectDirectiveContacts(
    attacker: Player,
    dir: PushDirective,
    map: GameMap,
    getComponentKey: (tile: TileRef, ownerID: number) => number,
  ): FrontContact[] {
    const ownerID = attacker.smallID();
    const targetID = dir.targetID;
    const raw: { src: TileRef; dst: TileRef; dist: number }[] = [];
    let minDist = Infinity;
    let maxDist = 0;

    attacker.borderTiles().forEach((src) => {
      if (map.ownerID(src) !== ownerID) return;
      const n = map.neighbors4(src, this.nbuf);
      for (let i = 0; i < n; i++) {
        const dst = this.nbuf[i];
        if (
          !map.isLand(dst) ||
          map.isImpassable(dst) ||
          map.ownerID(dst) !== targetID
        ) {
          continue;
        }
        const dx = dir.aimTile !== undefined ? map.x(dst) - dir.aimX : 0;
        const dy = dir.aimTile !== undefined ? map.y(dst) - dir.aimY : 0;
        const dist =
          dir.aimTile !== undefined ? Math.sqrt(dx * dx + dy * dy) : 0;
        if (dist < minDist) minDist = dist;
        if (dist > maxDist) maxDist = dist;
        raw.push({ src, dst, dist });
      }
    });

    if (raw.length === 0) return [];

    const result: FrontContact[] = [];
    const span = Math.max(12, maxDist - minDist);

    // For 100% focus before arrival, restrict combat to a tight spearhead around
    // the closest contact(s) to aim so the push punches cleanly instead of smearing.
    const fullFocus = dir.focus >= 0.99 && dir.aimTile !== undefined;
    const spearheadWidth = Math.max(
      4,
      Math.min(12, Math.sqrt(Math.max(100, dir.budgetInitial) / 400)),
    );

    // Find anchor pixel for 100% spearhead.
    let anchorX = dir.aimX;
    let anchorY = dir.aimY;
    if (fullFocus && !dir.arrived) {
      let bestIdx = 0;
      for (let i = 1; i < raw.length; i++) {
        if (raw[i].dist < raw[bestIdx].dist) bestIdx = i;
      }
      anchorX = map.x(raw[bestIdx].dst);
      anchorY = map.y(raw[bestIdx].dst);
      dir.breachX = anchorX;
      dir.breachY = anchorY;
      dir.hasBreach = true;
    }

    for (let i = 0; i < raw.length; i++) {
      const { src, dst, dist } = raw[i];
      let weight = 1;

      if (fullFocus) {
        if (!dir.arrived) {
          const adx = map.x(dst) - anchorX;
          const ady = map.y(dst) - anchorY;
          const dAnchor = Math.sqrt(adx * adx + ady * ady);
          if (dAnchor > spearheadWidth) continue;
          weight = 1 / (1 + (dAnchor / Math.max(2, spearheadWidth * 0.5)) ** 2);
        } else {
          // Arrived at aimTile: radiate outward cleanly around aim!
          const rel = Math.max(0, dist - minDist);
          if (rel > Math.max(16, spearheadWidth * 2)) continue;
          weight = 1 / (1 + (rel / 8) ** 2);
        }
      } else if (dir.focus > 0.01 && dir.aimTile !== undefined) {
        const rel = Math.max(0, dist - minDist);
        const halfWidth = Math.max(8, span * (0.45 - 0.3 * dir.focus));
        weight =
          (1 - dir.focus) * 0.5 + dir.focus / (1 + (rel / halfWidth) ** 2);
      }

      const srcCompKey = getComponentKey(src, ownerID);
      if (srcCompKey < 0) continue;
      const dstCompKey = targetID > 0 ? getComponentKey(dst, targetID) : -1;

      result.push({
        srcTile: src,
        dstTile: dst,
        srcCompKey,
        dstCompKey,
        attackerID: ownerID,
        defenderID: targetID,
        directive: dir,
        weight,
      });
    }

    return result;
  }

  /**
   * Partition a mixed cell's passable pixels into exact 4-connected same-owner
   * sub-components so a 1-pixel enemy strip inside an 8x8 cell completely
   * separates the two halves' combat pools.
   */
  private indexMixedCellComponents(
    cell: number,
    compPools: Map<number, TileComponentPool>,
    mixedTileComp: Map<TileRef, number>,
    map: GameMap,
  ): void {
    const { topo, tileTroops } = this.field;
    const start = topo.cellTileOffset[cell];
    const end = topo.cellTileOffset[cell + 1];
    const len = end - start;
    const bs = topo.blockSize;
    const slot = this.mixedSlot;
    slot.fill(-1);
    for (let i = 0; i < len; i++) {
      const t = topo.cellTiles[start + i];
      slot[(map.y(t) % bs) * bs + (map.x(t) % bs)] = i;
    }

    const visited = new Uint8Array(len);
    const localQueue = new Int32Array(len);
    let compIdx = 0;

    for (let i = 0; i < len; i++) {
      if (visited[i]) continue;
      const rootTile = topo.cellTiles[start + i];
      const oid = map.ownerID(rootTile);
      if (oid <= 0) {
        visited[i] = 1;
        continue;
      }

      const key = cell * 64 + compIdx++;
      const tiles: TileRef[] = [];
      let troops = 0;

      let head = 0;
      let tail = 0;
      visited[i] = 1;
      localQueue[tail++] = i;

      while (head < tail) {
        const curIdx = localQueue[head++];
        const curTile = topo.cellTiles[start + curIdx];
        tiles.push(curTile);
        troops += tileTroops[curTile];
        mixedTileComp.set(curTile, key);

        const n = map.neighbors4(curTile, this.nbuf);
        for (let j = 0; j < n; j++) {
          const nb = this.nbuf[j];
          if (topo.tileToCell[nb] !== cell || map.ownerID(nb) !== oid) continue;
          const q = slot[(map.y(nb) % bs) * bs + (map.x(nb) % bs)];
          if (q >= 0 && !visited[q]) {
            visited[q] = 1;
            localQueue[tail++] = q;
          }
        }
      }

      compPools.set(key, {
        troops,
        cell,
        ownerID: oid,
        tiles,
      });
    }
  }

  /**
   * Deduct up to `amount` from a component pool directly in FlowField.
   * Returns exact amount deducted.
   */
  private deductFromPool(pool: TileComponentPool, amount: number): number {
    if (amount <= 0) return 0;
    if (pool.tiles === null) {
      // Homogeneous cell (may have been unpacked mid-tick by an earlier capture).
      return -this.field.addCellMass(pool.cell, pool.ownerID, -amount);
    }
    // Mixed sub-component: deduct proportionally from its exact pixels.
    let avail = 0;
    for (let i = 0; i < pool.tiles.length; i++) {
      const t = pool.tiles[i];
      if (this.game.map().ownerID(t) === pool.ownerID) {
        avail += this.field.tileDensity(t);
      }
    }
    if (avail <= 0) return 0;
    const actual = Math.min(avail, amount);
    const ratio = actual / avail;
    let totalDeducted = 0;
    for (let i = 0; i < pool.tiles.length; i++) {
      const t = pool.tiles[i];
      if (this.game.map().ownerID(t) === pool.ownerID) {
        const d = this.field.tileDensity(t) * ratio;
        totalDeducted += -this.field.addTileMass(t, pool.ownerID, -d);
      }
    }
    return totalDeducted;
  }

  /**
   * Transfer a share of troops from `srcTile` (or its cell) into the newly
   * captured `dstTile` so advancing waves physically carry troops forward.
   */
  private hydrateCapturedTile(
    srcTile: TileRef,
    dstTile: TileRef,
    ownerID: number,
  ): void {
    const srcCell = this.field.topo.tileToCell[srcTile];
    const dstCell = this.field.topo.tileToCell[dstTile];
    if (srcCell < 0 || dstCell < 0) return;

    const srcDensity = this.field.tileDensity(srcTile);
    const transfer = srcDensity * 0.65;
    if (transfer <= 1e-9) return;

    // Conservative transfer: draw from pushing cell/tile into newly conquered pixel
    // so spearhead stays hydrated near its true cell density.
    const taken = -this.field.addCellMass(srcCell, ownerID, -transfer);
    if (taken > 0) {
      this.field.addTileMass(dstTile, ownerID, taken);
    }
  }
}
