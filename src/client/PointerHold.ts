import { Platform } from "./Platform";
import { type QuickGuardMap, QuickGuardStroke } from "./QuickGuardStroke";

const LONG_PRESS_MS = 800;
const GUARD_HOLD_MS = 400;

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
    // Check ownership both when the hold starts and when it matures.
    const map = this.map;
    const canPaint =
      this.context.quickPlay() &&
      map !== undefined &&
      !this.suppressTap &&
      !(Platform.isMac && event.ctrlKey) &&
      !passThrough &&
      map.tileAt(event.clientX, event.clientY) !== null;
    if (!canPaint && event.pointerType !== "touch") return;

    this.selecting = false;
    this.disarm();
    this.timer = setTimeout(
      () => {
        this.timer = null;
        if (this.context.quickPlay()) {
          this.suppressTap = true;
          if (!canPaint || this.context.dialogOpen()) return;
          const { x, y } = this.context.pointer();
          const tile = map.tileAt(x, y);
          if (tile !== null)
            this.stroke = new QuickGuardStroke(map, x, y, tile);
          return;
        }
        this.selecting = true;
        this.context.startSelection();
      },
      canPaint ? GUARD_HOLD_MS : LONG_PRESS_MS,
    );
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
    if (!this.painting && !this.pending) return;
    this.cancel();
    this.suppressTap = true;
  }

  reset() {
    this.cancel();
    this.selecting = false;
    this.suppressTap = false;
  }
}
