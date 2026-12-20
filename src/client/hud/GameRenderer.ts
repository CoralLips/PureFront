import { EventBus } from "@openfront/shared/EventBus";
import { Controller } from "../Controller";
import { AmbienceController } from "../controllers/AmbienceController";
import { AttackingTroopsController } from "../controllers/AttackingTroopsController";
import { BuildPreviewController } from "../controllers/BuildPreviewController";
import { HoverHighlightController } from "../controllers/HoverHighlightController";
import { LiveStatsController } from "../controllers/LiveStatsController";
import { MapLayerController } from "../controllers/MapLayerController";
import { SoundEffectController } from "../controllers/SoundEffectController";
import { StructureHighlightController } from "../controllers/StructureHighlightController";
import { ViewModeController } from "../controllers/ViewModeController";
import { WarshipSelectionController } from "../controllers/WarshipSelectionController";
import { GameStartingModal } from "../GameStartingModal";
import { migrateLegacyGraphicsSettings } from "../GraphicsPresets";
import { MapRenderer } from "../render/gl";
import { TransformHandler } from "../TransformHandler";
import { UIState } from "../UIState";
// The homepage loads it on demand, but the in-game instance (#game-settings)
// is set up below, so it has to be defined by the time a game renders.
import "../UserSettingModal";
import type { UserSettingModal } from "../UserSettingModal";
import { UserSettings } from "../UserSettings";
import { GameView } from "../view";
import { FrameProfiler } from "./FrameProfiler";
import { ActionableEvents } from "./layers/ActionableEvents";
import { AlertFrame } from "./layers/AlertFrame";
import { AttacksDisplay } from "./layers/AttacksDisplay";
import { BuildMenu } from "./layers/BuildMenu";
import { ChatDisplay } from "./layers/ChatDisplay";
import { ChatModal } from "./layers/ChatModal";
import { ControlPanel } from "./layers/ControlPanel";
import { EmojiTable } from "./layers/EmojiTable";
import { EventsDisplay } from "./layers/EventsDisplay";
import { GameLeftSidebar } from "./layers/GameLeftSidebar";
import { GameRightSidebar } from "./layers/GameRightSidebar";
import { HeadsUpMessage } from "./layers/HeadsUpMessage";
import { ImmunityTimer } from "./layers/ImmunityTimer";
import { MainRadialMenu } from "./layers/MainRadialMenu";
import { MultiTabModal } from "./layers/MultiTabModal";
import { NewLobbyPrompt } from "./layers/NewLobbyPrompt";
import { PerformanceOverlay } from "./layers/PerformanceOverlay";
import { PlayerInfoOverlay } from "./layers/PlayerInfoOverlay";
import { PlayerPanel } from "./layers/PlayerPanel";
import { ReplayPanel } from "./layers/ReplayPanel";
import { SettingsModal } from "./layers/SettingsModal";
import { SpawnTimer } from "./layers/SpawnTimer";
import { TutorialPanel } from "./layers/TutorialPanel";
import { UnitDisplay } from "./layers/UnitDisplay";
import { WinModal } from "./layers/WinModal";
import { QuickOpponentHover } from "./QuickOpponentHover";
import { QuickPlayTacticalOverlayController } from "./QuickTacticalVisuals";
import { loadAllSprites } from "./SpriteLoader";

export function createRenderer(
  ...args: Parameters<typeof mountRenderer>
): GameRenderer {
  try {
    return mountRenderer(...args);
  } catch (error) {
    // The runner has no renderer to destroy if mounting fails midway.
    resetInGameHudElements();
    throw error;
  }
}

