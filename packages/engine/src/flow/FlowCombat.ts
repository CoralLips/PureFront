import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import { TerrainType } from "@openfront/engine-api/game/GameTypes";
import { landOccupationCost } from "../configuration/EngineConfig";
import type { Game, Player } from "../game/Game";
import type { PushDirective } from "./FlowDirectives";
import { FlowField, MIXED_OWNER } from "./FlowField";
import { WildernessWave, wildernessTilesPerTick } from "./FlowWilderness";

const FRONT_BACKING_DEPTH = 4;
const MAX_MARCH_CARRY = terrainResistance(TerrainType.Mountain);
const MIN_COST = landOccupationCost(TerrainType.Plains);
// Only the stationary part of a defending force benefits from cover.
const CLASH_RATE = 0.5;
const ASSAULT_RATE = 0.35;
const HOLDING_ADVANTAGE = 1.2;

interface FrontContact {
  srcTile: TileRef;
  dstTile: TileRef;
  srcCompKey: number;
  dstCompKey: number;
  attackerID: number;
  defenderID: number;
  directive: PushDirective;
  weight: number;
  force: number;
}

interface TileComponentPool {
  /** Search-local membership; the pools themselves live only for this tick. */
  search?: number;
  troops: number;
  cell: number;
  ownerID: number;
  tiles: TileRef[] | null;
}

interface Capture {
  primary: FrontContact;
  cost: number;
  priority: number;
  marchTime: number;
  arrival?: number;
  carry: number;
}

function terrainResistance(terrain: TerrainType) {
  return terrain === TerrainType.Plains
    ? 1
    : terrain === TerrainType.Highland
      ? 1.2
      : 1.45;
}

// Time to dislodge a defender is based on local pressure. A live opponent
// always gets a collision step before another tile can change hands.
function advanceSpeed(advantage: number) {
  if (advantage < 0) return 0.18 * Math.max(0, 1 + advantage / 0.45) ** 2;
  return Math.min(1, 0.18 + 2.1 * advantage ** 2 * advantage);
}

/** Sample the front, balance losses, then pay for captures before changing any owners. */
export class FlowCombat {
  private readonly marchCredit = new WeakMap<PushDirective, number>();
  private readonly waves = new WeakMap<PushDirective, WildernessWave>();
  /** Accumulated fractional capture progress on contested tiles, keyed by dstTile. */
  private readonly progress = new Map<
    TileRef,
    { attackerID: number; value: number }
  >();

  private readonly nbuf: TileRef[] = [0, 0, 0, 0];
  private readonly mixedSlot: Int8Array;
  private readonly mixedVisited: Uint8Array;
  private readonly mixedQueue: Int32Array;
  private readonly supplyQueue: Uint32Array;
  private readonly supplyPools: (TileComponentPool | undefined)[];
  private readonly supplySources: TileComponentPool[] = [];
  private supplyVisited?: Uint8Array;
  private search = 0;

  constructor(
    private readonly game: Game,
    private readonly field: FlowField,
  ) {
    const cap = field.topo.blockSize * field.topo.blockSize;
    this.mixedSlot = new Int8Array(cap);
    this.mixedVisited = new Uint8Array(cap);
    this.mixedQueue = new Int32Array(cap);
    this.supplyQueue = new Uint32Array(cap * field.topo.blockSize + 4);
    this.supplyPools = new Array(this.supplyQueue.length);
  }

  clearTileProgress(tile: TileRef): void {
    this.progress.delete(tile);
  }

