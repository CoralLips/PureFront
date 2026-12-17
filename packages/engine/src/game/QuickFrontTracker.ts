import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import { PlayerType, TerrainType } from "@openfront/engine-api/game/GameTypes";
import { landOccupationCost } from "../configuration/EngineConfig";
import type { Attack, Game, Player } from "./Game";
import { wildernessPath } from "./QuickLandLinks";
import type { QuickLandTraversal } from "./QuickLandTraversal";
import type { Front } from "./QuickTroopFlowSchema";

// One anchor per active order. Front geometry owns no reserve or pacing data.
export class QuickFrontTracker {
  readonly fronts = new Map<Attack, Front>();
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
        if (attack.attacker().type() === PlayerType.Human)
          front.strength =
            this.game.config().quickFocusStrength ?? front.strength;
      }
    }
  }

  finishTick() {
    for (const [attack, front] of this.fronts) {
      if (!attack.isActive()) {
        this.fronts.delete(attack);
        if (attack.target().isPlayer()) this.changed();
      } else if (this.focus(attack, front) === 1 && attack.target().isPlayer())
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
      this.land.flood(owner.smallID(), front.origin, 2 * front.width);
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
      if (!old || !this.land.links.connected(owner, old.origin, front.origin))
        continue;
      const carry = other.troops();
      const sameAim = front.aim !== undefined && front.aim === old.aim;
      // Collinear clicks can land in different pockets. A changed aim
      // needs a local supply path and the same defending land mass.
      const sameLine =
        !focus ||
        sameAim ||
        (this.land.marks[old.origin] === this.land.stamp &&
          (front.aim === undefined ||
            old.aim === undefined ||
            !target.isPlayer() ||
            this.land.links.connected(target, old.aim, front.aim)));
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
        sameLine &&
        (!focus || sameAim || this.land.distance[old.origin] <= reach);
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

  focus(attack: Attack, front: Front) {
    if (attack.attacker().type() === PlayerType.Human)
      return (this.game.config().quickFocusStrength ?? front.strength) / 100;
    return front.strength / 100;
  }
}
