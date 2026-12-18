import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import { TerrainType } from "@openfront/engine-api/game/GameTypes";
import { landOccupationCost } from "../configuration/EngineConfig";
import { combatStride } from "../execution/utils/QuickAttackPace";
import { MARCH_DISTANCE } from "../execution/utils/WildernessAdvance";
import type { Attack, Game, Player } from "./Game";
import { wildernessPath } from "./QuickLandLinks";
import type { QuickLandTraversal } from "./QuickLandTraversal";
import { QuickLineIntercept } from "./QuickLineIntercept";
import type { Front } from "./QuickTroopFlowSchema";

// Cardinal travel on each side of the line, independent of zoom and force.
const LOCAL_REACH = 10;
// Retain the old correction window for a moving column leaving a small
// enclave. It never applies to two fresh launches or separate fronts.
const NARROW_EXIT_REACH = 2 * LOCAL_REACH - 1;

// One anchor per active order. Front geometry owns no reserve or pacing data.
export class QuickFrontTracker {
  readonly fronts = new Map<Attack, Front>();
  // During order initialization an army can meet several columns in sequence.
  // Remember the survivors at each contact until all orders have been issued.
  private readonly survivors = new Map<Attack, Map<Attack, number>>();
  private readonly lines = new Map<Attack, QuickLineIntercept>();
  private readonly map: GameMap;
  private readonly passable = (tile: TileRef) => !this.map.isImpassable(tile);

  constructor(
    private readonly game: Game,
    private readonly land: QuickLandTraversal,
    private readonly changed: () => void,
  ) {
    this.map = land.map;
  }

  tick() {
    for (const [attack, front] of this.fronts) {
      if (!attack.isActive()) {
        this.fronts.delete(attack);
        if (attack.target().isPlayer()) this.changed();
      } else {
        front.age++;
      }
    }
  }

  finishTick() {
    this.survivors.clear();
    this.lines.clear();
    for (const [attack, front] of this.fronts) {
      if (!attack.isActive()) {
        this.fronts.delete(attack);
        if (attack.target().isPlayer()) this.changed();
      } else if (front.strength === 100 && attack.target().isPlayer())
        this.track(attack);
    }
  }

  lose(tile: TileRef, oldID: number) {
    for (const [a, front] of this.fronts) {
      const origin = front.origin;
      if (a.attacker().smallID() !== oldID) continue;
      // The last paid step can be a one-cell shoulder of a point attack.
      // If its only link falls first, keep the column on the surviving
      // side of this contact. Never search beyond the falling tile.
      if (
        origin !== tile &&
        (front.strength !== 100 ||
          !a.target().isPlayer() ||
          this.map.manhattanDist(origin, tile) !== 1 ||
          this.map.ownerID(origin) !== oldID ||
          this.support(origin, oldID, tile) !== undefined)
      )
        continue;
      front.origin = this.support(tile, oldID, origin) ?? origin;
    }
  }

  private support(tile: TileRef, owner: number, except: TileRef) {
    const n = this.map.neighbors4(tile, this.land.sides);
    for (let i = 0; i < n; i++) {
      const side = this.land.sides[i];
      if (side !== except && this.map.ownerID(side) === owner) return side;
    }
  }

