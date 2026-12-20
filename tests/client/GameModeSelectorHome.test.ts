import {
  Difficulty,
  GameMapSize,
  GameMapType,
  GameMode,
} from "@openfront/engine-api/game/GameTypes";
import type { GameConfig } from "@openfront/engine-api/Schemas";
import { GameMapImpl } from "@openfront/engine-lib/game/GameMapImpl";
import type { PublicGames } from "@openfront/shared/WireSchemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../resources/lang/en.json";
import zh from "../../resources/lang/zh-CN.json";

const { feed } = vi.hoisted(() => ({
  feed: { update: null as ((games: PublicGames) => void) | null },
}));
vi.mock("../../src/client/LobbySocket", () => ({
  PublicLobbySocket: class {
    constructor(update: (games: PublicGames) => void) {
      feed.update = update;
    }
    start() {}
    stop() {}
  },
}));
vi.mock("../../src/client/LazyModals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/client/LazyModals")>()),
  loadModal: vi.fn(async () => {}),
  whenModalLoaded: (_tag: string, open: () => void) => open(),
}));
vi.mock("../../src/client/InGameModal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/client/InGameModal")>()),
  showInGameAlert: vi.fn(async () => true),
}));

import { ClientEnv } from "../../src/client/ClientEnv";
import { mapAspectRatios } from "../../src/client/components/LobbyCard";
import { GameModeSelector } from "../../src/client/GameModeSelector";
import { showInGameAlert } from "../../src/client/InGameModal";
import { loadModal } from "../../src/client/LazyModals";
import * as terrain from "../../src/client/TerrainMapFileLoader";
import {
  QUICK_MAPS,
  quickOpponentCount,
} from "../../src/client/utilities/GameConfigHelpers";

