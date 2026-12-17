import {
  GameMode,
  GameType,
  RankedType,
} from "@openfront/engine-api/game/GameTypes";
import { GameUpdateType } from "@openfront/engine-api/game/GameUpdates";
import { EventBus } from "@openfront/shared/EventBus";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchCosmetics } from "../../../../src/client/Cosmetics";
import "../../../../src/client/hud/layers/WinModal";
import type { WinModal } from "../../../../src/client/hud/layers/WinModal";
import { QuickResultVisibilityEvent } from "../../../../src/client/LobbyEvents";
import { restartSolo } from "../../../../src/client/SoloRematch";
import { SendWinnerEvent } from "../../../../src/client/Transport";
import type { GameView } from "../../../../src/client/view";

vi.mock("../../../../src/client/Utils", () => ({
  translateText: vi.fn((key: string) => key),
  getTranslatedPlayerTeamLabel: vi.fn(
    (team: string | null) => (team === "Red" ? "Rood" : (team ?? "")), // "Rood" is Dutch for "Red"
  ),
  getGamesPlayed: vi.fn(() => 10),
  getMapName: () => "Europe",
  formatPercentage: (land: number) => `${land * 100}%`,
  renderDuration: (seconds: number) => `${seconds}s`,
  isInIframe: vi.fn(() => false),
  homeHref: vi.fn(() => "/"),
  TUTORIAL_VIDEO_URL: "https://example.com/tutorial",
}));

vi.mock("../../../../src/client/Api", () => ({
  getUserMe: vi.fn(async () => null),
}));

vi.mock("../../../../src/client/ProgressionAccount", () => ({
  resolveXpAccount: async () => ({ kind: "unknown" }),
}));

vi.mock(import("../../../../src/client/SoloRematch"), async (original) => ({
  ...(await original()),
  restartSolo: vi.fn(),
}));

vi.mock("../../../../src/client/Cosmetics", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../../src/client/Cosmetics")
  >()),
  fetchCosmetics: vi.fn(async () => null),
  resolveCosmetics: vi.fn(() => []),
}));

vi.mock("../../../../src/client/GamePortal", () => ({
  gamePortal: {
    happytime: vi.fn(),
    gameplayStop: vi.fn(),
    gameplayStart: vi.fn(),
    // Read by the win modal's <steam-wishlist> and <profile-share>.
    name: () => null,
  },
}));

import { gamePortal } from "../../../../src/client/GamePortal";
import {
  getTranslatedPlayerTeamLabel,
  translateText,
} from "../../../../src/client/Utils";

type Winner = ["team", string] | ["player", string] | undefined;

function makeGame(opts: {
  winner: Winner | null;
  gameType?: GameType;
  quickPlay?: boolean;
  replay?: boolean;
  rankedType?: RankedType;
  alive?: boolean;
  myTeam?: string;
  myClientID?: string;
  winnerPlayer?: {
    isPlayer: () => boolean;
    clientID: () => string | null;
    displayName: () => string;
  };
}): GameView {
  const winUpdate = { winner: opts.winner, allPlayersStats: {} };
  return {
    quickPlay: opts.quickPlay ?? false,
    myPlayer: () => ({
      isAlive: () => opts.alive ?? true,
      hasSpawned: () => true,
      team: () => opts.myTeam ?? null,
      clientID: () => opts.myClientID ?? null,
    }),
    inSpawnPhase: () => false,
    ticks: () => 6000,
    updatesSinceLastTick: () =>
      opts.winner === null ? {} : { [GameUpdateType.Win]: [winUpdate] },
    playerByClientID: () => opts.winnerPlayer,
    config: () => ({
      gameConfig: () => ({
        gameType: opts.gameType ?? GameType.Public,
        rankedType: opts.rankedType,
      }),
      isReplay: () => opts.replay ?? false,
    }),
    resumedFromSave: () => false,
  } as unknown as GameView;
}

