import type { TileRef } from "@openfront/engine-api/game/GameMap";
import {
  PlayerType,
  type TerraNullius,
} from "@openfront/engine-api/game/GameTypes";
import {
  GameUpdateType,
  type GameUpdateViewData,
  type QuickDefenseAnchorUpdate,
  type QuickFrontVisual,
  type QuickHighlightEvent,
  type QuickHighlightKind,
  type QuickIncomingOrderUpdate,
  type QuickPushOrderUpdate,
} from "@openfront/engine-api/game/GameUpdates";
import type { GuardPaint } from "@openfront/engine-api/game/QuickGuard";
import type { Game, Player } from "../game/Game";
import { FlowCombat } from "./FlowCombat";
import type { HoldDirective, PushDirective } from "./FlowDirectives";
import { FlowEnclosures } from "./FlowEnclosures";
import { FlowField } from "./FlowField";
import { FLOW_BLOCK_SIZE, FlowTopology } from "./FlowTopology";
import { type Contact, contacts, FlowTransport } from "./FlowTransport";

const GUARD_HOLD_TICKS = 200; // 20s at 10Hz
const RALLY_HOLD_TICKS = 45; // 4.5s at 10Hz for AI tactical anchor refreshes
const PLAYER_RALLY_HOLD_TICKS = 150; // 15s at 10Hz for human single-click rally
const MAX_HOLDS_PER_PLAYER = 6;
const MAX_PUSHES_PER_PLAYER = 12;
const HIGHLIGHT_MIN_SPLIT_TILES = 80;
const HIGHLIGHT_MIN_SWALLOW_TROOPS = 1_000;
const HIGHLIGHT_MIN_SWALLOW_TILES = 30;
const HIGHLIGHT_MIN_HOLD_ABSORBED = 2_000;
const HIGHLIGHT_HOLD_COOLDOWN_TICKS = 50;

export interface IncomingPressure {
  enemyID: number;
  orderID: number;
  remaining: number;
  source: TileRef;
  contact: TileRef;
  force: number;
}

/** Coordinates spatial orders, their bank-local reserves and simultaneous combat. */
export class FlowEngine {
  readonly topo: FlowTopology;
  readonly field: FlowField;
  readonly transport: FlowTransport;
  readonly combat: FlowCombat;
  private readonly enclosures: FlowEnclosures;

  private initialized = false;
  private nextDirectiveId = 1;
  private territoryChanged = false;
  private trackingGates = false;
  private readonly gateCandidates = new Map<number, TileRef[]>();
  private readonly tickHighlights = new Map<
    number,
    Map<QuickHighlightKind, QuickHighlightEvent>
  >();

  constructor(
    private readonly game: Game,
    blockSize = FLOW_BLOCK_SIZE,
  ) {
    this.topo = new FlowTopology(game.map(), blockSize);
    this.field = new FlowField(this.topo);
    this.transport = new FlowTransport(this.field);
    this.combat = new FlowCombat(game, this.field);
    this.enclosures = new FlowEnclosures(game, this.field);
  }

  ensureInitialized(): void {
    if (this.initialized) return;
    this.initialized = true;
    this.field.initializePlayers(this.game.players());
  }

  /**
   * Main simulation step called once per tick (10Hz).
   */
  tick(): void {
    this.ensureInitialized();
    this.tickHighlights.clear();
    this.field.beginTick();
    const players = this.game.players();

    // 1. Absorb external ledger changes (e.g. PlayerExecution troop regen).
    for (const p of players) {
      this.field.syncFromPlayerLedger(p);
    }

    // 2. Age & prune expired Hold directives and lost tiles.
    this.reconcileBanks();
    this.tickHolds();

    // 3. Gather guards and project the locked columns onto the front.
    this.transport.stepAll(players, this.field.pushes, this.field.holds);

    // 4. Simultaneous local frontier combat, pixel capture, and 360° self-enclosures.
    this.gateCandidates.clear();
    this.trackingGates = true;
    this.combat.resolve(players, this.field.pushes);
    this.trackingGates = false;
    if (this.gateCandidates.size > 0) {
      this.reconcileBanks();
      const swallows = this.enclosures.settle(this.gateCandidates);
      for (const s of swallows) {
        const attacker = this.game.playerBySmallID(s.attackerID);
        if (
          attacker.isPlayer() &&
          attacker.type() === PlayerType.Human &&
          (s.trappedTroops >= HIGHLIGHT_MIN_SWALLOW_TROOPS ||
            s.tiles >= HIGHLIGHT_MIN_SWALLOW_TILES)
        ) {
          this.recordHighlight(
            s.attackerID,
            "swallow",
            s.centroid,
            s.trappedTroops,
          );
        }
      }
      this.gateCandidates.clear();
    }
    this.reconcileBanks();
    for (const holds of this.field.holds.values())
      for (const h of holds) this.transport.limitHold(h);

    // 5. Push exact conserved totals back to PlayerImpl's integer display ledger.
    for (const p of players) {
      this.field.syncToPlayerLedger(p);
    }

    // 6. Emit lightweight local rally status and tactical highlights.
    this.detectHoldHighlights(players);
    this.emitLocalRallyHint(players);
  }

