import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import type { Player } from "../game/Game";
import { FlowSupply } from "./FlowSupply";
import { FlowTopology } from "./FlowTopology";

export const MIXED_OWNER = -1;

/**
 * Single-source-of-truth spatial troop field with hybrid precision.
 *
 * - Homogeneous cells (inland, ~97% of the map): `cellOwner[c] === ownerSmallID`,
 *   all troops stored in a single scalar `cellTroops[c]`.
 * - Mixed / frontier cells (~3% of the map): `cellOwner[c] === MIXED_OWNER`,
 *   exact per-pixel troops stored in `tileTroops[tile]`.
 *
 * Every soldier belongs to exactly one tile or one homogeneous cell at all
 * times. There are no off-map attack troop pools or secondary regional ledgers.
 */
export class FlowField {
  readonly supply = new FlowSupply(this);
  readonly map: GameMap;
  readonly cellOwner: Int16Array;
  readonly cellTroops: Float64Array;
  readonly tileTroops: Float64Array;

  /** Currently mixed cells (at least two distinct owners, including 0). */
  readonly mixedCells = new Set<number>();

  /** Per-player set of cells where this player owns at least one passable pixel. */
  private readonly playerCells = new Map<number, Set<number>>();

  /** Exact conserved floating-point troop total per player smallID. */
  private readonly playerMass = new Map<number, number>();

  /** Last integer `player.troops()` synced with PlayerImpl. */
  private readonly syncedLedger = new Map<number, number>();

  private readonly nbuf: TileRef[] = [0, 0, 0, 0];
  private dirtyView = true;

  constructor(readonly topo: FlowTopology) {
    this.map = topo.map;
    this.cellOwner = new Int16Array(topo.numCells);
    this.cellTroops = new Float64Array(topo.numCells);
    this.tileTroops = new Float64Array(topo.width * topo.height);
  }

  markViewDirty(): void {
    this.dirtyView = true;
  }

  isViewDirty(): boolean {
    return this.dirtyView;
  }

  cellsOf(smallID: number): ReadonlySet<number> | undefined {
    return this.playerCells.get(smallID);
  }

  totalMass(smallID: number): number {
    return this.playerMass.get(smallID) ?? 0;
  }

  private getOrCreateCells(smallID: number): Set<number> {
    let set = this.playerCells.get(smallID);
    if (!set) {
      set = new Set();
      this.playerCells.set(smallID, set);
    }
    return set;
  }

  /**
   * Initialize all players already on the map (e.g. right after spawn phase).
   */
  initializePlayers(players: readonly Player[]): void {
    const { topo, map, cellOwner, cellTroops, tileTroops } = this;

    // Reset state cleanly.
    cellOwner.fill(0);
    cellTroops.fill(0);
    tileTroops.fill(0);
    this.mixedCells.clear();
    this.playerCells.clear();
    this.playerMass.clear();
    this.syncedLedger.clear();

    const perPlayerTileDensity = new Map<number, number>();
    for (const p of players) {
      if (!p.isAlive() || !p.numTilesOwned()) continue;
      const id = p.smallID();
      const troops = p.troops();
      this.playerMass.set(id, troops);
      this.syncedLedger.set(id, troops);
      perPlayerTileDensity.set(id, troops / p.numTilesOwned());
    }

    for (let c = 0; c < topo.numCells; c++) {
      const start = topo.cellTileOffset[c];
      const end = topo.cellTileOffset[c + 1];
      let firstOwner = -2;
      let homogeneous = true;
      for (let i = start; i < end; i++) {
        const oid = map.ownerID(topo.cellTiles[i]);
        if (firstOwner === -2) firstOwner = oid;
        else if (oid !== firstOwner) {
          homogeneous = false;
          break;
        }
      }

      if (homogeneous) {
        const owner = firstOwner < 0 ? 0 : firstOwner;
        cellOwner[c] = owner;
        if (owner > 0) {
          const density = perPlayerTileDensity.get(owner) ?? 0;
          cellTroops[c] = density * (end - start);
          this.getOrCreateCells(owner).add(c);
        }
      } else {
        cellOwner[c] = MIXED_OWNER;
        this.mixedCells.add(c);
        for (let i = start; i < end; i++) {
          const t = topo.cellTiles[i];
          const oid = map.ownerID(t);
          if (oid > 0) {
            tileTroops[t] = perPlayerTileDensity.get(oid) ?? 0;
            this.getOrCreateCells(oid).add(c);
          }
        }
      }
    }
    this.dirtyView = true;
  }

