// @vitest-environment jsdom
import { UnitType } from "@openfront/engine-api/game/GameTypes";
import { EventBus } from "@openfront/shared/EventBus";
import {
  AlternateViewEvent,
  AttackRatioEvent,
  AutoUpgradeEvent,
  CloseViewEvent,
  ConfirmGhostStructureEvent,
  ContextMenuEvent,
  DoBoatAttackEvent,
  DoGroundAttackEvent,
  DoTargetPlayerEvent,
  DragEvent,
  EmojiKeyEvent,
  EmojiTableVisibleEvent,
  FocusStrengthEvent,
  InputHandler,
  MouseDownEvent,
  MouseOverEvent,
  MouseUpEvent,
  RefreshGraphicsEvent,
  ShowChatMenuEvent,
  ShowEmojiMenuEvent,
  TouchLongPressStartEvent,
  UnitSelectionEvent,
  WarshipSelectionBoxCancelEvent,
  WarshipSelectionBoxCompleteEvent,
  WarshipSelectionBoxUpdateEvent,
  ZoomEvent,
} from "../src/client/InputHandler";
import { QuickResultVisibilityEvent } from "../src/client/LobbyEvents";
import { Platform } from "../src/client/Platform";
import { UIState } from "../src/client/UIState";
import { KEYBINDS_KEY, UserSettings } from "../src/client/UserSettings";
import { GameView, PlayerView, UnitView } from "../src/client/view";

class MockPointerEvent {
  button: number;
  clientX: number;
  clientY: number;
  x: number;
  y: number;
  pointerId: number;
  type: string;
  pointerType: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  preventDefault: () => void;

  constructor(type: string, init: any) {
    this.type = type;
    this.button = init.button;
    this.clientX = init.clientX;
    this.clientY = init.clientY;
    this.x = init.x ?? init.clientX;
    this.y = init.y ?? init.clientY;
    this.pointerId = init.pointerId;
    this.pointerType = init.pointerType ?? "mouse";
    this.ctrlKey = init.ctrlKey ?? false;
    this.shiftKey = init.shiftKey ?? false;
    this.preventDefault = vi.fn();
  }
}

global.PointerEvent = MockPointerEvent as any;

function dispatchDomPointer(
  target: EventTarget,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  x: number,
  y: number,
  pointerId = 1,
  pointerType = "mouse",
  buttons = type === "pointerdown" || type === "pointermove" ? 1 : 0,
): void {
  const event = new Event(type, { bubbles: true, composed: true });
  Object.assign(event, {
    button: type === "pointermove" ? -1 : 0,
    buttons,
    clientX: x,
    clientY: y,
    x,
    y,
    pointerId,
    pointerType,
  });
  target.dispatchEvent(event);
}

