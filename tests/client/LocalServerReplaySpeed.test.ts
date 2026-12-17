import type { GameStartInfo } from "@openfront/engine-api/Schemas";
import { EventBus } from "@openfront/shared/EventBus";
import type { ServerMessage } from "@openfront/shared/WireSchemas";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/client/Auth", () => ({
  getAuthHeader: vi.fn(async () => "Bearer test-jwt"),
  getPersistentID: vi.fn(() => "123e4567-e89b-12d3-a456-426614174000"),
}));

vi.mock("../../src/client/Api", () => ({
  getApiBase: vi.fn(() => "https://api.test"),
}));

vi.mock("src/client/ClientEnv", () => ({
  ClientEnv: {
    turnIntervalMs: vi.fn(() => 100),
    gitCommit: vi.fn(() => "DEV"),
  },
}));

import { ReplaySpeedChangeEvent } from "../../src/client/InputHandler";
import { QuickResultVisibilityEvent } from "../../src/client/LobbyEvents";
import { LocalServer } from "../../src/client/LocalServer";
import { ReplaySpeedMultiplier } from "../../src/client/utilities/ReplaySpeedMultiplier";

const CLIENT_ID = "abCD1234";

function makeGameStartInfo(): GameStartInfo {
  return {
    gameID: "gameID12",
    lobbyCreatedAt: 1000,
    config: {
      gameMap: "Africa",
      difficulty: "Medium",
      donateGold: false,
      donateTroops: false,
      gameType: "Singleplayer",
      gameMode: "Free For All",
      gameMapSize: "Normal",
      nations: "default",
      bots: 400,
      infiniteGold: false,
      infiniteTroops: false,
      instantBuild: false,
      randomSpawn: false,
    },
    players: [
      {
        clientID: CLIENT_ID,
        username: "TestUser",
        clanTag: null,
      },
    ],
  } as GameStartInfo;
}

describe("LocalServer replay speed", () => {
  let server: LocalServer;

  afterEach(() => {
    clearInterval((server as any).turnCheckInterval);
    vi.useRealTimers();
  });

  it.each([true, false])(
    "ignores a legacy diplomacy order only during quick play (%s)",
    (quickPlay) => {
      vi.useFakeTimers();
      const bus = new EventBus();
      const orders: string[] = [];
      server = new LocalServer(
        {
          gameID: "gameID12",
          playerName: "TestUser",
          playerClanTag: null,
          gameStartInfo: makeGameStartInfo(),
          quickPlay,
        } as any,
        false,
        bus,
      );
      server.updateCallback(
        () => {},
        (msg) => {
          if (msg.type === "turn") {
            orders.push(...msg.turn.intents.map((i) => i.type));
            server.turnComplete();
          }
        },
      );
      server.start();
      server.onMessage({
        type: "intent",
        intent: { type: "allianceRequest", recipient: "rival" },
      });
      server.onMessage({
        type: "intent",
        intent: { type: "attack", targetID: null, troops: 100, focusTile: 12 },
      });
      vi.advanceTimersByTime(500);
      expect(orders).toEqual(
        quickPlay ? ["attack"] : ["allianceRequest", "attack"],
      );
    },
  );

  it.each([true, false])(
    "only suspends quick games on results, quick=%s",
    (quickPlay) => {
      vi.useFakeTimers();
      const bus = new EventBus();
      server = new LocalServer(
        {
          gameID: "gameID12",
          playerName: "TestUser",
          playerClanTag: null,
          gameStartInfo: makeGameStartInfo(),
          quickPlay,
        } as any,
        false,
        bus,
      );
      let turns = 0;
      server.updateCallback(
        () => {},
        (msg) => {
          if (msg.type === "turn") {
            turns++;
            expect(msg.turn.intents).toHaveLength(0);
            server.turnComplete();
          }
        },
      );
      server.start();
      bus.emit(new ReplaySpeedChangeEvent(ReplaySpeedMultiplier.fastest));
      vi.advanceTimersByTime(500);
      const before = turns;
      expect(before).toBeGreaterThan(0);
      bus.emit(new QuickResultVisibilityEvent(true));
      if (quickPlay) {
        server.onMessage({
          type: "intent",
          intent: { type: "toggle_pause", paused: true },
        });
      }
      vi.advanceTimersByTime(500);
      expect(turns === before).toBe(quickPlay);
      const frozen = turns;
      bus.emit(new QuickResultVisibilityEvent(false));
      vi.advanceTimersByTime(500);
      expect(turns - frozen).toBeGreaterThanOrEqual(before - 1);
    },
  );

  it("queues release of a settings pause without advancing through the result", () => {
    vi.useFakeTimers();
    const bus = new EventBus();
    server = new LocalServer(
      {
        playerName: "TestUser",
        playerClanTag: null,
        gameID: "gameID12",
        gameStartInfo: makeGameStartInfo(),
        quickPlay: true,
      } as any,
      false,
      bus,
    );
    const turns: boolean[] = [];
    server.updateCallback(
      () => {},
      (msg) => {
        if (msg.type !== "turn") return;
        for (const intent of msg.turn.intents) {
          if (intent.type === "toggle_pause") turns.push(intent.paused);
        }
        server.turnComplete();
      },
    );
    server.start();
    const pause = (paused: boolean) =>
      server.onMessage({
        type: "intent",
        intent: { type: "toggle_pause", paused },
      });
    pause(true);
    bus.emit(new QuickResultVisibilityEvent(true));
    pause(false);
    vi.advanceTimersByTime(500);
    expect(turns).toEqual([true]);
    bus.emit(new QuickResultVisibilityEvent(false));
    vi.advanceTimersByTime(500);
    expect(turns).toEqual([true, false]);
  });

  it("emitting ReplaySpeedChangeEvent stretches the turn interval", () => {
    vi.useFakeTimers();
    const bus = new EventBus();
    server = new LocalServer(
      {
        gameID: "gameID12",
        playerName: "TestUser",
        playerClanTag: null,
        gameStartInfo: makeGameStartInfo(),
      } as any,
      false,
      bus,
    );
    let turns = 0;
    server.updateCallback(
      () => {},
      (msg: ServerMessage) => {
        if (msg.type === "turn") {
          turns++;
          // Ack immediately so the backlog gate never throttles pacing.
          server.turnComplete();
        }
      },
    );
    server.start();

    vi.advanceTimersByTime(1000);
    const atNormalSpeed = turns;
    // 100ms interval at the default 1x multiplier: ~10 turns a second.
    expect(atNormalSpeed).toBeGreaterThanOrEqual(4);

    bus.emit(new ReplaySpeedChangeEvent(ReplaySpeedMultiplier.slow));
    turns = 0;
    vi.advanceTimersByTime(1000);

    // The 2x interval multiplier must roughly halve the cadence.
    expect(turns).toBeGreaterThan(0);
    expect(turns).toBeLessThan(atNormalSpeed);
  });
});
