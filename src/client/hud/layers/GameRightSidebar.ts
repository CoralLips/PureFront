import { GameType } from "@openfront/engine-api/game/GameTypes";
import { assetUrl } from "@openfront/shared/AssetUrls";
import { EventBus } from "@openfront/shared/EventBus";
import { html, LitElement } from "lit";
import { customElement, state } from "lit/decorators.js";
import { createNextLobby } from "../../Api";
import { ClientEnv } from "../../ClientEnv";
import "../../components/DoomsdayClockPanel";
import "../../components/OvertimePanel";
import { Controller } from "../../Controller";
import { isDesktopShell } from "../../DesktopShell";
import { gamePortal } from "../../GamePortal";
import { showInGameAlert, showInGameConfirm } from "../../InGameModal";
import { TogglePauseIntentEvent } from "../../InputHandler";
import {
  QuickExitRequest,
  QuickResultVisibilityEvent,
} from "../../LobbyEvents";
import { canRestartSolo, restartSolo } from "../../SoloRematch";
import { PauseGameIntentEvent, SendWinnerEvent } from "../../Transport";
import type { UserSettingModal } from "../../UserSettingModal";
import { homeHref, showToast, translateText } from "../../Utils";
import { GameView } from "../../view";
import { ImmunityBarVisibleEvent } from "./ImmunityTimer";
import { ShowReplayPanelEvent } from "./ReplayPanel";
import { type SettingsModal, ShowSettingsModalEvent } from "./SettingsModal";
import { SpawnBarVisibleEvent } from "./SpawnTimer";
const exitIcon = assetUrl("images/ExitIconWhite.svg");
const FastForwardIconSolid = assetUrl("images/FastForwardIconSolidWhite.svg");
const pauseIcon = assetUrl("images/PauseIconWhite.svg");
const playIcon = assetUrl("images/PlayIconWhite.svg");
const newLobbyIcon = assetUrl("images/ReplayRegularIconWhite.svg");
const settingsIcon = assetUrl("images/SettingIconWhite.svg");
const fullscreenIcon = assetUrl("images/FullscreenIconWhite.svg");
const exitFullscreenIcon = assetUrl("images/ExitFullscreenIconWhite.svg");

const LAST_MINUTE_SECONDS = 60;
const FLASH_TIMER_SECONDS = 30;
const FLASH_SIDEBAR_SECONDS = 10;
const ONE_MINUTE_WARNING_DURATION_MS = 4_000;

@customElement("game-right-sidebar")
export class GameRightSidebar extends LitElement implements Controller {
  public game: GameView;
  public eventBus: EventBus;

  @state()
  private _isSinglePlayer: boolean = false;

  @state()
  private _isReplayVisible: boolean = false;

  @state()
  private _isVisible: boolean = true;

  @state()
  private isPaused: boolean = false;

  @state()
  private isFullscreen: boolean = false;

  @state()
  private timer: number = 0;

  // Portals provide their own fullscreen control around the game frame, and the
  // desktop shell owns its window mode from the settings Display tab, so hide
  // ours on both.
  private readonly hideFullscreenButton =
    gamePortal.isOnGamePortal() || isDesktopShell();
  private hasWinner = false;
  private showingQuickResult = false;
  private isLobbyCreator = false;
  private isPrivateLobby = false;
  private hasShownOneMinuteWarning = false;
  // Guards the in-game "New lobby" button so a double click doesn't fire twice
  // before we navigate to the successor lobby.
  private newLobbyRequested = false;
  private confirmingLeave = false;
  private spawnBarVisible = false;
  private immunityBarVisible = false;

  createRenderRoot() {
    // Stack the timer bar + mode readouts flush against the right screen edge.
    this.style.display = "flex";
    this.style.flexDirection = "column";
    this.style.alignItems = "flex-end";
    this.style.gap = "6px";
    return this;
  }

