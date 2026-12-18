import type { TileRef } from "@openfront/engine-api/game/GameMap";
import type { Player } from "../game/Game";
import type { HoldDirective, PushDirective } from "./FlowDirectives";
import { FlowField, MIXED_OWNER } from "./FlowField";

const INF_POTENTIAL = 0x3fffffff;
const FLOW_SUBSTEPS = 2;
// Diffusion rate per substep (2 substeps/tick across full edge).
const DIFFUSION_RATE = 0.12;
// Advection rate per substep along strict potential drop (fast responsive surge).
const ADVECTION_RATE = 0.44;
// Maximum local density multiple allowed by Hold directives.
export const FLOW_MAX_HOLD_DENSITY_RATIO = 4.0;
// Pixel-level relaxation iterations inside mixed frontier cells per tick.
const MIXED_PIXEL_SUBSTEPS = 3;

/**
 * Water-like troop movement over the hybrid FlowField:
 *
 * 1. Geodesic potential field (BFS over owned cells respecting real pixel edge
 *    widths AND exact mixed-cell internal 4-connectivity) pulls troops along
 *    connected land toward active Push/Hold sinks.
 * 2. Multi-substep macro-cell advection + pressure diffusion moves troops fast
 *    across large territories, naturally throttled by narrow corridor widths
 *    and completely blocked by 1-pixel rivers or 1-pixel enemy cuts.
 * 3. Concentration-capped sink pressure: 0% uniform pushes hydrate the border
 *    near ~1.15x density, while 100% focused pushes funnel up to ~3.8x density
 *    into the breach sector.
 * 4. Strictly mass-conserving, non-negative, zero-allocation hot loops.
 */
export class FlowTransport {
  private readonly potential: Int32Array;
  private readonly visitedStamp: Int32Array;
  /** Per-cell cap density ratio when inside an active sink. */
  private readonly sinkCapRatio: Float32Array;
  private stamp = 0;

  // Scratch buffers sized to numCells (reused every tick, zero GC).
  private readonly queue: Int32Array;
  private readonly cellListBuf: Int32Array;
  private readonly scratchMass: Float64Array;
  private readonly scratchTiles: Int32Array;
  private readonly representative: Uint32Array;
  private readonly scratchCellOwnerFlag: Uint8Array;
  private readonly deltaMass: Float64Array;
  private readonly outScratch: Float64Array;
  private readonly outTargets: Int32Array;
  private readonly outEdges: Int32Array;

  // Scratch for mixed-cell connectivity & pixel relaxation (max 64 pixels in 8x8 block).
  private readonly mixedDelta: Float64Array;
  private readonly mixedComp: Int8Array;
  private readonly mixedQueue: Int32Array;
  /** Maps `(y % blockSize) * blockSize + (x % blockSize)` -> index in [0..len), or -1. */
  private readonly mixedSlot: Int8Array;
  private readonly nbuf: TileRef[] = [0, 0, 0, 0];
  private readonly nbuf2: TileRef[] = [0, 0, 0, 0];

  constructor(private readonly field: FlowField) {
    const n = field.topo.numCells;
    const blockCap = field.topo.blockSize * field.topo.blockSize;
    this.potential = new Int32Array(n);
    this.visitedStamp = new Int32Array(n);
    this.sinkCapRatio = new Float32Array(n);
    this.queue = new Int32Array(n);
    this.cellListBuf = new Int32Array(n);
    this.scratchMass = new Float64Array(n);
    this.scratchTiles = new Int32Array(n);
    this.representative = new Uint32Array(n);
    this.scratchCellOwnerFlag = new Uint8Array(n);
    this.deltaMass = new Float64Array(n);
    this.outScratch = new Float64Array(64);
    this.outTargets = new Int32Array(64);
    this.outEdges = new Int32Array(64);
    this.mixedDelta = new Float64Array(blockCap);
    this.mixedComp = new Int8Array(blockCap);
    this.mixedQueue = new Int32Array(blockCap);
    this.mixedSlot = new Int8Array(blockCap);
  }

  /**
   * Advance one tick of spatial troop flow for all alive players.
   */
  stepAll(
    players: readonly Player[],
    pushesByPlayer: ReadonlyMap<number, PushDirective[]>,
    holdsByPlayer: ReadonlyMap<number, HoldDirective[]>,
  ): void {
    for (let pIdx = 0; pIdx < players.length; pIdx++) {
      const player = players[pIdx];
      if (!player.isAlive() || player.numTilesOwned() <= 1) continue;
      const id = player.smallID();
      const cells = this.field.cellsOf(id);
      if (!cells || cells.size === 0) continue;
      const pushes = pushesByPlayer.get(id);
      const holds = holdsByPlayer.get(id);
      this.stepPlayer(player, cells, pushes, holds);
    }
  }