  finishTick(): void {
    this.reconcileBanks();
    // Sync any post-tick external troop changes (e.g. instant actions in unInitExecs).
    for (const p of this.game.players()) {
      this.field.syncFromPlayerLedger(p);
    }
  }

  /** Engine/AI callers specify an absolute count. The input adapter can
   * instead pass the human slider fraction of currently available reserves. */
  issuePush(
    owner: Player,
    targetID: number,
    budgetTroops: number,
    aimTile?: TileRef,
    focusStrength = 0,
    sliderRatio?: number,
  ): PushDirective | undefined {
    this.ensureInitialized();
    if (!owner.isAlive() || !owner.numTilesOwned() || !(budgetTroops > 0))
      return;
    const ownerID = owner.smallID();
    this.field.syncFromPlayerLedger(owner);
    this.reconcileBanks();

    const map = this.game.map();
    const validAim =
      aimTile !== undefined &&
      map.isValidRef(aimTile) &&
      this.topo.tileToCell[aimTile] >= 0;
    if (aimTile !== undefined && !validAim) return;

    const focus = Math.max(0, Math.min(1, focusStrength / 100));
    const sources: { src: TileRef | undefined; pull: number }[] = validAim
      ? owner.type() === PlayerType.Human
        ? this.field.supply.departures(owner, targetID, aimTile, focus)
        : (() => {
            const single = this.field.supply.departure(
              owner,
              targetID,
              aimTile,
            );
            return single !== undefined ? [{ src: single, pull: 1 }] : [];
          })()
      : [{ src: undefined, pull: 1 }];
    if (!sources.length) return;

    let totalWeightedMass = 0;
    if (sliderRatio === undefined && sources.length > 1) {
      for (const { src, pull } of sources) {
        if (src !== undefined)
          totalWeightedMass += this.field.freeMass(ownerID, src) * pull;
      }
    }

    let primary: PushDirective | undefined;
    for (const { src, pull } of sources) {
      const bankBudget =
        sliderRatio === undefined && sources.length > 1 && src !== undefined
          ? totalWeightedMass > 0
            ? (budgetTroops * this.field.freeMass(ownerID, src) * pull) /
              totalWeightedMass
            : 0
          : budgetTroops;
      const bankRatio =
        sliderRatio === undefined ? undefined : sliderRatio * pull;
      if (!(bankBudget > 0)) continue;
      const plan = this.planPush(
        owner,
        targetID,
        bankBudget,
        aimTile,
        focusStrength,
        bankRatio,
        src,
      );
      if (!plan) continue;
      const { budget, fraction, sourceTile, holdIds, directive } = plan;
      const list = this.field.pushes.get(ownerID) ?? [];
      const existing = list.find((d) => d.id === directive.id);
      if (!budget) {
        primary ??= existing;
        continue;
      }
      const bank = this.field.region(ownerID, sourceTile);
      this.field.adjustFree(ownerID, bank, -bank.mass * fraction);
      for (const h of this.field.holds.get(ownerID) ?? []) {
        if (!holdIds.includes(h.id)) continue;
        h.reserve *= 1 - fraction;
        h.targetReserve *= 1 - fraction;
      }
      directive.budgetInitial += budget;
      directive.budgetRemaining += budget;
      directive.idleTicks = 0;
      if (existing) {
        const updated = Object.assign(existing, directive);
        primary ??= updated;
        continue;
      }
      this.nextDirectiveId++;
      list.push(directive);
      this.field.pushes.set(ownerID, list);
      if (list.length > MAX_PUSHES_PER_PLAYER)
        this.field.releasePush(list.shift()!);
      primary ??= directive;
    }
    return primary;
  }