  init() {
    this._isSinglePlayer =
      this.game?.config()?.gameConfig()?.gameType === GameType.Singleplayer ||
      this.game.config().isReplay();
    this.isPrivateLobby =
      this.game?.config()?.gameConfig()?.gameType === GameType.Private;
    this._isVisible = true;
    this.hasShownOneMinuteWarning = false;
    // LocalServer opens a resumed game paused.
    this.isPaused = this.game.resumedFromSave();

    this.eventBus.on(SpawnBarVisibleEvent, (e) => {
      this.spawnBarVisible = e.visible;
      this.updateParentOffset();
    });
    this.eventBus.on(ImmunityBarVisibleEvent, (e) => {
      this.immunityBarVisible = e.visible;
      this.updateParentOffset();
    });

    this.eventBus.on(SendWinnerEvent, () => {
      this.hasWinner = true;
      // At high speed the last HUD tick can be several game seconds behind.
      if (this.game.quickPlay)
        this.timer = Math.floor(this.game.elapsedGameSeconds());
      this.requestUpdate();
    });

    this.eventBus.on(QuickResultVisibilityEvent, ({ visible }) => {
      this.showingQuickResult = visible;
    });
    if (this.game.quickPlay) {
      this.eventBus.on(QuickExitRequest, (request) => {
        // The results screen can leave immediately. During a confirmation
        // even a second Back belongs to this dialog.
        if (this.showingQuickResult && !this.confirmingLeave) return;
        request.handled = true;
        void this.leaveGame("exit", true);
      });
    }
    this.eventBus.on(TogglePauseIntentEvent, () => {
      const isReplayOrSingleplayer =
        this._isSinglePlayer || this.game?.config()?.isReplay();
      if (
        isReplayOrSingleplayer ||
        (this.isLobbyCreator && !this.game.config().listed)
      ) {
        this.onPauseButtonClick();
      }
    });
    this.eventBus.on(PauseGameIntentEvent, ({ paused }) => {
      if (this.isPaused !== paused) {
        this.isPaused = paused;
        this.requestUpdate();
      }
    });

    this.requestUpdate();
  }

  private onFullscreenChange = () => {
    this.isFullscreen = !!document.fullscreenElement;
  };

  connectedCallback() {
    super.connectedCallback();
    document.addEventListener("fullscreenchange", this.onFullscreenChange);
    this.onFullscreenChange();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    document.removeEventListener("fullscreenchange", this.onFullscreenChange);
  }

  getTickIntervalMs() {
    return 250;
  }

  tick() {
    // Timer logic
    // Check if the player is the lobby creator
    if (!this.isLobbyCreator && this.game.myPlayer()?.isLobbyCreator()) {
      this.isLobbyCreator = true;
      this.requestUpdate();
    }

    if (this.game.inSpawnPhase()) {
      // Singleplayer has no spawn timer (SpawnTimerExecution isn't added), so
      // the spawn phase doesn't count down — keep the old static display.
      if (this.game.config().gameConfig().gameType === GameType.Singleplayer) {
        const maxTimerValue = this.game.config().gameConfig().maxTimerValue;
        this.timer =
          maxTimerValue !== null && maxTimerValue !== undefined
            ? maxTimerValue * 60
            : 0;
        return;
      }
      const spawnPhaseDurationTicks = this.game.config().numSpawnPhaseTurns();
      const currentTicks = this.game.ticks();
      const remainingTicks = spawnPhaseDurationTicks - currentTicks;
      const remainingSeconds = Math.ceil(remainingTicks / 10);
      this.timer = Math.max(0, remainingSeconds);
      return;
    }

    const elapsedSeconds = Math.floor(this.game.elapsedGameSeconds());

    if (this.hasWinner) {
      return;
    }

    const maxTimerValue = this.game.config().gameConfig().maxTimerValue;
    if (maxTimerValue !== null && maxTimerValue !== undefined) {
      this.timer = Math.max(0, maxTimerValue * 60 - elapsedSeconds);
      this.maybeShowOneMinuteWarning();
    } else {
      this.timer = elapsedSeconds;
    }
  }

  // Handing the notice to the heads-up toast layer means that layer owns the
  // dismissal timer, so there's nothing for us to tear down on disconnect or
  // when the game ends.
  private maybeShowOneMinuteWarning(): void {
    if (
      !this.hasWinner &&
      !this.game.inSpawnPhase() &&
      this.timer > 0 &&
      this.timer <= LAST_MINUTE_SECONDS &&
      !this.hasShownOneMinuteWarning
    ) {
      this.hasShownOneMinuteWarning = true;
      showToast(
        translateText("game_timer.one_minute_remaining"),
        "red",
        ONE_MINUTE_WARNING_DURATION_MS,
      );
    }
  }

