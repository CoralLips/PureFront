import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import type { Player } from "../game/Game";
import type { HoldDirective, PushDirective } from "./FlowDirectives";
import { FlowSupply } from "./FlowSupply";
import type { FlowTopology } from "./FlowTopology";
import { projectRegion, type Projection } from "./FlowTransport";

export const MIXED_OWNER = -1;

export interface Region {
  mass: number; // Free only. Locks live exclusively on the directives.
  tiles: number;
  projection?: Projection;
}

interface Accounts {
  labels?: Readonly<Uint32Array>;
  banks: Map<number, Region>;
  pending: boolean;
}

/**
 * Connected banks hold exact free balances between ownership changes.
 * The hybrid cells/pixels are a checkpoint of FREE troops for QuickLandLinks
 * splits and joins. Never import density shading back into the ledger.
 */
export class FlowField {
  readonly supply: Omit<FlowSupply, "limitBudgets"> = new FlowSupply(this);
  readonly map: GameMap;
  readonly cellOwner: Int16Array;
  readonly cellTroops: Float64Array;
  readonly tileTroops: Float64Array;

  /** Currently mixed cells (at least two distinct owners, including 0). */
  readonly mixedCells = new Set<number>();

  /** Per-player set of cells where this player owns at least one passable pixel. */
  private readonly playerCells = new Map<number, Set<number>>();

  readonly pushes = new Map<number, PushDirective[]>();
  readonly holds = new Map<number, HoldDirective[]>();
  private readonly players = new Map<number, Player>();
  private readonly accounts = new Map<number, Accounts>();
  // A tick may project both before combat and after the batch of flips.
  // Track newly exposed sources locally until the next border snapshot.
  private readonly borders = new Map<number, Set<TileRef>>();

  /** National free subtotal, also the fast path for a single bank. */
  private readonly freeByPlayer = new Map<number, number>();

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

  beginTick(): void {
    this.borders.clear();
  }

  borderSources(player: Player): ReadonlySet<TileRef> {
    const id = player.smallID();
    const cached = this.borders.get(id);
    if (cached) return cached;
    const sources = new Set<TileRef>();
    player.borderTiles().forEach((t) => sources.add(t));
    this.borders.set(id, sources);
    return sources;
  }

  invalidate(id: number): void {
    const accounts = this.accounts.get(id);
    if (accounts) {
      for (const bank of accounts.banks.values()) bank.projection = undefined;
    }
    this.dirtyView = true;
  }

  isViewDirty(): boolean {
    return this.dirtyView;
  }

  cellsOf(smallID: number): ReadonlySet<number> | undefined {
    return this.playerCells.get(smallID);
  }

  private balances(id: number) {
    let current = this.accounts.get(id);
    if (!current) {
      const player = this.players.get(id)!;
      const labels = this.supply.track(player);
      const banks = labels
        ? this.supply.regions(player, labels)
        : new Map([
            [0, { mass: this.freeMass(id), tiles: player.numTilesOwned() }],
          ]);
      current = { labels, banks, pending: false };
      this.accounts.set(id, current);
    }
    return current;
  }

  region(id: number, tile: TileRef): Region {
    const { labels, banks } = this.balances(id);
    return banks.get(labels?.[tile] ?? 0)!;
  }

  freeMass(id: number, tile?: TileRef): number {
    if (tile === undefined) return this.freeByPlayer.get(id) ?? 0;
    return this.map.ownerID(tile) === id ? this.region(id, tile).mass : 0;
  }

  totalMass(id: number): number {
    let mass = this.freeMass(id);
    for (const h of this.holds.get(id) ?? []) mass += h.reserve;
    for (const d of this.pushes.get(id) ?? []) mass += d.budgetRemaining;
    return mass;
  }

  adjustFree(id: number, bank: Region, delta: number) {
    const actual = Math.max(-bank.mass, delta);
    bank.mass += actual;
    bank.projection = undefined;
    this.freeByPlayer.set(id, Math.max(0, this.freeMass(id) + actual));
    this.balances(id).pending = true;
    this.dirtyView = true;
  }

  releasePush(d: PushDirective) {
    const src = d.sourceTile;
    if (src !== undefined && this.map.ownerID(src) === d.ownerID)
      this.adjustFree(
        d.ownerID,
        this.region(d.ownerID, src),
        d.budgetRemaining,
      );
    d.budgetRemaining = 0;
    this.invalidate(d.ownerID);
  }

