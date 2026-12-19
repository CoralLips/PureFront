import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import { Difficulty, Relation } from "@openfront/engine-api/game/GameTypes";
import { simpleHash } from "@openfront/engine-lib/Util";
import type { Game, Player } from "../../game/Game";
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
  const { troopFlow, flowV2 } = game;
  if ((!troopFlow && !flowV2) || !enemy.numTilesOwned()) return;
  const { strength, samples } = tactics[game.config().gameConfig().difficulty];
  const breaker = tactic === "Breaker";
  if (
    !breaker &&
    (!samples ||
      !enemy.troops() ||
      player.incomingAttacks().some((a) => a.attacker() === enemy) ||
      flowV2
        ?.incomingPressure(player)
        .some((p) => p.enemyID === enemy.smallID()))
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
      const troops =
        flowV2?.defenseAt(away) ?? troopFlow?.defenseAt(enemy, away);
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

export interface CounterAnchor {
  enemyID: number;
  rally: TileRef;
  budget: number;
}

// Rallies last 45 ticks. The next decision can be later, so look for a
// surviving shared edge reachable from the remembered position by land.
export function planFlowCounter(
  game: Game,
  player: Player,
  anchor: CounterAnchor,
) {
  const flow = game.flowV2;
  if (!flow) return;
  const { enemyID, rally, budget } = anchor;
  const map = game.map();
  const enemy = game.playerBySmallID(enemyID);
  if (
    !enemy.isPlayer() ||
    !enemy.isAlive() ||
    !player.canAttackPlayer(enemy) ||
    player.relation(enemy) !== Relation.Hostile ||
    flow.field.freeMass(player.smallID(), rally) < 1 ||
    flow.activePushes(player.smallID()).some((p) => p.targetID === enemyID) ||
    flow.incomingPressure(player).reduce((sum, p) => sum + p.remaining, 0) >=
      Math.max(100, player.troops() * counterShare)
  )
    return;
  const rear = map.bfs(
    rally,
    (m, t) =>
      m.ownerID(t) === player.smallID() &&
      m.isLand(t) &&
      !m.isImpassable(t) &&
      m.manhattanDist(rally, t) <= 8,
  );
  let nearest = Infinity;
  let tile: TileRef | undefined;
  const sides = [0, 0, 0, 0];
  for (const home of rear) {
    const n = map.neighbors4(home, sides);
    for (let i = 0; i < n; i++) {
      const away = sides[i];
      if (map.ownerID(away) !== enemyID) continue;
      const distance = map.euclideanDistSquared(rally, away);
      if (distance >= nearest || !player.canAttack(away)) continue;
      nearest = distance;
      tile = away;
    }
  }
  if (tile === undefined) return;
  const { strength } = tactics[game.config().gameConfig().difficulty];
  return { enemy, tile, strength, budget };
}

// A Breaker reinforces the current breach of its own live column.
export function planFlowBreakthrough(game: Game, player: Player) {
  const flow = game.flowV2;
  if (!flow) return;
  const { strength } = tactics[game.config().gameConfig().difficulty];
  for (const push of flow.activePushes(player.smallID())) {
    const head = push.sourceTile;
    if (!push.targetID || head === undefined || push.budgetRemaining < 1)
      continue;
    const enemy = game.playerBySmallID(push.targetID);
    if (!enemy.isPlayer() || !player.canAttackPlayer(enemy)) continue;
    const bank = flow.field.region(player.smallID(), head);
    if (bank.mass < 1) continue;
    for (const tile of game.neighbors(head)) {
      if (game.owner(tile) !== enemy || !player.canAttack(tile)) continue;
      // A deep aim can be closer to a different island. Fall back to the
      // contact only if dispatch would still draw from the original bank.
      const lead = leadBreach(game.map(), head, tile, push.budgetRemaining);
      for (const aim of [lead, tile]) {
        const source = flow.field.supply.departure(player, push.targetID, aim);
        if (
          source !== undefined &&
          flow.field.region(player.smallID(), source) === bank
        )
          return { enemy, tile: aim, strength: Math.max(75, strength) };
      }
    }
  }
}

function mainThreat(game: Game, player: Player, minimum: number) {
  let threat:
    | { enemy: Player; head: TileRef; contact?: TileRef; budget: number }
    | undefined;
  let incoming = 0;
  if (game.flowV2) {
    for (const p of game.flowV2.incomingPressure(player)) {
      const enemy = game.owner(p.source);
      if (!enemy.isPlayer() || player.isFriendly(enemy)) continue;
      incoming += p.remaining;
      if (p.remaining < minimum || (threat && p.remaining <= threat.budget))
        continue;
      threat = {
        enemy,
        head: p.source,
        contact: p.contact,
        budget: p.remaining,
      };
    }
    return { threat, incoming };
  }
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
      (threat && attack.troops() <= threat.budget)
    )
      continue;
    // The visible pressure on the map, never the opponent's destination.
    const head = game.troopFlow?.visibleFront(attack);
    if (
      head !== undefined &&
      game.ownerID(head) === attack.attacker().smallID()
    )
      threat = { enemy: attack.attacker(), head, budget: attack.troops() };
  }
  return { threat, incoming };
}

// Only reconsider the front on the nation's normal decision tick.
export function planQuickDefense(
  game: Game,
  player: Player,
  tactic: QuickTactic = "Expander",
) {
  const army = player.troops();
  if (!army) return;
  const counter = tactic === "Counter";
  const minimum = Math.max(100, army * (counter ? counterShare : threatShare));
  const { threat, incoming } = mainThreat(game, player, minimum);
  if (!threat) return;

  const { enemy, head, budget } = threat;
  const { flowV2, troopFlow } = game;
  const map = game.map();
  const { strength, samples } = tactics[game.config().gameConfig().difficulty];
  const border = player.borderTiles();
  // A second substantial attack calls for holding the remaining reserves.
  const canFlank =
    !counter && samples > 0 && incoming - budget < minimum && incoming < army;
  const stride = canFlank ? Math.ceil(border.size / samples) : 0;
  const minDistance = Math.max(12 ** 2, player.numTilesOwned() / 4);
  const average = enemy.troops() / enemy.numTilesOwned();
  const sides = [0, 0, 0, 0];
  const nearby =
    !flowV2 &&
    map.bfs(
      head,
      (m, tile) =>
        m.ownerID(tile) === enemy.smallID() && m.manhattanDist(head, tile) <= 8,
    );
  let contact = threat.contact;
  const bank =
    contact === undefined
      ? undefined
      : flowV2?.field.region(player.smallID(), contact);
  let nearest = Infinity;
  let flank: TileRef | undefined;
  let weakest = Infinity;
  let farthest = 0;
  let index = 0;
  for (const home of border) {
    if (flowV2 && !stride) break;
    const distance = map.euclideanDistSquared(home, head);
    // The displayed head can lag one combat tick. Never project pressure
    // through a channel to an unrelated front of the same nation.
    const near = nearby && distance <= 8 ** 2 && distance < nearest;
    if (!near && (!stride || distance < minDistance)) continue;
    if (bank && flowV2?.field.region(player.smallID(), home) !== bank) continue;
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
      const troops = flowV2?.defenseAt(away) ?? troopFlow!.density(enemy, away);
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
      m.ownerID(tile) === player.smallID() &&
      m.isLand(tile) &&
      !m.isImpassable(tile) &&
      m.manhattanDist(line, tile) <= (flowV2 ? 3 : 7),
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
  return { enemy, budget, incoming, strength, rally, flank };
}
