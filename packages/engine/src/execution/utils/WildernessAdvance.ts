import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import {
  MIN_WILDERNESS_STRIDE,
  STARTING_MANPOWER,
} from "../../configuration/EngineConfig";
import type { Attack } from "../../game/Game";
import type { QuickTroopFlow } from "../../game/QuickTroopFlow";
import type { FlatBinaryHeap } from "./FlatBinaryHeap";
import { FocusedAttackQueue } from "./FocusedAttackQueue";

// Distance along passable land per simulation tick. Every simultaneous
// wilderness order must respect this, even if two waves have just joined.
export const MARCH_DISTANCE = 2;
// Simulation units per cell of front for half marching speed.
const HALF_SPEED_DENSITY = 400;

// One slice of a moving front. The heap chooses where a wave is headed.
// A wide wave has many points working in parallel; repeatedly queuing a
// cell or leaving a flank behind the head must not create extra frontage.
export class WildernessAdvance {
  private readonly width: number;
  readonly frontage: number;
  private readonly share: number;
  readonly otherTroops: number;
  readonly lastArrival: number;

  constructor(
    map: GameMap,
    attack: Attack,
    queue: FlatBinaryHeap | FocusedAttackQueue,
    flow: QuickTroopFlow,
  ) {
    const total = flow.wildernessForce(attack);
    this.otherTroops = total - attack.troops();
    this.share = total ? attack.troops() / total : 1;
    const owner = attack.attacker().smallID();
    const contacts = new Map<TileRef, number>();
    const sides = [0, 0, 0, 0];
    let first = Infinity;
    queue.forEachCandidate((tile, priority) => {
      if (
        priority >= (contacts.get(tile) ?? Infinity) ||
        map.ownerID(tile) ||
        !map.isLand(tile) ||
        map.isImpassable(tile)
      )
        return;
      const n = map.neighbors4(tile, sides);
      for (let i = 0; i < n; i++) {
        if (
          map.ownerID(sides[i]) === owner &&
          flow.supplies(attack, sides[i])
        ) {
          contacts.set(tile, priority);
          first = Math.min(first, priority);
          break;
        }
      }
    });
    const focus = queue instanceof FocusedAttackQueue ? queue.focusStrength : 0;
    // Full focus scores already measure distance along the intended route.
    // Do not pour spare work into a far-away flank when the tip is blocked.
    // Unsteered orders may still have disconnected or stolen tiles in
    // the heap. For a point launch only the head and its next reachable
    // rank can count toward the original deployment rate.
    this.frontage = Math.max(
      1,
      focus === 100
        ? Math.min(attack.borderSize(), contacts.size * MARCH_DISTANCE)
        : contacts.size,
    );
    this.lastArrival = focus === 100 ? first + MARCH_DISTANCE : Infinity;
    let width = 0;
    const directed = focus / 100;
    for (const score of contacts.values()) {
      // One rank of the directed wave is already near the head. The
      // rest of the force fans out over the remaining contact points.
      const offset = (score - first) / (focus === 100 ? 1 : 10);
      width += 1 - directed + directed / (1 + offset * offset);
    }
    this.width = Math.max(1, width);
  }

  // Distance per tick at each lane, with diminishing returns from adding
  // more soldiers along that lane. The same limit applies at every focus.
  private speed(troops: number, base: number) {
    const density = troops / this.width;
    return (
      base +
      ((MARCH_DISTANCE - base) * density) / (density + HALF_SPEED_DENSITY)
    );
  }

  fraction(troops: number, openingFraction: number): number {
    // Preserve the native terrain/force response of a starting army. Only
    // reserves beyond that fill the unused marching capacity. Neither the
    // opening nor a narrow column may outrun its actual deployment.
    const opening = 1 / (openingFraction * this.width);
    const unopposed = this.speed(
      Math.max(0, troops - STARTING_MANPOWER),
      opening,
    );
    const limit = this.speed(troops, MIN_WILDERNESS_STRIDE);
    return 1 / (this.share * this.width * Math.min(limit, unopposed));
  }
}