  register(attack: Attack, front: Front) {
    this.fronts.set(attack, front);
    if (attack.target().isPlayer()) this.changed();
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

  // A same-tick payment identifies the exact wave, even after a fast
  // advance. For a delayed click, require a live contact within one step
  // of travel along friendly land. A point queue's border set alone can
  // include untouched contacts along the entire mainland.
  reinforcement(
    owner: Player,
    target: number,
    tile: TileRef,
    strength: number,
    payer?: Attack,
  ) {
    let best = Infinity;
    let match: { attack: Attack; origin: TileRef } | undefined;
    for (const attack of payer ? [payer] : owner.outgoingAttacks()) {
      if (
        attack.attacker() !== owner ||
        attack.target().smallID() !== target ||
        !attack.isActive() ||
        attack.retreating() ||
        attack.retreated()
      )
        continue;
      const front = this.fronts.get(attack);
      const combat = attack.target().isPlayer();
      if (
        !front ||
        (combat && front.strength !== strength) ||
        !this.supplies(attack, tile)
      )
        continue;
      if (!payer) {
        const reach = combat ? combatStride(attack.troops()) : MARCH_DISTANCE;
        this.land.flood(
          owner.smallID(),
          tile,
          reach,
          combat ? this.passable : undefined,
        );
        if (
          (combat ? front.strength > 0 : front.strength === 100) &&
          this.land.marks[front.origin] !== this.land.stamp
        )
          continue;
      }
      for (const t of attack.borderTiles()) {
        if (
          this.map.ownerID(t) !== target ||
          !this.map.isLand(t) ||
          this.map.isImpassable(t)
        )
          continue;
        const n = this.map.neighbors4(t, this.land.sides);
        for (let i = 0; i < n; i++) {
          const edge = this.land.sides[i];
          if (payer) {
            if (this.supplies(attack, edge))
              return { attack, origin: front.origin };
          } else if (
            this.land.marks[edge] === this.land.stamp &&
            this.land.distance[edge] < best
          ) {
            best = this.land.distance[edge];
            match = { attack, origin: front.origin };
          }
        }
      }
    }
    return match;
  }

  // The traversal scratch is shared by both banks. Keep the bounded result
  // while checking the approach from the other side.
  private localDistances(player: Player, aim: TileRef, limit: number) {
    const count = this.land.flood(player.smallID(), aim, limit, this.passable);
    const distances = new Map<TileRef, number>();
    for (let i = 0; i < count; i++) {
      const tile = this.land.order[i];
      distances.set(tile, this.land.distance[tile]);
    }
    return distances;
  }

  // A partial order queues even untouched flanks. Follow its supplied
  // breakthrough forward from the captured aim. Bounded lateral drift
  // excludes parallel orders without limiting how far the tip can move.
  private contactDistance(
    other: Attack,
    old: Front,
    aim: TileRef,
    click: TileRef,
    enemy: ReadonlyMap<TileRef, number>,
    home: ReadonlyMap<TileRef, number>,
  ) {
    const { land, map } = this;
    const queue = other.focusedQueue;
    if (!queue || queue.source === null) return Infinity;
    const partial = old.strength < 100;
    if (partial) {
      const origin = queue.source;
      const dx = map.x(aim) - map.x(origin),
        dy = map.y(aim) - map.y(origin);
      const across = (tile: TileRef) =>
        Math.abs(
          (map.x(tile) - map.x(origin)) * dy -
            (map.y(tile) - map.y(origin)) * dx,
        );
      const width = LOCAL_REACH * Math.sqrt(dx * dx + dy * dy);
      if (across(click) > width) return Infinity;
      land.flood(
        other.attacker().smallID(),
        aim,
        map.manhattanDist(aim, click) + LOCAL_REACH,
        (tile) =>
          this.passable(tile) &&
          across(tile) <= width &&
          (map.x(tile) - map.x(origin)) * dx +
            (map.y(tile) - map.y(origin)) * dy >
            0,
      );
    }
    let best = Infinity;
    queue.forEachCandidate((tile) => {
      const distance = enemy.get(tile);
      if (
        distance === undefined ||
        distance > LOCAL_REACH ||
        distance >= best ||
        !other.borderTiles().has(tile)
      )
        return;
      const n = map.neighbors4(tile, land.sides);
      for (let i = 0; i < n; i++) {
        const edge = land.sides[i];
        if (!home.has(edge)) continue;
        if (partial && land.marks[edge] !== land.stamp) continue;
        best = distance;
        break;
      }
    });
    return best;
  }

  // A new order can reinforce one local wave. Troop count never gives it
  // permission to redirect a different front or disband a third one.
  merge(attack: Attack, reinforcement?: Attack): Attack {
    if (reinforcement) {
      this.combine(reinforcement, attack);
      return reinforcement;
    }
    const front = this.fronts.get(attack);
    const owner = attack.attacker();
    if (!front || owner.outgoingAttacks().length === 1) return attack;
    const target = attack.target();
    const funded = attack.troops() >= landOccupationCost(TerrainType.Plains);
    const reach = Math.max(4, front.width * (1.5 - front.strength / 100));
    let local: ReadonlyMap<TileRef, number> | undefined;
    let home: ReadonlyMap<TileRef, number> | undefined;
    if (front.strength > 0 && front.aim !== undefined && target.isPlayer()) {
      local = this.localDistances(
        target,
        front.aim,
        front.strength === 100 && front.width < LOCAL_REACH
          ? NARROW_EXIT_REACH
          : LOCAL_REACH,
      );
      home = this.localDistances(owner, front.origin, LOCAL_REACH);
    } else if (front.strength > 0) {
      // The last paid cell may be on either shoulder of the same wave.
      this.land.flood(owner.smallID(), front.origin, 2 * front.width);
    }
    let closest: Attack | undefined;
    let best = Infinity;
    for (const other of owner.outgoingAttacks()) {
      if (
        other === attack ||
        other.target() !== target ||
        !other.isActive() ||
        other.retreating() ||
        other.retreated()
      )
        continue;
      const old = this.fronts.get(other);
      if (
        !old ||
        old.strength !== front.strength ||
        !this.land.links.connected(owner, old.origin, front.origin)
      )
        continue;
      if (front.strength === 0) {
        // Keep the existing full-line order and its withdrawal handle.
        this.combine(other, attack);
        return other;
      }
      if (front.aim === undefined || old.aim === undefined) continue;
      // Repeating the same objective keeps the original paid push, even if
      // the border moved since its launch. The supply check above still applies.
      if (front.aim === old.aim) {
        closest = other;
        break;
      }
      if (local && home) {
        let distance = local.get(old.aim);
        if (distance !== undefined) {
          if (!home.has(old.origin)) continue;
          // Preserve long-range aim corrections through the same narrow exit.
          // Parallel launches on a long frontier always have the fixed radius.
          if (distance > LOCAL_REACH) {
            if (!old.age || old.width >= LOCAL_REACH) continue;
            const range = Math.min(
              this.map.manhattanDist(front.origin, old.aim),
              this.map.manhattanDist(front.origin, front.aim),
            );
            if (distance > range / 3) continue;
          }
        } else if (
          this.map.ownerID(old.aim) === owner.smallID() &&
          this.supplies(other, old.aim)
        ) {
          distance = this.contactDistance(
            other,
            old,
            old.aim,
            front.aim,
            local,
            home,
          );
        } else continue;
        if (distance < best) {
          best = distance;
          closest = other;
        }
        continue;
      }
      // Nearby corrections should keep the paid wave and its progress.
      // Collinear clicks across a cut can still be separate objectives.
      if (this.land.marks[old.origin] !== this.land.stamp) continue;
      const a = Math.sqrt(this.map.euclideanDistSquared(front.origin, old.aim));
      const b = Math.sqrt(
        this.map.euclideanDistSquared(front.origin, front.aim),
      );
      const distance = this.map.euclideanDistSquared(front.aim, old.aim);
      const offsetSquared = distance - (a - b) ** 2;
      // Past the nearby launch area only a correction inside the central
      // half of the existing wave is an adjustment to its destination.
      const width = Math.min(a, b) / 3;
      const separateLaunch = this.land.distance[old.origin] > reach;
      if (
        width === 0 ||
        offsetSquared > width ** 2 ||
        distance >= best ||
        (funded &&
          (distance > width ** 2 ||
            (separateLaunch && offsetSquared > (width / 2) ** 2)))
      )
        continue;
      if (
        front.strength === 100 &&
        !target.isPlayer() &&
        funded &&
        this.map.ownerID(old.aim) === 0 &&
        !wildernessPath(this.game, front.aim, old.aim)
      )
        continue;
      closest = other;
      best = distance;
    }
    if (!closest) return attack;
    this.combine(closest, attack);
    return closest;
  }

  supplies(attack: Attack, tile: TileRef) {
    const front = this.fronts.get(attack);
    return (
      !front || this.land.links.connected(attack.attacker(), front.origin, tile)
    );
  }

  // A point order has a single moving head. The original border can still
  // touch the enemy on both flanks after the head has moved far beyond it.
  advanced(attack: Attack, tile: TileRef) {
    const front = this.fronts.get(attack);
    if (!front || front.strength !== 100) return;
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

  // Re-anchor at the live line, including when the push has gone beyond the
  // click. Stay with the current front instead of jumping to a remote pocket.
  track(attack: Attack) {
    const front = this.fronts.get(attack);
    if (!front || !attack.target().isPlayer()) return;
    const owner = attack.attacker(),
      target = attack.target().smallID();
    const { map } = this;
    const n = map.neighbors4(front.origin, this.land.sides);
    if (map.ownerID(front.origin) !== owner.smallID()) return;
    for (let i = 0; i < n; i++)
      if (map.ownerID(this.land.sides[i]) === target) return;
    let best = Infinity,
      head = front.origin;
    for (const tile of attack.borderTiles()) {
      if (map.ownerID(tile) !== target) continue;
      const m = map.neighbors4(tile, this.land.sides);
      for (let j = 0; j < m; j++) {
        const land = this.land.sides[j];
        const distance = map.euclideanDistSquared(land, front.origin);
        if (
          distance >= best ||
          !this.land.links.connected(owner, front.origin, land)
        )
          continue;
        head = land;
        best = distance;
      }
    }
    front.origin = head;
  }

  focusedPosition(attack: Attack): TileRef | undefined {
    const front = this.fronts.get(attack);
    if (front?.strength === 100) return front.origin;
    if (
      front?.strength &&
      attack
        .attacker()
        .outgoingAttacks()
        .some((other) => other !== attack && other.target() === attack.target())
    )
      return this.visibleFront(attack);
    return undefined;
  }

  // Simulation contact used by counters and AI, never the hidden destination.
  visibleFront(attack: Attack): TileRef | undefined {
    const front = this.fronts.get(attack);
    return front && attack.isActive() && front.strength > 0
      ? front.origin
      : undefined;
  }

  private lineFor(order: Attack, wide: Front, enemy: Player, arriving: number) {
    const existing = this.lines.get(order);
    if (existing) return existing;
    const line = new QuickLineIntercept(this.land, order, wide, enemy);
    this.lines.set(order, line);
    const carried = order.troops() - arriving;
    if (wide.age && carried > 0) {
      for (const old of enemy.outgoingAttacks()) {
        const front = this.fronts.get(old);
        if (
          !front?.age ||
          front.strength <= wide.strength ||
          old.target() !== order.attacker() ||
          !old.isActive() ||
          old.retreating() ||
          old.retreated()
        )
          continue;
        this.track(old);
        line.reserve(front, this.overlap(order, wide, old, front), carried);
      }
    }
    return line;
  }

  clashLoss(attack: Attack, other: Attack, arriving: number) {
    const a = this.fronts.get(attack),
      b = this.fronts.get(other);
    if (a && b) this.track(other);
    const heads = a && b ? this.overlap(attack, a, other, b) : 1;
    if (a && b && a.strength !== b.strength) {
      const wider = a.strength < b.strength;
      const line = wider
        ? this.lineFor(attack, a, other.attacker(), arriving)
        : this.lineFor(other, b, attack.attacker(), 0);
      return line.intercept(
        wider ? b : a,
        heads,
        Math.min(arriving, other.troops()),
      );
    }
    // Equal partial orders have both an aimed and a common spread part.
    // The spread portion cannot cross a cut on either shore.
    let contact = heads;
    if (
      a &&
      b &&
      a.strength > 0 &&
      a.strength < 100 &&
      heads < 1 &&
      this.touches(attack.attacker(), a, b) &&
      this.touches(other.attacker(), b, a)
    )
      contact = 1 - ((1 - heads) * a.strength) / 100;
    if (contact === 0) return 0;
    let contacts = this.survivors.get(attack);
    if (!contacts) {
      contacts = new Map();
      this.survivors.set(attack, contacts);
    }
    // Losses on a later flank cannot make an earlier opponent eligible to
    // fight the same troops again when a second command reinforces this one.
    const carried = contacts.get(other) ?? attack.troops() - arriving;
    const unopposed = Math.max(0, other.troops() - carried);
    const loss = Math.min(unopposed, arriving) * contact;
    contacts.set(other, carried + arriving - loss);
    return loss;
  }

  private touches(owner: Player, home: Front, away: Front) {
    const n = this.map.neighbors4(away.origin, this.land.sides);
    for (let i = 0; i < n; i++)
      if (this.land.links.connected(owner, home.origin, this.land.sides[i]))
        return true;
    return false;
  }

  private overlap(attack: Attack, a: Front, other: Attack, b: Front): number {
    // Keep the original two-wide contact and head-to-head cancellation.
    if (!a.strength || !b.strength)
      return a.strength === b.strength && this.touches(attack.attacker(), a, b)
        ? 1
        : 0;
    const distance = Math.sqrt(
      this.map.euclideanDistSquared(a.origin, b.origin),
    );
    const width =
      (a.width + b.width) *
      (1.18 - 0.22 * (a.strength / 100 + b.strength / 100));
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
      this.land.flood(player.smallID(), start.origin, reach);
      const n = map.neighbors4(end.origin, this.land.sides);
      for (let j = 0; j < n; j++)
        if (this.land.marks[this.land.sides[j]] === this.land.stamp)
          return true;
      return false;
    };
    return (
      connected(a, b, attack.attacker()) && connected(b, a, counter.attacker())
    );
  }

  blockedByCounter(
    attack: Attack,
    tile: TileRef,
    contestedOnly: boolean,
  ): boolean {
    const front = this.fronts.get(attack);
    const target = attack.target();
    if (!front || !target.isPlayer()) return false;
    const d2 = this.map.euclideanDistSquared(tile, front.origin);
    for (const counter of target.outgoingAttacks()) {
      if (
        counter.target() !== attack.attacker() ||
        !counter.isActive() ||
        counter.retreating() ||
        counter.retreated() ||
        // Deployment already charged the overlap. When *all* routes are
        // contested, grant passage to the stronger surviving column. The
        // stable tie-break makes a cycle of mutual waits impossible.
        (contestedOnly &&
          (attack.troops() > counter.troops() ||
            (attack.troops() === counter.troops() &&
              attack.attacker().smallID() < target.smallID())))
      )
        continue;
      const other = this.fronts.get(counter);
      if (
        // Different widths have already paid for their shared frontage.
        // The wider order's arbitrary anchor must not veto a paid step.
        other?.strength === front.strength &&
        this.map.euclideanDistSquared(tile, other.origin) < d2 &&
        this.land.links.connected(target, other.origin, tile)
      )
        return true;
    }
    return false;
  }
}