  private pressureLimits(
    totalMass: number,
    tiles: number,
    pushes?: readonly PushDirective[],
    holds?: readonly HoldDirective[],
  ) {
    const hasPushes = !!pushes?.length;
    const hasHolds = !!holds?.length;
    const meanDensity = totalMass / tiles;
    // Compute aggregate pull strength & sink density cap.
    // 0% uniform push hydrates border to ~1.18x (never piles whole country into 1 strip).
    // 100% concentrated push funnels up to ~3.8x into the breach spearhead.
    let pushBudget = 0;
    let maxPushFocus = 0;
    if (hasPushes) {
      for (let i = 0; i < pushes.length; i++) {
        const p = pushes[i];
        if (p.budgetRemaining > 0) {
          pushBudget += p.budgetRemaining;
          if (p.focus > maxPushFocus) maxPushFocus = p.focus;
        }
      }
    }
    let holdShare = 0;
    if (hasHolds) {
      for (let i = 0; i < holds.length; i++) {
        if (holds[i].share > holdShare) holdShare = holds[i].share;
      }
    }
    const pushPull =
      hasPushes && totalMass > 0
        ? Math.min(0.85, Math.max(0.18, (pushBudget / totalMass) * 1.1))
        : 0;
    const pullFraction = Math.max(pushPull, holdShare);
    const rearFloorDensity = meanDensity * Math.max(0.15, 1 - pullFraction);

    const pushCapRatio = 1.18 + 2.62 * maxPushFocus; // 1.18x at 0%, 3.80x at 100%
    const maxSinkDensity =
      meanDensity *
      Math.max(
        hasPushes ? pushCapRatio : 1,
        hasHolds ? FLOW_MAX_HOLD_DENSITY_RATIO : 1,
      );

    return { rearFloorDensity, maxSinkDensity };
  }