describe("InputHandler AutoUpgrade", () => {
  let inputHandler: InputHandler;
  let mockGameView: GameView;
  let eventBus: EventBus;
  let mockCanvas: HTMLCanvasElement;
  let testSettings: UserSettings;

  beforeEach(() => {
    testSettings = new UserSettings();
    testSettings.removeCached(KEYBINDS_KEY, false);

    mockGameView = {
      inSpawnPhase: () => false,
      myPlayer: () => ({ isAlive: () => true }),
    } as GameView;
    mockCanvas = document.createElement("canvas");
    mockCanvas.width = 800;
    mockCanvas.height = 600;

    eventBus = new EventBus();

    inputHandler = new InputHandler(
      mockGameView,
      {
        attackRatio: 20,
        ghostStructure: null,
        rocketDirectionUp: true,
        upgradeMultiplier: 1,
      },
      mockCanvas,
      eventBus,
    );
  });

  const beginTrackedPointer = (x: number, y: number, pointerId = 1) => {
    inputHandler["onPointerDown"](
      new PointerEvent("pointerdown", {
        button: 0,
        clientX: x,
        clientY: y,
        pointerId,
      }),
    );
    inputHandler["lastPointerDownX"] = x;
    inputHandler["lastPointerDownY"] = y;
  };

  afterEach(() => {
    inputHandler.destroy();
  });

  function wheel(options: WheelEventInit) {
    const event = new WheelEvent("wheel", { ...options, cancelable: true });
    mockCanvas.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  }

  test("classic games keep Alt zoom, Shift ratio and ignore physical Ctrl+wheel", () => {
    inputHandler.initialize();
    const emit = vi.spyOn(eventBus, "emit");
    wheel({ altKey: true, deltaY: -100 });
    wheel({ shiftKey: true, deltaY: 100 });
    wheel({ ctrlKey: true, deltaY: 3 });
    window.dispatchEvent(
      new KeyboardEvent("keydown", { code: "ControlLeft", ctrlKey: true }),
    );
    wheel({ ctrlKey: true, deltaY: -100 });
    wheel({ ctrlKey: true, deltaY: 3 });
    expect(emit.mock.calls.map(([event]) => event)).toEqual([
      new ZoomEvent(0, 0, -100),
      new AttackRatioEvent(-testSettings.attackRatioIncrement()),
      new ZoomEvent(0, 0, 30),
    ]);
  });

  test("classic mouse panning still starts on the first move", () => {
    inputHandler.initialize();
    const drag = vi.fn();
    eventBus.on(DragEvent, drag);
    dispatchDomPointer(mockCanvas, "pointerdown", 10, 20);
    dispatchDomPointer(window, "pointermove", 12, 21);
    expect(drag).toHaveBeenCalledExactlyOnceWith(new DragEvent(2, 1));
  });

  describe("Quick play", () => {
    beforeEach(() => {
      Object.assign(mockGameView, { quickPlay: true });
      inputHandler["userSettings"].leftClickOpensMenu = () => true;
      inputHandler.initialize();
    });

    test.each(["ControlLeft", "ControlRight"])(
      "%s+wheel changes focus only and releases back to ordinary zoom",
      (code) => {
        const emit = vi.spyOn(eventBus, "emit");
        window.dispatchEvent(
          new KeyboardEvent("keydown", { code, ctrlKey: true }),
        );
        wheel({ ctrlKey: true, deltaY: -100 });
        wheel({ ctrlKey: true, deltaX: 100 });
        wheel({ ctrlKey: true, deltaY: -2 });
        wheel({ ctrlKey: true, deltaY: 0 });
        window.dispatchEvent(new KeyboardEvent("keyup", { code }));
        wheel({ deltaY: 100 });
        wheel({ ctrlKey: true, deltaY: -2 });
        expect(emit.mock.calls.map(([event]) => event)).toEqual([
          new FocusStrengthEvent(1),
          new FocusStrengthEvent(-1),
          new FocusStrengthEvent(1),
          new ZoomEvent(0, 0, 100),
          new ZoomEvent(0, 0, -20),
        ]);
      },
    );

    test("Shift alone changes the ratio by the configured step on either axis", () => {
      const emit = vi.spyOn(eventBus, "emit");
      vi.spyOn(
        inputHandler["userSettings"],
        "attackRatioIncrement",
      ).mockReturnValue(7);
      wheel({ shiftKey: true, deltaY: -100 });
      wheel({ shiftKey: true, deltaX: 100 });
      wheel({ shiftKey: true, deltaY: 0 });
      wheel({ shiftKey: true, altKey: true, deltaY: 100 });
      wheel({ shiftKey: true, metaKey: true, deltaY: 100 });
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "ControlLeft", ctrlKey: true }),
      );
      wheel({ ctrlKey: true, shiftKey: true, deltaY: 100 });
      wheel({ ctrlKey: true, altKey: true, deltaY: 100 });
      wheel({ ctrlKey: true, metaKey: true, deltaY: 100 });
      expect(emit.mock.calls.map(([event]) => event)).toEqual([
        new AttackRatioEvent(7),
        new AttackRatioEvent(-7),
      ]);
    });

    test("Alt is no longer captured and Alt+wheel zooms normally", () => {
      const emit = vi.spyOn(eventBus, "emit");
      for (const type of ["keydown", "keyup"]) {
        const event = new KeyboardEvent(type, {
          code: "AltLeft",
          altKey: type === "keydown",
          cancelable: true,
        });
        window.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
        if (type === "keydown") wheel({ altKey: true, deltaY: -100 });
      }
      expect(emit).toHaveBeenCalledExactlyOnceWith(new ZoomEvent(0, 0, -100));
    });

    test("a pinch after blur still zooms and synthetic browser zoom is ignored", () => {
      const emit = vi.spyOn(eventBus, "emit");
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "ControlRight", ctrlKey: true }),
      );
      window.dispatchEvent(new Event("blur"));
      wheel({ ctrlKey: true, clientX: 20, clientY: 30, deltaY: 3 });
      wheel({ ctrlKey: true, deltaY: 100 });
      expect(emit).toHaveBeenCalledExactlyOnceWith(new ZoomEvent(20, 30, 30));
    });

    test("a focused text field blocks both wheel shortcuts even if Ctrl was held", () => {
      const input = document.createElement("input");
      document.body.append(input);
      try {
        const emit = vi.spyOn(eventBus, "emit");
        window.dispatchEvent(
          new KeyboardEvent("keydown", { code: "ControlLeft", ctrlKey: true }),
        );
        input.focus();
        wheel({ ctrlKey: true, deltaY: -100 });
        input.dispatchEvent(
          new KeyboardEvent("keyup", { code: "ControlLeft", bubbles: true }),
        );
        wheel({ shiftKey: true, deltaY: 100 });
        expect(emit).not.toHaveBeenCalled();
        expect(inputHandler["activeKeys"].has("ControlLeft")).toBe(false);
      } finally {
        input.remove();
      }
    });

    test("dialogs own the keyboard without leaving a held map key stuck", () => {
      const sidebar = Object.assign(
        document.createElement("game-right-sidebar"),
        { quickDialogOpen: false },
      );
      inputHandler.uiState.quickDialogOpen = () => sidebar.quickDialogOpen;
      document.body.append(sidebar);
      try {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { code: "ArrowRight" }),
        );
        window.dispatchEvent(
          new KeyboardEvent("keydown", { code: "ControlLeft", ctrlKey: true }),
        );
        expect(inputHandler["activeKeys"].has("ArrowRight")).toBe(true);
        sidebar.quickDialogOpen = true;
        const emit = vi.spyOn(eventBus, "emit");
        wheel({ ctrlKey: true, deltaY: -100 });
        wheel({ shiftKey: true, deltaY: 100 });
        for (const code of [
          "ArrowRight",
          "KeyG",
          "KeyP",
          "KeyT",
          "Escape",
          "Enter",
        ]) {
          for (const type of ["keydown", "keyup"]) {
            const event = new KeyboardEvent(type, { code, cancelable: true });
            window.dispatchEvent(event);
            expect(event.defaultPrevented).toBe(false);
          }
        }
        expect(emit).not.toHaveBeenCalled();
        expect(inputHandler["activeKeys"].size).toBe(0);
        sidebar.quickDialogOpen = false;
        window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyG" }));
        expect(emit).toHaveBeenCalledWith(expect.any(DoGroundAttackEvent));
      } finally {
        sidebar.remove();
      }
    });

    test("quick bindings never mutate the settings object, including on a rebind", () => {
      const settings = inputHandler["userSettings"];
      const bindings = Object.freeze({
        ...settings.keybinds(false),
        resetGfx: "KeyL",
      });
      vi.spyOn(settings, "keybinds").mockReturnValue(bindings);
      inputHandler.initialize();
      inputHandler["onKeybindsChanged"]();
      expect(inputHandler["keybinds"].resetGfx).toBeUndefined();
      expect(bindings.resetGfx).toBe("KeyL");
      Object.assign(mockGameView, { quickPlay: false });
      inputHandler.initialize();
      expect(inputHandler["keybinds"].resetGfx).toBe("KeyL");
    });

    test("slider arrows do not pan the map and release previous movement", () => {
      const slider = document.createElement("input");
      slider.type = "range";
      slider.setAttribute("data-quick-slider", "focusStrength");
      document.body.append(slider);
      try {
        const key = (type: string) =>
          new KeyboardEvent(type, { code: "ArrowRight", bubbles: true });
        slider.dispatchEvent(key("keydown"));
        expect(inputHandler["activeKeys"].has("ArrowRight")).toBe(false);
        window.dispatchEvent(key("keydown"));
        expect(inputHandler["activeKeys"].has("ArrowRight")).toBe(true);
        slider.dispatchEvent(key("keyup"));
        expect(inputHandler["activeKeys"].has("ArrowRight")).toBe(false);
      } finally {
        slider.remove();
      }
    });

    test.each(["mouse", "touch"])(
      "%s sends one map click even with menu modifiers",
      (type) => {
        const emit = vi.spyOn(eventBus, "emit");
        window.dispatchEvent(
          new KeyboardEvent("keydown", { code: "ControlLeft" }),
        );
        window.dispatchEvent(new KeyboardEvent("keydown", { code: "AltLeft" }));
        dispatchDomPointer(mockCanvas, "pointerdown", 10, 20, 1, type);
        dispatchDomPointer(window, "pointerup", 10, 20, 1, type);
        expect(emit.mock.calls.map(([event]) => event.constructor)).toEqual([
          MouseDownEvent,
          MouseUpEvent,
        ]);
      },
    );

    test("right and middle clicks do not open menus, upgrade, or attack", () => {
      const emit = vi.spyOn(eventBus, "emit");
      const menu = new MouseEvent("contextmenu", { cancelable: true });
      mockCanvas.dispatchEvent(menu);
      inputHandler["onPointerDown"](
        new PointerEvent("pointerdown", { button: 1 }),
      );
      expect(menu.defaultPrevented).toBe(true);
      expect(emit).not.toHaveBeenCalled();
    });

    test("keeps land attack and ratio controls without unit, building, or diplomacy shortcuts", () => {
      const emit = vi.spyOn(eventBus, "emit");
      const press = (code: string) => {
        window.dispatchEvent(new KeyboardEvent("keydown", { code }));
        window.dispatchEvent(new KeyboardEvent("keyup", { code }));
      };
      for (const code of [
        "Digit1",
        "Numpad7",
        "KeyB",
        "KeyX",
        "KeyF",
        "KeyR",
        "KeyK",
        "KeyL",
        "KeyN",
        "KeyU",
      ]) {
        press(code);
      }
      expect(inputHandler.uiState.ghostStructure).toBeNull();
      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "KeyR", altKey: true }),
      );
      expect(emit).not.toHaveBeenCalled();
      press("KeyG");
      press("KeyT");
      press("KeyY");
      mockCanvas.dispatchEvent(
        new WheelEvent("wheel", { shiftKey: true, deltaY: 10 }),
      );
      expect(emit.mock.calls.map(([event]) => event.constructor)).toEqual([
        DoGroundAttackEvent,
        AttackRatioEvent,
        AttackRatioEvent,
        AttackRatioEvent,
      ]);
    });

    test("long press, Shift+drag back to the origin, pinch, and cancel never attack or select ships", () => {
      const emit = vi.spyOn(eventBus, "emit");
      const down = () =>
        dispatchDomPointer(mockCanvas, "pointerdown", 10, 20, 1, "touch");
      const up = () =>
        dispatchDomPointer(window, "pointerup", 10, 20, 1, "touch");
      vi.useFakeTimers();
      try {
        down();
        vi.advanceTimersByTime(1000);
        up();
      } finally {
        vi.useRealTimers();
      }
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "ShiftLeft" }));
      down();
      dispatchDomPointer(window, "pointermove", 40, 20, 1, "touch");
      up();
      down();
      dispatchDomPointer(mockCanvas, "pointerdown", 50, 20, 2, "touch");
      dispatchDomPointer(window, "pointermove", 80, 20, 2, "touch");
      up();
      dispatchDomPointer(window, "pointerup", 80, 20, 2, "touch");
      down();
      dispatchDomPointer(window, "pointercancel", 10, 20, 1, "touch");
      down();
      up();
      expect(mockCanvas.style.cursor).toBe("");
      expect(emit.mock.calls.map(([event]) => event.constructor)).toEqual([
        MouseDownEvent,
        MouseDownEvent,
        DragEvent,
        MouseDownEvent,
        ZoomEvent,
        MouseDownEvent,
        MouseDownEvent,
        MouseUpEvent,
      ]);
    });

    describe("guard brush", () => {
      const paint = vi.fn();
      const tap = vi.fn();
      const drag = vi.fn();
      const tileAt = (x: number) => (x >= 0 && x < 100 ? x : null);
      const down = (type = "mouse", x = 0) =>
        dispatchDomPointer(mockCanvas, "pointerdown", x, 20, 1, type);
      const move = (x: number) =>
        dispatchDomPointer(window, "pointermove", x, 20);
      const up = (type = "mouse", x = 0) =>
        dispatchDomPointer(window, "pointerup", x, 20, 1, type);
      beforeEach(() => {
        paint.mockClear();
        tap.mockClear();
        drag.mockClear();
        eventBus.on(MouseUpEvent, tap);
        eventBus.on(DragEvent, drag);
        inputHandler.initialize({ tileAt, paint });
        vi.useFakeTimers();
      });
      afterEach(() => {
        inputHandler.destroy();
        vi.useRealTimers();
      });

      test.each(["mouse", "touch"])(
        "%s keeps a short tap and paints tile zero without any hold indicator",
        (type) => {
          const indicator = vi.fn();
          eventBus.on(TouchLongPressStartEvent, indicator);
          down(type);
          vi.advanceTimersByTime(399);
          up(type);
          expect(tap).toHaveBeenCalledOnce();
          expect(paint).not.toHaveBeenCalled();
          down(type);
          vi.advanceTimersByTime(400);
          expect(paint).toHaveBeenCalledExactlyOnceWith(0, "start");
          expect(mockCanvas.childElementCount).toBe(0);
          vi.advanceTimersByTime(3000);
          expect(paint).toHaveBeenCalledTimes(30);
          expect(mockCanvas.childElementCount).toBe(0);
          expect(mockCanvas.style.cursor).toBe("");
          expect(indicator).not.toHaveBeenCalled();
          vi.advanceTimersByTime(900);
          expect(paint).toHaveBeenCalledTimes(31);
          move(50);
          vi.advanceTimersByTime(100);
          expect(paint).toHaveBeenLastCalledWith(50, "move");
          up(type, 50);
          vi.advanceTimersByTime(2000);
          expect(paint).toHaveBeenCalledTimes(32);
          expect(tap).toHaveBeenCalledOnce();
          expect(drag).not.toHaveBeenCalled();
        },
      );

      test("samples the latest tile, breaks off land even between samples, and flushes a new endpoint", () => {
        down();
        vi.advanceTimersByTime(400);
        move(10);
        move(20);
        expect(paint).toHaveBeenCalledOnce();
        vi.advanceTimersByTime(100);
        move(101);
        move(40);
        vi.advanceTimersByTime(100);
        move(101);
        vi.advanceTimersByTime(500);
        up("mouse", 55);
        expect(paint.mock.calls).toEqual([
          [0, "start"],
          [20, "move"],
          [40, "resume"],
          [55, "resume"],
        ]);
        expect(tap).not.toHaveBeenCalled();
        expect(drag).not.toHaveBeenCalled();
      });

      test("checks a newly opened dialog before committing a pending hold", () => {
        let open = false;
        inputHandler.uiState.quickDialogOpen = () => open;
        down();
        vi.advanceTimersByTime(399);
        open = true;
        vi.advanceTimersByTime(1);
        up();
        expect(paint).not.toHaveBeenCalled();
        expect(tap).not.toHaveBeenCalled();
        open = false;
        down();
        up();
        expect(tap).toHaveBeenCalledOnce();
      });

      test("jitter before a guard hold updates the brush origin without panning", () => {
        down();
        move(4);
        vi.advanceTimersByTime(400);
        up("mouse", 4);
        expect(paint).toHaveBeenCalledExactlyOnceWith(4, "start");
        expect(drag).not.toHaveBeenCalled();
        expect(tap).not.toHaveBeenCalled();
      });

      test.each([0, 2])(
        "losing the primary mouse button (buttons=%i) abandons the press",
        (buttons) => {
          down();
          dispatchDomPointer(
            window,
            "pointermove",
            15,
            20,
            1,
            "mouse",
            buttons,
          );
          vi.advanceTimersByTime(500);
          up();
          expect(drag).not.toHaveBeenCalled();
          expect(paint).not.toHaveBeenCalled();
          expect(tap).not.toHaveBeenCalled();
          down();
          up();
          expect(tap).toHaveBeenCalledOnce();
        },
      );

      test("pans at 10px and keeps panning back to the origin without arming a hold", () => {
        down();
        move(9);
        expect(drag).not.toHaveBeenCalled();
        move(10);
        expect(drag).toHaveBeenCalledExactlyOnceWith(new DragEvent(10, 0));
        move(7);
        move(0);
        expect(drag.mock.calls).toEqual([
          [new DragEvent(10, 0)],
          [new DragEvent(-3, 0)],
          [new DragEvent(-7, 0)],
        ]);
        vi.advanceTimersByTime(500);
        up();
        expect(paint).not.toHaveBeenCalled();
        expect(tap).not.toHaveBeenCalled();
        down();
        move(2);
        up("mouse", 2);
        expect(tap).toHaveBeenCalledExactlyOnceWith(new MouseUpEvent(2, 20));
        expect(drag).toHaveBeenCalledTimes(3);
      });

      test("a touch starting outside cannot arm a guard hold by moving onto land", () => {
        down("touch", 101);
        dispatchDomPointer(window, "pointermove", 99, 20, 1, "touch");
        expect(drag).toHaveBeenCalledExactlyOnceWith(new DragEvent(-2, 0));
        vi.advanceTimersByTime(900);
        up("touch", 99);
        expect(paint).not.toHaveBeenCalled();
        expect(tap).not.toHaveBeenCalled();
      });

      test("a pass-through HUD tap still clicks but cannot start a stroke", () => {
        const toast = document.createElement("div");
        toast.setAttribute("data-game-input-pass-through", "");
        document.body.append(toast);
        try {
          dispatchDomPointer(toast, "pointerdown", 10, 20);
          dispatchDomPointer(toast, "pointerup", 10, 20);
          dispatchDomPointer(toast, "pointerdown", 10, 20, 1, "touch");
          vi.advanceTimersByTime(1000);
          dispatchDomPointer(toast, "pointerup", 10, 20, 1, "touch");
          expect(tap).toHaveBeenCalledOnce();
          expect(paint).not.toHaveBeenCalled();
        } finally {
          toast.remove();
        }
      });

      test("wheel zoom cancels a pending hold and a hidden page cancels an active one", () => {
        down();
        mockCanvas.dispatchEvent(new WheelEvent("wheel", { deltaY: 100 }));
        vi.advanceTimersByTime(500);
        up();
        expect(paint).not.toHaveBeenCalled();
        down();
        vi.advanceTimersByTime(400);
        const hidden = vi
          .spyOn(document, "hidden", "get")
          .mockReturnValue(true);
        try {
          document.dispatchEvent(new Event("visibilitychange"));
        } finally {
          hidden.mockRestore();
        }
        vi.advanceTimersByTime(500);
        up();
        expect(paint).toHaveBeenCalledOnce();
        expect(tap).not.toHaveBeenCalled();
      });

      test("trackpad zoom interrupts painting without losing subsequent pinch deltas", () => {
        const zoom = vi.fn();
        eventBus.on(ZoomEvent, zoom);
        const gesture = (type: string, scale: number) =>
          mockCanvas.dispatchEvent(
            Object.assign(new Event(type), { scale, clientX: 20, clientY: 20 }),
          );
        down();
        vi.advanceTimersByTime(400);
        gesture("gesturestart", 1);
        gesture("gesturechange", 1.1);
        gesture("gesturechange", 1.2);
        gesture("gestureend", 1.2);
        vi.advanceTimersByTime(500);
        up();
        expect(zoom).toHaveBeenCalledTimes(2);
        expect(paint).toHaveBeenCalledOnce();
        expect(tap).not.toHaveBeenCalled();
      });

      test("rechecks ownership at recognition and on stationary samples", () => {
        let owned = true;
        inputHandler.initialize({ tileAt: () => (owned ? 0 : null), paint });
        down();
        owned = false;
        vi.advanceTimersByTime(500);
        up();
        expect(paint).not.toHaveBeenCalled();
        expect(tap).not.toHaveBeenCalled();
        owned = true;
        down();
        vi.advanceTimersByTime(400);
        owned = false;
        vi.advanceTimersByTime(500);
        owned = true;
        vi.advanceTimersByTime(100);
        up();
        expect(paint.mock.calls).toEqual([
          [0, "start"],
          [0, "resume"],
        ]);
      });

      test.each([200, 500])(
        "a pinch at %ims cancels the hold and still zooms",
        (delay) => {
          const zoom = vi.fn();
          eventBus.on(ZoomEvent, zoom);
          down("touch");
          vi.advanceTimersByTime(delay);
          const count = paint.mock.calls.length;
          dispatchDomPointer(mockCanvas, "pointerdown", 10, 20, 2, "touch");
          dispatchDomPointer(window, "pointermove", 30, 20, 2, "touch");
          vi.advanceTimersByTime(1000);
          up("touch");
          dispatchDomPointer(window, "pointerup", 30, 20, 2, "touch");
          expect(zoom).toHaveBeenCalledOnce();
          expect(paint).toHaveBeenCalledTimes(count);
          expect(tap).not.toHaveBeenCalled();
        },
      );

      test.each(["cancel", "blur", "pause", "result", "escape", "destroy"])(
        "%s drops the active stroke without a final order or click",
        (reason) => {
          down();
          vi.advanceTimersByTime(400);
          if (reason === "cancel")
            dispatchDomPointer(window, "pointercancel", 0, 20);
          if (reason === "blur") window.dispatchEvent(new Event("blur"));
          if (reason === "pause") {
            inputHandler.setQuickPaused(true);
            down();
            vi.advanceTimersByTime(500);
            inputHandler.setQuickPaused(false);
          }
          if (reason === "result")
            eventBus.emit(new QuickResultVisibilityEvent(true));
          if (reason === "escape")
            window.dispatchEvent(
              new KeyboardEvent("keydown", { code: "Escape" }),
            );
          if (reason === "destroy") inputHandler.destroy();
          up("mouse", 45);
          vi.advanceTimersByTime(1000);
          expect(paint).toHaveBeenCalledExactlyOnceWith(0, "start");
          expect(tap).not.toHaveBeenCalled();
        },
      );

      test("double-click own land immediately starts a quick fortified stroke without panning", () => {
        down("mouse", 10);
        vi.advanceTimersByTime(80);
        up("mouse", 10);
        expect(tap).toHaveBeenCalledOnce();
        expect(paint).not.toHaveBeenCalled();

        vi.advanceTimersByTime(150);
        down("mouse", 12);
        expect(paint).toHaveBeenCalledExactlyOnceWith(12, "quick");

        up("mouse", 12);
        expect(tap).toHaveBeenCalledOnce();
        expect(drag).not.toHaveBeenCalled();
      });

      test("double-click and drag paints a continuous defense line immediately", () => {
        down("mouse", 10);
        vi.advanceTimersByTime(60);
        up("mouse", 10);

        vi.advanceTimersByTime(120);
        down("mouse", 10);
        expect(paint).toHaveBeenCalledExactlyOnceWith(10, "quick");

        move(35);
        vi.advanceTimersByTime(100);
        up("mouse", 50);

        expect(paint.mock.calls).toEqual([
          [10, "quick"],
          [35, "move"],
          [50, "move"],
        ]);
        expect(drag).not.toHaveBeenCalled();
        expect(tap).toHaveBeenCalledOnce();
      });

      test("double-click outside own land emits normal taps and never paints", () => {
        down("mouse", 120);
        vi.advanceTimersByTime(60);
        up("mouse", 120);
        vi.advanceTimersByTime(120);
        down("mouse", 120);
        vi.advanceTimersByTime(60);
        up("mouse", 120);
        expect(paint).not.toHaveBeenCalled();
        expect(tap).toHaveBeenCalledTimes(2);
      });
    });
  });

  describe("Middle Mouse Button Handling", () => {
    test("should emit AutoUpgradeEvent on middle mouse button press", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");

      const pointerEvent = new PointerEvent("pointerdown", {
        button: 1,
        clientX: 150,
        clientY: 250,
        pointerId: 1,
      });

      inputHandler["onPointerDown"](pointerEvent);

      expect(mockEmit).toHaveBeenCalledWith(
        expect.objectContaining({
          x: 150,
          y: 250,
        }),
      );
    });

    test("should emit MouseDownEvent on left mouse button press instead of AutoUpgradeEvent", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");

      const pointerEvent = new PointerEvent("pointerdown", {
        button: 0,
        clientX: 150,
        clientY: 250,
        pointerId: 1,
      });

      inputHandler["onPointerDown"](pointerEvent);

      expect(mockEmit).toHaveBeenCalledWith(
        expect.objectContaining({
          x: 150,
          y: 250,
        }),
      );

      const calls = mockEmit.mock.calls;
      const lastCall = calls[calls.length - 1];
      expect(lastCall[0]).not.toBeInstanceOf(AutoUpgradeEvent);
    });

    test("should not emit AutoUpgradeEvent on right mouse button press", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");

      const pointerEvent = new PointerEvent("pointerdown", {
        button: 2,
        clientX: 150,
        clientY: 250,
        pointerId: 1,
      });

      inputHandler["onPointerDown"](pointerEvent);

      expect(mockEmit).not.toHaveBeenCalledWith(
        expect.objectContaining({
          x: 150,
          y: 250,
        }),
      );
    });

    test("should handle multiple middle mouse button presses", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");

      const pointerEvent1 = new PointerEvent("pointerdown", {
        button: 1,
        clientX: 100,
        clientY: 200,
        pointerId: 1,
      });
      inputHandler["onPointerDown"](pointerEvent1);

      const pointerEvent2 = new PointerEvent("pointerdown", {
        button: 1,
        clientX: 300,
        clientY: 400,
        pointerId: 2,
      });
      inputHandler["onPointerDown"](pointerEvent2);

      expect(mockEmit).toHaveBeenCalledTimes(2);
      expect(mockEmit).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          x: 100,
          y: 200,
        }),
      );
      expect(mockEmit).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          x: 300,
          y: 400,
        }),
      );
    });

    test("should handle middle mouse button press with zero coordinates", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");

      const pointerEvent = new PointerEvent("pointerdown", {
        button: 1,
        clientX: 0,
        clientY: 0,
        pointerId: 1,
      });

      inputHandler["onPointerDown"](pointerEvent);

      expect(mockEmit).toHaveBeenCalledWith(
        expect.objectContaining({
          x: 0,
          y: 0,
        }),
      );
    });

    test("should handle middle mouse button press with negative coordinates", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");

      const pointerEvent = new PointerEvent("pointerdown", {
        button: 1,
        clientX: -100,
        clientY: -200,
        pointerId: 1,
      });

      inputHandler["onPointerDown"](pointerEvent);

      expect(mockEmit).toHaveBeenCalledWith(
        expect.objectContaining({
          x: -100,
          y: -200,
        }),
      );
    });

    test("should handle middle mouse button press with decimal coordinates", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");

      const pointerEvent = new PointerEvent("pointerdown", {
        button: 1,
        clientX: 100.5,
        clientY: 200.7,
        pointerId: 1,
      });

      inputHandler["onPointerDown"](pointerEvent);

      expect(mockEmit).toHaveBeenCalledWith(
        expect.objectContaining({
          x: 100.5,
          y: 200.7,
        }),
      );
    });
  });

  describe("Spawn Phase Handling", () => {
    test("should emit MouseUpEvent and not ContextMenuEvent on left click release during spawn phase", () => {
      mockGameView.inSpawnPhase = () => true;
      const mockEmit = vi.spyOn(eventBus, "emit");

      inputHandler["userSettings"].leftClickOpensMenu = () => true;

      const pointerEvent = new PointerEvent("pointerup", {
        button: 0,
        clientX: 150,
        clientY: 250,
        pointerId: 1,
      });
      beginTrackedPointer(149, 249);

      inputHandler["onPointerUp"](pointerEvent);

      expect(mockEmit).toHaveBeenCalledWith(
        expect.objectContaining({
          x: 150,
          y: 250,
        }),
      );
      const emittedTypes = mockEmit.mock.calls.map(
        (call) => call[0].constructor.name,
      );
      expect(emittedTypes).toContain("MouseUpEvent");
      expect(emittedTypes).not.toContain("ContextMenuEvent");
    });

    test("should suppress/ignore context menu events during spawn phase", () => {
      mockGameView.inSpawnPhase = () => true;
      const mockEmit = vi.spyOn(eventBus, "emit");

      const mouseEvent = new MouseEvent("contextmenu", {
        clientX: 150,
        clientY: 250,
      });
      const preventDefaultSpy = vi.spyOn(mouseEvent, "preventDefault");

      inputHandler["onContextMenu"](mouseEvent);

      expect(preventDefaultSpy).toHaveBeenCalled();
      const emittedTypes = mockEmit.mock.calls.map(
        (call) => call[0].constructor.name,
      );
      expect(emittedTypes).not.toContain("ContextMenuEvent");
    });
  });

  describe("Ctrl+left click (#4918)", () => {
    let isMacDescriptor: PropertyDescriptor | undefined;

    function setIsMac(value: boolean) {
      Object.defineProperty(Platform, "isMac", {
        configurable: true,
        value,
      });
    }

    function fireLeftPointerUp(ctrlKey: boolean) {
      const shared = {
        button: 0 as const,
        pointerId: 1,
        ctrlKey,
      };
      // Matching pointerdown required: onPointerUp returns early unless
      // pointerDown is set and pointers has this pointerId.
      inputHandler["onPointerDown"](
        new PointerEvent("pointerdown", {
          ...shared,
          clientX: 149,
          clientY: 249,
        }),
      );
      inputHandler["onPointerUp"](
        new PointerEvent("pointerup", {
          ...shared,
          clientX: 150,
          clientY: 250,
        }),
      );
    }

    beforeEach(() => {
      isMacDescriptor = Object.getOwnPropertyDescriptor(Platform, "isMac");
      inputHandler["userSettings"].leftClickOpensMenu = () => false;
    });

    afterEach(() => {
      if (isMacDescriptor) {
        Object.defineProperty(Platform, "isMac", isMacDescriptor);
      }
    });

    test("on Mac, should not emit MouseUpEvent on ctrl+left release (secondary-click)", () => {
      setIsMac(true);
      const mockEmit = vi.spyOn(eventBus, "emit");

      fireLeftPointerUp(true);

      const emittedTypes = mockEmit.mock.calls.map(
        (call) => call[0].constructor.name,
      );
      expect(emittedTypes).not.toContain("MouseUpEvent");
      expect(emittedTypes).not.toContain("ContextMenuEvent");
      expect(emittedTypes).not.toContain("ShowBuildMenuEvent");
    });

    test("should still emit MouseUpEvent on plain left release", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");

      fireLeftPointerUp(false);

      const emittedTypes = mockEmit.mock.calls.map(
        (call) => call[0].constructor.name,
      );
      expect(emittedTypes).toContain("MouseUpEvent");
    });

    test("Win/Linux: ctrl+left still opens the build menu when Control is held", () => {
      setIsMac(false);
      inputHandler["keybinds"].buildMenuModifier = "ControlLeft";
      inputHandler["activeKeys"].add("ControlLeft");

      const mockEmit = vi.spyOn(eventBus, "emit");
      fireLeftPointerUp(true);

      const emittedTypes = mockEmit.mock.calls.map(
        (call) => call[0].constructor.name,
      );
      expect(emittedTypes).toContain("ShowBuildMenuEvent");
      expect(emittedTypes).not.toContain("MouseUpEvent");
    });

    test("Win/Linux: Right Ctrl+left still attacks (not a dead click)", () => {
      setIsMac(false);
      inputHandler["keybinds"].buildMenuModifier = "ControlLeft";
      inputHandler["activeKeys"].add("ControlRight");

      const mockEmit = vi.spyOn(eventBus, "emit");
      fireLeftPointerUp(true);

      const emittedTypes = mockEmit.mock.calls.map(
        (call) => call[0].constructor.name,
      );
      expect(emittedTypes).toContain("MouseUpEvent");
      expect(emittedTypes).not.toContain("ShowBuildMenuEvent");
    });

    test("Mac: ctrl+left does not open build menu even if rebound to ControlLeft", () => {
      setIsMac(true);
      inputHandler["keybinds"].buildMenuModifier = "ControlLeft";
      inputHandler["activeKeys"].add("ControlLeft");

      const mockEmit = vi.spyOn(eventBus, "emit");
      fireLeftPointerUp(true);

      const emittedTypes = mockEmit.mock.calls.map(
        (call) => call[0].constructor.name,
      );
      expect(emittedTypes).not.toContain("ShowBuildMenuEvent");
      expect(emittedTypes).not.toContain("MouseUpEvent");
    });

    test("Mac: cmd+left still opens the build menu", () => {
      setIsMac(true);
      inputHandler["keybinds"].buildMenuModifier = "MetaLeft";
      inputHandler["activeKeys"].add("MetaLeft");

      const mockEmit = vi.spyOn(eventBus, "emit");
      fireLeftPointerUp(false);

      const emittedTypes = mockEmit.mock.calls.map(
        (call) => call[0].constructor.name,
      );
      expect(emittedTypes).toContain("ShowBuildMenuEvent");
      expect(emittedTypes).not.toContain("MouseUpEvent");
    });

    test("Mac: ctrl+left during spawn still emits MouseUpEvent", () => {
      setIsMac(true);
      mockGameView.inSpawnPhase = () => true;
      const mockEmit = vi.spyOn(eventBus, "emit");

      fireLeftPointerUp(true);

      const emittedTypes = mockEmit.mock.calls.map(
        (call) => call[0].constructor.name,
      );
      expect(emittedTypes).toContain("MouseUpEvent");
    });

    test("onContextMenu still opens the radial after ctrl+left", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");

      const mouseEvent = new MouseEvent("contextmenu", {
        clientX: 150,
        clientY: 250,
      });
      inputHandler["onContextMenu"](mouseEvent);

      const emittedTypes = mockEmit.mock.calls.map(
        (call) => call[0].constructor.name,
      );
      expect(emittedTypes).toContain("ContextMenuEvent");
    });
  });

  describe("Left-click menu with ghost structure (#4789)", () => {
    test("should emit MouseUpEvent and not ContextMenuEvent when placing a ghost structure with left-click menu enabled", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");

      inputHandler["userSettings"].leftClickOpensMenu = () => true;
      inputHandler["uiState"].ghostStructure = UnitType.City;

      const pointerEvent = new PointerEvent("pointerup", {
        button: 0,
        clientX: 150,
        clientY: 250,
        pointerId: 1,
      });
      beginTrackedPointer(149, 249);

      inputHandler["onPointerUp"](pointerEvent);

      const emittedTypes = mockEmit.mock.calls.map(
        (call) => call[0].constructor.name,
      );
      expect(emittedTypes).toContain("MouseUpEvent");
      expect(emittedTypes).not.toContain("ContextMenuEvent");
    });

    test("should emit MouseUpEvent and not ContextMenuEvent when placing a warship with left-click menu enabled", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");

      inputHandler["userSettings"].leftClickOpensMenu = () => true;
      inputHandler["uiState"].ghostStructure = UnitType.Warship;

      const pointerEvent = new PointerEvent("pointerup", {
        button: 0,
        clientX: 150,
        clientY: 250,
        pointerId: 1,
      });
      beginTrackedPointer(149, 249);

      inputHandler["onPointerUp"](pointerEvent);

      const emittedTypes = mockEmit.mock.calls.map(
        (call) => call[0].constructor.name,
      );
      expect(emittedTypes).toContain("MouseUpEvent");
      expect(emittedTypes).not.toContain("ContextMenuEvent");
    });

    test("should still emit ContextMenuEvent on left click release when no ghost structure is active", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");

      inputHandler["userSettings"].leftClickOpensMenu = () => true;
      expect(inputHandler["uiState"].ghostStructure).toBeNull();

      const pointerEvent = new PointerEvent("pointerup", {
        button: 0,
        clientX: 150,
        clientY: 250,
        pointerId: 1,
      });
      beginTrackedPointer(149, 249);

      inputHandler["onPointerUp"](pointerEvent);

      const emittedTypes = mockEmit.mock.calls.map(
        (call) => call[0].constructor.name,
      );
      expect(emittedTypes).toContain("ContextMenuEvent");
      expect(emittedTypes).not.toContain("MouseUpEvent");
    });
  });

  describe("Pointer Event Handling", () => {
    test("passes a toast tap through to the game input", () => {
      const mouseDown = vi.fn();
      const mouseUp = vi.fn();
      eventBus.on(MouseDownEvent, mouseDown);
      eventBus.on(MouseUpEvent, mouseUp);
      inputHandler["userSettings"].leftClickOpensMenu = () => false;
      inputHandler.initialize();
      const toast = document.createElement("div");
      toast.setAttribute("data-game-input-pass-through", "");
      document.body.appendChild(toast);

      dispatchDomPointer(toast, "pointerdown", 100, 100);
      dispatchDomPointer(toast, "pointerup", 101, 101);
      toast.remove();

      expect(mouseDown).toHaveBeenCalledOnce();
      expect(mouseUp).toHaveBeenCalledOnce();
    });

    test("cancels game input when a toast interaction becomes a drag", () => {
      const mouseUp = vi.fn();
      eventBus.on(MouseUpEvent, mouseUp);
      inputHandler["userSettings"].leftClickOpensMenu = () => false;
      inputHandler.initialize();
      const toast = document.createElement("div");
      toast.setAttribute("data-game-input-pass-through", "");
      document.body.appendChild(toast);

      dispatchDomPointer(toast, "pointerdown", 100, 100);
      dispatchDomPointer(toast, "pointermove", 110, 100);
      dispatchDomPointer(toast, "pointerup", 180, 100);
      toast.remove();

      expect(inputHandler["pointerDown"]).toBe(false);
      expect(inputHandler["pointers"].size).toBe(0);
      expect(mouseUp).not.toHaveBeenCalled();
    });

    test("does not convert a cancelled toast gesture into a game tap", () => {
      const mouseUp = vi.fn();
      eventBus.on(MouseUpEvent, mouseUp);
      inputHandler["userSettings"].leftClickOpensMenu = () => false;
      inputHandler.initialize();
      const toast = document.createElement("div");
      toast.setAttribute("data-game-input-pass-through", "");
      document.body.appendChild(toast);

      dispatchDomPointer(toast, "pointerdown", 100, 100);
      dispatchDomPointer(toast, "pointercancel", 101, 101);
      toast.remove();

      expect(inputHandler["pointerDown"]).toBe(false);
      expect(inputHandler["pointers"].size).toBe(0);
      expect(mouseUp).not.toHaveBeenCalled();
    });

    test("preserves an existing map pointer when a toast tap ends", () => {
      const mouseUp = vi.fn();
      eventBus.on(MouseUpEvent, mouseUp);
      inputHandler["userSettings"].leftClickOpensMenu = () => false;
      inputHandler.initialize();
      const toast = document.createElement("div");
      toast.setAttribute("data-game-input-pass-through", "");
      document.body.appendChild(toast);

      dispatchDomPointer(mockCanvas, "pointerdown", 20, 20, 1);
      dispatchDomPointer(toast, "pointerdown", 100, 100, 2);
      dispatchDomPointer(toast, "pointerup", 101, 101, 2);

      expect(inputHandler["pointerDown"]).toBe(true);
      expect(inputHandler["pointers"].size).toBe(1);
      expect(inputHandler["pointers"].has(1)).toBe(true);
      expect(mouseUp).not.toHaveBeenCalled();

      dispatchDomPointer(window, "pointerup", 20, 20, 1);
      toast.remove();

      expect(mouseUp).toHaveBeenCalledOnce();
    });

    test("preserves an existing map pointer when a toast drag starts", () => {
      const mouseUp = vi.fn();
      eventBus.on(MouseUpEvent, mouseUp);
      inputHandler["userSettings"].leftClickOpensMenu = () => false;
      inputHandler.initialize();
      const toast = document.createElement("div");
      toast.setAttribute("data-game-input-pass-through", "");
      document.body.appendChild(toast);

      dispatchDomPointer(mockCanvas, "pointerdown", 20, 20, 1);
      dispatchDomPointer(toast, "pointerdown", 100, 100, 2);
      dispatchDomPointer(toast, "pointermove", 104, 100, 2);

      expect(inputHandler["pointers"].size).toBe(2);

      dispatchDomPointer(toast, "pointermove", 110, 100, 2);

      expect(inputHandler["pointerDown"]).toBe(true);
      expect(inputHandler["pointers"].size).toBe(1);
      expect(inputHandler["pointers"].has(1)).toBe(true);
      expect(inputHandler["pointers"].has(2)).toBe(false);

      dispatchDomPointer(window, "pointerup", 20, 20, 1);
      toast.remove();

      expect(mouseUp).toHaveBeenCalledOnce();
    });

    test("should ignore a pointerup without a matching canvas pointerdown", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");

      inputHandler["onPointerUp"](
        new PointerEvent("pointerup", {
          button: 0,
          clientX: 150,
          clientY: 250,
          pointerId: 1,
        }),
      );

      expect(mockEmit).not.toHaveBeenCalled();
    });

    test("should ignore HUD pointer movement while a map pointer is down", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");
      inputHandler["userSettings"].leftClickOpensMenu = () => false;
      beginTrackedPointer(100, 100, 1);
      mockEmit.mockClear();

      inputHandler["onPointerMove"](
        new PointerEvent("pointermove", {
          button: -1,
          clientX: 400,
          clientY: 400,
          pointerId: 2,
        }),
      );
      inputHandler["onPointerUp"](
        new PointerEvent("pointerup", {
          button: 0,
          clientX: 400,
          clientY: 400,
          pointerId: 2,
        }),
      );

      expect(mockEmit).not.toHaveBeenCalled();
      expect(inputHandler["pointerDown"]).toBe(true);
      expect(inputHandler["pointers"].has(1)).toBe(true);
      expect(inputHandler["pointers"].has(2)).toBe(false);
    });

    test("should handle pointer events with different pointer IDs", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");

      const pointerEvent1 = new PointerEvent("pointerdown", {
        button: 1,
        clientX: 100,
        clientY: 200,
        pointerId: 1,
      });
      inputHandler["onPointerDown"](pointerEvent1);

      const pointerEvent2 = new PointerEvent("pointerdown", {
        button: 1,
        clientX: 300,
        clientY: 400,
        pointerId: 2,
      });
      inputHandler["onPointerDown"](pointerEvent2);

      expect(mockEmit).toHaveBeenCalledTimes(2);
    });

    test("should handle pointer events with same pointer ID", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");

      const pointerEvent1 = new PointerEvent("pointerdown", {
        button: 1,
        clientX: 100,
        clientY: 200,
        pointerId: 1,
      });
      inputHandler["onPointerDown"](pointerEvent1);

      const pointerEvent2 = new PointerEvent("pointerdown", {
        button: 1,
        clientX: 300,
        clientY: 400,
        pointerId: 1,
      });
      inputHandler["onPointerDown"](pointerEvent2);

      expect(mockEmit).toHaveBeenCalledTimes(2);
    });
  });

  describe("Edge Cases", () => {
    test("should handle very large coordinates", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");

      const pointerEvent = new PointerEvent("pointerdown", {
        button: 1,
        clientX: Number.MAX_SAFE_INTEGER,
        clientY: Number.MAX_SAFE_INTEGER,
        pointerId: 1,
      });

      inputHandler["onPointerDown"](pointerEvent);

      expect(mockEmit).toHaveBeenCalledWith(
        expect.objectContaining({
          x: Number.MAX_SAFE_INTEGER,
          y: Number.MAX_SAFE_INTEGER,
        }),
      );
    });

    test("should handle very small coordinates", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");

      const pointerEvent = new PointerEvent("pointerdown", {
        button: 1,
        clientX: Number.MIN_SAFE_INTEGER,
        clientY: Number.MIN_SAFE_INTEGER,
        pointerId: 1,
      });

      inputHandler["onPointerDown"](pointerEvent);

      expect(mockEmit).toHaveBeenCalledWith(
        expect.objectContaining({
          x: Number.MIN_SAFE_INTEGER,
          y: Number.MIN_SAFE_INTEGER,
        }),
      );
    });

    test("should handle NaN coordinates", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");

      const pointerEvent = new PointerEvent("pointerdown", {
        button: 1,
        clientX: NaN,
        clientY: NaN,
        pointerId: 1,
      });

      inputHandler["onPointerDown"](pointerEvent);

      expect(mockEmit).toHaveBeenCalledWith(
        expect.objectContaining({
          x: NaN,
          y: NaN,
        }),
      );
    });

    test("should handle Infinity coordinates", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");

      const pointerEvent = new PointerEvent("pointerdown", {
        button: 1,
        clientX: Infinity,
        clientY: -Infinity,
        pointerId: 1,
      });

      inputHandler["onPointerDown"](pointerEvent);

      expect(mockEmit).toHaveBeenCalledWith(
        expect.objectContaining({
          x: Infinity,
          y: -Infinity,
        }),
      );
    });
  });

  describe("Integration with Event Bus", () => {
    test("should allow event listeners to receive AutoUpgradeEvents", () => {
      const mockListener = vi.fn();

      eventBus.on(AutoUpgradeEvent, mockListener);

      const pointerEvent = new PointerEvent("pointerdown", {
        button: 1,
        clientX: 150,
        clientY: 250,
        pointerId: 1,
      });
      inputHandler["onPointerDown"](pointerEvent);

      expect(mockListener).toHaveBeenCalledWith(
        expect.objectContaining({
          x: 150,
          y: 250,
        }),
      );
    });

    test("should allow multiple listeners for AutoUpgradeEvent", () => {
      const mockListener1 = vi.fn();
      const mockListener2 = vi.fn();

      eventBus.on(AutoUpgradeEvent, mockListener1);
      eventBus.on(AutoUpgradeEvent, mockListener2);

      const pointerEvent = new PointerEvent("pointerdown", {
        button: 1,
        clientX: 150,
        clientY: 250,
        pointerId: 1,
      });
      inputHandler["onPointerDown"](pointerEvent);

      expect(mockListener1).toHaveBeenCalledWith(
        expect.objectContaining({
          x: 150,
          y: 250,
        }),
      );
      expect(mockListener2).toHaveBeenCalledWith(
        expect.objectContaining({
          x: 150,
          y: 250,
        }),
      );
    });

    test("should not call unsubscribed listeners", () => {
      const mockListener = vi.fn();

      eventBus.on(AutoUpgradeEvent, mockListener);
      eventBus.off(AutoUpgradeEvent, mockListener);

      const pointerEvent = new PointerEvent("pointerdown", {
        button: 1,
        clientX: 150,
        clientY: 250,
        pointerId: 1,
      });
      inputHandler["onPointerDown"](pointerEvent);

      expect(mockListener).not.toHaveBeenCalled();
    });
  });

  describe("Keybinds JSON parsing", () => {
    test("loads arrow movement and zoom fallback keys as configurable defaults", () => {
      inputHandler.initialize();

      expect((inputHandler as any).keybinds.moveUpArrow).toBe("ArrowUp");
      expect((inputHandler as any).keybinds.moveLeftArrow).toBe("ArrowLeft");
      expect((inputHandler as any).keybinds.moveDownArrow).toBe("ArrowDown");
      expect((inputHandler as any).keybinds.moveRightArrow).toBe("ArrowRight");
      expect((inputHandler as any).keybinds.zoomOutMinus).toBe("Minus");
      expect((inputHandler as any).keybinds.zoomOutNumpad).toBe(
        "NumpadSubtract",
      );
      expect((inputHandler as any).keybinds.zoomInEqual).toBe("Equal");
      expect((inputHandler as any).keybinds.zoomInNumpad).toBe("NumpadAdd");
    });

    test("parses nested object values and flattens them to strings", () => {
      const nested = {
        moveUp: { key: "moveUp", value: "KeyZ" },
      };
      testSettings.setKeybinds(nested);

      inputHandler.initialize();

      expect((inputHandler as any).keybinds.moveUp).toBe("KeyZ");
    });

    test("accepts legacy string values", () => {
      testSettings.setKeybinds({ moveUp: "KeyX" });

      inputHandler.initialize();

      expect((inputHandler as any).keybinds.moveUp).toBe("KeyX");
    });

    test("ignores non-string values and preserves defaults, removes 'Null' for unbound keys", () => {
      const mixed = {
        moveUp: { key: "moveUp", value: null },
        moveLeft: "Null",
      };
      testSettings.setKeybinds(mixed);

      inputHandler.initialize();

      expect((inputHandler as any).keybinds.moveUp).toBe("KeyW");
      // "Null" entries are removed entirely to indicate unbound keybind
      expect((inputHandler as any).keybinds.moveLeft).toBeUndefined();
    });

    test("handles invalid JSON gracefully and warns", () => {
      const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
      testSettings.setKeybinds("not a json");

      inputHandler.initialize();

      expect(spy).toHaveBeenCalled();
      // default remains when parsing fails
      expect((inputHandler as any).keybinds.moveUp).toBe("KeyW");
      spy.mockRestore();
    });
  });

  describe("Enter key confirm ghost structure", () => {
    let uiState: UIState;

    beforeEach(() => {
      uiState = {
        attackRatio: 20,
        ghostStructure: null,
        rocketDirectionUp: true,
      } as UIState;
      inputHandler = new InputHandler(
        mockGameView,
        uiState,
        mockCanvas,
        eventBus,
      );
      inputHandler.initialize();
    });

    test("emits ConfirmGhostStructureEvent on Enter when ghost structure is set", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");
      uiState.ghostStructure = UnitType.City;

      window.dispatchEvent(new KeyboardEvent("keydown", { code: "Enter" }));

      expect(mockEmit).toHaveBeenCalledWith(
        expect.any(ConfirmGhostStructureEvent),
      );
    });

    test("emits ConfirmGhostStructureEvent on NumpadEnter when ghost structure is set", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");
      uiState.ghostStructure = UnitType.Factory;

      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "NumpadEnter" }),
      );

      expect(mockEmit).toHaveBeenCalledWith(
        expect.any(ConfirmGhostStructureEvent),
      );
    });

    test("does not emit ConfirmGhostStructureEvent on Enter when no ghost structure", () => {
      const mockEmit = vi.spyOn(eventBus, "emit");
      expect(uiState.ghostStructure).toBeNull();

      window.dispatchEvent(new KeyboardEvent("keydown", { code: "Enter" }));

      const confirmCalls = mockEmit.mock.calls.filter(
        (call) => call[0] instanceof ConfirmGhostStructureEvent,
      );
      expect(confirmCalls).toHaveLength(0);
    });
  });

  describe("Numpad number keys for build keybinds", () => {
    beforeEach(() => {
      inputHandler.destroy();
      const uiState: UIState = {
        attackRatio: 20,
        ghostStructure: null,
        rocketDirectionUp: true,
      } as UIState;
      inputHandler = new InputHandler(
        mockGameView,
        uiState,
        mockCanvas,
        eventBus,
      );
      inputHandler.initialize();
    });

    test("Numpad1 sets ghost structure to City when buildCity is Digit1", () => {
      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "Numpad1", key: "1" }),
      );
      expect(inputHandler["uiState"].ghostStructure).toBe(UnitType.City);
    });

    test("Numpad5 sets ghost structure to MissileSilo when buildMissileSilo is Digit5", () => {
      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "Numpad5", key: "5" }),
      );
      expect(inputHandler["uiState"].ghostStructure).toBe(UnitType.MissileSilo);
    });

    test("Numpad0 sets ghost structure to MIRV when buildMIRV is Digit0", () => {
      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "Numpad0", key: "0" }),
      );
      expect(inputHandler["uiState"].ghostStructure).toBe(UnitType.MIRV);
    });

    test("does not set ghost structure when the player is dead", () => {
      mockGameView.myPlayer = () =>
        ({ isAlive: () => false }) as unknown as PlayerView;

      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "Numpad1", key: "1" }),
      );

      expect(inputHandler["uiState"].ghostStructure).toBeNull();
    });
  });

  describe("Digit keys still set ghost structure when bound to Numpad", () => {
    beforeEach(() => {
      inputHandler.destroy();
      testSettings.setKeybinds({
        buildCity: "Numpad1",
        buildMIRV: "Numpad0",
      });
      const uiState: UIState = {
        attackRatio: 20,
        ghostStructure: null,
        rocketDirectionUp: true,
      } as UIState;
      inputHandler = new InputHandler(
        mockGameView,
        uiState,
        mockCanvas,
        eventBus,
      );
      inputHandler.initialize();
    });
    test("Digit1 sets ghost structure to City when buildCity is Numpad1", () => {
      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "Digit1", key: "1" }),
      );
      expect(inputHandler["uiState"].ghostStructure).toBe(UnitType.City);
    });
    test("Digit0 sets ghost structrue to MIRV when buildMIRV is Numpad0", () => {
      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "Digit0", key: "0" }),
      );
      expect(inputHandler["uiState"].ghostStructure).toBe(UnitType.MIRV);
    });
  });

  describe("InputHandler keybind registry", () => {
    function makeHandler() {
      return new InputHandler(
        {} as any, // gameView
        {} as any, // uiState
        document.createElement("div"), // canvas
        {} as any, // eventBus
      );
    }

    test("two actions bound to the same key are both kept (no overwrite)", () => {
      const ih = makeHandler() as any;
      ih.keybindAndEvent = [];
      ih.addKeybindAndEvent("KeyX", () => {});
      ih.addKeybindAndEvent("KeyX", () => {});

      const entries = ih.keybindAndEvent.filter(
        ([k]: [string, unknown]) => k === "KeyX",
      );
      expect(entries.length).toBe(2); // would have been 1 with the old Map
    });
  });
  describe("Build keybind two-phase matching (exact code first, then digit/Numpad alias)", () => {
    beforeEach(() => {
      inputHandler.destroy();
      const uiState: UIState = {
        attackRatio: 20,
        ghostStructure: null,
        rocketDirectionUp: true,
      } as UIState;
      inputHandler = new InputHandler(
        mockGameView,
        uiState,
        mockCanvas,
        eventBus,
      );
      inputHandler.initialize();
    });

    test("exact code match wins: Digit1 sets City when buildCity=Digit1 and buildFactory=Numpad1", () => {
      testSettings.setKeybinds({
        buildCity: "Digit1",
        buildFactory: "Numpad1",
      });
      inputHandler.destroy();
      const uiState: UIState = {
        attackRatio: 20,
        ghostStructure: null,
        rocketDirectionUp: true,
      } as UIState;
      inputHandler = new InputHandler(
        mockGameView,
        uiState,
        mockCanvas,
        eventBus,
      );
      inputHandler.initialize();

      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "Digit1", key: "1" }),
      );

      expect(inputHandler["uiState"].ghostStructure).toBe(UnitType.City);
    });

    test("exact code match wins: Numpad1 sets Factory when buildCity=Digit1 and buildFactory=Numpad1", () => {
      testSettings.setKeybinds({
        buildCity: "Digit1",
        buildFactory: "Numpad1",
      });
      inputHandler.destroy();
      const uiState: UIState = {
        attackRatio: 20,
        ghostStructure: null,
        rocketDirectionUp: true,
      } as UIState;
      inputHandler = new InputHandler(
        mockGameView,
        uiState,
        mockCanvas,
        eventBus,
      );
      inputHandler.initialize();

      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "Numpad1", key: "1" }),
      );

      expect(inputHandler["uiState"].ghostStructure).toBe(UnitType.Factory);
    });

    test("digit alias used when no exact match: Numpad1 sets City when only buildCity=Digit1", () => {
      testSettings.setKeybinds({ buildCity: "Digit1" });
      inputHandler.destroy();
      const uiState: UIState = {
        attackRatio: 20,
        ghostStructure: null,
        rocketDirectionUp: true,
      } as UIState;
      inputHandler = new InputHandler(
        mockGameView,
        uiState,
        mockCanvas,
        eventBus,
      );
      inputHandler.initialize();

      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "Numpad1", key: "1" }),
      );

      expect(inputHandler["uiState"].ghostStructure).toBe(UnitType.City);
    });
  });

  describe("Shift+ keybind support", () => {
    let uiState: UIState;

    beforeEach(() => {
      inputHandler.destroy();
      uiState = {
        attackRatio: 20,
        ghostStructure: null,
        rocketDirectionUp: true,
      } as UIState;
    });

    test("Shift+Digit1 sets City when buildCity is bound to Shift+Digit1", () => {
      testSettings.setKeybinds({ buildCity: "Shift+Digit1" });
      inputHandler = new InputHandler(
        mockGameView,
        uiState,
        mockCanvas,
        eventBus,
      );
      inputHandler.initialize();

      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "Digit1", shiftKey: true }),
      );

      expect(uiState.ghostStructure).toBe(UnitType.City);
    });

    test("plain Digit1 does NOT trigger buildCity when bound to Shift+Digit1", () => {
      testSettings.setKeybinds({ buildCity: "Shift+Digit1" });
      inputHandler = new InputHandler(
        mockGameView,
        uiState,
        mockCanvas,
        eventBus,
      );
      inputHandler.initialize();

      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "Digit1", shiftKey: false }),
      );

      expect(uiState.ghostStructure).toBeNull();
    });

    test("Shift+KeyB triggers boatAttack when bound to Shift+KeyB", () => {
      testSettings.setKeybinds({ boatAttack: "Shift+KeyB" });
      inputHandler = new InputHandler(
        mockGameView,
        uiState,
        mockCanvas,
        eventBus,
      );
      inputHandler.initialize();

      const mockEmit = vi.spyOn(eventBus, "emit");
      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "KeyB", shiftKey: true }),
      );

      const emittedTypes = mockEmit.mock.calls.map(
        (call) => call[0].constructor.name,
      );
      expect(emittedTypes).toContain("DoBoatAttackEvent");
    });

    test("plain KeyB does NOT trigger boatAttack when bound to Shift+KeyB", () => {
      testSettings.setKeybinds({ boatAttack: "Shift+KeyB" });
      inputHandler = new InputHandler(
        mockGameView,
        uiState,
        mockCanvas,
        eventBus,
      );
      inputHandler.initialize();

      const mockEmit = vi.spyOn(eventBus, "emit");
      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "KeyB", shiftKey: false }),
      );

      const emittedTypes = mockEmit.mock.calls.map(
        (call) => call[0].constructor.name,
      );
      expect(emittedTypes).not.toContain("DoBoatAttackEvent");
    });

    test("Shift+Digit1 and Digit1 can be bound to different actions without conflict", () => {
      testSettings.setKeybinds({
        buildCity: "Digit1",
        buildFactory: "Shift+Digit1",
      });
      inputHandler = new InputHandler(
        mockGameView,
        uiState,
        mockCanvas,
        eventBus,
      );
      inputHandler.initialize();

      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "Digit1", shiftKey: false }),
      );
      expect(uiState.ghostStructure).toBe(UnitType.City);

      uiState.ghostStructure = null;

      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "Digit1", shiftKey: true }),
      );
      expect(uiState.ghostStructure).toBe(UnitType.Factory);
    });

    test("Numpad alias works with Shift+Digit keybind", () => {
      testSettings.setKeybinds({ buildCity: "Shift+Digit1" });
      inputHandler = new InputHandler(
        mockGameView,
        uiState,
        mockCanvas,
        eventBus,
      );
      inputHandler.initialize();

      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "Numpad1", shiftKey: true }),
      );

      expect(uiState.ghostStructure).toBe(UnitType.City);
    });
  });

  describe("Target player keybind", () => {
    beforeEach(() => {
      inputHandler.destroy();
      inputHandler = new InputHandler(
        mockGameView,
        {
          attackRatio: 20,
          ghostStructure: null,
          rocketDirectionUp: true,
          upgradeMultiplier: 1,
        },
        mockCanvas,
        eventBus,
      );
      inputHandler.initialize();
    });

    afterEach(() => {
      new UserSettings().removeCached(KEYBINDS_KEY, false);
    });

    test("N targets the player under the cursor", () => {
      const targets: DoTargetPlayerEvent[] = [];
      eventBus.on(DoTargetPlayerEvent, (e) => targets.push(e));

      window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyN" }));

      expect(targets).toHaveLength(1);
      // No tile: the runner uses the one under the cursor.
      expect(targets[0].tile).toBeUndefined();
    });
  });

  describe("Quick chat keybind", () => {
    beforeEach(() => {
      inputHandler.destroy();
      inputHandler = new InputHandler(
        mockGameView,
        {
          attackRatio: 20,
          ghostStructure: null,
          rocketDirectionUp: true,
          upgradeMultiplier: 1,
        },
        mockCanvas,
        eventBus,
      );
      inputHandler.initialize();
    });

    afterEach(() => {
      new UserSettings().removeCached(KEYBINDS_KEY, false);
    });

    test("R opens quick chat at the last mouse position", () => {
      const chats: ShowChatMenuEvent[] = [];
      const refreshes: RefreshGraphicsEvent[] = [];
      eventBus.on(ShowChatMenuEvent, (e) => chats.push(e));
      eventBus.on(RefreshGraphicsEvent, (e) => refreshes.push(e));

      window.dispatchEvent(
        new MouseEvent("mousemove", { clientX: 50, clientY: 60 }),
      );
      window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyR" }));

      expect(chats).toHaveLength(1);
      expect(chats[0].x).toBe(50);
      expect(chats[0].y).toBe(60);
      expect(refreshes).toHaveLength(0);
    });

    test("Alt+R resets graphics without opening quick chat", () => {
      const chats: ShowChatMenuEvent[] = [];
      const refreshes: RefreshGraphicsEvent[] = [];
      eventBus.on(ShowChatMenuEvent, (e) => chats.push(e));
      eventBus.on(RefreshGraphicsEvent, (e) => refreshes.push(e));

      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "KeyR", altKey: true }),
      );

      expect(chats).toHaveLength(0);
      expect(refreshes).toHaveLength(1);
    });

    test("Ctrl+R and Cmd+R don't open quick chat", () => {
      const chats: ShowChatMenuEvent[] = [];
      eventBus.on(ShowChatMenuEvent, (e) => chats.push(e));

      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "KeyR", ctrlKey: true }),
      );
      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "KeyR", metaKey: true }),
      );

      expect(chats).toHaveLength(0);
    });

    test("Shift+R resets graphics when altKey is bound to ShiftRight", () => {
      new UserSettings().setKeybinds({
        altKey: { value: "ShiftRight", key: "Shift" },
      });

      const chats: ShowChatMenuEvent[] = [];
      const refreshes: RefreshGraphicsEvent[] = [];
      eventBus.on(ShowChatMenuEvent, (e) => chats.push(e));
      eventBus.on(RefreshGraphicsEvent, (e) => refreshes.push(e));

      window.dispatchEvent(
        new KeyboardEvent("keyup", { code: "KeyR", shiftKey: true }),
      );

      expect(chats).toHaveLength(0);
      expect(refreshes).toHaveLength(1);
    });
  });

  describe("Emoji menu keybind", () => {
    beforeEach(() => {
      inputHandler.destroy();
      inputHandler = new InputHandler(
        mockGameView,
        {
          attackRatio: 20,
          ghostStructure: null,
          rocketDirectionUp: true,
          upgradeMultiplier: 1,
        },
        mockCanvas,
        eventBus,
      );
      inputHandler.initialize();
    });

    afterEach(() => {
      new UserSettings().removeCached(KEYBINDS_KEY, false);
    });

    test("F opens the emoji menu at the last mouse position", () => {
      const emitted: ShowEmojiMenuEvent[] = [];
      eventBus.on(ShowEmojiMenuEvent, (e) => emitted.push(e));

      window.dispatchEvent(
        new MouseEvent("mousemove", { clientX: 120, clientY: 340 }),
      );
      // Opens on keydown, not keyup like most keybinds.
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyF" }));
      expect(emitted).toHaveLength(1);
      window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyF" }));

      expect(emitted).toHaveLength(1);
      expect(emitted[0].x).toBe(120);
      expect(emitted[0].y).toBe(340);
    });

    test("F closes the emoji table when it is already open", () => {
      const opened: ShowEmojiMenuEvent[] = [];
      const closed: CloseViewEvent[] = [];
      eventBus.on(ShowEmojiMenuEvent, (e) => opened.push(e));
      eventBus.on(CloseViewEvent, (e) => closed.push(e));
      eventBus.emit(new EmojiTableVisibleEvent(true));

      window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyF" }));
      window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyF" }));

      expect(opened).toHaveLength(0);
      expect(closed).toHaveLength(1);
    });

    test("favorite keys pick a favorites slot instead of zooming while the table is open", () => {
      const emojiKeys: EmojiKeyEvent[] = [];
      eventBus.on(EmojiKeyEvent, (e) => emojiKeys.push(e));
      eventBus.emit(new EmojiTableVisibleEvent(true));

      window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyQ" }));
      expect(inputHandler["activeKeys"].has("KeyQ")).toBe(false);
      window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyQ" }));
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyD" }));
      window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyD" }));

      expect(emojiKeys.map((e) => e.slot)).toEqual([0, 5]);
    });

    test("keys without an emoji keep their keybind while the table is open", () => {
      const emojiKeys: EmojiKeyEvent[] = [];
      const boatAttacks: DoBoatAttackEvent[] = [];
      eventBus.on(EmojiKeyEvent, (e) => emojiKeys.push(e));
      eventBus.on(DoBoatAttackEvent, (e) => boatAttacks.push(e));
      eventBus.emit(new EmojiTableVisibleEvent(true));

      window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyB" }));
      window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyB" }));

      expect(emojiKeys).toHaveLength(0);
      expect(boatAttacks).toHaveLength(1);
    });

    test("camera keys are not held while the table is open", () => {
      eventBus.emit(new EmojiTableVisibleEvent(true));
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW" }));
      expect(inputHandler["activeKeys"].has("KeyW")).toBe(false);
    });

    test("typing F then W quickly sends the W favorite without panning", () => {
      const emojiKeys: EmojiKeyEvent[] = [];
      eventBus.on(EmojiKeyEvent, (e) => emojiKeys.push(e));
      // Stand in for the emoji table opening.
      eventBus.on(ShowEmojiMenuEvent, () =>
        eventBus.emit(new EmojiTableVisibleEvent(true)),
      );

      // W goes down before F comes up.
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyF" }));
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW" }));
      expect(inputHandler["activeKeys"].has("KeyW")).toBe(false);
      window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyF" }));
      window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyW" }));

      expect(emojiKeys.map((e) => e.slot)).toEqual([1]);
    });

    test("opening the table stops a held camera key, and releasing it sends nothing", () => {
      const emojiKeys: EmojiKeyEvent[] = [];
      eventBus.on(EmojiKeyEvent, (e) => emojiKeys.push(e));
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW" }));
      expect(inputHandler["activeKeys"].has("KeyW")).toBe(true);

      eventBus.emit(new EmojiTableVisibleEvent(true));
      expect(inputHandler["activeKeys"].has("KeyW")).toBe(false);
      window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyW" }));

      expect(emojiKeys).toHaveLength(0);
    });

    test("keybinds fire normally once the table closes", () => {
      const boatAttacks: DoBoatAttackEvent[] = [];
      eventBus.on(DoBoatAttackEvent, (e) => boatAttacks.push(e));
      eventBus.emit(new EmojiTableVisibleEvent(true));
      eventBus.emit(new EmojiTableVisibleEvent(false));

      window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyB" }));

      expect(boatAttacks).toHaveLength(1);
    });
  });
});

