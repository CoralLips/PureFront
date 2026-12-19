import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import { PlayerType } from "@openfront/engine-api/game/GameTypes";
import { GameUpdateType } from "@openfront/engine-api/game/GameUpdates";
import { landOccupationCost } from "../configuration/EngineConfig";
import type { Game, Player } from "../game/Game";
import type { PushDirective } from "./FlowDirectives";
import type { FlowField } from "./FlowField";

const MAX_ENCLOSURE_TILES = 4_000;
const ENCLOSURE_CASUALTY_DISCOUNT = 0.65;
const ENCLOSURE_MIN_SUPERIORITY = 1.1;

export interface EnclosureSwallow {
  attackerID: number;
  centroid: TileRef;
  tiles: number;
  trappedTroops: number;
}

/**
 * Settles strictly 360° self-enclosed pockets (zero water, mountain, map-edge,
 * or third-party exits) inside FlowV2 while preserving exact troop conservation.
 * Coastline / third-party cuts intentionally remain "cut-off" (断流孤立) rather
 * than instant-swallow to prevent 1-pixel peninsula-slicing exploits.
 */
export class FlowEnclosures {
  private marks?: Uint32Array;
  private queue?: Uint32Array;
  private readonly sides = [0, 0, 0, 0];
  private readonly adjacent = [0, 0, 0, 0];
  private epoch = 0;

  constructor(
    private readonly game: Game,
    private readonly field: FlowField,
  ) {}

  private ensureScratch(): { marks: Uint32Array; queue: Uint32Array } {
    if (!this.marks || !this.queue) {
      const size = this.game.map().width() * this.game.map().height();
      this.marks = new Uint32Array(size);
      this.queue = new Uint32Array(size);
    }
    return { marks: this.marks, queue: this.queue };
  }

  /** Fast O(1) gate rejecting >99% of ordinary border advances. */
  canSeal(tile: TileRef, id: number): boolean {
    const { sides } = this;
    const map = this.game.map();
    if (map.neighbors4(tile, sides) !== 4) return false;
    let open = 0;
    let links = 0;
    for (let i = 0; i < 4; i++) {
      const side = sides[i];
      if (map.ownerID(side) === id) continue;
      for (let j = 0; j < open; j++) {
        const other = sides[j];
        if (
          side + other !== 2 * tile &&
          map.ownerID(side + other - tile) !== id
        ) {
          links++;
        }
      }
      sides[open++] = side;
    }
    return open > links + 1;
  }

  settle(candidates: ReadonlyMap<number, TileRef[]>): EnclosureSwallow[] {
    if (!candidates.size) return [];
    const { marks } = this.ensureScratch();
    const map = this.game.map();
    const swallows: EnclosureSwallow[] = [];
    for (const [id, front] of candidates) {
      const attacker = this.game.playerBySmallID(id);
      if (!attacker.isPlayer() || !attacker.isAlive()) continue;
      if (this.epoch + front.length * 4 >= 0xffffffff) {
        marks.fill(0);
        this.epoch = 0;
      }
      const previous = this.epoch;
      for (const gate of front) {
        if (map.ownerID(gate) !== id) continue;
        const n = map.neighbors4(gate, this.sides);
        for (let i = 0; i < n; i++) {
          const seed = this.sides[i];
          if (
            marks[seed] > previous ||
            map.ownerID(seed) === id ||
            !map.isLand(seed) ||
            map.isImpassable(seed)
          ) {
            continue;
          }
          if (!this.hasWalls(map, seed, id)) continue;
          const count = this.fill(map, seed, id, previous);
          if (count > 0) {
            const swallow = this.trySwallow(attacker, gate, count);
            if (swallow) swallows.push(swallow);
          }
        }
      }
    }
    return swallows;
  }

  private hasWalls(map: GameMap, seed: TileRef, id: number): boolean {
    const w = map.width();
    const x = map.x(seed);
    const y = map.y(seed);
    return (
      this.hitsWall(map, seed, -1, x, id) &&
      this.hitsWall(map, seed, 1, w - x - 1, id) &&
      this.hitsWall(map, seed, -w, y, id) &&
      this.hitsWall(map, seed, w, map.height() - y - 1, id)
    );
  }

  private hitsWall(
    map: GameMap,
    tile: TileRef,
    step: number,
    count: number,
    id: number,
  ): boolean {
    for (let i = 0; i < count; i++) {
      tile += step;
      if (map.ownerID(tile) === id) return true;
      if (!map.isLand(tile) || map.isImpassable(tile)) return false;
    }
    return false;
  }

  private fill(
    map: GameMap,
    seed: TileRef,
    id: number,
    previous: number,
  ): number {
    const { marks, queue } = this.ensureScratch();
    const { adjacent } = this;
    const epoch = ++this.epoch;
    let tail = 1;
    queue[0] = seed;
    marks[seed] = epoch;
    for (let head = 0; head < tail; head++) {
      if (map.neighbors4(queue[head], adjacent) !== 4) return 0;
      for (let j = 0; j < 4; j++) {
        const next = adjacent[j];
        if (marks[next] === epoch || map.ownerID(next) === id) continue;
        if (
          marks[next] > previous ||
          !map.isLand(next) ||
          map.isImpassable(next)
        ) {
          return 0;
        }
        if (tail >= MAX_ENCLOSURE_TILES) return 0;
        marks[next] = epoch;
        queue[tail++] = next;
      }
    }
    return tail;
  }