function mountRenderer(
  inputEl: HTMLElement,
  game: GameView,
  eventBus: EventBus,
  playerRole: string | null,
  view: MapRenderer,
  mapLayerController?: MapLayerController,
): GameRenderer {
  const transformHandler = new TransformHandler(game, eventBus, inputEl);
  const userSettings = new UserSettings();

  const uiState: UIState = {
    attackRatio: 20,
    ghostStructure: null,
    rocketDirectionUp: true,
    upgradeMultiplier: 1,
  };

  //hide when the game renders
  const startingModal = document.querySelector(
    "game-starting-modal",
  ) as GameStartingModal;
  startingModal.hide();

  // TODO maybe append this to document instead of querying for them?
  const emojiTable = document.querySelector("emoji-table") as EmojiTable;
  if (!emojiTable || !(emojiTable instanceof EmojiTable)) {
    console.error("EmojiTable element not found in the DOM");
  }
  emojiTable.transformHandler = transformHandler;
  emojiTable.game = game;
  if (!game.quickPlay) emojiTable.initEventBus(eventBus);

  const buildMenu = document.querySelector("build-menu") as BuildMenu;
  if (!buildMenu || !(buildMenu instanceof BuildMenu)) {
    console.error("BuildMenu element not found in the DOM");
  }
  buildMenu.game = game;
  buildMenu.eventBus = eventBus;
  buildMenu.uiState = uiState;
  buildMenu.transformHandler = transformHandler;

  const gameLeftSidebar = document.querySelector(
    "game-left-sidebar",
  ) as GameLeftSidebar;
  if (!gameLeftSidebar || !(gameLeftSidebar instanceof GameLeftSidebar)) {
    console.error("GameLeftSidebar element not found in the DOM");
  }
  gameLeftSidebar.game = game;
  gameLeftSidebar.eventBus = eventBus;

  const controlPanel = document.querySelector("control-panel") as ControlPanel;
  if (!(controlPanel instanceof ControlPanel)) {
    console.error("ControlPanel element not found in the DOM");
  }
  controlPanel.eventBus = eventBus;
  controlPanel.uiState = uiState;
  controlPanel.game = game;

  const eventsDisplay = document.querySelector(
    "events-display",
  ) as EventsDisplay;
  if (!(eventsDisplay instanceof EventsDisplay)) {
    console.error("events display not found");
  }
  eventsDisplay.eventBus = eventBus;
  eventsDisplay.game = game;
  eventsDisplay.uiState = uiState;

  const actionableEvents = document.querySelector(
    "actionable-events",
  ) as ActionableEvents;
  if (!(actionableEvents instanceof ActionableEvents)) {
    console.error("actionable events not found");
  }
  actionableEvents.eventBus = eventBus;
  actionableEvents.game = game;
  actionableEvents.uiState = uiState;

  const attacksDisplay = document.querySelector(
    "attacks-display",
  ) as AttacksDisplay;
  if (!(attacksDisplay instanceof AttacksDisplay)) {
    console.error("attacks display not found");
  }
  attacksDisplay.eventBus = eventBus;
  attacksDisplay.game = game;
  attacksDisplay.uiState = uiState;

  const chatDisplay = document.querySelector("chat-display") as ChatDisplay;
  if (!(chatDisplay instanceof ChatDisplay)) {
    console.error("chat display not found");
  }
  chatDisplay.eventBus = eventBus;
  chatDisplay.game = game;

  const playerInfo = document.querySelector(
    "player-info-overlay",
  ) as PlayerInfoOverlay;
  if (!(playerInfo instanceof PlayerInfoOverlay)) {
    console.error("player info overlay not found");
  }
  playerInfo.eventBus = eventBus;
  playerInfo.transform = transformHandler;
  playerInfo.game = game;

  const winModal = document.querySelector("win-modal") as WinModal;
  if (!(winModal instanceof WinModal)) {
    console.error("win modal not found");
  }
  winModal.eventBus = eventBus;
  winModal.game = game;

  const newLobbyPrompt = document.querySelector(
    "new-lobby-prompt",
  ) as NewLobbyPrompt;
  if (!(newLobbyPrompt instanceof NewLobbyPrompt)) {
    console.error("new lobby prompt not found");
  }
  newLobbyPrompt.eventBus = eventBus;
  newLobbyPrompt.game = game;

  const replayPanel = document.querySelector("replay-panel") as ReplayPanel;
  if (!(replayPanel instanceof ReplayPanel)) {
    console.error("replay panel not found");
  }
  replayPanel.eventBus = eventBus;
  replayPanel.game = game;

  const gameRightSidebar = document.querySelector(
    "game-right-sidebar",
  ) as GameRightSidebar;
  if (!(gameRightSidebar instanceof GameRightSidebar)) {
    console.error("Game Right bar not found");
  }
  gameRightSidebar.game = game;
  gameRightSidebar.eventBus = eventBus;
  uiState.quickDialogOpen = () => gameRightSidebar.quickDialogOpen;

  const settingsModal = document.querySelector(
    "settings-modal",
  ) as SettingsModal;
  if (!(settingsModal instanceof SettingsModal)) {
    console.error("settings modal not found");
  }
  settingsModal.eventBus = eventBus;
  settingsModal.gameConfig = game.config().gameConfig();
  settingsModal.mapNationCount = game.mapNationCount();
  settingsModal.game = game;

  // The in-game settings instance needs the bus so the Audio sliders reach
  // SoundManager, which caches its volumes at construction, and UIState so the
  // attack ratio slider shows the session value the HUD slider may have set.
  // It also owns the advanced graphics options now, so it takes this game's
  // map layers and the two renderer callbacks they apply through — the rest of
  // those options reach the renderer through the settings-changed event
  // ClientGameRunner listens for.
  const gameSettingsModal = document.getElementById(
    "game-settings",
  ) as UserSettingModal | null;
  if (gameSettingsModal === null) {
    console.warn("In-game settings modal (#game-settings) not found");
  } else {
    gameSettingsModal.uiState = uiState;
    gameSettingsModal.mapLayers = game.layers();
    gameSettingsModal.onLayerVisibilityChange = (layerId, visible) => {
      view.setLayerVisible(layerId, visible);
    };
    gameSettingsModal.onLayerAlphaChange = (layerId, alpha) => {
      view.setLayerAlpha(layerId, alpha);
    };
  }

  // Ran from the graphics modal's init() before that modal was folded into the
  // settings modal's Graphics tab. Still game start, so a player who tuned
  // their graphics before presets existed keeps that snapshot whether or not
  // they ever open settings.
  migrateLegacyGraphicsSettings(userSettings);

  const unitDisplay = document.querySelector("unit-display") as UnitDisplay;
  if (!(unitDisplay instanceof UnitDisplay)) {
    console.error("unit display not found");
  }
  unitDisplay.game = game;
  unitDisplay.eventBus = eventBus;
  unitDisplay.uiState = uiState;

  const playerPanel = document.querySelector("player-panel") as PlayerPanel;
  if (!(playerPanel instanceof PlayerPanel)) {
    console.error("player panel not found");
  }
  playerPanel.g = game;
  if (!game.quickPlay) playerPanel.initEventBus(eventBus);
  playerPanel.emojiTable = emojiTable;
  playerPanel.uiState = uiState;

  playerPanel.setRole(playerRole);

  const chatModal = document.querySelector("chat-modal") as ChatModal;
  if (!(chatModal instanceof ChatModal)) {
    console.error("chat modal not found");
  }
  chatModal.g = game;
  chatModal.transformHandler = transformHandler;
  if (!game.quickPlay) chatModal.initEventBus(eventBus);

  const multiTabModal = document.querySelector(
    "multi-tab-modal",
  ) as MultiTabModal;
  if (!(multiTabModal instanceof MultiTabModal)) {
    console.error("multi-tab modal not found");
  }
  multiTabModal.game = game;

  const headsUpMessage = document.querySelector(
    "heads-up-message",
  ) as HeadsUpMessage;
  if (!(headsUpMessage instanceof HeadsUpMessage)) {
    console.error("heads-up message not found");
  }
  headsUpMessage.game = game;

  const performanceOverlay = document.querySelector(
    "performance-overlay",
  ) as PerformanceOverlay;
  if (!(performanceOverlay instanceof PerformanceOverlay)) {
    console.error("performance overlay not found");
  }
  performanceOverlay.eventBus = eventBus;
  performanceOverlay.userSettings = userSettings;

  const alertFrame = document.querySelector("alert-frame") as AlertFrame;
  if (!(alertFrame instanceof AlertFrame)) {
    console.error("alert frame not found");
  }
  alertFrame.game = game;

  const spawnTimer = document.querySelector("spawn-timer") as SpawnTimer;
  if (!(spawnTimer instanceof SpawnTimer)) {
    console.error("spawn timer not found");
  }
  spawnTimer.game = game;
  spawnTimer.eventBus = eventBus;
  spawnTimer.transformHandler = transformHandler;

  const immunityTimer = document.querySelector(
    "immunity-timer",
  ) as ImmunityTimer;
  if (!(immunityTimer instanceof ImmunityTimer)) {
    console.error("immunity timer not found");
  }
  immunityTimer.game = game;
  immunityTimer.eventBus = eventBus;

  const tutorialPanel = document.querySelector(
    "tutorial-panel",
  ) as TutorialPanel;
  if (!(tutorialPanel instanceof TutorialPanel)) {
    console.error("tutorial panel not found");
  }
  tutorialPanel.game = game;
  tutorialPanel.eventBus = eventBus;
  tutorialPanel.userSettings = userSettings;
  tutorialPanel.uiState = uiState;

  const quickTacticalOverlay = game.quickPlay
    ? new QuickPlayTacticalOverlayController(game, eventBus, transformHandler)
    : undefined;
  const opponentHover = game.quickPlay
    ? new QuickOpponentHover(inputEl, game, transformHandler, uiState)
    : undefined;

  const layers: Controller[] = [
    ...(quickTacticalOverlay ? [quickTacticalOverlay] : []),
    ...(game.quickPlay
      ? []
      : [
          new WarshipSelectionController(
            game,
            eventBus,
            transformHandler,
            view,
          ),
          new BuildPreviewController(
            game,
            eventBus,
            uiState,
            transformHandler,
            view,
            userSettings,
          ),
        ]),
    new HoverHighlightController(game, eventBus, transformHandler, view),
    new LiveStatsController(game, eventBus),
    ...(!game.quickPlay
      ? [new StructureHighlightController(eventBus, view)]
      : []),
    new ViewModeController(eventBus, view),
    new AttackingTroopsController(game, eventBus, userSettings, view),
    new SoundEffectController(game, eventBus),
    ...(game.quickPlay
      ? []
      : [new AmbienceController(game, eventBus, transformHandler)]),
    ...(mapLayerController ? [mapLayerController] : []),
    eventsDisplay,
    ...(game.quickPlay ? [] : [actionableEvents]),
    attacksDisplay,
    ...(game.quickPlay
      ? []
      : [
          chatDisplay,
          buildMenu,
          new MainRadialMenu(
            eventBus,
            game,
            transformHandler,
            emojiTable as EmojiTable,
            buildMenu,
            uiState,
            playerPanel,
          ),
        ]),
    spawnTimer,
    immunityTimer,
    gameLeftSidebar,
    ...(game.quickPlay ? [] : [unitDisplay]),
    gameRightSidebar,
    controlPanel,
    opponentHover ?? playerInfo,
    winModal,
    newLobbyPrompt,
    replayPanel,
    settingsModal,
    ...(game.quickPlay ? [] : [playerPanel]),
    headsUpMessage,
    multiTabModal,
    tutorialPanel,
    alertFrame,
    performanceOverlay,
  ];

  return new GameRenderer(
    transformHandler,
    uiState,
    layers,
    performanceOverlay,
    quickTacticalOverlay,
    opponentHover,
  );
}

