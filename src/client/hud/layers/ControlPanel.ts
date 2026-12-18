import { TileRef } from "@openfront/engine-api/game/GameMap";
import {
  DEFAULT_FOCUS_STRENGTH,
  GameMode,
  GameType,
  Gold,
} from "@openfront/engine-api/game/GameTypes";
import { GameUpdateType } from "@openfront/engine-api/game/GameUpdates";
import { ClientID } from "@openfront/engine-api/Schemas";
import { Config } from "@openfront/engine-lib/configuration/Config";
import { renderNumber, renderTroops } from "@openfront/engine-lib/Format";
import { assetUrl } from "@openfront/shared/AssetUrls";
import { EventBus } from "@openfront/shared/EventBus";
import { LitElement, html } from "lit";
import { customElement, state } from "lit/decorators.js";
import { keyed } from "lit/directives/keyed.js";
import { Controller } from "../../Controller";
import { AttackRatioEvent, FocusStrengthEvent } from "../../InputHandler";
import { modeCapabilities } from "../../ModeCapabilities";
import { UIState } from "../../UIState";
import { USER_SETTINGS_CHANGED_EVENT, UserSettings } from "../../UserSettings";
import { getGamesPlayed, translateText } from "../../Utils";
import { GameView } from "../../view";
import { PlayerView } from "../../view/PlayerView";
import { goldCoinIcon, soldierIcon } from "../HotbarIcons";
import { QuickPlayHudModel } from "../QuickPlayHudModel";
import { TutorialHighlight, TutorialHighlightEvent } from "../Tutorial";
const swordIcon = assetUrl("images/SwordIcon.svg");
const FOCUS_STRENGTH_KEY = "territory.focusStrength";
const FOCUS_STEP = 5;
const FOCUS_WHEEL_STEP = 20;

@customElement("control-panel")
export class ControlPanel extends LitElement implements Controller {
  public game: GameView;
  public clientID: ClientID;
  public eventBus: EventBus;
  public uiState: UIState;

  @state()
  private attackRatio: number = 0.2;

  @state()
  private _maxTroops: number;

  @state()
  private troopRate: number;

  @state()
  private _troops: number;

  @state()
  private _isVisible = false;

  @state()
  private _notification: { type: "warning" | "info"; message: string } | null =
    null;

  @state()
  private _gold: Gold;

  @state()
  private _attackingTroops: number = 0;

  @state()
  private _goldGain: bigint | null = null;
  @state()
  private _goldGainPulseId: number = 0;
  private _goldGainTimeoutId: ReturnType<typeof setTimeout> | null = null;

  @state()
  private _tutorialHighlight: TutorialHighlight | null = null;

  private _troopRateIsIncreasing: boolean = true;
  private quickHud = new QuickPlayHudModel();

  private _lastTroopIncreaseRate: number;

  // Border detection cache
  private _nearbyPlayerIDs: Set<number> = new Set();
  private _borderRefreshCounter: number = 0;
  private _borderTilesPromise: Promise<void> | null = null;
  // Track last attack tick per target player (for 15-second threshold)
  private _lastAttackTickByTarget: Map<number, number> = new Map();
  private static readonly BORDER_REFRESH_INTERVAL = 10; // recompute every 1s
  private static readonly ATTACK_THRESHOLD_TICKS = 15 * 10; // 15 seconds

  private get mode() {
    return modeCapabilities(this.game);
  }

  connectedCallback() {
    super.connectedCallback();
    // The attack ratio is cached below for the lifetime of the game, but the
    // settings modal is now reachable mid-match, so follow the stored value
    // when it changes there. (This panel's own slider is session-only: it
    // never writes UserSettings, so there is no loop.)
    globalThis.addEventListener(
      `${USER_SETTINGS_CHANGED_EVENT}:settings.attackRatio`,
      this.onAttackRatioSettingChanged,
    );
  }

  private readSetting<T>(read: () => T, fallback: T): T {
    try {
      return read();
    } catch (error) {
      if (!this.mode.tolerateUnavailableSettings) throw error;
      return fallback;
    }
  }

  private storedFocusStrength(): number {
    const stored = this.readSetting(
      () => localStorage.getItem(FOCUS_STRENGTH_KEY),
      null,
    );
    const value = Number(stored);
    return stored?.trim() &&
      value >= 0 &&
      value <= 100 &&
      value % FOCUS_STEP === 0
      ? value
      : DEFAULT_FOCUS_STRENGTH;
  }