  private updateParentOffset(): void {
    const offset =
      (this.spawnBarVisible ? 7 : 0) + (this.immunityBarVisible ? 7 : 0);
    const parent = this.parentElement as HTMLElement;
    if (parent) {
      parent.style.marginTop = `${offset}px`;
    }
  }

  private secondsToHms = (d: number): string => {
    const pad = (n: number) => (n < 10 ? `0${n}` : n);

    const h = Math.floor(d / 3600);
    const m = Math.floor((d % 3600) / 60);
    const s = Math.floor((d % 3600) % 60);

    if (h !== 0) {
      return `${pad(h)}:${pad(m)}:${pad(s)}`;
    } else {
      return `${pad(m)}:${pad(s)}`;
    }
  };

  private toggleReplayPanel(): void {
    if (this.quickDialogOpen) return;
    this._isReplayVisible = !this._isReplayVisible;
    this.eventBus.emit(
      new ShowReplayPanelEvent(this._isReplayVisible, this._isSinglePlayer),
    );
  }

  /** Both settings screens share a single pause until the menu closes. */
  get quickDialogOpen(): boolean {
    if (!this.game?.quickPlay) return false;
    return (
      this.showingQuickResult ||
      this.confirmingLeave ||
      document.querySelector<SettingsModal>("settings-modal")?.open === true ||
      document.querySelector<UserSettingModal>("#game-settings")?.isOpen?.() ===
        true
    );
  }

  private setPaused(paused: boolean) {
    this.isPaused = paused;
    this.eventBus.emit(new PauseGameIntentEvent(paused));
  }

  private onPauseButtonClick() {
    if (this.quickDialogOpen) return;
    this.setPaused(!this.isPaused);
    if (this.isPaused) gamePortal.gameplayStop();
    else gamePortal.gameplayStart();
  }

  private async leaveGame(action: "retry" | "exit", fromMenuOrBack = false) {
    if (this.confirmingLeave || (!fromMenuOrBack && this.quickDialogOpen))
      return;
    const retry = action === "retry";
    const needsConfirmation = retry
      ? !this.game.inSpawnPhase()
      : this.game.myPlayer()?.isAlive();
    if (needsConfirmation) {
      this.confirmingLeave = true;
      // showInGameConfirm handles portal notifications, not simulation turns.
      const pauseForDialog = this.game.quickPlay && !this.isPaused;
      if (pauseForDialog) this.setPaused(true);
      let confirmed = false;
      try {
        confirmed = retry
          ? await showInGameConfirm(translateText("quick_play.confirm_retry"), {
              variant: "warning",
              confirmText: translateText("quick_play.retry"),
            })
          : await showInGameConfirm(
              translateText("help_modal.exit_confirmation"),
            );
      } finally {
        this.confirmingLeave = false;
        if (!confirmed && pauseForDialog) this.setPaused(false);
        else if (!confirmed && this.game.quickPlay && this.isPaused) {
          void gamePortal.gameplayStop();
        }
      }
      if (!confirmed || !this.isConnected) return;
    }
    if (retry) {
      restartSolo(this.game.config().gameConfig(), false, this.game.quickPlay);
      return;
    }
    if (this.game?.quickPlay) {
      document.dispatchEvent(
        new CustomEvent("leave-lobby", { bubbles: true, composed: true }),
      );
      return;
    }
    await gamePortal.gameplayStop();
    window.location.href = homeHref();
  }

  private async onNewLobbyButtonClick() {
    if (this.newLobbyRequested) return;
    // Confirm so a stray click next to pause/exit doesn't yank everyone into a
    // new lobby mid-game.
    const isConfirmed = await showInGameConfirm(
      translateText("new_lobby_prompt.confirm"),
      { variant: "warning" },
    );
    if (!isConfirmed) return;
    if (this.newLobbyRequested) return; // clicked again while confirming
    this.newLobbyRequested = true;
    this.requestUpdate();
    try {
      // The worker mints the successor lobby and has the current game
      // broadcast its id, so everyone else gets the NewLobbyPrompt. We (the
      // host) navigate straight to the new host view from the response.
      const lobby = await createNextLobby(this.game.gameID());
      const id = lobby.gameID;
      // ?host routes the creator back into the host view on load.
      window.location.href = `${window.location.origin}${ClientEnv.gamePath(id)}?host`;
    } catch (error) {
      console.error("Failed to create successor lobby", error);
      this.newLobbyRequested = false;
      this.requestUpdate();
      void showInGameAlert(translateText("new_lobby_prompt.failed"));
    }
  }

