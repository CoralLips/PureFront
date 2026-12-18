/**
 * AttackingTroopsController — pushes attack troop labels to the WebGL
 * WorldTextPass. Replaces the DOM-based AttackingTroopsOverlay.
 *
 * Classic games interpolate between worker polls. Quick play shows the
 * worker's live contact directly so a change of front never draws a path
 * across water or the interior of a ring.
 */
import { Cell, PlayerType } from "@openfront/engine-api/game/GameTypes";
import { renderTroops } from "@openfront/engine-lib/Format";
import { EventBus } from "@openfront/shared/EventBus";
import { Controller } from "../Controller";
import { AlternateViewEvent } from "../InputHandler";
import { MapRenderer } from "../render/gl";
import type { AttackTroopLabel } from "../render/gl/passes/WorldTextPass";
import { UserSettings } from "../UserSettings";
import { GameView } from "../view";

// Aquarius (#3fa9f5) for outgoing, red-400 (#f87171) for incoming.
const OUTGOING_R = 0x3f / 255;
const OUTGOING_G = 0xa9 / 255;
const OUTGOING_B = 0xf5 / 255;
const INCOMING_R = 0xf8 / 255;
const INCOMING_G = 0x71 / 255;
const INCOMING_B = 0x71 / 255;

/** Animation duration for cluster shifts — matches old CSS transition. */
const ANIM_MS = 250;
/** Snap (no animation) when the worker reports a jump larger than this. */
const SNAP_DISTANCE = 200;

export interface Slot {
  /** Last-rendered (interpolated) position. */
  curX: number;
  curY: number;
  /** Animation start position. */
  srcX: number;
  srcY: number;
  /** Animation target position. */
  dstX: number;
  dstY: number;
  /** Animation start time (performance.now). */
  startMs: number;
}

interface AttackEntry {
  text: string;
  isIncoming: boolean;
  slots: Slot[];
}

export function alignClusterOrder(next: Cell[], prev: Slot[]): void {
  if (next.length !== 2 || prev.length !== 2) return;
  const dist = (a: number, b: number, c: Cell) =>
    Math.abs(c.x - a) + Math.abs(c.y - b);
  const direct =
    dist(prev[0].dstX, prev[0].dstY, next[0]) +
    dist(prev[1].dstX, prev[1].dstY, next[1]);
  const swapped =
    dist(prev[0].dstX, prev[0].dstY, next[1]) +
    dist(prev[1].dstX, prev[1].dstY, next[0]);
  if (swapped < direct) [next[0], next[1]] = [next[1], next[0]];
}

export class AttackingTroopsController implements Controller {
  private attacks = new Map<string, AttackEntry>();
  private inFlightRequest = false;
  private refreshPending = false;
  private alternateView = false;
  /** Reused buffer pushed to the view each frame. */
  private labelBuf: AttackTroopLabel[] = [];

  constructor(
    private readonly game: GameView,
    private readonly eventBus: EventBus,
    private readonly userSettings: UserSettings,
    private readonly view: MapRenderer,
  ) {}

  init() {
    this.eventBus.on(AlternateViewEvent, (e) => {
      this.alternateView = e.alternateView;
      if (this.game.quickPlay) this.tick();
    });
    if (this.game.quickPlay) return;

    const drive = () => {
      this.pushLabels();
      requestAnimationFrame(drive);
    };
    requestAnimationFrame(drive);
  }

  getTickIntervalMs() {
    return this.game.quickPlay ? 0 : 200;
  }

  private clearAttacks() {
    this.attacks.clear();
    if (this.game.quickPlay) this.pushLabels();
  }