const IN_GAME_HUD_TAGS = [
  "attacks-display",
  "tutorial-panel",
  "control-panel",
  "unit-display",
  "chat-display",
  "events-display",
  "actionable-events",
  "emoji-table",
  "build-menu",
  "win-modal",
  "new-lobby-prompt",
  "game-right-sidebar",
  "replay-panel",
  "settings-modal",
  "player-panel",
  "spawn-timer",
  "immunity-timer",
  "alert-frame",
  "chat-modal",
  "multi-tab-modal",
  "game-left-sidebar",
  "performance-overlay",
  "player-info-overlay",
  "heads-up-message",
] as const;

function resetInGameHudElements(): void {
  if (typeof document === "undefined") return;
  const gameSettings =
    document.querySelector<UserSettingModal>("#game-settings");
  if (gameSettings) {
    gameSettings.close();
    // This dialog survives HUD replacement. Drop its references to the
    // departing sidebar, map and WebGL view even if no new match starts.
    gameSettings.uiState = undefined;
    gameSettings.mapLayers = [];
    gameSettings.onLayerVisibilityChange = null;
    gameSettings.onLayerAlphaChange = null;
  }
  for (const tag of IN_GAME_HUD_TAGS) {
    const el = document.querySelector(tag);
    if (!el || !el.parentElement) continue;
    if (tag === "game-right-sidebar") {
      el.parentElement.style.marginTop = "";
    }
    el.replaceWith(el.cloneNode(false));
  }
}