  releaseHold(h: HoldDirective) {
    if (this.map.ownerID(h.anchorTile) === h.ownerID)
      this.adjustFree(
        h.ownerID,
        this.region(h.ownerID, h.anchorTile),
        h.reserve,
      );
    h.reserve = 0;
    this.invalidate(h.ownerID);
  }

  // Once per batch of flips, checkpoint each bank at its own density.
  // A later cut can then sum the two sides without re-averaging islands.
  private checkpoint(id: number) {
    const current = this.accounts.get(id);
    if (!current) return;
    if (current.pending) {
      const { cellTiles, cellTileOffset } = this.topo;
      const density = (t: TileRef) => {
        const region = current.banks.get(current.labels?.[t] ?? 0)!;
        return region.mass / region.tiles;
      };
      for (const c of this.cellsOf(id) ?? []) {
        const start = cellTileOffset[c],
          end = cellTileOffset[c + 1];
        if (this.cellOwner[c] === id) {
          this.cellTroops[c] = density(cellTiles[start]) * (end - start);
        } else {
          for (let i = start; i < end; i++) {
            const t = cellTiles[i];
            if (this.map.ownerID(t) === id) this.tileTroops[t] = density(t);
          }
        }
      }
    }
    this.accounts.delete(id);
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
    this.freeByPlayer.clear();
    this.syncedLedger.clear();
    this.players.clear();
    this.accounts.clear();
    this.borders.clear();
    this.pushes.clear();
    this.holds.clear();

    const perPlayerTileDensity = new Map<number, number>();
    for (const p of players) {
      if (!p.isAlive() || !p.numTilesOwned()) continue;
      const id = p.smallID();
      this.players.set(id, p);
      const troops = p.troops();
      this.freeByPlayer.set(id, troops);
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

  /** Only the new delta recruits by area. Negative cap attrition affects all states. */
  syncFromPlayerLedger(player: Player): void {
    const id = player.smallID();
    if (!player.isAlive() || !player.numTilesOwned()) {
      this.clearPlayer(id);
      return;
    }
    const ledger = player.troops();
    const prevSynced = this.syncedLedger.get(id);
    if (prevSynced === undefined) {
      this.players.set(id, player);
      this.addNewPlayerMass(player);
      return;
    }
    const delta = ledger - prevSynced;
    if (!delta) return;
    const banks = this.balances(id).banks;
    if (delta > 0) {
      for (const bank of banks.values())
        this.adjustFree(
          id,
          bank,
          (delta * bank.tiles) / player.numTilesOwned(),
        );
    } else {
      const total = this.totalMass(id);
      const keep = total > 0 ? Math.max(0, (total + delta) / total) : 0;
      for (const bank of banks.values())
        this.adjustFree(id, bank, bank.mass * (keep - 1));
      for (const d of this.pushes.get(id) ?? []) d.budgetRemaining *= keep;
      for (const h of this.holds.get(id) ?? []) {
        h.reserve *= keep;
        h.targetReserve *= keep;
      }
    }
    this.syncedLedger.set(id, ledger);
    this.invalidate(id);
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
    const target = Math.max(0, Math.round(this.totalMass(id)));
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
    this.freeByPlayer.set(id, total);
    this.syncedLedger.set(id, total);
    this.dirtyView = true;
  }

  private clearPlayer(id: number): void {
    this.pushes.delete(id);
    this.holds.delete(id);
    this.accounts.delete(id);
    this.players.delete(id);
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
    this.freeByPlayer.set(id, 0);
    this.syncedLedger.delete(id);
  }

  projection(id: number, tile: TileRef): Projection {
    const bank = this.region(id, tile);
    return (bank.projection ??= projectRegion(
      this,
      this.players.get(id)!,
      bank,
    ));
  }

  tileDensity(tile: TileRef): number {
    const id = this.map.ownerID(tile);
    if (!id || !this.players.has(id)) return 0;
    const { base, local } = this.projection(id, tile);
    return base + (local.get(tile) ?? 0);
  }

  /** Prior to the first concentration step the original deployment is still local. */
  deploymentDensity(tile: TileRef): number {
    const c = this.topo.tileToCell[tile];
    if (c < 0) return 0;
    const owner = this.cellOwner[c];
    if (owner === 0) return 0;
    if (owner === MIXED_OWNER) return this.tileTroops[tile];
    const count = this.topo.cellTileCount(c);
    return count > 0 ? this.cellTroops[c] / count : 0;
  }

  /**
   * Adjust mass on a single owned pixel (unpacking its cell if needed).
   * Returns actual delta applied (clamped so pixel mass never goes below 0).
   */
  addTileMass(tile: TileRef, ownerID: number, delta: number): number {
    if (delta === 0 || this.map.ownerID(tile) !== ownerID) return 0;
    this.checkpoint(ownerID);
    const c = this.topo.tileToCell[tile];
    if (c < 0) return 0;
    if (this.cellOwner[c] === ownerID) {
      const before = this.cellTroops[c];
      const next = Math.max(0, before + delta);
      const actual = next - before;
      this.cellTroops[c] = next;
      this.freeByPlayer.set(
        ownerID,
        Math.max(0, (this.freeByPlayer.get(ownerID) ?? 0) + actual),
      );
      this.dirtyView = true;
      return actual;
    }
    if (this.cellOwner[c] !== MIXED_OWNER) return 0;
    const before = this.tileTroops[tile];
    const next = Math.max(0, before + delta);
    const actual = next - before;
    this.tileTroops[tile] = next;
    this.freeByPlayer.set(
      ownerID,
      Math.max(0, (this.freeByPlayer.get(ownerID) ?? 0) + actual),
    );
    this.dirtyView = true;
    return actual;
  }

  /**
   * Called right BEFORE `map.setOwnerID(tile, newID)` in `GameImpl.conquer/relinquish`.
   * Retreats any surviving defenders on `tile` into adjacent same-owner 4-neighbors
   * (or eliminates them cleanly if completely surrounded).
   */
  beforeTileOwnerChange(tile: TileRef, oldID: number, newID: number): number {
    if (oldID === newID) return 0;
    const c = this.topo.tileToCell[tile];
    if (c < 0) return 0;

    let trapped = 0;
    this.checkpoint(oldID);
    this.checkpoint(newID);
    if (this.cellOwner[c] !== MIXED_OWNER) {
      this.unpackCell(c);
    }
    if (oldID > 0) {
      // A lost guard/rally pixel retreats with its exact weighted share via the
      // same friendly edges as free troops. Never compress into one dot.
      for (const h of this.holds.get(oldID) ?? []) {
        const w = h.weights.get(tile);
        if (w === undefined) continue;
        const frac = h.weightSum > 0 ? w / h.weightSum : 0;
        const released = h.reserve * frac;
        h.reserve -= released;
        h.targetReserve = Math.max(0, h.targetReserve - h.targetReserve * frac);
        this.tileTroops[tile] += released;
        this.freeByPlayer.set(oldID, this.freeMass(oldID) + released);
      }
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
          trapped = survivors;
          this.freeByPlayer.set(
            oldID,
            Math.max(0, (this.freeByPlayer.get(oldID) ?? 0) - survivors),
          );
        }
      }
    }
    this.dirtyView = true;
    return trapped;
  }

