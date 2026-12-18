import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import { Difficulty, Relation } from "@openfront/engine-api/game/GameTypes";
import { simpleHash } from "@openfront/engine-lib/Util";
import type { Attack, Game, Player } from "../../game/Game";
import type { QuickTroopFlow } from "../../game/QuickTroopFlow";
import { combatStride } from "../utils/QuickAttackPace";

const styles = ["Expander", "Breaker", "Counter"] as const;
export type QuickTactic = (typeof styles)[number];

// NationExecution rolls these three immutable values from gameID + playerID
// before difficulty or turn order matters. They are restored with the nation,
// so assigning a style never advances the shared simulation RNG.
export function quickTactic(
  id: string,
  trigger: number,
  reserve: number,
  expand: number,
): QuickTactic {
  const seed = simpleHash(`${id}:${trigger}:${reserve}:${expand}`);
  return styles[seed % styles.length];
}

const tactics = {
  [Difficulty.Easy]: { strength: 25, samples: 0 },
  [Difficulty.Medium]: { strength: 45, samples: 0 },
  [Difficulty.Hard]: { strength: 75, samples: 16 },
  [Difficulty.Impossible]: { strength: 90, samples: 48 },
};

// Breakers commit even on a uniform front. An Expander normally attacks
// across the whole line and only leans toward a clearly exposed flank.
export function planQuickPush(
  game: Game,
  player: Player,
  enemy: Player,
  tactic: QuickTactic = "Expander",
) {
  const flow = game.troopFlow;
  if (!flow || !enemy.numTilesOwned()) return;
  const { strength, samples } = tactics[game.config().gameConfig().difficulty];
  const breaker = tactic === "Breaker";
  if (
    !breaker &&
    (!samples ||
      !enemy.troops() ||
      player.incomingAttacks().some((a) => a.attacker() === enemy))
  )
    return;
  const map = game.map();
  const border = player.borderTiles();
  const stride = Math.max(1, Math.ceil(border.size / (samples || 4)));
  const average = enemy.troops() / enemy.numTilesOwned();
  const sides = [0, 0, 0, 0];
  let index = 0;
  let strongest = 0;
  let weakest = breaker ? Infinity : 9;
  let tile: TileRef | undefined;
  for (const home of border) {
    const n = map.neighbors4(home, sides);
    for (let j = 0; j < n; j++) {
      const away = sides[j];
      if (
        map.ownerID(away) !== enemy.smallID() ||
        !map.isLand(away) ||
        map.isImpassable(away)
      )
        continue;
      if (index++ % stride) break;
      const troops = flow.defenseAt(enemy, away);
      if (troops === undefined && !breaker) return;
      const level = average
        ? Math.round((10 * (troops ?? average)) / average)
        : 0;
      strongest = Math.max(level, strongest);
      if (level < weakest) {
        weakest = level;
        tile = away;
      }
      break;
    }
  }
  if (tile === undefined) return;
  if (breaker) return { map, tile, strength: Math.max(75, strength) };
  if (strongest - weakest >= 2) return { map, tile, strength: 50 };
}

const threatShare = 0.08;
const counterShare = threatShare / 2;

// A live column can move again before the new order is dispatched. Aim one
// march ahead, stopping at the first change of owner or at the map edge.
function leadBreach(
  map: GameMap,
  from: TileRef,
  contact: TileRef,
  troops: number,
) {
  const dx = map.x(contact) - map.x(from);
  const dy = map.y(contact) - map.y(from);
  const stride = combatStride(troops);
  let tile = contact;
  for (let i = 0; i < stride; i++) {
    const x = map.x(tile) + dx;
    const y = map.y(tile) + dy;
    if (!map.isValidCoord(x, y)) break;
    const next = map.ref(x, y);
    if (
      map.ownerID(next) !== map.ownerID(contact) ||
      !map.isLand(next) ||
      map.isImpassable(next)
    )
      break;
    tile = next;
  }
  return tile;
}

// Follow only a live contact. A spent assault leaves a real concentration
// of defenders behind, so a Counter can recognize its prepared line even
// after a save or the attack's removal. Never chase across a lost border.
export function planQuickFollowUp(
  game: Game,
  player: Player,
  flow: QuickTroopFlow,
  tactic: QuickTactic,
) {
  if (tactic === "Expander" || !player.troops()) return;
  const map = game.map();
  const sides = [0, 0, 0, 0];
  const { strength } = tactics[game.config().gameConfig().difficulty];
  if (tactic === "Breaker") {
    for (const push of player.outgoingAttacks()) {
      const enemy = push.target();
      if (
        !enemy.isPlayer() ||
        !push.isActive() ||
        push.retreating() ||
        push.retreated() ||
        !player.canAttackPlayer(enemy)
      )
        continue;
      // A partial push can leave its original contact behind the line.
      // Follow the nearest still supplied edge of this order, never a
      // disconnected pocket or another shore of the same opponent.
      const head = flow.visibleFront(push);
      if (head === undefined) continue;
      let next: TileRef | undefined;
      let from = head;
      let nearest = Infinity;
      for (const tile of push.borderTiles()) {
        if (map.ownerID(tile) !== enemy.smallID()) continue;
        const distance = map.euclideanDistSquared(head, tile);
        if (distance >= nearest) continue;
        const n = map.neighbors4(tile, sides);
        for (let i = 0; i < n; i++) {
          if (!flow.supplies(push, sides[i])) continue;
          nearest = distance;
          from = sides[i];
          next = tile;
          break;
        }
      }
      if (next !== undefined)
        return {
          enemy,
          tile: leadBreach(map, from, next, push.troops()),
          strength: Math.max(75, strength),
        };
    }
    return;
  }

  // An unseen broad attack or several simultaneous probes still tie up
  // defenders. Only counter once the combined live threat has subsided.
  let incoming = 0;
  for (const a of player.incomingAttacks()) {
    if (a.isActive() && !a.retreating() && !a.retreated())
      incoming += a.troops();
  }
  if (incoming >= Math.max(100, player.troops() * counterShare)) return;

  const average = player.troops() / player.numTilesOwned();
  let peak = average * 1.1;
  let counter: { enemy: Player; tile: TileRef; strength: number } | undefined;
  for (const home of player.borderTiles()) {
    const local = flow.defenseAt(player, home);
    if (local === undefined) return;
    if (local <= peak) continue;
    const n = map.neighbors4(home, sides);
    for (let i = 0; i < n; i++) {
      const tile = sides[i];
      const enemy = game.owner(tile);
      if (
        !enemy.isPlayer() ||
        enemy === player ||
        player.relation(enemy) !== Relation.Hostile ||
        !player.canAttack(tile) ||
        player.outgoingAttacks().some((a) => a.target() === enemy)
      )
        continue;
      peak = local;
      counter = { enemy, tile, strength };
      break;
    }
  }
  return counter;
}