  init() {
    this.quickHud = new QuickPlayHudModel();
    this.eventBus.off(FocusStrengthEvent, this.onFocusStep);
    if (this.mode.focusSlider) {
      this._isVisible = false;
      this._notification = null;
      this.uiState.focusStrength = this.storedFocusStrength();
      this.eventBus.on(FocusStrengthEvent, this.onFocusStep);
    } else {
      delete this.uiState.focusStrength;
    }
    this.onAttackRatioSettingChanged();
    this.eventBus.off(TutorialHighlightEvent, this.onTutorialHighlight);
    this.eventBus.off(AttackRatioEvent, this.onAttackRatio);
    this.eventBus.on(TutorialHighlightEvent, this.onTutorialHighlight);
    this.eventBus.on(AttackRatioEvent, this.onAttackRatio);
  }

  private readonly onTutorialHighlight = (e: TutorialHighlightEvent) => {
    this._tutorialHighlight = e.target;
  };

  private readonly onAttackRatio = (event: AttackRatioEvent) => {
    let newAttackRatio = this.attackRatio + event.attackRatio / 100;

    if (newAttackRatio < 0.01) {
      newAttackRatio = 0.01;
    }

    if (newAttackRatio > 1) {
      newAttackRatio = 1;
    }

    if (newAttackRatio === 0.11 && this.attackRatio === 0.01) {
      // If we're changing the ratio from 1%, then set it to 10% instead of 11% to keep a consistency
      newAttackRatio = 0.1;
    }

    this.attackRatio = newAttackRatio;
    this.onAttackRatioChange(this.attackRatio);
  };

  tick() {
    if (!this._isVisible && !this.game.inSpawnPhase()) {
      this.setVisibile(true);
    }

    const player = this.game.myPlayer();
    if (player === null || !player.isAlive()) {
      this.setVisibile(false);
      return;
    }

    this.updateTroopIncrease();

    const config = this.game.config();
    this._maxTroops = config.maxTroops(player);
    this._troops = player.troops();
    this._attackingTroops = player
      .outgoingAttacks()
      .map((a) => a.troops)
      .reduce((a, b) => a + b, 0);
    this.troopRate = config.troopIncreaseRate(player) * 10;

    const helpEnabled =
      this.mode.helpMessages &&
      this.readSetting(() => new UserSettings().helpMessages(), false);

    // Don't target veteran players
    if (helpEnabled && getGamesPlayed() < 20) {
      // Track outgoing attacks for 15-second threshold
      this.trackOutgoingAttacks(player);

      // Refresh border detection cache periodically
      this.refreshNearbyPlayers(player);

      // Compute notification
      this._notification = this.computeNotification(player, config);
    }

    if (this.mode.hud === "quick") {
      this.quickHud.update(
        this.game.updatesSinceLastTick(),
        player,
        this._attackingTroops,
        () => this.game.ticks(),
      );
    } else this.updateGold(player);
    this.requestUpdate();
  }

  private updateGold(player: PlayerView) {
    this._gold = player.gold();
    const updates = this.game.updatesSinceLastTick();
    if (updates) {
      const myID = player.id();
      const bonusEvents = updates[GameUpdateType.BonusEvent];
      if (bonusEvents) {
        for (const ev of bonusEvents) {
          if (ev.player === myID && ev.gold > 0) {
            this.addGoldGain(BigInt(ev.gold));
          }
        }
      }
      const conquestEvents = updates[GameUpdateType.ConquestEvent];
      if (conquestEvents) {
        for (const ev of conquestEvents) {
          if (ev.conquerorId === myID && ev.gold > 0n) {
            this.addGoldGain(ev.gold);
          }
        }
      }
      const donateEvents = updates[GameUpdateType.DonateEvent];
      if (donateEvents) {
        for (const ev of donateEvents) {
          if (
            ev.donationType === "gold" &&
            ev.recipientId === myID &&
            ev.amount > 0n
          ) {
            this.addGoldGain(ev.amount);
          }
        }
      }
    }
  }

  // Last-wins: when multiple gold events arrive in one tick, the pip shows
  // only the most recent amount (not a sum) — each gain restarts the pulse.
  private addGoldGain(amount: bigint) {
    this._goldGain = amount;
    this._goldGainPulseId++;
    if (this._goldGainTimeoutId !== null) {
      clearTimeout(this._goldGainTimeoutId);
    }
    this._goldGainTimeoutId = setTimeout(() => {
      this._goldGain = null;
      this._goldGainTimeoutId = null;
      this.requestUpdate();
    }, 2000);
  }

