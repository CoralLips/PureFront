import { GameType, RankedType } from "@openfront/engine-api/game/GameTypes";
import { EventBus } from "@openfront/shared/EventBus";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConfirmDialog } from "../../src/client/components/ConfirmDialog";
import { gamePortal } from "../../src/client/GamePortal";
import "../../src/client/hud/layers/GameRightSidebar";
import type { GameRightSidebar } from "../../src/client/hud/layers/GameRightSidebar";
import type { SettingsModal } from "../../src/client/hud/layers/SettingsModal";
import {
  ReplaySpeedChangeEvent,
  TogglePauseIntentEvent,
} from "../../src/client/InputHandler";
import {
  QuickExitRequest,
  QuickResultVisibilityEvent,
} from "../../src/client/LobbyEvents";
import { restartSolo } from "../../src/client/SoloRematch";
import { PauseGameIntentEvent } from "../../src/client/Transport";
import "../../src/client/UserSettingModal";
import type { UserSettingModal } from "../../src/client/UserSettingModal";
import type { GameView } from "../../src/client/view";

vi.mock(import("../../src/client/SoloRematch"), async (original) => ({
  ...(await original()),
  restartSolo: vi.fn(),
}));

type TestSidebar = GameRightSidebar & { updateComplete: Promise<unknown> };

async function mount(
  resumedFromSave: boolean,
  options: {
    gameType?: GameType;
    rankedType?: RankedType;
    replay?: boolean;
    spawned?: boolean;
    host?: boolean;
    quickPlay?: boolean;
  } = {},
) {
  const config = {
    gameConfig: () => ({
      gameType: options.gameType ?? GameType.Singleplayer,
      rankedType: options.rankedType,
    }),
    doomsdayClockConfig: () => ({ enabled: false }),
    overtimeConfig: () => ({ enabled: false, startMinutes: 0 }),
    isReplay: () => options.replay ?? false,
    listed: false,
  };
  const el = document.createElement("game-right-sidebar") as TestSidebar;
  el.game = {
    config: () => config,
    quickPlay: options.quickPlay ?? false,
    inSpawnPhase: () => options.spawned === false,
    elapsedGameSeconds: () => 0,
    myPlayer: () => ({
      isLobbyCreator: () => Boolean(options.host),
      isAlive: () => true,
    }),
    gameID: () => "test-game",
    resumedFromSave: () => resumedFromSave,
  } as unknown as GameView;
  el.eventBus = new EventBus();
  el.init();
  document.body.appendChild(el);
  el.tick();
  await el.updateComplete;
  return el;
}

const pauseButton = (el: TestSidebar) =>
  el.renderRoot.querySelector<HTMLImageElement>('img[alt="play/pause"]')!;

function trackPauses(el: TestSidebar) {
  const pauses: boolean[] = [];
  el.eventBus.on(PauseGameIntentEvent, (event) => pauses.push(event.paused));
  return pauses;
}

describe("GameRightSidebar on a resumed save", () => {
  it("shows Play, since LocalServer opens the game paused", async () => {
    vi.spyOn(gamePortal, "gameplayStart").mockImplementation(async () => {});
    const el = await mount(true);
    expect(pauseButton(el).src).toContain("PlayIconWhite");

    const intents: boolean[] = [];
    el.eventBus.on(PauseGameIntentEvent, (e) => intents.push(e.paused));
    pauseButton(el).parentElement!.click();
    expect(intents).toEqual([false]);
  });

  it("shows Pause in a new game", async () => {
    const el = await mount(false);
    expect(pauseButton(el).src).toContain("PauseIconWhite");
  });
});

