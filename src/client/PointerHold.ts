import { Platform } from "./Platform";
import { type QuickGuardMap, QuickGuardStroke } from "./QuickGuardStroke";

const LONG_PRESS_MS = 800;
const GUARD_HOLD_MS = 400;
const DOUBLE_TAP_MAX_HOLD_MS = 250;
const DOUBLE_TAP_GAP_MS = 320;
const DOUBLE_TAP_DIST_PX = 28;

interface HoldContext {
  quickPlay(): boolean;
  dialogOpen(): boolean;
  pointer(): { x: number; y: number };
  startSelection(): void;
}

// A pointer has one hold timer. A quick-play hold starts a sampled brush;
// classic touch starts a selection. Neither can outlive a reset or pinch.
export class PointerHold {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stroke?: QuickGuardStroke;
  private map?: QuickGuardMap;
  private downAt = 0;
  private armedPaintable = false;
  private lastOwnTap: { x: number; y: number; time: number } | null = null;
  selecting = false;
  dragging = false;
  suppressTap = false;

  constructor(private readonly context: HoldContext) {}

  setMap(map?: QuickGuardMap) {
    this.map = map;
  }

  get hasMap() {
    return this.map !== undefined;
  }

  get pending() {
    return this.timer !== null;
  }

  get painting() {
    return !!this.stroke;
  }

  arm(event: PointerEvent, passThrough: boolean) {
    this.dragging = false;
    this.downAt = Date.now();
    // Check ownership both when the hold starts and when it matures.
    const map = this.map;
    const canPaint =
      this.context.quickPlay() &&
      map !== undefined &&
      !this.suppressTap &&
      !(Platform.isMac && event.ctrlKey) &&
      !passThrough &&
      map.tileAt(event.clientX, event.clientY) !== null;
    this.armedPaintable = canPaint;
    if (!canPaint) {
      this.lastOwnTap = null;
    } else if (
      this.lastOwnTap !== null &&
      this.downAt - this.lastOwnTap.time <= DOUBLE_TAP_GAP_MS &&
      Math.abs(event.clientX - this.lastOwnTap.x) +
        Math.abs(event.clientY - this.lastOwnTap.y) <=
        DOUBLE_TAP_DIST_PX
    ) {
      // Double-click on own land enters fortified guard / drag-paint immediately.
      this.lastOwnTap = null;
      this.selecting = false;
      this.disarm();
      if (!this.context.dialogOpen()) {
        const tile = map.tileAt(event.clientX, event.clientY);
        if (tile !== null) {
          this.suppressTap = true;
          this.stroke = new QuickGuardStroke(
            map,
            event.clientX,
            event.clientY,
            tile,
            "quick",
          );
        }
      }
      return;
    }
    if (!canPaint && event.pointerType !== "touch") return;

    this.selecting = false;
    this.disarm();
    this.timer = setTimeout(
      () => {
        this.timer = null;
        if (this.context.quickPlay()) {
          this.suppressTap = true;
          this.lastOwnTap = null;
          if (!canPaint || this.context.dialogOpen()) return;
          const { x, y } = this.context.pointer();
          const tile = map.tileAt(x, y);
          if (tile !== null)
            this.stroke = new QuickGuardStroke(map, x, y, tile, "start");
          return;
        }
        this.selecting = true;
        this.context.startSelection();
      },
      canPaint ? GUARD_HOLD_MS : LONG_PRESS_MS,
    );
  }

  recordOwnTap(event: PointerEvent) {
    const now = Date.now();
    if (
      this.armedPaintable &&
      this.context.quickPlay() &&
      this.map?.tileAt(event.clientX, event.clientY) !== null &&
      now - this.downAt <= DOUBLE_TAP_MAX_HOLD_MS
    ) {
      this.lastOwnTap = { x: event.clientX, y: event.clientY, time: now };
    } else {
      this.lastOwnTap = null;
    }
  }

  move(x: number, y: number) {
    this.stroke?.move(x, y);
  }

  finish(event: PointerEvent) {
    this.dragging = false;
    if (!this.stroke) return false;
    event.preventDefault();
    this.stroke.finish(event.clientX, event.clientY);
    this.stroke = undefined;
    return true;
  }

  drag() {
    this.dragging = true;
    this.lastOwnTap = null;
    if (this.context.quickPlay()) this.suppressTap = true;
    this.disarm();
  }

  disarm() {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  cancel() {
    this.dragging = false;
    this.stroke?.cancel();
    this.stroke = undefined;
    this.disarm();
  }

  zoom() {
    this.lastOwnTap = null;
    if (!this.painting && !this.pending) return;
    this.cancel();
    this.suppressTap = true;
  }

  reset() {
    this.cancel();
    this.selecting = false;
    this.suppressTap = false;
    this.armedPaintable = false;
    this.lastOwnTap = null;
  }
}