  private trackOutgoingAttacks(player: PlayerView) {
    const currentTick = this.game.ticks();
    for (const attack of player.outgoingAttacks()) {
      if (attack.targetID !== 0 && !attack.retreating) {
        this._lastAttackTickByTarget.set(attack.targetID, currentTick);
      }
    }
    // Clean up old entries
    for (const [playerID, tick] of this._lastAttackTickByTarget.entries()) {
      if (currentTick - tick > ControlPanel.ATTACK_THRESHOLD_TICKS * 2) {
        this._lastAttackTickByTarget.delete(playerID);
      }
    }
  }

  private refreshNearbyPlayers(player: PlayerView) {
    this._borderRefreshCounter++;
    if (
      this._borderRefreshCounter < ControlPanel.BORDER_REFRESH_INTERVAL ||
      this._borderTilesPromise !== null
    ) {
      return;
    }
    this._borderRefreshCounter = 0;
    this._borderTilesPromise = player.borderTiles().then((bt) => {
      this._borderTilesPromise = null;
      const myID = player.smallID();
      const nearby = new Set<number>();
      for (const tile of bt.borderTiles) {
        for (const neighbor of this.game.neighbors(tile as TileRef)) {
          const ownerID = this.game.ownerID(neighbor);
          if (ownerID !== 0 && ownerID !== myID) {
            nearby.add(ownerID);
          }
        }
      }
      this._nearbyPlayerIDs = nearby;
    });
  }

  private computeNotification(
    player: PlayerView,
    config: Config,
  ): { type: "warning" | "info"; message: string } | null {
    const currentTick = this.game.ticks();

    // Army limit warning
    const { gameMode, gameType } = config.gameConfig();
    const isPublicTeamGame =
      gameMode === GameMode.Team && gameType === GameType.Public;
    const canDonateTroops = config.donateTroops();
    if (isPublicTeamGame && canDonateTroops) {
      const ratio = this._troops / Math.max(this._maxTroops, 1);
      if (ratio >= config.armyLimitWarningThreshold()) {
        return {
          type: "warning",
          message: "control_panel.army_limit_warning",
        };
      }
    }

    // Low troops (Less than 1k) warning
    if (this._troops < 10000 && this._troops > 0) {
      return { type: "warning", message: "control_panel.low_troops_warning" };
    }

    // Info messages: check nearby players for traitors, AFK allies, AFK teammates
    for (const nearbyID of this._nearbyPlayerIDs) {
      let other;
      try {
        other = this.game.playerBySmallID(nearbyID);
      } catch {
        continue;
      }
      if (!other.isPlayer() || !other.isAlive()) continue;

      const lastAttackTick = this._lastAttackTickByTarget.get(nearbyID) ?? -1;
      const secondsSinceAttack = (currentTick - lastAttackTick) / 10;
      const hasNotAttackedRecently =
        lastAttackTick < 0 || secondsSinceAttack > 15;

      if (!hasNotAttackedRecently) continue;

      if (other.isTraitor() && player.isAlliedWith(other)) {
        return { type: "info", message: "control_panel.traitor_neighbor_info" };
      }
      if (other.isDisconnected() && player.isAlliedWith(other)) {
        return {
          type: "info",
          message: "control_panel.allied_afk_neighbor_info",
        };
      }
      if (other.isDisconnected() && player.isOnSameTeam(other)) {
        return {
          type: "info",
          message: "control_panel.teammate_afk_neighbor_info",
        };
      }
    }

    return null;
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.eventBus?.off(FocusStrengthEvent, this.onFocusStep);
    this.eventBus?.off(TutorialHighlightEvent, this.onTutorialHighlight);
    this.eventBus?.off(AttackRatioEvent, this.onAttackRatio);
    globalThis.removeEventListener(
      `${USER_SETTINGS_CHANGED_EVENT}:settings.attackRatio`,
      this.onAttackRatioSettingChanged,
    );
    if (this._goldGainTimeoutId !== null) {
      clearTimeout(this._goldGainTimeoutId);
      this._goldGainTimeoutId = null;
    }
  }

  private updateTroopIncrease() {
    const player = this.game?.myPlayer();
    if (player === null) return;
    const troopIncreaseRate = this.game.config().troopIncreaseRate(player);
    this._troopRateIsIncreasing =
      troopIncreaseRate >= this._lastTroopIncreaseRate;
    this._lastTroopIncreaseRate = troopIncreaseRate;
  }

