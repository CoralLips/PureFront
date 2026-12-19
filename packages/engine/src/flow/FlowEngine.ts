import type { TileRef } from "@openfront/engine-api/game/GameMap";
import {
  PlayerType,
  type TerraNullius,
} from "@openfront/engine-api/game/GameTypes";
import {
  GameUpdateType,
  type QuickDefenseAnchorUpdate,
  type QuickPushOrderUpdate,
} from "@openfront/engine-api/game/GameUpdates";
import type { GuardPaint } from "@openfront/engine-api/game/QuickGuard";
import type { Game, Player } from "../game/Game";
import { FlowCombat } from "./FlowCombat";
import type { HoldDirective, PushDirective } from "./FlowDirectives";
import { FlowField } from "./FlowField";
import { FLOW_BLOCK_SIZE, FlowTopology } from "./FlowTopology";
import { FlowTransport } from "./FlowTransport";

const GUARD_HOLD_TICKS = 200; // 20s at 10Hz
const RALLY_HOLD_TICKS = 45; // 4.5s at 10Hz
const MAX_HOLDS_PER_PLAYER = 6;
const MAX_PUSHES_PER_PLAYER = 12;

/**
 * Spatial Flow V2 Engine facade.
 *
 * Replaces off-map attack queues, dual troop ledgers, shadow pace maps, and
 * geometric merge heuristics with one unified spatial troop field:
 * - FlowTopology: static 8x8 passable-component macro graph (zero river leaks)
 * - FlowField: single-truth hybrid storage (homogeneous cells + mixed pixels)
 * - FlowTransport: pressure diffusion + geodesic potential-field advection
 * - FlowCombat: simultaneous single-counted local combat with occupation cost
 */
export class FlowEngine {
  readonly topo: FlowTopology;
  readonly field: FlowField;
  readonly transport: FlowTransport;
  readonly combat: FlowCombat;

  private initialized = false;
  private nextDirectiveId = 1;
  private readonly pushesByPlayer = new Map<number, PushDirective[]>();
  private readonly holdsByPlayer = new Map<number, HoldDirective[]>();
  private lastViewTick = -1;

  constructor(
    private readonly game: Game,
    blockSize = FLOW_BLOCK_SIZE,
  ) {
    this.topo = new FlowTopology(game.map(), blockSize);
    this.field = new FlowField(this.topo);
    this.transport = new FlowTransport(this.field);
    this.combat = new FlowCombat(game, this.field);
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
    const players = this.game.players();

    // 1. Absorb external ledger changes (e.g. PlayerExecution troop regen).
    for (const p of players) {
      this.field.syncFromPlayerLedger(p);
    }

    // 2. Age & prune expired Hold directives and lost tiles.
    this.tickHolds();

    // 3. Move water: natural diffusion + active Push/Hold potential advection.
    this.transport.stepAll(players, this.pushesByPlayer, this.holdsByPlayer);

    // 4. Simultaneous local frontier combat & pixel capture.
    this.combat.resolve(players, this.pushesByPlayer);

    // 5. Push exact conserved totals back to PlayerImpl's integer display ledger.
    for (const p of players) {
      this.field.syncToPlayerLedger(p);
    }

    // 6. Emit lightweight local rally status for HUD readout.
    this.emitLocalRallyHint(players);
  }

  finishTick(): void {
    // Sync any post-tick external troop changes (e.g. instant actions in unInitExecs).
    for (const p of this.game.players()) {
      this.field.syncFromPlayerLedger(p);
    }
  }

