import type { TileRef } from "@openfront/engine-api/game/GameMap";
import { Difficulty } from "@openfront/engine-api/game/GameTypes";
import type { Attack, Game, Player } from "../../game/Game";
import type { QuickTroopFlow } from "../../game/QuickTroopFlow";

const tactics = {
  [Difficulty.Easy]: { strength: 25, samples: 0 },
  [Difficulty.Medium]: { strength: 45, samples: 0 },
  [Difficulty.Hard]: { strength: 75, samples: 16 },
  [Difficulty.Impossible]: { strength: 90, samples: 48 },
};

// Keep the original decision about whom to attack and with how many troops.
// Only bias the existing push when the shared border has a visible weak side.
export function planQuickPush(game: Game, player: Player, enemy: Player) {
  const flow = game.troopFlow;
  if (!flow || !enemy.troops() || !enemy.numTilesOwned()) return;
  const { strength, samples } = tactics[game.config().gameConfig().difficulty];
  if (!samples || player.incomingAttacks().some((a) => a.attacker() === enemy))
    return;
  const map = game.map();
  const border = player.borderTiles();
  const stride = Math.max(1, Math.ceil(border.size / samples));
  const average = enemy.troops() / enemy.numTilesOwned();
  const sides = [0, 0, 0, 0];
  let index = 0;
  let strongest = 0;
  let weakest = 9;
  let tile: TileRef | undefined;
  for (const home of border) {
    const n = map.neighbors4(home, sides);
    for (let j = 0; j < n; j++) {
      const away = sides[j];
      if (map.ownerID(away) !== enemy.smallID()) continue;
      if (index++ % stride) break;
      const troops = flow.defenseAt(enemy, away);
      if (troops === undefined) return;
      const level = Math.round((10 * troops) / average);
      strongest = Math.max(level, strongest);
      if (level < weakest) {
        weakest = level;
        tile = away;
      }
      break;
    }
  }
  if (tile !== undefined && strongest - weakest >= 2)
    return { map, tile, strength };
}

// Only reconsider the front on the nation's normal decision tick. A probe
// or an ordinary full-line attack shouldn't interrupt its expansion.
export function planQuickDefense(
  game: Game,
  player: Player,
  flow: QuickTroopFlow,
) {
  const army = player.troops();
  if (!army) return;
  const minimum = Math.max(100, army * 0.08);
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
    samples > 0 && incoming - attack.troops() < minimum && incoming < army;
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
