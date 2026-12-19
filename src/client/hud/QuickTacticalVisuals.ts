import type { TileRef } from "@openfront/engine-api/game/GameMap";
import { Cell } from "@openfront/engine-api/game/GameTypes";
import type {
  GameUpdateViewData,
  QuickAttackReason,
  QuickDefenseAnchorUpdate,
  QuickFrontVisual,
} from "@openfront/engine-api/game/GameUpdates";
import {
  GUARD_FULL_SAMPLES,
  type GuardPaint,
} from "@openfront/engine-api/game/QuickGuard";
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

interface TimedFront extends QuickFrontVisual {
  createdAt: number;
}

export interface TacticalCallout {
  tile: TileRef;
  tone: CalloutTone;
  text: string;
  createdAt: number;
}

const GUARD_LIFETIME_MS = 520;
const QUICK_CHARGE_DURATION_MS = 1000;
const QUICK_CHARGE_FADE_MS = 260;
const QUICK_CHARGE_LIFETIME_MS =
  QUICK_CHARGE_DURATION_MS + QUICK_CHARGE_FADE_MS;
const QUICK_INITIAL_RATIO = 10 / GUARD_FULL_SAMPLES;
const ACTIVE_HOLD_GRACE_MS = 220;
const FULL_HOLD_GRACE_MS = 1150;
const RALLY_LIFETIME_MS = 450;
const CALLOUT_LIFETIME_MS = 1300;
const CALLOUT_COOLDOWN_MS = 3000;
const FRONT_QUIET_MS = 12_000;
const FRONT_RADIUS = 32;
const MAX_COMBAT_FRONTS = 6;
const CONTACT_RADIUS = 12;
const FRONT_DURATION_MS = {
  clash: 600,
  hold: 350,
  breakthrough: 300,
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
  private callouts: TacticalCallout[] = [];
  private combatFronts: TimedFront[] = [];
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
      "quickAttackFeedback" | "quickDefenseAnchors" | "quickFronts"
    >,
    now = performance.now(),
  ) {
    if (!this.game.quickPlay || this.destroyed) return;
    const myID = this.game.myPlayer()?.id();
    if (!myID || this.game.isSpectator()) {
      // A player object can survive elimination. The pending RAF clears
      // their last pulse before drawing the spectator's first frame.
      this.combatFronts.length = 0;
    } else if (this.ctx && view.quickFronts?.length) {
      this.mergeFronts(view.quickFronts, now);
    }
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
          item.reason === "cut_off" && item.returnedTroops >= 10
            ? translateText("quick_play.fb_returned_troops", {
                reason: baseText,
                troops: renderTroops(item.returnedTroops),
              })
            : baseText;
        this.addCallout(item.contactTile, cfg.tone, text, now);
      }
    }

    if (this.callouts.length > 0 || this.combatFronts.length > 0) {
      this.scheduleFrame();
    }
  }

  // A new sample can move a contact. Keep its phase until the pulse finishes
  // so a stream of worker ticks cannot pin it to the first animation frame.
  private mergeFronts(samples: readonly QuickFrontVisual[], now: number) {
    const next: TimedFront[] = [];
    const nearby = (a: QuickFrontVisual, b: QuickFrontVisual) =>
      (this.game.x(a.to) - this.game.x(b.to)) ** 2 +
        (this.game.y(a.to) - this.game.y(b.to)) ** 2 <
      CONTACT_RADIUS ** 2;
    for (const sample of [...samples].sort(
      (a, b) => b.intensity - a.intensity,
    )) {
      if (
        sample.from === sample.to ||
        next.some((f) => nearby(f, sample)) ||
        !this.frontPosition(sample)
      )
        continue;
      const prev = this.combatFronts.find((f) => nearby(f, sample));
      const continuing =
        prev?.kind === sample.kind &&
        prev.attacking === sample.attacking &&
        now - prev.createdAt < FRONT_DURATION_MS[sample.kind];
      next.push({ ...sample, createdAt: continuing ? prev.createdAt : now });
      if (next.length === MAX_COMBAT_FRONTS) break;
    }
    for (const prev of this.combatFronts) {
      if (next.length === MAX_COMBAT_FRONTS) break;
      if (
        now - prev.createdAt < FRONT_DURATION_MS[prev.kind] &&
        !next.some((f) => nearby(f, prev))
      )
        next.push(prev);
    }
    this.combatFronts = next;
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
    this.combatFronts = this.combatFronts.filter(
      (f) => now - f.createdAt < FRONT_DURATION_MS[f.kind],
    );
    this.guardPoints = this.guardPoints.filter(
      (p) => now - p.createdAt < GUARD_LIFETIME_MS,
    );
    this.quickCharges = this.quickCharges.filter(
      (q) => now - q.createdAt < QUICK_CHARGE_LIFETIME_MS,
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

    const hasOtherWork =
      this.guardPoints.length > 0 ||
      this.quickCharges.length > 0 ||
      this.rallies.length > 0 ||
      this.callouts.length > 0;

    if (!this.ctx || !this.canvas) return;
    if (!hasOtherWork && !this.combatFronts.length) {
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
    const hasVisibleFront = this.drawFronts(ctx, now);
    this.drawCallouts(ctx, now);

    if (!hasVisibleFront) this.combatFronts.length = 0;
    this.lastCleared = !hasOtherWork && !hasVisibleFront;
    if (!this.lastCleared) this.scheduleFrame();
  }

  // The contact is halfway between tile centres. Project again on each RAF
  // to follow the camera, but keep the strokes in CSS pixels at every zoom.
  private frontPosition(front: QuickFrontVisual) {
    const x = (this.game.x(front.from) + this.game.x(front.to) + 1) / 2;
    const y = (this.game.y(front.from) + this.game.y(front.to) + 1) / 2;
    const pos = this.transformHandler.worldToScreenCoordinates(new Cell(x, y));
    return pos.x < -18 ||
      pos.x > window.innerWidth + 18 ||
      pos.y < -18 ||
      pos.y > window.innerHeight + 18
      ? null
      : pos;
  }

  private drawFronts(ctx: CanvasRenderingContext2D, now: number) {
    if (!this.combatFronts.length) return false;
    const drawn: { x: number; y: number }[] = [];
    for (const front of this.combatFronts) {
      const pos = this.frontPosition(front);
      if (!pos) continue;
      // At low zoom even distinct map sectors can land on the same stroke.
      if (drawn.some((p) => (p.x - pos.x) ** 2 + (p.y - pos.y) ** 2 < 24 ** 2))
        continue;
      drawn.push(pos);
      const dx = this.game.x(front.to) - this.game.x(front.from);
      const dy = this.game.y(front.to) - this.game.y(front.from);
      const strength = Math.max(0, Math.min(1, front.intensity));
      const half = 8 + 8 * strength;
      const t = (now - front.createdAt) / FRONT_DURATION_MS[front.kind];
      ctx.save();
      ctx.translate(pos.x, pos.y);
      ctx.rotate(Math.atan2(dy, dx));
      ctx.lineCap = "round";
      ctx.lineWidth = 1.5 + strength;
      if (front.kind === "clash") {
        const pressure = Math.sin(Math.PI * t) ** 2;
        const gap = 1.5 + (1 - pressure) * half * 0.48;
        const mySide = front.attacking ? -1 : 1;
        ctx.globalAlpha = 0.7 + 0.3 * pressure;
        for (const side of [-1, 1]) {
          ctx.strokeStyle = side === mySide ? "#adf7ff" : "#ffb5a3";
          ctx.beginPath();
          ctx.moveTo(side * gap, -half);
          ctx.lineTo(side * gap, half);
          ctx.stroke();
        }
        ctx.globalAlpha = pressure ** 6;
        ctx.fillStyle = "#fff";
        ctx.beginPath();
        ctx.arc(0, 0, 1 + 2 * strength, 0, Math.PI * 2);
        ctx.fill();
      } else if (front.kind === "hold") {
        // Positive local X is always inside the defender's territory.
        ctx.strokeStyle = "#ffc34f";
        ctx.globalAlpha = Math.min(1, 0.5 + 3 * t, 2 * (1 - t));
        ctx.beginPath();
        ctx.arc(half + 2, 0, half, Math.PI * 0.6, Math.PI * 1.4);
        ctx.stroke();
      } else {
        const edge = half * (2 * t - 1);
        ctx.strokeStyle = "#c3faff";
        ctx.globalAlpha = 1 - t * t;
        ctx.beginPath();
        ctx.moveTo(edge - 2, -half);
        ctx.quadraticCurveTo(edge + 2, 0, edge - 2, half);
        ctx.stroke();
      }
      ctx.restore();
    }
    return drawn.length > 0;
  }

  private drawGuardStrokes(ctx: CanvasRenderingContext2D, now: number) {
    if (!this.guardPoints.length) return;
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (let i = 0; i < this.guardPoints.length; i++) {
      const pt = this.guardPoints[i];
      const alpha = Math.max(0, 1 - (now - pt.createdAt) / GUARD_LIFETIME_MS);
      const pos = this.worldToScreen(pt.tile);
      const widthPx = 2.5 + ((100 - pt.strength) / 100) * 3.5;
      if (i > 0 && !pt.breakBefore) {
        const prev = this.worldToScreen(this.guardPoints[i - 1].tile);
        ctx.strokeStyle = `rgba(251, 191, 36, ${(alpha * 0.48).toFixed(3)})`;
        ctx.lineWidth = widthPx;
        ctx.beginPath();
        ctx.moveTo(prev.x, prev.y);
        ctx.lineTo(pos.x, pos.y);
        ctx.stroke();
      }
    }
    const latest = this.guardPoints[this.guardPoints.length - 1];
    const holdGrace =
      this.activeGuardSamples >= GUARD_FULL_SAMPLES
        ? FULL_HOLD_GRACE_MS
        : ACTIVE_HOLD_GRACE_MS;
    const coveredByQuick = this.quickCharges.some(
      (q) => q.tile === latest.tile,
    );
    if (!coveredByQuick && now - latest.createdAt < holdGrace) {
      const pos = this.worldToScreen(latest.tile);
      const ratio = Math.max(
        0.04,
        Math.min(1, this.activeGuardSamples / GUARD_FULL_SAMPLES),
      );
      const radius = 12;
      ctx.lineWidth = 2;
      ctx.strokeStyle = "rgba(251, 191, 36, 0.22)";
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, radius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle =
        ratio >= 1 ? "rgba(254, 240, 138, 0.9)" : "rgba(251, 191, 36, 0.85)";
      ctx.beginPath();
      ctx.arc(
        pos.x,
        pos.y,
        radius,
        -Math.PI / 2,
        -Math.PI / 2 + Math.PI * 2 * ratio,
      );
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawQuickCharges(ctx: CanvasRenderingContext2D, now: number) {
    if (!this.quickCharges.length) return;
    ctx.save();
    ctx.lineCap = "round";
    for (const charge of this.quickCharges) {
      const elapsed = Math.max(0, now - charge.createdAt);
      const pos = this.worldToScreen(charge.tile);
      const radius = 13;
      if (elapsed < QUICK_CHARGE_DURATION_MS) {
        const ratio =
          QUICK_INITIAL_RATIO +
          (1 - QUICK_INITIAL_RATIO) * (elapsed / QUICK_CHARGE_DURATION_MS);
        ctx.lineWidth = 2;
        ctx.strokeStyle = "rgba(251, 191, 36, 0.24)";
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, radius, 0, Math.PI * 2);
        ctx.stroke();
        ctx.strokeStyle = "rgba(251, 191, 36, 0.88)";
        ctx.beginPath();
        ctx.arc(
          pos.x,
          pos.y,
          radius,
          -Math.PI / 2,
          -Math.PI / 2 + Math.PI * 2 * ratio,
        );
        ctx.stroke();
      } else {
        const fade = Math.min(
          1,
          (elapsed - QUICK_CHARGE_DURATION_MS) / QUICK_CHARGE_FADE_MS,
        );
        const alpha = (1 - fade) * 0.88;
        ctx.lineWidth = 2;
        ctx.strokeStyle = `rgba(254, 240, 138, ${alpha.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, radius + fade * 4, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  private drawRallies(ctx: CanvasRenderingContext2D, now: number) {
    if (!this.rallies.length) return;
    ctx.save();
    for (const rally of this.rallies) {
      const pos = this.worldToScreen(rally.tile);
      const radius = 14;
      const tint = ctx.createRadialGradient(
        pos.x,
        pos.y,
        0,
        pos.x,
        pos.y,
        radius,
      );
      tint.addColorStop(0, "rgba(186, 230, 253, 0.34)");
      tint.addColorStop(1, "rgba(186, 230, 253, 0)");
      ctx.globalAlpha = 1 - (now - rally.createdAt) / RALLY_LIFETIME_MS;
      ctx.fillStyle = tint;
      ctx.fillRect(pos.x - radius, pos.y - radius, radius * 2, radius * 2);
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