  private stepPlayer(
    player: Player,
    cells: ReadonlySet<number>,
    pushes: readonly PushDirective[] | undefined,
    holds: readonly HoldDirective[] | undefined,
  ): void {
    const id = player.smallID();
    const { field } = this;
    const { topo, map, cellOwner, cellTroops, tileTroops } = field;
    const hasPushes = pushes !== undefined && pushes.length > 0;
    const hasHolds = holds !== undefined && holds.length > 0;
    const hasDirectives = hasPushes || hasHolds;

    const totalMass = field.totalMass(id);
    const totalTiles = player.numTilesOwned();
    if (totalMass <= 0 || totalTiles <= 0) return;
    const meanDensity = totalMass / totalTiles;

    // Pack owned cells into contiguous typed buffer + quick uniformity check.
    let cellCount = 0;
    let minD = Infinity;
    let maxD = 0;
    let mixedCount = 0;
    let mixedHasGradient = false;
    const cellList = this.cellListBuf;

    for (const c of cells) {
      cellList[cellCount++] = c;
      const co = cellOwner[c];
      if (co === id) {
        const tiles = topo.cellTileOffset[c + 1] - topo.cellTileOffset[c];
        const m = cellTroops[c];
        this.scratchMass[c] = m;
        this.scratchTiles[c] = tiles;
        this.representative[c] = topo.cellTiles[topo.cellTileOffset[c]];
        this.scratchCellOwnerFlag[c] = 1; // homogeneous owned
        const d = tiles > 0 ? m / tiles : 0;
        if (d < minD) minD = d;
        if (d > maxD) maxD = d;
      } else if (co === MIXED_OWNER) {
        mixedCount++;
        const start = topo.cellTileOffset[c];
        const end = topo.cellTileOffset[c + 1];
        let m = 0;
        let tiles = 0;
        let localMin = Infinity;
        let localMax = 0;
        for (let k = start; k < end; k++) {
          const t = topo.cellTiles[k];
          if (map.ownerID(t) === id) {
            this.representative[c] = t;
            const tm = tileTroops[t];
            m += tm;
            tiles++;
            if (tm < localMin) localMin = tm;
            if (tm > localMax) localMax = tm;
          }
        }
        this.scratchMass[c] = m;
        this.scratchTiles[c] = tiles;
        if (tiles > 1 && localMax - localMin > meanDensity * 1e-4) {
          mixedHasGradient = true;
        }
        // Only run split check when directives or gradients actually need cell transport.
        this.scratchCellOwnerFlag[c] = 2;
        if (tiles > 0) {
          const d = m / tiles;
          if (d < minD) minD = d;
          if (d > maxD) maxD = d;
        }
      } else {
        this.scratchMass[c] = 0;
        this.scratchTiles[c] = 0;
        this.scratchCellOwnerFlag[c] = 0;
      }
    }

    // Fast skip for completely uniform idle players (major speedup on 16-24 player maps!).
    if (
      !hasDirectives &&
      !mixedHasGradient &&
      maxD - minD <= meanDensity * 1e-4
    ) {
      for (let i = 0; i < cellCount; i++) {
        this.scratchCellOwnerFlag[cellList[i]] = 0;
      }
      return;
    }

    // Classify split mixed cells only for players that actually run transport this tick.
    if (mixedCount > 0) {
      for (let i = 0; i < cellCount; i++) {
        const c = cellList[i];
        if (
          this.scratchCellOwnerFlag[c] === 2 &&
          this.scratchTiles[c] > 1 &&
          this.isMixedCellSplit(c, id)
        ) {
          this.scratchCellOwnerFlag[c] = 3;
        }
      }
    }

    const labels = hasDirectives ? field.supply.labels(player) : undefined;
    const limits = this.pressureLimits(totalMass, totalTiles, pushes, holds);
    // Aggregate over actual connected land only. Mixed cells cut into
    // independent pieces exchange through exact pixel pairs below.
    const localLimits = labels ? new Map<number, typeof limits>() : undefined;
    if (labels && localLimits) {
      const regions = field.supply.regions(player, labels);
      if (pushes)
        for (const p of pushes) {
          if (p.sourceTile === undefined) continue;
          const mass =
            map.ownerID(p.sourceTile) === id
              ? (regions.get(labels[p.sourceTile])?.mass ?? 0)
              : 0;
          // A newly severed front loses access to the rear, not to spent progress.
          if (mass < p.budgetRemaining) {
            p.budgetInitial -= p.budgetRemaining - mass;
            p.budgetRemaining = mass;
          }
        }
      for (const [label, region] of regions) {
        const localPushes = pushes?.filter(
          (p) => p.sourceTile === undefined || labels[p.sourceTile] === label,
        );
        const localHolds = holds?.filter((h) => labels[h.anchorTile] === label);
        localLimits.set(
          label,
          this.pressureLimits(
            region.mass,
            region.tiles,
            localPushes,
            localHolds,
          ),
        );
      }
    }

    // Build geodesic potential field over owned cells if any directive is active.
    const potStamp = hasDirectives
      ? this.buildPotentialField(id, cellList, cellCount, pushes, holds, labels)
      : 0;

    const blockSize = topo.blockSize;
    const invBlockSize = 1 / blockSize;
    const edgeOffset = topo.edgeOffset;
    const edgeTarget = topo.edgeTarget;
    const edgeWidth = topo.edgeWidth;
    const cellTileOffset = topo.cellTileOffset;

    for (let sub = 0; sub < FLOW_SUBSTEPS; sub++) {
      // Refresh scratch mass after substep 0 (zero allocations).
      if (sub > 0) {
        for (let i = 0; i < cellCount; i++) {
          const c = cellList[i];
          const flag = this.scratchCellOwnerFlag[c];
          if (flag === 1) {
            this.scratchMass[c] = cellTroops[c];
          } else if (flag >= 2) {
            const start = cellTileOffset[c];
            const end = cellTileOffset[c + 1];
            let m = 0;
            for (let k = start; k < end; k++) {
              const t = topo.cellTiles[k];
              if (map.ownerID(t) === id) m += tileTroops[t];
            }
            this.scratchMass[c] = m;
          }
        }
      }

      for (let i = 0; i < cellCount; i++) {
        this.deltaMass[cellList[i]] = 0;
      }

      // Compute outgoing transfers from each cell u -> neighbors v.
      for (let i = 0; i < cellCount; i++) {
        const u = cellList[i];
        const uFlag = this.scratchCellOwnerFlag[u];
        if (uFlag === 0) continue;
        const uMass = this.scratchMass[u];
        const uTiles = this.scratchTiles[u];
        if (uTiles <= 0 || uMass <= 1e-9) continue;

        const { rearFloorDensity, maxSinkDensity } =
          labels && localLimits
            ? (localLimits.get(labels[this.representative[u]]) ?? limits)
            : limits;
        const uDensity = uMass / uTiles;
        const uPot =
          hasDirectives && this.visitedStamp[u] === potStamp
            ? this.potential[u]
            : INF_POTENTIAL;
        const uInSink = uPot <= 1;

        const eStart = edgeOffset[u];
        const eEnd = edgeOffset[u + 1];
        let outCount = 0;
        let outSum = 0;

        // First pass: sum downhill weights for advection.
        let downhillWeightSum = 0;
        if (hasDirectives && uPot < INF_POTENTIAL && uFlag !== 3) {
          for (let e = eStart; e < eEnd; e++) {
            const v = edgeTarget[e];
            const vFlag = this.scratchCellOwnerFlag[v];
            if (vFlag === 0) continue;
            const vPot =
              this.visitedStamp[v] === potStamp
                ? this.potential[v]
                : INF_POTENTIAL;
            if (vPot >= uPot) continue;

            const vTiles = this.scratchTiles[v];
            const vDensity = vTiles > 0 ? this.scratchMass[v] / vTiles : 0;
            if (vDensity >= maxSinkDensity) continue;

            const w =
              uFlag === 1 && vFlag === 1
                ? edgeWidth[e]
                : field.ownedEdgeWidth(u, e, id);
            if (w <= 0) continue;
            const drop = uPot - vPot < 4 ? uPot - vPot : 4;
            downhillWeightSum += w * invBlockSize * drop;
          }
        }

        const movableAdvect =
          downhillWeightSum > 0
            ? Math.max(0, uMass - rearFloorDensity * uTiles)
            : 0;

        for (let e = eStart; e < eEnd; e++) {
          const v = edgeTarget[e];
          const vFlag = this.scratchCellOwnerFlag[v];
          if (vFlag === 0) continue;

          // If either endpoint is a split mixed cell (1-px enemy cut inside block),
          // run pure pixel-pair boundary exchange directly so zero mass can ever
          // jump from one side of the cut to the other!
          if (uFlag === 3 || vFlag === 3) {
            this.exchangeSplitMixedEdge(u, v, e, id);
            continue;
          }

          const vTiles = this.scratchTiles[v];
          if (vTiles <= 0) continue;

          const w =
            uFlag === 1 && vFlag === 1
              ? edgeWidth[e]
              : field.ownedEdgeWidth(u, e, id);
          if (w <= 0) continue;

          const widthFactor = w * invBlockSize;
          const vMass = this.scratchMass[v];
          const vDensity = vMass / vTiles;
          const vPot =
            hasDirectives && this.visitedStamp[v] === potStamp
              ? this.potential[v]
              : INF_POTENTIAL;

          let flow = 0;

          // 1. Pressure diffusion (higher density -> lower density).
          if (uDensity > vDensity) {
            // Dampen outward diffusion out of an active sink basin so troops
            // can hold concentration while the order is active.
            const sinkDamp = uInSink && vPot > uPot ? 0.1 : 1.0;
            const minTiles = uTiles < vTiles ? uTiles : vTiles;
            flow +=
              DIFFUSION_RATE *
              sinkDamp *
              widthFactor *
              (uDensity - vDensity) *
              minTiles;
          }

          // 2. Potential-gradient advection (active Push / Hold pull).
          if (
            movableAdvect > 0 &&
            uPot < INF_POTENTIAL &&
            vPot < uPot &&
            vDensity < maxSinkDensity
          ) {
            const drop = uPot - vPot < 4 ? uPot - vPot : 4;
            const share = (widthFactor * drop) / downhillWeightSum;
            const headroom = Math.max(0, (maxSinkDensity - vDensity) * vTiles);
            const adv =
              ADVECTION_RATE *
              (widthFactor < 1 ? widthFactor : 1) *
              share *
              movableAdvect;
            flow += adv < headroom ? adv : headroom;
          }

          if (flow > 1e-12) {
            this.outTargets[outCount] = v;
            this.outEdges[outCount] = e;
            this.outScratch[outCount] = flow;
            outSum += flow;
            outCount++;
          }
        }

        if (outCount === 0) continue;

        const maxOut = uMass * 0.8;
        const scale = outSum > maxOut ? maxOut / outSum : 1;

        for (let k = 0; k < outCount; k++) {
          const v = this.outTargets[k];
          const e = this.outEdges[k];
          const amt = this.outScratch[k] * scale;
          if (amt <= 1e-12) continue;

          if (uFlag === 1 && this.scratchCellOwnerFlag[v] === 1) {
            this.deltaMass[u] -= amt;
            this.deltaMass[v] += amt;
          } else {
            this.transferMixedEdge(u, v, e, id, amt);
          }
        }
      }

      // Apply accumulated homogeneous deltas simultaneously.
      for (let i = 0; i < cellCount; i++) {
        const c = cellList[i];
        const d = this.deltaMass[c];
        if (d !== 0 && cellOwner[c] === id) {
          cellTroops[c] = Math.max(0, cellTroops[c] + d);
        }
      }
    }

    // Clear owner flags for next player.
    for (let i = 0; i < cellCount; i++) {
      this.scratchCellOwnerFlag[cellList[i]] = 0;
    }

    // Pixel-level 4-neighbor relaxation inside this player's mixed frontier cells.
    if (mixedCount > 0) {
      for (let i = 0; i < cellCount; i++) {
        const c = cellList[i];
        if (cellOwner[c] !== MIXED_OWNER) continue;
        this.relaxMixedCell(
          c,
          id,
          hasPushes ? pushes : undefined,
          hasHolds ? holds : undefined,
          map,
          labels,
        );
      }
    }

    field.markViewDirty();
  }