  tick() {
    if (!this.userSettings.attackingTroopsOverlay() || this.alternateView) {
      this.clearAttacks();
      return;
    }

    const myPlayer = this.game.myPlayer();
    if (!myPlayer) {
      this.clearAttacks();
      return;
    }

    const activeIDs = new Set<string>();

    // Outgoing: only label attacks targeting another player.
    for (const attack of myPlayer.outgoingAttacks()) {
      if (!attack.targetID || (this.game.quickPlay && attack.retreating))
        continue;
      const defender = this.game.playerBySmallID(attack.targetID);
      if (!defender || !defender.isPlayer()) continue;
      activeIDs.add(attack.id);
      this.ensureEntry(attack.id, attack.troops, false);
    }

    // Incoming: only label attacks coming from another player; skip tribes.
    for (const attack of myPlayer.incomingAttacks()) {
      if (this.game.quickPlay && attack.retreating) continue;
      const attacker = this.game.playerBySmallID(attack.attackerID);
      if (
        !attacker ||
        !attacker.isPlayer() ||
        attacker.type() === PlayerType.Bot
      ) {
        continue;
      }
      activeIDs.add(attack.id);
      this.ensureEntry(attack.id, attack.troops, true);
    }

    const removed = this.attacks.size > activeIDs.size;
    for (const id of this.attacks.keys()) {
      if (!activeIDs.has(id)) this.attacks.delete(id);
    }

    if (this.game.quickPlay) {
      // A finished order must leave the map even if another front is still
      // waiting for its next position.
      if (removed) this.pushLabels();
      if (!this.attacks.size) return;
    }
    // Keep a single worker request in flight. Coalesce missed quick-play
    // ticks and fetch the current line as soon as the worker is available.
    if (this.inFlightRequest) {
      this.refreshPending = this.game.quickPlay;
      return;
    }
    this.inFlightRequest = true;

    void myPlayer
      .attackClusteredPositions()
      .then((attacks) => {
        if (this.refreshPending) return;
        if (this.game.quickPlay) {
          // Replace the whole frame, including a front that just disappeared.
          for (const entry of this.attacks.values()) entry.slots.length = 0;
        }
        const now = performance.now();
        for (const { id, positions } of attacks) {
          const entry = this.attacks.get(id);
          if (!entry) continue;
          this.reconcileSlots(entry, positions, now);
        }
        if (this.game.quickPlay) this.pushLabels();
      })
      .catch(() => {
        // On error, hide all labels until the next successful response.
        if (!this.refreshPending) this.clearAttacks();
      })
      .finally(() => {
        this.inFlightRequest = false;
        if (this.refreshPending) {
          this.refreshPending = false;
          this.tick();
        }
      });
  }

  private ensureEntry(attackID: string, troops: number, isIncoming: boolean) {
    const text = renderTroops(troops);
    const existing = this.attacks.get(attackID);
    if (existing) {
      existing.text = text;
      existing.isIncoming = isIncoming;
      return;
    }
    this.attacks.set(attackID, { text, isIncoming, slots: [] });
  }

  private reconcileSlots(
    entry: AttackEntry,
    positions: Cell[],
    now: number,
  ): void {
    alignClusterOrder(positions, entry.slots);

    // Trim extra slots.
    if (entry.slots.length > positions.length) {
      entry.slots.length = positions.length;
    }

    for (let i = 0; i < positions.length; i++) {
      const next = positions[i];
      const slot = entry.slots[i];
      if (!slot) {
        // New slot — snap to position (no animation).
        entry.slots.push({
          curX: next.x,
          curY: next.y,
          srcX: next.x,
          srcY: next.y,
          dstX: next.x,
          dstY: next.y,
          startMs: now,
        });
        continue;
      }
      // Compute the current (interpolated) position so animations chain from
      // wherever the label is right now, not from the previous target.
      const t = Math.min(1, (now - slot.startMs) / ANIM_MS);
      const curX = slot.srcX + (slot.dstX - slot.srcX) * t;
      const curY = slot.srcY + (slot.dstY - slot.srcY) * t;

      const jump = Math.hypot(next.x - curX, next.y - curY);
      if (jump > SNAP_DISTANCE) {
        slot.curX = next.x;
        slot.curY = next.y;
        slot.srcX = next.x;
        slot.srcY = next.y;
        slot.dstX = next.x;
        slot.dstY = next.y;
        slot.startMs = now;
      } else {
        slot.srcX = curX;
        slot.srcY = curY;
        slot.curX = curX;
        slot.curY = curY;
        slot.dstX = next.x;
        slot.dstY = next.y;
        slot.startMs = now;
      }
    }
  }

  private pushLabels(): void {
    if (this.alternateView || this.attacks.size === 0) {
      if (this.labelBuf.length > 0) {
        this.labelBuf = [];
        this.view.setAttackTroopLabels(this.labelBuf);
      }
      return;
    }

    const now = performance.now();
    const out: AttackTroopLabel[] = [];

    for (const entry of this.attacks.values()) {
      const r = entry.isIncoming ? INCOMING_R : OUTGOING_R;
      const g = entry.isIncoming ? INCOMING_G : OUTGOING_G;
      const b = entry.isIncoming ? INCOMING_B : OUTGOING_B;
      for (const slot of entry.slots) {
        const t = Math.min(1, (now - slot.startMs) / ANIM_MS);
        slot.curX = slot.srcX + (slot.dstX - slot.srcX) * t;
        slot.curY = slot.srcY + (slot.dstY - slot.srcY) * t;
        out.push({
          x: slot.curX,
          y: slot.curY,
          text: entry.text,
          colorR: r,
          colorG: g,
          colorB: b,
        });
      }
    }

    this.labelBuf = out;
    this.view.setAttackTroopLabels(out);
  }
}