// Only reconsider the front on the nation's normal decision tick. A probe
// or an ordinary full-line attack shouldn't interrupt its expansion.
export function planQuickDefense(
  game: Game,
  player: Player,
  flow: QuickTroopFlow,
  tactic: QuickTactic = "Expander",
) {
  const army = player.troops();
  if (!army) return;
  const counter = tactic === "Counter";
  const minimum = Math.max(100, army * (counter ? counterShare : threatShare));
  let threat: { attack: Attack; head: TileRef } | undefined;
  let incoming = 0;
  for (const attack of player.incomingAttacks()) {
    if (
      !attack.isActive() ||
      attack.retreating() ||
      attack.retreated() ||
      player.isFriendly(attack.attacker())
    )
      continue;
    incoming += attack.troops();
    if (
      attack.troops() < minimum ||
      (threat && attack.troops() <= threat.attack.troops())
    )
      continue;
    // The visible pressure on the map, never the opponent's destination.
    const head = flow.visibleFront(attack);
    if (
      head !== undefined &&
      game.ownerID(head) === attack.attacker().smallID()
    )
      threat = { attack, head };
  }
  if (!threat) return;

  const { attack, head } = threat;
  const enemy = attack.attacker();
  const map = game.map();
  const { strength, samples } = tactics[game.config().gameConfig().difficulty];
  const border = player.borderTiles();
  // A second substantial attack calls for holding the remaining reserves.
  const canFlank =
    !counter &&
    samples > 0 &&
    incoming - attack.troops() < minimum &&
    incoming < army;
  const stride = canFlank ? Math.ceil(border.size / samples) : 0;
  const minDistance = Math.max(12 ** 2, player.numTilesOwned() / 4);
  const average = enemy.troops() / enemy.numTilesOwned();
  const sides = [0, 0, 0, 0];
  const nearby = map.bfs(
    head,
    (m, tile) =>
      m.ownerID(tile) === enemy.smallID() && m.manhattanDist(head, tile) <= 8,
  );
  let contact: TileRef | undefined;
  let nearest = Infinity;
  let flank: TileRef | undefined;
  let weakest = Infinity;
  let farthest = 0;
  let index = 0;
  for (const home of border) {
    const distance = map.euclideanDistSquared(home, head);
    // The displayed head can lag one combat tick. Never project pressure
    // through a channel to an unrelated front of the same nation.
    const near = distance <= 8 ** 2 && distance < nearest;
    if (!near && (!stride || distance < minDistance)) continue;
    const n = map.neighbors4(home, sides);
    for (let i = 0; i < n; i++) {
      const away = sides[i];
      if (
        map.ownerID(away) !== enemy.smallID() ||
        !map.isLand(away) ||
        map.isImpassable(away)
      )
        continue;
      if (near) {
        if (!nearby.has(away)) continue;
        contact = home;
        nearest = distance;
        break;
      }
      // Sample only the shared edge. Treat the visible garrison as thin,
      // ordinary or reinforced. Never send a counter into the last group.
      if (index++ % stride) break;
      const troops = flow.density(enemy, away);
      if (troops > average * 1.1) break;
      const level = troops < average * 0.8 ? 0 : 1;
      if (level < weakest || (level === weakest && distance > farthest)) {
        weakest = level;
        farthest = distance;
        flank = away;
      }
      break;
    }
  }
  if (contact === undefined) return;
  // A notch can fall between a decision and dispatch. Look a few steps
  // inland on our own connected ground, including around a bend.
  const line = contact;
  const rear = map.bfs(
    line,
    (m, tile) =>
      m.ownerID(tile) === player.smallID() && m.manhattanDist(line, tile) <= 7,
  );
  let rally = line;
  for (const tile of rear) {
    if (
      !border.has(tile) &&
      map.euclideanDistSquared(tile, head) >
        map.euclideanDistSquared(rally, head)
    )
      rally = tile;
  }
  return { attack, incoming, strength, rally, flank };
}
