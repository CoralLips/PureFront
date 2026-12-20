import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Side-effect import: the @customElement decorator registers <control-panel>
// when the module is evaluated, and a type-only reference would not evaluate it.
import type { GameUpdates } from "@openfront/engine-api/game/GameTypes";
import { GameUpdateType } from "@openfront/engine-api/game/GameUpdates";
import { EventBus } from "@openfront/shared/EventBus";
import en from "../../../../resources/lang/en.json";
import zh from "../../../../resources/lang/zh-CN.json";
import { goldCoinIcon } from "../../../../src/client/hud/HotbarIcons";
import "../../../../src/client/hud/layers/ControlPanel";
import type { ControlPanel } from "../../../../src/client/hud/layers/ControlPanel";
import {
  AttackRatioEvent,
  FocusStrengthEvent,
} from "../../../../src/client/InputHandler";
import type { UIState } from "../../../../src/client/UIState";
import { UserSettings } from "../../../../src/client/UserSettings";
import type { GameView } from "../../../../src/client/view";

describe("control-panel keybind attack ratio and tick visibility", () => {
  let panel: ControlPanel;
  let uiState: UIState;

  beforeEach(() => {
    document.body.innerHTML = "";
    localStorage.clear();
    // UserSettings' cache is static and survives localStorage.clear().
    new UserSettings().setAttackRatio(0.2);

    panel = document.createElement("control-panel") as ControlPanel;
    uiState = { attackRatio: 0 } as UIState;
    panel.uiState = uiState;
    panel.eventBus = new EventBus();
    panel.game = {
      inSpawnPhase: () => false,
      myPlayer: () => null,
    } as unknown as GameView;
    document.body.appendChild(panel);
    panel.init();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    panel.remove();
  });

  async function startGame(quickPlay: boolean) {
    panel.game = {
      quickPlay,
      inSpawnPhase: () => false,
      myPlayer: () => null,
    } as unknown as GameView;
    panel.eventBus = new EventBus();
    panel.init();
    panel.setVisibile(true);
    await panel.updateComplete;
  }

  function quickSlider(name: string) {
    return panel.querySelector<HTMLInputElement>(
      `[data-quick-slider="${name}"]`,
    )!;
  }

  async function quickHints(copy: Record<string, string> = zh.quick_play) {
    const selector = Object.assign(document.createElement("lang-selector"), {
      translations: Object.fromEntries(
        Object.entries(copy).map(([key, text]) => [`quick_play.${key}`, text]),
      ),
    });
    document.body.appendChild(selector);
    await startGame(true);
    let tick = 0;
    let updates: {
      [K in keyof GameUpdates]?: Omit<GameUpdates[K][number], "type">[];
    } = {};
    Object.assign(panel.game, {
      ticks: () => tick,
      myPlayer: () => ({
        id: () => "me",
        isAlive: () => true,
        troops: () => 20_000,
        outgoingAttacks: () => [],
      }),
      config: () => ({ maxTroops: () => 80_000, troopIncreaseRate: () => 10 }),
      updatesSinceLastTick: () => updates,
    });
    const row = panel.querySelector("[data-quick-activity]")!;
    return async (at: number, events: typeof updates = {}) => {
      tick = at;
      updates = events;
      panel.tick();
      await panel.updateComplete;
      return row.textContent!.trim();
    };
  }

  it("uses separate controls for troop count and live directional bias", async () => {
    new UserSettings().setAttackRatio(0.55);
    await startGame(true);
    const ratio = quickSlider("attackRatio");
    const focus = quickSlider("focusStrength");
    expect(ratio.value).toBe("55");
    expect(focus.value).toBe("20");
    expect(uiState.focusStrength).toBe(20);
    expect([focus.min, focus.max, focus.step]).toEqual(["0", "100", "5"]);
    expect(focus.getAttribute("aria-label")).toBe("quick_play.focus_strength");
    expect(focus.title).toBe("quick_play.focus_tooltip");
    expect(ratio.title).toBe("quick_play.send_hint");
    expect(focus.getAttribute("aria-description")).toBe(focus.title);
    focus.focus();
    focus.value = "0";
    focus.dispatchEvent(new Event("input"));
    expect(uiState.focusStrength).toBe(0);
    expect(uiState.attackRatio).toBe(0.55);
    await panel.updateComplete;
    expect(focus.getAttribute("aria-valuetext")).toContain(
      "quick_play.focus_even",
    );
    expect(document.activeElement).toBe(focus);
    focus.dispatchEvent(new Event("pointerup"));
    expect(document.activeElement).not.toBe(focus);

    panel.eventBus.emit(new AttackRatioEvent(10));
    await panel.updateComplete;
    expect(ratio.value).toBe("65");
    expect(focus.value).toBe("0");
    expect(uiState.focusStrength).toBe(0);
    expect(new UserSettings().attackRatio()).toBe(0.55);
  });

  it.each([
    [zh.quick_play, "均匀", "适中", "密集", "单点"],
    [en.quick_play, "Even", "Medium", "Strong", "Pinpoint"],
  ] as const)(
    "shows the focus endpoints and preserves intermediate labels",
    async (copy, even, medium, strong, point) => {
      const selector = Object.assign(document.createElement("lang-selector"), {
        translations: Object.fromEntries(
          Object.entries(copy).map(([key, text]) => [
            `quick_play.${key}`,
            text,
          ]),
        ),
      });
      document.body.appendChild(selector);
      await startGame(true);
      expect(quickSlider("attackRatio").getAttribute("aria-label")).toBe(
        copy.send_ratio,
      );
      const slider = quickSlider("focusStrength");
      const caption = panel.querySelector(
        'label[for="quick-focus-strength"] span',
      );
      for (const [value, label] of [
        [0, even],
        [50, medium],
        [95, strong],
        [100, point],
      ] as const) {
        slider.value = String(value);
        slider.dispatchEvent(new Event("input"));
        await panel.updateComplete;
        expect(caption?.textContent).toBe(`${value} · ${label}`);
        expect(slider.getAttribute("aria-valuetext")).toBe(
          caption?.textContent,
        );
        expect(uiState.attackRatio).toBe(0.2);
      }
      expect(slider.title).toContain("Shift +");
      expect(slider.title).toContain("Ctrl +");
      expect(slider.title).not.toContain("Alt +");
      selector.remove();
    },
  );

  it("shares wheel and slider focus immediately, steps wheel by 20, clamps and saves it across matches", async () => {
    await startGame(true);
    panel.init();
    panel.setVisibile(true);
    const focus = quickSlider("focusStrength");
    const step = (direction: 1 | -1) =>
      panel.eventBus.emit(new FocusStrengthEvent(direction));

    // Starts at default 20; wheel up moves by 20 to 40.
    step(1);
    expect(uiState.focusStrength).toBe(40);
    await panel.updateComplete;
    expect(focus.value).toBe("40");

    // Snaps cleanly from 50% preset: up -> 60, then down -> 40.
    focus.value = "50";
    focus.dispatchEvent(new Event("input"));
    step(1);
    expect(uiState.focusStrength).toBe(60);
    focus.value = "50";
    focus.dispatchEvent(new Event("input"));
    step(-1);
    expect(uiState.focusStrength).toBe(40);

    // Clamps cleanly at 100 from unaligned slider value 95.
    focus.value = "95";
    focus.dispatchEvent(new Event("input"));
    step(1);
    step(1);
    expect(uiState.focusStrength).toBe(100);
    await panel.updateComplete;
    expect(focus.value).toBe("100");
    expect(localStorage.getItem("territory.focusStrength")).toBe("100");

    // Five wheel steps down reach 0 cleanly (80 -> 60 -> 40 -> 20 -> 0); extra clamps at 0.
    for (let i = 0; i < 6; i++) step(-1);
    expect(uiState.focusStrength).toBe(0);
    expect(uiState.attackRatio).toBe(0.2);
    await panel.updateComplete;
    expect(focus.value).toBe("0");
    expect(localStorage.getItem("territory.focusStrength")).toBe("0");

    await startGame(false);
    step(1);
    expect(uiState.focusStrength).toBeUndefined();
    await startGame(true);
    expect(quickSlider("focusStrength").value).toBe("0");
  });

  it("moves by five in either direction and releases touch focus on cancellation", async () => {
    await startGame(true);
    const focus = quickSlider("focusStrength");
    focus.focus();
    focus.stepUp();
    focus.dispatchEvent(new Event("input"));
    expect(uiState.focusStrength).toBe(25);
    focus.stepDown(2);
    focus.dispatchEvent(new Event("input"));
    expect(uiState.focusStrength).toBe(15);
    await panel.updateComplete;
    expect(focus.getAttribute("aria-valuetext")).toBe(
      "15 · quick_play.focus_light",
    );
    expect(localStorage.getItem("territory.focusStrength")).toBe("15");
    focus.dispatchEvent(new Event("pointercancel"));
    expect(document.activeElement).not.toBe(focus);
  });

  it("restores zero and maximum on the first render, never in a classic game", async () => {
    await startGame(true);
    for (const value of [0, 100]) {
      const focus = quickSlider("focusStrength");
      focus.value = String(value);
      focus.dispatchEvent(new Event("input"));
      await panel.updateComplete;
      expect(localStorage.getItem("territory.focusStrength")).toBe(
        String(value),
      );
      await startGame(false);
      expect(panel.querySelector("[data-quick-slider]")).toBeNull();
      expect(uiState.focusStrength).toBeUndefined();
      await startGame(true);
      expect(uiState.focusStrength).toBe(value);
      expect(quickSlider("focusStrength").value).toBe(String(value));
    }
  });

  it.each(["", " ", "-5", "101", "7", "oops"])(
    "falls back to the quick play default for corrupt stored focus %j",
    async (value) => {
      localStorage.setItem("territory.focusStrength", value);
      await startGame(true);
      expect(uiState.focusStrength).toBe(20);
      expect(quickSlider("focusStrength").value).toBe("20");
    },
  );

  it("keeps direction adjustable when local storage is blocked", async () => {
    const blocked = () => {
      throw new DOMException("blocked", "SecurityError");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
    vi.spyOn(UserSettings.prototype, "attackRatio").mockImplementation(blocked);
    await startGame(true);
    expect(uiState.attackRatio).toBe(0.2);
    expect(uiState.focusStrength).toBe(20);
    const focus = quickSlider("focusStrength");
    focus.value = "45";
    focus.dispatchEvent(new Event("input"));
    await panel.updateComplete;
    expect(uiState.focusStrength).toBe(45);
    expect(focus.value).toBe("45");
  });

  it("stepping up from the 1% floor snaps to 10% instead of 11%", () => {
    // Big decrement clamps to the 1% floor.
    panel.eventBus.emit(new AttackRatioEvent(-100));
    expect(uiState.attackRatio).toBe(0.01);

    // +10 from 1% would land on 11%; it snaps to 10% for consistency.
    panel.eventBus.emit(new AttackRatioEvent(10));
    expect(uiState.attackRatio).toBe(0.1);
  });

  it("normal keybind steps are not snapped", () => {
    panel.eventBus.emit(new AttackRatioEvent(10));
    expect(uiState.attackRatio).toBeCloseTo(0.3);
  });

  it("previews the next order from free troops immediately, including zero available", async () => {
    await startGame(true);
    // One displayed troop is ten engine units. 100K total, 40K already sent.
    let army: ReturnType<GameView["quickArmy"]> = {
      free: 600_000,
      guard: 0,
      attacking: 400_000,
      singleBank: true,
    };
    Object.assign(panel.game, {
      myPlayer: () => ({
        isAlive: () => true,
        troops: () => 1_000_000,
        outgoingAttacks: () => [],
      }),
      quickArmy: () => army,
      config: () => ({
        maxTroops: () => 1_000_000,
        troopIncreaseRate: () => 45,
      }),
      updatesSinceLastTick: () => null,
    });
    panel.tick();
    await panel.updateComplete;
    expect(panel.querySelectorAll("[data-troop-bar]")).toHaveLength(1);
    expect(panel.querySelector("[data-quick-legend]")).toBeNull();
    expect(panel.querySelector("[data-troop-bar]")?.textContent).toContain(
      "60K",
    );
    expect(panel.querySelector("[data-troop-bar]")?.textContent).not.toContain(
      "60K / 100K",
    );
    const ratio = quickSlider("attackRatio");
    ratio.value = "50";
    ratio.dispatchEvent(new Event("input"));
    expect(uiState.attackRatio).toBe(0.5);
    await panel.updateComplete;
    expect(ratio.getAttribute("aria-valuetext")).toBe("50% (30K)");
    expect(
      panel.querySelector('label[for="quick-attack-ratio"]')?.textContent,
    ).toContain("50% (30K)");

    army = { ...army, free: 0, guard: 600_000 };
    panel.tick();
    await panel.updateComplete;
    expect(ratio.getAttribute("aria-valuetext")).toBe("50% (0)");

    army = undefined;
    panel.tick();
    await panel.updateComplete;
    expect(ratio.getAttribute("aria-valuetext")).toBe("50% (50.0K)");
    expect(panel.querySelector("[data-flow-guard-bar]")).toBeNull();
  });

  it.each([true, false])(
    "keeps troop counts and attack ratio in both layouts and only shows usable gold (quickPlay=%s)",
    async (quickPlay) => {
      localStorage.setItem("gamesPlayed", "20");
      const player = {
        id: () => "me",
        isAlive: () => true,
        troops: () => 100_000,
        outgoingAttacks: () => [{ troops: 10_000 }],
        gold: () => 789n,
      };
      panel.game = {
        quickPlay,
        inSpawnPhase: () => false,
        myPlayer: () => player,
        config: () => ({
          maxTroops: () => 250_000,
          troopIncreaseRate: () => 45,
        }),
        updatesSinceLastTick: () => ({
          [GameUpdateType.ConquestEvent]: [{ conquerorId: "me", gold: 50n }],
          [GameUpdateType.QuickRally]: [
            { playerID: "me", densityRatio: 1.7, releasing: false },
          ],
        }),
      } as unknown as GameView;
      panel.eventBus = new EventBus();
      panel.init();
      panel.tick();
      await panel.updateComplete;

      expect(panel.querySelectorAll(`img[src="${goldCoinIcon}"]`)).toHaveLength(
        quickPlay ? 0 : 2,
      );
      expect(panel.querySelectorAll(".gold-gain-pop")).toHaveLength(
        quickPlay ? 0 : 2,
      );
      expect(panel.querySelectorAll("[data-quick-rally]")).toHaveLength(
        quickPlay ? 1 : 0,
      );
      const sliders = panel.querySelectorAll<HTMLInputElement>(
        'input[type="range"][min="1"]',
      );
      expect(sliders).toHaveLength(quickPlay ? 1 : 2);
      sliders[0].value = "35";
      sliders[0].dispatchEvent(new Event("input"));
      expect(uiState.attackRatio).toBeCloseTo(0.35);
      await panel.updateComplete;
      // Quick play shares a single responsive troop bar with opponent hover.
      const layouts = quickPlay
        ? ["[data-troop-bar]"]
        : [".lg\\:hidden", ".lg\\:block"];
      for (const layout of layouts) {
        const contents = panel.querySelector(layout)?.textContent;
        expect(contents).toContain("10.0K");
        expect(contents).toContain("25.0K");
        expect(contents).toContain("+45/s");
      }
      for (const slider of sliders) {
        expect(slider.value).toBe("35");
        const contents = quickPlay
          ? panel.textContent
          : slider.closest(".lg\\:hidden, .lg\\:block")?.textContent;
        expect(contents).toContain("35%");
        expect(contents).toContain("(3.50K)");
      }
    },
  );

  it("separates actual paid captures from growth, other players and the next order", async () => {
    const selector = Object.assign(document.createElement("lang-selector"), {
      translations: { "quick_play.occupation": zh.quick_play.occupation },
    });
    document.body.appendChild(selector);
    await startGame(true);
    let tick = 1;
    let paid = 16;
    let attacking = true;
    Object.assign(panel.game, {
      ticks: () => tick,
      myPlayer: () => ({
        id: () => "me",
        isAlive: () => true,
        troops: () => 25000 + 320 * tick,
        outgoingAttacks: () => (attacking ? [{ troops: 400 }] : []),
      }),
      config: () => ({ maxTroops: () => 80_000, troopIncreaseRate: () => 320 }),
      updatesSinceLastTick: () => ({
        [GameUpdateType.QuickOccupation]: [
          { playerID: "other", tiles: 10, spent: 160 },
          ...(paid ? [{ playerID: "me", tiles: 1, spent: paid }] : []),
        ],
      }),
    });
    const display = async () => {
      panel.tick();
      await panel.updateComplete;
      return panel
        .querySelector("[data-quick-occupation]")
        ?.textContent?.trim();
    };
    expect(await display()).toBe("占领 +1 格 · 累计消耗 1.6 兵");
    expect(await display()).toBe("占领 +1 格 · 累计消耗 1.6 兵");
    attacking = false;
    tick++;
    paid = 24;
    expect(await display()).toBe("占领 +2 格 · 累计消耗 4 兵");
    tick += 2;
    expect(await display()).toBe("占领 +1 格 · 累计消耗 2.4 兵");
    tick += 25;
    paid = 0;
    expect(await display()).toBeUndefined();
  });

  it("shows an enclosure followed by the total cost including its tiles", async () => {
    const display = await quickHints();
    expect(
      await display(0, {
        [GameUpdateType.QuickEnclosure]: [{ playerID: "me", tiles: 20 }],
        [GameUpdateType.QuickOccupation]: [
          { playerID: "me", tiles: 21, spent: 336 },
        ],
      }),
    ).toBe("合围占领 +20 格");
    expect(await display(9)).toBe("合围占领 +20 格");
    expect(await display(10)).toBe("占领 +21 格 · 累计消耗 33.6 兵");
    expect(await display(24)).toBe("占领 +21 格 · 累计消耗 33.6 兵");
    expect(await display(25)).toBe("");
  });

  it("only reports significant local shortfalls and clears them on expiry or restart", async () => {
    const display = await quickHints();
    const gap = { playerID: "me", tiles: 20, cost: 324, missing: 1 };
    const ignored = [
      { ...gap, playerID: "other", missing: 160 },
      { ...gap, tiles: 19 },
    ];
    expect(
      await display(0, { [GameUpdateType.QuickEnclosureShortfall]: ignored }),
    ).toBe("");
    const event = {
      [GameUpdateType.QuickEnclosureShortfall]: [...ignored, gap],
    };
    const warning = "合围时差 0.1 兵 · 点圈内再攻，整圈需 32.4 兵";
    expect(await display(1, event)).toBe(warning);
    expect(
      await display(35, { [GameUpdateType.QuickEnclosureShortfall]: ignored }),
    ).toBe(warning);
    expect(await display(36)).toBe("");
    expect(await display(37, event)).toBe(warning);
    await startGame(true);
    expect(panel.querySelector("[data-quick-shortfall]")).toBeNull();
  });

  it("prioritizes a paid enclosure over a simultaneous shortfall and rally", async () => {
    const display = await quickHints();
    const updates = {
      [GameUpdateType.QuickEnclosureShortfall]: [
        { playerID: "me", tiles: 20, cost: 320, missing: 112 },
      ],
      [GameUpdateType.QuickRally]: [
        { playerID: "me", densityRatio: 2.15, releasing: false },
      ],
    };
    expect(await display(1, updates)).toBe(
      "合围时差 11.2 兵 · 点圈内再攻，整圈需 32 兵",
    );
    expect(
      await display(2, {
        ...updates,
        [GameUpdateType.QuickEnclosure]: [{ playerID: "me", tiles: 20 }],
        [GameUpdateType.QuickOccupation]: [
          { playerID: "me", tiles: 20, spent: 320 },
        ],
      }),
    ).toBe("合围占领 +20 格");
    expect(await display(12)).toBe("占领 +20 格 · 累计消耗 32 兵");
    expect(await display(27)).toBe("");
  });

  it("restores only the paid cost after a shortfall and uses the latest rally reading", async () => {
    const display = await quickHints(en.quick_play);
    const mine = { playerID: "me", densityRatio: 1.7, releasing: false };
    expect(await display(0, { [GameUpdateType.QuickRally]: [mine] })).toBe(
      "Rallying · 1.7× avg. density",
    );
    expect(
      await display(1, {
        [GameUpdateType.QuickEnclosureShortfall]: [
          { playerID: "me", tiles: 20, cost: 320, missing: 13.2 },
        ],
        [GameUpdateType.QuickOccupation]: [
          { playerID: "me", tiles: 2, spent: 32 },
        ],
        [GameUpdateType.QuickRally]: [mine],
      }),
    ).toBe("Push fell short by 1.4. Tap inside to retry (32 troops total).");
    const after = await display(36, {
      [GameUpdateType.QuickRally]: [
        { ...mine, densityRatio: 1.1, releasing: true },
      ],
    });
    expect(after).toContain("Spreading out · 1.1× avg. density");
    expect(after).toContain("+2 tiles · 3.2 spent");
    expect(await display(50)).toBe("+2 tiles · 3.2 troops spent in total");
    expect(await display(51)).toBe("");
  });

  it("does not revive a previous order's cost after an unrelated shortfall", async () => {
    const display = await quickHints();
    await display(0, {
      [GameUpdateType.QuickOccupation]: [
        { playerID: "me", tiles: 1, spent: 16 },
      ],
    });
    await display(24, {
      [GameUpdateType.QuickEnclosureShortfall]: [
        { playerID: "me", tiles: 20, cost: 320, missing: 20 },
      ],
    });
    expect(await display(59)).toBe("");
  });

  it.each([
    [zh.quick_play, "单击自家领土集结重兵", "长按后拖动布防"],
    [
      en.quick_play,
      "Click own land to rally and fortify",
      "hold and drag to guard",
    ],
  ] as const)(
    "keeps guard instructions in the focus tooltip only",
    async (copy, hint, obsoleteHint) => {
      const display = await quickHints(copy);
      expect(await display(1)).toBe("");
      expect(quickSlider("focusStrength").title).toContain(hint);
      expect(quickSlider("focusStrength").title).not.toContain(obsoleteHint);
      expect(panel.textContent).not.toContain(hint);
      expect(panel.querySelectorAll('input[type="range"]')).toHaveLength(2);
      expect(
        panel.querySelector("progress, [role=progressbar], [data-quick-guard]"),
      ).toBeNull();
    },
  );

  it("reports the current rally and release alongside paid tiles without moving focus", async () => {
    const display = await quickHints();
    const focus = quickSlider("focusStrength");
    focus.focus();
    const other = { playerID: "other", densityRatio: 9, releasing: false };
    const mine = { playerID: "me", densityRatio: 2.34, releasing: false };
    const costs = {
      [GameUpdateType.QuickOccupation]: [
        { playerID: "me", tiles: 2, spent: 32 },
      ],
    };
    expect(await display(1, { [GameUpdateType.QuickRally]: [other] })).toBe("");
    const active = await display(2, {
      ...costs,
      [GameUpdateType.QuickRally]: [other, mine],
    });
    expect(active).toContain("集结中 · 兵力密度为平均的 2.3 倍");
    expect(active).toContain("+2 格 · 共耗 3.2 兵");
    expect(panel.querySelector('[role="status"]')!.textContent?.trim()).toBe(
      "",
    );
    const release = await display(3, {
      [GameUpdateType.QuickRally]: [
        { ...mine, releasing: true, densityRatio: 1.16 },
      ],
    });
    expect(release).toContain("回流中 · 兵力密度为平均的 1.2 倍");
    expect(release).toContain("+2 格 · 共耗 3.2 兵");
    expect(await display(4, { [GameUpdateType.QuickRally]: [other] })).toBe(
      "占领 +2 格 · 累计消耗 3.2 兵",
    );
    expect(await display(27, { [GameUpdateType.QuickRally]: [mine] })).toBe(
      "集结中 · 兵力密度为平均的 2.3 倍",
    );
    expect(document.activeElement).toBe(focus);
    expect(focus.value).toBe("20");
    expect(quickSlider("attackRatio").value).toBe("20");
    expect(await display(28)).toBe("");
    await display(29, { [GameUpdateType.QuickRally]: [mine] });
    await startGame(true);
    expect(panel.querySelector("[data-quick-rally]")).toBeNull();
  });

  it("briefly shows significant local enclosures without disturbing the slider", async () => {
    await startGame(true);
    const player = {
      id: () => "me",
      isAlive: () => true,
      troops: () => 20_000,
      outgoingAttacks: () => [],
    };
    let tick = 10;
    let changes: number[] = [];
    Object.assign(panel.game, {
      ticks: () => tick,
      myPlayer: () => player,
      config: () => ({ maxTroops: () => 80_000, troopIncreaseRate: () => 10 }),
      updatesSinceLastTick: () => ({
        [GameUpdateType.QuickEnclosure]: [
          { playerID: "other", tiles: -500 },
          ...changes.map((tiles) => ({ playerID: "me", tiles })),
        ],
      }),
    });
    const focus = quickSlider("focusStrength");
    focus.focus();
    const display = async (...tiles: number[]) => {
      changes = tiles;
      panel.tick();
      await panel.updateComplete;
      return panel.querySelector('[role="status"]')?.textContent?.trim();
    };
    expect(await display(19)).toBe("");
    expect(await display(14, 6)).toBe("quick_play.enclosure_gain");
    expect(document.activeElement).toBe(focus);
    tick += 29;
    expect(await display(-1)).toBe("quick_play.enclosure_gain");
    tick++;
    expect(await display()).toBe("");
    expect(await display(-80)).toBe("quick_play.enclosure_loss");
    await startGame(true);
    expect(panel.textContent).not.toContain("quick_play.enclosure_loss");
  });

  it("switches focus immediately via one-click tactical preset chips", async () => {
    await startGame(true);
    const focus = quickSlider("focusStrength");
    const chip = (value: number) =>
      panel.querySelector<HTMLButtonElement>(
        `[data-quick-focus-preset="${value}"]`,
      )!;

    for (const value of [100, 50, 0] as const) {
      chip(value).click();
      await panel.updateComplete;
      expect(uiState.focusStrength).toBe(value);
      expect(focus.value).toBe(String(value));
      expect(chip(value).getAttribute("aria-pressed")).toBe("true");
    }
  });

  it("tick() hides the panel when there is no local player", () => {
    panel.tick();
    expect((panel as any)._isVisible).toBe(false);
  });

  it("tick() hides the panel once the local player is dead", () => {
    panel.game = {
      inSpawnPhase: () => false,
      myPlayer: () => ({ isAlive: () => false, troops: () => 0 }),
    } as unknown as GameView;
    panel.setVisibile(true);

    panel.tick();

    expect((panel as any)._isVisible).toBe(false);
  });
});
