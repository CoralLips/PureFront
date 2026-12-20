import type { GameUpdateViewData } from "@openfront/engine-api/game/GameUpdates";
import type { Config } from "@openfront/engine-lib/configuration/Config";
import { renderTroops } from "@openfront/engine-lib/Format";
import { html } from "lit";
import type { PlayerView } from "../view";
import { soldierIcon } from "./HotbarIcons";

export interface TroopBarState {
  home: number;
  deployed: number;
  /** Local quick-play counts partition the army, including troops already sent. */
  quickArmy?: GameUpdateViewData["quickArmy"];
  capacity: number;
  perSecond: number;
  increasing: boolean;
}

// Leave room for both counts on the same bar without losing significant digits.
export function renderQuickTroops(troops: number): string {
  return renderTroops(troops).replace(/\.0+([KMB])$/, "$1");
}

// The two HUDs use the same tick, units and list of orders. Troops on
// their way back still count as deployed until they actually return home.
export function readTroopBar(
  player: PlayerView,
  config: Config,
  previousRate?: number,
  quickArmy?: TroopBarState["quickArmy"],
): TroopBarState {
  const perSecond = config.troopIncreaseRate(player) * 10;
  return {
    home: player.troops(),
    deployed: player
      .outgoingAttacks()
      .reduce((total, order) => total + order.troops, 0),
    quickArmy,
    capacity: config.maxTroops(player),
    perSecond,
    increasing: previousRate === undefined || perSecond >= previousRate,
  };
}

export function troopBarWidths({ home, deployed, capacity }: TroopBarState) {
  const base = Math.max(capacity, 1);
  const homePercent = Math.max(0, Math.min(100, (home / base) * 100));
  // Territory losses can temporarily put a player over capacity.
  const deployedPercent = Math.max(
    0,
    Math.min(100 - homePercent, (deployed / base) * 100),
  );
  return { homePercent, deployedPercent };
}

function renderClassicFills(state: TroopBarState) {
  const { homePercent, deployedPercent } = troopBarWidths(state);
  return html`
    <div
      class="absolute inset-y-0 left-0 w-full origin-left bg-malibu-blue transition-transform duration-200 ease-out"
      style="transform: scaleX(${homePercent / 100});"
    ></div>
    <div
      class="absolute inset-y-0 left-0 w-full origin-left bg-aquarius transition-transform duration-200 ease-out"
      style="transform: translateX(${homePercent}%) scaleX(${deployedPercent / 100});"
    ></div>
  `;
}

function renderQuickFills(
  { free, guard, attacking }: NonNullable<TroopBarState["quickArmy"]>,
  base: number,
) {
  // Inset dividers use no layout space, even at or above capacity.
  const divider = "inset 1px 0 rgba(4, 11, 18, 0.7)";
  const beforeGuard = free > 0 && guard > 0 ? divider : "none";
  const beforeAttack = free + guard > 0 && attacking > 0 ? divider : "none";
  return html`
    <div class="absolute inset-0 flex" aria-hidden="true">
      <div
        data-flow-free-bar
        style="width: ${(free / base) * 100}%; background-color: #0b4f8c;"
      ></div>
      <div
        data-flow-guard-bar
        style="width: ${(guard / base) * 100}%; background-color: #a16f33; box-shadow: ${beforeGuard};"
      ></div>
      <div
        data-flow-committed-bar
        style="width: ${(attacking / base) * 100}%; background-color: #38bdf8; box-shadow: ${beforeAttack};"
      ></div>
    </div>
  `;
}

export function renderTroopBar(state: TroopBarState, highlight = "") {
  const army = state.quickArmy;
  const total = army ? army.free + army.guard + army.attacking : state.home;
  const format = army ? renderQuickTroops : renderTroops;
  // User choice: left shows ONLY current home/free troops (dispatched is shown by
  // the lighter bar segment and compact attack chips above). No black pill boxes.
  const troops = army ? format(army.free) : format(total);
  const textShadow = "drop-shadow-[0_1px_2px_rgba(0,0,0,0.95)]";
  return html`
    <div
      data-troop-bar
      class="w-full h-6 border border-gray-600 rounded-md bg-gray-900/60 overflow-hidden relative tabular-nums"
      translate="no"
    >
      ${
        army
          ? renderQuickFills(army, Math.max(1, state.capacity, total))
          : renderClassicFills(state)
      }
      <div
        class="absolute inset-0 flex items-center justify-between px-1.5 text-xs lg:text-sm font-bold leading-none text-white pointer-events-none"
      >
        <span class=${textShadow}>${troops}</span>
        <span class=${textShadow}>${format(state.capacity)}</span>
      </div>
      <div
        class="absolute inset-0 flex items-center justify-center pointer-events-none"
      >
        <div class="flex items-center gap-1.5 px-1 ${highlight}">
          <img
            src=${soldierIcon}
            alt=""
            aria-hidden="true"
            width="12"
            height="12"
            class="shrink-0 brightness-0 invert ${textShadow}"
          />
          <span
            class="text-[10px] lg:text-xs font-bold leading-none whitespace-nowrap ${textShadow} ${state.increasing ? "text-green-400" : "text-orange-400"}"
            >+${format(state.perSecond)}/s</span
          >
        </div>
      </div>
    </div>
  `;
}
