import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import { PlayerType, TerrainType } from "@openfront/engine-api/game/GameTypes";
import {
  GameUpdateType,
  type QuickEnclosureShortfallUpdate,
  type QuickOccupationUpdate,
} from "@openfront/engine-api/game/GameUpdates";
import type { GuardPaint } from "@openfront/engine-api/game/QuickGuard";
import {
  zPlayerRef,
  zRef,
  zTile,
} from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import { landOccupationCost } from "../configuration/EngineConfig";
import {
  paceSchema,
  QuickAttackPace,
} from "../execution/utils/QuickAttackPace";
import type {
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";
import type { Attack, Game, Player } from "./Game";
import { GuardField, guardState } from "./GuardField";
import { QuickLandLinks, wildernessPath } from "./QuickLandLinks";

// Normal speed is ten ticks/second. Gathering starts immediately, the
// initial concentration lasts a few seconds, then relaxes without input.
const HOLD_TICKS = 40;
const RELEASE_TICKS = 60;
const FOCUS_RETURN_PER_TICK = 5;

function remainingWave(ticks: number) {
  const t = ticks / RELEASE_TICKS;
  return t * t * (3 - 2 * t);
}

const rallySchema = z.object({
  tile: zTile(),
  strength: z.number(),
  share: z.number(),
  age: z.number(),
  reach: z.number(),
  gathered: z.boolean(),
  radius: z.number(),
  speed: z.number(),
});
const frontSchema = z.object({
  // Fraction of this order drawn from a prepared position, not extra troops.
  launch: z
    .object({ tile: zTile(), radius: z.number(), share: z.number() })
    .optional(),
  aim: zTile().optional(),
  origin: zTile(),
  strength: z.number(),
  width: z.number(),
  age: z.number(),
  openings: z.array(zTile()).optional(),
});
const fieldSchema = z.custom<Float64Array>((v) => v instanceof Float64Array);
export const QuickTroopFlowSchema = z.object({
  mass: fieldSchema,
  strength: z.number().optional(),
  stationed: z.array(z.tuple([zPlayerRef(), z.number()])),
  rallies: z.array(z.tuple([zPlayerRef(), rallySchema])),
  guards: z.array(z.tuple([zPlayerRef(), guardState])).optional(),
  fronts: z.array(z.tuple([zRef(), frontSchema])),
  paces: z.array(paceSchema).optional(),
});

type FlowState = z.infer<typeof QuickTroopFlowSchema>;
type Rally = z.infer<typeof rallySchema>;
type Front = z.infer<typeof frontSchema>;

function copyFront(front: Front): Front {
  return front.openings
    ? { ...front, openings: front.openings.slice() }
    : { ...front };
}

// A field is only an allocation of the existing home army. Attacks have
// already been paid for by Player.removeTroops and are kept separate.
export class QuickTroopFlow {
  private readonly map: GameMap;
  private readonly mass: Float64Array;
  private readonly stationed = new Map<Player, number>();
  // A wave can win hundreds of cells before a tick ends. Allocate their
  // garrisons together, before anyone consults that army again.
  private readonly newLand = new Map<Player, Set<TileRef>>();
  private readonly rallies = new Map<Rally, Player>();
  private readonly guards = new Map<Player, GuardField>();
  // A rally already discovers its connected land on the first click. Keep
  // that traversal while the owner's land is unchanged. Never serialize it.
  private readonly routes = new WeakMap<
    Rally,
    {
      version: number;
      origin: TileRef;
      tiles: Uint32Array;
      distance: Float32Array;
      reached: number;
    }
  >();
  private readonly fronts = new Map<Attack, Front>();
  private readonly paces = new Map<number, QuickAttackPace[]>();
  // Cleared at the tick boundary. Overlapping orders cannot use a tile
  // just reached by another wilderness order as a fresh launch site.
  readonly wildernessDepth = new Map<TileRef, number>();
  // Only used between a conquest and enclosure settlement in the same tick.
  private readonly advances = new Map<TileRef, Attack>();
  private readonly gaps = new Map<TileRef, QuickEnclosureShortfallUpdate>();
  private occupation?: QuickOccupationUpdate;
  readonly #links: QuickLandLinks;
  readonly #sides = [0, 0, 0, 0];
  readonly #order: Uint32Array;
  readonly #distance: Float32Array;
  readonly #marks: Uint32Array;
  #stamp = 0;
  #dirty = false;

  constructor(private readonly game: Game) {
    this.map = game.map();
    const size = this.map.width() * this.map.height();
    this.mass = new Float64Array(size);
    this.#order = new Uint32Array(size);
    this.#links = new QuickLandLinks(this.map, this.#order);
    this.#distance = new Float32Array(size);
    this.#marks = new Uint32Array(size);
  }

  // Use cardinal land paths, not straight-line circles. A one-cell bridge
  // taken between ticks stops a march on that very tick.
  private flood(id: number, from: TileRef, limit = Infinity) {
    const { map } = this;
    const marks = this.#marks,
      order = this.#order,
      distance = this.#distance,
      sides = this.#sides;
    if (++this.#stamp === 0xffffffff) {
      marks.fill(0);
      this.#stamp = 1;
    }
    if (map.ownerID(from) !== id || !map.isLand(from)) return 0;
    const stamp = this.#stamp;
    let tail = 1;
    order[0] = from;
    marks[from] = stamp;
    distance[from] = 0;
    for (let head = 0; head < tail; head++) {
      const tile = order[head];
      const d = distance[tile] + 1;
      if (d > limit) break;
      const n = map.neighbors4(tile, sides);
      for (let j = 0; j < n; j++) {
        const next = sides[j];
        if (
          marks[next] === stamp ||
          map.ownerID(next) !== id ||
          !map.isLand(next)
        )
          continue;
        marks[next] = stamp;
        distance[next] = d;
        order[tail++] = next;
      }
    }
    return tail;
  }

  // Before any manoeuvre the implicit uniform garrison is exactly the stock
  // model. Materialize it only when a force is split or moved. Newly recruited
  // troops are raised locally, apportioned by land, including isolated land.
  private sync(player: Player) {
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

  paint(
    player: Player,
    tile: TileRef,
    troops: number,
    strength: number,
    phase: GuardPaint | "pulse",
  ) {
    if (
      !player.isAlive() ||
      !(player.troops() > 0) ||
      !(troops > 0) ||
      this.map.ownerID(tile) !== player.smallID()
    )
      return;
    this.sync(player);
    let field = this.guards.get(player);
    if (!field) {
      this.guards.set(player, (field = new GuardField(this.map)));
      for (const [rally, owner] of this.rallies)
        if (owner === player) this.rallies.delete(rally);
    }
    field.paint(
      player,
      tile,
      Math.min(1, troops / player.troops()),
      strength / 100,
      phase,
      (id, center, radius, visit) => {
        const count = this.flood(id, center, Math.ceil(radius * Math.SQRT2));
        for (let i = 0; i < count; i++) visit(this.#order[i]);
      },
    );
    field.distribute(player, this.mass, this.#links);
    this.#dirty = true;
  }

  rally(player: Player, tile: TileRef, troops: number, strength: number) {
    if (this.guards.has(player)) {
      this.paint(player, tile, troops, strength, "pulse");
      return;
    }
    if (
      this.map.ownerID(tile) !== player.smallID() ||
      !player.troops() ||
      !(troops > 0)
    )
      return;
    const share = Math.min(1, troops / player.troops());
    for (const [old, owner] of this.rallies) {
      // Holding the same point extends the order, never its travel allowance.
      if (
        owner === player &&
        old.tile === tile &&
        old.share === share &&
        old.strength === strength &&
        old.age <= HOLD_TICKS
      ) {
        old.age = 1;
        return;
      }
    }
    this.settleNewLand(player);
    const count = this.flood(player.smallID(), tile);
    if (!count) return;
    const scale = Math.sqrt(count);
    const rally: Rally = {
      tile,
      strength,
      share,
      age: 0,
      reach: 0,
      gathered: false,
      radius: scale,
      speed: Math.max(3, Math.ceil(scale / 10)),
    };
    for (const [old, owner] of this.rallies) {
      if (owner === player && this.#marks[old.tile] === this.#stamp) {
        // A move within one tick's march redirects the existing wave.
        // Repeated clicks must not stack small peaks inside a mature rally.
        const step = this.#distance[old.tile];
        if (step <= rally.speed) {
          // The previous wave already moved this tick. Refresh the order,
          // not its travel allowance, even when several inputs arrive together.
          rally.reach = Math.max(0, old.reach - step - rally.speed);
        }
        this.rallies.delete(old);
      }
    }
    const tiles = this.#order.slice(0, count);
    const distance = new Float32Array(count);
    for (let i = 0; i < count; i++) distance[i] = this.#distance[tiles[i]];
    this.routes.set(rally, {
      version: player.tileChangeVersion(),
      origin: tile,
      tiles,
      distance,
      reached: 0,
    });
    this.rallies.set(rally, player);
    this.advance(player, rally);
  }

  tick() {
    for (const player of this.newLand.keys()) this.settleNewLand(player);
    for (const [p] of this.stationed) {
      if (!p.isAlive()) {
        this.stationed.delete(p);
        this.guards.delete(p);
        this.#dirty = true;
        continue;
      }
      const field = this.guards.get(p);
      if (field) {
        if (field.tick() || p.troops() !== this.stationed.get(p)) {
          this.sync(p);
          field.distribute(p, this.mass, this.#links);
          this.#dirty = true;
        }
        if (!field.empty) continue;
        this.guards.delete(p);
        if (!this.#links.hasIslands(p)) {
          p.tiles().forEach((t) => {
            this.mass[t] = 0;
          });
          this.stationed.delete(p);
          continue;
        }
      }
      // When two isolated armies meet, only the last order on this land
      // is active. An idle reunited army also takes time to spread out.
      let latest: Rally | undefined;
      let separated: Map<number, Rally> | undefined;
      for (const [rally, owner] of this.rallies) {
        if (owner !== p) continue;
        if (latest) {
          const labels = this.#links.islandLabels(p);
          if (!labels) this.rallies.delete(latest);
          else {
            separated ??= new Map([[labels[latest.tile], latest]]);
            const prior = separated.get(labels[rally.tile]);
            if (prior) this.rallies.delete(prior);
            separated.set(labels[rally.tile], rally);
          }
        }
        latest = rally;
      }
      if (!latest && !this.#links.hasIslands(p)) {
        const tile = p.tiles().values().next().value;
        if (tile !== undefined)
          this.rallies.set(
            {
              tile,
              strength: 0,
              share: 0,
              age: HOLD_TICKS,
              reach: 0,
              gathered: true,
              radius: 0,
              speed: 0,
            },
            p,
          );
      }
    }
    for (const [attack, front] of this.fronts) {
      if (!attack.isActive()) {
        this.fronts.delete(attack);
        if (attack.target().isPlayer()) this.#dirty = true;
      } else {
        front.age++;
        if (attack.attacker().type() === PlayerType.Human)
          front.strength =
            this.game.config().quickFocusStrength ?? front.strength;
      }
    }
    for (const [rally, player] of this.rallies) this.advance(player, rally);
  }

  private advance(player: Player, rally: Rally) {
    if (!player.isAlive()) {
      this.rallies.delete(rally);
      this.stationed.delete(player);
      this.#dirty = true;
      return;
    }
    const id = player.smallID();
    if (this.map.ownerID(rally.tile) !== id || !this.map.isLand(rally.tile)) {
      // Fall back to the nearest surviving adjacent line, never a distant
      // pocket. If overrun, let the remaining garrison disperse in place.
      const n = this.map.neighbors4(rally.tile, this.#sides);
      let adjacent = -1;
      for (let j = 0; j < n; j++)
        if (
          this.map.ownerID(this.#sides[j]) === id &&
          this.map.isLand(this.#sides[j])
        ) {
          adjacent = this.#sides[j];
          break;
        }
      if (adjacent < 0) {
        this.rallies.delete(rally);
        return;
      }
      rally.tile = adjacent;
    }
    const { map, mass } = this;
    const target =
      player.type() === PlayerType.Human
        ? (this.game.config().quickFocusStrength ?? rally.strength)
        : rally.strength;
    rally.age++;
    if (rally.age > HOLD_TICKS) {
      this.relax(player, rally);
      return;
    }
    const strength = Math.max(target, rally.strength - FOCUS_RETURN_PER_TICK);
    if (strength === rally.strength && rally.gathered) return;
    rally.strength = strength;
    this.sync(player);
    rally.reach += rally.speed;
    const reach = rally.reach;
    // Visit the full circle, including its diagonals. Only cardinal paths
    // through friendly land are eligible, even at the edge of the wave.
    const limit = Math.ceil(reach * Math.SQRT2);
    let route = this.routes.get(rally);
    if (
      route &&
      (route.version !== player.tileChangeVersion() ||
        route.origin !== rally.tile)
    ) {
      this.routes.delete(rally);
      route = undefined;
    }
    const order = route?.tiles ?? this.#order;
    const distance = route?.distance ?? this.#distance;
    // The breadth-first order is sorted by land distance. As reach grows,
    // convert only the newly reached suffix to smooth radial distances.
    const previous = route?.reached ?? 0;
    let count = previous;
    if (route) {
      while (count < order.length && distance[count] <= limit) count++;
      route.reached = count;
    } else {
      count = this.flood(id, rally.tile, limit);
    }
    if (!count) return;
    rally.gathered = route
      ? count === order.length
      : distance[order[count - 1]] < limit;
    // The width should grow with the land actually reached. Otherwise a
    // small start followed by rapid expansion piles a country into a pixel.
    rally.radius = Math.max(rally.radius, Math.sqrt(count));
    const focus = strength / 100;
    const concentrated = rally.share * focus * (2 - focus);
    const radius = Math.max(
      1.5,
      (0.34 - 0.15 * focus) * Math.min(rally.radius, 1.5 * reach),
    );
    const feather = Math.min(reach, Math.max(3 * rally.speed, 0.3 * reach));
    const participation = (d: number) => {
      const x = Math.min(1, Math.max(0, (reach - d) / feather));
      return x * x * (3 - 2 * x);
    };
    const weight = (d: number) => 1 / (1 + (d / radius) ** 2) ** 2;
    // Compute both the available troops and their destination using the
    // same feather. The advancing edge draws a fraction over several ticks.
    let available = 0,
      area = 0,
      weightedArea = 0;
    for (let i = 0; i < count; i++) {
      const t = order[i];
      const index = route ? i : t;
      // Remove only the diagonal grid penalty, retaining every detour.
      if (i >= previous) {
        distance[index] =
          Math.sqrt(map.euclideanDistSquared(rally.tile, t)) +
          (distance[index] - map.manhattanDist(rally.tile, t));
      }
      const part = participation(distance[index]);
      if (part < 1) rally.gathered = false;
      available += part * mass[t];
      area += part;
      weightedArea += part * weight(distance[index]);
    }
    // Normalize the target so slider changes never compound a levy.
    // Zero focus gives an exactly uniform garrison.
    if (available > 0) {
      const base = (available * (1 - concentrated)) / area;
      const peak = (available * concentrated) / weightedArea;
      for (let i = 0; i < count; i++) {
        const t = order[i],
          d = distance[route ? i : t];
        const target = base + peak * weight(d);
        mass[t] += participation(d) * (target - mass[t]);
      }
      this.#dirty = true;
    }
  }

  // Fade deviations from the mean without moving any troops across a cut.
  // New recruits are already uniform and need not be materialized again.
  private relax(player: Player, rally: Rally) {
    const remaining = HOLD_TICKS + RELEASE_TICKS - rally.age;
    const blend = 1 - remainingWave(remaining) / remainingWave(remaining + 1);
    const { mass } = this;
    const tiles = player.tiles();
    const labels = this.#links.islandLabels(player);
    this.#dirty = true;
    if (!labels) {
      if (!remaining) {
        tiles.forEach((t) => {
          mass[t] = 0;
        });
        this.stationed.delete(player);
      } else {
        const mean = this.stationed.get(player)! / tiles.size;
        tiles.forEach((t) => {
          mass[t] += blend * (mean - mass[t]);
        });
      }
    } else {
      // A cut can leave part of a wave without a rally centre. Relax that
      // part too, once, while allowing independent orders on other shores.
      const other = new Set<number>();
      let first: Rally | undefined;
      for (const [r, owner] of this.rallies) {
        if (owner !== player) continue;
        first ??= r;
        if (r !== rally) other.add(labels[r.tile]);
      }
      const regions = new Map<number, { total: number; count: number }>();
      tiles.forEach((t) => {
        const label = labels[t];
        if (first === rally ? other.has(label) : label !== labels[rally.tile])
          return;
        let region = regions.get(label);
        if (!region) {
          region = { total: 0, count: 0 };
          regions.set(label, region);
        }
        region.total += mass[t];
        region.count++;
      });
      tiles.forEach((t) => {
        const region = regions.get(labels[t]);
        if (region) mass[t] += blend * (region.total / region.count - mass[t]);
      });
    }
    if (!remaining) this.rallies.delete(rally);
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
    const labels = this.#links.islandLabels(player);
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
    this.#dirty = true;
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
    const n = this.map.neighbors4(tile, this.#sides);
    let count = 0;
    for (let i = 0; i < n; i++)
      if (this.map.ownerID(this.#sides[i]) === id) count++;
    if (!count) {
      // No land retreat from the last cell of a severed army. Charge only
      // the survivors of combat, never a second loss on an ownership edit.
      if (garrison !== undefined && garrison > deaths)
        player.removeTroops(Math.round(garrison) - deaths);
      return;
    }
    for (let i = 0; i < n; i++) {
      const t = this.#sides[i];
      if (this.map.ownerID(t) === id) this.mass[t] += remaining / count;
    }
    this.stationed.set(player, (this.stationed.get(player) ?? 0) + remaining);
  }

  // Before changing the connectivity index we can still distinguish our
  // two shores. Only a real connection should uncover a whole new border.
  private noteWildernessContacts(
    owner: Player,
    tile: TileRef,
    fromEnemy: boolean,
  ) {
    for (const order of owner.outgoingAttacks()) {
      if (order.target().isPlayer()) continue;
      const front = this.fronts.get(order);
      if (!front) continue;
      const labels = this.#links.islandLabels(owner);
      if (!fromEnemy && !labels) return;
      const n = this.map.neighbors4(tile, this.#sides);
      let touchesHome = false;
      let shores: Set<number> | undefined;
      let opens = false;
      for (let i = 0; i < n; i++) {
        const t = this.#sides[i];
        const id = this.map.ownerID(t);
        if (fromEnemy && !id && this.map.isLand(t) && !this.map.isImpassable(t))
          opens = true;
        if (!labels || id !== owner.smallID()) continue;
        if (labels[t] === labels[front.origin]) touchesHome = true;
        else (shores ??= new Set()).add(labels[t]);
      }
      if (opens) (front.openings ??= []).push(tile);
      if (labels && touchesHome && shores) {
        owner.borderTiles().forEach((t) => {
          if (shores.has(labels[t])) (front.openings ??= []).push(t);
        });
      }
    }
  }

  changeOwner(tile: TileRef, oldID: number, newID: number) {
    if (oldID === newID) return;
    const owner = newID ? this.game.playerBySmallID(newID) : null;
    if (owner?.isPlayer() && this.fronts.size)
      this.noteWildernessContacts(owner, tile, oldID !== 0);
    this.#links.change(tile, oldID, newID);
    if (oldID) {
      if (this.guards.size) {
        const previous = this.game.playerBySmallID(oldID);
        if (previous.isPlayer()) this.guards.get(previous)?.lose(tile);
      }
      const group = this.paces.get(oldID);
      if (group) for (const pace of group) pace.lose(tile);
      for (const [rally, owner] of this.rallies) {
        if (rally.tile !== tile || owner.smallID() !== oldID) continue;
        const n = this.map.neighbors4(tile, this.#sides);
        for (let j = 0; j < n; j++) {
          if (this.map.ownerID(this.#sides[j]) === oldID) {
            rally.tile = this.#sides[j];
            break;
          }
        }
      }
      for (const [a, front] of this.fronts) {
        if (front.origin !== tile || a.attacker().smallID() !== oldID) continue;
        const n = this.map.neighbors4(tile, this.#sides);
        for (let i = 0; i < n; i++) {
          if (this.map.ownerID(this.#sides[i]) === oldID) {
            front.origin = this.#sides[i];
            break;
          }
        }
      }
    }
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
  private settleNewLand(player: Player) {
    const gained = this.newLand.get(player);
    if (!gained) return;
    this.newLand.delete(player);
    const tiles = player.tiles();
    if (!gained.size || !tiles.size) return;
    const { mass } = this;
    const labels = this.#links.islandLabels(player);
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
    this.#dirty = true;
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
  ) {
    let troops = Math.min(player.troops(), Math.floor(requested));
    if (!(troops > 0)) return { troops: 0 };
    const total = player.troops();
    this.settleNewLand(player);
    const count = this.flood(player.smallID(), origin);
    if (!count) return { troops: 0 };
    let launch: Front["launch"];
    if (count !== player.numTilesOwned() || this.stationed.has(player)) {
      this.sync(player);
      const { mass } = this;
      const order = this.#order;
      let available = 0;
      for (let i = 0; i < count; i++) available += mass[order[i]];
      troops = Math.min(troops, Math.floor(available + 1e-6));
      if (troops <= 0) return { troops: 0 };
      if (this.guards.has(player) && mass[origin] > available / count) {
        launch = this.guards.get(player)?.prepared(origin);
        if (launch) launch.share *= 1 - available / (count * mass[origin]);
      }
      const retained = Math.max(0, 1 - troops / available);
      for (let i = 0; i < count; i++) mass[order[i]] *= retained;
      this.stationed.set(player, total - troops);
      this.#dirty = true;
    }
    troops = player.removeTroops(troops);
    const front: Front = {
      ...(launch && { launch }),
      ...(aim !== undefined && { aim }),
      origin,
      strength,
      width: Math.max(
        5,
        Math.min(width, Math.sqrt(player.numTilesOwned()) * 0.4),
      ),
      age: 0,
    };
    return { troops, front };
  }

  register(attack: Attack, front: Front) {
    this.fronts.set(attack, front);
    if (attack.target().isPlayer()) this.#dirty = true;
  }

  // A counterpush is easier only while breaking out of the prepared line.
  // The effect falls away continuously as it leaves the defended ground.
  preparedShare(attack: Attack, tile: TileRef) {
    const launch = this.fronts.get(attack)?.launch;
    if (!launch) return 0;
    const d2 = this.map.euclideanDistSquared(launch.tile, tile);
    return launch.share * Math.max(0, 1 - d2 / (launch.radius * launch.radius));
  }

  private combine(kept: Attack, added: Attack) {
    const a = this.fronts.get(kept)!,
      b = this.fronts.get(added)!;
    const total = kept.troops() + added.troops();
    const readyA = (a.launch?.share ?? 0) * kept.troops();
    const readyB = (b.launch?.share ?? 0) * added.troops();
    const launch = readyA >= readyB ? a.launch : b.launch;
    if (launch) {
      const same = a.launch?.tile === b.launch?.tile;
      a.launch = {
        ...launch,
        share: (same ? readyA + readyB : Math.max(readyA, readyB)) / total,
      };
    }
    kept.setTroops(total);
    added.delete();
  }

  // An order can reinforce its own line or turn a comparable force around.
  // A token order far away must fight with its own troops. Allow at most two
  // separate pushes against the same target on each connected land mass.
  merge(attack: Attack): Attack | null {
    const front = this.fronts.get(attack);
    const owner = attack.attacker();
    if (!front || owner.outgoingAttacks().length === 1) return attack;
    const focus = this.focus(attack, front);
    const target = attack.target();
    const reach = Math.max(4, front.width * (1.5 - focus));
    if (focus > 0) {
      // The last paid cell may be on either shoulder of the same wave.
      this.flood(owner.smallID(), front.origin, 2 * front.width);
    }
    let redirectable = attack.troops();
    let separate = 0;
    let merged = false;
    for (const other of owner.outgoingAttacks()) {
      if (
        other === attack ||
        other.target() !== target ||
        other.retreating() ||
        other.retreated()
      )
        continue;
      const old = this.fronts.get(other);
      if (!old || !this.#links.connected(owner, old.origin, front.origin))
        continue;
      const carry = other.troops();
      const sameAim = front.aim !== undefined && front.aim === old.aim;
      // Collinear clicks can land in different pockets. A changed aim
      // needs a local supply path and the same defending land mass.
      const sameLine =
        !focus ||
        sameAim ||
        (this.#marks[old.origin] === this.#stamp &&
          (front.aim === undefined ||
            old.aim === undefined ||
            !target.isPlayer() ||
            this.#links.connected(target, old.aim, front.aim)));
      // Keep the wave already in motion. Reseeding at its tip on every
      // click turns even one extra soldier into a fresh, narrow spearhead.
      let reinforce = !focus && carry > redirectable;
      if (
        focus > 0 &&
        sameLine &&
        front.aim !== undefined &&
        old.aim !== undefined &&
        focus === this.focus(other, old)
      ) {
        if (sameAim) reinforce = true;
        else {
          // Subtract changes in range along the same bearing. A full
          // wave spreads about one tile sideways for three forward.
          const a = Math.sqrt(
            this.map.euclideanDistSquared(front.origin, old.aim),
          );
          const b = Math.sqrt(
            this.map.euclideanDistSquared(front.origin, front.aim),
          );
          const offsetSquared =
            this.map.euclideanDistSquared(front.aim, old.aim) - (a - b) ** 2;
          const width = Math.min(a, b) / 3;
          // A funded click well beyond the current objective is a new
          // destination. Don't silently take the troops and stop at the
          // earlier click. Tiny corrections still keep the existing wave.
          const extendsRoute = b > a + front.width && attack.troops() >= carry;
          reinforce = !extendsRoute && width > 0 && offsetSquared <= width ** 2;
        }
      }
      // A point order grows only from its own head. Two almost parallel
      // clicks may be separated by water with no path from one to the
      // other. Keep both funded orders moving. A token smaller than one
      // tile can still reinforce the main column, as before.
      if (
        reinforce &&
        !sameAim &&
        focus === 1 &&
        !target.isPlayer() &&
        front.aim !== undefined &&
        old.aim !== undefined &&
        attack.troops() >= landOccupationCost(TerrainType.Plains) &&
        this.map.ownerID(old.aim) === 0 &&
        !wildernessPath(this.game, front.aim, old.aim)
      ) {
        separate++;
        continue;
      }
      if (reinforce) {
        this.combine(other, attack);
        return other;
      }
      const nearby =
        sameLine && (!focus || sameAim || this.#distance[old.origin] <= reach);
      if (!nearby && carry > redirectable) {
        separate++;
        continue;
      }
      if (!nearby) redirectable -= carry;
      this.combine(attack, other);
      merged = true;
    }
    return merged || separate < 2 ? attack : null;
  }

  wildernessOpenings(attack: Attack) {
    const front = this.fronts.get(attack);
    if (!front?.openings) return;
    const openings = front.openings;
    delete front.openings;
    return openings.filter((tile) => this.supplies(attack, tile));
  }

  // Partial-focus orders on one shore have overlapping contact. Share
  // those lanes by deployed force. Two separate point attacks have
  // independent heads and still share the same travel-distance limit.
  wildernessForce(attack: Attack) {
    const front = this.fronts.get(attack);
    if (!front || this.focus(attack, front) === 1) return attack.troops();
    return this.attackingForce(attack);
  }

  // Opposing armies still use a shared, unsteered combat clock.
  // Wilderness takes its width from the live, supplied front instead.
  beginAdvance(attack: Attack, ticks: number) {
    const front = this.fronts.get(attack);
    if (!front) return;
    const owner = attack.attacker();
    const id = owner.smallID(),
      target = attack.target().smallID();
    const group = this.paces.get(id) ?? [];
    let pace = group.find(
      (p) =>
        p.target === target &&
        this.#links.connected(owner, front.origin, p.origin),
    );
    if (!pace) {
      pace = new QuickAttackPace(this.map, id, target, front.origin);
      pace.start(ticks - 1, this.suppliedBorder(attack));
      group.push(pace);
      this.paces.set(id, group);
    } else {
      if (pace.lostLand) {
        if (this.#links.hasIslands(owner))
          pace.restrict((tile) => this.supplies(attack, tile));
        pace.lostLand = false;
      }
      if (pace.idle) pace.start(ticks - 1);
    }
    return pace.beginTick(ticks, attack, this.attackingForce(attack));
  }

  private suppliedBorder(attack: Attack) {
    const sources: TileRef[] = [];
    attack
      .attacker()
      .borderTiles()
      .forEach((tile) => {
        if (this.supplies(attack, tile)) sources.push(tile);
      });
    return sources;
  }

  private attackingForce(attack: Attack) {
    const owner = attack.attacker();
    if (owner.outgoingAttacks().length === 1) return attack.troops();
    let total = 0;
    for (const order of owner.outgoingAttacks()) {
      const front = this.fronts.get(order);
      if (
        order.target() === attack.target() &&
        front &&
        !order.retreating() &&
        !order.retreated() &&
        this.supplies(attack, front.origin)
      )
        total += order.troops();
    }
    return total;
  }

  supplies(attack: Attack, tile: TileRef) {
    const front = this.fronts.get(attack);
    return (
      !front || this.#links.connected(attack.attacker(), front.origin, tile)
    );
  }

  // A point order has a single moving head. The original border can still
  // touch the enemy on both flanks after the head has moved far beyond it.
  advanced(attack: Attack, tile: TileRef, cost: number) {
    this.advances.set(tile, attack);
    this.recordOccupation(attack.attacker(), 1, cost);
    const front = this.fronts.get(attack);
    if (!front || this.focus(attack, front) !== 1) return;
    // Before arrival, follow the head. Once the wave opens into a disk,
    // the last tile popped may be on either side of the circle. Keep a
    // continuous contact instead, adjusted to the live edge in finishTick.
    if (
      !attack.target().isPlayer() ||
      front.aim === undefined ||
      front.aim === tile ||
      this.map.ownerID(front.aim) !== attack.attacker().smallID()
    )
      front.origin = tile;
  }

  // Quick play has one local human. Report actual payments, not the net
  // change in reserves, which also includes recruitment and returned troops.
  private recordOccupation(player: Player, tiles: number, spent: number) {
    if (player.type() !== PlayerType.Human) return;
    if (this.occupation?.playerID !== player.id()) {
      this.occupation = {
        type: GameUpdateType.QuickOccupation,
        playerID: player.id(),
        tiles,
        spent,
      };
      this.game.addUpdate(this.occupation);
    } else {
      this.occupation.tiles += tiles;
      this.occupation.spent += spent;
    }
  }

  payForEnclosure(
    player: Player,
    source: TileRef | Attack,
    count: number,
    cost: number,
    pocket: Uint32Array,
  ): boolean {
    const closing = typeof source === "number";
    const order = closing ? this.advances.get(source) : source;
    if (
      !order ||
      order.attacker() !== player ||
      (!closing && !this.fronts.has(order)) ||
      !order.isActive() ||
      order.retreating() ||
      order.retreated()
    )
      return false;
    // Pay for a deliberate closing click even on a one-cell-wide strip.
    // Tiny gaps left by the queue on its own contact line are still ordinary
    // combat. Otherwise changing focus can bypass fighting on a flat front.
    const border = order.borderTiles();
    const target = order.target().smallID();
    const visible = count >= 20;
    let eligible =
      visible || (closing && this.fronts.get(order)?.aim === source);
    // The queue covers the whole mainland even on a directed order. Only
    // the surviving front after merging may fund a directed retry.
    const origin = closing ? undefined : this.visibleFront(order);
    let supplied = closing;
    for (let i = 0; i < count; i++) {
      const t = pocket[i];
      if (!border.has(t) || this.map.ownerID(t) !== target) {
        eligible = true;
      } else if (!supplied) {
        const n = this.map.neighbors4(t, this.#sides);
        for (let j = 0; j < n; j++) {
          const land = this.#sides[j];
          if (origin !== undefined && land !== origin) continue;
          if (this.supplies(order, land)) {
            supplied = true;
            break;
          }
        }
      }
      if (eligible && supplied) break;
    }
    if (!eligible || !supplied) return false;
    if (order.troops() < cost) {
      if (player.type() === PlayerType.Human && visible) {
        // A second order can complete the ring in the same turn. Delay the
        // hint and key it by the pocket, independent of which tile was hit.
        let key = pocket[0];
        for (let i = 1; i < count; i++) key = Math.min(key, pocket[i]);
        this.gaps.set(key, {
          type: GameUpdateType.QuickEnclosureShortfall,
          playerID: player.id(),
          tiles: count,
          cost,
          missing: cost - order.troops(),
        });
      }
      return false;
    }
    order.setTroops(order.troops() - cost);
    // A fully spent order must not absorb another click before its next tick.
    if (!order.troops()) order.delete();
    this.recordOccupation(player, count, cost);
    return true;
  }

  // Re-anchor at the live line, including when the push has gone beyond the
  // click. Stay with the current front instead of jumping to a remote pocket.
  track(attack: Attack) {
    const front = this.fronts.get(attack);
    if (!front || !attack.target().isPlayer()) return;
    const owner = attack.attacker(),
      target = attack.target().smallID();
    const { map } = this;
    const n = map.neighbors4(front.origin, this.#sides);
    if (map.ownerID(front.origin) !== owner.smallID()) return;
    for (let i = 0; i < n; i++)
      if (map.ownerID(this.#sides[i]) === target) return;
    let best = Infinity,
      head = front.origin;
    for (const tile of attack.borderTiles()) {
      if (map.ownerID(tile) !== target) continue;
      const m = map.neighbors4(tile, this.#sides);
      for (let j = 0; j < m; j++) {
        const land = this.#sides[j];
        const distance = map.euclideanDistSquared(land, front.origin);
        if (
          distance >= best ||
          !this.#links.connected(owner, front.origin, land)
        )
          continue;
        head = land;
        best = distance;
      }
    }
    front.origin = head;
  }

  finishTick() {
    for (const player of this.newLand.keys()) this.settleNewLand(player);
    for (const [tile, gap] of this.gaps) {
      if (this.game.owner(tile).id() !== gap.playerID) this.game.addUpdate(gap);
    }
    this.gaps.clear();
    this.advances.clear();
    this.wildernessDepth.clear();
    this.occupation = undefined;
    // Show the player's latest rally, sampled after this tick's combat.
    // Visual attack pressure is not part of the actual defending garrison.
    let age = Infinity;
    let reading;
    for (const [rally, player] of this.rallies) {
      if (
        player.type() !== PlayerType.Human ||
        !player.isAlive() ||
        !player.troops() ||
        rally.age > age ||
        !rally.strength ||
        this.map.ownerID(rally.tile) !== player.smallID()
      )
        continue;
      age = rally.age;
      reading = {
        type: GameUpdateType.QuickRally as const,
        playerID: player.id(),
        densityRatio:
          (this.density(player, rally.tile) * player.numTilesOwned()) /
          player.troops(),
        releasing: rally.age > HOLD_TICKS,
      };
    }
    if (reading) this.game.addUpdate(reading);
    for (const [id, group] of this.paces) {
      const owner = this.game.playerBySmallID(id);
      if (!owner.isPlayer() || !owner.isAlive()) {
        this.paces.delete(id);
        continue;
      }
      for (let i = group.length - 1; i >= 0; i--) {
        const p = group[i];
        if (
          p.idle ||
          owner
            .outgoingAttacks()
            .some(
              (a) =>
                a.target().smallID() === p.target && this.supplies(a, p.origin),
            )
        )
          continue;
        if (!p.retain()) group.splice(i, 1);
      }
      if (!group.length) this.paces.delete(id);
    }
    for (const [attack, front] of this.fronts) {
      if (!attack.isActive()) {
        this.fronts.delete(attack);
        if (attack.target().isPlayer()) this.#dirty = true;
      } else if (this.focus(attack, front) === 1 && attack.target().isPlayer())
        this.track(attack);
    }
  }

  refund(attack: Attack, amount: number) {
    const owner = attack.attacker(),
      front = this.fronts.get(attack);
    if (!front) {
      owner.addTroops(amount);
      return;
    }
    this.settleNewLand(owner);
    const count = this.flood(owner.smallID(), front.origin);
    if (!count) return;
    const disconnected = count !== owner.numTilesOwned();
    if (!disconnected && !this.stationed.has(owner)) {
      owner.addTroops(amount);
      return;
    }
    this.sync(owner);
    owner.addTroops(amount);
    const rate = Math.floor(amount) / count;
    for (let i = 0; i < count; i++) this.mass[this.#order[i]] += rate;
    this.stationed.set(owner, owner.troops());
    this.#dirty = true;
  }

  // AI orders have no pointer. Pick an actual point on the shared border
  // near its centre. An ordinary untargeted army covers the whole line.
  contact(player: Player, target: number) {
    const map = this.map,
      sides = this.#sides;
    let x = 0,
      y = 0;
    const borders: number[] = [];
    player.borderTiles().forEach((tile) => {
      const n = map.neighbors4(tile, sides);
      for (let i = 0; i < n; i++) {
        if (
          map.ownerID(sides[i]) !== target ||
          !map.isLand(sides[i]) ||
          map.isImpassable(sides[i])
        )
          continue;
        borders.push(tile);
        x += map.x(tile);
        y += map.y(tile);
        break;
      }
    });
    if (!borders.length) return null;
    x /= borders.length;
    y /= borders.length;
    let best = Infinity,
      origin = borders[0];
    for (const tile of borders) {
      const d = (map.x(tile) - x) ** 2 + (map.y(tile) - y) ** 2;
      if (d < best) {
        best = d;
        origin = tile;
      }
    }
    return origin;
  }

  focusedPosition(attack: Attack): TileRef | undefined {
    const front = this.fronts.get(attack);
    return front && this.focus(attack, front) === 1 ? front.origin : undefined;
  }

  // This is the contact shown on the map, never the attacker's intended goal.
  visibleFront(attack: Attack): TileRef | undefined {
    const front = this.fronts.get(attack);
    return front && attack.isActive() && this.focus(attack, front) > 0
      ? front.origin
      : undefined;
  }

  // Contact is geometric: a counterpush right at the head of the invasion
  // still uses the original one-for-one cancellation. Distant fronts can
  // exist concurrently. A wider order has a wider interception zone.
  collide(attack: Attack, other: Attack): number {
    const a = this.fronts.get(attack),
      b = this.fronts.get(other);
    if (!a || !b) return 1;
    this.track(other);
    // A full-line force meets a push anywhere on the same supplied line.
    // Its display origin is not the only defended point on that line.
    const fullA = !this.focus(attack, a);
    if (fullA || !this.focus(other, b)) {
      const defender = fullA ? attack.attacker() : other.attacker();
      const wide = fullA ? a : b;
      const point = fullA ? b : a;
      const n = this.map.neighbors4(point.origin, this.#sides);
      for (let i = 0; i < n; i++) {
        if (this.#links.connected(defender, wide.origin, this.#sides[i]))
          return 1;
      }
      return 0;
    }
    const distance = Math.sqrt(
      this.map.euclideanDistSquared(a.origin, b.origin),
    );
    const width =
      (a.width + b.width) *
      (1.18 - 0.22 * (this.focus(attack, a) + this.focus(other, b)));
    if (distance >= 1.65 * width || !this.meet(attack, a, other, b, width))
      return 0;
    return Math.max(0, Math.min(1, 1.65 - distance / width));
  }

  private meet(
    attack: Attack,
    a: Front,
    counter: Attack,
    b: Front,
    width: number,
  ) {
    // Nearby forces must also have a short land path to their own side of
    // the contact. A narrow sea channel between fronts breaks that path.
    const { map } = this;
    const reach = Math.ceil(width * 1.75);
    const connected = (start: Front, end: Front, player: Player) => {
      this.flood(player.smallID(), start.origin, reach);
      const n = map.neighbors4(end.origin, this.#sides);
      for (let j = 0; j < n; j++)
        if (this.#marks[this.#sides[j]] === this.#stamp) return true;
      return false;
    };
    return (
      connected(a, b, attack.attacker()) && connected(b, a, counter.attacker())
    );
  }

  blockedByCounter(attack: Attack, tile: TileRef): boolean {
    const front = this.fronts.get(attack);
    const target = attack.target();
    if (!front || !target.isPlayer()) return false;
    const d2 = this.map.euclideanDistSquared(tile, front.origin);
    for (const counter of target.outgoingAttacks()) {
      if (
        counter.target() !== attack.attacker() ||
        !counter.isActive() ||
        counter.retreating() ||
        counter.retreated()
      )
        continue;
      const other = this.fronts.get(counter);
      if (
        other &&
        this.map.euclideanDistSquared(tile, other.origin) < d2 &&
        this.#links.connected(target, other.origin, tile)
      )
        return true;
    }
    return false;
  }

  private focus(attack: Attack, front: Front) {
    if (attack.attacker().type() === PlayerType.Human)
      return (this.game.config().quickFocusStrength ?? front.strength) / 100;
    return front.strength / 100;
  }

  view(): Uint8Array | undefined {
    if (
      !this.#dirty &&
      !this.rallies.size &&
      (!this.stationed.size || this.game.ticks() % 4)
    )
      return;
    const { mass } = this;
    const pixels = new Uint8Array(mass.length);
    this.#dirty = false;
    for (const [player] of this.stationed) {
      if (!player.isAlive()) continue;
      const total = player.troops(),
        recorded = this.stationed.get(player)!;
      const scale = player.numTilesOwned() / Math.max(1, total, recorded);
      const raised = Math.max(0, total - recorded) / Math.max(1, total);
      player.tiles().forEach((t) => {
        const ratio = total > 0 ? Math.max(0, mass[t] * scale + raised) : 0;
        pixels[t] =
          ratio < 1
            ? 1 + Math.round(127 * ratio)
            : 128 + Math.round((127 * (ratio - 1)) / (ratio + 3));
      });
    }
    // Only actual reserves tint a territory. The map already shows
    // the field army as a number. Tinting its last capture made it
    // look as if soldiers were wandering behind the active line.
    return pixels;
  }

  snapshot(w: SnapshotWriter): FlowState {
    return {
      mass: this.mass,
      paces: [...this.paces.values()].flatMap((group) =>
        group.map((p) => p.getState()),
      ),
      ...(this.game.config().quickFocusStrength !== undefined && {
        strength: this.game.config().quickFocusStrength,
      }),
      stationed: Array.from(this.stationed, ([p, v]) => [w.player(p), v]),
      rallies: Array.from(this.rallies, ([v, p]) => [w.player(p), { ...v }]),
      ...(this.guards.size && {
        guards: Array.from(
          this.guards,
          ([p, field]) =>
            [w.player(p), field.snapshot()] as [
              number,
              ReturnType<GuardField["snapshot"]>,
            ],
        ),
      }),
      fronts: Array.from(this.fronts)
        .filter(([a]) => a.isActive())
        .map(([a, v]) => [w.attack(a), copyFront(v)]),
    };
  }

  restore(state: FlowState, r: SnapshotReader) {
    this.mass.set(state.mass);
    this.game.config().quickFocusStrength = state.strength;
    for (const [id, total] of state.stationed)
      this.stationed.set(r.player(id), total);
    for (const [id, rally] of state.rallies)
      this.rallies.set({ ...rally }, r.player(id));
    for (const [id, strokes] of state.guards ?? []) {
      const field = new GuardField(this.map);
      field.restore(strokes);
      this.guards.set(r.player(id), field);
    }
    for (const [index, front] of state.fronts)
      this.fronts.set(r.attack(index), copyFront(front));
    for (const data of state.paces ?? []) {
      // Old saves include a simulated wilderness border. It is no longer used.
      if (data.target === 0) continue;
      const pace = new QuickAttackPace(
        this.map,
        data.owner,
        data.target,
        data.origin,
      );
      pace.restore(data);
      const group = this.paces.get(data.owner) ?? [];
      group.push(pace);
      this.paces.set(data.owner, group);
    }
    this.#dirty = true;
  }
}
