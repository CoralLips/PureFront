import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import type { QuickAttackFeedbackUpdate } from "@openfront/engine-api/game/GameUpdates";

// Presentation only. Look for a sustained stall (~1 s) or a deep, connected
// advance through a weak garrison. Neither aim nor focus predicts the outcome.
const STALL_TICKS = 10;
const BREAK_TICKS = 3;
const BREAK_DEPTH = 6;
type Signal = "heavy_defense" | "breakthrough";

export class QuickCombatSignal {
  private lastTick = -1;
  private heavy: TileRef[] = [];
  private thin: TileRef[] = [];
  private watching?: Signal;
  private announced?: Signal;
  private readonly recent: TileRef[][] = [];
  private readonly neighbors = [0, 0, 0, 0];

  constructor(private readonly supplied: (tile: TileRef) => boolean) {}

  contact(tile: TileRef, contrast: number) {
    // (local - average) / (local + average). Ignore rounding and ordinary
    // variations: at least 1.5x normal, or less than 85% of normal.
    if (contrast >= 0.2) this.heavy.push(tile);
    else if (contrast < -0.08) this.thin.push(tile);
  }

  evaluate(
    tick: number,
    frame: Pick<QuickAttackFeedbackUpdate, "advancedTiles" | "reason">,
    map: GameMap,
    owner: number,
  ): { reason: Signal; tile: TileRef } | undefined {
    const consecutive = tick === this.lastTick + 1;
    this.lastTick = tick;
    const gained = frame.advancedTiles;
    const stalled =
      gained === 0
        ? consecutive && this.watching === "heavy_defense"
        : gained <= 2 && this.heavy.length > gained / 2;
    const reason =
      frame.reason !== "advancing"
        ? undefined
        : stalled
          ? "heavy_defense"
          : this.thin.length > gained / 2
            ? "breakthrough"
            : undefined;
    const hits = stalled ? this.heavy : this.thin;
    this.heavy = [];
    this.thin = [];
    if (!consecutive || reason !== this.watching) this.recent.length = 0;
    this.watching = reason;
    if (!reason || reason === this.announced) return;

    const frames = this.recent;
    frames.push(hits);
    if (frames.length > (stalled ? STALL_TICKS : BREAK_DEPTH)) frames.shift();
    if (frames.length < (stalled ? STALL_TICKS : BREAK_TICKS)) return;
    if (stalled) {
      // Waiting ticks count only in a real fight. A single expensive cell
      // followed by a disengagement is not evidence of a defensive line.
      if (
        !hits.length ||
        frames.filter((f) => f.length).length < 3 ||
        frames.reduce((n, f) => n + f.length, 0) > STALL_TICKS
      )
        return;
    }
    const tip = this.breakthroughTile(map, owner);
    if (stalled ? tip !== undefined : tip === undefined || !this.supplied(tip))
      return;
    this.announced = reason;
    frames.length = 0;
    return { reason, tile: tip ?? hits[0] };
  }

  // Multi-source BFS from the previous line, over recently taken cells still
  // ours. A wide first rank and a spearhead cut off at its base cannot qualify.
  private breakthroughTile(map: GameMap, owner: number) {
    const held = new Set<TileRef>();
    for (const frame of this.recent)
      for (const t of frame) if (map.ownerID(t) === owner) held.add(t);
    if (held.size < BREAK_DEPTH) return;

    const queue: TileRef[] = [];
    const around = this.neighbors;
    for (const tile of held) {
      const n = map.neighbors4(tile, around);
      for (let j = 0; j < n; j++) {
        const t = around[j];
        if (!held.has(t) && map.ownerID(t) === owner) {
          queue.push(tile);
          break;
        }
      }
    }
    for (const t of queue) held.delete(t);
    let first = 0;
    for (let depth = 1; first < queue.length; depth++) {
      if (depth === BREAK_DEPTH) return queue[first];
      const end = queue.length;
      for (; first < end; first++) {
        const n = map.neighbors4(queue[first], around);
        for (let j = 0; j < n; j++)
          if (held.delete(around[j])) queue.push(around[j]);
      }
    }
  }
}
