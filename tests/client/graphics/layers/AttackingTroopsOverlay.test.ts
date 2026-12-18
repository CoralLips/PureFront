import { Cell, PlayerType } from "@openfront/engine-api/game/GameTypes";
import type { AttackUpdate } from "@openfront/engine-api/game/GameUpdates";
import { renderTroops } from "@openfront/engine-lib/Format";
import { EventBus } from "@openfront/shared/EventBus";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  alignClusterOrder,
  AttackingTroopsController,
  Slot,
} from "../../../../src/client/controllers/AttackingTroopsController";
import { AlternateViewEvent } from "../../../../src/client/InputHandler";
import type { MapRenderer } from "../../../../src/client/render/gl";
import type { AttackTroopLabel } from "../../../../src/client/render/gl/passes/WorldTextPass";
import type { UserSettings } from "../../../../src/client/UserSettings";
import type { GameView } from "../../../../src/client/view";

// Slots only need the `dst` fields populated for `alignClusterOrder` — it
// compares the new positions against the previous targets to decide whether
// the worker reordered same-size clusters.
const slot = (x: number, y: number): Slot => ({
  curX: x,
  curY: y,
  srcX: x,
  srcY: y,
  dstX: x,
  dstY: y,
  startMs: 0,
});

describe("alignClusterOrder", () => {
  const c = (x: number, y: number) => new Cell(x, y);

  test("preserves order when direct mapping is closer", () => {
    const next = [c(10, 10), c(100, 100)];
    const prev = [slot(12, 11), slot(98, 102)];
    alignClusterOrder(next, prev);
    expect(next[0].x).toBe(10);
    expect(next[1].x).toBe(100);
  });

  test("swaps when the worker reordered same-size clusters", () => {
    // prev[0] is near (10,10), prev[1] is near (100,100); the worker returned
    // them in the opposite order. Expect swap so each label sticks to its front.
    const next = [c(101, 99), c(11, 12)];
    const prev = [slot(10, 10), slot(100, 100)];
    alignClusterOrder(next, prev);
    expect(next[0].x).toBe(11);
    expect(next[1].x).toBe(101);
  });

  test("does not swap on a tie (strict less-than)", () => {
    const next = [c(0, 0), c(10, 0)];
    const prev = [slot(5, 0), slot(5, 0)];
    alignClusterOrder(next, prev);
    expect(next[0].x).toBe(0);
    expect(next[1].x).toBe(10);
  });

  test("no-op when fewer than two new positions", () => {
    const single = [c(99, 99)];
    alignClusterOrder(single, [slot(0, 0), slot(1000, 1000)]);
    expect(single[0].x).toBe(99);

    const empty: Cell[] = [];
    alignClusterOrder(empty, [slot(0, 0), slot(1000, 1000)]);
    expect(empty.length).toBe(0);
  });

  test("no-op when fewer than two previous slots (initial render)", () => {
    const next = [c(100, 100), c(0, 0)];
    alignClusterOrder(next, [slot(0, 0)]);
    expect(next[0].x).toBe(100);
    expect(next[1].x).toBe(0);

    alignClusterOrder(next, []);
    expect(next[0].x).toBe(100);
    expect(next[1].x).toBe(0);
  });

  test("no-op when more than two new positions (assumed cap)", () => {
    const next = [c(100, 0), c(0, 0), c(50, 0)];
    alignClusterOrder(next, [slot(0, 0), slot(100, 0)]);
    expect(next.map((p) => p.x)).toEqual([100, 0, 50]);
  });
});