  /**
   * Check whether `ownerID`'s pixels inside mixed cell `cell` form > 1
   * disconnected 4-connected component (e.g. sliced by a 1-pixel enemy strip).
   * O(len) via direct block-local slot lookup (zero O(len^2) scans).
   */
  private isMixedCellSplit(cell: number, ownerID: number): boolean {
    const { topo, map } = this.field;
    const start = topo.cellTileOffset[cell];
    const end = topo.cellTileOffset[cell + 1];
    const len = end - start;
    const bs = topo.blockSize;
    const comp = this.mixedComp;
    const q = this.mixedQueue;
    const slot = this.mixedSlot;
    slot.fill(-1);

    let firstIdx = -1;
    let ownedCount = 0;

    for (let i = 0; i < len; i++) {
      const t = topo.cellTiles[start + i];
      if (map.ownerID(t) === ownerID) {
        comp[i] = 0;
        slot[(map.y(t) % bs) * bs + (map.x(t) % bs)] = i;
        if (firstIdx < 0) firstIdx = i;
        ownedCount++;
      } else {
        comp[i] = -1;
      }
    }
    if (ownedCount <= 1) return false;

    let head = 0;
    let tail = 0;
    comp[firstIdx] = 1;
    q[tail++] = firstIdx;
    while (head < tail) {
      const idx = q[head++];
      const t = topo.cellTiles[start + idx];
      const n = map.neighbors4(t, this.nbuf);
      for (let j = 0; j < n; j++) {
        const nb = this.nbuf[j];
        if (topo.tileToCell[nb] !== cell) continue;
        const k = slot[(map.y(nb) % bs) * bs + (map.x(nb) % bs)];
        if (k >= 0 && comp[k] === 0) {
          comp[k] = 1;
          q[tail++] = k;
        }
      }
    }
    return tail < ownedCount;
  }