  onAttackRatioChange(newRatio: number) {
    // The element outlives any one game; uiState only exists once init() ran.
    // Before that (the hidden slider on the lobby page) this.attackRatio holds
    // the value, and init() reloads it from UserSettings anyway.
    if (this.uiState === undefined) return;
    this.uiState.attackRatio = newRatio;
  }

  private onAttackRatioSettingChanged = () => {
    if (this.uiState === undefined) return;
    this.attackRatio = this.readSetting(
      () => new UserSettings().attackRatio(),
      0.2,
    );
    this.onAttackRatioChange(this.attackRatio);
    this.requestUpdate();
  };

  setVisibile(visible: boolean) {
    this._isVisible = visible;
    this.requestUpdate();
  }

  private handleRatioSliderInput(e: Event) {
    const input = e.target as HTMLInputElement;
    const value = Number(input.value);
    this.attackRatio = value / 100;
    this.onAttackRatioChange(this.attackRatio);
  }

  private handleRatioSliderPointerUp(e: Event) {
    (e.target as HTMLInputElement).blur();
  }

  private onFocusStep = (event: FocusStrengthEvent) => {
    const current = this.uiState.focusStrength ?? DEFAULT_FOCUS_STRENGTH;
    const next =
      event.direction > 0
        ? Math.min(
            100,
            Math.floor(current / FOCUS_WHEEL_STEP) * FOCUS_WHEEL_STEP +
              FOCUS_WHEEL_STEP,
          )
        : Math.max(
            0,
            Math.ceil(current / FOCUS_WHEEL_STEP) * FOCUS_WHEEL_STEP -
              FOCUS_WHEEL_STEP,
          );
    void this.setFocusStrength(next);
  };

  private handleFocusInput(e: Event) {
    void this.setFocusStrength((e.target as HTMLInputElement).valueAsNumber);
  }

  private async setFocusStrength(strength: number) {
    if (!this.mode.focusSlider || !Number.isFinite(strength)) return;
    const rounded = Math.round(strength / FOCUS_STEP) * FOCUS_STEP;
    const value = Math.max(0, Math.min(100, rounded));
    if (value === this.uiState.focusStrength) return;
    this.uiState.focusStrength = value;
    this.requestUpdate();
    await this.updateComplete;
    if (this.uiState.focusStrength !== value) return;
    try {
      localStorage.setItem(FOCUS_STRENGTH_KEY, String(value));
    } catch {
      // The current match still uses the new value if storage is blocked.
    }
  }

  private calculateTroopBar(): { greenPercent: number; orangePercent: number } {
    const base = Math.max(this._maxTroops, 1);
    const greenPercentRaw = (this._troops / base) * 100;
    const orangePercentRaw = (this._attackingTroops / base) * 100;

    const greenPercent = Math.max(0, Math.min(100, greenPercentRaw));
    const orangePercent = Math.max(
      0,
      Math.min(100 - greenPercent, orangePercentRaw),
    );

    return { greenPercent, orangePercent };
  }

  private renderMobileTroopBar() {
    const { greenPercent, orangePercent } = this.calculateTroopBar();
    return html`
      <div
        class="w-full h-6 border border-gray-600 rounded-md bg-gray-900/60 overflow-hidden relative"
      >
        <div class="relative h-full">
          <div
            class="absolute inset-y-0 left-0 w-full origin-left bg-malibu-blue transition-transform duration-200 ease-out"
            style="transform: scaleX(${greenPercent / 100});"
          ></div>
          <div
            class="absolute inset-y-0 left-0 w-full origin-left bg-aquarius transition-transform duration-200 ease-out"
            style="transform: translateX(${greenPercent}%) scaleX(${
              orangePercent / 100
            });"
          ></div>
        </div>
        <div
          class="absolute inset-0 flex items-center justify-between px-1.5 text-xs font-bold leading-none pointer-events-none"
          translate="no"
        >
          <span class="text-white drop-shadow-[0_1px_1px_rgba(0,0,0,0.8)]"
            >${renderTroops(this._troops)}</span
          >
          <span class="text-white drop-shadow-[0_1px_1px_rgba(0,0,0,0.8)]"
            >${renderTroops(this._maxTroops)}</span
          >
        </div>
        <div
          class="absolute inset-0 flex items-center justify-center pointer-events-none"
          translate="no"
        >
          <div
            class="flex items-center gap-0.5 px-1 ${this.tutorialHighlightClass(
              "troop_rate",
            )}"
          >
            <img
              src=${soldierIcon}
              alt=""
              aria-hidden="true"
              width="12"
              height="12"
              class="brightness-0 invert drop-shadow-[0_1px_1px_rgba(0,0,0,0.8)]"
            />
            <span
              class="text-[10px] font-bold drop-shadow-[0_1px_1px_rgba(0,0,0,0.8)] ${
                this._troopRateIsIncreasing
                  ? "text-green-400"
                  : "text-orange-400"
              }"
              >+${renderTroops(this.troopRate)}/s</span
            >
          </div>
        </div>
      </div>
    `;
  }

