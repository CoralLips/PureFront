import type { TileRef } from "@openfront/engine-api/game/GameMap";
import { Cell, type PlayerID } from "@openfront/engine-api/game/GameTypes";
import type { GuardPaint } from "@openfront/engine-api/game/QuickGuard";
import { renderTroops } from "@openfront/engine-lib/Format";
import type { EventBus } from "@openfront/shared/EventBus";
import type { Controller } from "../Controller";
import type { TransformHandler } from "../TransformHandler";
import { translateText } from "../Utils";
import type { GameView } from "../view";

export type QuickAttackReason =
  | "advancing"
  | "breakthrough"
  | "heavy_defense"
  | "counter_clash"
  | "cut_off"
  | "insufficient_troops"
  | "target_lost"
  | "no_path"
  | "merged"
  | "completed";

export interface QuickAttackFeedbackItem {
  playerID: PlayerID;
  attackID?: string;
  contactTile: TileRef;
  state: "advancing" | "waiting" | "ended";
  reason: QuickAttackReason;
  advancedTiles: number;
  spentTroops: number;
  returnedTroops: number;
  availableTroops?: number;
}

export interface QuickDefenseAnchorItem {
  playerID: PlayerID;
  tile: TileRef;
  kind: "rally" | "guard";
  strength: number;
  densityRatio: number;
  phase: "gathering" | "holding" | "fading";
  remainingTicks: number;
}

export type CalloutTone = "warn" | "info" | "good" | "danger";

export type QuickTacticalVisualPayload =
  | {
      kind: "guard_stroke";
      tile: TileRef;
      phase: GuardPaint;
      focusStrength: number;
    }
  | { kind: "rally_tap"; tile: TileRef; focusStrength: number }
  | {
      kind: "attack_order";
      tile: TileRef;
      focusStrength: number;
      isEnemy: boolean;
    }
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