  /**
   * Safe direct pixel-pair diffusion across a block edge touching a split mixed cell.
   * Only pairs (s, d) both owned by `ownerID` exchange mass based on their exact pixel
   * densities, so nothing can EVER cross an internal 1-pixel enemy strip!
   */
  private exchangeSplitMixedEdge(
    u: number,
    v: number,
    edgeIdx: number,
    ownerID: number,
  ): void {
    // Only process each undirected edge once (when u < v).
    if (u >= v) return;
    const { field } = this;
    const { topo, map, cellOwner, cellTroops, tileTroops } = field;
    const undir = topo.edgeUndir[edgeIdx];
    const flip = topo.edgeFlip[edgeIdx];
    const pStart = topo.pairOffset[undir];
    const pEnd = topo.pairOffset[undir + 1];
    const srcArr = flip === 0 ? topo.pairA : topo.pairB;
    const dstArr = flip === 0 ? topo.pairB : topo.pairA;

    const uHom = cellOwner[u] === ownerID;
    const vHom = cellOwner[v] === ownerID;
    const uTiles = topo.cellTileOffset[u + 1] - topo.cellTileOffset[u];
    const vTiles = topo.cellTileOffset[v + 1] - topo.cellTileOffset[v];

    for (let k = pStart; k < pEnd; k++) {
      const s = srcArr[k];
      const d = dstArr[k];
      if (map.ownerID(s) !== ownerID || map.ownerID(d) !== ownerID) continue;

      const rhoS = uHom ? cellTroops[u] / uTiles : tileTroops[s];
      const rhoD = vHom ? cellTroops[v] / vTiles : tileTroops[d];
      const diff = (rhoS - rhoD) * 0.2;
      if (Math.abs(diff) <= 1e-12) continue;

      if (diff > 0) {
        const amt = Math.min(diff, rhoS * 0.5);
        if (uHom) this.deltaMass[u] -= amt;
        else tileTroops[s] -= amt;
        if (vHom) this.deltaMass[v] += amt;
        else tileTroops[d] += amt;
      } else {
        const amt = Math.min(-diff, rhoD * 0.5);
        if (vHom) this.deltaMass[v] -= amt;
        else tileTroops[d] -= amt;
        if (uHom) this.deltaMass[u] += amt;
        else tileTroops[s] += amt;
      }
    }
  }