const original = window.BOOTSTRAP_CONFIG;
const { terrainMapFileLoader } = terrain;
let selector: GameModeSelector;
const solo = vi.fn();
const quick = vi.fn();
const host = vi.fn();
const join = vi.fn();

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  vi.spyOn(mapAspectRatios, "ensure").mockImplementation(() => {});
  for (const [tag, open] of [
    ["single-player-modal", solo],
    ["host-lobby-modal", host],
    ["join-lobby-modal", join],
  ] as const) {
    const element = document.createElement(tag);
    Object.assign(element, { open });
    if (tag === "single-player-modal") {
      Object.assign(element, { startQuickGame: quick });
    }
    document.body.append(element);
  }
  window.showPage = vi.fn();
});
afterEach(() => {
  selector?.remove();
  document.documentElement.removeAttribute("data-territory");
  delete document.documentElement.dataset.territoryMap;
  window.BOOTSTRAP_CONFIG = original;
  ClientEnv.reset();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(lanMode: boolean) {
  window.BOOTSTRAP_CONFIG = {
    gameEnv: "dev",
    turnstileSiteKey: "",
    jwtAudience: "localhost",
    gitCommit: "DEV",
    instanceId: "DEV",
    numWorkers: 1,
    lanMode,
  };
  ClientEnv.reset();
  selector = new GameModeSelector();
  document.body.append(selector);
  await selector.updateComplete;
}
function button(key: string, within: ParentNode = selector) {
  const found = [...within.querySelectorAll<HTMLButtonElement>("button")].find(
    (element) => element.textContent?.includes(key),
  );
  expect(found).toBeDefined();
  return found!;
}

describe("standalone untimed quick play", () => {
  beforeEach(() => {
    document.documentElement.setAttribute("data-territory", "");
    vi.spyOn(terrain, "loadCachedTerrainMap").mockRejectedValue(
      new Error("offline"),
    );
  });
  const control = (name: string) =>
    selector.querySelector<HTMLButtonElement>(`[data-quick-${name}]`)!;
  const preview = () =>
    selector.querySelector("[data-quick-preview] img")!.getAttribute("src");
  const setting = (name: string) =>
    selector.querySelector<HTMLSelectElement>(`[data-quick-${name}]`)!;
  const choose = async (name: string, value: string) => {
    const select = setting(name);
    select.value = value;
    select.dispatchEvent(new Event("change"));
    await selector.updateComplete;
  };

  it.each([
    ["zh-CN", zh, "自动", "中等", "与 1 个对手"],
    ["en", en, "Auto", "Medium", "Face 1 rival."],
  ] as const)(
    "updates the visible count immediately and restores auto in %s",
    async (locale, copy, auto, level, duel) => {
      const language = Object.assign(document.createElement("lang-selector"), {
        currentLang: locale,
        translations: Object.fromEntries(
          (["quick_play", "difficulty"] as const).flatMap((section) =>
            Object.entries(copy[section]).map(([k, v]) => [
              `${section}.${k}`,
              v,
            ]),
          ),
        ),
      });
      document.body.append(language);
      try {
        document.documentElement.dataset.territoryMap = GameMapType.Italia;
        await mount(true);
        const opponents = setting("opponents");
        const difficulty = setting("difficulty");
        const count = (map: GameMapType) =>
          `${auto} · ${quickOpponentCount(map)}`;
        expect(opponents.value).toBe("auto");
        expect(opponents.selectedOptions[0].text).toBe(
          count(GameMapType.Italia),
        );
        expect(difficulty.selectedOptions[0].text).toBe(level);
        expect([...opponents.options].map((option) => option.value)).toEqual([
          "auto",
          "1",
          "3",
          "6",
          "10",
          "16",
          "24",
          "32",
        ]);
        expect([...difficulty.options].map((option) => option.value)).toEqual(
          Object.values(Difficulty),
        );
        const next =
          selector.querySelectorAll<HTMLButtonElement>(".territory-arrow")[1];
        next.click();
        await selector.updateComplete;
        expect(opponents.selectedOptions[0].text).toBe(
          count(GameMapType.IndianSubcontinent),
        );
        await choose("opponents", "1");
        await choose("difficulty", Difficulty.Impossible);
        next.click();
        await selector.updateComplete;
        expect(
          selector.querySelector(".territory-rule")!.textContent,
        ).toContain(duel);
        expect(opponents.value).toBe("1");
        expect(difficulty.value).toBe(Difficulty.Impossible);
        await choose("opponents", "auto");
        expect(opponents.selectedOptions[0].text).toBe(
          count(GameMapType.FingerLakes),
        );
        expect(
          selector.querySelector(".territory-rule")!.textContent,
        ).toContain(String(quickOpponentCount(GameMapType.FingerLakes)));
      } finally {
        language.remove();
      }
    },
  );

  it("passes a manual count and difficulty through a map change to launch", async () => {
    await mount(true);
    await choose("opponents", "24");
    await choose("difficulty", Difficulty.Hard);
    control("shuffle").click();
    await selector.updateComplete;
    expect(setting("opponents").value).toBe("24");
    control("start").click();
    await vi.waitFor(() =>
      expect(quick).toHaveBeenCalledWith(
        expect.any(String),
        24,
        Difficulty.Hard,
      ),
    );
  });

  it("draws the match miniature and removes the old coastline immediately on shuffle", async () => {
    vi.mocked(terrain.loadCachedTerrainMap).mockResolvedValueOnce({
      gameMap: new GameMapImpl(4, 2, new Uint8Array(8).fill(128), 8),
      miniGameMap: new GameMapImpl(2, 1, new Uint8Array(2).fill(128), 2),
      nations: [],
      additionalNations: [],
    });
    await mount(false);
    expect(selector.querySelector("[data-quick-preview] canvas")).toMatchObject(
      {
        width: 2,
        height: 1,
      },
    );
    control("shuffle").click();
    await selector.updateComplete;
    expect(selector.querySelector("[data-quick-preview] canvas")).toBeNull();
    expect(preview()).toBeTruthy();
  });

  it.each([true, false])(
    "shows one real preview and starts its map just once in LAN=%s",
    async (lan) => {
      await mount(lan);
      const url = preview();
      const start = control("start");
      start.click();
      start.click();
      await selector.updateComplete;
      expect(start.disabled).toBe(true);
      expect(setting("opponents").disabled).toBe(true);
      expect(setting("difficulty").disabled).toBe(true);
      await vi.waitFor(() => expect(quick).toHaveBeenCalledOnce());
      const [map] = quick.mock.calls[0];
      expect(QUICK_MAPS).toContain(map);
      expect(terrain.loadCachedTerrainMap).toHaveBeenCalledWith(
        map,
        GameMapSize.Normal,
        true,
      );
      expect(terrainMapFileLoader.getMapData(map).webpPath).toBe(url);
      expect(quick).toHaveBeenCalledWith(map, "default", Difficulty.Medium);
      expect(selector.querySelectorAll("username-input")).toHaveLength(1);
      expect(
        selector.querySelector(
          "[data-room-browser], [data-quick-minutes], game-config-settings, lan-connection-info",
        ),
      ).toBeNull();
      expect(selector.textContent).not.toMatch(
        /main\.(create|join|solo)|quick_play\.(duration|minutes)/,
      );
      expect(solo).not.toHaveBeenCalled();
      expect(host).not.toHaveBeenCalled();
      expect(join).not.toHaveBeenCalled();
    },
  );

  it("shuffles and selects in place without opening the classic form", async () => {
    await mount(true);
    const first = preview();
    control("shuffle").click();
    await selector.updateComplete;
    expect(preview()).not.toBe(first);
    selector.querySelector<HTMLButtonElement>("[data-map-toggle]")!.click();
    await selector.updateComplete;
    const choices =
      selector.querySelectorAll<HTMLButtonElement>("[data-quick-map]");
    expect(choices.length).toBe(16);
    const selected = GameMapType.China;
    selector
      .querySelector<HTMLButtonElement>(`[data-quick-map="${selected}"]`)!
      .click();
    await selector.updateComplete;
    expect(selector.querySelector("[data-quick-map]")).toBeNull();
    expect(preview()).toEqual(
      terrainMapFileLoader.getMapData(selected).webpPath,
    );
    expect(terrain.loadCachedTerrainMap).toHaveBeenLastCalledWith(
      selected,
      GameMapSize.Normal,
      true,
    );
    control("start").click();
    await vi.waitFor(() =>
      expect(quick).toHaveBeenCalledWith(
        selected,
        "default",
        Difficulty.Medium,
      ),
    );
    expect(solo).not.toHaveBeenCalled();
  });

  it("retains the map of an older bookmark without bringing back time settings", async () => {
    document.documentElement.dataset.territoryMap = GameMapType.Europe;
    await mount(true);
    expect(preview()).toBe(
      terrainMapFileLoader.getMapData(GameMapType.EuropeClassic).webpPath,
    );
    control("start").click();
    await vi.waitFor(() =>
      expect(quick).toHaveBeenCalledWith(
        GameMapType.EuropeClassic,
        "default",
        Difficulty.Medium,
      ),
    );
  });

  it("retires a lazy launch on navigation or another join without locking out a retry", async () => {
    await mount(true);
    const home = selector.parentElement!;
    const oldID = home.id;
    home.id = "page-play";
    try {
      for (const reason of ["navigate", "join"]) {
        let finish!: () => void;
        const pending = new Promise<void>((resolve) => {
          finish = resolve;
        });
        vi.mocked(loadModal).mockReturnValueOnce(pending);
        control("start").click();
        if (reason === "navigate") home.classList.add("hidden");
        else document.dispatchEvent(new CustomEvent("join-lobby"));
        finish();
        await pending;
        await selector.updateComplete;
        expect(quick).not.toHaveBeenCalled();
        home.classList.remove("hidden");
      }
      control("start").click();
      await vi.waitFor(() => expect(quick).toHaveBeenCalledOnce());
    } finally {
      home.id = oldID;
      home.classList.remove("hidden");
    }
  });

  it("cancels a cold start and ignores its result while a retry loads", async () => {
    await mount(true);
    let finish!: () => void;
    let retry!: () => void;
    vi.mocked(loadModal)
      .mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)))
      .mockReturnValueOnce(new Promise<void>((resolve) => (retry = resolve)));
    const start = control("start");
    start.click();
    await selector.updateComplete;
    expect(start.disabled).toBe(true);
    document.dispatchEvent(new CustomEvent("leave-lobby"));
    await selector.updateComplete;
    expect(start.disabled).toBe(false);
    start.click();
    finish();
    await selector.updateComplete;
    expect(quick).not.toHaveBeenCalled();
    expect(start.disabled).toBe(true);
    retry();
    await vi.waitFor(() => expect(quick).toHaveBeenCalledOnce());
  });

  it("disables launching with an invalid username", async () => {
    await mount(true);
    window.dispatchEvent(
      new CustomEvent("username-validity-change", {
        detail: { isValid: false },
      }),
    );
    await selector.updateComplete;
    expect(control("start").disabled).toBe(true);
    control("start").click();
    expect(quick).not.toHaveBeenCalled();
  });

  it("toggles homepage language between zh-CN and en via the compact pill", async () => {
    const language = Object.assign(document.createElement("lang-selector"), {
      currentLang: "zh-CN",
      translations: Object.fromEntries(
        Object.entries(zh.quick_play).map(([k, v]) => [`quick_play.${k}`, v]),
      ),
    });
    document.body.append(language);
    const events: string[] = [];
    const onSelect = (e: Event) => {
      events.push((e as CustomEvent<{ lang: string }>).detail.lang);
    };
    window.addEventListener("language-selected", onSelect);
    try {
      await mount(true);
      const zhBtn = selector.querySelector<HTMLButtonElement>(
        '[data-quick-lang="zh-CN"]',
      )!;
      const enBtn = selector.querySelector<HTMLButtonElement>(
        '[data-quick-lang="en"]',
      )!;
      expect(selector.querySelector("h1")?.textContent).toBe("极简战线");
      expect(zhBtn.getAttribute("aria-pressed")).toBe("true");
      expect(enBtn.getAttribute("aria-pressed")).toBe("false");

      // Clicking already-active language does nothing.
      zhBtn.click();
      expect(events).toEqual([]);

      // Clicking EN emits language-selected for English.
      enBtn.click();
      expect(events).toEqual(["en"]);

      // Simulate LangSelector applying English and requesting re-render.
      language.currentLang = "en";
      language.translations = Object.fromEntries(
        Object.entries(en.quick_play).map(([k, v]) => [`quick_play.${k}`, v]),
      );
      selector.requestUpdate();
      await selector.updateComplete;

      expect(selector.querySelector("h1")?.textContent).toBe("PureFront");
      expect(zhBtn.getAttribute("aria-pressed")).toBe("false");
      expect(enBtn.getAttribute("aria-pressed")).toBe("true");

      zhBtn.click();
      expect(events).toEqual(["en", "zh-CN"]);
    } finally {
      window.removeEventListener("language-selected", onSelect);
      language.remove();
    }
  });

  it("opens and dismisses the minimalist 4-item mechanics guide modal on the homepage", async () => {
    await mount(true);
    expect(selector.querySelector("[data-quick-guide-modal]")).toBeNull();

    selector
      .querySelector<HTMLButtonElement>("[data-quick-guide-open]")!
      .click();
    await selector.updateComplete;

    const modal = selector.querySelector("[data-quick-guide-modal]");
    expect(modal).not.toBeNull();
    expect(modal!.querySelectorAll(".quick-mechanic-row")).toHaveLength(4);
    expect(modal!.querySelectorAll(".quick-mechanic-icon svg")).toHaveLength(4);

    selector
      .querySelector<HTMLButtonElement>("[data-quick-guide-close]")!
      .click();
    await selector.updateComplete;
    expect(selector.querySelector("[data-quick-guide-modal]")).toBeNull();
  });
});