describe("GameRightSidebar solo restart", () => {
  const restartButton = (el: TestSidebar) =>
    el.querySelector<HTMLButtonElement>('button[title="quick_play.retry"]');

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("retries the same map directly before spawning", async () => {
    const el = await mount(false, { spawned: false, quickPlay: true });
    restartButton(el)!.click();
    expect(document.querySelector("confirm-dialog")).toBeNull();
    expect(restartSolo).toHaveBeenCalledWith(
      el.game.config().gameConfig(),
      false,
      true,
    );
  });

  it.each([true, false])(
    "confirms once after spawning and preserves pause and speed on cancel (resumed=%s)",
    async (resumed) => {
      const el = await mount(resumed);
      const changed = vi.fn();
      el.eventBus.on(PauseGameIntentEvent, changed);
      el.eventBus.on(ReplaySpeedChangeEvent, changed);
      const initialIcon = pauseButton(el).src;
      const button = restartButton(el)!;
      button.click();
      button.click();
      const dialogs =
        document.querySelectorAll<ConfirmDialog>("confirm-dialog");
      expect(dialogs).toHaveLength(1);
      expect(dialogs[0].message).toBe("quick_play.confirm_retry");
      dialogs[0].dispatchEvent(new Event("cancel"));
      await el.updateComplete;
      expect(restartSolo).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
      expect(pauseButton(el).src).toBe(initialIcon);

      button.click();
      document
        .querySelector("confirm-dialog")!
        .dispatchEvent(new Event("confirm"));
      await el.updateComplete;
      expect(restartSolo).toHaveBeenCalledExactlyOnceWith(
        el.game.config().gameConfig(),
        false,
        false,
      );
    },
  );

  it.each([
    { gameType: GameType.Public },
    { gameType: GameType.Private, host: true },
    { replay: true },
    { rankedType: RankedType.OneVOne },
  ])("leaves other controls intact for %o", async (options) => {
    const el = await mount(false, options);
    expect(restartButton(el)).toBeNull();
    if ("host" in options) {
      expect(el.querySelector('[title="win_modal.new_lobby"]')).not.toBeNull();
    }
    if ("replay" in options) {
      expect(el.querySelector('img[alt="replay"]')).not.toBeNull();
    }
    const pauses = trackPauses(el);
    el.querySelector<HTMLButtonElement>('[title="win_modal.exit"]')!.click();
    document
      .querySelector("confirm-dialog")!
      .dispatchEvent(new Event("cancel"));
    await el.updateComplete;
    expect(pauses).toEqual([]);
  });
});