  /**
   * Called right AFTER `map.setOwnerID(tile, newID)` has taken effect.
   */
  afterTileOwnerChange(tile: TileRef, oldID: number, newID: number) {
    if (oldID === newID) return undefined;
    this.borders.get(newID)?.add(tile);
    const previous = this.borders.get(oldID);
    if (previous) {
      previous.delete(tile);
      const count = this.map.neighbors4(tile, this.nbuf);
      for (let i = 0; i < count; i++) {
        const t = this.nbuf[i];
        if (this.map.ownerID(t) === oldID) previous.add(t);
      }
    }
    const landChange = this.supply.change(tile, oldID, newID);
    const c = this.topo.tileToCell[tile];
    if (c < 0) return landChange;
    if (newID > 0) {
      this.getOrCreateCells(newID).add(c);
    }
    this.repackIfHomogeneous(c, oldID > 0 ? oldID : undefined);
    this.dirtyView = true;
    return landChange;
  }

  /** Independent integration of the projected density, including every lock once. */
  computeExactMassByPlayer(): Map<number, number> {
    const totals = new Map<number, number>();
    for (const [id, p] of this.players) {
      let sum = 0;
      p.tiles().forEach((t) => {
        sum += this.tileDensity(t);
      });
      totals.set(id, sum);
    }
    return totals;
  }