  /**
   * Unpack a homogeneous cell into exact per-pixel troop storage.
   */
  unpackCell(cell: number): void {
    const owner = this.cellOwner[cell];
    if (owner === MIXED_OWNER) return;
    const start = this.topo.cellTileOffset[cell];
    const end = this.topo.cellTileOffset[cell + 1];
    const count = end - start;
    const perTile = owner > 0 && count > 0 ? this.cellTroops[cell] / count : 0;
    for (let i = start; i < end; i++) {
      this.tileTroops[this.topo.cellTiles[i]] = perTile;
    }
    this.cellTroops[cell] = 0;
    this.cellOwner[cell] = MIXED_OWNER;
    this.mixedCells.add(cell);
  }

  /**
   * Re-check whether a mixed cell has become homogeneous; if so, repack it
   * into the fast scalar path and prune stale playerCells memberships.
   */
  repackIfHomogeneous(cell: number, affectedOldOwner?: number): void {
    if (this.cellOwner[cell] !== MIXED_OWNER) return;
    const { topo, map, tileTroops } = this;
    const start = topo.cellTileOffset[cell];
    const end = topo.cellTileOffset[cell + 1];
    let firstOwner = -2;
    let homogeneous = true;
    let oldStillPresent = false;
    let sum = 0;

    for (let i = start; i < end; i++) {
      const t = topo.cellTiles[i];
      const oid = map.ownerID(t);
      if (oid === affectedOldOwner) oldStillPresent = true;
      if (firstOwner === -2) firstOwner = oid;
      else if (oid !== firstOwner) homogeneous = false;
      sum += tileTroops[t];
    }

    if (affectedOldOwner && affectedOldOwner > 0 && !oldStillPresent) {
      this.playerCells.get(affectedOldOwner)?.delete(cell);
    }

    if (homogeneous) {
      const owner = firstOwner < 0 ? 0 : firstOwner;
      this.cellOwner[cell] = owner;
      this.cellTroops[cell] = owner > 0 ? sum : 0;
      for (let i = start; i < end; i++) {
        tileTroops[topo.cellTiles[i]] = 0;
      }
      this.mixedCells.delete(cell);
      if (owner > 0) this.getOrCreateCells(owner).add(cell);
    }
  }

  /**
   * Synchronize external troop changes (e.g. PlayerExecution regeneration)
   * proportionally across a player's owned pixels — so every isolated island
   * recruits strictly according to its own territory size.
   */
  syncFromPlayerLedger(player: Player): void {
    const id = player.smallID();
    if (!player.isAlive() || !player.numTilesOwned()) {
      this.clearPlayer(id);
      return;
    }
    const ledger = player.troops();
    const prevSynced = this.syncedLedger.get(id);
    if (prevSynced === undefined) {
      // Newly spawned player after initializePlayers (e.g. late spawn).
      this.addNewPlayerMass(player);
      return;
    }
    const delta = ledger - prevSynced;
    if (delta === 0) return;

    const cells = this.playerCells.get(id);
    if (!cells || !cells.size) {
      this.syncedLedger.set(id, ledger);
      this.playerMass.set(id, ledger);
      return;
    }

    const totalTiles = player.numTilesOwned();
    const currentMass = this.playerMass.get(id) ?? 0;

    if (delta > 0) {
      // Recruitment: add uniformly per owned tile.
      const perTile = delta / totalTiles;
      for (const c of cells) {
        if (this.cellOwner[c] === id) {
          this.cellTroops[c] += perTile * this.topo.cellTileCount(c);
        } else if (this.cellOwner[c] === MIXED_OWNER) {
          const start = this.topo.cellTileOffset[c];
          const end = this.topo.cellTileOffset[c + 1];
          for (let i = start; i < end; i++) {
            const t = this.topo.cellTiles[i];
            if (this.map.ownerID(t) === id) {
              this.tileTroops[t] += perTile;
            }
          }
        }
      }
      this.playerMass.set(id, currentMass + delta);
    } else if (currentMass > 0) {
      // External drain (e.g. cap attrition): scale down proportionally.
      const keep = Math.max(0, (currentMass + delta) / currentMass);
      for (const c of cells) {
        if (this.cellOwner[c] === id) {
          this.cellTroops[c] *= keep;
        } else if (this.cellOwner[c] === MIXED_OWNER) {
          const start = this.topo.cellTileOffset[c];
          const end = this.topo.cellTileOffset[c + 1];
          for (let i = start; i < end; i++) {
            const t = this.topo.cellTiles[i];
            if (this.map.ownerID(t) === id) {
              this.tileTroops[t] *= keep;
            }
          }
        }
      }
      this.playerMass.set(id, currentMass * keep);
    }
    this.syncedLedger.set(id, ledger);
    this.dirtyView = true;
  }