interface TimedPulseMarker {
  tile: TileRef;
  kind: "rally" | "attack";
  strength: number;
  isEnemy: boolean;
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
const ATTACK_LIFETIME_MS = 850;
const CALLOUT_LIFETIME_MS = 1700;
const CALLOUT_COOLDOWN_MS = 1400;

const TONE_BORDER: Record<CalloutTone, string> = {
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
  insufficient_troops: {
    key: "quick_play.fb_insufficient_troops",
    tone: "warn",
  },
  target_lost: { key: "quick_play.fb_target_lost", tone: "info" },
  no_path: { key: "quick_play.fb_no_path", tone: "warn" },
  breakthrough: { key: "quick_play.fb_breakthrough", tone: "good" },
};

/**
 * Renders quick-play battlefield clarity cues on a dedicated viewport overlay:
 * - Immediate guard brush strokes & focus-coded attack/rally reticles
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
  private markers: TimedPulseMarker[] = [];
  private callouts: TacticalCallout[] = [];
  private anchors: QuickDefenseAnchorItem[] = [];
  private readonly cooldowns = new Map<string, number>();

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

  getDefenseAnchors(): readonly QuickDefenseAnchorItem[] {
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
      this.markers.push({
        tile: p.tile,
        kind: "rally",
        strength: p.focusStrength,
        isEnemy: false,
        createdAt: now,
      });
    } else if (p.kind === "attack_order") {
      this.markers.push({
        tile: p.tile,
        kind: "attack",
        strength: p.focusStrength,
        isEnemy: p.isEnemy,
        createdAt: now,
      });
    } else if (p.kind === "callout") {
      this.addCallout(p.tile, p.tone, p.text, now);
    }
    this.scheduleFrame();
  };

  /** Consume optional read-only tactical telemetry from the engine worker update. */
  ingestViewData(gu: unknown, now = performance.now()) {
    if (
      !this.game.quickPlay ||
      this.destroyed ||
      !gu ||
      typeof gu !== "object"
    ) {
      return;
    }
    const myID = this.game.myPlayer()?.id();
    if (!myID) return;

    const view = gu as {
      quickDefenseAnchors?: QuickDefenseAnchorItem[];
      quickAttackFeedback?: QuickAttackFeedbackItem[];
    };

    if (Array.isArray(view.quickDefenseAnchors)) {
      this.anchors = view.quickDefenseAnchors.filter(
        (anchor) => anchor.playerID === myID && anchor.remainingTicks > 0,
      );
    }

    if (Array.isArray(view.quickAttackFeedback)) {
      for (const item of view.quickAttackFeedback) {
        if (item.playerID !== myID) continue;
        const cfg = REASON_CONFIG[item.reason];
        if (!cfg) continue;

        const key = `${item.attackID ?? item.contactTile}:${item.reason}`;
        const last = this.cooldowns.get(key) ?? -Infinity;
        if (now - last < CALLOUT_COOLDOWN_MS) continue;
        this.cooldowns.set(key, now);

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

  private addCallout(
    tile: TileRef,
    tone: CalloutTone,
    text: string,
    now: number,
  ) {
    this.callouts.push({ tile, tone, text, createdAt: now });
    if (this.callouts.length > 8) {
      this.callouts.shift();
    }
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
    this.markers = this.markers.filter(
      (m) =>
        now - m.createdAt <
        (m.kind === "rally" ? RALLY_LIFETIME_MS : ATTACK_LIFETIME_MS),
    );
    this.callouts = this.callouts.filter(
      (c) => now - c.createdAt < CALLOUT_LIFETIME_MS,
    );
    for (const [key, ts] of this.cooldowns) {
      if (now - ts >= CALLOUT_COOLDOWN_MS) this.cooldowns.delete(key);
    }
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
      this.markers.length > 0 ||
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
    this.drawMarkers(ctx, now);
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

  private drawMarkers(ctx: CanvasRenderingContext2D, now: number) {
    ctx.save();
    for (const m of this.markers) {
      const pos = this.worldToScreen(m.tile);
      if (m.kind === "rally") {
        const t = (now - m.createdAt) / RALLY_LIFETIME_MS;
        const alpha = Math.max(0, 1 - t);
        const radius = 22 * (1 - 0.65 * t);
        ctx.strokeStyle = `rgba(56, 189, 248, ${(alpha * 0.95).toFixed(3)})`;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(pos.x, pos.y - radius);
        ctx.lineTo(pos.x + radius, pos.y);
        ctx.lineTo(pos.x, pos.y + radius);
        ctx.lineTo(pos.x - radius, pos.y);
        ctx.closePath();
        ctx.stroke();
      } else {
        const t = (now - m.createdAt) / ATTACK_LIFETIME_MS;
        const alpha = Math.max(0, 1 - t);
        const color = m.isEnemy
          ? m.strength >= 80
            ? `rgba(251, 191, 36, ${alpha.toFixed(3)})`
            : `rgba(56, 189, 248, ${alpha.toFixed(3)})`
          : `rgba(148, 226, 184, ${alpha.toFixed(3)})`;
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        if (m.strength >= 80) {
          const r = 8 + t * 5;
          ctx.strokeRect(
            Math.round(pos.x - r),
            Math.round(pos.y - r),
            Math.round(r * 2),
            Math.round(r * 2),
          );
          ctx.beginPath();
          ctx.moveTo(pos.x - r - 4, pos.y);
          ctx.lineTo(pos.x - r + 2, pos.y);
          ctx.moveTo(pos.x + r - 2, pos.y);
          ctx.lineTo(pos.x + r + 4, pos.y);
          ctx.moveTo(pos.x, pos.y - r - 4);
          ctx.lineTo(pos.x, pos.y - r + 2);
          ctx.moveTo(pos.x, pos.y + r - 2);
          ctx.lineTo(pos.x, pos.y + r + 4);
          ctx.stroke();
        } else {
          const halfW = m.strength >= 30 ? 15 : 24;
          const h = 10;
          ctx.strokeRect(
            Math.round(pos.x - halfW),
            Math.round(pos.y - h),
            halfW * 2,
            h * 2,
          );
        }
      }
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
    ctx.font = 'bold 12px "Segoe UI", "Microsoft YaHei UI", sans-serif';
    ctx.textBaseline = "middle";
    for (const c of this.callouts) {
      const t = (now - c.createdAt) / CALLOUT_LIFETIME_MS;
      const alpha = t < 0.7 ? 1 : Math.max(0, (1 - t) / 0.3);
      const pos = this.worldToScreen(c.tile);
      const liftY = t * 22;
      const paddingX = 8;
      const w = Math.ceil(ctx.measureText(c.text).width) + paddingX * 2;
      const h = 22;
      const x = Math.round(pos.x - w / 2);
      const y = Math.round(pos.y - 28 - liftY);
      const border = TONE_BORDER[c.tone];

      ctx.globalAlpha = alpha;
      ctx.fillStyle = "#05080c";
      ctx.fillRect(x + 2, y + 2, w, h);
      ctx.fillStyle = "#0d1b28";
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = border;
      ctx.lineWidth = 2;
      ctx.strokeRect(x, y, w, h);
      ctx.fillStyle = "#f8fafc";
      ctx.fillText(c.text, x + paddingX, y + h / 2);
    }
    ctx.restore();
  }
}