describe("attack troop labels", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const front = (x: number) => [{ id: "push", positions: [new Cell(x, 90)] }];
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  function setup(quickPlay = true) {
    const eventBus = new EventBus();
    const attacks: AttackUpdate[] = [
      {
        id: "push",
        attackerID: 1,
        targetID: 2,
        troops: 10_000,
        retreating: false,
      },
    ];
    const incoming: AttackUpdate[] = [];
    const positions = vi.fn(async () => front(20));
    const game = {
      quickPlay,
      myPlayer: () => ({
        outgoingAttacks: () => attacks,
        incomingAttacks: () => incoming,
        attackClusteredPositions: positions,
      }),
      playerBySmallID: () => ({
        isPlayer: () => true,
        type: () => PlayerType.Human,
      }),
    };
    const draw = vi.fn<(labels: AttackTroopLabel[]) => void>();
    const controller = new AttackingTroopsController(
      game as unknown as GameView,
      eventBus,
      { attackingTroopsOverlay: () => true } as UserSettings,
      { setAttackTroopLabels: draw } as unknown as MapRenderer,
    );
    controller.init();
    return { controller, attacks, incoming, positions, draw, eventBus };
  }

  test("shows each quick-play contact immediately, even on opposite sides of a ring", async () => {
    const { controller, attacks, positions, draw } = setup();
    expect(controller.getTickIntervalMs()).toBe(0);
    controller.tick();
    await flush();
    expect(draw.mock.lastCall?.[0][0].x).toBe(20);
    attacks[0].troops = 8_100;
    positions.mockResolvedValue(front(150));
    controller.tick();
    await flush();
    expect(draw.mock.lastCall?.[0]).toMatchObject([
      { x: 150, y: 90, text: renderTroops(8_100) },
    ]);
    attacks[0].targetID = 0;
    controller.tick();
    expect(draw).toHaveBeenLastCalledWith([]);
    expect(positions).toHaveBeenCalledTimes(2);
  });

  test("coalesces delayed quick-play polls and never shows a stale result", async () => {
    const { controller, positions, draw, eventBus } = setup();
    let reply!: (value: ReturnType<typeof front>) => void;
    positions.mockReturnValueOnce(new Promise((resolve) => (reply = resolve)));
    controller.tick();
    controller.tick();
    controller.tick();
    expect(positions).toHaveBeenCalledTimes(1);
    reply(front(130));
    await flush();
    expect(positions).toHaveBeenCalledTimes(2);
    expect(draw).toHaveBeenCalledTimes(1);
    expect(draw.mock.lastCall?.[0][0].x).toBe(20);
    eventBus.emit(new AlternateViewEvent(true));
    expect(draw).toHaveBeenLastCalledWith([]);
    eventBus.emit(new AlternateViewEvent(false));
    await flush();
    expect(draw.mock.lastCall?.[0][0].x).toBe(20);
    positions.mockResolvedValue([]);
    controller.tick();
    await flush();
    expect(draw).toHaveBeenLastCalledWith([]);
  });

  test("removes just the finished push while the other position is pending", async () => {
    const { controller, attacks, positions, draw } = setup();
    attacks.push({ ...attacks[0], id: "second", troops: 800 });
    positions.mockResolvedValueOnce([
      ...front(20),
      { id: "second", positions: [new Cell(150, 30)] },
    ]);
    controller.tick();
    await flush();
    expect(draw.mock.lastCall?.[0]).toHaveLength(2);
    attacks.pop();
    controller.tick();
    expect(draw.mock.lastCall?.[0]).toMatchObject([{ x: 20, y: 90 }]);
    await flush();
  });

  test("hides both withdrawing sides immediately, including during a pending poll", async () => {
    const { controller, attacks, incoming, positions, draw } = setup();
    incoming.push({
      id: "counter",
      attackerID: 2,
      targetID: 1,
      troops: 800,
      retreating: false,
    });
    const both = [
      ...front(20),
      { id: "counter", positions: [new Cell(150, 30)] },
    ];
    positions.mockResolvedValue(both);
    controller.tick();
    await flush();
    expect(draw.mock.lastCall?.[0]).toHaveLength(2);

    let reply!: (value: typeof both) => void;
    positions.mockReturnValueOnce(new Promise((resolve) => (reply = resolve)));
    controller.tick();
    attacks[0].retreating = true;
    controller.tick();
    expect(draw.mock.lastCall?.[0]).toMatchObject([{ x: 150, y: 30 }]);
    incoming[0].retreating = true;
    controller.tick();
    expect(draw).toHaveBeenLastCalledWith([]);
    reply(both);
    await flush();
    expect(draw).toHaveBeenLastCalledWith([]);
    expect(positions).toHaveBeenCalledTimes(2);
  });

  test("retains the 200 ms poll and smooth movement in classic games", async () => {
    let frame!: FrameRequestCallback;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frame = cb;
      return 1;
    });
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const { controller, positions, draw } = setup(false);
    expect(controller.getTickIntervalMs()).toBe(200);
    controller.tick();
    await flush();
    frame(0);
    expect(draw.mock.lastCall?.[0][0].x).toBe(20);
    clock.mockReturnValue(200);
    positions.mockResolvedValue(front(150));
    controller.tick();
    await flush();
    clock.mockReturnValue(325);
    frame(325);
    expect(draw.mock.lastCall?.[0][0].x).toBe(85);
  });
});