  private transferMixedEdge(
    u: number,
    v: number,
    edgeIdx: number,
    ownerID: number,
    amount: number,
  ): void {
    const { field } = this;
    const { topo, map } = field;
    const undir = topo.edgeUndir[edgeIdx];
    const flip = topo.edgeFlip[edgeIdx];
    const pStart = topo.pairOffset[undir];
    const pEnd = topo.pairOffset[undir + 1];
    const srcArr = flip === 0 ? topo.pairA : topo.pairB;
    const dstArr = flip === 0 ? topo.pairB : topo.pairA;

    let matchCount = 0;
    let srcAvailable = 0;
    const uIsMixed = field.cellOwner[u] === MIXED_OWNER;
    const vIsMixed = field.cellOwner[v] === MIXED_OWNER;

    for (let k = pStart; k < pEnd; k++) {
      const s = srcArr[k];
      const d = dstArr[k];
      if (map.ownerID(s) === ownerID && map.ownerID(d) === ownerID) {
        matchCount++;
        if (uIsMixed) srcAvailable += field.tileTroops[s];
      }
    }
    if (matchCount === 0) return;

    let actual = amount;
    if (uIsMixed) {
      actual = Math.min(amount, srcAvailable * 0.8);
      if (actual <= 1e-12) return;
      const ratio = actual / srcAvailable;
      for (let k = pStart; k < pEnd; k++) {
        const s = srcArr[k];
        const d = dstArr[k];
        if (map.ownerID(s) === ownerID && map.ownerID(d) === ownerID) {
          field.tileTroops[s] -= field.tileTroops[s] * ratio;
        }
      }
    } else {
      const avail = Math.max(0, field.cellTroops[u] + this.deltaMass[u]);
      actual = Math.min(amount, avail * 0.8);
      if (actual <= 1e-12) return;
      this.deltaMass[u] -= actual;
    }

    if (vIsMixed) {
      const share = actual / matchCount;
      for (let k = pStart; k < pEnd; k++) {
        const s = srcArr[k];
        const d = dstArr[k];
        if (map.ownerID(s) === ownerID && map.ownerID(d) === ownerID) {
          field.tileTroops[d] += share;
        }
      }
    } else {
      this.deltaMass[v] += actual;
    }
  }

