import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import { QuickAttackPace } from "../execution/utils/QuickAttackPace";
import type { Attack, Game, Player } from "./Game";
import type { QuickFrontTracker } from "./QuickFrontTracker";
import type { QuickLandTraversal } from "./QuickLandTraversal";

export class QuickPaceRegistry {
  private readonly paces = new Map<number, QuickAttackPace[]>();
  private readonly map: GameMap;

  constructor(
    private readonly game: Game,
    private readonly land: QuickLandTraversal,
    private readonly tracker: QuickFrontTracker,
  ) {
    this.map = land.map;
  }

  // Before changing the connectivity index we can still distinguish our
  // two shores. Only a real connection should uncover a whole new border.
  noteWildernessContacts(owner: Player, tile: TileRef, fromEnemy: boolean) {
    for (const order of owner.outgoingAttacks()) {
      if (order.target().isPlayer()) continue;
      const front = this.tracker.fronts.get(order);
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

  wildernessOpenings(attack: Attack) {
    const front = this.tracker.fronts.get(attack);
    if (!front?.openings) return;
    const openings = front.openings;
    delete front.openings;
    return openings.filter((tile) => this.tracker.supplies(attack, tile));
  }

  // Partial-focus orders on one shore have overlapping contact. Share
  // those lanes by deployed force. Two separate point attacks have
  // independent heads and still share the same travel-distance limit.
  wildernessForce(attack: Attack) {
    const front = this.tracker.fronts.get(attack);
    if (!front || front.strength === 100) return attack.troops();
    return this.suppliedOrders(attack).reduce(
      (sum, order) => sum + order.troops(),
      0,
    );
  }

  // Opposing armies still use a shared, unsteered combat clock.
  // Wilderness takes its width from the live, supplied front instead.
  beginAdvance(attack: Attack, ticks: number) {
    const front = this.tracker.fronts.get(attack);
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
          pace.restrict((tile) => this.tracker.supplies(attack, tile));
        pace.lostLand = false;
      }
      if (pace.idle) pace.start(ticks - 1);
    }
    return pace.beginTick(
      ticks,
      attack,
      () => this.suppliedOrders(attack),
      front.strength,
    );
  }

  private suppliedBorder(attack: Attack) {
    const sources: TileRef[] = [];
    attack
      .attacker()
      .borderTiles()
      .forEach((tile) => {
        if (this.tracker.supplies(attack, tile)) sources.push(tile);
      });
    return sources;
  }

  private suppliedOrders(attack: Attack) {
    const orders = attack.attacker().outgoingAttacks();
    if (orders.length === 1) return orders;
    return orders.filter((order) => {
      const front = this.tracker.fronts.get(order);
      return (
        order.target() === attack.target() &&
        front &&
        (order.target().isPlayer() || front.strength !== 100) &&
        !order.retreating() &&
        !order.retreated() &&
        this.tracker.supplies(attack, front.origin)
      );
    });
  }

  lose(tile: TileRef, oldID: number) {
    const group = this.paces.get(oldID);
    if (group) for (const pace of group) pace.lose(tile);
  }

  finishTick() {
    for (const [id, group] of this.paces) {
      const owner = this.game.playerBySmallID(id);
      if (!owner.isPlayer() || !owner.isAlive()) {
        this.paces.delete(id);
        continue;
      }
      for (let i = group.length - 1; i >= 0; i--) {
        const p = group[i];
        p.depth.clear();
        if (
          p.idle ||
          owner
            .outgoingAttacks()
            .some(
              (a) =>
                a.target().smallID() === p.target &&
                this.tracker.supplies(a, p.origin),
            )
        )
          continue;
        if (!p.retain()) group.splice(i, 1);
      }
      if (!group.length) this.paces.delete(id);
    }
  }

  snapshot() {
    return [...this.paces.values()].flatMap((group) =>
      group.map((p) => p.getState()),
    );
  }

  restore(paces: ReturnType<QuickAttackPace["getState"]>[] | undefined) {
    for (const data of paces ?? []) {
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
  }
}
