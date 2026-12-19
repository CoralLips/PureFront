import type { TileRef } from "@openfront/engine-api/game/GameMap";
import { Cell } from "@openfront/engine-api/game/GameTypes";
import type {
  GameUpdateViewData,
  QuickAttackReason,
  QuickDefenseAnchorUpdate,
  QuickHighlightEvent,
  QuickHighlightKind,
} from "@openfront/engine-api/game/GameUpdates";
import {
  GUARD_FULL_SAMPLES,
  type GuardPaint,
} from "@openfront/engine-api/game/QuickGuard";
import { renderTroops } from "@openfront/engine-lib/Format";
import type { EventBus } from "@openfront/shared/EventBus";
import type { Controller } from "../Controller";
import { PlaySoundEffectEvent, type SoundEffect } from "../sound/Sounds";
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

interface TimedHighlight {
  kind: QuickHighlightKind;
  tile: TileRef;
  tone: CalloutTone;
  createdAt: number;
}

const GUARD_LIFETIME_MS = 520;
const QUICK_CHARGE_DURATION_MS = 1000;
const QUICK_CHARGE_FADE_MS = 260;
const QUICK_CHARGE_LIFETIME_MS =
  QUICK_CHARGE_DURATION_MS + QUICK_CHARGE_FADE_MS;
const FULL_HOLD_GRACE_MS = 1150;
const RALLY_LIFETIME_MS = 450;
const HIGHLIGHT_PULSE_MS = 320;
const HIGHLIGHT_GLOBAL_COOLDOWN_MS = 1800;
const HIGHLIGHT_KIND_COOLDOWN_MS = 3500;
const CALLOUT_LIFETIME_MS = 1300;
const CALLOUT_COOLDOWN_MS = 3000;
const FRONT_QUIET_MS = 12_000;
const FRONT_RADIUS = 32;

const HIGHLIGHT_CONFIG: Record<
  QuickHighlightKind,
  { key: string; tone: CalloutTone; sound: SoundEffect }
> = {
  split: {
    key: "quick_play.hl_split",
    tone: "info",
    sound: "click-3",
  },
  swallow: {
    key: "quick_play.hl_swallow",
    tone: "good",
    sound: "ka-ching",
  },
  hold_stop: {
    key: "quick_play.hl_hold_stop",
    tone: "warn",
    sound: "build-defense-post",
  },
};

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
  breakthrough: { key: "quick_play.fb_breakthrough", tone: "good" },
};

/**
 * Renders restrained quick-play battlefield cues on a viewport overlay:
 * - Brief guard brush strokes and rally pulse tints
 * - Short, directional pulses at resolved combat edges
 * - High-signal floating callouts when fronts stall, get cut off, or break through
 * Defense anchors remain stored for inspection without drawing map clutter.
 */
export class QuickPlayTacticalOverlayController implements Controller {
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private rafId: number | null = null;
  private destroyed = false;
  private lastCleared = true;

  private guardPoints: TimedGuardPoint[] = [];
  private quickCharges: { tile: TileRef; createdAt: number }[] = [];
  private activeGuardSamples = 0;
  private rallies: TimedRally[] = [];
  private highlights: TimedHighlight[] = [];
  private callouts: TacticalCallout[] = [];
  private anchors: QuickDefenseAnchorUpdate[] = [];
  private lastCalloutAt = -Infinity;
  private lastHighlightAt = -Infinity;
  private lastHighlightByKind = new Map<QuickHighlightKind, number>();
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

  getActiveQuickCharges(
    now = performance.now(),
  ): readonly { tile: TileRef; createdAt: number }[] {
    this.prune(now);
    return this.quickCharges;
  }

