import type { TileRef } from "@openfront/engine-api/game/GameMap";
import {
  GUARD_FULL_SAMPLES,
  GUARD_SAMPLE_MS,
  type GuardPaint,
} from "@openfront/engine-api/game/QuickGuard";

export interface QuickGuardMap {
  tileAt(x: number, y: number): TileRef | null;
  paint(tile: TileRef, phase: GuardPaint): void;
}

/** One recognized hold. Sample orders on a timer, but track every border crossing. */
export class QuickGuardStroke {
  private readonly timer: ReturnType<typeof setInterval>;
  private lastTile: TileRef | null = null;
  private samples = 0;
  private idle = 0;

  constructor(
    private readonly map: QuickGuardMap,
    private x: number,
    private y: number,
    initialTile: TileRef,
    private readonly initialPhase: "start" | "quick" = "start",
  ) {
    this.paint(initialTile);
    if (this.initialPhase === "quick") {
      this.samples = Math.max(this.samples, 10);
    }
    this.timer = setInterval(() => this.sample(), GUARD_SAMPLE_MS);
  }

  get chargeRatio(): number {
    return Math.min(1, this.samples / GUARD_FULL_SAMPLES);
  }

  move(x: number, y: number) {
    this.x = x;
    this.y = y;
    // Even a brief excursion between samples must break interpolation.
    this.currentTile();
  }

  private currentTile(): TileRef | null {
    const tile = this.map.tileAt(this.x, this.y);
    if (tile === null) this.lastTile = null;
    return tile;
  }

  private sample(final = false) {
    const tile = this.currentTile();
    if (tile === null) return;
    if (tile === this.lastTile) {
      // Flush only an unsent endpoint on release. At full charge, renew a
      // stationary hold just once per second until the pointer moves.
      if (
        final ||
        (this.samples >= GUARD_FULL_SAMPLES &&
          ++this.idle < 1000 / GUARD_SAMPLE_MS)
      )
        return;
    }
    this.paint(tile);
  }

  private paint(tile: TileRef) {
    const phase =
      this.samples === 0
        ? this.initialPhase
        : this.lastTile === null
          ? "resume"
          : "move";
    this.map.paint(tile, phase);
    this.lastTile = tile;
    this.idle = 0;
    this.samples++;
  }

  finish(x: number, y: number) {
    this.x = x;
    this.y = y;
    this.sample(true);
    this.cancel();
  }

  cancel() {
    clearInterval(this.timer);
  }
}