  exportDensityView(
    players: readonly Player[],
    viewer?: Player | null,
  ): Uint8Array {
    const pixels = new Uint8Array(this.topo.width * this.topo.height);
    let viewerStrength = 0;
    let viewerTotalMass = 0;
    const viewerID =
      viewer && viewer.isAlive() && viewer.numTilesOwned() > 0
        ? viewer.smallID()
        : 0;
    if (viewerID > 0 && viewer) {
      const vTiles = viewer.numTilesOwned();
      const vWidth = Math.max(8, 1.4 * Math.sqrt(vTiles));
      viewerTotalMass = this.totalMass(viewerID);
      viewerStrength = viewerTotalMass / vWidth;
    }

    let bankCodes = new Uint8Array(64);
    let bankRelScale = new Float32Array(64);
    for (const p of players) {
      if (!p.isAlive() || !p.numTilesOwned()) continue;
      const id = p.smallID();
      const mean = this.totalMass(id) / p.numTilesOwned();
      if (mean <= 0) continue;
      const isEnemy =
        viewerID > 0 &&
        id !== viewerID &&
        viewerStrength > 0 &&
        viewerTotalMass > 0;
      const { labels, banks } = this.balances(id);
      for (const [key, bank] of banks) {
        if (key >= bankCodes.length) {
          let nextLen = bankCodes.length;
          while (nextLen <= key) nextLen *= 2;
          const nextCodes = new Uint8Array(nextLen);
          nextCodes.set(bankCodes);
          bankCodes = nextCodes;
          const nextRel = new Float32Array(nextLen);
          nextRel.set(bankRelScale);
          bankRelScale = nextRel;
        }
        bank.projection ??= projectRegion(this, p, bank);
        let rel = 1;
        if (isEnemy && bank.tiles > 0) {
          const bankMass =
            bank.mass +
            bank.projection.holds.reduce((s, h) => s + h.reserve, 0);
          const bankStrength =
            bankMass / Math.max(8, 1.4 * Math.sqrt(bank.tiles));
          const ratioVsViewer = bankStrength / viewerStrength;
          const massVsViewer = bankMass / viewerTotalMass;
          if (ratioVsViewer < 0.56 && massVsViewer < 0.58) {
            // Genuinely weak relative to the viewer on BOTH front density and
            // total bank army (cut-off pockets, depleted or much smaller foes).
            const weakSignal = Math.max(ratioVsViewer, massVsViewer);
            rel = Math.max(0.22, weakSignal / 0.85);
          } else if (ratioVsViewer > 1.85 && massVsViewer > 1.35) {
            // Overwhelmingly stronger rival bank reads as fortified iron wall.
            rel = Math.min(2.2, 1 + (ratioVsViewer - 1.85) * 0.55);
          }
        }
        bankRelScale[key] = rel;
        const rawBase = bank.projection.base / mean;
        const effectiveBase = isEnemy
          ? rel < 1
            ? Math.min(rawBase, rel)
            : Math.max(rawBase, rel)
          : rawBase;
        bankCodes[key] = encodeDensityRatio(effectiveBase);
      }
      const ownedTiles = p.tiles();
      if (labels) {
        for (const t of ownedTiles) {
          pixels[t] = bankCodes[labels[t]];
        }
      } else {
        const base = bankCodes[0];
        for (const t of ownedTiles) {
          pixels[t] = base;
        }
      }
      for (const [key, bank] of banks) {
        const { base, local } = bank.projection!;
        const rel = bankRelScale[key] ?? 1;
        for (const [t, extra] of local) {
          const raw = (base + extra) / mean;
          let effective = raw;
          if (isEnemy) {
            if (raw > 1.15) {
              // Preserve local fortified stronghold contrast even on a smaller rival.
              effective = rel > 1 ? Math.max(raw, rel) : raw;
            } else if (rel < 1) {
              effective = Math.min(raw, rel);
            } else if (rel > 1) {
              effective = Math.max(raw, rel);
            }
          }
          pixels[t] = encodeDensityRatio(effective);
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