describe("Warship box selection (Shift+drag)", () => {
  let inputHandler: InputHandler;
  let eventBus: EventBus;
  let mockCanvas: HTMLCanvasElement;
  let uiState: UIState;

  beforeEach(() => {
    const mockGameView = { inSpawnPhase: () => false } as GameView;
    mockCanvas = document.createElement("canvas");
    eventBus = new EventBus();
    uiState = {
      attackRatio: 20,
      ghostStructure: null,
      rocketDirectionUp: true,
    } as UIState;
    inputHandler = new InputHandler(
      mockGameView,
      uiState,
      mockCanvas,
      eventBus,
    );
    inputHandler.initialize();
  });

  afterEach(() => {
    inputHandler.destroy();
  });

  test("Shift keydown sets canvas cursor to crosshair", () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "ShiftLeft" }));
    expect(mockCanvas.style.cursor).toBe("crosshair");
  });

  test("ShiftRight keydown also sets cursor to crosshair", () => {
    // ShiftRight is not the default shiftKey keybind (ShiftLeft is).
    // This test verifies the configured shiftKey works, not a hardcoded ShiftRight.
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "ShiftLeft" }));
    expect(mockCanvas.style.cursor).toBe("crosshair");
  });

  test("Shift keyup resets cursor when no selection box active", () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "ShiftLeft" }));
    window.dispatchEvent(new KeyboardEvent("keyup", { code: "ShiftLeft" }));
    expect(mockCanvas.style.cursor).toBe("");
  });

  test("Shift keydown discards active ghostStructure", () => {
    uiState.ghostStructure = UnitType.Warship;

    window.dispatchEvent(new KeyboardEvent("keydown", { code: "ShiftLeft" }));

    expect(uiState.ghostStructure).toBeNull();
  });

  test("Shift+drag emits WarshipSelectionBoxUpdateEvent", () => {
    const listener = vi.fn();
    eventBus.on(WarshipSelectionBoxUpdateEvent, listener);

    inputHandler["onPointerDown"](
      new PointerEvent("pointerdown", {
        button: 0,
        clientX: 100,
        clientY: 100,
        pointerId: 1,
      }),
    );
    inputHandler["activeKeys"].add("ShiftLeft");
    inputHandler["onPointerMove"](
      new PointerEvent("pointermove", {
        button: 0,
        clientX: 200,
        clientY: 200,
        pointerId: 1,
      }),
    );

    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        startX: 100,
        startY: 100,
        endX: 200,
        endY: 200,
      }),
    );
  });

  test("Shift+drag then pointerup emits WarshipSelectionBoxCompleteEvent", () => {
    const listener = vi.fn();
    eventBus.on(WarshipSelectionBoxCompleteEvent, listener);

    inputHandler["onPointerDown"](
      new PointerEvent("pointerdown", {
        button: 0,
        clientX: 50,
        clientY: 50,
        pointerId: 1,
      }),
    );
    inputHandler["activeKeys"].add("ShiftLeft");
    inputHandler["onPointerMove"](
      new PointerEvent("pointermove", {
        button: 0,
        clientX: 200,
        clientY: 200,
        pointerId: 1,
      }),
    );
    expect(inputHandler["selectionBoxActive"]).toBe(true);

    inputHandler["onPointerUp"](
      new PointerEvent("pointerup", {
        button: 0,
        clientX: 200,
        clientY: 200,
        pointerId: 1,
      }),
    );

    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ startX: 50, startY: 50, endX: 200, endY: 200 }),
    );
    expect(inputHandler["selectionBoxActive"]).toBe(false);
  });

  test("Escape cancels active selection box", () => {
    const listener = vi.fn();
    eventBus.on(WarshipSelectionBoxCancelEvent, listener);

    inputHandler["selectionBoxActive"] = true;
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape" }));

    expect(listener).toHaveBeenCalled();
    expect(inputHandler["selectionBoxActive"]).toBe(false);
  });

  test("tiny drag (< 10px) cancels selection box instead of completing it", () => {
    const cancelListener = vi.fn();
    const completeListener = vi.fn();
    eventBus.on(WarshipSelectionBoxCancelEvent, cancelListener);
    eventBus.on(WarshipSelectionBoxCompleteEvent, completeListener);

    inputHandler["onPointerDown"](
      new PointerEvent("pointerdown", {
        button: 0,
        clientX: 100,
        clientY: 100,
        pointerId: 1,
      }),
    );
    inputHandler["activeKeys"].add("ShiftLeft");
    inputHandler["onPointerMove"](
      new PointerEvent("pointermove", {
        button: 0,
        clientX: 104,
        clientY: 104,
        pointerId: 1,
      }),
    );
    inputHandler["onPointerUp"](
      new PointerEvent("pointerup", {
        button: 0,
        clientX: 104,
        clientY: 104,
        pointerId: 1,
      }),
    );

    expect(cancelListener).toHaveBeenCalled();
    expect(completeListener).not.toHaveBeenCalled();
  });

  test("window blur resets cursor", () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "ShiftLeft" }));
    expect(mockCanvas.style.cursor).toBe("crosshair");
    window.dispatchEvent(new Event("blur"));
    expect(mockCanvas.style.cursor).toBe("");
  });
});