  /** Quote against the synchronized ledger. Never reserve troops, extend a
   * live lane, or consume an order ID until issuePush commits the plan. */
  planPush(
    owner: Player,
    targetID: number,
    budgetTroops: number,
    aimTile?: TileRef,
    focusStrength = 0,
    sliderRatio?: number,
    sourceOverride?: TileRef,
  ) {
    if (!this.initialized || !owner.isAlive() || !(budgetTroops > 0)) return;
    const ownerID = owner.smallID();
    const map = this.game.map();
    if (
      aimTile !== undefined &&
      (!map.isValidRef(aimTile) || this.topo.tileToCell[aimTile] < 0)
    )
      return;
    const aimX = aimTile === undefined ? 0 : map.x(aimTile);
    const aimY = aimTile === undefined ? 0 : map.y(aimTile);
    const focus = Math.max(0, Math.min(1, focusStrength / 100));
    const { supply } = this.field;
    let sourceTile: TileRef | undefined = sourceOverride;
    if (sourceTile === undefined) {
      if (aimTile !== undefined)
        sourceTile = supply.departure(owner, targetID, aimTile);
      else {
        // AI orders have no aim but still spend from a single reachable shore.
        const sides = [0, 0, 0, 0];
        let best = -1;
        this.field.borderSources(owner).forEach((t) => {
          const count = map.neighbors4(t, sides);
          for (let i = 0; i < count; i++) {
            if (
              map.ownerID(sides[i]) !== targetID ||
              this.topo.tileToCell[sides[i]] < 0
            )
              continue;
            const available = this.field.freeMass(ownerID, t);
            if (available > best || (available === best && t < sourceTile!)) {
              best = available;
              sourceTile = t;
            }
            break;
          }
        });
      }
    }
    if (sourceTile === undefined) return;
    const bank = this.field.region(ownerID, sourceTile);
    // Lane matching may extend the aim. Stage it until the allocation succeeds.
    let extension: PushDirective | undefined;
    for (const d of this.field.pushes.get(ownerID) ?? []) {
      if (d.targetID !== targetID || Math.abs(d.focus - focus) >= 0.05)
        continue;
      const candidate = { ...d };
      const matches =
        aimTile !== undefined
          ? supply.reinforce(owner, candidate, sourceTile, aimTile)
          : d.aimTile === undefined &&
            d.sourceTile !== undefined &&
            this.field.region(ownerID, d.sourceTile) === bank;
      if (matches) {
        extension = candidate;
        break;
      }
    }
    const dir: PushDirective = extension ?? {
      id: this.nextDirectiveId,
      ownerID,
      targetID,
      aimTile,
      sourceTile,
      aimX,
      aimY,
      focus,
      budgetInitial: 0,
      budgetRemaining: 0,
      arrived: aimTile !== undefined && map.ownerID(aimTile) === ownerID,
      idleTicks: 0,
      breachX: aimX,
      breachY: aimY,
      hasBreach: false,
    };
    const draw = (available: number) =>
      sliderRatio === undefined
        ? Math.min(available, Math.floor(budgetTroops))
        : Math.min(1, sliderRatio) * available;
    // A human can launch from a painted line. A nation's exact-count
    // counter-order must leave its newly mustered defense intact.
    const holds =
      owner.type() === PlayerType.Human
        ? (this.field.holds.get(ownerID) ?? []).filter(
            (h) =>
              h.reserve > 0 &&
              this.field.region(ownerID, h.anchorTile) === bank,
          )
        : [];
    let available = bank.mass;
    const holdIds: number[] = [];
    // A wider reinforcement can reach another painted section. Include
    // only actual contacts and stop as soon as the eligible set is stable.
    while (holdIds.length < holds.length) {
      const line = contacts(this.field, owner, {
        ...dir,
        budgetInitial: dir.budgetInitial + draw(available),
      });
      const before = holdIds.length;
      for (const h of holds) {
        if (
          holdIds.includes(h.id) ||
          !line.some((ct) => h.tiles.has(ct.srcTile))
        )
          continue;
        holdIds.push(h.id);
        available += h.reserve;
      }
      if (before === holdIds.length) break;
    }
    const budget = draw(available);
    return {
      directive: dir,
      sourceTile,
      holdIds,
      budget: budget >= 1 ? budget : 0,
      fraction: budget >= 1 ? budget / available : 0,
    };
  }

