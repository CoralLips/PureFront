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
import { Attack, Execution, Game, Player } from "../game/Game";
import { retryQuickEnclosure, settleQuickGate } from "../game/QuickEnclosures";
import { execSnapshotType } from "../snapshot/ExecutionSnapshot";
import type {
  ExecRecord,
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";
import { FlatBinaryHeap } from "./utils/FlatBinaryHeap";
import { FocusedAttackQueue } from "./utils/FocusedAttackQueue";
import { attackPriority, combatStride } from "./utils/QuickAttackPace";
import { MARCH_DISTANCE, WildernessAdvance } from "./utils/WildernessAdvance";

const malusForRetreat = 25;
const paintSchema = z.enum(guardPaintKinds);
type Paint = z.infer<typeof paintSchema>;
export class AttackExecution implements Execution {
  private active: boolean = true;
  private toConquer: FlatBinaryHeap | FocusedAttackQueue;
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

  public targetID(): PlayerID | null {
    return this._targetID;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  init(mg: Game, ticks: number) {
    if (!this.active) {
      return;
    }
    this.mg = mg;
    this.map = mg.map();

    if (this._targetID !== null && !mg.hasPlayer(this._targetID)) {
      console.warn(`target ${this._targetID} not found`);
      this.active = false;
      return;
    }

    this.target =
      this._targetID === this.mg.terraNullius().id()
        ? mg.terraNullius()
        : mg.player(this._targetID);
    this.ownerSmallID = this._owner.smallID();
    this.targetSmallID = this.target.smallID();

    // An earlier attack can take the clicked tile on this very tick.
    // Drop stale orders before spending troops or merging an existing front.
    if (
      this.toConquer instanceof FocusedAttackQueue &&
      this.map.ownerID(this.toConquer.focusTile) !== this.targetSmallID
    ) {
      this.active = false;
      return;
    }

    if (this._owner === this.target) {
      if (mg.troopFlow && this.toConquer instanceof FocusedAttackQueue) {
        const troops =
          this.startTroops ??
          mg.config().attackAmount(this._owner, this.target);
        if (this.paint)
          mg.troopFlow.paint(
            this._owner,
            this.toConquer.focusTile,
            troops,
            this.toConquer.focusStrength,
            this.paint,
          );
        else
          mg.troopFlow.rally(
            this._owner,
            this.toConquer.focusTile,
            troops,
            this.toConquer.focusStrength,
          );
      } else {
        console.error(`Player ${this._owner} cannot attack itself`);
      }
      this.active = false;
      return;
    }

    // ALLIANCE CHECK — block attacks on friendly (ally or same team)
    if (this.target.isPlayer()) {
      const targetPlayer = this.target as Player;
      if (this._owner.isFriendly(targetPlayer)) {
        console.warn(
          `${this._owner.displayName()} cannot attack ${targetPlayer.displayName()} because they are friendly (allied or same team)`,
        );
        this.active = false;
        return;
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
      this.active = false;
      return;
    }

    this.startTroops ??= this.mg
      .config()
      .attackAmount(this._owner, this.target);
    const flow =
      this.removeTroops && this.sourceTile === null ? mg.troopFlow : undefined;
    let dispatch;
    if (flow) {
      const focus =
        this.toConquer instanceof FocusedAttackQueue ? this.toConquer : null;
      focus?.prepare(mg, this._owner.borderTiles(), this.targetSmallID);
      const origin = focus
        ? focus.source
        : flow.contact(this._owner, this.targetSmallID);
      if (origin === null) {
        this.active = false;
        return;
      }
      dispatch = flow.dispatch(
        this._owner,
        this.startTroops,
        origin,
        focus?.focusStrength ?? 0,
        focus?.frontRadius ?? Math.sqrt(this._owner.numTilesOwned()) * 0.25,
        focus?.focusTile,
      );
      this.startTroops = dispatch.troops;
      if (!this.startTroops) {
        this.active = false;
        return;
      }
    } else if (this.removeTroops) {
      this.startTroops = Math.min(this._owner.troops(), this.startTroops);
      // Take the amount that was actually deducted, not the amount asked for.
      // removeTroops() floors, so a fractional request leaves the attack
      // holding troops the owner never paid for — and retreat refunds the
      // combined total, turning the leftover fractions into free troops.
      this.startTroops = this._owner.removeTroops(this.startTroops);
    }
    this.attack = this._owner.createAttack(
      this.target,
      this.startTroops,
      this.sourceTile,
      new Set<TileRef>(),
    );

    if (dispatch?.front) flow?.register(this.attack, dispatch.front);

    if (this.sourceTile !== null) {
      this.addNeighbors(this.sourceTile);
    } else {
      this.refreshToConquer();
    }

    // Resolve the actual force on this front before meeting a counterattack.
    if (flow) {
      const merged = this.toConquer.size() ? flow.merge(this.attack) : null;
      if (!merged) {
        this.retreat();
        return;
      }
      if (merged !== this.attack) {
        // The existing execution keeps its route, heap and front. Resolve
        // the reinforcement now, without scheduling that army a second time.
        this.attack = merged;
        this.active = false;
      }
    }

    // Record stats
    this.mg.stats().attack(this._owner, this.target, this.startTroops);

    // A same-line reinforcement may collide only with the troops it
    // brought. A genuine change of front brings the whole redirected army.
    let arriving = this.active ? this.attack.troops() : this.startTroops;
    for (const incoming of this._owner.incomingAttacks()) {
      if (incoming.attacker() === this.target) {
        if (!flow) {
          if (incoming.troops() > this.attack.troops()) {
            incoming.setTroops(incoming.troops() - this.attack.troops());
            this.attack.delete();
            this.active = false;
            return;
          }
          this.attack.setTroops(this.attack.troops() - incoming.troops());
          incoming.delete();
          continue;
        }
        if (incoming.retreating() || incoming.retreated()) continue;
        const contact = flow.collide(this.attack, incoming);
        // After a partial clash, the same fraction of the smaller army
        // has already fought. A split command must have the same result
        // as sending all its soldiers together on this line.
        const carried = this.attack.troops() - arriving;
        const unopposed = Math.max(0, incoming.troops() - carried);
        const offset = Math.min(unopposed, arriving) * contact;
        arriving -= offset;
        incoming.setTroops(incoming.troops() - offset);
        this.attack.setTroops(this.attack.troops() - offset);
        if (incoming.troops() === 0) incoming.delete();
        if (this.attack.troops() === 0) {
          this.attack.delete();
          this.active = false;
          return;
        }
      }
    }
    if (!flow && this.attack.sourceTile() === null) {
      for (const outgoing of this._owner.outgoingAttacks()) {
        if (
          outgoing !== this.attack &&
          outgoing.target() === this.attack.target()
        ) {
          this.attack.setTroops(this.attack.troops() + outgoing.troops());
          outgoing.delete();
        }
      }
    }

    // Nothing next to the owner to conquer (no wilderness around them, or a
    // target they don't border): the attack doesn't happen. Held until the
    // next tick, the troops would sit out the regen step and come back free,
    // so one such attack per tick kept regen at its peak rate and refunded
    // past maxTroops.
    if (this.toConquer.size() === 0) {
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
    if (flow && this.toConquer instanceof FocusedAttackQueue) {
      retryQuickEnclosure(mg, this.attack, this.toConquer.focusTile);
      if (!this.attack.isActive()) {
        this.active = false;
        return;
      }
    }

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

  private refreshToConquer() {
    if (this.attack === null) {
      throw new Error("Attack not initialized");
    }

    this.toConquer.clear();
    this.attack.clearBorder();
    const flow = this.mg.troopFlow;
    const attack = this.attack;
    if (this.toConquer instanceof FocusedAttackQueue) {
      this.toConquer.prepare(
        this.mg,
        this._owner.borderTiles(),
        this.targetSmallID,
        flow && ((tile) => flow.supplies(attack, tile)),
      );
    }
    // forEach over the dense storage — the values() generator showed up in long-game profiles
    this._owner.borderTiles().forEach((tile) => {
      if (!flow || flow.supplies(attack, tile)) this.addNeighbors(tile);
    });
  }

  private retreat(malusPercent = 0) {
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
    if (this.mg.troopFlow) this.mg.troopFlow.refund(this.attack, survivors);
    else this._owner.addTroops(survivors);
    this.attack.delete();
    this.active = false;

    // Not all retreats are canceled attacks
    if (this.attack.retreated()) {
      // Record stats
      this.mg.stats().attackCancel(this._owner, this.target, survivors);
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
      this.retreat();
      return;
    }

    const flow = this.mg.troopFlow;
    if (this.toConquer instanceof FocusedAttackQueue) {
      const strength =
        this._owner.type() === PlayerType.Human
          ? this.mg.config().quickFocusStrength
          : undefined;
      if (
        (strength !== undefined &&
          this.toConquer.changeStrength(strength, this.targetSmallID)) ||
        this.toConquer.needsReseed
      ) {
        this.refreshToConquer();
      }
    }
    const attack = this.attack;
    if (
      flow &&
      targetPlayer &&
      this.toConquer instanceof FocusedAttackQueue &&
      this.toConquer.syncArrival(attack, this.targetSmallID, (t) =>
        flow.supplies(attack, t),
      )
    ) {
      this.refreshToConquer();
    }
    const wild =
      flow && !targetPlayer && this.removeTroops && this.sourceTile === null
        ? flow
        : undefined;
    const advanceLimit = wild
      ? MARCH_DISTANCE
      : flow
        ? combatStride(troopCount)
        : Infinity;
    const depth =
      wild?.wildernessDepth ?? (flow ? new Map<TileRef, number>() : undefined);
    let deferred: number[] | undefined;
    flow?.track(attack);
    const spread =
      !(this.toConquer instanceof FocusedAttackQueue) ||
      this.toConquer.focusStrength < 100;
    const openings = wild?.wildernessOpenings(attack);
    if (openings && spread)
      for (const source of openings) this.addNeighbors(source);
    const jitter = this.random.nextInt(0, 5);
    const share = targetPlayer ? flow?.beginAdvance(attack, ticks) : undefined;
    const detached = targetPlayer
      ? flow?.detachedDefense(targetPlayer)
      : undefined;
    const measure = () =>
      wild
        ? new WildernessAdvance(this.map, attack, this.toConquer, wild)
        : undefined;
    let wave = measure();
    const borderSize = attack.borderSize() + jitter;
    let rescanned = false;
    let tickBudget = share?.time ?? 1;

    while (tickBudget > 0) {
      if (troopCount < 1) {
        this.attack.delete();
        this.active = false;
        return;
      }

      if (this.toConquer.size() === 0) {
        // Keep the closing order available for this tick's pocket settlement.
        if (deferred || (flow && tickBudget < (share?.time ?? 1))) break;
        // A different order may have opened a new wilderness border while
        // a rival closed this one. Retry once on the same supplied land.
        // A single-point order never jumps to an unrelated pocket.
        if (
          flow &&
          !rescanned &&
          (targetPlayer
            ? this.toConquer instanceof FocusedAttackQueue &&
              this.toConquer.retryEnemy(this.targetSmallID)
            : !(this.toConquer instanceof FocusedAttackQueue) ||
              this.toConquer.retryWilderness())
        ) {
          rescanned = true;
          this.refreshToConquer();
          if (this.toConquer.size()) {
            wave = measure();
            continue;
          }
        } else if (!flow) this.refreshToConquer();
        this.retreat();
        return;
      }

      const arrival = this.toConquer.peekPriority();
      if (wave && arrival > wave.lastArrival && tickBudget < 1) break;
      if (
        deferred &&
        this.toConquer instanceof FocusedAttackQueue &&
        this.toConquer.beyondArrival(arrival, deferred[0], advanceLimit)
      )
        break;
      const tileToConquer = this.toConquer.dequeue();
      this.attack.removeBorderTile(tileToConquer);

      let steps = Infinity;
      const numNeighbors = this.map.neighbors4(tileToConquer, this.nbuf);
      for (let i = 0; i < numNeighbors; i++) {
        if (
          this.map.ownerID(this.nbuf[i]) === this.ownerSmallID &&
          (!this.mg.troopFlow ||
            this.mg.troopFlow.supplies(this.attack, this.nbuf[i]))
        ) {
          const distance = depth?.get(this.nbuf[i]) ?? 0;
          steps = Math.min(steps, distance + 1);
          if (steps === 1) break;
        }
      }
      if (
        this.map.ownerID(tileToConquer) !== this.targetSmallID ||
        steps === Infinity
      ) {
        continue;
      }
      if (
        !this.map.isLand(tileToConquer) ||
        this.map.isImpassable(tileToConquer)
      ) {
        continue;
      }
      if (flow?.blockedByCounter(this.attack, tileToConquer)) continue;
      if (steps > advanceLimit) {
        (deferred ??= []).push(tileToConquer, arrival);
        continue;
      }
      // Focus chooses the next tile. Combat always uses the real armies.
      const input = this.attackLogicInput(
        troopCount + (wave?.otherTroops ?? 0),
        tileToConquer,
        share?.borderSize ?? (wave ? wave.frontage + jitter : borderSize),
        detached?.(tileToConquer),
        targetPlayer && flow ? flow.preparedShare(attack, tileToConquer) : 0,
      );
      const {
        attackerTroopLoss: cost,
        defenderTroopLoss,
        tickFraction,
      } = this.mg.config().attackLogic(input);
      // Quick orders must pay for the entire tile, at the original price.
      if (flow && troopCount < cost) {
        this.retreat();
        return;
      }
      depth?.set(tileToConquer, steps);
      if (
        flow &&
        targetPlayer &&
        this.toConquer instanceof FocusedAttackQueue &&
        tileToConquer === this.toConquer.focusTile
      )
        this.toConquer.arrive(this.targetSmallID);
      this.addNeighbors(tileToConquer, arrival);
      tickBudget -=
        wave?.fraction(input.attackTroops, tickFraction) ?? tickFraction;
      troopCount -= cost;
      this.attack.setTroops(troopCount);
      if (targetPlayer) {
        const lost = targetPlayer.removeTroops(defenderTroopLoss);
        flow?.lost(targetPlayer, tileToConquer, lost, input.defender?.garrison);
      }
      this._owner.conquer(tileToConquer);
      share?.pace.advance(tileToConquer, ticks, tickFraction);
      flow?.advanced(this.attack, tileToConquer, cost);
      this.handleDeadDefender();
      // Settle on the closing step. A fast wave can otherwise spend the
      // pocket's budget outside its walls during the rest of this tick.
      if (flow && settleQuickGate(this.mg, this._owner, tileToConquer)) {
        if (!this.attack.isActive()) {
          this.active = false;
          return;
        }
        troopCount = this.attack.troops();
      }
    }
    if (deferred) {
      for (let i = 0; i < deferred.length; i += 2) {
        const t = deferred[i];
        if (this.map.ownerID(t) !== this.targetSmallID) continue;
        this.attack.addBorderTile(t);
        if (this.toConquer instanceof FocusedAttackQueue)
          this.toConquer.requeue(t, deferred[i + 1]);
        else this.toConquer.enqueue(t, deferred[i + 1]);
      }
    }
  }

  private attackLogicInput(
    attackTroops: number,
    tile: TileRef,
    borderSize: number,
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
              garrison: this.mg.troopFlow?.defenseAt(defender, tile),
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

  private addNeighbors(tile: TileRef, arrival = 0) {
    if (this.attack === null) {
      throw new Error("Attack not initialized");
    }

    const tickNow = this.mg.ticks(); // cache tick
    const defender =
      this.mg.troopFlow && this.target.isPlayer() ? this.target : null;
    const broad =
      this.toConquer instanceof FocusedAttackQueue
        ? 1 - this.toConquer.focusStrength / 100
        : 1;
    const pausedArrival =
      arrival && this.toConquer instanceof FocusedAttackQueue
        ? this.toConquer.takePaused(tile)
        : undefined;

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
        const local = this.mg.troopFlow!.defenseAt(defender, neighbor);
        if (local !== undefined) {
          const resistance = garrisonContrast(
            local,
            defender.troops() / defender.numTilesOwned(),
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
