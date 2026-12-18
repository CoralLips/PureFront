import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import type { Game, Player } from "./Game";
import type { GuardField } from "./GuardField";
import type { LandSplit } from "./QuickLandLinks";
import type { QuickLandTraversal } from "./QuickLandTraversal";
import {
  balanceRegions,
  syncRegionStocks,
  splitReserve,
  type Region,
} from "./QuickRegionMass";
import { MAX_LOCAL_DENSITY_RATIO } from "./QuickReserveLimits";
import type { Front } from "./QuickTroopFlowSchema";

// A field is only an allocation of the existing home army. Attacks have
// already been paid for by Player.removeTroops and are kept separate.
export class QuickMassField {
  private readonly map: GameMap;
  readonly mass: Float64Array;
  readonly stationed = new Map<Player, number>();
  // A wave can win hundreds of cells before a tick ends. Allocate their
  // garrisons together, before anyone consults that army again.
  readonly newLand = new Map<Player, Set<TileRef>>();

  constructor(
    private readonly game: Game,
    private readonly land: QuickLandTraversal,
    private readonly changed: () => void,
  ) {
    this.map = land.map;
    const size = this.map.width() * this.map.height();
    this.mass = new Float64Array(size);
  }

  // Call only once the map and both tile sets agree about ownership.
  // A uniform army becomes a real map of garrisons at the first split,
  // before a neighbouring wave can gain land or draw another reserve.
  separate(player: Player) {
    if (
      !this.stationed.has(player) &&
      player.numTilesOwned() > 1 &&
      this.land.links.hasIslands(player)
    ) {
      this.sync(player);
      this.changed();
    }
  }

  #initialized = false;
  readonly #changedLand = new Set<Player>();

  // One synchronous advance can capture thousands of cells. Its component
  // totals follow actual debits and splits, without indexing the whole
  // defending player for each small pocket the order seals.
  #battle?: { player: Player; regions: Map<number, Region> };

  afterCut(player: Player, split: LandSplit) {
    const battle = this.#battle?.player === player ? this.#battle : undefined;
    if (!this.stationed.has(player)) {
      this.separate(player);
      if (battle) battle.regions = this.readRegions(player)!;
      return;
    }
    this.settleNewLand(player);
    const regions = battle?.regions;
    if (regions && !regions.size)
      regions.set(split.retained, {
        troops: player.troops(),
        numTiles: player.numTilesOwned(),
      });
    splitReserve(this.mass, split, regions);
  }

  settleAll() {
    this.#battle = undefined;
    // Spawned islands and older saves may predate the field. The map is
    // restored after the player data, so indexing must wait until this tick.
    if (!this.#initialized) {
      this.#initialized = true;
      for (const player of this.game.players()) {
        this.separate(player);
        if (this.stationed.has(player)) this.#changedLand.add(player);
      }
    }
    for (const player of this.newLand.keys()) this.settleNewLand(player);
    for (const player of this.#changedLand) {
      const recorded = this.stationed.get(player);
      if (recorded === undefined || !player.numTilesOwned()) continue;
      // Do not consume pending recruits just because a save was restored.
      // The guard's next prepare() must see the same change in stock.
      balanceRegions(player, recorded, this.land, this.mass);
      this.changed();
    }
    this.#changedLand.clear();
    for (const [player, recorded] of this.stationed) {
      if (player.troops() !== recorded && this.land.links.hasIslands(player))
        this.sync(player);
    }
  }

  // Before any manoeuvre the implicit uniform garrison is exactly the stock
  // model. Materialize it only when a force is split or moved. Newly recruited
  // troops are raised locally, apportioned by land, including isolated land.
  sync(player: Player) {
    this.settleNewLand(player);
    const total = player.troops();
    const previous = this.stationed.get(player) ?? 0;
    const count = player.numTilesOwned();
    if (!count || (total === previous && this.stationed.has(player))) return;
    const { mass } = this;
    if (this.land.links.hasIslands(player)) {
      syncRegionStocks(player, this.land, mass, total - previous);
    } else if (previous > total) {
      const factor = total / previous;
      player.tiles().forEach((t) => {
        mass[t] *= factor;
      });
    } else {
      const recruitment = (total - previous) / count;
      player.tiles().forEach((t) => {
        mass[t] += recruitment;
      });
    }
    this.stationed.set(player, total);
  }

  // Recruits earned on the previous footprint belong to those cells.
  // Pay them out before the first gain or loss changes the denominator.
  beforeChange(player: Player) {
    this.land.links.hasIslands(player);
    const recorded = this.stationed.get(player);
    if (recorded !== undefined && recorded !== player.troops())
      this.sync(player);
  }

  // What is actually stationed here, in the same units as Player.troops().
  // Omit the unchanged army on the hot path. An attacker's own focus never
  // enters the defender's calculation.
  defenseAt(
    player: Player,
    tile: TileRef,
    region?: Region,
  ): number | undefined {
    if (!this.stationed.has(player)) return;
    const local = this.density(player, tile);
    // Survivors falling back in this very tick are redistributed at its
    // end. They cannot fight above the cap in the meantime.
    if (!region && this.land.links.hasIslands(player)) return local;
    const mean = region
      ? region.troops / region.numTiles
      : player.troops() / player.numTilesOwned();
    return Math.min(local, mean * MAX_LOCAL_DENSITY_RATIO);
  }

