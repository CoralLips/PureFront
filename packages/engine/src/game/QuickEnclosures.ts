import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import { PlayerType } from "@openfront/engine-api/game/GameTypes";
import { GameUpdateType } from "@openfront/engine-api/game/GameUpdates";
import { landOccupationCost } from "../configuration/EngineConfig";
import type { Attack, Game, Player } from "./Game";

// Per-map scratch only. Never carry a fill or any gameplay state across ticks.
const scratch = new WeakMap<GameMap, EnclosureSearch>();

function searchFor(map: GameMap) {
  let search = scratch.get(map);
  if (!search) {
    search = new EnclosureSearch(map);
    scratch.set(map, search);
  }
  return search;
}

/** Only a step which can sever the open land needs a pocket search. */
export function settleQuickGate(game: Game, player: Player, tile: TileRef) {
  const search = searchFor(game.map());
  if (!search.canSplit(tile, player.smallID())) return false;
  search.check(game, player, [tile]);
  return true;
}

// Normal combat and pocket captures must settle the same way even if
// the last capture ends the game and there is no following tick.
export function settleDefeatedOrders(game: Game, defender: Player) {
  const flow = game.troopFlow;
  for (const attack of defender.outgoingAttacks()) {
    flow?.feedback.end(attack, "cut_off");
    attack.delete();
  }
  for (const attack of defender.incomingAttacks()) {
    // An already ordered withdrawal still pays the usual penalty.
    if (flow && (attack.retreating() || attack.retreated())) continue;
    if (flow) flow.refund(attack, attack.troops());
    else attack.attacker().addTroops(attack.troops());
    attack.delete();
  }
}

/** Recheck just the clicked component. The ring may since have reopened. */
export function retryQuickEnclosure(game: Game, order: Attack, tile: TileRef) {
  searchFor(game.map()).check(game, order.attacker(), [tile], order);
}

/** Inspect a batch of changes when the per-step hook is unavailable. */
export function settleQuickEnclosures(
  game: Game,
  updates: readonly number[],
  start = 0,
) {
  if (updates.length <= start) return;
  const map = game.map();
  const search = searchFor(map);
  // Claiming the interior appends updates to this same buffer. Only a change
  // on the original front can close a ring during this tick.
  const end = updates.length;
  const fronts = new Map<number, TileRef[]>();
  for (let i = start; i < end; i += 2) {
    const tile = updates[i];
    const id = map.ownerID(tile);
    if (!id) continue;
    const front = fronts.get(id);
    if (front) front.push(tile);
    else fronts.set(id, [tile]);
  }
  for (const [id, front] of fronts) {
    const player = game.playerBySmallID(id);
    if (player.isPlayer() && player.isAlive()) {
      search.check(game, player, front);
    }
  }
}

class EnclosureSearch {
  private readonly marks: Uint32Array;
  private readonly queue: Uint32Array;
  private epoch = 0;
  private readonly sides = [0, 0, 0, 0];
  private readonly adjacent = [0, 0, 0, 0];

  constructor(private readonly map: GameMap) {
    const size = map.width() * map.height();
    this.marks = new Uint32Array(size);
    this.queue = new Uint32Array(size);
  }

  // Count the open sides connected around this tile via an open corner.
  // If they remain connected without it, the step cannot seal a pocket.
  // Water and impassable land are open exits, as is the edge of the map.
  canSplit(tile: TileRef, id: number) {
    const { map, sides } = this;
    if (map.neighbors4(tile, sides) !== 4) return true;
    let open = 0;
    let links = 0;
    for (let i = 0; i < 4; i++) {
      const side = sides[i];
      if (map.ownerID(side) === id) continue;
      for (let j = 0; j < open; j++) {
        const other = sides[j];
        if (
          side + other !== 2 * tile &&
          map.ownerID(side + other - tile) !== id
        )
          links++;
      }
      sides[open++] = side;
    }
    return open > links + 1;
  }

