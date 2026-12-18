import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import { PlayerType } from "@openfront/engine-api/game/GameTypes";
import {
  GameUpdateType,
  type QuickEnclosureShortfallUpdate,
  type QuickOccupationUpdate,
} from "@openfront/engine-api/game/GameUpdates";
import type { Attack, Game, Player } from "./Game";
import type { QuickFrontTracker } from "./QuickFrontTracker";
import type { QuickLandTraversal } from "./QuickLandTraversal";

// Tick-local payments and messages. No ownership or pacing state is kept here.
export class QuickOccupation {
  // The exact payer is used for both pockets and same-tick reinforcements.
  private readonly advances = new Map<TileRef, Attack>();
  private readonly gaps = new Map<TileRef, QuickEnclosureShortfallUpdate>();
  private occupation?: QuickOccupationUpdate;
  private readonly map: GameMap;

  constructor(
    private readonly game: Game,
    private readonly land: QuickLandTraversal,
    private readonly tracker: QuickFrontTracker,
  ) {
    this.map = land.map;
  }

  capturedBy(tile: TileRef) {
    return this.advances.get(tile);
  }

  advanced(attack: Attack, tile: TileRef, cost: number) {
    this.advances.set(tile, attack);
    this.recordOccupation(attack.attacker(), 1, cost);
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
      (!closing && !this.tracker.fronts.has(order)) ||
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
      visible || (closing && this.tracker.fronts.get(order)?.aim === source);
    // The queue covers the whole mainland even on a directed order. Only
    // the surviving front after merging may fund a directed retry.
    const origin = closing ? undefined : this.tracker.visibleFront(order);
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
          if (this.tracker.supplies(order, land)) {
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
    const feedback = this.game.troopFlow?.feedback;
    feedback?.advance(
      order,
      closing ? source : pocket[0],
      cost,
      count,
      "breakthrough",
    );
    for (let i = 0; i < count; i++) this.advances.set(pocket[i], order);
    // A fully spent order must not absorb another click before its next tick.
    if (!order.troops()) {
      feedback?.end(order, "completed");
      order.delete();
    }
    this.recordOccupation(player, count, cost);
    return true;
  }

  finishTick() {
    for (const [tile, gap] of this.gaps) {
      if (this.game.owner(tile).id() !== gap.playerID) this.game.addUpdate(gap);
    }
    this.gaps.clear();
    this.advances.clear();
    this.occupation = undefined;
  }
}