  detachedDefense(player: Player) {
    this.separate(player);
    if (this.stationed.has(player)) this.sync(player);
    const links = this.land.links;
    // Reseeding the same advance may ask for a second lookup. Keep both
    // lookups on the same regional debits until the end of this step.
    const battle =
      this.#battle?.player === player
        ? this.#battle
        : { player, regions: new Map<number, Region>() };
    battle.regions = this.readRegions(player) ?? new Map<number, Region>();
    this.#battle = battle;
    return (tile: TileRef) => battle.regions.get(links.label(tile));
  }

  private readRegions(player: Player) {
    const labels = this.land.links.islandLabels(player);
    if (!labels) return;
    const regions = new Map<number, Region>();
    player.tiles().forEach((t) => {
      const id = labels[t];
      let region = regions.get(id);
      if (!region) regions.set(id, (region = { troops: 0, numTiles: 0 }));
      region.troops += this.mass[t];
      region.numTiles++;
    });
    for (const region of regions.values())
      region.troops = Math.round(region.troops);
    return regions;
  }

  regionAt(player: Player) {
    const regions = this.readRegions(player);
    if (regions)
      return (tile: TileRef) => regions.get(this.land.links.label(tile));
  }

  // View readers never settle a gain or alter the ledger. Recruits on
  // detached land are materialized by the simulation at both tick boundaries.
  densityRatio(player: Player) {
    const lookup = this.regionAt(player);
    const total = player.troops();
    const count = player.numTilesOwned();
    const recorded = this.stationed.get(player) ?? 0;
    const scale = count / Math.max(1, total, recorded);
    const raised = Math.max(0, total - recorded) / Math.max(1, total);
    return (tile: TileRef) => {
      if (!total) return 0;
      const r = lookup?.(tile);
      if (!r) return Math.max(0, this.mass[tile] * scale + raised);
      return r.troops ? (this.mass[tile] * r.numTiles) / r.troops : 0;
    };
  }

  density(player: Player, tile: TileRef): number {
    this.settleNewLand(player);
    const count = player.numTilesOwned();
    if (!count || this.map.ownerID(tile) !== player.smallID()) return 0;
    const recorded = this.stationed.get(player);
    const total = player.troops();
    if (recorded === undefined) return total / count;
    if (recorded === total) return this.mass[tile];
    if (this.land.links.hasIslands(player)) {
      this.sync(player);
      return this.mass[tile];
    }
    if (total < recorded) return (this.mass[tile] * total) / recorded;
    return Math.max(0, this.mass[tile] + (total - recorded) / count);
  }

  // Settle an enclosed pocket as one loss. Rounding per tile would leak
  // the remainders across the ring when the last square changes hands.
  encircle(player: Player, tiles: Uint32Array, count: number) {
    this.sync(player);
    let trapped = 0;
    for (let i = 0; i < count; i++) {
      const t = tiles[i];
      if (this.map.ownerID(t) !== player.smallID()) continue;
      trapped += this.mass[t];
      this.mass[t] = 0;
    }
    player.removeTroops(Math.round(trapped));
    this.stationed.set(player, player.troops());
    this.changed();
  }

  // A captured tile must not leave its garrison on the map for a second attack.
  lost(player: Player, tile: TileRef, deaths: number) {
    if (!this.stationed.has(player)) return;
    const total = this.stationed.get(player)!;
    const remaining = Math.max(0, this.mass[tile] - deaths);
    // The player ledger is integer-valued. Subtract the actual loss once.
    // Subtracting and then adding a fractional garrison instead would
    // spread rounding errors to a different shore on the next sync.
    this.stationed.set(player, Math.max(0, total - deaths));
    this.mass[tile] = 0;
    const region =
      this.#battle?.player === player
        ? this.#battle.regions.get(this.land.links.label(tile))
        : undefined;
    if (region) region.troops -= deaths;
    if (remaining <= 0) return;
    const id = player.smallID();
    const n = this.map.neighbors4(tile, this.land.sides);
    let count = 0;
    for (let i = 0; i < n; i++)
      if (this.map.ownerID(this.land.sides[i]) === id) count++;
    if (!count) {
      // No land retreat from the last cell of a severed army. Charge only
      // the survivors of combat, never a second loss on an ownership edit.
      if (remaining > 0) {
        player.removeTroops(Math.round(remaining));
        this.stationed.set(player, player.troops());
      }
      return;
    }
    for (let i = 0; i < n; i++) {
      const t = this.land.sides[i];
      if (this.map.ownerID(t) === id) this.mass[t] += remaining / count;
    }
  }

