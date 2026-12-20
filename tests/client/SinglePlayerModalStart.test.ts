import {
  Difficulty,
  GameMapSize,
  GameMapType,
  GameMode,
  GameType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getPlayerCosmetics } from "../../src/client/Cosmetics";
import { GameStartingModal } from "../../src/client/GameStartingModal";
import type { JoinLobbyEvent } from "../../src/client/Main";
import { nextSoloConfig } from "../../src/client/SoloRematch";
import { UserSettings } from "../../src/client/UserSettings";
import { quickOpponentCount } from "../../src/client/utilities/GameConfigHelpers";

vi.mock("../../src/client/Cosmetics", () => ({
  getPlayerCosmetics: vi.fn(async () => ({})),
  prewarmCosmetics: vi.fn(async () => {}),
}));

vi.mock("../../src/client/CrazyGamesSDK", () => ({
  crazyGamesSDK: {
    isOnCrazyGames: vi.fn(() => false),
  },
}));

const getMapData = vi.hoisted(() =>
  vi.fn(() => ({ manifest: async () => ({ nations: Array(72) }) })),
);
vi.mock("../../src/client/TerrainMapFileLoader", () => ({
  terrainMapFileLoader: { getMapData },
}));

// Side-effect import so the custom element registers (a type-only import
// would be elided and createElement would return an inert element).
import "../../src/client/SinglePlayerModal";

function createModal() {
  const modal = document.createElement("single-player-modal") as any;
  const events: JoinLobbyEvent[] = [];
  modal.addEventListener("join-lobby", (e: CustomEvent<JoinLobbyEvent>) =>
    events.push(e.detail),
  );
  return { modal, events };
}

