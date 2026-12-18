import type { TileRef } from "@openfront/engine-api/game/GameMap";
import type { TerraNullius } from "@openfront/engine-api/game/GameTypes";
import type { QuickAttackReason } from "@openfront/engine-api/game/GameUpdates";
import type { GuardPaint } from "@openfront/engine-api/game/QuickGuard";
import type {
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";
import type { Attack, Game, Player } from "./Game";
import { QuickAttackFeedback } from "./QuickAttackFeedback";
import { QuickDefenseOrders } from "./QuickDefenseOrders";
import { QuickDensityView } from "./QuickDensityView";
import { QuickFrontTracker } from "./QuickFrontTracker";
import { QuickLandTraversal } from "./QuickLandTraversal";
import { QuickMassField } from "./QuickMassField";
import { QuickOccupation } from "./QuickOccupation";
import { QuickPaceRegistry } from "./QuickPaceRegistry";
import type { Region } from "./QuickRegionMass";
import { copyFront, type FlowState, type Front } from "./QuickTroopFlowSchema";
export { QuickTroopFlowSchema } from "./QuickTroopFlowSchema";

// Coordinate the tick phases and keep a single serialization boundary.
// Changing the order here can change the result even with the same formulas.
export class QuickTroopFlow {
  private readonly land: QuickLandTraversal;
  private readonly field: QuickMassField;
  private readonly defense: QuickDefenseOrders;
  private readonly densityView = new QuickDensityView();
  private readonly tracker: QuickFrontTracker;
  private readonly pacing: QuickPaceRegistry;
  private readonly occupation: QuickOccupation;
  readonly #feedback: QuickAttackFeedback;
  // Cleared at the tick boundary. Overlapping orders cannot use a tile
  // just reached by another wilderness order as a fresh launch site.
  readonly wildernessDepth = new Map<TileRef, number>();

  constructor(private readonly game: Game) {
    this.land = new QuickLandTraversal(game.map());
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
    this.tracker = new QuickFrontTracker(
      game,
      this.land,
      this.densityView.invalidate,
    );
    this.#feedback = new QuickAttackFeedback(this.tracker);
    this.pacing = new QuickPaceRegistry(game, this.land, this.tracker);
    this.occupation = new QuickOccupation(game, this.land, this.tracker);
  }

  interruptStroke(player: Player) {
    this.defense.interruptStroke(player);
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

  get feedback() {
    return this.#feedback;
  }

  attackFeedback(player: Player) {
    return this.#feedback.view(player);
  }

  tick() {
    this.#feedback.clear();
    this.field.settleAll();
    this.defense.prepare();
    this.tracker.tick();
    this.defense.advance();
  }

  finishTick() {
    this.field.settleAll();
    this.occupation.finishTick();
    this.wildernessDepth.clear();
    this.defense.report();
    this.pacing.finishTick();
    this.tracker.finishTick();
    this.#feedback.finishTick(this.game.map());
  }

  defenseAt(
    player: Player,
    tile: TileRef,
    region?: Region,
  ): number | undefined {
    return this.field.defenseAt(player, tile, region);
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

  lost(player: Player, tile: TileRef, deaths: number) {
    this.field.lost(player, tile, deaths);
  }

  beforeChange(tile: TileRef, previous: Player | TerraNullius, owner?: Player) {
    if (owner === previous) return;
    if (previous.isPlayer()) this.field.beforeChange(previous);
    if (!owner) return;
    if (this.tracker.fronts.size)
      this.pacing.noteWildernessContacts(owner, tile, previous.isPlayer());
    this.field.beforeChange(owner);
    if (!owner.numTilesOwned() || this.field.stationed.has(owner)) return;
    // Starting a second, isolated holding cannot draw an existing army
    // onto a tile it has no land route to.
    const n = this.land.map.neighbors4(tile, this.land.sides);
    for (let i = 0; i < n; i++)
      if (this.land.map.ownerID(this.land.sides[i]) === owner.smallID()) return;
    this.field.sync(owner);
  }

  // Both tile lists and the map must agree before indexing a broken bridge.
  changeOwner(tile: TileRef, previous: Player | TerraNullius, owner?: Player) {
    if (previous === owner) return;
    const oldID = previous.smallID();
    const oldLabel = this.land.links.label(tile);
    const change = this.land.links.change(tile, oldID, owner?.smallID() ?? 0);
    if (previous.isPlayer()) {
      this.defense.loseGuard(tile, previous);
      this.pacing.lose(tile, oldID);
      this.defense.loseRally(tile, oldID);
      this.tracker.lose(tile, oldID);
    }
    this.field.changeOwner(
      tile,
      previous.isPlayer() ? previous : undefined,
      oldLabel,
      owner,
    );
    if (previous.isPlayer() && change?.split) {
      this.field.afterCut(previous, change.split);
      this.defense.afterCut(previous, change.split);
    }
    if (owner && change?.joined) this.defense.rejoin(owner, tile);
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
    this.tracker.register(attack, front);
  }

  preparedShare(attack: Attack, tile: TileRef) {
    return this.tracker.preparedShare(attack, tile);
  }

  reinforcement(
    owner: Player,
    target: number,
    tile: TileRef,
    strength: number,
  ) {
    return this.tracker.reinforcement(
      owner,
      target,
      tile,
      strength,
      this.occupation.capturedBy(tile),
    );
  }

  merge(attack: Attack, reinforcement?: Attack): Attack {
    return this.tracker.merge(attack, reinforcement);
  }

  wildernessOpenings(attack: Attack) {
    return this.pacing.wildernessOpenings(attack);
  }

  wildernessForce(attack: Attack) {
    return this.pacing.wildernessForce(attack);
  }

  beginAdvance(attack: Attack, ticks: number) {
    return this.pacing.beginAdvance(attack, ticks);
  }

  supplies(attack: Attack, tile: TileRef) {
    return this.tracker.supplies(attack, tile);
  }

  advanced(attack: Attack, tile: TileRef, cost: number) {
    this.occupation.advanced(attack, tile, cost);
    this.tracker.advanced(attack, tile);
  }

  payForEnclosure(
    player: Player,
    source: TileRef | Attack,
    count: number,
    cost: number,
    pocket: Uint32Array,
  ): boolean {
    return this.occupation.payForEnclosure(player, source, count, cost, pocket);
  }

  track(attack: Attack) {
    this.tracker.track(attack);
  }

  refund(
    attack: Attack,
    amount: number,
    reason: QuickAttackReason = "completed",
    contact?: TileRef,
    fallback?: TileRef | null,
  ) {
    const front = this.tracker.fronts.get(attack);
    const cut =
      front &&
      this.game.map().ownerID(front.origin) !== attack.attacker().smallID();
    const returned = this.field.refund(
      attack.attacker(),
      amount,
      front,
      fallback,
    );
    this.#feedback.end(attack, cut ? "cut_off" : reason, returned, contact);
    return returned;
  }

  contact(player: Player, target: number) {
    return this.land.contact(player, target);
  }

  focusedPosition(attack: Attack): TileRef | undefined {
    return this.tracker.focusedPosition(attack);
  }

  visibleFront(attack: Attack): TileRef | undefined {
    return this.tracker.visibleFront(attack);
  }

  defenseAnchors(player: Player) {
    return this.defense.anchors(player);
  }

  clashLoss(attack: Attack, other: Attack, arriving: number) {
    return this.tracker.clashLoss(attack, other, arriving);
  }

  blockedByCounter(attack: Attack, tile: TileRef, contestedOnly = false) {
    return this.tracker.blockedByCounter(attack, tile, contestedOnly);
  }

  view(): Uint8Array | undefined {
    return this.densityView.view(
      this.game,
      this.field,
      this.defense.hasRallies,
    );
  }

  snapshot(w: SnapshotWriter): FlowState {
    return {
      mass: this.field.mass.slice(),
      paces: this.pacing.snapshot(),
      ...(this.game.quickRuntime.focusStrength !== undefined && {
        strength: this.game.quickRuntime.focusStrength,
      }),
      stationed: Array.from(this.field.stationed, ([p, v]) => [w.player(p), v]),
      ...(this.field.newLand.size && {
        newLand: Array.from(
          this.field.newLand,
          ([p, gains]): [number, Uint32Array] => [
            w.player(p),
            Uint32Array.from(gains),
          ],
        ),
      }),
      ...this.defense.snapshot(w),
      fronts: Array.from(this.tracker.fronts)
        .filter(([a]) => a.isActive())
        .map(([a, v]) => [w.attack(a), copyFront(v)]),
    };
  }

  restore(state: FlowState, r: SnapshotReader) {
    this.field.mass.set(state.mass);
    this.game.quickRuntime.focusStrength = state.strength;
    for (const [id, total] of state.stationed)
      this.field.stationed.set(r.player(id), total);
    for (const [id, gains] of state.newLand ?? [])
      this.field.newLand.set(r.player(id), new Set(gains));
    this.defense.restore(r, state.rallies, state.guards);
    for (const [index, front] of state.fronts)
      this.tracker.fronts.set(r.attack(index), copyFront(front));
    this.pacing.restore(state.paces);
    this.densityView.invalidate();
  }
}