  /**
   * Push exact conserved FlowField mass back to PlayerImpl's integer ledger.
   * Fractional remainders stay in FlowField so repeated small losses never drift.
   */
  syncToPlayerLedger(player: Player): void {
    const id = player.smallID();
    if (!player.isAlive()) {
      this.clearPlayer(id);
      return;
    }
    const target = Math.max(0, Math.round(this.playerMass.get(id) ?? 0));
    const current = player.troops();
    if (target < current) {
      player.removeTroops(current - target);
    } else if (target > current) {
      player.addTroops(target - current);
    }
    this.syncedLedger.set(id, player.troops());
  }

  private addNewPlayerMass(player: Player): void {
    const id = player.smallID();
    const total = player.troops();
    const count = player.numTilesOwned();
    if (!count) return;
    const density = total / count;
    const set = this.getOrCreateCells(id);
    player.tiles().forEach((t) => {
      const c = this.topo.tileToCell[t];
      if (c < 0) return;
      set.add(c);
      if (this.cellOwner[c] !== MIXED_OWNER && this.cellOwner[c] !== id) {
        this.unpackCell(c);
      }
      if (this.cellOwner[c] === MIXED_OWNER) {
        this.tileTroops[t] = density;
      } else {
        this.cellTroops[c] += density;
      }
    });
    for (const c of set) {
      if (this.cellOwner[c] === MIXED_OWNER) this.repackIfHomogeneous(c);
    }
    this.playerMass.set(id, total);
    this.syncedLedger.set(id, total);
    this.dirtyView = true;
  }

  private clearPlayer(id: number): void {
    const cells = this.playerCells.get(id);
    if (cells) {
      for (const c of cells) {
        if (this.cellOwner[c] === id) {
          this.cellTroops[c] = 0;
          this.cellOwner[c] = 0;
        } else if (this.cellOwner[c] === MIXED_OWNER) {
          const start = this.topo.cellTileOffset[c];
          const end = this.topo.cellTileOffset[c + 1];
          for (let i = start; i < end; i++) {
            const t = this.topo.cellTiles[i];
            if (this.map.ownerID(t) === id) this.tileTroops[t] = 0;
          }
        }
      }
      this.playerCells.delete(id);
    }
    this.playerMass.set(id, 0);
    this.syncedLedger.set(id, 0);
  }

  /**
   * Read the troop density (troops per single tile) at pixel `tile`.
   */
  tileDensity(tile: TileRef): number {
    const c = this.topo.tileToCell[tile];
    if (c < 0) return 0;
    const owner = this.cellOwner[c];
    if (owner === 0) return 0;
    if (owner === MIXED_OWNER) return this.tileTroops[tile];
    const count = this.topo.cellTileCount(c);
    return count > 0 ? this.cellTroops[c] / count : 0;
  }

  /**
   * Read total troops owned by `ownerID` inside `cell` and how many pixels they occupy.
   */
  cellOwnerStats(
    cell: number,
    ownerID: number,
  ): { troops: number; tiles: number } {
    const co = this.cellOwner[cell];
    if (co === ownerID) {
      return {
        troops: this.cellTroops[cell],
        tiles: this.topo.cellTileCount(cell),
      };
    }
    if (co !== MIXED_OWNER) return { troops: 0, tiles: 0 };
    const start = this.topo.cellTileOffset[cell];
    const end = this.topo.cellTileOffset[cell + 1];
    let troops = 0;
    let tiles = 0;
    for (let i = start; i < end; i++) {
      const t = this.topo.cellTiles[i];
      if (this.map.ownerID(t) === ownerID) {
        troops += this.tileTroops[t];
        tiles++;
      }
    }
    return { troops, tiles };
  }

  /**
   * Adjust mass on a single owned pixel (unpacking its cell if needed).
   * Returns actual delta applied (clamped so pixel mass never goes below 0).
   */
  addTileMass(tile: TileRef, ownerID: number, delta: number): number {
    if (delta === 0) return 0;
    const c = this.topo.tileToCell[tile];
    if (c < 0) return 0;
    if (this.cellOwner[c] === ownerID) {
      const before = this.cellTroops[c];
      const next = Math.max(0, before + delta);
      const actual = next - before;
      this.cellTroops[c] = next;
      this.playerMass.set(
        ownerID,
        Math.max(0, (this.playerMass.get(ownerID) ?? 0) + actual),
      );
      this.dirtyView = true;
      return actual;
    }
    if (this.cellOwner[c] !== MIXED_OWNER) return 0;
    const before = this.tileTroops[tile];
    const next = Math.max(0, before + delta);
    const actual = next - before;
    this.tileTroops[tile] = next;
    this.playerMass.set(
      ownerID,
      Math.max(0, (this.playerMass.get(ownerID) ?? 0) + actual),
    );
    this.dirtyView = true;
    return actual;
  }