  /**
   * Resolve one tick of simultaneous frontier combat across all active pushes.
   */
  resolve(
    players: readonly Player[],
    pushesByPlayer: Map<number, PushDirective[]>,
  ): void {
    const map = this.game.map();
    const playerByID = new Map<number, Player>();
    for (const p of players) {
      if (p.isAlive()) playerByID.set(p.smallID(), p);
    }

    // Build per-tick connected component pools on demand for cells touching combat.
    // Homogeneous cell key = `cell * 64`; mixed sub-component key = `cell * 64 + compIdx`.
    const compPools = new Map<number, TileComponentPool>();
    const mixedTileComp = new Map<TileRef, number>();
    const builtMixedCells = new Set<number>();

    const getComponentKey = (tile: TileRef, ownerID: number): number => {
      const c = this.field.topo.tileToCell[tile];
      if (c < 0) return -1;
      if (this.field.cellOwner[c] === ownerID) {
        const key = c * 64;
        if (!compPools.has(key)) {
          compPools.set(key, {
            troops: this.field.cellTroops[c],
            cell: c,
            ownerID,
            tiles: null,
          });
        }
        return key;
      }
      if (this.field.cellOwner[c] !== MIXED_OWNER) return -1;
      if (!builtMixedCells.has(c)) {
        this.indexMixedCellComponents(c, compPools, mixedTileComp, map);
        builtMixedCells.add(c);
      }
      return mixedTileComp.get(tile) ?? -1;
    };

    const byTarget = new Map<TileRef, FrontContact[]>();
    const sourceWeight = new Map<TileRef, number>();
    const allocations = new Map<PushDirective, number>();

    for (const [ownerID, directives] of pushesByPlayer) {
      const attacker = playerByID.get(ownerID);
      if (!attacker) continue;
      const labels = this.field.supply.labels(attacker);
      for (const dir of directives) {
        if (dir.budgetRemaining < MIN_COST) continue;
        if (dir.aimTile !== undefined && map.ownerID(dir.aimTile) === ownerID)
          dir.arrived = true;
        const line = this.collectDirectiveContacts(
          attacker,
          dir,
          map,
          getComponentKey,
          labels,
        );
        if (
          !line.length ||
          !line.some(
            (ct) =>
              dir.budgetRemaining >=
              landOccupationCost(map.terrainType(ct.dstTile)),
          )
        ) {
          dir.idleTicks++;
          continue;
        }
        if (dir.targetID) dir.idleTicks = 0;
        if (!dir.targetID) {
          const destinations = new Set(line.map((ct) => ct.dstTile)).size;
          let wave = this.waves.get(dir);
          if (!wave) {
            wave = new WildernessWave();
            this.waves.set(dir, wave);
          }
          const width = wave.beginTick(map, line, destinations, dir.focus);
          const pace = wildernessTilesPerTick(
            dir.budgetRemaining,
            width,
            dir.focus,
            dir.budgetInitial,
          );
          // Carry at most one mountain step. A starved tip cannot
          // store up a burst of distance while waiting for supply.
          this.marchCredit.set(
            dir,
            Math.min(MAX_MARCH_CARRY, this.marchCredit.get(dir) ?? 0) + pace,
          );
        }
        for (const ct of line) {
          const list = byTarget.get(ct.dstTile);
          if (list) list.push(ct);
          else byTarget.set(ct.dstTile, [ct]);
          sourceWeight.set(
            ct.srcTile,
            (sourceWeight.get(ct.srcTile) ?? 0) + ct.weight,
          );
        }
      }
    }

    const density = (pool: TileComponentPool) =>
      pool.troops /
      (pool.tiles?.length ?? this.field.topo.cellTileCount(pool.cell));
    // One source pixel splits its pressure across outgoing edges and
    // overlapping orders. A small order cannot spend its whole budget on
    // every edge of a wide front.
    for (const list of byTarget.values()) {
      for (const ct of list) {
        ct.force =
          (density(compPools.get(ct.srcCompKey)!) * ct.weight) /
          Math.max(1 - ct.directive.focus ** 2, sourceWeight.get(ct.srcTile)!);
        if (ct.defenderID) {
          allocations.set(
            ct.directive,
            (allocations.get(ct.directive) ?? 0) +
              ct.force * FRONT_BACKING_DEPTH,
          );
        }
      }
    }
    for (const list of byTarget.values()) {
      for (const ct of list) {
        const allocation = allocations.get(ct.directive) ?? 0;
        if (allocation > ct.directive.budgetRemaining)
          ct.force *= ct.directive.budgetRemaining / allocation;
      }
    }

    const pending: Capture[] = [];
    const losses = new Map<number, number>();
    const charges = new Map<FrontContact, number>();
    const lose = (key: number, amount: number) => {
      losses.set(key, (losses.get(key) ?? 0) + amount);
    };
    for (const [dst, list] of byTarget) {
      // Most tiles have a single contender. Sum adjacent sources before
      // comparing different nations, with a stable tie-break on contested land.
      let primary = list[0];
      let force = primary.force;
      if (list.length > 1) {
        const sides = new Map<number, number>();
        for (const ct of list)
          sides.set(ct.attackerID, (sides.get(ct.attackerID) ?? 0) + ct.force);
        for (const ct of list) {
          const f = sides.get(ct.attackerID)!;
          if (
            f > force ||
            (f === force &&
              (ct.attackerID < primary.attackerID ||
                (ct.attackerID === primary.attackerID &&
                  ct.force > primary.force)))
          ) {
            primary = ct;
            force = f;
          }
        }
      }
      if (force <= 0) continue;
      const terrain = map.terrainType(dst);
      const cost = landOccupationCost(terrain);
      const resistance = terrainResistance(terrain);
      if (!primary.defenderID) {
        // Stable per-tile roughness, independent of scan order.
        const noise =
          (Math.imul(dst ^ (dst >>> 9), 0x9e3779b1) >>> 0) / 0x100000000;
        const dir = primary.directive;
        const wave = this.waves.get(dir)!;
        let x = Infinity;
        let y = Infinity;
        for (const ct of list) {
          if (ct.directive !== dir) continue;
          const time = wave.at(ct.srcTile);
          if (Math.abs(ct.srcTile - dst) === 1) x = Math.min(x, time);
          else y = Math.min(y, time);
        }
        const arrival = wave.arrival(x, y, terrain, noise);
        if (!Number.isFinite(arrival)) continue;
        // Bias the same wave toward the click. Once the tip arrives, fill
        // around the goal instead of walking back along the approach.
        const dist =
          dir.aimTile !== undefined && dir.focus
            ? Math.sqrt(map.euclideanDistSquared(dst, dir.aimTile))
            : 0;
        const priority = -(
          (dir.arrived ? 1 - dir.focus : 1) * arrival +
          dir.focus * dist
        );
        pending.push({
          primary,
          cost,
          priority,
          marchTime: resistance,
          arrival,
          carry: 0,
        });
        continue;
      }

      const defender = compPools.get(primary.dstCompKey);
      if (!defender) continue;
      const home = density(defender);
      // Match opposite orders on the same physical edge. Each side pays
      // only its own share of a meeting engagement, never two duels.
      let reverse = 0;
      for (let i = 0; i < list.length; i++) {
        const ct = list[i];
        if (ct.attackerID !== primary.attackerID) continue;
        if (list.findIndex((other) => other.srcTile === ct.srcTile) !== i)
          continue;
        const incoming = byTarget.get(ct.srcTile);
        if (!incoming) continue;
        for (const other of incoming) {
          if (other.srcTile === dst) reverse += other.force;
        }
      }
      // A tiny counter-order must not disable the rest of the garrison.
      const holding =
        Math.max(0, home - reverse) * resistance * HOLDING_ADVANTAGE;
      const opposition = reverse + holding;
      const counterShare = opposition > 0 ? reverse / opposition : 0;
      const advantage = (force - opposition) / (force + opposition);
      // Both lines are exposed in a head-on collision. Only troops
      // actually holding the position benefit from cover, once.
      const clash =
        FRONT_BACKING_DEPTH *
        Math.min(force, opposition) *
        (ASSAULT_RATE + (CLASH_RATE - ASSAULT_RATE) * counterShare);
      const attackLoss = Math.min(
        force * FRONT_BACKING_DEPTH,
        clash * (1 - 0.58 * advantage),
      );
      if (attackLoss > 0) {
        for (const ct of list) {
          if (ct.attackerID !== primary.attackerID || ct.force <= 0) continue;
          const loss = (attackLoss * ct.force) / force;
          lose(ct.srcCompKey, loss);
          charges.set(ct, loss);
        }
        if (holding > 0) {
          const loss =
            (clash * (1 - counterShare) * (1 + 0.58 * advantage)) /
            (resistance * HOLDING_ADVANTAGE);
          lose(primary.dstCompKey, Math.min(home * FRONT_BACKING_DEPTH, loss));
        }
      }

      const speed =
        (counterShare * Math.min(1, Math.max(0, advantage) * 3) +
          (1 - counterShare) * advanceSpeed(advantage)) *
        Math.min(1, (force * FRONT_BACKING_DEPTH) / cost);
      const prev = this.progress.get(dst);
      const next =
        (prev?.attackerID === primary.attackerID ? prev.value : 0) + speed;
      if (next >= 1)
        pending.push({
          primary,
          cost,
          priority: primary.weight,
          marchTime: 0,
          carry: next - 1,
        });
      else if (speed > 0)
        this.progress.set(dst, { attackerID: primary.attackerID, value: next });
    }

    // Thin and serrated components can have less than four ranks behind
    // the front. Clamp once and charge every order its actual pro-rata loss.
    for (const [key, requested] of losses) {
      const pool = compPools.get(key)!;
      const paid = this.deductFromPool(pool, requested);
      pool.troops = Math.max(0, pool.troops - paid);
      losses.set(key, paid / requested);
    }
    for (const [ct, loss] of charges) {
      ct.directive.budgetRemaining = Math.max(
        0,
        ct.directive.budgetRemaining - loss * losses.get(ct.srcCompKey)!,
      );
    }

    // Reserve the full occupation price before a flip. A failed payment
    // neither burns partial troops nor claims discounted territory.
    pending.sort(
      (a, b) =>
        b.priority - a.priority || a.primary.dstTile - b.primary.dstTile,
    );
    const paid: Capture[] = [];
    const unfunded = new Set<PushDirective>();
    for (const cap of pending) {
      const ct = cap.primary;
      const dir = ct.directive;
      const credit = this.marchCredit.get(dir) ?? 0;
      if (!ct.defenderID && credit < cap.marchTime) continue;
      if (dir.budgetRemaining < cap.cost) continue;
      const pool = compPools.get(ct.srcCompKey)!;
      if (
        !this.payOccupation(
          pool,
          ct.srcTile,
          cap.cost,
          map,
          getComponentKey,
          compPools,
        )
      ) {
        if (!ct.defenderID) unfunded.add(dir);
        continue;
      }
      dir.budgetRemaining -= cap.cost;
      if (!ct.defenderID) {
        this.marchCredit.set(dir, credit - cap.marchTime);
        this.waves.get(dir)!.capture(ct.dstTile, cap.arrival!);
      }
      paid.push(cap);
    }
    // Count a failed supply attempt once per order, not per pixel. Waiting
    // for terrain or fractional march time is not a failed payment.
    for (const dir of unfunded) dir.idleTicks++;
    for (const { primary: ct, carry } of paid) {
      ct.directive.idleTicks = 0;
      this.progress.delete(ct.dstTile);
      playerByID.get(ct.attackerID)!.conquer(ct.dstTile);
      if (map.ownerID(ct.srcTile) === ct.attackerID)
        this.hydrateCapturedTile(ct.srcTile, ct.dstTile, ct.attackerID);
      if (ct.defenderID && carry > 0) {
        // Carry fractional time along the lane, never take a second enemy
        // pixel without first resolving its defenders.
        const next = ct.dstTile + (ct.dstTile - ct.srcTile);
        if (
          map.isValidRef(next) &&
          map.ownerID(next) === ct.defenderID &&
          Math.abs(map.x(next) - map.x(ct.dstTile)) <= 1 &&
          !byTarget.has(next)
        ) {
          this.progress.set(next, { attackerID: ct.attackerID, value: carry });
        }
      }
    }
    for (const [ownerID, directives] of pushesByPlayer) {
      for (let i = directives.length - 1; i >= 0; i--) {
        const d = directives[i];
        if (d.budgetRemaining < MIN_COST || d.idleTicks >= 6)
          directives.splice(i, 1);
      }
      if (!directives.length) pushesByPlayer.delete(ownerID);
    }
  }
  private payOccupation(
    source: TileComponentPool,
    src: TileRef,
    cost: number,
    map: GameMap,
    keyFor: (tile: TileRef, owner: number) => number,
    pools: Map<number, TileComponentPool>,
  ): boolean {
    if (source.troops >= cost) {
      this.deductFromPool(source, cost);
      source.troops -= cost;
      return true;
    }
    // A one-pixel beachhead can be poorer than one tile's price. Walk
    // only through friendly pixels to find nearby backing, never across
    // a river, an enemy cut, or a newly captured tile from this tick.
    const queue = this.supplyQueue;
    const path = this.supplyPools;
    const { tileToCell } = this.field.topo;
    const visited = (this.supplyVisited ??= new Uint8Array(tileToCell.length));
    const sources = this.supplySources;
    const search = ++this.search;
    source.search = search;
    sources.push(source);
    let tail = 1;
    queue[0] = src;
    path[0] = source;
    visited[src] = 1;
    // Keep the previous FIFO order and stop after the same number of
    // discoveries. Allow four extra slots for the last neighbour scan.
    const searchLimit = queue.length - 4;
    let available = source.troops;
    for (let head = 0; head < tail && tail <= searchLimit; head++) {
      const tile = queue[head];
      // Adjacent friendly pixels in one macro cell are in the same exact
      // component, even when a different part of that cell is cut off.
      // Only look up a new pool when the path crosses a cell boundary.
      const pool = path[head] ?? pools.get(keyFor(tile, source.ownerID))!;
      if (pool.search !== search) {
        pool.search = search;
        sources.push(pool);
        available += pool.troops;
        if (available >= cost) break;
      }
      const n = map.neighbors4(tile, this.nbuf);
      for (let j = 0; j < n; j++) {
        const other = this.nbuf[j];
        if (visited[other]) continue;
        const cell = tileToCell[other];
        if (cell < 0 || map.ownerID(other) !== source.ownerID) continue;
        visited[other] = 1;
        path[tail] = cell === pool.cell ? pool : undefined;
        queue[tail++] = other;
      }
    }
    for (let i = 0; i < tail; i++) visited[queue[i]] = 0;
    if (available >= cost) {
      const fraction = cost / available;
      for (const from of sources) {
        const share = from.troops * fraction;
        this.deductFromPool(from, share);
        from.troops = Math.max(0, from.troops - share);
      }
    }
    sources.length = 0;
    return available >= cost;
  }
  private collectDirectiveContacts(
    attacker: Player,
    dir: PushDirective,
    map: GameMap,
    getComponentKey: (tile: TileRef, ownerID: number) => number,
    labels?: Readonly<Uint32Array>,
  ): FrontContact[] {
    const ownerID = attacker.smallID();
    const source = dir.sourceTile;
    if (source !== undefined && map.ownerID(source) !== ownerID) return [];
    const targetID = dir.targetID;
    const raw: { src: TileRef; dst: TileRef; dist: number }[] = [];
    let minDist = Infinity;

    attacker.borderTiles().forEach((src) => {
      if (map.ownerID(src) !== ownerID) return;
      if (labels && source !== undefined && labels[src] !== labels[source])
        return;
      const n = map.neighbors4(src, this.nbuf);
      for (let i = 0; i < n; i++) {
        const dst = this.nbuf[i];
        if (
          !map.isLand(dst) ||
          map.isImpassable(dst) ||
          map.ownerID(dst) !== targetID
        ) {
          continue;
        }
        const dx = dir.aimTile !== undefined ? map.x(dst) - dir.aimX : 0;
        const dy = dir.aimTile !== undefined ? map.y(dst) - dir.aimY : 0;
        const dist =
          dir.aimTile !== undefined ? Math.sqrt(dx * dx + dy * dy) : 0;
        if (dist < minDist) minDist = dist;
        raw.push({ src, dst, dist });
      }
    });

    if (raw.length === 0) return [];

    const result: FrontContact[] = [];
    let anchorX = dir.aimX;
    let anchorY = dir.aimY;
    const focus = dir.aimTile === undefined ? 0 : dir.focus;
    const nearest = raw.find((c) => c.dist === minDist)!;
    if (source !== undefined) dir.sourceTile = nearest.src;
    if (focus && !dir.arrived) {
      anchorX = map.x(nearest.dst);
      anchorY = map.y(nearest.dst);
      dir.breachX = anchorX;
      dir.breachY = anchorY;
      dir.hasBreach = true;
    }

    // Concentration selects a continuous band of the real frontier. The
    // relative breadth shrinks as mass flows to the tip, with no 99% switch.
    const radius = Math.max(
      8,
      Math.min(24, Math.sqrt(dir.budgetInitial / 600)),
    );
    const reach = dir.arrived ? 2 * radius : radius;
    // Compute the distance once, using only deterministic arithmetic.
    let span = reach;
    for (const c of raw) {
      c.dist = !focus
        ? 0
        : dir.arrived
          ? c.dist - minDist
          : Math.sqrt(
              (map.x(c.dst) - anchorX) ** 2 + (map.y(c.dst) - anchorY) ** 2,
            );
      span = Math.max(span, c.dist);
    }
    const spread = 1 - focus;
    const width = targetID
      ? reach + (span - reach) * spread * spread * spread
      : reach +
        Math.sqrt(map.width() ** 2 + map.height() ** 2) *
          (spread * spread) ** 2;
    for (const { src, dst, dist: separation } of raw) {
      if (focus && separation > width) continue;
      const weight =
        1 - focus + focus / (1 + (separation / (reach * 0.6)) ** 2);
      const srcCompKey = getComponentKey(src, ownerID);
      if (srcCompKey < 0) continue;
      const dstCompKey = targetID ? getComponentKey(dst, targetID) : -1;
      result.push({
        srcTile: src,
        dstTile: dst,
        srcCompKey,
        dstCompKey,
        attackerID: ownerID,
        defenderID: targetID,
        directive: dir,
        weight,
        force: 0,
      });
    }
    return result;
  }

