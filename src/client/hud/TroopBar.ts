import type { Config } from "@openfront/engine-lib/configuration/Config";
import { renderTroops } from "@openfront/engine-lib/Format";
import { html } from "lit";
import type { PlayerView } from "../view";
import { soldierIcon } from "./HotbarIcons";

export interface TroopBarState {
  home: number;
  deployed: number;
  /** Optional FlowV2 committed push budget (a subset of `home`, never added on top). */
  committed?: number;
  capacity: number;
  perSecond: number;
  increasing: boolean;
}

// The two HUDs use the same tick, units and list of orders. Troops on
// their way back still count as deployed until they actually return home.
export function readTroopBar(
  player: PlayerView,
  config: Config,
  previousRate?: number,
): TroopBarState {
  const perSecond = config.troopIncreaseRate(player) * 10;
  return {
    home: player.troops(),
    deployed: player
      .outgoingAttacks()
      .reduce((total, order) => total + order.troops, 0),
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

export function renderTroopBar(state: TroopBarState, highlight = "") {
  const { homePercent, deployedPercent } = troopBarWidths(state);
  const committedPercent =
    deployedPercent === 0 && (state.committed ?? 0) > 0
      ? Math.max(
          0,
          Math.min(
            homePercent,
            ((state.committed ?? 0) / Math.max(state.capacity, 1)) * 100,
          ),
        )
      : 0;
  return html`
    <div
      data-troop-bar
      class="w-full h-6 border border-gray-600 rounded-md bg-gray-900/60 overflow-hidden relative tabular-nums"
      translate="no"
    >
      <div
        class="absolute inset-y-0 left-0 w-full origin-left bg-malibu-blue transition-transform duration-200 ease-out"
        style="transform: scaleX(${homePercent / 100});"
      ></div>
      ${
        committedPercent > 0
          ? html`<div
              data-flow-committed-bar
              class="absolute inset-y-0 left-0 w-full origin-left bg-aquarius/85 transition-transform duration-200 ease-out"
              style="transform: translateX(${homePercent - committedPercent}%) scaleX(${committedPercent / 100});"
            ></div>`
          : html`<div
              class="absolute inset-y-0 left-0 w-full origin-left bg-aquarius transition-transform duration-200 ease-out"
              style="transform: translateX(${homePercent}%) scaleX(${deployedPercent / 100});"
            ></div>`
      }
      <div
        class="absolute inset-0 flex items-center justify-between px-1.5 text-xs lg:text-sm font-bold leading-none text-white pointer-events-none"
      >
        <span class="drop-shadow-[0_1px_1px_rgba(0,0,0,0.8)]"
          >${renderTroops(state.home)}</span
        >
        <span class="drop-shadow-[0_1px_1px_rgba(0,0,0,0.8)]"
          >${renderTroops(state.capacity)}</span
        >
      </div>
      <div
        class="absolute inset-0 flex items-center justify-center pointer-events-none"
      >
        <div class="flex items-center gap-0.5 px-1 ${highlight}">
          <img
            src=${soldierIcon}
            alt=""
            aria-hidden="true"
            width="12"
            height="12"
            class="brightness-0 invert drop-shadow-[0_1px_1px_rgba(0,0,0,0.8)]"
          />
          <span
            class="text-[10px] lg:text-xs font-bold drop-shadow-[0_1px_1px_rgba(0,0,0,0.8)] ${state.increasing ? "text-green-400" : "text-orange-400"}"
            >+${renderTroops(state.perSecond)}/s</span
          >
        </div>
      </div>
    </div>
  `;
}
