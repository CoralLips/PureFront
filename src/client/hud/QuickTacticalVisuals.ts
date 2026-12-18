import type { TileRef } from "@openfront/engine-api/game/GameMap";
import { Cell } from "@openfront/engine-api/game/GameTypes";
import type {
  GameUpdateViewData,
  QuickAttackReason,
  QuickDefenseAnchorUpdate,
} from "@openfront/engine-api/game/GameUpdates";
import type { GuardPaint } from "@openfront/engine-api/game/QuickGuard";
import { renderTroops } from "@openfront/engine-lib/Format";
import type { EventBus } from "@openfront/shared/EventBus";
import type { Controller } from "../Controller";
import type { TransformHandler } from "../TransformHandler";
import { translateText } from "../Utils";
import type { GameView } from "../view";

export type CalloutTone = "warn" | "info" | "good" | "danger";

export type QuickTacticalVisualPayload =
  | {
      kind: "guard_stroke";
      tile: TileRef;
      phase: GuardPaint;
      focusStrength: number;
    }
  | { kind: "rally_tap"; tile: TileRef; focusStrength: number }
  | { kind: "callout"; tile: TileRef; tone: CalloutTone; text: string };

/** UI-only visual cue emitted by quick-play ground interactions and callouts. */
export class QuickTacticalVisualEvent {
  constructor(public readonly payload: QuickTacticalVisualPayload) {}
}

interface TimedGuardPoint {
  tile: TileRef;
  strength: number;
  breakBefore: boolean;
  createdAt: number;
}

interface TimedRally {
  tile: TileRef;
  createdAt: number;
}

export interface TacticalCallout {
  tile: TileRef;
  tone: CalloutTone;
  text: string;
  createdAt: number;
}

const GUARD_LIFETIME_MS = 1300;
const RALLY_LIFETIME_MS = 950;
const CALLOUT_LIFETIME_MS = 1300;
const CALLOUT_COOLDOWN_MS = 3000;
const FRONT_QUIET_MS = 12_000;
const FRONT_RADIUS = 8;

const TONE_COLOR: Record<CalloutTone, string> = {
  danger: "#f87171",
  warn: "#fbbf24",
  good: "#4ade80",
  info: "#38bdf8",
};

const REASON_CONFIG: Partial<
  Record<QuickAttackReason, { key: string; tone: CalloutTone }>
> = {
  heavy_defense: { key: "quick_play.fb_heavy_defense", tone: "danger" },
  counter_clash: { key: "quick_play.fb_counter_clash", tone: "warn" },
  cut_off: { key: "quick_play.fb_cut_off", tone: "danger" },
  target_lost: { key: "quick_play.fb_target_lost", tone: "info" },
  no_path: { key: "quick_play.fb_no_path", tone: "warn" },
  breakthrough: { key: "quick_play.fb_breakthrough", tone: "good" },
};

/**
 * Renders quick-play battlefield clarity cues on a dedicated viewport overlay:
 * - Immediate guard brush strokes and rallies
 * - Live guard/rally density anchors reported by the engine
 * - Floating reason badges when an attack stalls, gets cut off, or breaks through
 */
export class QuickPlayTacticalOverlayController implements Controller {
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private rafId: number | null = null;
  private destroyed = false;
  private lastCleared = true;

  private guardPoints: TimedGuardPoint[] = [];
  private rallies: TimedRally[] = [];
  private callouts: TacticalCallout[] = [];
  private anchors: QuickDefenseAnchorUpdate[] = [];
  private lastCalloutAt = -Infinity;
  private fronts: {
    tile: TileRef;
    reason: QuickAttackReason;
    lastSeen: number;
  }[] = [];

  constructor(
    private readonly game: GameView,
    private readonly eventBus: EventBus,
    private readonly transformHandler: TransformHandler,
  ) {}

  init() {
    if (!this.game.quickPlay || this.destroyed) return;
    if (typeof document !== "undefined" && !this.canvas) {
      const canvas = document.createElement("canvas");
      canvas.setAttribute("data-quick-tactical-overlay", "");
      canvas.style.position = "fixed";
      canvas.style.inset = "0";
      canvas.style.width = "100%";
      canvas.style.height = "100%";
      canvas.style.pointerEvents = "none";
      canvas.style.zIndex = "30";
      document.body.appendChild(canvas);
      this.canvas = canvas;
      try {
        this.ctx = canvas.getContext("2d");
      } catch {
        this.ctx = null;
      }
    }
    this.eventBus.on(QuickTacticalVisualEvent, this.onVisualEvent);
    this.scheduleFrame();
  }

  destroy() {
    this.destroyed = true;
    this.eventBus.off(QuickTacticalVisualEvent, this.onVisualEvent);
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.canvas?.remove();
    this.canvas = null;
    this.ctx = null;
  }

  getActiveCallouts(now = performance.now()): readonly TacticalCallout[] {
    this.prune(now);
    return this.callouts;
  }

  getDefenseAnchors(): readonly QuickDefenseAnchorUpdate[] {
    return this.anchors;
  }