  private onSettingsButtonClick() {
    if (this.quickDialogOpen) return;
    this.eventBus.emit(
      new ShowSettingsModalEvent(true, this._isSinglePlayer, this.isPaused),
    );
  }

  private onFullscreenButtonClick() {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch((err) => {
        console.warn("Failed to enter fullscreen:", err);
      });
    } else {
      document.exitFullscreen().catch((err) => {
        console.warn("Failed to exit fullscreen:", err);
      });
    }
  }

  render() {
    if (this.game === undefined) return html``;

    const config = this.game.config();
    const gameConfig = config.gameConfig();
    const showRematch = canRestartSolo(gameConfig, config.isReplay());
    // Make room for the leaderboard controls at the other edge on phones while
    // keeping generous touch targets for each icon button.
    const spacing = showRematch
      ? "gap-1.5 px-2.5 sm:gap-3 sm:px-3 max-[360px]:gap-1 max-[360px]:px-2 max-[380px]:text-sm"
      : "gap-2 px-2.5 sm:gap-3 sm:px-3";
    const iconBtnClass =
      "cursor-pointer inline-flex items-center justify-center min-w-[30px] min-h-[30px] -my-1 p-1 rounded active:bg-white/20 sm:min-w-0 sm:min-h-0 sm:my-0 sm:p-0 sm:active:bg-transparent";
    const maxTimerValue = gameConfig.maxTimerValue;
    const isEndTimerActive =
      maxTimerValue !== undefined &&
      maxTimerValue !== null &&
      !this.game.inSpawnPhase() &&
      !this.hasWinner &&
      this.timer > 0;
    const isLastMinute = isEndTimerActive && this.timer <= LAST_MINUTE_SECONDS;
    const shouldFlashTimer =
      isEndTimerActive && this.timer <= FLASH_TIMER_SECONDS;
    const shouldFlashSidebar =
      isEndTimerActive && this.timer <= FLASH_SIDEBAR_SECONDS;

    const timerClass = shouldFlashTimer
      ? "game-end-timer-flash"
      : isLastMinute
        ? "game-end-timer-last-minute"
        : "";

    return html`
      <style>
        @keyframes game-end-timer-text-flash {
          0%,
          100% {
            color: rgb(248 113 113);
          }
          50% {
            color: white;
          }
        }
        @keyframes game-end-timer-sidebar-flash {
          0%,
          100% {
            background-color: rgb(0 0 0 / 0.92);
          }
          50% {
            background-color: rgb(185 28 28 / 0.96);
          }
        }
        .game-end-timer-last-minute {
          color: rgb(248 113 113);
        }
        .game-end-timer-flash {
          animation: game-end-timer-text-flash 1s ease-in-out infinite;
        }
        .game-end-timer-sidebar-flash {
          animation: game-end-timer-sidebar-flash 1s ease-in-out infinite;
        }
        @media (prefers-reduced-motion: reduce) {
          .game-end-timer-flash {
            animation: none;
            color: white;
          }
          .game-end-timer-sidebar-flash {
            animation: none;
            background-color: rgb(185 28 28 / 0.96);
          }
        }
      </style>
      <aside
        class=${`w-fit flex flex-row items-center ${spacing} py-2 bg-gray-800/92 backdrop-blur-sm shadow-xs rounded-bl-lg transition-transform duration-300 ease-out transform text-white ${shouldFlashSidebar ? "game-end-timer-sidebar-flash" : ""} ${
          this._isVisible ? "translate-x-0" : "translate-x-full"
        }`}
        @contextmenu=${(e: Event) => e.preventDefault()}
      >
        <!-- In-game time -->
        <div data-game-timer class=${timerClass}>
          ${this.secondsToHms(this.timer)}
        </div>

        <!-- Buttons -->
        ${this.maybeRenderReplayButtons(showRematch, iconBtnClass)}

        <button
          type="button"
          class=${iconBtnClass}
          title=${translateText("main.settings")}
          @click=${this.onSettingsButtonClick}
        >
          <img
            src=${settingsIcon}
            alt=${this.game.quickPlay ? translateText("main.settings") : "settings"}
            width="20"
            height="20"
          />
        </button>

        ${
          document.fullscreenEnabled && !this.hideFullscreenButton
            ? html`<button
                type="button"
                class=${iconBtnClass}
                title=${translateText(this.isFullscreen ? "fullscreen.exit" : "fullscreen.enter")}
                @click=${this.onFullscreenButtonClick}
              >
                <img
                  src=${this.isFullscreen ? exitFullscreenIcon : fullscreenIcon}
                  alt=${
                    this.isFullscreen
                      ? translateText("fullscreen.exit")
                      : translateText("fullscreen.enter")
                  }
                  width="20"
                  height="20"
                />
              </button>`
            : ""
        }

        <button
          type="button"
          class=${iconBtnClass}
          title=${translateText("win_modal.exit")}
          @click=${() => this.leaveGame("exit")}
        >
          <img
            src=${exitIcon}
            alt=${this.game.quickPlay ? translateText("win_modal.exit") : "exit"}
            width="20"
            height="20"
          />
        </button>
      </aside>
      <doomsday-clock-panel
        .game=${this.game}
        .hasWinner=${this.hasWinner}
        .refreshKey=${this.timer}
      ></doomsday-clock-panel>
      <overtime-panel
        .game=${this.game}
        .hasWinner=${this.hasWinner}
        .refreshKey=${this.timer}
      ></overtime-panel>
    `;
  }

  maybeRenderReplayButtons(showRematch: boolean, iconBtnClass: string) {
    const isReplayOrSingleplayer =
      this._isSinglePlayer || this.game?.config()?.isReplay();
    const showPauseButton =
      isReplayOrSingleplayer ||
      (this.isLobbyCreator && !this.game.config().listed);
    // The host of a private lobby can start a fresh lobby at any time, without
    // waiting to die or for the game to end.
    const showNewLobbyButton = this.isLobbyCreator && this.isPrivateLobby;

    return html`
      ${
        isReplayOrSingleplayer
          ? html`
              <button
                type="button"
                class=${iconBtnClass}
                title=${translateText("replay_panel.game_speed")}
                @click=${this.toggleReplayPanel}
              >
                <img
                  src=${FastForwardIconSolid}
                  alt=${this.game.quickPlay ? translateText("replay_panel.game_speed") : "replay"}
                  width="20"
                  height="20"
                />
              </button>
            `
          : ""
      }
      ${
        showPauseButton
          ? html`
              <button
                type="button"
                class=${iconBtnClass}
                title=${translateText(this.isPaused ? "quick_play.resume" : "quick_play.pause")}
                @click=${this.onPauseButtonClick}
              >
                <img
                  src=${this.isPaused ? playIcon : pauseIcon}
                  alt=${this.game.quickPlay ? translateText(this.isPaused ? "quick_play.resume" : "quick_play.pause") : "play/pause"}
                  width="20"
                  height="20"
                />
              </button>
            `
          : ""
      }
      ${
        showRematch
          ? html`
              <button
                type="button"
                class=${iconBtnClass}
                title=${translateText("quick_play.retry")}
                @click=${() => this.leaveGame("retry")}
              >
                <img
                  src=${newLobbyIcon}
                  alt=${translateText("quick_play.retry")}
                  width="20"
                  height="20"
                />
              </button>
            `
          : ""
      }
      ${
        showNewLobbyButton
          ? html`
              <div
                class="cursor-pointer ${
                  this.newLobbyRequested ? "opacity-50 pointer-events-none" : ""
                }"
                @click=${this.onNewLobbyButtonClick}
                title=${translateText("win_modal.new_lobby")}
              >
                <img
                  src=${newLobbyIcon}
                  alt=${translateText("win_modal.new_lobby")}
                  width="20"
                  height="20"
                />
              </div>
            `
          : ""
      }
    `;
  }
}
