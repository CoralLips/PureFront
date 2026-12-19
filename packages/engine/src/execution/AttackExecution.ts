import { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import {
  DEFAULT_FOCUS_STRENGTH,
  Difficulty,
  MessageType,
  PlayerID,
  PlayerType,
  Relation,
  TerraNullius,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import type { QuickAttackReason } from "@openfront/engine-api/game/GameUpdates";
import { guardPaintKinds } from "@openfront/engine-api/game/QuickGuard";
import { renderTroops } from "@openfront/engine-lib/Format";
import { PseudoRandom } from "@openfront/engine-lib/PseudoRandom";
import {
  zInt,
  zNum,
  zPlayerRef,
  zRandom,
  zRef,
  zTile,
  zTiles,
} from "@openfront/engine-lib/snapshot/SnapshotType";
import { assertNever } from "@openfront/engine-lib/Util";
import { z } from "zod";
import {
  type AttackLogicInput,
  garrisonContrast,
} from "../configuration/EngineConfig";
import { AttackImpl } from "../game/AttackImpl";
import { Attack, Execution, Game, Player } from "../game/Game";
import {
  retryQuickEnclosure,
  settleDefeatedOrders,
  settleQuickGate,
} from "../game/QuickEnclosures";
import { execSnapshotType } from "../snapshot/ExecutionSnapshot";
import type {
  ExecRecord,
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";
import { AttackAdvance } from "./utils/AttackAdvance";
import {
  type AttackQueue,
  deployTroops,
  focusedQueue,
  issueHomeOrder,
  resolveContacts,
} from "./utils/AttackOrders";
import { FlatBinaryHeap } from "./utils/FlatBinaryHeap";
import { FocusedAttackQueue } from "./utils/FocusedAttackQueue";
import { attackPriority } from "./utils/QuickAttackPace";

const malusForRetreat = 25;
const paintSchema = z.enum(guardPaintKinds);
type Paint = z.infer<typeof paintSchema>;
export class AttackExecution implements Execution {
  private active: boolean = true;
  private toConquer: AttackQueue;
  private paint?: Paint;

  private random = new PseudoRandom(123);

  private target: Player | TerraNullius;

  private mg: Game;
  // Direct GameMap reference to skip the Game delegation hop in hot loops.
  private map: GameMap;

  private attack: Attack | null = null;

  // Cached smallIDs for integer owner comparisons in hot loops.
  private ownerSmallID: number;
  private targetSmallID: number;
  // Reusable neighbor buffers to avoid closures/allocation in hot loops.
  private nbuf: TileRef[] = [0, 0, 0, 0];
  private nbuf2: TileRef[] = [0, 0, 0, 0];

  constructor(
    private startTroops: number | null = null,
    private _owner: Player,
    private _targetID: PlayerID | null,
    private sourceTile: TileRef | null = null,
    private removeTroops: boolean = true,
    focus?: { map: GameMap; tile: TileRef; strength?: number; paint?: Paint },
  ) {
    this.paint = focus?.paint;
    this.toConquer = focus
      ? new FocusedAttackQueue(focus.map, focus.tile, focus.strength)
      : new FlatBinaryHeap();
  }

  // Keep a rejected start in input order, including across a save taken
  // before init. It has no target tile and must never dispatch troops.
  static rejectedStrokeStart(owner: Player, paint: "start" | "quick") {
    const order = new AttackExecution(0, owner, owner.id());
    order.paint = paint;
    return order;
  }

  public targetID(): PlayerID | null {
    return this._targetID;
  }

  isFlowOrder(): boolean {
    return this.sourceTile === null;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  private reject(reason: QuickAttackReason, availableTroops?: number) {
    this.active = false;
    if (this.paint === "start" || this.paint === "quick") {
      this.mg.troopFlow?.interruptStroke(this._owner);
      this.mg.flowV2?.interruptHoldStroke(this._owner);
    }
    const tile = focusedQueue(this.toConquer)?.focusTile;
    if (tile !== undefined && !this.paint)
      this.mg.troopFlow?.feedback.reject(
        this._owner,
        tile,
        reason,
        availableTroops,
      );
  }

  init(mg: Game, ticks: number) {
    if (!this.active) {
      return;
    }
    this.mg = mg;
    this.map = mg.map();

    if (this._targetID !== null && !mg.hasPlayer(this._targetID)) {
      console.warn(`target ${this._targetID} not found`);
      return this.reject("target_lost");
    }

    this.target =
      this._targetID === this.mg.terraNullius().id()
        ? mg.terraNullius()
        : mg.player(this._targetID);
    this.ownerSmallID = this._owner.smallID();
    this.targetSmallID = this.target.smallID();

    const focus = focusedQueue(this.toConquer);
    // Spatial Flow V2: route all land push & defense orders directly into FlowEngine.
    if (mg.flowV2 && this.sourceTile === null) {
      if (this._owner === this.target) {
        if (focus) {
          const troops =
            this.startTroops ??
            mg.config().attackAmount(this._owner, this._owner);
          mg.flowV2.issueHold(
            this._owner,
            focus.focusTile,
            troops,
            focus.focusStrength,
            this.paint,
          );
        } else if (this.paint === "start" || this.paint === "quick") {
          mg.flowV2.interruptHoldStroke(this._owner);
        }
        this.active = false;
        return;
      }
      if (!this.canLaunch()) {
        this.active = false;
        return;
      }
      const budget =
        this.startTroops ?? mg.config().attackAmount(this._owner, this.target);
      const strength = focus?.focusStrength ?? 0;
      const aim = focus?.focusTile;
      mg.flowV2.issuePush(
        this._owner,
        this.targetSmallID,
        budget,
        aim,
        strength,
        this._owner.type() === PlayerType.Human && this.startTroops !== null
          ? budget / Math.max(1, this._owner.troops())
          : undefined,
      );
      this.updateRelation();
      this.active = false;
      return;
    }
    if (
      focus &&
      !this.paint &&
      mg.troopFlow &&
      (!this.map.isLand(focus.focusTile) ||
        this.map.isImpassable(focus.focusTile))
    )
      return this.reject("no_path");
    const stale =
      focus && this.map.ownerID(focus.focusTile) !== this.targetSmallID;
    // A click can be overtaken between intent collection and dispatch.
    // Keep the original order's target. In particular never turn it into
    // a rally or start an unrelated attack along a different shore.
    const reinforcement =
      stale &&
      this.removeTroops &&
      this.sourceTile === null &&
      this.target !== this._owner &&
      this.map.ownerID(focus.focusTile) === this.ownerSmallID
        ? mg.troopFlow?.reinforcement(
            this._owner,
            this.targetSmallID,
            focus.focusTile,
            focus.focusStrength,
          )
        : undefined;
    if ((!focus && this.paint) || (stale && !reinforcement)) {
      return this.reject("target_lost");
    }

    if (this._owner === this.target) {
      issueHomeOrder(mg, this._owner, focus, this.startTroops, this.paint);
      this.active = false;
      return;
    }

    if (!this.canLaunch()) return this.reject("target_lost");

    this.startTroops ??= this.mg
      .config()
      .attackAmount(this._owner, this.target);
    const deployment = deployTroops(
      mg,
      this._owner,
      this.targetSmallID,
      this.startTroops,
      focus,
      this.removeTroops,
      this.sourceTile,
      reinforcement?.origin,
    );
    if (!deployment) return this.reject("no_path");
    const { flow, troops, front } = deployment;
    this.startTroops = troops;
    if (flow && !troops) {
      return this.reject(
        this._owner.troops() && !deployment.availableTroops
          ? "cut_off"
          : "insufficient_troops",
        deployment.availableTroops,
      );
    }
    this.attack = this._owner.createAttack(
      this.target,
      this.startTroops,
      this.sourceTile,
      new Set<TileRef>(),
    );

    if (front) flow?.register(this.attack, front);
    if (this.attack instanceof AttackImpl) this.attack.bindLabelQueue(focus);

    if (!reinforcement) {
      if (this.sourceTile !== null)
        this.addNeighbors(this.sourceTile, 0, this.defendingRegions());
      else this.refreshToConquer();
    }

    // Resolve the actual force on this front before meeting a counterattack.
    if (flow) {
      const merged =
        reinforcement || this.toConquer.size()
          ? flow.merge(this.attack, reinforcement?.attack)
          : null;
      if (!merged) {
        this.retreat(0, "no_path");
        return;
      }
      if (merged !== this.attack) {
        // The existing execution keeps its route, heap and front. Resolve
        // the reinforcement now, without scheduling that army a second time.
        this.attack = merged;
        this.active = false;
      }
      flow.feedback.dispatch(
        this.attack,
        !this.active,
        deployment.availableTroops,
      );
    }

    // Record stats
    this.mg.stats().attack(this._owner, this.target, this.startTroops);

    // Only the new troops can collide when reinforcing an existing order.
    const arriving = this.active ? this.attack.troops() : this.startTroops;
    if (
      !resolveContacts(this.attack, this._owner, this.target, arriving, flow)
    ) {
      this.active = false;
      return;
    }

    // Nothing next to the owner to conquer (no wilderness around them, or a
    // target they don't border): the attack doesn't happen. Held until the
    // next tick, the troops would sit out the regen step and come back free,
    // so one such attack per tick kept regen at its peak rate and refunded
    // past maxTroops.
    if (this.active && this.toConquer.size() === 0) {
      this.retreat();
      return;
    }

    // Only now is it known how large the attack the defender actually faces
    // is: a big assault is built by clicking repeatedly, and each click's
    // execution absorbs the earlier ones above. Recorded before the loops it
    // would measure one click, and would count an attack that cancelled out
    // and never landed.
    this.mg.stats().attackMaxIncoming(this.target, this.attack.troops());

    // A click inside a sealed pocket commits the actual post-merge force
    // before ordinary combat can spend it on the first tile.
    if (flow && focus && !reinforcement) {
      retryQuickEnclosure(mg, this.attack, focus.focusTile);
      if (!this.attack.isActive()) {
        this.active = false;
        return;
      }
    }
    this.updateRelation();
  }

  private canLaunch(): boolean {
    // ALLIANCE CHECK — block attacks on friendly (ally or same team)
    if (this.target.isPlayer()) {
      const targetPlayer = this.target as Player;
      if (this._owner.isFriendly(targetPlayer)) {
        console.warn(
          `${this._owner.displayName()} cannot attack ${targetPlayer.displayName()} because they are friendly (allied or same team)`,
        );
        return false;
      }
    }

    if (this.target && this.target.isPlayer()) {
      const targetPlayer = this.target as Player;
      if (
        targetPlayer.type() !== PlayerType.Bot &&
        this._owner.type() !== PlayerType.Bot
      ) {
        // Don't let bots embargo since they can't trade anyway.
        targetPlayer.addEmbargo(this._owner, true);
        this.rejectIncomingAllianceRequests(targetPlayer);
      }
    }

    if (this.target.isPlayer() && !this._owner.canAttackPlayer(this.target)) {
      return false;
    }
    return true;
  }

  private updateRelation() {
    if (!this.target.isPlayer()) return;
    const difficulty = this.mg.config().gameConfig().difficulty;
    // Hitting back at whoever just attacked us doesn't anger them, except on Easy
    if (
      difficulty !== Difficulty.Easy &&
      this._owner.relation(this.target) === Relation.Hostile
    ) {
      return;
    }
    let relationChange: number;
    switch (difficulty) {
      case Difficulty.Easy:
        relationChange = -60;
        break;
      case Difficulty.Medium:
        relationChange = -70;
        break;
      case Difficulty.Hard:
        relationChange = -80;
        break;
      case Difficulty.Impossible:
        relationChange = -100;
        break;
      default:
        assertNever(difficulty);
    }
    this.target.updateRelation(this._owner, relationChange);
  }

  private defendingRegions() {
    return this.target.isPlayer()
      ? this.mg.troopFlow?.detachedDefense(this.target)
      : undefined;
  }

  private refreshToConquer() {
    if (this.attack === null) {
      throw new Error("Attack not initialized");
    }

    this.toConquer.clear();
    this.attack.clearBorder();
    const flow = this.mg.troopFlow;
    const attack = this.attack;
    const focus = focusedQueue(this.toConquer);
    if (focus) {
      focus.prepare(
        this.mg,
        this._owner.borderTiles(),
        this.targetSmallID,
        flow && ((tile) => flow.supplies(attack, tile)),
      );
    }
    const regions = this.defendingRegions();
    // forEach over the dense storage — the values() generator showed up in long-game profiles
    this._owner.borderTiles().forEach((tile) => {
      if (!flow || flow.supplies(attack, tile))
        this.addNeighbors(tile, 0, regions);
    });
  }

  private retreat(
    malusPercent = 0,
    reason: QuickAttackReason = "completed",
    contact?: TileRef,
  ) {
    if (this.attack === null) {
      throw new Error("Attack not initialized");
    }

    const deaths = this.attack.troops() * (malusPercent / 100);
    if (deaths) {
      this.mg.displayMessage(
        "events_display.attack_cancelled_retreat",
        MessageType.ATTACK_CANCELLED,
        this._owner.id(),
        undefined,
        { troops: renderTroops(deaths) },
      );
    }
    if (this.removeTroops === false && this.sourceTile === null) {
      // startTroops are always added to attack troops at init but not always removed from owner troops
      // subtract startTroops from attack troops so we don't give back startTroops to owner that were never removed
      // boat attacks (sourceTile !== null) are the exception: troops were removed at departure and must be returned after attack still
      this.attack.setTroops(this.attack.troops() - (this.startTroops ?? 0));
    }

    const survivors = this.attack.troops() - deaths;
    const flow = this.mg.troopFlow;
    const returned = flow?.refund(
      this.attack,
      survivors,
      reason,
      contact,
      focusedQueue(this.toConquer)?.source,
    );
    if (!flow) this._owner.addTroops(survivors);
    this.attack.delete();
    this.active = false;

    // Not all retreats are canceled attacks
    if (this.attack.retreated()) {
      // Record stats
      this.mg
        .stats()
        .attackCancel(this._owner, this.target, returned ?? survivors);
    }
  }

  tick(ticks: number) {
    if (this.attack === null) {
      throw new Error("Attack not initialized");
    }
    // A discarded order may still have a pending retreat execution.
    // Never pay it a second time or keep ticking a deleted order forever.
    if (this.mg.troopFlow && !this.attack.isActive()) {
      this.active = false;
      return;
    }
    let troopCount = this.attack.troops(); // cache troop count
    const targetIsPlayer = this.target.isPlayer(); // cache target type
    const targetPlayer = targetIsPlayer ? (this.target as Player) : null; // cache target player

    if (this.attack.retreated()) {
      if (targetIsPlayer) {
        this.retreat(malusForRetreat);
      } else {
        this.retreat();
      }
      this.active = false;
      return;
    }

    if (this.attack.retreating()) {
      return;
    }

    if (!this.attack.isActive()) {
      this.active = false;
      return;
    }

    if (targetPlayer && this._owner.isFriendly(targetPlayer)) {
      // In this case a new alliance was created AFTER the attack started.
      this.retreat(0, "target_lost");
      return;
    }

    const attack = this.attack;
    const advance = new AttackAdvance(
      {
        game: this.mg,
        map: this.map,
        attack,
        owner: this._owner,
        ownerID: this.ownerSmallID,
        targetID: this.targetSmallID,
        targetPlayer,
        queue: this.toConquer,
        paidLandOrder: this.removeTroops && this.sourceTile === null,
        neighbors: this.nbuf,
        refresh: () => this.refreshToConquer(),
        addNeighbors: (tile) => this.addNeighbors(tile),
      },
      ticks,
      this.random,
      troopCount,
    );
    const { flow } = advance;
    const focus =
      flow && targetPlayer
        ? (focusedQueue(this.toConquer)?.focusStrength ?? 0) / 100
        : 0;
    while (advance.hasTime) {
      if (troopCount < 1) {
        flow?.feedback.end(attack, "completed");
        this.attack.delete();
        this.active = false;
        return;
      }

      const tileToConquer = advance.next();
      if (tileToConquer === "done") break;
      if (tileToConquer === "retreat") {
        const aim = focusedQueue(this.toConquer)?.focusTile;
        const owner = aim === undefined ? undefined : this.map.ownerID(aim);
        const completed =
          owner === this.ownerSmallID || targetPlayer?.numTilesOwned() === 0;
        this.retreat(
          0,
          completed
            ? "completed"
            : owner === this.targetSmallID
              ? "no_path"
              : "target_lost",
        );
        return;
      }

      // Focus chooses the next tile. Combat always uses the real armies.
      const input = this.attackLogicInput(
        advance.force(troopCount),
        tileToConquer,
        advance.frontage(),
        focus,
        advance.detached?.(tileToConquer),
        advance.preparedShare(tileToConquer),
      );
      const {
        attackerTroopLoss: cost,
        defenderTroopLoss,
        tickFraction,
      } = this.mg.config().attackLogic(input);
      // Quick orders must pay for the entire tile, at the original price.
      if (flow && troopCount < cost) {
        this.retreat(0, "insufficient_troops", tileToConquer);
        return;
      }
      if (advance.yieldLastTile(tileToConquer, tickFraction)) break;
      advance.reach(tileToConquer);
      this.addNeighbors(tileToConquer, advance.arrival, advance.detached);
      advance.spend(input.attackTroops, tickFraction);
      troopCount -= cost;
      this.attack.setTroops(troopCount);
      if (targetPlayer) {
        const lost = targetPlayer.removeTroops(defenderTroopLoss);
        flow?.lost(targetPlayer, tileToConquer, lost);
      }
      this._owner.conquer(tileToConquer);
      advance.advanced(tileToConquer, cost, tickFraction);
      if (flow) {
        const d = input.defender;
        const contrast =
          d?.garrison === undefined
            ? 0
            : garrisonContrast(d.garrison, d.troops / d.numTiles);
        flow.feedback.advance(attack, tileToConquer, cost, 1, contrast);
      }
      this.handleDeadDefender();
      // Settle on the closing step. A fast wave can otherwise spend the
      // pocket's budget outside its walls during the rest of this tick.
      if (flow) {
        const sealed = settleQuickGate(this.mg, this._owner, tileToConquer);
        if (targetPlayer && !targetPlayer.numTilesOwned() && attack.isActive())
          settleDefeatedOrders(this.mg, targetPlayer);
        if (!attack.isActive()) {
          this.active = false;
          return;
        }
        if (sealed) troopCount = this.attack.troops();
      }
    }
    if (flow && troopCount < 1) {
      flow.feedback.end(attack, "completed");
      attack.delete();
      this.active = false;
      return;
    }
    advance.finish();
  }

  private attackLogicInput(
    attackTroops: number,
    tile: TileRef,
    borderSize: number,
    focus: number,
    region?: { troops: number; numTiles: number },
    preparedShare?: number,
  ): AttackLogicInput {
    const defender = this.target.isPlayer() ? this.target : null;
    // Same test as scanning nearbyUnits() for a post owned by the defender
    // (active, not under construction, within range), without building a
    // result array per conquered tile — this runs for every tile of every
    // attack on the map.
    const defenderHasDefensePost =
      defender !== null &&
      this.mg.hasUnitNearby(
        tile,
        this.mg.config().defensePostRange(),
        UnitType.DefensePost,
        defender.id(),
      );
    return {
      terrain: this.map.terrainType(tile),
      attackTroops,
      ...(focus && { focus }),
      ...(preparedShare && { preparedShare }),
      attacker: {
        type: this._owner.type(),
        numTiles: this._owner.numTilesOwned(),
      },
      defender:
        defender === null
          ? null
          : {
              type: defender.type(),
              numTiles: region?.numTiles ?? defender.numTilesOwned(),
              troops: region?.troops ?? defender.troops(),
              garrison: this.mg.troopFlow?.defenseAt(defender, tile, region),
              isTraitor: defender.isTraitor(),
              isDisconnectedTeammate:
                defender.isDisconnected() && this._owner.isOnSameTeam(defender),
            },
      defenderHasDefensePost,
      falloutRatio: this.mg.hasFallout(tile)
        ? this.mg.numTilesWithFallout() / this.mg.numLandTiles()
        : null,
      borderSize,
    };
  }

  private rejectIncomingAllianceRequests(target: Player) {
    const request = this._owner
      .incomingAllianceRequests()
      .find((ar) => ar.requestor() === target);
    if (request !== undefined) {
      request.reject();
    }
  }

  private addNeighbors(
    tile: TileRef,
    arrival = 0,
    regions?: AttackAdvance["detached"],
  ) {
    if (this.attack === null) {
      throw new Error("Attack not initialized");
    }

    const tickNow = this.mg.ticks(); // cache tick
    const defender =
      this.mg.troopFlow && this.target.isPlayer() ? this.target : null;
    const focus = focusedQueue(this.toConquer);
    const broad = focus ? 1 - focus.focusStrength / 100 : 1;
    const pausedArrival = arrival && focus ? focus.takePaused(tile) : undefined;

    const numNeighbors = this.map.neighbors4(tile, this.nbuf);
    for (let i = 0; i < numNeighbors; i++) {
      const neighbor = this.nbuf[i];
      if (
        this.map.isWater(neighbor) ||
        this.map.isImpassable(neighbor) ||
        this.map.ownerID(neighbor) !== this.targetSmallID
      ) {
        continue;
      }
      this.attack.addBorderTile(neighbor);
      let numOwnedByMe = 0;
      const numInner = this.map.neighbors4(neighbor, this.nbuf2);
      for (let j = 0; j < numInner; j++) {
        if (this.map.ownerID(this.nbuf2[j]) === this.ownerSmallID) {
          numOwnedByMe++;
        }
      }

      let priority = attackPriority(
        this.map.terrainType(neighbor),
        numOwnedByMe,
        this.random,
        tickNow,
      );
      // On a broad front one strong point should bend the line, not slow
      // every flank equally. This changes only which contact is reached
      // first; costs and time are charged once, against live defenders.
      if (defender && broad > 0) {
        const region = regions?.(neighbor);
        const local = this.mg.troopFlow!.defenseAt(defender, neighbor, region);
        if (local !== undefined) {
          const resistance = garrisonContrast(
            local,
            region
              ? region.troops / region.numTiles
              : defender.troops() / defender.numTilesOwned(),
          );
          priority +=
            broad *
            Math.max(5, priority - tickNow) *
            resistance *
            (resistance > 0 ? 1 : 0.28);
        }
      }
      this.toConquer.enqueue(
        neighbor,
        priority,
        tickNow,
        arrival,
        pausedArrival,
      );
    }
  }

  private handleDeadDefender() {
    if (!(this.target.isPlayer() && this.target.numTilesOwned() < 100)) return;
    const target: Player = this.target;
    // No free transfer of the last 99 tiles. In quick play the last pocket
    // either falls to a funded encirclement or is taken by normal combat.
    if (this.mg.troopFlow && target.numTilesOwned() > 0) return;

    this.mg.conquerPlayer(this._owner, target);

    const MAX_PASSES = 100;
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      let progressed = false;
      for (const tile of target.tiles()) {
        let borders = false;
        this.mg.forEachNeighbor(tile, (t) => {
          if (!borders && this.mg.owner(t) === this._owner) {
            borders = true;
          }
        });
        if (borders) {
          this._owner.conquer(tile);
          progressed = true;
        } else {
          let captured = false;
          this.mg.forEachNeighbor(tile, (neighbor) => {
            if (captured) return;
            const no = this.mg.owner(neighbor);
            if (no.isPlayer() && no !== target && !no.isFriendly(target)) {
              this.mg.player(no.id()).conquer(tile);
              captured = true;
            }
          });
          if (captured) progressed = true;
        }
      }
      if (!progressed) break;
    }
  }

  owner(): Player {
    return this._owner;
  }

  isActive(): boolean {
    return this.active;
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return AttackExecutionSnapshot.write({
      active: this.active,
      initialized: this.mg !== undefined,
      toConquer: this.toConquer.getState(),
      random: w.random(this.random),
      target: this.target === undefined ? null : w.owner(this.target),
      attack: this.attack === null ? null : w.attack(this.attack),
      startTroops: this.startTroops,
      owner: w.player(this._owner),
      targetID: this._targetID,
      sourceTile: this.sourceTile,
      removeTroops: this.removeTroops,
      ...(this.paint && { paint: this.paint }),
    });
  }

  restoreSnapshot(s: AttackExecutionState, r: SnapshotReader): void {
    this.active = s.active;
    const normal = FlatBinaryHeap.fromState(s.toConquer);
    this.toConquer = s.toConquer.focus
      ? FocusedAttackQueue.fromState(r.game.map(), normal, s.toConquer.focus)
      : normal;
    this.random = r.random(s.random);
    if (s.initialized) {
      this.mg = r.game;
      this.map = r.game.map();
    }
    if (s.target !== null) {
      this.target = r.owner(s.target);
      // Set together with target in init(); small ids are the stored refs.
      this.ownerSmallID = s.owner;
      this.targetSmallID = s.target;
    }
    this.attack = s.attack === null ? null : r.attack(s.attack);
    if (this.active && this.attack instanceof AttackImpl)
      this.attack.bindLabelQueue(focusedQueue(this.toConquer));
    // Scratch buffers, overwritten before every read.
    this.nbuf = [0, 0, 0, 0];
    this.nbuf2 = [0, 0, 0, 0];
    this.startTroops = s.startTroops;
    this._owner = r.player(s.owner);
    this._targetID = s.targetID;
    this.sourceTile = s.sourceTile;
    this.removeTroops = s.removeTroops;
    this.paint = s.paint;
  }
}

// Exact heap layout: ties between equal priorities dequeue by position.
const HeapStateSchema = z.object({
  pri: z.custom<Float32Array>(
    (v) => v instanceof Float32Array,
    "expected float32s",
  ),
  tiles: zTiles(),
  capacity: zInt(),
});

const AttackExecutionStateSchema = z.object({
  active: z.boolean(),
  initialized: z.boolean(),
  toConquer: HeapStateSchema.extend({
    focus: z
      .object({
        tile: zTile(),
        strength: zInt().min(0).max(100),
        anchor: zTile().nullable(),
        origin: zTile().nullable(),
        radius: z.number().positive(),
        route: zTiles().optional(),
        paused: z.array(z.tuple([zTile(), z.number()])).optional(),
        arrived: z.boolean().optional(),
      })
      .optional(),
  }),
  random: zRandom(),
  /** Null until init() resolves the target. */
  target: zPlayerRef().nullable(),
  attack: zRef().nullable(),
  startTroops: zNum().nullable(),
  owner: zPlayerRef(),
  targetID: z.string().nullable(),
  sourceTile: zTile().nullable(),
  removeTroops: z.boolean(),
  paint: paintSchema.optional(),
});
type AttackExecutionState = z.infer<typeof AttackExecutionStateSchema>;

export const AttackExecutionSnapshot = execSnapshotType({
  name: "Attack",
  version: 6,
  migrations: {
    // v1 used only the ordinary heap, which is still the default.
    1: (data) => data,
    // v2/v3 kept every candidate in the ordinary heap. Resume that heap
    // directly; an order in flight should not chase its old tip.
    2: (data) => data,
    3: (data) => {
      const focus = data?.toConquer?.focus;
      if (!focus) return data;
      return {
        ...data,
        toConquer: {
          ...data.toConquer,
          focus: {
            tile: focus.tile,
            strength: DEFAULT_FOCUS_STRENGTH,
            anchor: null,
            radiusSquared: 1,
          },
        },
      };
    },
    // v4 kept the initial target-side anchor but not its adjacent source.
    // Aim from that anchor so passing the click cannot reverse an old order.
    4: (data) => {
      const focus = data?.toConquer?.focus;
      if (!focus) return data;
      return {
        ...data,
        toConquer: {
          ...data.toConquer,
          focus: {
            tile: focus.tile,
            strength: focus.strength,
            anchor: focus.anchor ?? null,
            origin: focus.anchor ?? null,
            radius: Math.sqrt(focus.radiusSquared ?? 1),
          },
        },
      };
    },
    // v5 had one broad front. A legacy full-focus order is re-seeded from
    // its live contact on the next tick. Other orders keep their exact heap.
    5: (data) => data,
  },
  schema: AttackExecutionStateSchema,
  cls: () => AttackExecution,
});