  private renderDesktopTroopBar() {
    const { greenPercent, orangePercent } = this.calculateTroopBar();
    return html`
      <div
        class="w-full h-6 border border-gray-600 rounded-md bg-gray-900/60 overflow-hidden relative"
      >
        <div class="relative h-full">
          <div
            class="absolute inset-y-0 left-0 w-full origin-left bg-malibu-blue transition-transform duration-200 ease-out"
            style="transform: scaleX(${greenPercent / 100});"
          ></div>
          <div
            class="absolute inset-y-0 left-0 w-full origin-left bg-aquarius transition-transform duration-200 ease-out"
            style="transform: translateX(${greenPercent}%) scaleX(${
              orangePercent / 100
            });"
          ></div>
        </div>
        <div
          class="absolute inset-0 flex items-center text-lg font-bold leading-none pointer-events-none"
          translate="no"
        >
          <span class="flex-1 flex justify-end h-full items-center pr-0.5">
            <span class="text-white drop-shadow-[0_1px_1px_rgba(0,0,0,0.8)]"
              >${renderTroops(this._troops)}</span
            >
          </span>
          <span
            class="h-full flex items-center px-0.5 text-white drop-shadow-[0_1px_1px_rgba(0,0,0,0.8)]"
            >/</span
          >
          <span
            class="flex-1 flex justify-start h-full items-center pl-0.5 gap-0.5"
          >
            <span
              class="text-white tabular-nums w-[3.5rem] drop-shadow-[0_1px_1px_rgba(0,0,0,0.8)]"
              >${renderTroops(this._maxTroops)}</span
            >
            <img
              src=${soldierIcon}
              alt=""
              aria-hidden="true"
              width="22"
              height="22"
              class="shrink-0 brightness-0 invert drop-shadow-[0_1px_1px_rgba(0,0,0,0.8)] ml-1.5"
            />
          </span>
        </div>
      </div>
    `;
  }

  private tutorialHighlightClass(target: TutorialHighlight): string {
    return this._tutorialHighlight === target ? "tutorial-highlight" : "";
  }

  private renderNotification() {
    if (!this._notification) return html``;
    const isWarning = this._notification.type === "warning";
    return html`
      <div
        class="flex items-center gap-1.5 px-1.5 py-1 rounded-md border text-xs font-medium mb-1 ${
          isWarning
            ? "border-orange-400/60 bg-orange-400/10 text-orange-300"
            : "border-blue-400/60 bg-blue-400/10 text-blue-300"
        }"
      >
        <span class="shrink-0">${isWarning ? "⚠" : "ℹ"}</span>
        <span>${translateText(this._notification.message)}</span>
      </div>
    `;
  }

  private renderGold(mobile: boolean) {
    if (!this.mode.gold) return null;
    const layout = mobile
      ? "justify-center p-1 gap-0.5 text-xs w-1/5"
      : "gap-1 text-sm py-0.5 px-1 min-w-[4.5rem]";
    return html`
      <div
        class="flex items-center shrink-0 border rounded-md border-yellow-400 font-bold text-yellow-400 relative ${layout} ${this.tutorialHighlightClass(
          "gold",
        )}"
        translate="no"
      >
        ${
          this._goldGain !== null
            ? keyed(
                this._goldGainPulseId,
                html`<span
                  class="gold-gain-pop absolute -top-5 right-[5px] min-[1015px]:right-[9px] text-green-400 font-extrabold tabular-nums whitespace-nowrap pointer-events-none drop-shadow-[0_2px_3px_rgba(0,0,0,0.9)]"
                  >+${renderNumber(this._goldGain)}</span
                >`,
              )
            : ""
        }
        <img
          src=${goldCoinIcon}
          width="13"
          height="13"
          class=${mobile ? "" : "shrink-0"}
        />
        <span class=${mobile ? "px-0.5" : "tabular-nums"}
          >${renderNumber(this._gold)}</span
        >
      </div>
    `;
  }