  private onVisualEvent = (event: QuickTacticalVisualEvent) => {
    if (!this.game.quickPlay || this.destroyed) return;
    const now = performance.now();
    const p = event.payload;
    if (p.kind === "guard_stroke") {
      const last = this.guardPoints[this.guardPoints.length - 1];
      const isStart =
        p.phase === "start" || p.phase === "resume" || p.phase === "quick";
      const continueGrace =
        this.activeGuardSamples >= GUARD_FULL_SAMPLES
          ? FULL_HOLD_GRACE_MS
          : 250;
      if (p.phase === "quick") {
        this.activeGuardSamples = 10;
        this.quickCharges = this.quickCharges.filter((q) => q.tile !== p.tile);
        this.quickCharges.push({ tile: p.tile, createdAt: now });
      } else if (p.phase === "start") {
        this.activeGuardSamples = 1;
      } else if (last && now - last.createdAt <= continueGrace) {
        this.activeGuardSamples = Math.min(
          GUARD_FULL_SAMPLES,
          this.activeGuardSamples + 1,
        );
      } else {
        this.activeGuardSamples = 1;
      }
      this.guardPoints.push({
        tile: p.tile,
        strength: p.focusStrength,
        breakBefore: isStart,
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
      | "quickAttackFeedback"
      | "quickDefenseAnchors"
      | "quickFronts"
      | "quickHighlights"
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

    if (view.quickHighlights?.length) {
      this.ingestHighlights(view.quickHighlights, now);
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
          item.reason === "cut_off" && item.returnedTroops >= 10
            ? translateText("quick_play.fb_returned_troops", {
                reason: baseText,
                troops: renderTroops(item.returnedTroops),
              })
            : baseText;
        this.addCallout(item.contactTile, cfg.tone, text, now);
      }
    }

    if (this.callouts.length > 0 || this.highlights.length > 0) {
      this.scheduleFrame();
    }
  }

  private ingestHighlights(
    events: readonly QuickHighlightEvent[],
    now: number,
  ) {
    // Prioritize pocket swallow > split > defensive hold if multiple trigger together.
    const priority: QuickHighlightKind[] = ["swallow", "split", "hold_stop"];
    const ordered = [...events].sort(
      (a, b) => priority.indexOf(a.kind) - priority.indexOf(b.kind),
    );
    for (const ev of ordered) {
      if (now - this.lastHighlightAt < HIGHLIGHT_GLOBAL_COOLDOWN_MS) break;
      const lastKind = this.lastHighlightByKind.get(ev.kind) ?? -Infinity;
      if (now - lastKind < HIGHLIGHT_KIND_COOLDOWN_MS) continue;
      const cfg = HIGHLIGHT_CONFIG[ev.kind];
      this.lastHighlightAt = now;
      this.lastHighlightByKind.set(ev.kind, now);
      this.highlights.push({
        kind: ev.kind,
        tile: ev.tile,
        tone: cfg.tone,
        createdAt: now,
      });
      const text =
        ev.kind === "swallow"
          ? ev.magnitude >= 500
            ? translateText(cfg.key, { troops: renderTroops(ev.magnitude) })
            : translateText("quick_play.hl_swallow_clean")
          : translateText(cfg.key);
      this.lastCalloutAt = now;
      this.callouts = [{ tile: ev.tile, tone: cfg.tone, text, createdAt: now }];
      this.eventBus.emit(new PlaySoundEffectEvent(cfg.sound));
      break;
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
      !this.ctx ||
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
    this.quickCharges = this.quickCharges.filter(
      (q) => now - q.createdAt < QUICK_CHARGE_LIFETIME_MS,
    );
    this.rallies = this.rallies.filter(
      (m) => now - m.createdAt < RALLY_LIFETIME_MS,
    );
    this.highlights = this.highlights.filter(
      (h) => now - h.createdAt < HIGHLIGHT_PULSE_MS,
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

    const hasOtherWork =
      this.guardPoints.length > 0 ||
      this.quickCharges.length > 0 ||
      this.rallies.length > 0 ||
      this.highlights.length > 0 ||
      this.callouts.length > 0;

    if (!this.ctx || !this.canvas) return;
    if (!hasOtherWork) {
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
    this.drawGuardStrokes(ctx, now);
    this.drawQuickCharges(ctx, now);
    this.drawRallies(ctx, now);
    this.drawHighlights(ctx, now);
    this.drawCallouts(ctx, now);

    this.lastCleared = !hasOtherWork;
    if (!this.lastCleared) this.scheduleFrame();
  }

  private drawGuardStrokes(_ctx: CanvasRenderingContext2D, _now: number) {
    // QuickPlay removed long-press charge rings and guard brush circles.
    return;
  }

  private drawQuickCharges(_ctx: CanvasRenderingContext2D, _now: number) {
    // QuickPlay removed double-click charge rings.
    return;
  }

  private drawRallies(_ctx: CanvasRenderingContext2D, _now: number) {
    // QuickPlay relies on subtle natural territory shading instead of pale-blue smudges.
    return;
  }

  private drawHighlights(ctx: CanvasRenderingContext2D, now: number) {
    if (!this.highlights.length) return;
    ctx.save();
    for (const h of this.highlights) {
      const t = Math.max(
        0,
        Math.min(1, (now - h.createdAt) / HIGHLIGHT_PULSE_MS),
      );
      const ease = 1 - (1 - t) * (1 - t);
      const pos = this.worldToScreen(h.tile);
      // Pocket swallow contracts inward crisply; split/hold pulse gently outward.
      const radius = h.kind === "swallow" ? 24 - 19 * ease : 5 + 17 * ease;
      const alpha = (1 - t) * 0.85;
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = TONE_COLOR[h.tone];
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, radius, 0, Math.PI * 2);
      ctx.stroke();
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
