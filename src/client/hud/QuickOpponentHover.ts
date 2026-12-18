import { renderTroops } from "@openfront/engine-lib/Format";
import { html, nothing, render } from "lit";
import type { Controller } from "../Controller";
import type { TransformHandler } from "../TransformHandler";
import type { UIState } from "../UIState";
import { formatPercentage, translateText } from "../Utils";
import type { GameView, PlayerView } from "../view";

const WIDTH = 216;
const GAP = 16;
const MARGIN = 8;
const MAX_ROWS = 3;

type Destination = number | "return" | "other";

function deployments(player: PlayerView, myID: number | undefined) {
  const groups = new Map<Destination, number>();
  let total = 0;
  for (const attack of player.outgoingAttacks()) {
    if (attack.troops <= 0) continue;
    const key = attack.retreating ? "return" : attack.targetID;
    groups.set(key, (groups.get(key) ?? 0) + attack.troops);
    total += attack.troops;
  }
  const rows = [...groups].sort(([a, x], [b, y]) =>
    a === myID ? -1 : b === myID ? 1 : y - x,
  );
  if (rows.length > MAX_ROWS) {
    const rest = rows.splice(MAX_ROWS - 1);
    rows.push(["other", rest.reduce((sum, [, troops]) => sum + troops, 0)]);
  }
  return { rows, total };
}

/** Read-only, pointer-transparent opponent summary for quick matches. */
export class QuickOpponentHover implements Controller {
  private readonly panel = document.createElement("div");
  private readonly listeners = new AbortController();
  private pointer?: { x: number; y: number };
  private shown?: PlayerView;

  constructor(
    private readonly input: HTMLElement,
    private readonly game: GameView,
    private readonly transform: TransformHandler,
    private readonly ui: Pick<UIState, "quickDialogOpen">,
  ) {}

  init() {
    this.panel.setAttribute("role", "tooltip");
    this.panel.className =
      "fixed top-0 left-0 select-none rounded-[2px] border border-[#4b7da1] bg-[#0d1b28]/95 px-2.5 py-2 text-xs text-white tabular-nums shadow-[2px_2px_0_rgba(4,11,18,0.8)]";
    this.panel.style.pointerEvents = "none";
    this.panel.style.width = `min(${WIDTH}px, calc(100vw - ${2 * MARGIN}px))`;
    this.panel.hidden = true;
    this.input.appendChild(this.panel);

    const options = { signal: this.listeners.signal, passive: true };
    this.input.addEventListener("pointermove", this.onMove, options);
    this.input.addEventListener("pointerenter", this.onMove, options);
    this.input.addEventListener("pointerup", this.onMove, options);
    this.input.addEventListener("pointerleave", this.hide, options);
    this.input.addEventListener("pointerdown", this.hide, options);
    this.input.addEventListener("pointercancel", this.hide, options);
    window.addEventListener("blur", this.hide, options);
  }

  destroy() {
    this.listeners.abort();
    this.hide();
    this.panel.remove();
  }

  tick() {
    this.update(true);
  }

  private readonly onMove = (event: PointerEvent) => {
    if (event.pointerType !== "mouse" || event.buttons) return this.hide();
    this.pointer = { x: event.clientX, y: event.clientY };
    this.update(false);
  };

  private readonly hide = () => {
    this.pointer = undefined;
    this.clearCard();
  };

  private clearCard() {
    if (!this.shown) return;
    this.shown = undefined;
    this.panel.hidden = true;
  }

  private update(refresh: boolean) {
    const cursor = this.pointer;
    if (!cursor) return;
    if (this.game.inSpawnPhase()) return this.hide();
    const { x, y } = this.transform.screenToWorldCoordinates(
      cursor.x,
      cursor.y,
    );
    if (!this.game.isValidCoord(x, y)) return this.clearCard();
    const tile = this.game.ref(x, y);
    if (!this.game.isLand(tile)) return this.clearCard();
    const player = this.game.owner(tile);
    const myID = this.game.myPlayer()?.smallID();
    if (!player.isPlayer() || player.smallID() === myID)
      return this.clearCard();

    if (refresh || this.shown !== player) {
      if (this.ui.quickDialogOpen?.()) return this.hide();
      render(this.card(player, myID), this.panel);
      this.shown = player;
      this.panel.hidden = false;
    }
    // Flip without forcing layout on the pointer path.
    const left =
      cursor.x + GAP + WIDTH + MARGIN <= window.innerWidth
        ? cursor.x + GAP
        : Math.max(MARGIN, cursor.x - GAP - WIDTH);
    // Reserve room for all three details so new orders don't flip the card.
    const above =
      window.innerHeight - cursor.y < 150 && cursor.y > window.innerHeight / 2;
    const top = cursor.y + (above ? -GAP : GAP);
    this.panel.style.transform = `translate(${left}px, ${top}px)${above ? " translateY(-100%)" : ""}`;
  }

  private destination(key: Destination, myID: number | undefined) {
    if (key === "return") return translateText("events_display.retreating");
    if (key === "other") return translateText("quick_play.hover_other");
    if (key === 0) return translateText("help_modal.ui_wilderness");
    if (key === myID) return translateText("quick_play.hover_you");
    const target = this.game.playerBySmallID(key);
    return target.isPlayer()
      ? `→ ${target.displayName()}`
      : translateText("quick_play.hover_other");
  }

  private card(player: PlayerView, myID: number | undefined) {
    const { rows, total } = deployments(player, myID);
    const land = this.game.numLandTiles() - this.game.numTilesWithFallout();
    const share = formatPercentage(
      land > 0 ? player.numTilesOwned() / land : 0,
    );
    return html`
      <div class="flex items-center gap-1.5">
        <span
          class="size-2 shrink-0"
          style="background-color:${player.territoryColor().toHex()}"
        ></span>
        <b class="truncate text-sm" dir="auto" translate="no"
          >${player.displayName()}</b
        >
        <span class="ml-auto shrink-0 text-slate-300"
          >${translateText("leaderboard.owned")} ${share}</span
        >
      </div>
      <div class="mt-1 flex justify-between gap-2">
        <span class="text-slate-300"
          >${translateText("quick_play.hover_home")}
          <b class="text-white">${renderTroops(player.troops())}</b></span
        >
        <span class="text-slate-300"
          >${translateText("quick_play.hover_away")}
          <b class="text-white">${renderTroops(total)}</b></span
        >
      </div>
      ${
        rows.length
          ? html` <div
              class="mt-1.5 space-y-0.5 border-t border-white/15 pt-1.5"
            >
              ${rows.map(
                ([key, troops]) => html`
                  <div
                    class="flex justify-between gap-2 ${key === myID ? "text-rose-300" : "text-slate-300"}"
                  >
                    <span class="truncate">${this.destination(key, myID)}</span>
                    <span>${renderTroops(troops)}</span>
                  </div>
                `,
              )}
            </div>`
          : nothing
      }
    `;
  }
}