describe("quick game dialogs", () => {
  afterEach(() => vi.clearAllMocks());

  it.each([false, true])(
    "ignores the pause key throughout settings and back (paused=%s)",
    async (paused) => {
      const el = await mount(false, { quickPlay: true });
      const pressPause = () => el.eventBus.emit(new TogglePauseIntentEvent());
      if (paused) pressPause();
      const menu = document.createElement("settings-modal") as SettingsModal;
      const settings = document.createElement(
        "user-setting",
      ) as UserSettingModal;
      settings.id = "game-settings";
      menu.eventBus = el.eventBus;
      menu.game = el.game;
      menu.init();
      document.body.append(menu, settings);
      const pauses = trackPauses(el);
      const open = el.querySelector<HTMLButtonElement>(
        '[title="main.settings"]',
      )!;
      open.click();
      open.click();
      pressPause();
      await menu.updateComplete;
      expect(menu.querySelector("[data-quick-settings]")).not.toBeNull();
      expect(menu.open).toBe(true);
      pressPause();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      expect(menu.open).toBe(false);
      expect(pauses).toEqual(paused ? [] : [true, false]);
      pressPause();
      expect(pauses[pauses.length - 1]).toBe(!paused);
    },
  );

  it.each([
    ["quick_play.retry", false],
    ["quick_play.retry", true],
    ["win_modal.exit", false],
    ["win_modal.exit", true],
  ] as const)(
    "pauses during %s and restores on cancel (paused=%s)",
    async (action, paused) => {
      const el = await mount(false, { quickPlay: true });
      if (paused) el.eventBus.emit(new TogglePauseIntentEvent());
      const pauses = trackPauses(el);
      const button = el.querySelector<HTMLButtonElement>(
        `[title="${action}"]`,
      )!;
      button.click();
      button.click();
      expect(document.querySelectorAll("confirm-dialog")).toHaveLength(1);
      expect(pauses).toEqual(paused ? [] : [true]);
      el.eventBus.emit(new TogglePauseIntentEvent());
      expect(pauses).toEqual(paused ? [] : [true]);
      document
        .querySelector("confirm-dialog")!
        .dispatchEvent(new Event("cancel"));
      await el.updateComplete;
      expect(pauses).toEqual(paused ? [] : [true, false]);
      expect(restartSolo).not.toHaveBeenCalled();
      el.eventBus.emit(new TogglePauseIntentEvent());
      expect(pauses[pauses.length - 1]).toBe(!paused);
    },
  );

  it.each([false, true])(
    "shares one paused exit confirmation between Back, settings and the sidebar (paused=%s)",
    async (paused) => {
      const el = await mount(paused, { quickPlay: true });
      const menu = document.createElement("settings-modal") as SettingsModal;
      menu.game = el.game;
      menu.eventBus = el.eventBus;
      menu.init();
      document.body.append(menu);
      const pauses = trackPauses(el);
      const leave = vi.fn();
      document.addEventListener("leave-lobby", leave);
      try {
        el.querySelector<HTMLButtonElement>('[title="main.settings"]')!.click();
        await menu.updateComplete;
        menu.querySelector<HTMLButtonElement>("[data-quick-exit]")!.click();
        expect(leave).not.toHaveBeenCalled();
        el.eventBus.emit(new QuickExitRequest());
        expect(document.querySelectorAll("confirm-dialog")).toHaveLength(1);
        document
          .querySelector("confirm-dialog")!
          .dispatchEvent(new Event("cancel"));
        await el.updateComplete;
        expect(menu.open).toBe(true);
        expect(pauses).toEqual(paused ? [] : [true]);
        menu.closeModal();
        expect(pauses).toEqual(paused ? [] : [true, false]);
        pauses.length = 0;
        const back = new QuickExitRequest();
        el.eventBus.emit(back);
        expect(back.handled).toBe(true);
        el.eventBus.emit(new QuickExitRequest());
        el.querySelector<HTMLButtonElement>(
          '[title="win_modal.exit"]',
        )!.click();
        expect(document.querySelectorAll("confirm-dialog")).toHaveLength(1);
        expect(pauses).toEqual(paused ? [] : [true]);
        document
          .querySelector("confirm-dialog")!
          .dispatchEvent(new Event("confirm"));
        await el.updateComplete;
        expect(leave).toHaveBeenCalledTimes(1);
        expect(document.querySelector("confirm-dialog")).toBeNull();
      } finally {
        document.removeEventListener("leave-lobby", leave);
      }
    },
  );

  it("releases a temporary pause on the last turn without allowing input through results", async () => {
    const el = await mount(false, { quickPlay: true });
    const pauses = trackPauses(el);
    el.querySelector<HTMLButtonElement>('[title="win_modal.exit"]')!.click();
    el.eventBus.emit(new QuickResultVisibilityEvent(true));
    document
      .querySelector("confirm-dialog")!
      .dispatchEvent(new Event("cancel"));
    await el.updateComplete;
    el.eventBus.emit(new TogglePauseIntentEvent());
    expect(pauses).toEqual([true, false]);
    el.eventBus.emit(new QuickResultVisibilityEvent(false));
    expect(el.quickDialogOpen).toBe(false);
    el.eventBus.emit(new TogglePauseIntentEvent());
    expect(pauses).toEqual([true, false, true]);
  });

  it("keeps the old game paused on retry", async () => {
    const el = await mount(false, { quickPlay: true });
    const pauses = trackPauses(el);
    el.querySelector<HTMLButtonElement>('[title="quick_play.retry"]')!.click();
    document
      .querySelector("confirm-dialog")!
      .dispatchEvent(new Event("confirm"));
    await el.updateComplete;
    expect(pauses).toEqual([true]);
    expect(restartSolo).toHaveBeenCalledExactlyOnceWith(
      el.game.config().gameConfig(),
      false,
      true,
    );
  });
});