  private renderDesktopTroops() {
    return html`
      <!-- Row 1: troop rate | troop bar | gold -->
      <div class="flex gap-1.5 items-center mb-1">
        <!-- Troop rate -->
        <div
          class="flex items-center gap-1 shrink-0 border rounded-md font-bold text-sm py-0.5 px-1 w-[5.5rem] ${this.tutorialHighlightClass(
            "troop_rate",
          )} ${
            this._troopRateIsIncreasing
              ? "border-green-400"
              : "border-orange-400"
          }"
          translate="no"
        >
          <img
            src=${soldierIcon}
            alt=""
            aria-hidden="true"
            width="13"
            height="13"
            class="shrink-0"
            style="filter: ${
              this._troopRateIsIncreasing
                ? "brightness(0) saturate(100%) invert(74%) sepia(44%) saturate(500%) hue-rotate(83deg) brightness(103%)"
                : "brightness(0) saturate(100%) invert(65%) sepia(60%) saturate(600%) hue-rotate(330deg) brightness(105%)"
            }"
          />
          <span
            class="text-sm font-bold tabular-nums ${
              this._troopRateIsIncreasing ? "text-green-400" : "text-orange-400"
            }"
            >+${renderTroops(this.troopRate)}/s</span
          >
        </div>
        <!-- Troop bar -->
        <div class="flex-1 ${this.tutorialHighlightClass("troops")}">
          ${this.renderDesktopTroopBar()}
        </div>
        ${this.renderGold(false)}
      </div>
    `;
  }

  private renderDesktop() {
    return html`
      ${this.renderNotification()} ${this.renderDesktopTroops()}
      <!-- Row 2: attack ratio | slider -->
      <div
        class="flex items-center gap-1.5 ${this.tutorialHighlightClass(
          "attack_ratio",
        )}"
        translate="no"
      >
        <div
          class="flex items-center gap-1 shrink-0 border border-gray-600 rounded-md px-1 py-0.5 text-sm font-bold text-white cursor-pointer w-[8rem]"
        >
          <img
            src=${swordIcon}
            alt=""
            aria-hidden="true"
            width="12"
            height="12"
            style="filter: brightness(0) invert(1);"
          />
          <span
            >${(this.attackRatio * 100).toFixed(0)}%
            (${renderTroops(
              (this.game?.myPlayer()?.troops() ?? 0) * this.attackRatio,
            )})</span
          >
        </div>
        <input
          type="range"
          min="1"
          max="100"
          .value=${String(Math.round(this.attackRatio * 100))}
          @input=${(e: Event) => this.handleRatioSliderInput(e)}
          @pointerup=${(e: Event) => this.handleRatioSliderPointerUp(e)}
          class="flex-1 h-1.5 accent-aquarius cursor-pointer"
        />
      </div>
    `;
  }

  private getMobileAttackRatioLabel(): string {
    const percent = (this.attackRatio * 100).toFixed(0);
    const troops = renderTroops(
      (this.game?.myPlayer()?.troops() ?? 0) * this.attackRatio,
    );
    const translated = translateText("control_panel.attack_ratio", {
      percent,
      troops,
    });
    return translated !== "control_panel.attack_ratio" &&
      translated.includes(percent)
      ? translated
      : `${percent}%\n(${troops})`;
  }

  private renderMobile() {
    return html`
      ${this.renderNotification()}
      <div class="flex gap-2 items-center">
        ${this.renderGold(true)}
        <!-- Troop bar -->
        <div
          class="w-[40%] shrink-0 flex items-center ${this.tutorialHighlightClass(
            "troops",
          )}"
        >
          ${this.renderMobileTroopBar()}
        </div>
        <!-- Sword + % and troop count label -->
        <div class="flex flex-col items-center justify-center shrink-0">
          <div class="flex items-center gap-0.5">
            <img
              src=${swordIcon}
              alt=""
              aria-hidden="true"
              width="10"
              height="10"
              style="filter: brightness(0) invert(1);"
            />
            <span
              class="text-white text-[11px] font-bold tabular-nums text-center leading-tight whitespace-pre-wrap"
              >${this.getMobileAttackRatioLabel()}</span
            >
          </div>
        </div>
        <!-- Attack ratio slider -->
        <div
          class="flex-1 min-w-0 ${this.tutorialHighlightClass("attack_ratio")}"
          translate="no"
        >
          <input
            type="range"
            min="1"
            max="100"
            .value=${String(Math.round(this.attackRatio * 100))}
            @input=${(e: Event) => this.handleRatioSliderInput(e)}
            @pointerup=${(e: Event) => this.handleRatioSliderPointerUp(e)}
            class="w-full h-1.5 accent-aquarius cursor-pointer"
          />
        </div>
      </div>
    `;
  }