  /**
   * Partition a mixed cell's passable pixels into exact 4-connected same-owner
   * sub-components so a 1-pixel enemy strip inside an 8x8 cell completely
   * separates the two halves' combat pools.
   */
  private indexMixedCellComponents(
    cell: number,
    compPools: Map<number, TileComponentPool>,
    mixedTileComp: Map<TileRef, number>,
    map: GameMap,
  ): void {
    const { topo, tileTroops } = this.field;
    const start = topo.cellTileOffset[cell];
    const end = topo.cellTileOffset[cell + 1];
    const len = end - start;
    const bs = topo.blockSize;
    const slot = this.mixedSlot;
    slot.fill(-1);
    for (let i = 0; i < len; i++) {
      const t = topo.cellTiles[start + i];
      slot[(map.y(t) % bs) * bs + (map.x(t) % bs)] = i;
    }

    const visited = this.mixedVisited;
    visited.fill(0, 0, len);
    const localQueue = this.mixedQueue;
    let compIdx = 0;

    for (let i = 0; i < len; i++) {
      if (visited[i]) continue;
      const rootTile = topo.cellTiles[start + i];
      const oid = map.ownerID(rootTile);
      if (oid <= 0) {
        visited[i] = 1;
        continue;
      }

      const key = cell * 64 + compIdx++;
      const tiles: TileRef[] = [];
      let troops = 0;

      let head = 0;
      let tail = 0;
      visited[i] = 1;
      localQueue[tail++] = i;

      while (head < tail) {
        const curIdx = localQueue[head++];
        const curTile = topo.cellTiles[start + curIdx];
        tiles.push(curTile);
        troops += tileTroops[curTile];
        mixedTileComp.set(curTile, key);

        const n = map.neighbors4(curTile, this.nbuf);
        for (let j = 0; j < n; j++) {
          const nb = this.nbuf[j];
          if (topo.tileToCell[nb] !== cell || map.ownerID(nb) !== oid) continue;
          const q = slot[(map.y(nb) % bs) * bs + (map.x(nb) % bs)];
          if (q >= 0 && !visited[q]) {
            visited[q] = 1;
            localQueue[tail++] = q;
          }
        }
      }

      compPools.set(key, {
        troops,
        cell,
        ownerID: oid,
        tiles,
      });
    }
  }