export class GameRenderer {
  private layerTickState = new Map<Controller, { lastTickAtMs: number }>();
  private readonly onResize = () => {
    this.transformHandler.updateCanvasBoundingRect();
  };

  constructor(
    public transformHandler: TransformHandler,
    public uiState: UIState,
    private layers: Controller[],
    private performanceOverlay: PerformanceOverlay,
    public readonly quickTacticalOverlay?: QuickPlayTacticalOverlayController,
    private readonly opponentHover?: QuickOpponentHover,
  ) {}

  destroy() {
    window.removeEventListener("resize", this.onResize);
    this.quickTacticalOverlay?.destroy();
    this.opponentHover?.destroy();
    resetInGameHudElements();
  }

  initialize() {
    loadAllSprites().catch((err) =>
      console.warn("Failed to preload sprites:", err),
    );

    this.layers.forEach((l) => l.init?.());

    window.addEventListener("resize", this.onResize);

    //show whole map on startup
    this.transformHandler.centerAll(0.9);
  }

  tick() {
    const nowMs = performance.now();
    const shouldProfileTick = FrameProfiler.isEnabled();

    const tickLayerDurations: Record<string, number> = {};

    for (const layer of this.layers) {
      if (!layer.tick) {
        continue;
      }

      const state = this.layerTickState.get(layer) ?? {
        lastTickAtMs: -Infinity,
      };

      const intervalMs = layer.getTickIntervalMs?.() ?? 0;
      if (intervalMs > 0 && nowMs - state.lastTickAtMs < intervalMs) {
        this.layerTickState.set(layer, state);
        continue;
      }

      state.lastTickAtMs = nowMs;
      this.layerTickState.set(layer, state);

      const tickStart = shouldProfileTick ? performance.now() : 0;
      layer.tick();
      if (shouldProfileTick && tickStart !== 0) {
        const duration = performance.now() - tickStart;
        const label = layer.constructor?.name ?? "UnknownLayer";
        tickLayerDurations[label] = (tickLayerDurations[label] ?? 0) + duration;
      }
    }

    if (shouldProfileTick) {
      this.performanceOverlay.updateTickLayerMetrics(tickLayerDurations);
    }
  }
}