  private relaxMixedCell(
    cell: number,
    ownerID: number,
    pushes: readonly PushDirective[] | undefined,
    holds: readonly HoldDirective[] | undefined,
    map: FlowField["map"],
    labels?: Readonly<Uint32Array>,
  ): void {
    const { topo, tileTroops } = this.field;
    const start = topo.cellTileOffset[cell];
    const end = topo.cellTileOffset[cell + 1];
    const len = end - start;
    if (len <= 1) return;

    const bs = topo.blockSize;
    const slot = this.mixedSlot;
    slot.fill(-1);
    let ownedCount = 0;
    for (let i = 0; i < len; i++) {
      const t = topo.cellTiles[start + i];
      if (map.ownerID(t) === ownerID) {
        slot[(map.y(t) % bs) * bs + (map.x(t) % bs)] = i;
        ownedCount++;
      }
    }
    if (ownedCount <= 1) return;

    const pushMask = !!pushes?.length;
    // Adjacent pixels of this owner always have the same label, including
    // when a single macro cell spans both banks of an enemy cut.
    const pushing = (src: TileRef, target: number) => {
      if (pushes)
        for (const p of pushes) {
          if (
            p.budgetRemaining > 0 &&
            p.targetID === target &&
            (!labels ||
              p.sourceTile === undefined ||
              labels[src] === labels[p.sourceTile])
          )
            return true;
        }
      return false;
    };

    for (let iter = 0; iter < MIXED_PIXEL_SUBSTEPS; iter++) {
      for (let i = 0; i < len; i++) this.mixedDelta[i] = 0;

      for (let i = 0; i < len; i++) {
        const t = topo.cellTiles[start + i];
        if (map.ownerID(t) !== ownerID) continue;
        const m = tileTroops[t];
        if (m <= 1e-12) continue;

        const n = map.neighbors4(t, this.nbuf);
        let tTouchesTarget = false;
        if (pushMask) {
          for (let j = 0; j < n; j++) {
            const nb = this.nbuf[j];
            if (
              map.isLand(nb) &&
              !map.isImpassable(nb) &&
              pushing(t, map.ownerID(nb))
            ) {
              tTouchesTarget = true;
              break;
            }
          }
        }
        let tInHold = false;
        if (holds) {
          for (let h = 0; h < holds.length; h++) {
            if (holds[h].tiles.has(t)) {
              tInHold = true;
              break;
            }
          }
        }

        let totalOut = 0;
        const flows = [0, 0, 0, 0];
        const indices = [-1, -1, -1, -1];
        for (let j = 0; j < n; j++) {
          const nb = this.nbuf[j];
          if (topo.tileToCell[nb] !== cell) continue;
          const nbIdx = slot[(map.y(nb) % bs) * bs + (map.x(nb) % bs)];
          if (nbIdx < 0) continue;

          const nbMass = tileTroops[nb];
          let f = 0;
          if (m > nbMass) {
            f += 0.22 * (m - nbMass);
          }
          if (!tTouchesTarget && pushMask) {
            const m2 = map.neighbors4(nb, this.nbuf2);
            let nbTouches = false;
            for (let k = 0; k < m2; k++) {
              const nn = this.nbuf2[k];
              if (
                map.isLand(nn) &&
                !map.isImpassable(nn) &&
                pushing(nb, map.ownerID(nn))
              ) {
                nbTouches = true;
                break;
              }
            }
            if (nbTouches) f += 0.22 * m;
          }
          if (!tInHold && holds) {
            for (let h = 0; h < holds.length; h++) {
              if (holds[h].tiles.has(nb)) {
                f += 0.18 * m;
                break;
              }
            }
          }
          if (f > 1e-12) {
            flows[j] = f;
            indices[j] = nbIdx;
            totalOut += f;
          }
        }

        if (totalOut <= 1e-12) continue;
        const cap = m * 0.75;
        const scale = totalOut > cap ? cap / totalOut : 1;
        for (let j = 0; j < n; j++) {
          if (indices[j] >= 0 && flows[j] > 0) {
            const amt = flows[j] * scale;
            this.mixedDelta[i] -= amt;
            this.mixedDelta[indices[j]] += amt;
          }
        }
      }

      for (let i = 0; i < len; i++) {
        const d = this.mixedDelta[i];
        if (d !== 0) {
          const t = topo.cellTiles[start + i];
          tileTroops[t] = Math.max(0, tileTroops[t] + d);
        }
      }
    }
  }

