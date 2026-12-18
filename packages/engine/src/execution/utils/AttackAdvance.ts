import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import type { PseudoRandom } from "@openfront/engine-lib/PseudoRandom";
import type { Attack, Game, Player } from "../../game/Game";
import type { QuickTroopFlow } from "../../game/QuickTroopFlow";
import { type AttackQueue, focusedQueue } from "./AttackOrders";
import { FocusedAttackQueue } from "./FocusedAttackQueue";
import { combatStride } from "./QuickAttackPace";
import { MARCH_DISTANCE, WildernessAdvance } from "./WildernessAdvance";

interface AdvanceContext {
  game: Game;
  map: GameMap;
  attack: Attack;
  owner: Player;
  ownerID: number;
  targetID: number;
  targetPlayer: Player | null;
  queue: AttackQueue;
  paidLandOrder: boolean;
  neighbors: TileRef[];
  refresh(): void;
  addNeighbors(tile: TileRef): void;
}

// One tick, one order. Queue ordering, travel depth, and the shared combat
// clock stay together. No extra object is allocated per visited tile.
export class AttackAdvance {
  readonly flow: QuickTroopFlow | undefined;
  private readonly focus: FocusedAttackQueue | undefined;
  private readonly wild: QuickTroopFlow | undefined;
  private readonly advanceLimit: number;
  private readonly depth: Map<TileRef, number> | undefined;
  private readonly share: ReturnType<QuickTroopFlow["beginAdvance"]>;
  private readonly detached: ReturnType<QuickTroopFlow["detachedDefense"]>;
  private readonly jitter: number;
  private readonly borderSize: number;
  private wave: WildernessAdvance | undefined;
  private deferred?: number[];
  private rescanned = false;
  // A temporary interception must not shrink the arrival radius of a disk.
  private blocked?: Map<TileRef, number>;
  private contestedOnly = false;
  private steps = 0;
  private tickBudget: number;
  arrival = 0;

  constructor(
    private readonly ctx: AdvanceContext,
    private readonly ticks: number,
    random: PseudoRandom,
    troopCount: number,
  ) {
    const { game, attack, targetPlayer, paidLandOrder, addNeighbors } = ctx;
    const flow = game.troopFlow;
    this.flow = flow;
    this.focus = focusedQueue(ctx.queue);
    this.syncQueue();
    const wild = flow && !targetPlayer && paidLandOrder ? flow : undefined;
    this.wild = wild;
    this.advanceLimit = wild
      ? MARCH_DISTANCE
      : flow
        ? combatStride(troopCount)
        : Infinity;
    flow?.track(attack);
    const spread = !this.focus || this.focus.focusStrength < 100;
    const openings = wild?.wildernessOpenings(attack);
    if (openings && spread) for (const source of openings) addNeighbors(source);
    this.jitter = random.nextInt(0, 5);
    this.share = targetPlayer ? flow?.beginAdvance(attack, ticks) : undefined;
    this.depth =
      wild?.wildernessDepth ??
      this.share?.pace.depth ??
      (flow ? new Map<TileRef, number>() : undefined);
    this.detached = targetPlayer
      ? flow?.detachedDefense(targetPlayer)
      : undefined;
    this.wave = this.measure();
    this.borderSize = attack.borderSize() + this.jitter;
    this.tickBudget = this.share?.time ?? 1;
  }

  private syncQueue() {
    const { focus, flow } = this;
    if (!focus) return;
    const { attack, targetID, targetPlayer, refresh } = this.ctx;
    if (focus.needsReseed) refresh();
    if (
      flow &&
      targetPlayer &&
      focus.syncArrival(attack, targetID, (t) => flow.supplies(attack, t))
    )
      refresh();
  }

  private measure() {
    const { map, attack, queue } = this.ctx;
    return this.wild
      ? new WildernessAdvance(map, attack, queue, this.wild)
      : undefined;
  }

  get hasTime() {
    return this.tickBudget > 0;
  }

  // Keep the closing order available for this tick's pocket settlement.
  // A refreshed classic queue still retreats; a quick retry can continue.
  private emptyQueue(): "done" | "retry" | "retreat" {
    const { targetPlayer, targetID, refresh, queue } = this.ctx;
    if (
      this.deferred ||
      (this.flow && this.tickBudget < (this.share?.time ?? 1))
    )
      return "done";
    if (this.blocked) {
      // Once, when the entire turn is contested, resolve right of way
      // using survivors. Otherwise leave the contact for the next tick.
      if (this.contestedOnly) return "done";
      this.contestedOnly = true;
      this.restoreBlocked();
      return "retry";
    }
    if (
      this.flow &&
      !this.rescanned &&
      (targetPlayer
        ? this.focus?.retryEnemy(targetID)
        : !this.focus || this.focus.retryWilderness())
    ) {
      this.rescanned = true;
      refresh();
      if (queue.size()) {
        this.wave = this.measure();
        return "retry";
      }
    } else if (!this.flow) refresh();
    return "retreat";
  }