  private renderQuickEnclosure() {
    if (!this.quickHud.enclosure) return null;
    const { tiles, shortfall } = this.quickHud.enclosure;
    if (shortfall) {
      return html`<span class="text-amber-200" data-quick-shortfall>
        ${translateText("quick_play.enclosure_shortfall", {
          missing: (Math.ceil(shortfall.missing) / 10).toLocaleString(),
          cost: (Math.ceil(shortfall.cost) / 10).toLocaleString(),
        })}
      </span>`;
    }
    return html`<span class=${tiles > 0 ? "text-green-300" : "text-rose-300"}>
      ${translateText(
        tiles > 0 ? "quick_play.enclosure_gain" : "quick_play.enclosure_loss",
        { count: Math.abs(tiles).toLocaleString() },
      )}
    </span>`;
  }

  private renderQuickRally() {
    const rally = this.quickHud.rally;
    if (!rally || this.quickHud.enclosure) return null;
    return html`<span class="text-cyan-200 font-semibold" data-quick-rally>
      ${translateText(
        rally.releasing ? "quick_play.rally_release" : "quick_play.rally",
        { ratio: rally.densityRatio.toFixed(1) },
      )}
    </span>`;
  }

  private renderQuickActivity() {
    // Only announce enclosures. The empty row takes no space between orders.
    return html`
      <div
        data-quick-activity
        class="flex flex-wrap justify-center gap-x-3 text-center text-[11px] leading-tight tabular-nums"
      >
        ${this.renderQuickRally()}
        <span
          role="status"
          class="font-semibold ${this.quickHud.enclosure ? "" : "sr-only"}"
        >
          ${this.renderQuickEnclosure()}
        </span>
        ${
          this.quickHud.occupation && !this.quickHud.enclosure
            ? html`<span class="text-slate-100" data-quick-occupation>
                ${translateText(
                  this.quickHud.rally
                    ? "quick_play.occupation_compact"
                    : "quick_play.occupation",
                  {
                    count: this.quickHud.occupation.tiles.toLocaleString(),
                    troops: (
                      this.quickHud.occupation.spent / 10
                    ).toLocaleString(undefined, { maximumFractionDigits: 1 }),
                  },
                )}
              </span>`
            : null
        }
      </div>
    `;
  }