  /**
   * Multi-source BFS over owned connected cells.
   * Split mixed cells (flag === 3) NEVER bridge potential across their internal cut!
   */
  private buildPotentialField(
    ownerID: number,
    cellList: Int32Array,
    cellCount: number,
    pushes: readonly PushDirective[] | undefined,
    holds: readonly HoldDirective[] | undefined,
    labels?: Readonly<Uint32Array>,
  ): number {
    const stamp = ++this.stamp;
    const { field, potential, visitedStamp, queue } = this;
    const { topo, map } = field;

    let head = 0;
    let tail = 0;
    let maxSeedPot = 0;

    const seedCell = (c: number, pot: number) => {
      if (this.scratchCellOwnerFlag[c] === 0) return;
      if (visitedStamp[c] !== stamp) {
        visitedStamp[c] = stamp;
        potential[c] = pot;
        queue[tail++] = c;
        if (pot > maxSeedPot) maxSeedPot = pot;
      } else if (pot < potential[c]) {
        potential[c] = pot;
      }
    };

    // Seed Hold directives at potential 0 (unless superseded by active pushes,
    // which pull troops out of holds into the counterattack naturally!).
    if (holds) {
      const holdPot = pushes && pushes.length > 0 ? 1 : 0;
      for (let i = 0; i < holds.length; i++) {
        for (const c of holds[i].cells) {
          seedCell(c, holdPot);
        }
      }
    }

    // Seed Push directives along owned cells touching targetID.
    if (pushes && pushes.length > 0) {
      for (let pIdx = 0; pIdx < pushes.length; pIdx++) {
        const push = pushes[pIdx];
        if (push.budgetRemaining <= 0) continue;
        const touching: number[] = [];
        let minDist = Infinity;

        for (let i = 0; i < cellCount; i++) {
          const c = cellList[i];
          if (
            labels &&
            push.sourceTile !== undefined &&
            labels[this.representative[c]] !== labels[push.sourceTile]
          )
            continue;
          if (!this.cellTouchesTarget(c, ownerID, push.targetID, map)) continue;
          touching.push(c);
          if (push.aimTile !== undefined) {
            const dx = topo.cellCx[c] - push.aimX;
            const dy = topo.cellCy[c] - push.aimY;
            const d = Math.sqrt(dx * dx + dy * dy) / topo.blockSize;
            if (d < minDist) minDist = d;
          }
        }

        if (touching.length === 0) continue;

        if (push.aimTile === undefined || push.focus <= 0.01) {
          for (let i = 0; i < touching.length; i++) seedCell(touching[i], 0);
        } else {
          const slope = push.arrived ? 0.5 : push.focus * 0.9;
          for (let i = 0; i < touching.length; i++) {
            const c = touching[i];
            const dx = topo.cellCx[c] - push.aimX;
            const dy = topo.cellCy[c] - push.aimY;
            const d = Math.sqrt(dx * dx + dy * dy) / topo.blockSize;
            const rel = Math.max(0, d - minDist);
            seedCell(c, Math.floor(rel * slope));
          }
        }
      }
    }

    if (tail === 0) return stamp;

    if (tail > 1 && maxSeedPot > 0) {
      const seeds = Array.from(queue.subarray(0, tail));
      seeds.sort((a, b) => potential[a] - potential[b]);
      for (let i = 0; i < seeds.length; i++) queue[i] = seeds[i];
    }

    const edgeOffset = topo.edgeOffset;
    const edgeTarget = topo.edgeTarget;
    const edgeWidth = topo.edgeWidth;

    while (head < tail) {
      const u = queue[head++];
      // Never propagate potential THROUGH a split mixed cell across an internal cut!
      if (this.scratchCellOwnerFlag[u] === 3) continue;

      const uPot = potential[u];
      const uHom = this.scratchCellOwnerFlag[u] === 1;
      const eStart = edgeOffset[u];
      const eEnd = edgeOffset[u + 1];

      for (let e = eStart; e < eEnd; e++) {
        const v = edgeTarget[e];
        const vFlag = this.scratchCellOwnerFlag[v];
        if (vFlag === 0 || vFlag === 3) continue;
        const w =
          uHom && vFlag === 1
            ? edgeWidth[e]
            : field.ownedEdgeWidth(u, e, ownerID);
        if (w <= 0) continue;
        const step = w <= 2 ? 2 : 1;
        const nextPot = uPot + step;
        if (visitedStamp[v] !== stamp) {
          visitedStamp[v] = stamp;
          potential[v] = nextPot;
          queue[tail++] = v;
        } else if (nextPot < potential[v]) {
          potential[v] = nextPot;
          if (tail < queue.length) queue[tail++] = v;
        }
      }
    }

    return stamp;
  }

  private cellTouchesTarget(
    cell: number,
    ownerID: number,
    targetID: number,
    map: FlowField["map"],
  ): boolean {
    const { topo, cellOwner } = this.field;
    if (cellOwner[cell] === MIXED_OWNER) {
      const start = topo.cellTileOffset[cell];
      const end = topo.cellTileOffset[cell + 1];
      for (let i = start; i < end; i++) {
        const t = topo.cellTiles[i];
        if (map.ownerID(t) !== ownerID) continue;
        const n = map.neighbors4(t, this.nbuf);
        for (let j = 0; j < n; j++) {
          const nb = this.nbuf[j];
          if (
            map.isLand(nb) &&
            !map.isImpassable(nb) &&
            map.ownerID(nb) === targetID
          ) {
            return true;
          }
        }
      }
      return false;
    }

    const eStart = topo.edgeOffset[cell];
    const eEnd = topo.edgeOffset[cell + 1];
    for (let e = eStart; e < eEnd; e++) {
      const v = topo.edgeTarget[e];
      const vo = cellOwner[v];
      if (vo === targetID) return true;
      if (vo === MIXED_OWNER) {
        const undir = topo.edgeUndir[e];
        const flip = topo.edgeFlip[e];
        const pStart = topo.pairOffset[undir];
        const pEnd = topo.pairOffset[undir + 1];
        const dstArr = flip === 0 ? topo.pairB : topo.pairA;
        for (let k = pStart; k < pEnd; k++) {
          if (map.ownerID(dstArr[k]) === targetID) return true;
        }
      }
    }
    return false;
  }
}