  /**
   * Adjust mass directly inside a cell for `ownerID` (distributed across owned
   * pixels if mixed). Returns actual delta applied.
   */
  addCellMass(cell: number, ownerID: number, delta: number): number {
    if (delta === 0) return 0;
    if (this.cellOwner[cell] === ownerID) {
      const before = this.cellTroops[cell];
      const next = Math.max(0, before + delta);
      const actual = next - before;
      this.cellTroops[cell] = next;
      this.playerMass.set(
        ownerID,
        Math.max(0, (this.playerMass.get(ownerID) ?? 0) + actual),
      );
      this.dirtyView = true;
      return actual;
    }
    if (this.cellOwner[cell] !== MIXED_OWNER) return 0;
    const start = this.topo.cellTileOffset[cell];
    const end = this.topo.cellTileOffset[cell + 1];
    let total = 0;
    let count = 0;
    for (let i = start; i < end; i++) {
      const t = this.topo.cellTiles[i];
      if (this.map.ownerID(t) === ownerID) {
        total += this.tileTroops[t];
        count++;
      }
    }
    if (!count) return 0;
    let actual = 0;
    if (delta < 0) {
      if (total <= 0) return 0;
      const loss = Math.min(total, -delta);
      const keep = (total - loss) / total;
      for (let i = start; i < end; i++) {
        const t = this.topo.cellTiles[i];
        if (this.map.ownerID(t) === ownerID) {
          this.tileTroops[t] *= keep;
        }
      }
      actual = -loss;
    } else {
      const each = delta / count;
      for (let i = start; i < end; i++) {
        const t = this.topo.cellTiles[i];
        if (this.map.ownerID(t) === ownerID) {
          this.tileTroops[t] += each;
        }
      }
      actual = delta;
    }
    this.playerMass.set(
      ownerID,
      Math.max(0, (this.playerMass.get(ownerID) ?? 0) + actual),
    );
    this.dirtyView = true;
    return actual;
  }

  /**
   * Called right BEFORE `map.setOwnerID(tile, newID)` in `GameImpl.conquer/relinquish`.
   * Retreats any surviving defenders on `tile` into adjacent same-owner 4-neighbors
   * (or eliminates them cleanly if completely surrounded).
   */
  beforeTileOwnerChange(tile: TileRef, oldID: number, newID: number): void {
    if (oldID === newID) return;
    const c = this.topo.tileToCell[tile];
    if (c < 0) return;

    if (this.cellOwner[c] !== MIXED_OWNER) {
      this.unpackCell(c);
    }
    if (oldID > 0) {
      const survivors = this.tileTroops[tile];
      this.tileTroops[tile] = 0;
      if (survivors > 0) {
        const n = this.map.neighbors4(tile, this.nbuf);
        let retreatCount = 0;
        for (let i = 0; i < n; i++) {
          const nb = this.nbuf[i];
          if (this.map.ownerID(nb) === oldID && this.topo.tileToCell[nb] >= 0) {
            retreatCount++;
          }
        }
        if (retreatCount > 0) {
          const share = survivors / retreatCount;
          for (let i = 0; i < n; i++) {
            const nb = this.nbuf[i];
            if (
              this.map.ownerID(nb) === oldID &&
              this.topo.tileToCell[nb] >= 0
            ) {
              const nc = this.topo.tileToCell[nb];
              if (this.cellOwner[nc] === oldID) {
                this.cellTroops[nc] += share;
              } else if (this.cellOwner[nc] === MIXED_OWNER) {
                this.tileTroops[nb] += share;
              }
            }
          }
        } else {
          // Completely encircled with no friendly 4-neighbor: trapped troops perish.
          this.playerMass.set(
            oldID,
            Math.max(0, (this.playerMass.get(oldID) ?? 0) - survivors),
          );
        }
      }
    }
    this.dirtyView = true;
  }

