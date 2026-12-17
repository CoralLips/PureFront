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
import { guardState } from "./GuardField";
import { QuickDefenseOrders } from "./QuickDefenseOrders";
import { QuickDensityView } from "./QuickDensityView";
import { wildernessPath } from "./QuickLandLinks";
import { QuickLandTraversal } from "./QuickLandTraversal";
import { QuickMassField } from "./QuickMassField";
import { rallySchema } from "./QuickRallies";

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
export type Front = z.infer<typeof frontSchema>;

function copyFront(front: Front): Front {
  return front.openings
    ? { ...front, openings: front.openings.slice() }
    : { ...front };
}

export class QuickTroopFlow {
  private readonly map: GameMap;
  private readonly land: QuickLandTraversal;
  private readonly field: QuickMassField;
  private readonly defense: QuickDefenseOrders;
  private readonly densityView = new QuickDensityView();
  private readonly fronts = new Map<Attack, Front>();
  private readonly paces = new Map<number, QuickAttackPace[]>();
  // Cleared at the tick boundary. Overlapping orders cannot use a tile
  // just reached by another wilderness order as a fresh launch site.
  readonly wildernessDepth = new Map<TileRef, number>();
  // Only used between a conquest and enclosure settlement in the same tick.
  private readonly advances = new Map<TileRef, Attack>();
  private readonly gaps = new Map<TileRef, QuickEnclosureShortfallUpdate>();
  private occupation?: QuickOccupationUpdate;

  constructor(private readonly game: Game) {
    this.map = game.map();
    this.land = new QuickLandTraversal(this.map);
    this.field = new QuickMassField(
      game,
      this.land,
      this.densityView.invalidate,
    );
    this.defense = new QuickDefenseOrders(
      game,
      this.land,
      this.field,
      this.densityView.invalidate,
    );
  }

  paint(
    player: Player,
    tile: TileRef,
    troops: number,
    strength: number,
    phase: GuardPaint | "pulse",
  ) {
    this.defense.paint(player, tile, troops, strength, phase);
  }

  rally(player: Player, tile: TileRef, troops: number, strength: number) {
    this.defense.rally(player, tile, troops, strength);
  }

  tick() {
    this.field.settleAll();
    this.defense.prepare();
    for (const [attack, front] of this.fronts) {
      if (!attack.isActive()) {
        this.fronts.delete(attack);
        if (attack.target().isPlayer()) this.densityView.invalidate();
      } else {
        front.age++;
        if (attack.attacker().type() === PlayerType.Human)
          front.strength =
            this.game.config().quickFocusStrength ?? front.strength;
      }
    }
    this.defense.advance();
  }

  defenseAt(player: Player, tile: TileRef): number | undefined {
    return this.field.defenseAt(player, tile);
  }

  detachedDefense(player: Player) {
    return this.field.detachedDefense(player);
  }

  density(player: Player, tile: TileRef): number {
    return this.field.density(player, tile);
  }

  encircle(player: Player, tiles: Uint32Array, count: number) {
    this.field.encircle(player, tiles, count);
  }

  lost(player: Player, tile: TileRef, deaths: number, garrison?: number) {
    this.field.lost(player, tile, deaths, garrison);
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
      const labels = this.land.links.islandLabels(owner);
      if (!fromEnemy && !labels) return;
      const n = this.map.neighbors4(tile, this.land.sides);
      let touchesHome = false;
      let shores: Set<number> | undefined;
      let opens = false;
      for (let i = 0; i < n; i++) {
        const t = this.land.sides[i];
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
    this.land.links.change(tile, oldID, newID);
    if (oldID) {
      this.defense.loseGuard(tile, oldID);
      const group = this.paces.get(oldID);
      if (group) for (const pace of group) pace.lose(tile);
      this.defense.loseRally(tile, oldID);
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
    this.field.changeOwner(tile, oldID, owner);
  }

  dispatch(
    player: Player,
    requested: number,
    origin: TileRef,
    strength: number,
    width: number,
    aim?: TileRef,
  ) {
    return this.field.dispatch(
      player,
      requested,
      origin,
      strength,
      width,
      aim,
      this.defense.preparedFor(player),
    );
  }

  register(attack: Attack, front: Front) {
    this.fronts.set(attack, front);
    if (attack.target().isPlayer()) this.densityView.invalidate();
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
        this.land.links.connected(owner, front.origin, p.origin),
    );
    if (!pace) {
      pace = new QuickAttackPace(this.map, id, target, front.origin);
      pace.start(ticks - 1, this.suppliedBorder(attack));
      group.push(pace);
      this.paces.set(id, group);
    } else {
      if (pace.lostLand) {
        if (this.land.links.hasIslands(owner))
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
      !front || this.land.links.connected(attack.attacker(), front.origin, tile)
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
        const n = this.map.neighbors4(t, this.land.sides);
        for (let j = 0; j < n; j++) {
          const land = this.land.sides[j];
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

  finishTick() {
    this.field.settleAll();
    for (const [tile, gap] of this.gaps) {
      if (this.game.owner(tile).id() !== gap.playerID) this.game.addUpdate(gap);
    }
    this.gaps.clear();
    this.advances.clear();
    this.wildernessDepth.clear();
    this.occupation = undefined;
    this.defense.report();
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
        if (attack.target().isPlayer()) this.densityView.invalidate();
      } else if (this.focus(attack, front) === 1 && attack.target().isPlayer())
        this.track(attack);
    }
  }

  refund(attack: Attack, amount: number) {
    this.field.refund(attack.attacker(), amount, this.fronts.get(attack));
  }

  contact(player: Player, target: number) {
    return this.land.contact(player, target);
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

  private focus(attack: Attack, front: Front) {
    if (attack.attacker().type() === PlayerType.Human)
      return (this.game.config().quickFocusStrength ?? front.strength) / 100;
    return front.strength / 100;
  }

  view(): Uint8Array | undefined {
    return this.densityView.view(
      this.game,
      this.field.mass,
      this.field.stationed,
      this.defense.hasRallies,
    );
  }

  snapshot(w: SnapshotWriter): FlowState {
    return {
      mass: this.field.mass,
      paces: [...this.paces.values()].flatMap((group) =>
        group.map((p) => p.getState()),
      ),
      ...(this.game.config().quickFocusStrength !== undefined && {
        strength: this.game.config().quickFocusStrength,
      }),
      stationed: Array.from(this.field.stationed, ([p, v]) => [w.player(p), v]),
      ...this.defense.snapshot(w),
      fronts: Array.from(this.fronts)
        .filter(([a]) => a.isActive())
        .map(([a, v]) => [w.attack(a), copyFront(v)]),
    };
  }

  restore(state: FlowState, r: SnapshotReader) {
    this.field.mass.set(state.mass);
    this.game.config().quickFocusStrength = state.strength;
    for (const [id, total] of state.stationed)
      this.field.stationed.set(r.player(id), total);
    this.defense.restore(r, state.rallies, state.guards);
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
    this.densityView.invalidate();
  }
}
