import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import type { FocusedAttackQueue } from "../execution/utils/FocusedAttackQueue";
import type { Attack } from "./Game";
import type { QuickTroopFlow } from "./QuickTroopFlow";

export type LabelQueue = Pick<
  FocusedAttackQueue,
  "focusStrength" | "source" | "approach" | "focusTile" | "forEachCandidate"
>;

export function quickFrontLabel(
  map: GameMap,
  attack: Attack,
  queue: LabelQueue,
  flow: QuickTroopFlow,
): TileRef | undefined {
  const { source, approach, focusTile: aim, focusStrength } = queue;
  if (source === null) return;
  const sides = [0, 0, 0, 0];
  const owner = attack.attacker().smallID();
  const target = attack.target().smallID();
  const border = attack.borderTiles();
  const contact = (t: TileRef) =>
    map.ownerID(t) === target &&
    border.has(t) &&
    map.isLand(t) &&
    !map.isImpassable(t);
  const supplied = (t: TileRef) =>
    map.ownerID(t) === owner && map.isLand(t) && flow.supplies(attack, t);
  let from = source;
  if (approach?.length) {
    // A detour has a known centreline. Walking it from the far end also
    // handles a cut behind the head without sending the label back home.
    if (map.ownerID(aim) === target) {
      for (let i = approach.length - 1; i >= 0; i--) {
        const t = i ? approach[i - 1] : source;
        if (contact(approach[i]) && supplied(t)) return t;
      }
    }
    from = approach[approach.length - 2] ?? source;
  }
  const ax = map.x(aim),
    ay = map.y(aim);
  const dx = ax - map.x(from),
    dy = ay - map.y(from);
  // A wall through a radial front can leave two symmetric arcs. Prefer
  // the side facing the map centre within a single grid step, independent
  // of the order in which tied heap entries happen to be visited.
  const radial = focusStrength === 100 && map.ownerID(aim) === owner;
  const centre =
    (map.width() - 1 - 2 * ax) * dy - (map.height() - 1 - 2 * ay) * dx;
  const step = Math.abs(dx) + Math.abs(dy);

  // Stay on the attacking side of this order's pending contacts. The full
  // attack border also contains untouched contacts from every other front.
  let best = -Infinity;
  let bestOffset = Infinity;
  let head: TileRef | undefined;
  queue.forEachCandidate((tile) => {
    if (!contact(tile)) return;
    const n = map.neighbors4(tile, sides);
    for (let i = 0; i < n; i++) {
      const t = sides[i];
      const x = map.x(t) - ax;
      const y = map.y(t) - ay;
      // A point order keeps its bearing as the wave opens into a ring.
      // Partial orders queue the entire border, including the opposite
      // shore, so prefer the contact closest to the click along that axis.
      const forward = x * dx + y * dy;
      const side = x * dy - y * dx;
      const across = Math.abs(side);
      const outside = radial && (centre < 0 ? side > 0 : side < 0);
      const score =
        (focusStrength === 100 ? forward : -Math.abs(forward)) -
        across -
        (outside ? step : 0);
      const offset = outside ? Infinity : across;
      if (
        score < best ||
        (score === best && offset >= bestOffset) ||
        !supplied(t)
      )
        continue;
      head = t;
      best = score;
      bestOffset = offset;
    }
  });
  return head;
}
