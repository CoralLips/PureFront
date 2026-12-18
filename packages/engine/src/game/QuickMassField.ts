import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import type { Game, Player } from "./Game";
import type { GuardField } from "./GuardField";
import type { QuickLandTraversal } from "./QuickLandTraversal";
import type { Front } from "./QuickTroopFlowSchema";

// A field is only an allocation of the existing home army. Attacks have
// already been paid for by Player.removeTroops and are kept separate.
export class QuickMassField {
  private readonly map: GameMap;
  readonly mass: Float64Array;
  readonly stationed = new Map<Player, number>();
  // A wave can win hundreds of cells before a tick ends. Allocate their
  // garrisons together, before anyone consults that army again.
  private readonly newLand = new Map<Player, Set<TileRef>>();

  constructor(
    private readonly game: Game,
    private readonly land: QuickLandTraversal,
    private readonly changed: () => void,
  ) {
    this.map = land.map;
    const size = this.map.width() * this.map.height();
    this.mass = new Float64Array(size);
  }

  settleAll() {
    for (const player of this.newLand.keys()) this.settleNewLand(player);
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
    if (previous > total) {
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

  // What is actually stationed here, in the same units as Player.troops().
  // Omit the unchanged army on the hot path. An attacker's own focus never
  // enters the defender's calculation.
  defenseAt(player: Player, tile: TileRef): number | undefined {
    return this.stationed.has(player) ? this.density(player, tile) : undefined;
  }

  // Sample isolated armies at the start of this order's tick. Never flood
  // the country for every captured cell. A connected front takes the normal
  // fast path, using live totals and the actual density of each contact.
  detachedDefense(player: Player) {
    this.settleNewLand(player);
    const labels = this.land.links.islandLabels(player);
    if (!labels) return;
    const regions = new Map<number, { troops: number; numTiles: number }>();
    player.tiles().forEach((t) => {
      const id = labels[t];
      let region = regions.get(id);
      if (!region) regions.set(id, (region = { troops: 0, numTiles: 0 }));
      region.troops += this.density(player, t);
      region.numTiles++;
    });
    return (tile: TileRef) => regions.get(labels[tile]);
  }

  // Uncommitted recruits are distributed uniformly until the next order.
  density(player: Player, tile: TileRef): number {
    this.settleNewLand(player);
    const count = player.numTilesOwned();
    if (!count || this.map.ownerID(tile) !== player.smallID()) return 0;
    const recorded = this.stationed.get(player);
    if (recorded === undefined) return player.troops() / count;
    if (player.troops() < recorded)
      return (this.mass[tile] * player.troops()) / recorded;
    return Math.max(0, this.mass[tile] + (player.troops() - recorded) / count);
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
    this.stationed.set(
      player,
      Math.max(0, this.stationed.get(player)! - trapped),
    );
    this.changed();
  }

  // A captured tile must not leave its garrison on the map for a second attack.
  lost(player: Player, tile: TileRef, deaths: number, garrison?: number) {
    if (!this.stationed.has(player)) return;
    const total = this.stationed.get(player)!;
    const remaining = Math.max(0, this.mass[tile] - deaths);
    this.stationed.set(player, Math.max(0, total - this.mass[tile]));
    this.mass[tile] = 0;
    if (remaining <= 0 && (garrison ?? 0) <= deaths) return;
    const id = player.smallID();
    const n = this.map.neighbors4(tile, this.land.sides);
    let count = 0;
    for (let i = 0; i < n; i++)
      if (this.map.ownerID(this.land.sides[i]) === id) count++;
    if (!count) {
      // No land retreat from the last cell of a severed army. Charge only
      // the survivors of combat, never a second loss on an ownership edit.
      if (garrison !== undefined && garrison > deaths)
        player.removeTroops(Math.round(garrison) - deaths);
      return;
    }
    for (let i = 0; i < n; i++) {
      const t = this.land.sides[i];
      if (this.map.ownerID(t) === id) this.mass[t] += remaining / count;
    }
    this.stationed.set(player, (this.stationed.get(player) ?? 0) + remaining);
  }

  changeOwner(
    tile: TileRef,
    oldID: number,
    owner: ReturnType<Game["playerBySmallID"]> | null,
  ) {
    if (oldID && (this.mass[tile] > 0 || this.newLand.size)) {
      const prev = this.game.playerBySmallID(oldID);
      if (prev.isPlayer()) {
        this.newLand.get(prev)?.delete(tile);
        if (this.mass[tile] > 0) this.lost(prev, tile, 0);
      }
    }
    this.mass[tile] = 0;
    if (!owner?.isPlayer() || !this.stationed.has(owner)) return;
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
    this.settleNewLand(player);
    const count = this.land.flood(player.smallID(), origin);
    if (!count) return { troops: 0, availableTroops: 0 };
    let availableTroops = total;
    let launch: Front["launch"];
    if (count !== player.numTilesOwned() || this.stationed.has(player)) {
      this.sync(player);
      const { mass } = this;
      const order = this.land.order;
      let available = 0;
      for (let i = 0; i < count; i++) available += mass[order[i]];
      availableTroops = Math.min(total, Math.floor(available + 1e-6));
      troops = Math.min(troops, availableTroops);
      if (!(troops > 0)) return { troops: 0, availableTroops };
      if (guard && mass[origin] > available / count) {
        launch = guard.prepared(origin);
        if (launch) launch.share *= 1 - available / (count * mass[origin]);
      }
      const retained = Math.max(0, 1 - troops / available);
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
    this.settleNewLand(owner);
    // A route refresh can move both the active tip and the queue source.
    // Try the immutable home shore first. Older saves only have the queue.
    let count = this.land.flood(owner.smallID(), front.origin);
    const home = front.deploymentOrigin ?? fallback;
    if (!count && home != null) count = this.land.flood(owner.smallID(), home);
    if (!count) return 0;
    const distributed =
      count !== owner.numTilesOwned() || this.stationed.has(owner);
    if (distributed) this.sync(owner);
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