  private renderQuickPlay() {
    const ratio = Math.round(this.attackRatio * 100);
    const troops = renderTroops(
      (this.game.myPlayer()?.troops() ?? 0) * this.attackRatio,
    );
    const sent = `${ratio}% (${troops})`;
    const strength = this.uiState.focusStrength ?? DEFAULT_FOCUS_STRENGTH;
    const focusLabelKey =
      strength === 0
        ? "quick_play.focus_even"
        : strength < 35
          ? "quick_play.focus_light"
          : strength < 70
            ? "quick_play.focus_medium"
            : strength === 100
              ? "quick_play.focus_point"
              : "quick_play.focus_strong";
    const focus = `${strength} · ${translateText(focusLabelKey)}`;
    const attackLabel = translateText("quick_play.send_ratio");
    const focusLabel = translateText("quick_play.focus_strength");
    const attackHint = translateText("quick_play.send_hint");
    const focusHint = translateText("quick_play.focus_tooltip");
    const focusPresets = [
      { value: 0, label: translateText("quick_play.focus_even") },
      { value: 50, label: translateText("quick_play.focus_medium") },
      { value: 100, label: translateText("quick_play.focus_point") },
    ] as const;
    return html`
      ${this.renderNotification()}
      <!-- Show reports above the controls so the sliders never shift. -->
      ${this.renderQuickActivity()}
      <div
        class="bg-[#0d1b28]/95 border-2 border-[#4b7da1] rounded-[2px] shadow-[4px_4px_0_rgba(4,11,18,0.9)] px-2.5 py-2 space-y-1.5"
      >
        <div class="lg:hidden">${this.renderMobileTroopBar()}</div>
        <div class="hidden lg:block">${this.renderDesktopTroops()}</div>
        <div
          class="grid grid-cols-[9.5rem_minmax(0,1fr)] lg:grid-cols-[11rem_minmax(0,1fr)] items-center gap-x-2 text-xs lg:text-sm font-semibold tabular-nums text-white"
        >
          <label
            for="quick-attack-ratio"
            title=${attackHint}
            class="flex items-center justify-between gap-2"
          >
            ${attackLabel}
            <span translate="no" class="whitespace-nowrap text-cyan-200"
              >${sent}</span
            >
          </label>
          <input
            id="quick-attack-ratio"
            data-quick-slider="attackRatio"
            type="range"
            min="1"
            max="100"
            title=${attackHint}
            aria-label=${attackLabel}
            aria-valuetext=${sent}
            .value=${String(ratio)}
            @input=${this.handleRatioSliderInput}
            @pointerup=${this.handleRatioSliderPointerUp}
            @pointercancel=${this.handleRatioSliderPointerUp}
            class="w-full min-w-0 h-8 lg:h-6 accent-aquarius cursor-pointer touch-none"
          />
          <label
            for="quick-focus-strength"
            title=${focusHint}
            class="flex items-center justify-between gap-2"
          >
            ${focusLabel}
            <span class="whitespace-nowrap text-amber-300">${focus}</span>
          </label>
          <input
            id="quick-focus-strength"
            data-quick-slider="focusStrength"
            type="range"
            min="0"
            max="100"
            step=${FOCUS_STEP}
            title=${focusHint}
            aria-label=${focusLabel}
            aria-valuetext=${focus}
            aria-description=${focusHint}
            .value=${String(strength)}
            @input=${this.handleFocusInput}
            @pointerup=${this.handleRatioSliderPointerUp}
            @pointercancel=${this.handleRatioSliderPointerUp}
            class="w-full min-w-0 h-8 lg:h-6 accent-amber-300 cursor-pointer touch-none"
          />
        </div>
        <div class="grid grid-cols-3 gap-1.5 pt-0.5">
          ${focusPresets.map(
            (preset) => html`
              <button
                type="button"
                data-quick-focus-preset=${preset.value}
                aria-pressed=${strength === preset.value ? "true" : "false"}
                @click=${(e: Event) => {
                  void this.setFocusStrength(preset.value);
                  (e.currentTarget as HTMLButtonElement).blur();
                }}
                class="px-2 py-1 text-[11px] lg:text-xs rounded-[2px] border transition-colors cursor-pointer tabular-nums ${
                  strength === preset.value
                    ? "bg-amber-300 text-slate-950 border-amber-200 font-bold"
                    : "bg-slate-800/90 text-slate-200 border-slate-600 hover:border-amber-300"
                }"
              >
                ${preset.value}% · ${preset.label}
              </button>
            `,
          )}
        </div>
        <div
          data-quick-legend
          class="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 pt-0.5 text-[11px] text-slate-300"
        >
          <span class="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              class="inline-block w-3 h-3 rounded-[1px] border border-amber-300/70"
              style="background: repeating-linear-gradient(-45deg, #2b1d0b, #2b1d0b 2px, #fbbf24 2px, #fbbf24 3px);"
            ></span>
            <span>${translateText("quick_play.legend_fortified")}</span>
          </span>
          <span class="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              class="inline-block w-3 h-3 rounded-[1px] border border-slate-300/70"
              style="background: radial-gradient(#ffffff 1px, #94a3b8 1px); background-size: 4px 4px;"
            ></span>
            <span>${translateText("quick_play.legend_weak")}</span>
          </span>
        </div>
      </div>
    `;
  }

  render() {
    return html`
      <style>
        @keyframes gold-gain-pop {
          0% {
            transform: translateY(4px);
            opacity: 0;
          }
          100% {
            transform: translateY(0);
            opacity: 1;
          }
        }
        .gold-gain-pop {
          animation: gold-gain-pop 0.25s ease-out;
        }
      </style>
      <div
        class="relative pointer-events-auto ${
          this._isVisible ? "relative w-full text-sm px-2 py-1" : "hidden"
        }"
        @contextmenu=${(e: MouseEvent) => e.preventDefault()}
      >
        ${
          this.mode.hud === "quick"
            ? this.renderQuickPlay()
            : html`
                <div class="lg:hidden">${this.renderMobile()}</div>
                <div class="hidden lg:block">${this.renderDesktop()}</div>
              `
        }
      </div>
    `;
  }

  createRenderRoot() {
    return this; // Disable shadow DOM to allow Tailwind styles
  }
}