describe("InputHandler right-click cancels unit selection (#4692)", () => {
  let inputHandler: InputHandler;
  let eventBus: EventBus;
  let canvas: HTMLCanvasElement;

  beforeEach(() => {
    new UserSettings().removeCached(KEYBINDS_KEY, false);
    canvas = document.createElement("canvas");
    canvas.width = 800;
    canvas.height = 600;
    eventBus = new EventBus();
    inputHandler = new InputHandler(
      {
        inSpawnPhase: () => false,
        myPlayer: () => ({ isAlive: () => true }),
      } as unknown as GameView,
      {
        attackRatio: 20,
        ghostStructure: null,
        rocketDirectionUp: true,
        upgradeMultiplier: 1,
      },
      canvas,
      eventBus,
    );
    inputHandler.initialize();
  });

  afterEach(() => inputHandler.destroy());

  const rightClick = () =>
    inputHandler["onContextMenu"]({
      preventDefault: () => {},
      clientX: 100,
      clientY: 100,
    } as unknown as MouseEvent);

  const emittedTypes = (spy: ReturnType<typeof vi.spyOn>) =>
    spy.mock.calls.map((c: unknown[]) => (c[0] as object).constructor.name);

  it("opens the context menu on right-click when nothing is selected", () => {
    const emit = vi.spyOn(eventBus, "emit");
    rightClick();
    expect(emittedTypes(emit)).toContain("ContextMenuEvent");
  });

  it("cancels the selection and suppresses the context menu when a warship is selected", () => {
    // Select a warship (wires unitSelectionActive via the real listener).
    eventBus.emit(
      new UnitSelectionEvent({ id: () => 1 } as unknown as UnitView, true),
    );
    const emit = vi.spyOn(eventBus, "emit");
    rightClick();
    const emitted = emit.mock.calls.map((c: unknown[]) => c[0]);
    // A deselection specifically (unit === null, isSelected === false) must be
    // emitted — not just any UnitSelectionEvent.
    const deselect = emitted.find(
      (e): e is UnitSelectionEvent => e instanceof UnitSelectionEvent,
    );
    expect(deselect).toBeDefined();
    expect(deselect!.unit).toBeNull();
    expect(deselect!.isSelected).toBe(false);
    // ...and the context menu must NOT open.
    expect(emitted.some((e) => e instanceof ContextMenuEvent)).toBe(false);
  });

  it("emits UnitSelectionEvent(null, false) on Escape when warships are selected", () => {
    eventBus.emit(
      new UnitSelectionEvent({ id: () => 1 } as unknown as UnitView, true),
    );
    const emit = vi.spyOn(eventBus, "emit");

    const escEvent = new KeyboardEvent("keydown", { code: "Escape" });
    window.dispatchEvent(escEvent);

    const emitted = emit.mock.calls.map((c: unknown[]) => c[0]);
    const deselect = emitted.find(
      (e): e is UnitSelectionEvent =>
        e instanceof UnitSelectionEvent && !e.isSelected,
    );
    expect(deselect).toBeDefined();
    expect(deselect!.unit).toBeNull();
  });

  it("does NOT deselect warships on Escape if ghost structure is active", () => {
    eventBus.emit(
      new UnitSelectionEvent({ id: () => 1 } as unknown as UnitView, true),
    );
    inputHandler["uiState"].ghostStructure = 1 as any;
    const emit = vi.spyOn(eventBus, "emit");

    const escEvent = new KeyboardEvent("keydown", { code: "Escape" });
    window.dispatchEvent(escEvent);

    const emitted = emit.mock.calls.map((c: unknown[]) => c[0]);
    const deselect = emitted.find(
      (e): e is UnitSelectionEvent =>
        e instanceof UnitSelectionEvent && !e.isSelected,
    );
    expect(deselect).toBeUndefined();
  });

  it("does NOT deselect warships on Escape if selectionBoxActive is true", () => {
    eventBus.emit(
      new UnitSelectionEvent({ id: () => 1 } as unknown as UnitView, true),
    );
    inputHandler["selectionBoxActive"] = true;
    const emit = vi.spyOn(eventBus, "emit");

    const escEvent = new KeyboardEvent("keydown", { code: "Escape" });
    window.dispatchEvent(escEvent);

    const emitted = emit.mock.calls.map((c: unknown[]) => c[0]);
    const deselect = emitted.find(
      (e): e is UnitSelectionEvent =>
        e instanceof UnitSelectionEvent && !e.isSelected,
    );
    expect(deselect).toBeUndefined();
    expect(
      emitted.some((e) => e instanceof WarshipSelectionBoxCancelEvent),
    ).toBe(true);
  });
});