  /** Issue or extend a bank-local guard or rally. */
  issueHold(
    owner: Player,
    tile: TileRef,
    requestedTroops: number,
    focusStrength: number,
    paint?: GuardPaint,
  ): HoldDirective | undefined {
    this.ensureInitialized();
    const map = this.game.map();
    const ownerID = owner.smallID();
    if (
      !owner.isAlive() ||
      !map.isValidRef(tile) ||
      map.ownerID(tile) !== ownerID ||
      this.topo.tileToCell[tile] < 0 ||
      requestedTroops <= 0
    ) {
      if (paint) this.interruptHoldStroke(owner);
      return undefined;
    }

    this.field.syncFromPlayerLedger(owner);
    this.reconcileBanks();
    const total = Math.max(1, this.field.totalMass(ownerID));
    const share = Math.max(0.15, Math.min(0.7, requestedTroops / total));
    const isGuard = paint !== undefined;
    const isHumanRally = !isGuard && owner.type() === PlayerType.Human;
    const radius = isHumanRally
      ? Math.max(
          14,
          Math.min(
            42,
            Math.round(
              Math.sqrt(owner.numTilesOwned()) *
                (0.34 - 0.08 * (focusStrength / 100)),
            ),
          ),
        )
      : Math.max(
          3,
          Math.min(
            18,
            Math.round(
              Math.sqrt(owner.numTilesOwned()) *
                (0.22 - 0.12 * (focusStrength / 100)),
            ),
          ),
        );

    let list = this.field.holds.get(ownerID);
    if (!list) {
      list = [];
      this.field.holds.set(ownerID, list);
    }

    const labels = this.field.supply.track(owner);
    let hold: HoldDirective | undefined;

    if (paint === "move" && list.length > 0) {
      const last = list[list.length - 1];
      if (
        !last.closed &&
        last.kind === "guard" &&
        last.tiles.has(last.anchorTile) &&
        (!labels || labels[last.anchorTile] === labels[tile]) &&
        this.connectGuardSamples(last, tile, radius, labels)
      ) {
        hold = last;
        hold.age = 0;
        hold.anchorTile = tile;
        hold.share = Math.max(hold.share, share);
      }
    } else if (isHumanRally && list.length > 0) {
      // Clicking within overlapping kernel reach seamlessly fuses into a single
      // continuous defense ridge; farther clicks still fuse smoothly via kernel sum.
      const stackDistSq = (radius * 1.4) ** 2;
      for (let i = list.length - 1; i >= 0; i--) {
        const existing = list[i];
        if (
          existing.kind === "rally" &&
          (!labels || labels[existing.anchorTile] === labels[tile]) &&
          (existing.tiles.has(tile) ||
            map.euclideanDistSquared(existing.anchorTile, tile) <= stackDistSq)
        ) {
          hold = existing;
          hold.age = 0;
          hold.anchorTile = tile;
          hold.share = Math.min(0.75, existing.share + share * 0.6);
          break;
        }
      }
    }

    if (!hold) {
      // Close previous open stroke.
      for (const h of list) h.closed = true;
      hold = {
        id: this.nextDirectiveId++,
        ownerID,
        anchorTile: tile,
        tiles: new Set(),
        weights: new Map(),
        weightSum: 0,
        maxWeight: 0,
        cells: new Set(),
        share,
        reserve: 0,
        targetReserve: 0,
        age: 0,
        holdTicks: isGuard
          ? GUARD_HOLD_TICKS
          : owner.type() === PlayerType.Human
            ? PLAYER_RALLY_HOLD_TICKS
            : RALLY_HOLD_TICKS,
        kind: isGuard ? "guard" : "rally",
        // Quick, resume and the first surviving move all begin a stroke.
        closed: !isGuard,
      };
      list.push(hold);
      if (list.length > MAX_HOLDS_PER_PLAYER) {
        this.field.releaseHold(list.shift()!);
      }
    }

    this.stampHoldDisk(hold, tile, ownerID, radius, labels);
    this.transport.setHoldTarget(hold);
    return hold;
  }

  interruptHoldStroke(owner: Player): void {
    const list = this.field.holds.get(owner.smallID());
    if (!list) return;
    for (const h of list) h.closed = true;
  }

  // The pointer samples at 10 Hz. Validate the whole segment before
  // filling it: two banks can be connected by a distant detour.
  private connectGuardSamples(
    hold: HoldDirective,
    tile: TileRef,
    radius: number,
    labels?: Readonly<Uint32Array>,
  ): boolean {
    const map = this.game.map();
    const from = hold.anchorTile;
    if (from === tile) return true;
    const x = map.x(from),
      y = map.y(from);
    const dx = map.x(tile) - x,
      dy = map.y(tile) - y;
    const steps = Math.max(Math.abs(dx), Math.abs(dy));
    const sample = (i: number) =>
      map.ref(
        x + Math.round((i * dx) / steps),
        y + Math.round((i * dy) / steps),
      );
    const owned = (t: TileRef) =>
      this.topo.tileToCell[t] >= 0 && map.ownerID(t) === hold.ownerID;
    let prev = from;
    for (let i = 1; i <= steps; i++) {
      const t = sample(i);
      if (!owned(t)) return false;
      if (
        map.x(t) !== map.x(prev) &&
        map.y(t) !== map.y(prev) &&
        !owned(map.ref(map.x(t), map.y(prev))) &&
        !owned(map.ref(map.x(prev), map.y(t)))
      )
        return false;
      prev = t;
    }
    const stride = Math.max(1, Math.floor(radius / 2));
    for (let i = stride; i < steps; i += stride) {
      this.stampHoldDisk(hold, sample(i), hold.ownerID, radius, labels);
    }
    return true;
  }

