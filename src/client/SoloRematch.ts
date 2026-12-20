import { GameType } from "@openfront/engine-api/game/GameTypes";
import {
  type GameConfig,
  GameConfigSchema,
} from "@openfront/engine-api/Schemas";
import { generateID } from "@openfront/shared/SharedUtil";
import {
  getQuickMap,
  getRandomMapType,
  QUICK_MAP_SIZE,
  QUICK_OPPONENT_OPTIONS,
  quickMapFor,
  quickOpponentCount,
} from "./utilities/GameConfigHelpers";
import { currentPagePath, showToast, translateText } from "./Utils";

const key = "openfront.solo-rematch";
const param = "solo-rematch";

// A manual choice may equal this map's recommendation. Keep that distinction
// local to the running match, with only a numeric count sent to the engine.
const automaticOpponents = new WeakSet<GameConfig>();

export function resolveQuickOpponents(config: GameConfig): GameConfig {
  if (QUICK_OPPONENT_OPTIONS.some((n) => n === config.nations)) return config;
  const resolved = { ...config, nations: quickOpponentCount(config.gameMap) };
  automaticOpponents.add(resolved);
  return resolved;
}

export function canRestartSolo(config: GameConfig, isReplay: boolean): boolean {
  return (
    !isReplay &&
    config.gameType === GameType.Singleplayer &&
    config.rankedType === undefined
  );
}

// A fresh layout on the chosen map, without reusing the previous game id.
export function nextSoloConfig(
  config: GameConfig,
  changeMap: boolean,
  quickPlay = false,
): GameConfig {
  if (quickPlay) {
    const current = quickMapFor(config.gameMap);
    return {
      ...config,
      gameMap: changeMap ? getQuickMap(current) : current,
      gameMapSize: QUICK_MAP_SIZE,
      // The next page resolves "default" against its new map on launch.
      nations: automaticOpponents.has(config) ? "default" : config.nations,
    };
  }
  return changeMap
    ? { ...config, gameMap: getRandomMapType(config.gameMap) }
    : config;
}

// A fresh document follows the existing in-game exit path: unload stops the
// worker and drops the old HUD and listeners. Only settings survive, never
// the game id, roster, account, match history or a saved-game snapshot.
export function restartSolo(
  config: GameConfig,
  changeMap: boolean,
  quickPlay = false,
): void {
  const root = document.documentElement;
  if (root.hasAttribute("data-solo-rematch") || !canRestartSolo(config, false))
    return;
  if (quickPlay && typeof document !== "undefined") {
    const rematchEvent = new CustomEvent("quick-rematch", {
      detail: { config, changeMap },
      cancelable: true,
    });
    document.dispatchEvent(rematchEvent);
    if (rematchEvent.defaultPrevented) {
      return;
    }
  }
  try {
    const id = generateID();
    const next = nextSoloConfig(config, changeMap, quickPlay);
    sessionStorage.setItem(
      key,
      JSON.stringify({ id, config: next, quickPlay }),
    );
    root.setAttribute("data-solo-rematch", "");
    const baseTarget = root.dataset.purefrontBase
      ? `${root.dataset.purefrontBase}?${quickPlay ? "" : "classic&"}${param}=${id}`
      : currentPagePath(`/?${quickPlay ? "" : "classic&"}${param}=${id}`);
    window.location.replace(baseTarget);
  } catch {
    clearRematchScreen();
    showToast(translateText("quick_play.failed"), "red");
  }
}

export function clearRematchScreen(): void {
  document.documentElement.removeAttribute("data-solo-rematch");
}

export function consumeSoloRematch(): {
  config: GameConfig;
  quickPlay: boolean;
} | null {
  const url = new URL(window.location.href);
  const id = url.searchParams.get(param);
  if (id === null) return null;
  url.searchParams.delete(param);
  history.replaceState(history.state, "", url.pathname + url.search + url.hash);
  try {
    const onValidPath =
      url.pathname === currentPagePath("/") ||
      Boolean(document.documentElement.dataset.purefrontBase);
    if (
      !id ||
      !onValidPath ||
      url.hash ||
      (url.search && url.search !== "?classic" && url.search !== "?classic=")
    )
      return null;
    const entry = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (
      entry?.id !== id ||
      (url.searchParams.has("classic") && entry.quickPlay === true)
    )
      return null;
    sessionStorage.removeItem(key);
    const result = GameConfigSchema.safeParse(entry.config);
    if (result.success && canRestartSolo(result.data, false)) {
      return { config: result.data, quickPlay: entry.quickPlay === true };
    }
  } catch {
    // A stale/invalid handoff must never prevent the normal menu from loading.
  }
  return null;
}
