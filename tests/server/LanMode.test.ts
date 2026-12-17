import type { NetworkInterfaceInfo } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GamePhase } from "../../src/server/GameServer";
import { isLanMode, lanOrigins } from "../../src/server/LanMode";
import {
  makeClient,
  makeGame,
  mockWsOf,
  startGame,
} from "../util/GameServerHarness";
afterEach(() => vi.unstubAllEnvs());
describe("LAN host addresses", () => {
  it("lists unique usable IPv4 adapters without loopback, IPv6 or unassigned adapters", () => {
    const adapter = (
      address: string,
      internal = false,
      family: "IPv4" | "IPv6" = "IPv4",
    ): NetworkInterfaceInfo => ({
      address,
      internal,
      family,
      netmask: "255.255.255.0",
      mac: "00:00:00:00:00:00",
      cidr: null,
      scopeid: 0,
    });
    expect(
      lanOrigins(9000, {
        loop: [adapter("127.0.0.1", true)],
        wifi: [adapter("192.168.1.2"), adapter("::1", false, "IPv6")],
        ethernet: [adapter("192.168.1.2"), adapter("10.0.0.2")],
        disconnected: [adapter("169.254.1.2")],
        absent: undefined,
      }),
    ).toEqual(["http://192.168.1.2:9000", "http://10.0.0.2:9000"]);
  });
  it("does not fabricate an address on a disconnected host", () => {
    expect(lanOrigins(9000, {})).toEqual([]);
  });
  it("requires the explicit LAN startup flag", () => {
    vi.stubEnv("LAN_MODE", "");
    expect(isLanMode()).toBe(false);
    vi.stubEnv("LAN_MODE", "1");
    expect(isLanMode()).toBe(true);
  });
});

describe("LAN single-player room", () => {
  it("starts through the host socket without another human or a full room", async () => {
    vi.stubEnv("LAN_MODE", "1");
    vi.useFakeTimers();
    try {
      const host = makeClient();
      const game = makeGame({
        creatorPersistentID: host.persistentID,
        config: { startDelay: 0, maxPlayers: 30, bots: 0, nations: "disabled" },
      });
      game.joinClient(host);
      expect(game.phase()).toBe(GamePhase.Lobby);
      await mockWsOf(host).emit({
        type: "intent",
        intent: { type: "toggle_game_start_timer" },
      });
      vi.advanceTimersByTime(1);
      expect(game.phase()).toBe(GamePhase.Active);
      startGame(game);
      const start = mockWsOf(host)
        .sent()
        .find((message) => message.type === "start");
      expect(start?.type).toBe("start");
      if (start?.type === "start") {
        expect(start.gameStartInfo.players).toHaveLength(1);
        expect(start.gameStartInfo.players[0].clientID).toBe(host.clientID);
      }
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});