describe("WinModal tick win handling", () => {
  let modal: WinModal | undefined;

  function setup(game: GameView) {
    const eventBus = new EventBus();
    const winnerEvents: SendWinnerEvent[] = [];
    eventBus.on(SendWinnerEvent, (e) => winnerEvents.push(e));
    modal = document.createElement("win-modal") as WinModal;
    modal.game = game;
    modal.eventBus = eventBus;
    return winnerEvents;
  }

  afterEach(() => {
    modal?.remove();
    modal = undefined;
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("emits the winner and celebrates when my team wins", async () => {
    const events = setup(
      makeGame({ winner: ["team", "Blue"], myTeam: "Blue" }),
    );
    modal!.tick();

    expect(events).toHaveLength(1);
    expect(events[0].winner).toEqual(["team", "Blue"]);
    expect(gamePortal.happytime).toHaveBeenCalled();
    await vi.waitFor(() => expect(modal!.isVisible).toBe(true));
  });

  it("emits the (translated) winner without celebrating when another team wins", async () => {
    const events = setup(makeGame({ winner: ["team", "Red"], myTeam: "Blue" }));
    modal!.tick();

    expect(events).toHaveLength(1);
    expect(events[0].winner).toEqual(["team", "Red"]);
    expect(gamePortal.happytime).not.toHaveBeenCalled();
    expect(getTranslatedPlayerTeamLabel).toHaveBeenCalledWith("Red");
    expect(translateText).toHaveBeenCalledWith("win_modal.other_team", {
      team: "Rood",
    });
    await vi.waitFor(() => expect(modal!.isVisible).toBe(true));
  });

  it("emits a player winner resolved through playerByClientID", async () => {
    const events = setup(
      makeGame({
        winner: ["player", "winner-client"],
        myClientID: "my-client",
        winnerPlayer: {
          isPlayer: () => true,
          clientID: () => "winner-client",
          displayName: () => "Bob",
        },
      }),
    );
    modal!.tick();

    expect(events).toHaveLength(1);
    expect(events[0].winner).toEqual(["player", "winner-client"]);
    expect(gamePortal.happytime).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(modal!.isVisible).toBe(true));
  });

  it("celebrates when the winning client is me", async () => {
    setup(
      makeGame({
        winner: ["player", "my-client"],
        myClientID: "my-client",
        winnerPlayer: {
          isPlayer: () => true,
          clientID: () => "my-client",
          displayName: () => "Me",
        },
      }),
    );
    modal!.tick();

    expect(gamePortal.happytime).toHaveBeenCalled();
    await vi.waitFor(() => expect(modal!.isVisible).toBe(true));
  });

  it("emits a winnerless result when the match is cancelled", async () => {
    const events = setup(makeGame({ winner: undefined }));
    modal!.tick();

    expect(events).toHaveLength(1);
    expect(events[0].winner).toBeUndefined();
    await vi.waitFor(() => expect(modal!.isVisible).toBe(true));
  });

  it("shows the buttons as soon as show() runs, before the cosmetics fetch settles", async () => {
    // A visible modal activates steam-wishlist, which observes its own size;
    // jsdom has no ResizeObserver.
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.mocked(fetchCosmetics).mockReturnValueOnce(new Promise(() => {}));
    setup(makeGame({ winner: ["team", "Blue"], myTeam: "Blue" }));
    document.body.appendChild(modal!);

    void modal!.show();
    await modal!.updateComplete;

    expect(modal!.isVisible).toBe(true);
    const exit = modal!.querySelector("[data-win-action='exit']");
    expect(exit).not.toBeNull();
    expect(exit!.parentElement!.classList.contains("hidden")).toBe(false);
  });

  it("puts leaving on the left and staying on the right, and staying closes the modal", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.mocked(fetchCosmetics).mockReturnValueOnce(new Promise(() => {}));
    setup(makeGame({ winner: ["team", "Blue"], myTeam: "Blue" }));
    document.body.appendChild(modal!);
    void modal!.show();
    await modal!.updateComplete;

    const actions = [
      ...modal!.querySelectorAll<HTMLButtonElement>("[data-win-action]"),
    ];
    expect(actions.map((b) => b.getAttribute("data-win-action"))).toEqual([
      "exit",
      "keep",
    ]);
    // Leaving is the quiet button, staying the main one.
    expect(actions[0].classList.contains("win-action-quiet")).toBe(true);
    expect(actions[1].classList.contains("win-action-main")).toBe(true);

    actions[1].click();
    await modal!.updateComplete;
    expect(modal!.isVisible).toBe(false);
  });

  it.each([
    { result: "win", team: "Blue", alive: true },
    { result: "loss", team: "Red", alive: true },
    { result: "death", team: null, alive: false },
  ])("offers both solo rematches on $result", async ({ team, alive }) => {
    const game = makeGame({
      gameType: GameType.Singleplayer,
      winner: team === null ? null : ["team", team],
      myTeam: "Blue",
      alive,
    });
    setup(game);
    document.body.appendChild(modal!);
    modal!.tick();
    await modal!.updateComplete;

    expect(modal!.isVisible).toBe(true);
    const actions = [
      ...modal!.querySelectorAll<HTMLButtonElement>("[data-win-action]"),
    ];
    expect(actions.map((b) => b.textContent!.trim())).toEqual([
      "quick_play.retry",
      "quick_play.next",
      "win_modal.exit",
      alive ? "win_modal.keep" : "win_modal.spectate",
    ]);
    actions[0].click();
    actions[1].click();
    expect(vi.mocked(restartSolo).mock.calls).toEqual([
      [game.config().gameConfig(), false, false],
      [game.config().gameConfig(), true, false],
    ]);
    actions[3].click();
    expect(modal!.isVisible).toBe(false);
  });

  it.each([
    [300, "quick_play.place", 1, "quick_play.ahead", "60"],
    [100, "quick_play.place", 3, "quick_play.behind", "140"],
    [240, "quick_play.tied", 1, undefined, undefined],
    [150, "quick_play.tied", 2, "quick_play.behind", "90"],
  ] as const)(
    "shows the finishing position and exact tile margin at %i tiles",
    async (tiles, place, rank, margin, count) => {
      const game = makeGame({
        gameType: GameType.Singleplayer,
        winner: null,
        quickPlay: true,
      });
      const player = game.myPlayer()!;
      Object.assign(player, {
        numTilesOwned: () => tiles,
        goldEarned: () => 50,
      });
      const rival = (size: number, alive = true) => ({
        numTilesOwned: () => size,
        isAlive: () => alive,
      });
      const config = game.config();
      Object.assign(game, {
        myPlayer: () => player,
        elapsedGameSeconds: () => 300,
        config: () => ({
          ...config,
          gameConfig: () => ({
            ...config.gameConfig(),
            gameMode: GameMode.FFA,
          }),
        }),
        playerViews: () => [player, rival(150), rival(240), rival(400, false)],
      });
      setup(game);
      document.body.appendChild(modal!);
      await modal!.show();
      await modal!.updateComplete;
      const result = modal!.querySelector("[data-solo-result]")!;
      expect(result.textContent).toContain(place);
      expect(translateText).toHaveBeenCalledWith(place, { rank });
      if (margin) {
        expect(result.textContent).toContain(margin);
        expect(translateText).toHaveBeenCalledWith(margin, { count });
      } else {
        expect(result.textContent).not.toMatch(/quick_play\.(ahead|behind)/);
      }
    },
  );

  it("holds the quick result once and releases it on Continue, showing full elapsed time", async () => {
    const game = makeGame({
      gameType: GameType.Singleplayer,
      winner: null,
      quickPlay: true,
    });
    const me = game.myPlayer()!;
    Object.assign(me, { goldEarned: () => 123 });
    Object.assign(game, {
      myPlayer: () => me,
      elapsedGameSeconds: () => 301,
    });
    setup(game);
    const holds: boolean[] = [];
    modal!.eventBus.on(QuickResultVisibilityEvent, (e) =>
      holds.push(e.visible),
    );
    document.body.appendChild(modal!);
    await modal!.show();
    await modal!.show();
    await modal!.updateComplete;
    expect(holds).toEqual([true]);
    expect(
      modal!.querySelector("[data-solo-result] dd")?.textContent.trim(),
    ).toEqual("301s");
    modal!
      .querySelector<HTMLButtonElement>('[data-win-action="keep"]')!
      .click();
    expect(holds).toEqual([true, false]);
    expect(modal!.isVisible).toBe(false);
    expect(gamePortal.gameplayStart).toHaveBeenCalledOnce();
  });

  it("keeps the peak and the personal result on a quick-play defeat", async () => {
    const game = makeGame({
      gameType: GameType.Singleplayer,
      winner: null,
      quickPlay: true,
    });
    let tiles = 25;
    const player = game.myPlayer()!;
    Object.assign(player, {
      isAlive: () => tiles > 0,
      numTilesOwned: () => tiles,
      goldEarned: () => 500,
    });
    Object.assign(game, {
      myPlayer: () => player,
      numLandTiles: () => 110,
      numTilesWithFallout: () => 10,
      elapsedGameSeconds: () => 57,
    });
    setup(game);
    document.body.appendChild(modal!);
    modal!.tick();
    tiles = 0;
    modal!.tick();
    await modal!.updateComplete;
    const result = modal!.querySelector("[data-solo-result]")!;
    expect(result.textContent).toContain("Europe");
    expect(result.textContent).not.toMatch(
      /quick_play\.(place|tied|ahead|behind)/,
    );
    expect(
      [...result.querySelectorAll("dd")].map((el) => el.textContent.trim()),
    ).toEqual(["57s", "25%"]);
    expect(result.textContent).not.toContain("quick_play.gold");
    expect(modal!.querySelector("iframe")).toBeNull();
    modal!
      .querySelector<HTMLButtonElement>('[data-win-action="next"]')!
      .click();
    expect(restartSolo).toHaveBeenCalledWith(
      game.config().gameConfig(),
      true,
      true,
    );
  });

  it.each([
    { gameType: GameType.Private },
    { gameType: GameType.Singleplayer, replay: true },
    { gameType: GameType.Singleplayer, rankedType: RankedType.OneVOne },
  ])("keeps the original actions for %o", async (options) => {
    setup(makeGame({ winner: ["team", "Blue"], ...options }));
    document.body.appendChild(modal!);
    await modal!.show();
    await modal!.updateComplete;

    const actions = [...modal!.querySelectorAll("[data-win-action]")];
    expect(actions.map((b) => b.getAttribute("data-win-action"))).toEqual(
      "rankedType" in options ? ["exit", "requeue", "keep"] : ["exit", "keep"],
    );
  });

  it("ignores a player win whose winner is not a known player", () => {
    const events = setup(
      makeGame({ winner: ["player", "gone"], winnerPlayer: undefined }),
    );
    modal!.tick();

    expect(events).toHaveLength(0);
    expect(modal!.isVisible).toBe(false);
  });
});
