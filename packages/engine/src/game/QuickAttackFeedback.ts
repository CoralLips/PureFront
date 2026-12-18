import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import { PlayerType } from "@openfront/engine-api/game/GameTypes";
import type {
  QuickAttackFeedbackUpdate,
  QuickAttackReason,
} from "@openfront/engine-api/game/GameUpdates";
import type { Attack, Player } from "./Game";
import { QuickCombatSignal } from "./QuickCombatSignal";
import type { QuickFrontTracker } from "./QuickFrontTracker";

type Feedback = QuickAttackFeedbackUpdate;

// One frame of receipts, in simulation units. Neither the simulation nor
// snapshots consult this buffer. A player may have many orders on one front.
export class QuickAttackFeedback {
  readonly #orders = new Map<Attack, Feedback>();
  readonly #rejected: Feedback[] = [];
  // Presentation history only. A merged wave keeps its original identity.
  readonly #signals = new WeakMap<Attack, QuickCombatSignal>();
  #tick = 0;

  constructor(private readonly tracker: QuickFrontTracker) {}

  clear() {
    this.#tick++;
    this.#orders.clear();
    this.#rejected.length = 0;
  }

  view(player: Player): Feedback[] {
    // Hand out copies: a host can retain multiple ticks in a single batch.
    const id = player.id();
    const result: Feedback[] = [];
    for (const f of this.#orders.values())
      if (f.playerID === id) result.push({ ...f });
    for (const f of this.#rejected)
      if (f.playerID === id) result.push({ ...f });
    return result;
  }

  reject(
    player: Player,
    contactTile: TileRef,
    reason: QuickAttackReason,
    availableTroops?: number,
  ) {
    if (player.type() !== PlayerType.Human) return;
    this.#rejected.push({
      playerID: player.id(),
      contactTile,
      state: "ended",
      reason,
      advancedTiles: 0,
      spentTroops: 0,
      returnedTroops: 0,
      ...(availableTroops !== undefined && { availableTroops }),
    });
  }

  private entry(attack: Attack, tile?: TileRef) {
    let f = this.#orders.get(attack);
    if (f) return f;
    if (attack.attacker().type() !== PlayerType.Human) return;
    const contactTile =
      tile ?? this.tracker.fronts.get(attack)?.origin ?? attack.sourceTile();
    if (contactTile === null || contactTile === undefined) return;
    f = {
      playerID: attack.attacker().id(),
      attackID: attack.id(),
      contactTile,
      state: "waiting",
      reason: "advancing",
      advancedTiles: 0,
      spentTroops: 0,
      returnedTroops: 0,
    };
    this.#orders.set(attack, f);
    return f;
  }

  dispatch(attack: Attack, merged: boolean, availableTroops: number) {
    const f = this.entry(attack);
    if (!f) return;
    if (merged) f.reason = "merged";
    f.availableTroops = availableTroops;
  }

  advance(
    attack: Attack,
    tile: TileRef,
    cost: number,
    count: number,
    contrast = 0,
  ) {
    const f = this.entry(attack, tile);
    if (!f) return;
    f.advancedTiles += count;
    f.spentTroops += cost;
    f.state = "advancing";
    f.reason = "advancing";
    f.contactTile = tile;
    if (!contrast) return;
    let signal = this.#signals.get(attack);
    if (!signal) {
      // The moving head alone cannot tell whether a spearhead was severed.
      const home = this.tracker.fronts.get(attack)?.deploymentOrigin;
      signal = new QuickCombatSignal(
        (tile) =>
          this.tracker.supplies(attack, tile) &&
          (home === undefined || this.tracker.supplies(attack, home)),
      );
      this.#signals.set(attack, signal);
    }
    signal.contact(tile, contrast);
  }

  // Evaluate only after counterattacks have had a chance to retake cells.
  // Receipts can be read more than once without advancing the detector.
  finishTick(map: GameMap) {
    for (const [attack, f] of this.#orders) {
      if (f.state === "ended" || !attack.isActive()) continue;
      const signal = this.#signals.get(attack);
      if (!signal) continue;
      const event = signal.evaluate(
        this.#tick,
        f,
        map,
        attack.attacker().smallID(),
      );
      if (event) {
        f.reason = event.reason;
        f.contactTile = event.tile;
      }
    }
  }

  wait(attack: Attack, blocked?: TileRef) {
    const f = this.entry(attack, blocked);
    if (!f || f.advancedTiles || f.state === "ended") return;
    if (blocked !== undefined) {
      f.reason = "counter_clash";
      f.contactTile = blocked;
    }
  }

  clash(attack: Attack, loss: number) {
    const f = this.entry(attack);
    if (!f) return;
    f.spentTroops += loss;
    f.reason = "counter_clash";
    f.contactTile = this.tracker.fronts.get(attack)?.origin ?? f.contactTile;
    if (!attack.troops()) f.state = "ended";
  }

  end(
    attack: Attack,
    reason: QuickAttackReason,
    returnedTroops = 0,
    tile?: TileRef,
  ) {
    const f = this.entry(attack, tile);
    if (!f || f.state === "ended") return;
    f.state = "ended";
    f.reason = reason;
    f.returnedTroops = returnedTroops;
    f.spentTroops += Math.max(0, attack.troops() - returnedTroops);
    if (tile !== undefined) f.contactTile = tile;
    if (reason === "insufficient_troops" || reason === "cut_off")
      f.availableTroops = attack.troops();
  }
}