  check(game: Game, player: Player, front: TileRef[], retry?: Attack) {
    const { map, marks, sides } = this;
    const id = player.smallID();
    if (this.epoch + front.length * 4 >= 0xffffffff) {
      marks.fill(0);
      this.epoch = 0;
    }
    const previous = this.epoch;
    const defeated: Player[] = [];
    for (const tile of front) {
      if (!retry && map.ownerID(tile) !== id) continue;
      const n = retry ? 1 : map.neighbors4(tile, sides);
      for (let i = 0; i < n; i++) {
        const seed = retry ? tile : sides[i];
        if (
          marks[seed] > previous ||
          map.ownerID(seed) === id ||
          !map.isLand(seed) ||
          map.isImpassable(seed)
        )
          continue;
        // An expanding outer front is almost never a loop. A straight
        // escape in any of the four directions proves there is no ring.
        if (!this.hasWalls(seed, id)) continue;
        const length = this.fill(seed, id, previous);
        if (length) this.capture(game, player, length, retry ?? tile, defeated);
      }
    }
    // One order can seal several pockets. Refund its balance only after
    // charging all the pockets it can afford, even if the first kills its target.
    for (const defender of defeated) settleDefeatedOrders(game, defender);
  }

  private hasWalls(seed: TileRef, id: number): boolean {
    const { map } = this;
    const w = map.width();
    const x = map.x(seed);
    const y = map.y(seed);
    return (
      this.hitsWall(seed, -1, x, id) &&
      this.hitsWall(seed, 1, w - x - 1, id) &&
      this.hitsWall(seed, -w, y, id) &&
      this.hitsWall(seed, w, map.height() - y - 1, id)
    );
  }

  private hitsWall(tile: TileRef, step: number, count: number, id: number) {
    for (let i = 0; i < count; i++) {
      tile += step;
      if (this.map.ownerID(tile) === id) return true;
      if (!this.map.isLand(tile) || this.map.isImpassable(tile)) return false;
    }
    return false;
  }

  // Traverse neutral land and other owners together. A winding one-tile
  // passage, water or map edge is an exit; a diagonal gap is not.
  private fill(seed: TileRef, id: number, previous: number): number {
    const { map, marks, queue, adjacent } = this;
    const epoch = ++this.epoch;
    let tail = 1;
    queue[0] = seed;
    marks[seed] = epoch;
    for (let head = 0; head < tail; head++) {
      if (map.neighbors4(queue[head], adjacent) !== 4) return 0;
      for (let j = 0; j < 4; j++) {
        const next = adjacent[j];
        if (marks[next] === epoch || map.ownerID(next) === id) continue;
        // A previously rejected search for this owner already found an exit.
        if (
          marks[next] > previous ||
          !map.isLand(next) ||
          map.isImpassable(next)
        )
          return 0;
        marks[next] = epoch;
        queue[tail++] = next;
      }
    }
    return tail;
  }

  private capture(
    game: Game,
    player: Player,
    count: number,
    source: TileRef | Attack,
    defeated: Player[],
  ) {
    const losses = new Map<Player, number>();
    const flow = game.troopFlow;
    let cost = 0;
    for (let i = 0; i < count; i++) {
      if (flow) cost += landOccupationCost(this.map.terrainType(this.queue[i]));
      const defender = game.owner(this.queue[i]);
      if (!defender.isPlayer()) continue;
      const lost = losses.get(defender) ?? 0;
      // A neutral closing tile can surround a player still under spawn protection.
      if (lost === 0 && !player.canAttackPlayer(defender)) return;
      losses.set(defender, lost + 1);
    }
    // The reward for cutting the line is speed and bypassing resistance.
    // Never draw on home troops or transfer a pocket the order cannot afford.
    if (flow && !flow.payForEnclosure(player, source, count, cost, this.queue))
      return;
    for (const [defender, lost] of losses) {
      if (lost !== defender.numTilesOwned()) {
        game.troopFlow?.encircle(defender, this.queue, count);
        continue;
      }
      game.conquerPlayer(player, defender);
      defeated.push(defender);
    }
    for (let i = 0; i < count; i++) player.conquer(this.queue[i]);
    // A pocket can contain wilderness and several opponents. Report only
    // tiles actually gained or lost by the human, never the entire attack.
    if (player.type() === PlayerType.Human) {
      game.addUpdate({
        type: GameUpdateType.QuickEnclosure,
        playerID: player.id(),
        tiles: count,
      });
    }
    for (const [defender, lost] of losses) {
      if (defender.type() !== PlayerType.Human) continue;
      game.addUpdate({
        type: GameUpdateType.QuickEnclosure,
        playerID: defender.id(),
        tiles: -lost,
      });
    }
  }
}
