import type { TileRef } from "@openfront/engine-api/game/GameMap";
import type { Attack, Player } from "./Game";
import type { QuickLandTraversal } from "./QuickLandTraversal";
import type { Front } from "./QuickTroopFlowSchema";

// One transient ledger per wider push during order intake. A lane represents
// a contact on the target side, as in the advance queue. No marching time,
// land cost or combat damage is calculated here.
export class QuickLineIntercept {
  private readonly line: TileRef[] = [];
  private readonly spent: Float64Array;
  private totalSpent = 0;

  constructor(
    private readonly land: QuickLandTraversal,
    private readonly order: Attack,
    private readonly wide: Front,
    private readonly enemy: Player,
  ) {
    const { map, links, sides } = land;
    const owner = order.attacker();
    enemy.borderTiles().forEach((tile) => {
      if (map.isImpassable(tile) || !map.isLand(tile)) return;
      const n = map.neighbors4(tile, sides);
      for (let j = 0; j < n; j++) {
        if (links.connected(owner, wide.origin, sides[j])) {
          this.line.push(tile);
          break;
        }
      }
    });
    this.spent = new Float64Array(this.line.length);
  }

  // Both orders survived a previous meeting. A fresh click must not send
  // the same surviving line back to intercept the same point. Reconstruct
  // the occupied lanes from active fronts, also after loading a save.
  reserve(point: Front, overlap: number, carried: number) {
    this.visit(point, overlap, carried, (i, cap) => {
      this.spent[i] = Math.max(this.spent[i], cap);
    });
  }

  intercept(point: Front, overlap: number, available: number) {
    const total = this.order.troops() + this.totalSpent;
    let limit = 0;
    const shares = new Float64Array(this.line.length);
    this.visit(point, overlap, total, (i, cap) => {
      const left = Math.max(0, cap - this.spent[i]);
      shares[i] = left;
      limit += left;
    });
    if (limit <= 0) return 0;

    // A probe below the local reserve is stopped completely. Split or
    // overlapping orders can spend each part of the line only once.
    const loss = Math.min(available, this.order.troops(), limit);
    const ratio = loss / limit;
    for (let i = 0; i < shares.length; i++) this.spent[i] += shares[i] * ratio;
    this.totalSpent += loss;
    return loss;
  }

  private visit(
    point: Front,
    overlap: number,
    troops: number,
    visit: (i: number, capacity: number) => void,
  ) {
    const { land, line, wide, enemy } = this;
    if (!line.includes(point.origin)) return;
    const labels = land.links.islandLabels(enemy);
    land.flood(enemy.smallID(), point.origin, point.width);
    // The shared broad component meets everywhere on this shore. Two
    // aimed components meet where their heads overlap. Only the difference
    // in concentration is limited to the lanes within reach of the point.
    const shared = (100 - point.strength + wide.strength * overlap) / 100;
    const local = (point.strength - wide.strength) / 100;
    const perTile = troops / line.length;
    for (let i = 0; i < line.length; i++) {
      const tile = line[i];
      if (labels && labels[tile] !== labels[point.origin]) continue;
      const share = shared + (land.marks[tile] === land.stamp ? local : 0);
      visit(i, perTile * share);
    }
  }
}