  private stampHoldDisk(
    hold: HoldDirective,
    center: TileRef,
    ownerID: number,
    radius: number,
    labels?: Readonly<Uint32Array>,
  ): void {
    const map = this.game.map();
    const cx = map.x(center);
    const cy = map.y(center);
    const r2 = radius * radius;
    const invR2 = 1 / Math.max(1, r2);
    const smoothKernel = hold.kind === "rally";
    const x0 = Math.max(0, cx - radius);
    const x1 = Math.min(map.width() - 1, cx + radius);
    const y0 = Math.max(0, cy - radius);
    const y1 = Math.min(map.height() - 1, cy + radius);

    for (let y = y0; y <= y1; y++) {
      const dy = y - cy;
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const d2 = dx * dx + dy * dy;
        if (smoothKernel ? d2 >= r2 : d2 > r2) continue;
        const t = map.ref(x, y);
        if (map.ownerID(t) !== ownerID) continue;
        if (labels && labels[t] !== labels[center]) continue;
        const c = this.topo.tileToCell[t];
        if (c < 0) continue;
        hold.tiles.add(t);
        hold.cells.add(c);
        const prev = hold.weights.get(t) ?? 0;
        let next: number;
        if (smoothKernel) {
          // C1 smooth compact polynomial kernel (zero slope at center & rim).
          // Repeated clicks sum additively to fuse into a continuous defense ridge.
          const u = 1 - d2 * invR2;
          next = prev + u * u;
        } else {
          next = 1;
        }
        if (next !== prev) {
          hold.weights.set(t, next);
          hold.weightSum += next - prev;
          if (next > hold.maxWeight) hold.maxWeight = next;
        }
      }
    }
  }

  private tickHolds(): void {
    for (const [ownerID, list] of this.field.holds) {
      for (let i = list.length - 1; i >= 0; i--) {
        const h = list[i];
        if (++h.age >= h.holdTicks) {
          this.field.releaseHold(h);
          list.splice(i, 1);
        }
      }
      if (!list.length) this.field.holds.delete(ownerID);
    }
  }

  beforeTileChange(
    tile: TileRef,
    previous: Player | TerraNullius,
    owner?: Player,
  ): void {
    if (!this.initialized) return;
    const oldID = previous.isPlayer() ? previous.smallID() : 0;
    const newID = owner ? owner.smallID() : 0;
    this.combat.clearTileProgress(tile);
    const trapped = this.field.beforeTileOwnerChange(tile, oldID, newID);
    if (
      oldID > 0 &&
      newID > 0 &&
      owner?.type() === PlayerType.Human &&
      trapped >= HIGHLIGHT_MIN_SWALLOW_TROOPS &&
      previous.isPlayer() &&
      previous.numTilesOwned() > 1
    ) {
      this.recordHighlight(newID, "swallow", tile, Math.round(trapped));
    }
  }

  afterTileChange(
    tile: TileRef,
    previous: Player | TerraNullius,
    owner?: Player,
  ): void {
    if (!this.initialized) return;
    const oldID = previous.isPlayer() ? previous.smallID() : 0;
    const newID = owner ? owner.smallID() : 0;
    if (oldID === newID) return;
    this.territoryChanged = true;
    const landChange = this.field.afterTileOwnerChange(tile, oldID, newID);
    if (
      this.trackingGates &&
      newID > 0 &&
      this.enclosures.canSeal(tile, newID)
    ) {
      let list = this.gateCandidates.get(newID);
      if (!list) {
        list = [];
        this.gateCandidates.set(newID, list);
      }
      list.push(tile);
    }
    if (oldID > 0 && newID > 0 && owner?.type() === PlayerType.Human) {
      if (landChange?.split) {
        let maxDetached = 0;
        for (const piece of landChange.split.detached.values()) {
          if (piece.length > maxDetached) maxDetached = piece.length;
        }
        if (maxDetached >= HIGHLIGHT_MIN_SPLIT_TILES) {
          this.recordHighlight(newID, "split", tile, maxDetached);
        }
      }
      if (
        landChange?.vanishedTiles &&
        landChange.vanishedTiles >= HIGHLIGHT_MIN_SWALLOW_TILES
      ) {
        this.recordHighlight(newID, "swallow", tile, 0);
      }
    }
    if (oldID > 0) {
      const pushes = this.field.pushes.get(oldID);
      if (pushes)
        for (const push of pushes) this.field.supply.displace(push, tile);
      const holds = this.field.holds.get(oldID);
      if (holds) {
        const { tileToCell, cellTileOffset, cellTiles } = this.topo;
        const cell = tileToCell[tile];
        for (let i = holds.length - 1; i >= 0; i--) {
          const h = holds[i];
          if (!h.tiles.delete(tile)) continue;
          const w = h.weights.get(tile) ?? 0;
          h.weights.delete(tile);
          h.weightSum = Math.max(0, h.weightSum - w);
          if (w >= h.maxWeight) {
            let peak = 0;
            for (const val of h.weights.values()) if (val > peak) peak = val;
            h.maxWeight = peak;
          }
          if (h.anchorTile === tile) {
            h.closed = true;
            const next = h.tiles.values().next().value;
            if (next === undefined) holds.splice(i, 1);
            else h.anchorTile = next;
          }
          // Clear the cell as soon as its final painted pixel falls.
          let k = cellTileOffset[cell];
          const end = cellTileOffset[cell + 1];
          while (k < end && !h.tiles.has(cellTiles[k])) k++;
          if (k === end) h.cells.delete(cell);
        }
        if (!holds.length) this.field.holds.delete(oldID);
      }
    }
  }

  // GameImpl updates borderTiles after afterTileChange. Reconcile once the
  // batch is complete, before the next input, combat or HUD publication.
  private reconcileBanks() {
    if (!this.territoryChanged) return;
    this.territoryChanged = false;
    for (const owner of this.game.players()) {
      const id = owner.smallID();
      const holds = this.field.holds.get(id) ?? [];
      for (const h of holds) {
        if (!h.tiles.size) continue;
        const bank = this.field.region(id, h.anchorTile);
        const oldSum = h.weightSum;
        const size = h.tiles.size;
        let detachedWeight = 0;
        for (const tile of h.tiles) {
          const region = this.field.region(id, tile);
          if (region === bank) continue;
          const w = h.weights.get(tile) ?? 0;
          const share = oldSum > 0 ? (h.reserve * w) / oldSum : 0;
          h.tiles.delete(tile);
          h.weights.delete(tile);
          detachedWeight += w;
          this.field.adjustFree(id, region, share);
        }
        if (h.tiles.size !== size) {
          const keepRatio =
            oldSum > 0 ? Math.max(0, (oldSum - detachedWeight) / oldSum) : 0;
          h.reserve *= keepRatio;
          h.targetReserve *= keepRatio;
          h.weightSum = Math.max(0, oldSum - detachedWeight);
          let peak = 0;
          for (const val of h.weights.values()) if (val > peak) peak = val;
          h.maxWeight = peak;
          h.cells.clear();
          for (const t of h.tiles) h.cells.add(this.topo.tileToCell[t]);
          h.closed = true;
          this.field.invalidate(id);
        }
      }
      const list = this.field.pushes.get(id);
      if (!list) continue;
      for (const d of list) {
        if (
          d.aimTile !== undefined &&
          this.game.map().ownerID(d.aimTile) === id
        )
          d.arrived = true;
      }
      this.field.invalidate(id);
      for (let i = list.length - 1; i >= 0; i--) {
        const d = list[i];
        const src = d.sourceTile;
        const front =
          src === undefined || this.game.map().ownerID(src) !== id
            ? undefined
            : this.field.projection(id, src).fronts.get(d);
        if (!front?.line.length) {
          list.splice(i, 1);
          this.field.releasePush(d);
          continue;
        }
        if (d.aimTile !== undefined) {
          const map = this.game.map();
          let best = Infinity;
          for (const ct of front.line) {
            const distance = map.euclideanDistSquared(d.aimTile, ct.dstTile);
            if (distance < best) {
              best = distance;
              d.sourceTile = ct.srcTile;
              if (d.focus && !d.arrived) {
                d.breachX = map.x(ct.dstTile);
                d.breachY = map.y(ct.dstTile);
                d.hasBreach = true;
              }
            }
          }
        }
      }
      if (!list.length) this.field.pushes.delete(id);
    }
  }

  /** One actual edge per order, so a wide front never multiplies its budget.
   * Projection already restricts the line to the column's connected bank. */
  incomingPressure(defender: Player): IncomingPressure[] {
    const result: IncomingPressure[] = [];
    if (!defender.isAlive()) return result;
    const id = defender.smallID();
    const { map } = this.field;
    for (const [enemyID, orders] of this.field.pushes) {
      for (const order of orders) {
        if (order.targetID !== id || order.budgetRemaining <= 0) continue;
        const src = order.sourceTile;
        if (src === undefined || map.ownerID(src) !== enemyID) continue;
        const enemy = this.game.playerBySmallID(enemyID);
        if (!enemy.isPlayer() || !enemy.isAlive() || defender.isFriendly(enemy))
          continue;
        const front = this.field.projection(enemyID, src).fronts.get(order);
        if (!front) continue;
        let peak: Contact | undefined;
        for (const edge of front.line) {
          if (
            edge.force > (peak?.force ?? 0) &&
            map.ownerID(edge.srcTile) === enemyID &&
            map.ownerID(edge.dstTile) === id
          )
            peak = edge;
        }
        if (peak)
          result.push({
            enemyID,
            orderID: order.id,
            remaining: order.budgetRemaining,
            source: peak.srcTile,
            contact: peak.dstTile,
            force: peak.force,
          });
      }
    }
    return result;
  }

  defenseAt(tile: TileRef): number {
    return this.field.tileDensity(tile);
  }

  frontVisuals(viewer: Player): QuickFrontVisual[] {
    return viewer.isAlive() ? this.combat.frontVisuals(viewer.smallID()) : [];
  }

  highlights(viewer: Player): QuickHighlightEvent[] {
    if (!viewer.isAlive()) return [];
    const perKind = this.tickHighlights.get(viewer.smallID());
    return perKind ? Array.from(perKind.values()) : [];
  }

  private recordHighlight(
    ownerID: number,
    kind: QuickHighlightKind,
    tile: TileRef,
    magnitude: number,
  ): void {
    let perKind = this.tickHighlights.get(ownerID);
    if (!perKind) {
      perKind = new Map();
      this.tickHighlights.set(ownerID, perKind);
    }
    const existing = perKind.get(kind);
    if (!existing || magnitude > existing.magnitude) {
      perKind.set(kind, { kind, tile, magnitude });
    }
  }

  private detectHoldHighlights(players: readonly Player[]): void {
    const nowTick = this.game.ticks();
    for (const p of players) {
      if (p.type() !== PlayerType.Human || !p.isAlive()) continue;
      const ownerID = p.smallID();
      const holds = this.field.holds.get(ownerID);
      if (!holds?.length) continue;
      const threshold = Math.max(
        HIGHLIGHT_MIN_HOLD_ABSORBED,
        this.field.totalMass(ownerID) * 0.04,
      );
      for (const h of holds) {
        if (h.reserve <= 0 || h.tiles.size === 0) continue;
        const absorbed = h.absorbedLoss ?? 0;
        if (
          absorbed >= threshold &&
          nowTick - (h.lastHoldCueTick ?? -HIGHLIGHT_HOLD_COOLDOWN_TICKS) >=
            HIGHLIGHT_HOLD_COOLDOWN_TICKS
        ) {
          this.recordHighlight(
            ownerID,
            "hold_stop",
            h.anchorTile,
            Math.round(absorbed),
          );
          h.absorbedLoss = 0;
          h.lastHoldCueTick = nowTick;
        }
      }
    }
  }

  /** Read active directives (for tests / diagnostics). */
  activePushes(ownerID: number): readonly PushDirective[] {
    this.reconcileBanks();
    return this.field.pushes.get(ownerID) ?? [];
  }

  activeHolds(ownerID: number): readonly HoldDirective[] {
    this.reconcileBanks();
    return this.field.holds.get(ownerID) ?? [];
  }

  /** Return the remaining reserve on the column's current bank. */
  cancelPush(owner: Player, orderId: string): boolean {
    if (!orderId.startsWith("flow:")) return false;
    const numericId = Number(orderId.slice(5));
    if (!Number.isFinite(numericId)) return false;
    const ownerID = owner.smallID();
    const list = this.field.pushes.get(ownerID);
    if (!list) return false;
    const idx = list.findIndex((d) => d.id === numericId);
    if (idx < 0) return false;
    this.field.releasePush(list.splice(idx, 1)[0]);
    if (list.length === 0) this.field.pushes.delete(ownerID);
    return true;
  }

  /** Snapshot all three balances before rounding. Tiny surviving locks still
   * count, even when they fall below the pushOrders display threshold. */
  armyBreakdown(player: Player): NonNullable<GameUpdateViewData["quickArmy"]> {
    const id = player.smallID();
    let guard = 0;
    let attacking = 0;
    for (const h of this.field.holds.get(id) ?? []) guard += h.reserve;
    for (const d of this.field.pushes.get(id) ?? [])
      attacking += d.budgetRemaining;
    return {
      free: this.field.freeMass(id),
      guard,
      attacking,
      singleBank: player.isAlive() && !this.field.supply.track(player),
    };
  }

  /**
   * Read-only view of active FlowV2 push directives for local HUD progress bars.
   * Does not create off-map Attack records or alter player.troops().
   */
  pushOrders(player: Player): QuickPushOrderUpdate[] {
    const list = this.activePushes(player.smallID());
    if (!list || list.length === 0 || !player.isAlive()) return [];
    const out: QuickPushOrderUpdate[] = [];
    for (const d of list) {
      if (d.budgetRemaining < 1) continue;
      out.push({
        id: `flow:${d.id}`,
        targetID: d.targetID,
        remaining: d.budgetRemaining,
        initial: Math.max(d.budgetInitial, d.budgetRemaining),
        focus: Math.round(d.focus * 100),
        contact: d.aimTile ?? d.sourceTile,
      });
    }
    return out;
  }

  /** Aggregated enemy FlowV3 pushes currently targeting `player` (one per attacker). */
  incomingOrders(player: Player): QuickIncomingOrderUpdate[] {
    if (!player.isAlive()) return [];
    const targetID = player.smallID();
    const byAttacker = new Map<number, { troops: number; contact: TileRef }>();
    const map = this.game.map();
    for (const [attackerID, list] of this.field.pushes) {
      if (attackerID === targetID) continue;
      const enemy = this.game.playerBySmallID(attackerID);
      if (!enemy.isPlayer() || !enemy.isAlive() || player.isFriendly(enemy))
        continue;
      for (const d of list) {
        if (d.targetID !== targetID || d.budgetRemaining < 1) continue;
        const contact = d.sourceTile ?? d.aimTile;
        if (contact === undefined || !map.isValidRef(contact)) continue;
        const existing = byAttacker.get(attackerID);
        if (existing) existing.troops += d.budgetRemaining;
        else
          byAttacker.set(attackerID, {
            troops: d.budgetRemaining,
            contact,
          });
      }
    }
    const out: QuickIncomingOrderUpdate[] = [];
    for (const [attackerID, info] of byAttacker) {
      out.push({
        id: `flow-in:${attackerID}`,
        attackerID,
        troops: info.troops,
        contact: info.contact,
      });
    }
    return out;
  }

  /** Deterministic sorted flat pairs [a, b, ...] of active player-vs-player fronts. */
  warPairs(): number[] {
    const pairs = new Set<number>();
    for (const [attackerID, list] of this.field.pushes) {
      for (const d of list) {
        if (
          d.targetID <= 0 ||
          d.budgetRemaining < 1 ||
          d.targetID === attackerID
        )
          continue;
        const a = Math.min(attackerID, d.targetID);
        const b = Math.max(attackerID, d.targetID);
        pairs.add((a << 12) | b);
      }
    }
    if (pairs.size === 0) return [];
    const sorted = Array.from(pairs).sort((x, y) => x - y);
    const out: number[] = [];
    for (const key of sorted) {
      out.push(key >>> 12, key & 0xfff);
    }
    return out;
  }

  private emitLocalRallyHint(players: readonly Player[]): void {
    for (const p of players) {
      if (p.type() !== PlayerType.Human || !p.isAlive() || !p.numTilesOwned()) {
        continue;
      }
      const holds = this.field.holds.get(p.smallID());
      if (!holds || holds.length === 0) continue;
      const latest = holds[holds.length - 1];
      const total = this.field.totalMass(p.smallID());
      const mean = total / p.numTilesOwned();
      if (!(mean > 0)) continue;
      const local = this.field.tileDensity(latest.anchorTile);
      this.game.addUpdate({
        type: GameUpdateType.QuickRally,
        playerID: p.id(),
        densityRatio: local / mean,
        releasing: latest.holdTicks - latest.age < 30,
      });
      break;
    }
  }

  /**
   * Export live spatial density texture for WebGL territory shading.
   */
  view(viewer?: Player | null): Uint8Array | undefined {
    // initializePlayers marks the first frame dirty. Later frames retain the
    // previous texture until a change in the field actually needs exporting.
    if (!this.initialized || !this.field.isViewDirty()) return undefined;
    return this.field.exportDensityView(this.game.players(), viewer);
  }

  /**
   * Emit visual defense anchors for active Hold directives.
   */
  defenseAnchors(player: Player): QuickDefenseAnchorUpdate[] {
    const holds = this.activeHolds(player.smallID());
    if (!holds || holds.length === 0 || !player.isAlive()) return [];
    const total = this.field.totalMass(player.smallID());
    const mean =
      player.numTilesOwned() > 0 ? total / player.numTilesOwned() : 1;
    const out: QuickDefenseAnchorUpdate[] = [];
    for (const h of holds) {
      const remaining = Math.max(0, h.holdTicks - h.age);
      if (remaining <= 0) continue;
      const local = this.field.tileDensity(h.anchorTile);
      out.push({
        playerID: player.id(),
        tile: h.anchorTile,
        kind: h.kind,
        strength: Math.min(100, Math.round(h.share * 100)),
        densityRatio: mean > 0 ? local / mean : 1,
        phase: h.age < 8 ? "gathering" : remaining < 30 ? "fading" : "holding",
        remainingTicks: remaining,
      });
    }
    return out;
  }
}
