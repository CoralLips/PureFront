import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import { TerrainType } from "@openfront/engine-api/game/GameTypes";
import { landOccupationCost } from "../configuration/EngineConfig";
import type { Attack, Game, Player } from "./Game";
import { wildernessPath } from "./QuickLandLinks";
import type { QuickLandTraversal } from "./QuickLandTraversal";
import type { Front } from "./QuickTroopFlowSchema";

// One anchor per active order. Front geometry owns no reserve or pacing data.
export class QuickFrontTracker {
  readonly fronts = new Map<Attack, Front>();
  // During order initialization an army can meet several columns in sequence.
  // Remember the survivors at each contact until all orders have been issued.
  private readonly survivors = new Map<Attack, Map<Attack, number>>();
  private readonly map: GameMap;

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
      if (front.origin !== tile || a.attacker().smallID() !== oldID) continue;
      const n = this.map.neighbors4(tile, this.land.sides);
      for (let i = 0; i < n; i++) {
        if (this.map.ownerID(this.land.sides[i]) === oldID) {
          front.origin = this.land.sides[i];
          break;
        }
      }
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

  // A new order can reinforce one local wave. Troop count never gives it
  // permission to redirect a different front or disband a third one.
  merge(attack: Attack): Attack {
    const front = this.fronts.get(attack);
    const owner = attack.attacker();
    if (!front || owner.outgoingAttacks().length === 1) return attack;
    const target = attack.target();
    const funded = attack.troops() >= landOccupationCost(TerrainType.Plains);
    const reach = Math.max(4, front.width * (1.5 - front.strength / 100));
    if (front.strength > 0) {
      // The last paid cell may be on either shoulder of the same wave.
      this.land.flood(owner.smallID(), front.origin, 2 * front.width);
    }
    let closest: Attack | undefined;
    let best = Infinity;
    for (const other of owner.outgoingAttacks()) {
      if (
        other === attack ||
        other.target() !== target ||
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
      if (front.aim === old.aim) {
        closest = other;
        break;
      }
      // Nearby corrections should keep the paid wave and its progress.
      // Collinear clicks across a cut can still be separate objectives.
      if (
        this.land.marks[old.origin] !== this.land.stamp ||
        (target.isPlayer() &&
          !this.land.links.connected(target, old.aim, front.aim))
      )
        continue;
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

  // This is the contact shown on the map, never the attacker's intended goal.
  visibleFront(attack: Attack): TileRef | undefined {
    const front = this.fronts.get(attack);
    return front && attack.isActive() && front.strength > 0
      ? front.origin
      : undefined;
  }

  clashLoss(attack: Attack, other: Attack, arriving: number) {
    const contact = this.collide(attack, other);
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
    const fullA = a.strength === 0;
    if (fullA || b.strength === 0) {
      const defender = fullA ? attack.attacker() : other.attacker();
      const wide = fullA ? a : b;
      const point = fullA ? b : a;
      const n = this.map.neighbors4(point.origin, this.land.sides);
      for (let i = 0; i < n; i++) {
        if (
          this.land.links.connected(defender, wide.origin, this.land.sides[i])
        )
          return 1;
      }
      return 0;
    }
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
        this.land.links.connected(target, other.origin, tile)
      )
        return true;
    }
    return false;
  }
}