  /**
   * Issue an attack / expansion Push directive toward `targetID`.
   * Frontline troops react immediately on the very next combat step; rear
   * troops stream in via the geodesic potential field.
   */
  issuePush(
    owner: Player,
    targetID: number,
    budgetTroops: number,
    aimTile?: TileRef,
    focusStrength = 0,
  ): PushDirective | undefined {
    this.ensureInitialized();
    if (!owner.isAlive() || owner.numTilesOwned() === 0) return undefined;
    const ownerID = owner.smallID();
    this.field.syncFromPlayerLedger(owner);
    const totalMass = this.field.totalMass(ownerID);

    const map = this.game.map();
    const validAim =
      aimTile !== undefined &&
      map.isValidRef(aimTile) &&
      map.isLand(aimTile) &&
      !map.isImpassable(aimTile)
        ? aimTile
        : undefined;
    const aimX = validAim !== undefined ? map.x(validAim) : 0;
    const aimY = validAim !== undefined ? map.y(validAim) : 0;
    const focus = Math.max(0, Math.min(1, focusStrength / 100));
    const { supply } = this.field;
    const sourceTile =
      validAim === undefined
        ? undefined
        : supply.departure(owner, targetID, validAim);
    if (validAim !== undefined && sourceTile === undefined) return undefined;
    const labels = sourceTile === undefined ? undefined : supply.track(owner);
    const available =
      labels && sourceTile !== undefined
        ? (supply.regions(owner, labels).get(labels[sourceTile])?.mass ?? 0)
        : totalMass;
    const budget = Math.min(available, Math.floor(budgetTroops));
    if (budget < 1) return undefined;

    let list = this.pushesByPlayer.get(ownerID);
    if (!list) {
      list = [];
      this.pushesByPlayer.set(ownerID, list);
    }

    for (const existing of list) {
      if (
        existing.targetID !== targetID ||
        Math.abs(existing.focus - focus) >= 0.05
      )
        continue;
      if (validAim !== undefined && sourceTile !== undefined) {
        if (!supply.reinforce(owner, existing, sourceTile, validAim)) continue;
      } else if (
        existing.aimTile !== undefined ||
        focus > 0.01 ||
        existing.focus > 0.01
      )
        continue;

      // Keep true spend (initial - remaining) unchanged, including when
      // the order is already at local capacity. Do not restart the clock.
      const added = Math.max(
        0,
        Math.min(budget, available - existing.budgetRemaining),
      );
      existing.budgetInitial += added;
      existing.budgetRemaining += added;
      existing.idleTicks = 0;
      return existing;
    }

    const dir: PushDirective = {
      id: this.nextDirectiveId++,
      ownerID,
      targetID,
      aimTile: validAim,
      sourceTile,
      aimX,
      aimY,
      focus,
      budgetInitial: budget,
      budgetRemaining: budget,
      arrived: validAim !== undefined && map.ownerID(validAim) === ownerID,
      idleTicks: 0,
      breachX: aimX,
      breachY: aimY,
      hasBreach: false,
    };

    list.push(dir);
    if (list.length > MAX_PUSHES_PER_PLAYER) {
      list.shift();
    }
    return dir;
  }

  /**
   * Issue or extend a Hold / Guard / Rally directive on own territory.
   * Troops flow into the painted region via the geodesic potential field and
   * stay ready on the front for instant counterattack.
   */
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
    const total = Math.max(1, this.field.totalMass(ownerID));
    const share = Math.max(0.15, Math.min(0.7, requestedTroops / total));
    const radius = Math.max(
      3,
      Math.min(
        18,
        Math.round(
          Math.sqrt(owner.numTilesOwned()) *
            (0.22 - 0.12 * (focusStrength / 100)),
        ),
      ),
    );

    let list = this.holdsByPlayer.get(ownerID);
    if (!list) {
      list = [];
      this.holdsByPlayer.set(ownerID, list);
    }