  private trySwallow(
    attacker: Player,
    gate: TileRef,
    count: number,
  ): EnclosureSwallow | undefined {
    const map = this.game.map();
    const attackerID = attacker.smallID();
    const { queue } = this.ensureScratch();
    const pocket = new Set<TileRef>();
    const enemies = new Map<
      number,
      { player: Player; tiles: number; samples: TileRef[] }
    >();
    let occCost = 0;
    let sumX = 0;
    let sumY = 0;

    for (let i = 0; i < count; i++) {
      const t = queue[i];
      pocket.add(t);
      occCost += landOccupationCost(map.terrainType(t));
      sumX += map.x(t);
      sumY += map.y(t);
      const oid = map.ownerID(t);
      if (oid === 0) continue;
      let entry = enemies.get(oid);
      if (!entry) {
        const defender = this.game.playerBySmallID(oid);
        if (!defender.isPlayer() || !attacker.canAttackPlayer(defender)) {
          return undefined;
        }
        entry = { player: defender, tiles: 0, samples: [] };
        enemies.set(oid, entry);
      }
      entry.tiles++;
      entry.samples.push(t);
    }

    // Sum exact trapped enemy troops (free banks + trapped holds + trapped pushes).
    let trappedTroops = 0;
    const trappedPushes: { ownerID: number; dir: PushDirective }[] = [];
    for (const [eid, info] of enemies) {
      const seenBanks = new Set<object>();
      for (const t of info.samples) {
        const bank = this.field.region(eid, t);
        if (seenBanks.has(bank)) continue;
        seenBanks.add(bank);
        trappedTroops += bank.mass;
      }
      for (const h of this.field.holds.get(eid) ?? []) {
        if (pocket.has(h.anchorTile)) trappedTroops += h.reserve;
      }
      for (const d of this.field.pushes.get(eid) ?? []) {
        if (d.sourceTile !== undefined && pocket.has(d.sourceTile)) {
          trappedTroops += d.budgetRemaining;
          trappedPushes.push({ ownerID: eid, dir: d });
        }
      }
    }

    // Pick the strongest active push of `attacker` on the closing bank.
    const gateBank = this.field.region(attackerID, gate);
    let payer: PushDirective | undefined;
    for (const d of this.field.pushes.get(attackerID) ?? []) {
      if (
        d.sourceTile === undefined ||
        map.ownerID(d.sourceTile) !== attackerID ||
        this.field.region(attackerID, d.sourceTile) !== gateBank
      ) {
        continue;
      }
      if (
        !payer ||
        (enemies.has(d.targetID) && !enemies.has(payer.targetID)) ||
        d.budgetRemaining > payer.budgetRemaining
      ) {
        payer = d;
      }
    }
    if (!payer) return undefined;

    const price =
      trappedTroops > 0
        ? occCost + trappedTroops * ENCLOSURE_CASUALTY_DISCOUNT
        : occCost;
    if (payer.budgetRemaining < price) return undefined;
    if (
      trappedTroops > 0 &&
      payer.budgetRemaining < trappedTroops * ENCLOSURE_MIN_SUPERIORITY
    ) {
      return undefined;
    }

    // Pay exact occupation + encirclement casualties from the closing push.
    payer.budgetRemaining = Math.max(0, payer.budgetRemaining - price);
    this.field.invalidate(attackerID);

    // Liquidate enemy push orders trapped inside the sealed pocket.
    for (const { ownerID, dir } of trappedPushes) {
      const list = this.field.pushes.get(ownerID);
      if (!list) continue;
      const idx = list.indexOf(dir);
      if (idx >= 0) list.splice(idx, 1);
      dir.budgetRemaining = 0;
      if (!list.length) this.field.pushes.delete(ownerID);
      this.field.invalidate(ownerID);
    }

    // Transfer defeat credit cleanly if any enemy loses its entire territory.
    for (const { player: defender, tiles: lost } of enemies.values()) {
      if (lost === defender.numTilesOwned()) {
        this.game.conquerPlayer(attacker, defender);
      }
    }

    // Conquer every enclosed tile: FlowField retreats trapped defenders inward
    // until the final tile eliminates them cleanly (exact 1e-6 mass conservation).
    for (let i = 0; i < count; i++) {
      attacker.conquer(queue[i]);
    }

    if (attacker.type() === PlayerType.Human) {
      this.game.addUpdate({
        type: GameUpdateType.QuickEnclosure,
        playerID: attacker.id(),
        tiles: count,
      });
    }
    for (const { player: defender, tiles: lost } of enemies.values()) {
      if (defender.type() !== PlayerType.Human) continue;
      this.game.addUpdate({
        type: GameUpdateType.QuickEnclosure,
        playerID: defender.id(),
        tiles: -lost,
      });
    }

    const cx = Math.round(sumX / count);
    const cy = Math.round(sumY / count);
    const centroid = map.isValidCoord(cx, cy) ? map.ref(cx, cy) : queue[0];
    return {
      attackerID,
      centroid,
      tiles: count,
      trappedTroops: Math.round(trappedTroops),
    };
  }
}