  /**
   * Deduct up to `amount` from a component pool directly in FlowField.
   * Returns exact amount deducted.
   */
  private deductFromPool(pool: TileComponentPool, amount: number): number {
    if (amount <= 0) return 0;
    if (pool.tiles === null) {
      // Homogeneous cell (may have been unpacked mid-tick by an earlier capture).
      return -this.field.addCellMass(pool.cell, pool.ownerID, -amount);
    }
    // Mixed sub-component: deduct proportionally from its exact pixels.
    let avail = 0;
    for (let i = 0; i < pool.tiles.length; i++) {
      const t = pool.tiles[i];
      if (this.game.map().ownerID(t) === pool.ownerID) {
        avail += this.field.tileDensity(t);
      }
    }
    if (avail <= 0) return 0;
    const actual = Math.min(avail, amount);
    const ratio = actual / avail;
    let totalDeducted = 0;
    for (let i = 0; i < pool.tiles.length; i++) {
      const t = pool.tiles[i];
      if (this.game.map().ownerID(t) === pool.ownerID) {
        const d = this.field.tileDensity(t) * ratio;
        totalDeducted += -this.field.addTileMass(t, pool.ownerID, -d);
      }
    }
    return totalDeducted;
  }

  /**
   * Transfer a share of troops from `srcTile` (or its cell) into the newly
   * captured `dstTile` so advancing waves physically carry troops forward.
   */
  private hydrateCapturedTile(
    srcTile: TileRef,
    dstTile: TileRef,
    ownerID: number,
  ): void {
    const srcCell = this.field.topo.tileToCell[srcTile];
    const dstCell = this.field.topo.tileToCell[dstTile];
    if (srcCell < 0 || dstCell < 0) return;

    const srcDensity = this.field.tileDensity(srcTile);
    const transfer = srcDensity * 0.65;
    if (transfer <= 1e-9) return;

    // Conservative transfer: draw from pushing cell/tile into newly conquered pixel
    // so spearhead stays hydrated near its true cell density.
    const taken = -this.field.addTileMass(srcTile, ownerID, -transfer);
    if (taken > 0) {
      this.field.addTileMass(dstTile, ownerID, taken);
    }
  }
}