    const labels = this.field.supply.track(owner);
    const isGuard = paint !== undefined;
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
    }

    if (!hold) {
      // Close previous open stroke.
      for (const h of list) h.closed = true;
      hold = {
        id: this.nextDirectiveId++,
        ownerID,
        anchorTile: tile,
        tiles: new Set(),
        cells: new Set(),
        share,
        age: 0,
        holdTicks: isGuard ? GUARD_HOLD_TICKS : RALLY_HOLD_TICKS,
        kind: isGuard ? "guard" : "rally",
        // Quick, resume and the first surviving move all begin a stroke.
        closed: !isGuard,
      };
      list.push(hold);
      if (list.length > MAX_HOLDS_PER_PLAYER) {
        list.shift();
      }
    }

    if (!isGuard && owner.type() === PlayerType.Human) {
      this.recallNearest(ownerID, tile, labels);
    }
    this.stampHoldDisk(hold, tile, ownerID, radius, labels);
    return hold;
  }

  // A home tap reverses one local current. Use the moving contact, not a
  // distant aim. The troops never left the field, so nothing is refunded.
  private recallNearest(
    ownerID: number,
    tile: TileRef,
    labels?: Readonly<Uint32Array>,
  ) {
    const pushes = this.pushesByPlayer.get(ownerID);
    if (!pushes?.length) return;
    const map = this.game.map();
    let best = -1;
    let nearest = Infinity;
    for (let i = 0; i < pushes.length; i++) {
      const src = pushes[i].sourceTile;
      if (src === undefined || map.ownerID(src) !== ownerID) continue;
      if (labels && labels[src] !== labels[tile]) continue;
      const distance = map.euclideanDistSquared(tile, src);
      if (distance < nearest) {
        best = i;
        nearest = distance;
      }
    }
    if (best < 0) return;
    pushes.splice(best, 1);
    if (!pushes.length) this.pushesByPlayer.delete(ownerID);
  }

  interruptHoldStroke(owner: Player): void {
    const list = this.holdsByPlayer.get(owner.smallID());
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
    const x0 = Math.max(0, cx - radius);
    const x1 = Math.min(map.width() - 1, cx + radius);
    const y0 = Math.max(0, cy - radius);
    const y1 = Math.min(map.height() - 1, cy + radius);

    for (let y = y0; y <= y1; y++) {
      const dy = y - cy;
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        if (dx * dx + dy * dy > r2) continue;
        const t = map.ref(x, y);
        if (map.ownerID(t) !== ownerID) continue;
        if (labels && labels[t] !== labels[center]) continue;
        const c = this.topo.tileToCell[t];
        if (c < 0) continue;
        hold.tiles.add(t);
        hold.cells.add(c);
      }
    }
  }

  private tickHolds(): void {
    const map = this.game.map();
    for (const [ownerID, list] of this.holdsByPlayer) {
      for (let i = list.length - 1; i >= 0; i--) {
        const h = list[i];
        h.age++;
        if (h.age >= h.holdTicks || h.tiles.size === 0) {
          list.splice(i, 1);
          continue;
        }
        // Keep anchor on an owned tile if front moved.
        if (
          !h.tiles.has(h.anchorTile) ||
          map.ownerID(h.anchorTile) !== ownerID
        ) {
          h.closed = true;
          let nextAnchor: TileRef | undefined;
          for (const t of h.tiles) {
            if (map.ownerID(t) === ownerID) {
              nextAnchor = t;
              break;
            }
          }
          if (nextAnchor !== undefined) h.anchorTile = nextAnchor;
          else list.splice(i, 1);
        }
      }
      if (list.length === 0) this.holdsByPlayer.delete(ownerID);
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
    this.field.beforeTileOwnerChange(tile, oldID, newID);
  }

  afterTileChange(
    tile: TileRef,
    previous: Player | TerraNullius,
    owner?: Player,
  ): void {
    if (!this.initialized) return;
    const oldID = previous.isPlayer() ? previous.smallID() : 0;
    const newID = owner ? owner.smallID() : 0;
    if (oldID > 0) {
      const pushes = this.pushesByPlayer.get(oldID);
      if (pushes)
        for (const push of pushes) this.field.supply.displace(push, tile);
      const holds = this.holdsByPlayer.get(oldID);
      if (holds) {
        const { tileToCell, cellTileOffset, cellTiles } = this.topo;
        const cell = tileToCell[tile];
        for (const h of holds) {
          if (!h.tiles.delete(tile)) continue;
          // Clear the macro sink as soon as its final painted pixel falls.
          let k = cellTileOffset[cell];
          const end = cellTileOffset[cell + 1];
          while (k < end && !h.tiles.has(cellTiles[k])) k++;
          if (k === end) h.cells.delete(cell);
        }
      }
    }
    this.field.afterTileOwnerChange(tile, oldID, newID);
  }

  /**
   * Read active directives (for tests / diagnostics).
   */
  activePushes(ownerID: number): readonly PushDirective[] {
    return this.pushesByPlayer.get(ownerID) ?? [];
  }

  activeHolds(ownerID: number): readonly HoldDirective[] {
    return this.holdsByPlayer.get(ownerID) ?? [];
  }

  /**
   * Immediately stop an active FlowV2 push directive without removing any
   * troops from the map; troops already at the front naturally diffuse back.
   */
  cancelPush(owner: Player, orderId: string): boolean {
    if (!orderId.startsWith("flow:")) return false;
    const numericId = Number(orderId.slice(5));
    if (!Number.isFinite(numericId)) return false;
    const ownerID = owner.smallID();
    const list = this.pushesByPlayer.get(ownerID);
    if (!list) return false;
    const idx = list.findIndex((d) => d.id === numericId);
    if (idx < 0) return false;
    list.splice(idx, 1);
    if (list.length === 0) this.pushesByPlayer.delete(ownerID);
    return true;
  }

  /**
   * Read-only view of active FlowV2 push directives for local HUD progress bars.
   * Does not create off-map Attack records or alter player.troops().
   */
  pushOrders(player: Player): QuickPushOrderUpdate[] {
    const list = this.pushesByPlayer.get(player.smallID());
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
      });
    }
    return out;
  }

  private emitLocalRallyHint(players: readonly Player[]): void {
    for (const p of players) {
      if (p.type() !== PlayerType.Human || !p.isAlive() || !p.numTilesOwned()) {
        continue;
      }
      const holds = this.holdsByPlayer.get(p.smallID());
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
  view(): Uint8Array | undefined {
    if (!this.initialized) return undefined;
    const tick = this.game.ticks();
    if (!this.field.isViewDirty() && tick - this.lastViewTick < 4) {
      return undefined;
    }
    this.lastViewTick = tick;
    return this.field.exportDensityView(this.game.players());
  }

  /**
   * Emit visual defense anchors for active Hold directives.
   */
  defenseAnchors(player: Player): QuickDefenseAnchorUpdate[] {
    const holds = this.holdsByPlayer.get(player.smallID());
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
