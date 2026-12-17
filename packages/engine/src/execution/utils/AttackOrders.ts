import type { TileRef } from "@openfront/engine-api/game/GameMap";
import type { TerraNullius } from "@openfront/engine-api/game/GameTypes";
import type { GuardPaint } from "@openfront/engine-api/game/QuickGuard";
import type { Attack, Game, Player } from "../../game/Game";
import type { QuickTroopFlow } from "../../game/QuickTroopFlow";
import type { FlatBinaryHeap } from "./FlatBinaryHeap";
import { FocusedAttackQueue } from "./FocusedAttackQueue";

export type AttackQueue = FlatBinaryHeap | FocusedAttackQueue;

export function focusedQueue(queue: AttackQueue) {
  return queue instanceof FocusedAttackQueue ? queue : undefined;
}

export function issueHomeOrder(
  mg: Game,
  owner: Player,
  focus: FocusedAttackQueue | undefined,
  requested: number | null,
  paint?: GuardPaint,
) {
  if (!mg.troopFlow || !focus) {
    console.error(`Player ${owner} cannot attack itself`);
    return;
  }
  const troops = requested ?? mg.config().attackAmount(owner, owner);
  if (paint)
    mg.troopFlow.paint(
      owner,
      focus.focusTile,
      troops,
      focus.focusStrength,
      paint,
    );
  else mg.troopFlow.rally(owner, focus.focusTile, troops, focus.focusStrength);
}

// Only a paid land order can allocate a home reserve. A landing or a
// pre-funded order uses the original path even in a game with troop flow.
export function deployTroops(
  mg: Game,
  owner: Player,
  targetID: number,
  requested: number,
  focus: FocusedAttackQueue | undefined,
  removeTroops: boolean,
  sourceTile: TileRef | null,
) {
  const flow = removeTroops && sourceTile === null ? mg.troopFlow : undefined;
  if (flow) {
    focus?.prepare(mg, owner.borderTiles(), targetID);
    const origin = focus ? focus.source : flow.contact(owner, targetID);
    if (origin === null) return;
    const dispatch = flow.dispatch(
      owner,
      requested,
      origin,
      focus?.focusStrength ?? 0,
      focus?.frontRadius ?? Math.sqrt(owner.numTilesOwned()) * 0.25,
      focus?.focusTile,
    );
    return { ...dispatch, flow };
  }
  let troops = requested;
  if (removeTroops) {
    troops = Math.min(owner.troops(), troops);
    // Take the amount that was actually deducted, not the amount asked for.
    // removeTroops() floors, so a fractional request leaves the attack
    // holding troops the owner never paid for — and retreat refunds the
    // combined total, turning the leftover fractions into free troops.
    troops = owner.removeTroops(troops);
  }
  return { troops, flow: undefined, front: undefined };
}

// Return false if the arriving army was consumed by the clash. The order
// remains responsible for its own active flag, even when reinforcing another.
export function resolveContacts(
  attack: Attack,
  owner: Player,
  target: Player | TerraNullius,
  arriving: number,
  flow: QuickTroopFlow | undefined,
): boolean {
  for (const incoming of owner.incomingAttacks()) {
    if (incoming.attacker() === target) {
      if (!flow) {
        if (incoming.troops() > attack.troops()) {
          incoming.setTroops(incoming.troops() - attack.troops());
          attack.delete();
          return false;
        }
        attack.setTroops(attack.troops() - incoming.troops());
        incoming.delete();
        continue;
      }
      if (incoming.retreating() || incoming.retreated()) continue;
      const contact = flow.collide(attack, incoming);
      // After a partial clash, the same fraction of the smaller army
      // has already fought. A split command must have the same result
      // as sending all its soldiers together on this line.
      const carried = attack.troops() - arriving;
      const unopposed = Math.max(0, incoming.troops() - carried);
      const offset = Math.min(unopposed, arriving) * contact;
      arriving -= offset;
      incoming.setTroops(incoming.troops() - offset);
      attack.setTroops(attack.troops() - offset);
      if (incoming.troops() === 0) incoming.delete();
      if (attack.troops() === 0) {
        attack.delete();
        return false;
      }
    }
  }
  if (!flow && attack.sourceTile() === null) {
    for (const outgoing of owner.outgoingAttacks()) {
      if (outgoing !== attack && outgoing.target() === attack.target()) {
        attack.setTroops(attack.troops() + outgoing.troops());
        outgoing.delete();
      }
    }
  }
  return true;
}
