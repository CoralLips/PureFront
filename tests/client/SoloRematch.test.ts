import {
  Difficulty,
  GameMapSize,
  GameMapType,
  GameMode,
  GameType,
  RankedType,
} from "@openfront/engine-api/game/GameTypes";
import type { GameConfig } from "@openfront/engine-api/Schemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { capturePagePin } from "../../src/client/PagePin";
import {
  canRestartSolo,
  clearRematchScreen,
  consumeSoloRematch,
  nextSoloConfig,
  restartSolo,
} from "../../src/client/SoloRematch";
import { QUICK_MAPS } from "../../src/client/utilities/GameConfigHelpers";
import { showToast } from "../../src/client/Utils";

vi.mock("../../src/client/Utils", async (original) => ({
  ...(await original<typeof import("../../src/client/Utils")>()),
  showToast: vi.fn(),
}));

const config: GameConfig = {
  gameMap: GameMapType.World,
  gameMapSize: GameMapSize.Compact,
  gameType: GameType.Singleplayer,
  gameMode: GameMode.FFA,
  maxTimerValue: 10,
  difficulty: Difficulty.Easy,
  bots: 100,
  nations: 18,
  randomSpawn: false,
  infiniteGold: false,
  infiniteTroops: false,
  instantBuild: false,
  donateGold: false,
  donateTroops: false,
  disabledUnits: [],
};
const key = "openfront.solo-rematch";
const id = "s9VQqTa0";
const query = `?solo-rematch=${id}`;
function arrange(url: string, payload: unknown = config) {
  history.replaceState(null, "", url);
  capturePagePin();
  sessionStorage.setItem(
    key,
    JSON.stringify({ id, config: payload, quickPlay: true }),
  );
}
beforeEach(() => {
  history.replaceState(null, "", "/");
  capturePagePin();
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.purefrontEntry;
  clearRematchScreen();
  sessionStorage.removeItem(key);
  history.replaceState(null, "", "/");
  capturePagePin();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("solo rematch configuration", () => {
  it("allows only non-replay singleplayer", () => {
    expect(canRestartSolo(config, false)).toBe(true);
    expect(canRestartSolo(config, true)).toBe(false);
    for (const gameType of [GameType.Private, GameType.Public]) {
      expect(canRestartSolo({ ...config, gameType }, false)).toBe(false);
      restartSolo({ ...config, gameType }, true);
    }
    expect(
      canRestartSolo({ ...config, rankedType: RankedType.OneVOne }, false),
    ).toBe(false);
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(document.documentElement.hasAttribute("data-solo-rematch")).toBe(
      false,
    );
  });

  it("retries the same map or switches to another connected map without changing the rules", () => {
    for (const type of QUICK_MAPS) {
      const from = {
        ...config,
        gameMap: type,
        gameMapSize: GameMapSize.Normal,
        bots: 0,
        nations: 6,
        maxTimerValue: undefined,
      };
      expect(nextSoloConfig(from, false, true)).toEqual(from);
      const next = nextSoloConfig(from, true, true);
      expect(next.gameMap).not.toBe(type);
      expect(QUICK_MAPS).toContain(next.gameMap);
      expect(next).toEqual({ ...from, gameMap: next.gameMap });
    }
  });

  it.each([false, true])(
    "opens old quick rematches at normal size (switch=%s)",
    (change) => {
      const previous = { ...config, gameMap: GameMapType.Europe };
      const next = nextSoloConfig(previous, change, true);
      expect(next.gameMapSize).toBe(GameMapSize.Normal);
      expect(QUICK_MAPS).toContain(next.gameMap);
      expect(next.gameMap === GameMapType.EuropeClassic).toBe(!change);
      expect(previous.gameMapSize).toBe(GameMapSize.Compact);
      expect(nextSoloConfig(previous, change).gameMapSize).toBe(
        GameMapSize.Compact,
      );
    },
  );

  it("preserves custom solo settings and never mutates the source", () => {
    const custom = {
      ...config,
      difficulty: Difficulty.Hard,
      nations: 3,
      maxTimerValue: 7,
    };
    const next = nextSoloConfig(custom, true, false);
    expect(next.gameMap).not.toBe(custom.gameMap);
    expect(next).toEqual({ ...custom, gameMap: next.gameMap });
    expect(nextSoloConfig(config, true, false).nations).toBe(18);
    expect(config.gameMap).toBe(GameMapType.World);
  });
});

describe("single-use tab-local handoff", () => {
  it.each([true, false])(
    "restarts and consumes the handoff at the versioned iframe entry (quick=%s)",
    (quickPlay) => {
      const entry = "/html/123/index.html?v=456";
      document.documentElement.dataset.purefrontEntry = entry;
      history.replaceState(null, "", entry + "&live");
      const replace = vi.fn<(url: string) => void>();
      vi.stubGlobal("window", { location: { ...window.location, replace } });
      restartSolo(config, false, quickPlay);
      vi.unstubAllGlobals();
      const target = replace.mock.calls[0][0];
      const saved = JSON.parse(sessionStorage.getItem(key)!);
      expect(target).toBe(
        entry + (quickPlay ? "" : "&classic") + "&solo-rematch=" + saved.id,
      );
      history.replaceState(null, "", target);
      expect(consumeSoloRematch()).toEqual({ config: saved.config, quickPlay });
      expect(location.pathname).toBe("/html/123/index.html");
      expect(location.search).toBe(quickPlay ? "?v=456" : "?v=456&classic=");
      expect(sessionStorage.getItem(key)).toBeNull();
    },
  );

  it.each(["/html/123/" + query, "/html/123/index.html" + query + "&lobby"])(
    "rejects static handoffs outside the clean entry at %s",
    (path) => {
      document.documentElement.dataset.purefrontEntry = "/html/123/index.html";
      arrange(path);
      expect(consumeSoloRematch()).toBeNull();
      expect(sessionStorage.getItem(key)).not.toBeNull();
    },
  );

  it("keeps a classic solo restart on its own home, with its custom timer", () => {
    arrange("/" + query + "&classic");
    sessionStorage.setItem(
      key,
      JSON.stringify({ id, config, quickPlay: false }),
    );
    expect(consumeSoloRematch()).toEqual({ config, quickPlay: false });
    expect(new URLSearchParams(location.search).has("classic")).toBe(true);
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  it.each(["/", "/v/7654abc/"])(
    "consumes a valid rematch just once under %s",
    (path) => {
      arrange(path + query);
      expect(consumeSoloRematch()).toEqual({ config, quickPlay: true });
      expect(sessionStorage.getItem(key)).toBeNull();
      expect(location.pathname).toBe(path);
      expect(location.search).toBe("");
      history.replaceState(null, "", path + query);
      expect(consumeSoloRematch()).toBeNull();
    },
  );

  it.each([
    "/w1/game/abcdef" + query,
    "/" + query + "&lobby",
    "/" + query + "#modal=store",
    "/?solo-rematch=other",
    "/?solo-rematch=",
  ])("does not consume another session, invite or modal at %s", (url) => {
    arrange(url);
    expect(consumeSoloRematch()).toBeNull();
    expect(sessionStorage.getItem(key)).not.toBeNull();
    expect(location.search).not.toContain("solo-rematch");
  });

  it.each([
    { gameType: GameType.Singleplayer },
    { ...config, gameType: GameType.Private },
    { ...config, rankedType: RankedType.FreeForAll },
    { ...config, gameMap: "not_a_map" },
    { ...config, maxTimerValue: -1 },
  ])("rejects invalid or multiplayer settings %#", (value) => {
    arrange("/" + query, value);
    expect(consumeSoloRematch()).toBeNull();
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  it("leaves the menu usable when storage is corrupt or blocked", () => {
    arrange("/" + query);
    sessionStorage.setItem(key, "{");
    expect(consumeSoloRematch()).toBeNull();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("Storage unavailable");
    });
    restartSolo(config, true, true);
    expect(showToast).toHaveBeenCalledOnce();
    expect(document.documentElement.hasAttribute("data-solo-rematch")).toBe(
      false,
    );
  });

  it("does not replace a handoff on a second click", () => {
    document.documentElement.setAttribute("data-solo-rematch", "");
    restartSolo(config, true);
    expect(sessionStorage.getItem(key)).toBeNull();
  });
});
