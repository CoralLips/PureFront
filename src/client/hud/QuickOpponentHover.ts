import { html, render } from "lit";
import { keyed } from "lit/directives/keyed.js";
import type { Controller } from "../Controller";
import type { TransformHandler } from "../TransformHandler";
import type { UIState } from "../UIState";
import { translateText } from "../Utils";
import type { GameView, PlayerView } from "../view";
import { readTroopBar, renderTroopBar } from "./TroopBar";

/** Read-only, pointer-transparent opponent summary for quick matches. */
export class QuickOpponentHover implements Controller {
  private readonly panel = document.createElement("div");
  private readonly listeners = new AbortController();
  private pointer?: { x: number; y: number };
  private shown?: PlayerView;
  private previousRate?: number;

  constructor(
    private readonly input: HTMLElement,
    private readonly game: GameView,
    private readonly transform: TransformHandler,
    private readonly ui: Pick<UIState, "quickDialogOpen">,
  ) {}

  init() {
    this.panel.setAttribute("role", "tooltip");
    // Match the bottom HUD's width and insets. Stay below the corner
    // controls on narrower screens, without tracking the mouse position.
    this.panel.className =
      "fixed left-1/2 -translate-x-1/2 top-12 min-[1100px]:top-1 z-40 w-full sm:w-[500px] px-2 select-none text-white";
    this.panel.style.pointerEvents = "none";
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
    this.clearBar();
  };

  private clearBar() {
    if (!this.shown) return;
    this.shown = undefined;
    this.previousRate = undefined;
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
    if (!this.game.isValidCoord(x, y)) return this.clearBar();
    const tile = this.game.ref(x, y);
    if (!this.game.isLand(tile)) return this.clearBar();
    const player = this.game.owner(tile);
    const myID = this.game.myPlayer()?.smallID();
    if (!player.isPlayer() || player.smallID() === myID || !player.isAlive())
      return this.clearBar();

    if (this.ui.quickDialogOpen?.()) return this.hide();
    if (!refresh && this.shown === player) return;

    const stats = readTroopBar(
      player,
      this.game.config(),
      this.shown === player ? this.previousRate : undefined,
    );
    // Flow sends the army split only for the viewer. Empty legacy orders
    // reveal nothing about an opponent's deployed share in that mode.
    const showShare =
      !this.game.quickArmy?.() && (myID !== undefined || stats.deployed > 0);
    const total = stats.home + stats.deployed;
    const share = total > 0 ? Math.round((100 * stats.deployed) / total) : 0;
    // Interpolate changing counts for one opponent only. Changing country
    // must never animate from another player's last known strength.
    render(
      keyed(
        player,
        html`
          <div
            class="bg-[#0d1b28]/95 border-2 border-[#4b7da1] rounded-[2px] shadow-[4px_4px_0_rgba(4,11,18,0.9)] px-2.5 py-1.5"
          >
            <div class="mb-1 flex items-center gap-1.5 text-xs font-bold">
              <span
                class="size-2.5 shrink-0"
                aria-hidden="true"
                style="background-color:${player.territoryColor().toHex()}"
              ></span>
              <span class="truncate" dir="auto" translate="no"
                >${player.displayName()}</span
              >
              ${
                showShare
                  ? html`<span
                      class="ml-auto shrink-0 text-slate-200 tabular-nums"
                      >${translateText("quick_play.hover_away")}
                      <span translate="no">${share}%</span></span
                    >`
                  : null
              }
            </div>
            ${renderTroopBar(stats)}
          </div>
        `,
      ),
      this.panel,
    );
    this.previousRate = stats.perSecond;
    this.shown = player;
    this.panel.hidden = false;
  }
}