  changeOwner(
    tile: TileRef,
    prev: Player | undefined,
    oldLabel: number,
    owner?: Player,
  ) {
    if (prev && this.stationed.has(prev)) {
      this.#changedLand.add(prev);
      this.newLand.get(prev)?.delete(tile);
      if (this.mass[tile] > 0) this.lost(prev, tile, 0);
      const regions =
        this.#battle?.player === prev ? this.#battle.regions : undefined;
      const region = regions?.get(oldLabel);
      if (region && --region.numTiles === 0) regions!.delete(oldLabel);
    }
    this.mass[tile] = 0;
    if (!owner || !this.stationed.has(owner)) return;
    this.#changedLand.add(owner);
    let gained = this.newLand.get(owner);
    if (!gained) this.newLand.set(owner, (gained = new Set()));
    gained.add(tile);
  }

  // Nearby tiles must not repeatedly halve one another down to zero.
  // Each new tile takes one share of its connected army. Existing relative
  // densities are preserved, including the exposed flank behind a rally.
  settleNewLand(player: Player) {
    const gained = this.newLand.get(player);
    if (!gained) return;
    this.newLand.delete(player);
    const tiles = player.tiles();
    if (!gained.size || !tiles.size) return;
    const { mass } = this;
    const labels = this.land.links.islandLabels(player);
    if (!labels) {
      const keep = 1 - gained.size / tiles.size;
      const share = this.stationed.get(player)! / tiles.size;
      tiles.forEach((t) => {
        mass[t] *= keep;
      });
      for (const t of gained) mass[t] = share;
    } else {
      const groups = new Map<
        number,
        { total: number; count: number; added: number }
      >();
      for (const t of gained) {
        let group = groups.get(labels[t]);
        if (!group)
          groups.set(labels[t], (group = { total: 0, count: 0, added: 0 }));
        group.added++;
      }
      tiles.forEach((t) => {
        const group = groups.get(labels[t]);
        if (!group) return;
        group.total += mass[t];
        group.count++;
      });
      tiles.forEach((t) => {
        const group = groups.get(labels[t]);
        if (group) mass[t] *= 1 - group.added / group.count;
      });
      for (const t of gained) {
        const group = groups.get(labels[t])!;
        mass[t] = group.total / group.count;
      }
    }
    this.changed();
  }

  // Every order draws from the whole connected reserve in proportion.
  // A painted position contributes only the share actually ready here.
  dispatch(
    player: Player,
    requested: number,
    origin: TileRef,
    strength: number,
    width: number,
    aim?: TileRef,
    guard?: Pick<GuardField, "prepared">,
  ) {
    const total = player.troops();
    if (!total) return { troops: 0, availableTroops: 0 };
    let troops = Math.min(total, Math.floor(requested));
    this.separate(player);
    if (this.stationed.has(player)) this.sync(player);
    const count = this.land.flood(player.smallID(), origin);
    if (!count) return { troops: 0, availableTroops: 0 };
    let availableTroops = total;
    let launch: Front["launch"];
    if (count !== player.numTilesOwned() || this.stationed.has(player)) {
      const { mass } = this;
      const order = this.land.order;
      let available = 0;
      for (let i = 0; i < count; i++) available += mass[order[i]];
      availableTroops = Math.min(total, Math.round(available));
      troops = Math.min(troops, availableTroops);
      if (!(troops > 0)) return { troops: 0, availableTroops };
      if (guard && mass[origin] > available / count) {
        launch = guard.prepared(origin);
        if (launch) launch.share *= 1 - available / (count * mass[origin]);
      }
      const retained = troops === availableTroops ? 0 : 1 - troops / available;
      for (let i = 0; i < count; i++) mass[order[i]] *= retained;
      this.stationed.set(player, total - troops);
      this.changed();
    }
    if (!(troops > 0)) return { troops: 0, availableTroops };
    troops = player.removeTroops(troops);
    const front: Front = {
      ...(launch && { launch }),
      ...(aim !== undefined && { aim }),
      // Only point orders can reset their route and overwrite the queue
      // source. Other orders already retain their original deployment.
      ...(strength === 100 && { deploymentOrigin: origin }),
      origin,
      strength,
      width: Math.max(
        5,
        Math.min(width, Math.sqrt(player.numTilesOwned()) * 0.4),
      ),
      age: 0,
    };
    return { troops, front, availableTroops };
  }

  refund(
    owner: Player,
    amount: number,
    front?: Front,
    fallback?: TileRef | null,
  ) {
    const before = owner.troops();
    if (!front) {
      owner.addTroops(amount);
      return owner.troops() - before;
    }
    if (this.stationed.has(owner)) this.sync(owner);
    // A route refresh can move both the active tip and the queue source.
    // Try the immutable home shore first. Older saves only have the queue.
    let count = this.land.flood(owner.smallID(), front.origin);
    const home = front.deploymentOrigin ?? fallback;
    if (!count && home !== null && home !== undefined)
      count = this.land.flood(owner.smallID(), home);
    if (!count) return 0;
    const distributed =
      count !== owner.numTilesOwned() || this.stationed.has(owner);
    owner.addTroops(amount);
    const returned = owner.troops() - before;
    if (distributed) {
      const rate = returned / count;
      for (let i = 0; i < count; i++) this.mass[this.land.order[i]] += rate;
      this.stationed.set(owner, owner.troops());
      this.changed();
    }
    return returned;
  }
}