  /**
   * Called right AFTER `map.setOwnerID(tile, newID)` has taken effect.
   */
  afterTileOwnerChange(tile: TileRef, oldID: number, newID: number): void {
    if (oldID === newID) return;
    this.supply.change(tile, oldID, newID);
    const c = this.topo.tileToCell[tile];
    if (c < 0) return;
    if (newID > 0) {
      this.getOrCreateCells(newID).add(c);
    }
    this.repackIfHomogeneous(c, oldID > 0 ? oldID : undefined);
    this.dirtyView = true;
  }

  /**
   * Exact passable pixel crossing count between cell `u` and neighbor `edgeIdx`
   * owned by `ownerID`. O(1) inland; exact <= 8 pixel pair check at mixed borders.
   */
  ownedEdgeWidth(u: number, edgeIdx: number, ownerID: number): number {
    const v = this.topo.edgeTarget[edgeIdx];
    const ou = this.cellOwner[u];
    const ov = this.cellOwner[v];
    if (ou === ownerID && ov === ownerID) {
      return this.topo.edgeWidth[edgeIdx];
    }
    if (
      (ou !== ownerID && ou !== MIXED_OWNER) ||
      (ov !== ownerID && ov !== MIXED_OWNER)
    ) {
      return 0;
    }
    const undir = this.topo.edgeUndir[edgeIdx];
    const pStart = this.topo.pairOffset[undir];
    const pEnd = this.topo.pairOffset[undir + 1];
    const { pairA, pairB } = this.topo;
    let count = 0;
    for (let k = pStart; k < pEnd; k++) {
      if (
        this.map.ownerID(pairA[k]) === ownerID &&
        this.map.ownerID(pairB[k]) === ownerID
      ) {
        count++;
      }
    }
    return count;
  }

  /**
   * Verify exact troop conservation across every cell & pixel.
   * Used in tests & diagnostics to guarantee zero drift.
   */
  computeExactMassByPlayer(): Map<number, number> {
    const totals = new Map<number, number>();
    const { topo, map, cellOwner, cellTroops, tileTroops } = this;
    for (let c = 0; c < topo.numCells; c++) {
      const o = cellOwner[c];
      if (o > 0) {
        totals.set(o, (totals.get(o) ?? 0) + cellTroops[c]);
      } else if (o === MIXED_OWNER) {
        const start = topo.cellTileOffset[c];
        const end = topo.cellTileOffset[c + 1];
        for (let i = start; i < end; i++) {
          const t = topo.cellTiles[i];
          const oid = map.ownerID(t);
          if (oid > 0) {
            totals.set(oid, (totals.get(oid) ?? 0) + tileTroops[t]);
          }
        }
      }
    }
    return totals;
  }

  /**
   * Export density texture (`Uint8Array` matching existing QuickDensityView shader):
   * - 0: unowned / water
   * - 1..127: thinner than player mean (`ratio < 1`)
   * - 128: exact mean (`ratio === 1`)
   * - 129..255: denser than player mean (`ratio > 1`)
   */
  exportDensityView(players: readonly Player[]): Uint8Array {
    const { topo, map, cellOwner, cellTroops, tileTroops } = this;
    const pixels = new Uint8Array(topo.width * topo.height);

    // Precompute mean density per alive player.
    const meanByID = new Float64Array(4096);
    for (const p of players) {
      if (!p.isAlive() || !p.numTilesOwned()) continue;
      const id = p.smallID();
      const mass = this.playerMass.get(id) ?? p.troops();
      meanByID[id] = mass / p.numTilesOwned();
    }

    for (let c = 0; c < topo.numCells; c++) {
      const o = cellOwner[c];
      if (o === 0) continue;
      const start = topo.cellTileOffset[c];
      const end = topo.cellTileOffset[c + 1];
      if (o > 0) {
        const mean = meanByID[o];
        if (mean <= 0) continue;
        const density = cellTroops[c] / (end - start);
        const ratio = density / mean;
        const v = encodeDensityRatio(ratio);
        for (let i = start; i < end; i++) {
          pixels[topo.cellTiles[i]] = v;
        }
      } else {
        for (let i = start; i < end; i++) {
          const t = topo.cellTiles[i];
          const oid = map.ownerID(t);
          if (oid <= 0) continue;
          const mean = meanByID[oid];
          if (mean <= 0) continue;
          pixels[t] = encodeDensityRatio(tileTroops[t] / mean);
        }
      }
    }
    this.dirtyView = false;
    return pixels;
  }
}

export function encodeDensityRatio(ratio: number): number {
  if (!(ratio > 0)) return 1;
  return ratio < 1
    ? Math.max(1, 1 + Math.round(127 * ratio))
    : Math.min(255, 128 + Math.round((127 * (ratio - 1)) / (ratio + 3)));
}