  next(): TileRef | "done" | "retreat" {
    const { queue, attack, map, neighbors, ownerID, targetID } = this.ctx;
    const { depth, advanceLimit, flow, focus } = this;
    for (;;) {
      if (!queue.size()) {
        const result = this.emptyQueue();
        if (result === "retry") continue;
        return result;
      }
      const wave = this.wave;
      const arrival = queue.peekPriority();
      if (wave && arrival > wave.lastArrival && this.tickBudget < 1)
        return "done";
      if (
        this.deferred &&
        focus?.beyondArrival(arrival, this.deferred[0], advanceLimit)
      )
        return "done";
      const tileToConquer = queue.dequeue();
      attack.removeBorderTile(tileToConquer);
      let steps = Infinity;
      const numNeighbors = map.neighbors4(tileToConquer, neighbors);
      for (let i = 0; i < numNeighbors; i++) {
        if (
          map.ownerID(neighbors[i]) === ownerID &&
          (!flow || flow.supplies(attack, neighbors[i]))
        ) {
          const distance = depth?.get(neighbors[i]) ?? 0;
          steps = Math.min(steps, distance + 1);
          if (steps === 1) break;
        }
      }
      if (map.ownerID(tileToConquer) !== targetID || steps === Infinity) {
        continue;
      }
      if (!map.isLand(tileToConquer) || map.isImpassable(tileToConquer)) {
        continue;
      }
      if (flow?.blockedByCounter(attack, tileToConquer, this.contestedOnly)) {
        // A cell can be queued from multiple neighbours. Retain its best
        // priority only once, without paying for the cell or another clash.
        this.blocked ??= new Map();
        if (!this.blocked.has(tileToConquer))
          this.blocked.set(tileToConquer, arrival);
        continue;
      }
      if (steps > advanceLimit) {
        (this.deferred ??= []).push(tileToConquer, arrival);
        continue;
      }
      this.contestedOnly = false;
      this.steps = steps;
      this.arrival = arrival;
      return tileToConquer;
    }
  }

  force(troops: number) {
    return troops + (this.wave?.otherTroops ?? 0);
  }

  frontage() {
    return (
      this.share?.borderSize ??
      (this.wave ? this.wave.frontage + this.jitter : this.borderSize)
    );
  }

  region(tile: TileRef) {
    return this.detached?.(tile);
  }

  preparedShare(tile: TileRef) {
    return this.ctx.targetPlayer && this.flow
      ? this.flow.preparedShare(this.ctx.attack, tile)
      : 0;
  }

  // Requeue without paying or moving if the shared clock must leave a
  // final step to another column. Depth-limited tiles use the same queue.
  yieldLastTile(tile: TileRef, fraction: number) {
    if (!this.share?.pace.yieldLastTile(fraction)) return false;
    (this.deferred ??= []).push(tile, this.arrival);
    return true;
  }

  reach(tile: TileRef) {
    this.depth?.set(tile, this.steps);
    if (
      this.flow &&
      this.ctx.targetPlayer &&
      this.focus &&
      tile === this.focus.focusTile
    )
      this.focus.arrive(this.ctx.targetID);
  }

  spend(troops: number, tickFraction: number) {
    this.tickBudget -=
      this.wave?.fraction(troops, tickFraction) ?? tickFraction;
  }

  advanced(tile: TileRef, cost: number, tickFraction: number) {
    this.share?.pace.advance(tile, this.ticks, tickFraction);
    this.flow?.advanced(this.ctx.attack, tile, cost);
  }

  private requeue(tile: TileRef, priority: number) {
    const { map, attack, targetID, queue } = this.ctx;
    if (map.ownerID(tile) !== targetID) return;
    attack.addBorderTile(tile);
    if (queue instanceof FocusedAttackQueue) queue.requeue(tile, priority);
    else queue.enqueue(tile, priority);
  }

  private restoreBlocked() {
    if (!this.blocked) return;
    for (const [tile, priority] of this.blocked) this.requeue(tile, priority);
    this.blocked = undefined;
  }

  finish() {
    this.flow?.feedback.wait(
      this.ctx.attack,
      this.blocked?.keys().next().value,
    );
    this.restoreBlocked();
    const { deferred } = this;
    if (!deferred) return;
    for (let i = 0; i < deferred.length; i += 2)
      this.requeue(deferred[i], deferred[i + 1]);
  }
}