  getGuardPoints(now = performance.now()): readonly TimedGuardPoint[] {
    this.prune(now);
    return this.guardPoints;
  }

  private onVisualEvent = (event: QuickTacticalVisualEvent) => {
    if (!this.game.quickPlay || this.destroyed) return;
    const now = performance.now();
    const p = event.payload;
    if (p.kind === "guard_stroke") {
      this.guardPoints.push({
        tile: p.tile,
        strength: p.focusStrength,
        breakBefore: p.phase === "start" || p.phase === "resume",
        createdAt: now,
      });
    } else if (p.kind === "rally_tap") {
      this.rallies.push({ tile: p.tile, createdAt: now });
    } else if (p.kind === "callout") {
      this.addCallout(p.tile, p.tone, p.text, now);
    }
    this.scheduleFrame();
  };

  /** Consume optional read-only tactical telemetry from the engine worker update. */
  ingestViewData(
    view: Pick<
      GameUpdateViewData,
      "quickAttackFeedback" | "quickDefenseAnchors"
    >,
    now = performance.now(),
  ) {
    if (!this.game.quickPlay || this.destroyed) return;
    const myID = this.game.myPlayer()?.id();
    if (!myID) return;

    if (Array.isArray(view.quickDefenseAnchors)) {
      this.anchors = view.quickDefenseAnchors.filter(
        (anchor) => anchor.playerID === myID && anchor.remainingTicks > 0,
      );
    }

    if (view.quickAttackFeedback) {
      for (const item of view.quickAttackFeedback) {
        if (item.playerID !== myID) continue;
        const cfg = REASON_CONFIG[item.reason];
        if (!cfg) continue;
        if (item.reason === "heavy_defense" || item.reason === "breakthrough") {
          if (
            item.state === "ended" ||
            (item.reason === "breakthrough" && !item.advancedTiles)
          )
            continue;
          if (this.repeatOnFront(item.contactTile, item.reason, now)) continue;
        }
        if (now - this.lastCalloutAt < CALLOUT_COOLDOWN_MS) continue;

        const baseText = translateText(cfg.key);
        const text =
          item.returnedTroops >= 10
            ? translateText("quick_play.fb_returned_troops", {
                reason: baseText,
                troops: renderTroops(item.returnedTroops),
              })
            : baseText;
        this.addCallout(item.contactTile, cfg.tone, text, now);
      }
    }

    if (this.anchors.length > 0 || this.callouts.length > 0) {
      this.scheduleFrame();
    }
  }

  // Reinforcements may have their own IDs. Keep a single recent report for
  // nearby contacts, even when a simultaneous report was muted globally.
  private repeatOnFront(tile: TileRef, reason: QuickAttackReason, now: number) {
    this.fronts = this.fronts.filter((f) => now - f.lastSeen < FRONT_QUIET_MS);
    const x = this.game.x(tile),
      y = this.game.y(tile);
    const front = this.fronts.find(
      (f) =>
        (this.game.x(f.tile) - x) ** 2 + (this.game.y(f.tile) - y) ** 2 <=
        FRONT_RADIUS ** 2,
    );
    if (!front) {
      this.fronts.push({ tile, reason, lastSeen: now });
      return false;
    }
    const repeat = front.reason === reason;
    front.tile = tile;
    front.reason = reason;
    front.lastSeen = now;
    return repeat;
  }

  private addCallout(
    tile: TileRef,
    tone: CalloutTone,
    text: string,
    now: number,
  ) {
    // A click or a new attack ID cannot bypass the screen-wide quiet time.
    // Drop other messages instead of queuing stale news about old front lines.
    if (now - this.lastCalloutAt < CALLOUT_COOLDOWN_MS) return;
    this.lastCalloutAt = now;
    this.callouts = [{ tile, tone, text, createdAt: now }];
  }