describe("SinglePlayerModal start", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("carries the selected team count and validated disabled units into the join-lobby config", async () => {
    const { modal, events } = createModal();

    // Selection arrives via the game-config-settings child event.
    modal.handleConfigTeamCountSelected(
      new CustomEvent("team-count-selected", { detail: { count: 4 } }),
    );
    // One real unit and one junk entry: the start path must keep only
    // values that are actual UnitTypes.
    modal.disabledUnits = [UnitType.Warship, "Bogus"];

    await modal.startGame();

    expect(events).toHaveLength(1);
    expect(events[0].source).toBe("singleplayer");
    const config = events[0].gameStartInfo!.config;
    expect(config.playerTeams).toBe(4);
    expect(config.disabledUnits).toEqual([UnitType.Warship]);
  });

  it.each([GameMapType.Asia, GameMapType.China, GameMapType.Iceland])(
    "starts a land-only untimed %s match from a clean preset",
    async (map) => {
      const { modal, events } = createModal();
      const tutorial = vi.spyOn(UserSettings.prototype, "setTutorialDismissed");
      modal.selectedDifficulty = Difficulty.Hard;
      modal.randomSpawn = true;
      modal.infiniteGold = true;
      modal.disabledUnits = [UnitType.Warship];
      modal.maxTimer = true;
      modal.maxTimerValue = undefined;

      await modal.startQuickGame(map);

      expect(getMapData).not.toHaveBeenCalled();
      expect(tutorial).not.toHaveBeenCalled();
      expect(events).toHaveLength(1);
      expect(events[0].source).toBe("singleplayer");
      expect(events[0].quickPlay).toBe(true);
      expect(events[0].gameStartInfo!.config).toEqual({
        gameType: GameType.Singleplayer,
        gameMode: GameMode.FFA,
        playerTeams: 2,
        gameMap: map,
        gameMapSize: GameMapSize.Normal,
        maxTimerValue: undefined,
        difficulty: Difficulty.Medium,
        bots: 0,
        nations: quickOpponentCount(map),
        randomSpawn: false,
        infiniteGold: false,
        infiniteTroops: false,
        instantBuild: false,
        donateGold: false,
        donateTroops: false,
        disabledUnits: Object.values(UnitType),
        customAllianceDuration: 0,
      });
      expect(modal.selectedDifficulty).toBe(Difficulty.Hard);
      expect(modal.randomSpawn).toBe(true);
      expect(modal.disabledUnits).toEqual([UnitType.Warship]);
      expect(modal.maxTimerValue).toBeUndefined();
    },
  );

  it.each(["default", 16] as const)(
    "keeps %s opponents distinct across repeated quick rematches at the same starting count",
    async (choice) => {
      const { modal, events } = createModal();
      const map = GameMapType.YellowSea;
      await modal.startQuickGame(map, choice, Difficulty.Impossible);
      const initial = events[0].gameStartInfo!.config;
      expect(initial).toMatchObject({
        gameMap: map,
        difficulty: Difficulty.Impossible,
        nations: 16,
        bots: 0,
      });
      const retry = nextSoloConfig(initial, false, true);
      await modal.startRematch(structuredClone(retry), true);
      const same = events[1].gameStartInfo!.config;
      expect(same).toEqual(initial);

      vi.spyOn(Math, "random").mockReturnValue(0);
      const other = nextSoloConfig(same, true, true);
      expect(other.gameMap).toBe(GameMapType.Asia);
      await modal.startRematch(structuredClone(other), true);
      const changed = events[2].gameStartInfo!.config;
      expect(changed).toEqual({
        ...initial,
        gameMap: GameMapType.Asia,
        nations:
          choice === "default" ? quickOpponentCount(GameMapType.Asia) : choice,
      });
      expect(initial.nations).toBe(16);
    },
  );

  it("turns a previously timed bookmark into an untimed land match, and never overwrites ordinary solo settings", async () => {
    const { modal, events } = createModal();
    const previous = {
      ...modal.gameConfig(),
      gameMap: GameMapType.Europe,
      gameMapSize: GameMapSize.Compact,
      maxTimerValue: 10,
      bots: 100,
    };
    await modal.startRematch(previous, true);
    expect(events[0].quickPlay).toBe(true);
    const config = events[0].gameStartInfo!.config;
    expect(config).toMatchObject({
      gameMap: GameMapType.EuropeClassic,
      gameMapSize: GameMapSize.Normal,
      bots: 0,
      nations: quickOpponentCount(GameMapType.EuropeClassic),
      disabledUnits: Object.values(UnitType),
      customAllianceDuration: 0,
    });
    expect(config.maxTimerValue).toBeUndefined();
    expect(previous.maxTimerValue).toBe(10);
    expect(previous.gameMapSize).toBe(GameMapSize.Compact);
    modal.open();
    modal.handleMaxTimerToggle(true, 7);
    await modal.startGame();
    expect(events[1].quickPlay).toBeUndefined();
    expect(events[1].gameStartInfo!.config).toMatchObject({
      gameMap: GameMapType.World,
      gameMapSize: GameMapSize.Normal,
      maxTimerValue: 7,
      nations: "default",
      bots: 400,
      disabledUnits: [],
    });
  });

  it("does not start invalid maps or a private room as a quick match", async () => {
    const { modal, events } = createModal();
    await modal.startQuickGame("unknown");
    await modal.startRematch(
      { ...modal.gameConfig(), gameType: GameType.Private },
      true,
    );
    expect(events).toHaveLength(0);
    expect(getPlayerCosmetics).not.toHaveBeenCalled();
  });

  it("rematches the exact rules with a fresh identity and no saved state", async () => {
    const { modal, events } = createModal();
    modal.selectedMap = GameMapType.Africa;
    modal.gameMode = GameMode.Team;
    modal.disabledUnits = [UnitType.Warship];
    modal.customAlliances = true;
    modal.customAllianceMinutes = 0;
    modal.overtime = true;
    modal.overtimeStartMinutes = 45;
    await modal.startGame();
    const previous = events[0].gameStartInfo!;
    const input = {
      whenSeeded: async () => {},
      resolvedName: () => ({ name: "CurrentPlayer", verified: true }),
      getClanTag: () => "NOW",
    };
    vi.spyOn(document, "querySelector").mockImplementation((selector) =>
      selector === "username-input" ? (input as unknown as Element) : null,
    );
    vi.mocked(getPlayerCosmetics).mockResolvedValueOnce({ verified: true });
    await modal.startRematch(previous.config);
    expect(events).toHaveLength(2);
    expect(events[1]).not.toHaveProperty("snapshot");
    expect(events[1]).not.toHaveProperty("gameRecord");
    const current = events[1].gameStartInfo!;
    expect(current.config).toStrictEqual(previous.config);
    expect(current.config.disabledUnits).not.toBe(
      previous.config.disabledUnits,
    );
    expect(current.gameID).toBe(events[1].gameID);
    expect(current.gameID).not.toBe(previous.gameID);
    expect(current.players[0].clientID).not.toBe(previous.players[0].clientID);
    expect(current.players[0]).toMatchObject({
      username: "CurrentPlayer",
      clanTag: "NOW",
      cosmetics: { verified: true },
    });
  });

  it("retires an inline quick start without closing the modal or cancelling its retry", async () => {
    const { modal, events } = createModal();
    const close = vi.spyOn(modal, "close");
    document.documentElement.setAttribute("data-territory", "");
    try {
      const abandoned = modal.startQuickGame(GameMapType.Asia);
      modal.cancelPendingStart();
      expect(modal.starting).toBe(false);
      const retry = modal.startQuickGame(GameMapType.China);
      await Promise.all([abandoned, retry]);
      expect(close).not.toHaveBeenCalled();
      expect(events).toHaveLength(1);
      expect(events[0].gameStartInfo!.config.gameMap).toBe(GameMapType.China);
    } finally {
      document.documentElement.removeAttribute("data-territory");
    }
  });

  it("shares loading, duplicate prevention and cancellation across all start paths", async () => {
    const { modal, events } = createModal();
    const overlay = new GameStartingModal();
    vi.spyOn(document, "querySelector").mockImplementation((selector) =>
      selector === "game-starting-modal" ? overlay : null,
    );
    const config = modal.gameConfig();
    let release!: () => void;
    vi.mocked(getPlayerCosmetics).mockReturnValueOnce(
      new Promise((resolve) => {
        release = () => resolve({});
      }),
    );
    const quick = modal.startQuickGame(GameMapType.Asia);
    expect(overlay.isVisible).toBe(true);
    expect(modal.starting).toBe(true);
    await modal.startRematch(config);
    await modal.startGame();
    await modal.startTutorial();
    expect(getPlayerCosmetics).toHaveBeenCalledTimes(1);
    modal.close();
    expect(overlay.isVisible).toBe(false);
    const rematch = modal.startRematch(config);
    await modal.startQuickGame(GameMapType.China);
    await rematch;
    release();
    await quick;
    expect(events).toHaveLength(1);
    expect(events[0].gameStartInfo!.config).toEqual(config);
    expect(modal.starting).toBe(false);
    expect(overlay.isVisible).toBe(true);
  });
});