describe("shared room actions and compact room browser", () => {
  it.each([true, false])(
    "has exactly one create and join button in LAN=%s",
    async (lanMode) => {
      await mount(lanMode);
      expect(selector.querySelector("[data-quick-play]")).toBeNull();
      const buttons = [...selector.querySelectorAll("button")];
      expect(
        buttons.filter((b) => b.textContent?.includes("main.create")),
      ).toHaveLength(1);
      expect(
        buttons.filter((b) => b.textContent?.includes("main.join")),
      ).toHaveLength(1);
      expect(selector.querySelector("[data-room-browser] button")).toBeNull();
    },
  );

  it("keeps single-player actions before the address and shared room list", async () => {
    await mount(true);
    const actions = selector.querySelector("[data-home-actions]")!;
    const browser = selector.querySelector("[data-room-browser]")!;
    const address = browser.querySelector("lan-connection-info")!;
    const rooms = browser.querySelector("[data-room-list]")!;
    expect(
      actions.compareDocumentPosition(browser) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    expect(
      address.compareDocumentPosition(rooms) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    expect(
      browser.querySelector("[data-room-server]")?.getAttribute("title"),
    ).toBe(ClientEnv.serverHttpBase());
    button("main.solo", actions);
    button("main.tutorial", actions);
  });

  it("does not flash public placeholders or leave an empty room grid", async () => {
    await mount(true);
    expect(selector.querySelector(".animate-spin")).toBeNull();
    expect(
      selector.querySelector("[data-home-actions]")?.className,
    ).not.toContain("sm:grid-rows");
    expect(selector.querySelector("[data-room-grid]")).toBeNull();
    expect(selector.querySelector("[data-room-empty]")?.textContent).toBe(
      "room_list.connecting",
    );
    feed.update?.({ serverTime: Date.now(), games: { hosted: [] } });
    await selector.updateComplete;
    expect(selector.querySelector(".animate-spin")).toBeNull();
    expect(selector.querySelector("[data-room-grid]")).toBeNull();
    expect(selector.querySelector("[data-room-empty]")?.textContent).toBe(
      "room_list.empty",
    );
  });

  it("opens solo play and starts the tutorial", async () => {
    await mount(true);
    const tutorial = vi.fn();
    document.addEventListener("start-tutorial", tutorial, { once: true });
    button("main.solo").click();
    button("main.tutorial").click();
    expect(solo).toHaveBeenCalledOnce();
    expect(tutorial).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "uses the shared create and join handlers in LAN=%s",
    async (lanMode) => {
      await mount(lanMode);
      button("main.create").click();
      button("main.join").click();
      expect(host).toHaveBeenCalledOnce();
      expect(join).toHaveBeenCalledOnce();
    },
  );

  it.each([true, false])(
    "keeps published rooms joinable and removes closed cards in LAN=%s",
    async (lanMode) => {
      await mount(lanMode);
      const joined = vi.fn();
      selector.addEventListener("join-lobby", joined);
      feed.update?.({
        serverTime: Date.now(),
        games: {
          hosted: [
            {
              gameID: "abcd1234",
              publicGameType: "hosted",
              numClients: 1,
              gameConfig: {
                gameMap: GameMapType.World,
                gameMode: GameMode.FFA,
                maxPlayers: 8,
              } as GameConfig,
            },
          ],
        },
      });
      await selector.updateComplete;
      const card = selector.querySelector<HTMLButtonElement>(
        "[data-room-list] button.group",
      )!;
      expect(card).not.toBeNull();
      expect(card.textContent).toContain("room_list.waiting");
      card.click();
      expect(join).toHaveBeenCalledWith({ lobbyId: "abcd1234" });
      expect(joined).not.toHaveBeenCalled();
      feed.update?.({ serverTime: Date.now(), games: { hosted: [] } });
      await selector.updateComplete;
      expect(selector.querySelector("[data-room-grid]")).toBeNull();
      expect(selector.querySelector("[data-room-list] button")).toBeNull();
    },
  );

  it.each([true, false])(
    "shows a real countdown when the hosted room has a start time in LAN=%s",
    async (lanMode) => {
      vi.spyOn(Date, "now").mockReturnValue(100_000);
      await mount(lanMode);
      feed.update?.({
        serverTime: Date.now(),
        games: {
          hosted: [
            {
              gameID: "abcd1234",
              publicGameType: "hosted",
              numClients: 1,
              startsAt: Date.now() + 20_000,
              gameConfig: {
                gameMap: GameMapType.World,
                gameMode: GameMode.FFA,
                maxPlayers: 8,
              } as GameConfig,
            },
          ],
        },
      });
      await selector.updateComplete;
      const card = selector.querySelector("[data-room-list] button.group")!;
      expect(card.textContent).toContain("20common.duration_second_short");
      expect(card.textContent).not.toContain("room_list.waiting");
    },
  );

  it("explains the missing ranked service immediately without opening its page", async () => {
    await mount(true);
    button("mode_selector.ranked_title").click();
    expect(showInGameAlert).toHaveBeenCalledWith("lan.ranked_unavailable");
    expect(window.showPage).not.toHaveBeenCalled();
  });

  it("preserves normal public matchmaking and provides the same generic room list", async () => {
    await mount(false);
    expect(selector.querySelector("lan-connection-info")).toBeNull();
    expect(selector.querySelector("[data-room-list]")).not.toBeNull();
    expect(selector.querySelector(".animate-spin")).not.toBeNull();
    button("mode_selector.ranked_title").click();
    expect(window.showPage).toHaveBeenCalledWith("page-ranked");
    expect(showInGameAlert).not.toHaveBeenCalled();
  });
});