  private scheduleFrame() {
    if (
      this.destroyed ||
      this.rafId !== null ||
      typeof requestAnimationFrame !== "function"
    ) {
      return;
    }
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      this.renderFrame();
    });
  }

  private prune(now: number) {
    this.guardPoints = this.guardPoints.filter(
      (p) => now - p.createdAt < GUARD_LIFETIME_MS,
    );
    this.rallies = this.rallies.filter(
      (m) => now - m.createdAt < RALLY_LIFETIME_MS,
    );
    this.callouts = this.callouts.filter(
      (c) => now - c.createdAt < CALLOUT_LIFETIME_MS,
    );
  }

  private worldToScreen(tile: TileRef): { x: number; y: number } {
    return this.transformHandler.worldToScreenCoordinates(
      new Cell(this.game.x(tile), this.game.y(tile)),
    );
  }

  private renderFrame() {
    if (this.destroyed) return;
    const now = performance.now();
    this.prune(now);

    const hasWork =
      this.guardPoints.length > 0 ||
      this.rallies.length > 0 ||
      this.callouts.length > 0 ||
      this.anchors.length > 0;

    if (!this.ctx || !this.canvas) return;
    if (!hasWork) {
      if (!this.lastCleared) {
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        this.lastCleared = true;
      }
      return;
    }

    const dpr = window.devicePixelRatio || 1;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const targetW = Math.max(1, Math.round(vw * dpr));
    const targetH = Math.max(1, Math.round(vh * dpr));
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }

    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, vw, vh);
    this.lastCleared = false;

    this.drawGuardStrokes(ctx, now);
    this.drawAnchors(ctx);
    this.drawRallies(ctx, now);
    this.drawCallouts(ctx, now);

    this.scheduleFrame();
  }

  private drawGuardStrokes(ctx: CanvasRenderingContext2D, now: number) {
    if (!this.guardPoints.length) return;
    ctx.save();
    ctx.lineCap = "square";
    ctx.lineJoin = "miter";
    for (let i = 0; i < this.guardPoints.length; i++) {
      const pt = this.guardPoints[i];
      const alpha = Math.max(0, 1 - (now - pt.createdAt) / GUARD_LIFETIME_MS);
      const pos = this.worldToScreen(pt.tile);
      const widthPx = 4 + ((100 - pt.strength) / 100) * 8;
      if (i > 0 && !pt.breakBefore) {
        const prev = this.worldToScreen(this.guardPoints[i - 1].tile);
        ctx.strokeStyle = `rgba(251, 191, 36, ${(alpha * 0.72).toFixed(3)})`;
        ctx.lineWidth = widthPx;
        ctx.beginPath();
        ctx.moveTo(prev.x, prev.y);
        ctx.lineTo(pos.x, pos.y);
        ctx.stroke();
      }
      if (i === this.guardPoints.length - 1) {
        ctx.strokeStyle = `rgba(254, 243, 199, ${(alpha * 0.9).toFixed(3)})`;
        ctx.lineWidth = 2;
        const r = Math.max(6, widthPx * 0.9);
        ctx.strokeRect(
          Math.round(pos.x - r),
          Math.round(pos.y - r),
          Math.round(r * 2),
          Math.round(r * 2),
        );
      }
    }
    ctx.restore();
  }

  private drawRallies(ctx: CanvasRenderingContext2D, now: number) {
    if (!this.rallies.length) return;
    ctx.save();
    for (const rally of this.rallies) {
      const pos = this.worldToScreen(rally.tile);
      const radius = 18;
      const tint = ctx.createRadialGradient(
        pos.x,
        pos.y,
        0,
        pos.x,
        pos.y,
        radius,
      );
      tint.addColorStop(0, "rgba(186, 230, 253, 0.45)");
      tint.addColorStop(1, "rgba(186, 230, 253, 0)");
      ctx.globalAlpha = 1 - (now - rally.createdAt) / RALLY_LIFETIME_MS;
      ctx.fillStyle = tint;
      ctx.fillRect(pos.x - radius, pos.y - radius, radius * 2, radius * 2);
    }
    ctx.restore();
  }
  private drawAnchors(ctx: CanvasRenderingContext2D) {
    if (!this.anchors.length) return;
    ctx.save();
    ctx.font = 'bold 11px "Segoe UI", system-ui, sans-serif';
    ctx.textBaseline = "middle";
    for (const anchor of this.anchors) {
      const pos = this.worldToScreen(anchor.tile);
      const isGuard = anchor.kind === "guard";
      const accent = isGuard ? "#fbbf24" : "#38bdf8";
      const label = `${isGuard ? "■" : "◆"} ${anchor.densityRatio.toFixed(1)}×`;
      const width = Math.ceil(ctx.measureText(label).width) + 12;
      const x = Math.round(pos.x - width / 2);
      const y = Math.round(pos.y - 22);
      ctx.fillStyle = "rgba(13, 27, 40, 0.92)";
      ctx.fillRect(x, y, width, 18);
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x, y, width, 18);
      ctx.fillStyle = accent;
      ctx.fillText(label, x + 6, y + 9);
    }
    ctx.restore();
  }

  private drawCallouts(ctx: CanvasRenderingContext2D, now: number) {
    if (!this.callouts.length) return;
    ctx.save();
    ctx.font = '12px "Segoe UI", "Microsoft YaHei UI", sans-serif';
    ctx.textBaseline = "middle";
    for (const c of this.callouts) {
      const t = (now - c.createdAt) / CALLOUT_LIFETIME_MS;
      const alpha = t < 0.7 ? 1 : Math.max(0, (1 - t) / 0.3);
      const pos = this.worldToScreen(c.tile);
      const paddingX = 6;
      const w = Math.ceil(ctx.measureText(c.text).width) + paddingX * 2;
      const h = 18;
      const x = Math.round(pos.x - w / 2);
      const y = Math.round(pos.y - 28);

      ctx.globalAlpha = alpha;
      ctx.fillStyle = "rgba(13, 27, 40, 0.85)";
      ctx.fillRect(x, y, w, h);
      ctx.fillStyle = TONE_COLOR[c.tone];
      ctx.fillText(c.text, x + paddingX, y + h / 2);
    }
    ctx.restore();
  }
}