describe("InputHandler teardown (OPE-411)", () => {
  const makeHandler = (canvas: HTMLElement, eventBus: EventBus) =>
    new InputHandler(
      {
        inSpawnPhase: () => false,
        myPlayer: () => ({ isAlive: () => true }),
      } as unknown as GameView,
      {
        attackRatio: 20,
        ghostStructure: null,
        rocketDirectionUp: true,
        upgradeMultiplier: 1,
      },
      canvas,
      eventBus,
    );

  let inputHandler: InputHandler;
  let eventBus: EventBus;
  let canvas: HTMLCanvasElement;

  beforeEach(() => {
    new UserSettings().removeCached(KEYBINDS_KEY, false);
    canvas = document.createElement("canvas");
    canvas.width = 800;
    canvas.height = 600;
    eventBus = new EventBus();
    inputHandler = makeHandler(canvas, eventBus);
    inputHandler.initialize();
  });

  afterEach(() => inputHandler.destroy());

  it("emits AlternateViewEvent on Space while alive", () => {
    const emit = vi.spyOn(eventBus, "emit");
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space" }));
    expect(
      emit.mock.calls.some(
        (c: unknown[]) => c[0] instanceof AlternateViewEvent,
      ),
    ).toBe(true);
  });

  it("emits CloseViewEvent on Escape while alive", () => {
    const emit = vi.spyOn(eventBus, "emit");
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape" }));
    expect(
      emit.mock.calls.some((c: unknown[]) => c[0] instanceof CloseViewEvent),
    ).toBe(true);
  });

  it("emits nothing on a window keydown after destroy()", () => {
    inputHandler.destroy();
    const emit = vi.spyOn(eventBus, "emit");
    // Escape is the load-bearing probe: its CloseViewEvent is emitted
    // unconditionally, so it still fires if the keydown listener survives
    // destroy(). Space goes through this.keybinds, which destroy() also
    // clears, so a Space-only probe would pass even with the abort reverted.
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape" }));
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space" }));
    window.dispatchEvent(new KeyboardEvent("keyup", { code: "Space" }));
    expect(emit).not.toHaveBeenCalled();
  });

  it("emits nothing on a canvas event after destroy()", () => {
    inputHandler.destroy();
    const emit = vi.spyOn(eventBus, "emit");
    canvas.dispatchEvent(
      new MouseEvent("contextmenu", { clientX: 100, clientY: 100 }),
    );
    expect(emit).not.toHaveBeenCalled();
  });

  it("clears keybinds and the keybind dispatch table on destroy()", () => {
    expect(Object.keys(inputHandler["keybinds"]).length).toBeGreaterThan(0);
    expect(inputHandler["keybindAndEvent"].length).toBeGreaterThan(0);

    inputHandler.destroy();
    expect(inputHandler["keybinds"]).toEqual({});
    expect(inputHandler["keybindAndEvent"]).toEqual([]);
  });

  it("is safe to destroy twice", () => {
    inputHandler.destroy();
    expect(() => inputHandler.destroy()).not.toThrow();

    const emit = vi.spyOn(eventBus, "emit");
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space" }));
    expect(emit).not.toHaveBeenCalled();
  });

  it("destroying one handler leaves a later handler working", () => {
    const secondBus = new EventBus();
    const secondCanvas = document.createElement("canvas");
    const second = makeHandler(secondCanvas, secondBus);
    second.initialize();

    try {
      inputHandler.destroy();

      const deadEmit = vi.spyOn(eventBus, "emit");
      const liveEmit = vi.spyOn(secondBus, "emit");
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape" }));

      expect(deadEmit).not.toHaveBeenCalled();
      expect(
        liveEmit.mock.calls.some(
          (c: unknown[]) => c[0] instanceof CloseViewEvent,
        ),
      ).toBe(true);
    } finally {
      // Must run even if an expectation throws, or a live window listener
      // leaks into every later test in this file.
      second.destroy();
    }
  });

  it("cancels a pending long-press timer on destroy()", () => {
    vi.useFakeTimers();
    const bus = new EventBus();
    const handler = makeHandler(document.createElement("canvas"), bus);
    try {
      handler.initialize();
      touchOrMouseDown(handler, "touch");
      expect(handler["hold"].pending).toBe(true);

      handler.destroy();
      const emit = vi.spyOn(bus, "emit");
      vi.advanceTimersByTime(2000);

      expect(emit).not.toHaveBeenCalled();
      expect(handler["hold"].pending).toBe(false);
      expect(handler["hold"].selecting).toBe(false);
    } finally {
      handler.destroy();
      vi.useRealTimers();
    }
  });

  it("cancels a pending long-press timer on re-initialize", () => {
    vi.useFakeTimers();
    const bus = new EventBus();
    const handler = makeHandler(document.createElement("canvas"), bus);
    try {
      handler.initialize();
      touchOrMouseDown(handler, "touch");

      handler.initialize();
      const emit = vi.spyOn(bus, "emit");
      vi.advanceTimersByTime(2000);

      expect(
        emit.mock.calls.some(
          (c: unknown[]) => c[0] instanceof TouchLongPressStartEvent,
        ),
      ).toBe(false);
    } finally {
      handler.destroy();
      vi.useRealTimers();
    }
  });

  it("releases its EventBus subscription on destroy()", () => {
    const unit = { id: () => 1 } as unknown as UnitView;

    // Control: while alive the subscription drives the cursor.
    eventBus.emit(new UnitSelectionEvent(unit, true));
    expect(canvas.style.cursor).toBe("crosshair");
    canvas.style.cursor = "";

    inputHandler.destroy();

    // The EventBus is page-global, so a subscription left behind would keep
    // this handler alive and run it against the next game's events. Both
    // probes are discriminating: a live subscription would set the crosshair
    // on the first, and clear unitSelectionActive on the second.
    eventBus.emit(new UnitSelectionEvent(unit, true));
    expect(canvas.style.cursor).toBe("");

    eventBus.emit(new UnitSelectionEvent(null, false));
    expect(inputHandler["unitSelectionActive"]).toBe(true);
  });

  const touchOrMouseDown = (handler: InputHandler, pointerType: string) =>
    handler["onPointerDown"](
      new PointerEvent("pointerdown", {
        button: 0,
        clientX: 100,
        clientY: 100,
        pointerId: 1,
        pointerType,
      }),
    );

  const movePointer = (handler: InputHandler) =>
    handler["onPointerMove"](
      new PointerEvent("pointermove", {
        button: 0,
        clientX: 400,
        clientY: 400,
        pointerId: 1,
        pointerType: "mouse",
      }),
    );

  it("drops in-flight pointer state on re-initialize", () => {
    // pointers.clear() runs unconditionally on initialize, so leaving
    // pointerDown latched would make the next ordinary move a drag from a
    // stale origin.
    touchOrMouseDown(inputHandler, "mouse");
    expect(inputHandler["pointerDown"]).toBe(true);

    inputHandler.initialize();

    const emit = vi.spyOn(eventBus, "emit");
    movePointer(inputHandler);

    expect(
      emit.mock.calls.some((c: unknown[]) => c[0] instanceof DragEvent),
    ).toBe(false);
    expect(
      emit.mock.calls.some((c: unknown[]) => c[0] instanceof MouseOverEvent),
    ).toBe(true);
  });

  // resetPointerState() is shared with the blur handler; blur owes a cancel
  // event that the other two callers must not emit, so lock both halves.
  it("window blur still cancels an active selection box", () => {
    inputHandler["selectionBoxActive"] = true;
    const emit = vi.spyOn(eventBus, "emit");

    window.dispatchEvent(new Event("blur"));

    expect(
      emit.mock.calls.some(
        (c: unknown[]) => c[0] instanceof WarshipSelectionBoxCancelEvent,
      ),
    ).toBe(true);
    expect(inputHandler["selectionBoxActive"]).toBe(false);
    expect(inputHandler["pointerDown"]).toBe(false);
  });

  it("window blur emits no cancel when nothing was selected", () => {
    const emit = vi.spyOn(eventBus, "emit");

    window.dispatchEvent(new Event("blur"));

    expect(
      emit.mock.calls.some(
        (c: unknown[]) => c[0] instanceof WarshipSelectionBoxCancelEvent,
      ),
    ).toBe(false);
  });

  it("destroy() emits nothing even with a selection box active", () => {
    inputHandler["selectionBoxActive"] = true;
    const emit = vi.spyOn(eventBus, "emit");

    inputHandler.destroy();

    expect(emit).not.toHaveBeenCalled();
  });

  it("drops in-flight pointer state on destroy()", () => {
    touchOrMouseDown(inputHandler, "mouse");
    inputHandler.destroy();

    expect(inputHandler["pointerDown"]).toBe(false);
    expect(inputHandler["pointers"].size).toBe(0);
    expect(inputHandler["selectionBoxActive"]).toBe(false);
    expect(inputHandler["multiSelectionActive"]).toBe(false);
  });

  it("clears the pan/zoom interval on destroy()", () => {
    vi.useFakeTimers();
    const handler = makeHandler(
      document.createElement("canvas"),
      new EventBus(),
    );
    try {
      handler.initialize();
      expect(vi.getTimerCount()).toBe(1);

      handler.destroy();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      handler.destroy();
      vi.useRealTimers();
    }
  });

  it("a second initialize() does not orphan the first listeners or interval", () => {
    vi.useFakeTimers();
    const bus = new EventBus();
    const handler = makeHandler(document.createElement("canvas"), bus);
    // The bus captures this field's value at initialize() time, so swapping
    // it first lets us count how many times the subscription is registered.
    const onUnitSelection = vi.fn();
    handler["onUnitSelection"] = onUnitSelection;
    try {
      handler.initialize();
      handler.initialize();
      expect(vi.getTimerCount()).toBe(1);

      bus.emit(
        new UnitSelectionEvent({ id: () => 1 } as unknown as UnitView, true),
      );
      expect(onUnitSelection).toHaveBeenCalledTimes(1);

      handler.destroy();
      expect(vi.getTimerCount()).toBe(0);

      onUnitSelection.mockClear();
      bus.emit(
        new UnitSelectionEvent({ id: () => 1 } as unknown as UnitView, true),
      );
      expect(onUnitSelection).not.toHaveBeenCalled();

      const emit = vi.spyOn(bus, "emit");
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape" }));
      expect(emit).not.toHaveBeenCalled();
    } finally {
      handler.destroy();
      vi.useRealTimers();
    }
  });
});
