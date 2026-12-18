import { expect, it } from "vitest";
import { quickBoard } from "./util/QuickBoard";
import { expectSnapshotRoundTrip } from "./util/Snapshot";

it("keeps a paid point column alive on the second step of a simultaneous broad counter", async () => {
  const { west, east, order, tick, flow, g, tile } = await quickBoard();
  order(east, 30, 100, 100_000, 0);
  order(west, 170, 10, 150_000, 100);
  tick(2); // Dispatch, then the first paid advance.
  const [column] = west.outgoingAttacks();
  const before = column.troops();
  const shoulder = flow.visibleFront(column)!;
  const [tip] = column.clusteredPositions();
  expect(before).toBeGreaterThan(100_000);
  expect(flow.supplies(column, tip)).toBe(true);

  // The broad counter takes the shoulder's only link, then the shoulder
  // itself. The central attack still has a path back to its own reserves.
  await expectSnapshotRoundTrip(g, "big_plains", 1);
  expect(g.ownerID(shoulder)).toBe(east.smallID());
  expect(column.isActive()).toBe(true);
  expect(west.outgoingAttacks()).toEqual([column]);
  expect(column.troops()).toBeGreaterThan(0);
  expect(column.troops()).toBeLessThan(before);
  expect(flow.supplies(column, tile(99, 10))).toBe(true);
  expect(g.x(column.clusteredPositions()[0])).toBeGreaterThan(g.x(tip));
});

it("cannot move a lost contact to a different shore", async () => {
  const { west, east, order, tick, flow, g, tile } = await quickBoard({
    river: true,
  });
  // A two-tile spur is the only friendly ground north of the river.
  g.forEachTile((t) => {
    if (g.y(t) < 100 && g.owner(t) === west) east.conquer(t);
  });
  west.conquer(tile(98, 99));
  west.conquer(tile(99, 99));
  west.setTroops(200_000);
  order(west, 150, 99, 50_000, 100);
  tick();
  const [column] = west.outgoingAttacks();
  expect(column).toBeDefined();
  east.conquer(tile(98, 99));
  east.conquer(tile(99, 99));
  expect(flow.supplies(column, tile(99, 101))).toBe(false);
  const area = west.numTilesOwned();
  const reserve = west.troops();
  tick();
  expect(flow.attackFeedback(west)).toMatchObject([
    {
      state: "ended",
      reason: "cut_off",
      returnedTroops: 0,
      spentTroops: column.troops(),
    },
  ]);
  tick();
  expect(flow.attackFeedback(west)).toEqual([]);
  expect(west.outgoingAttacks()).toHaveLength(0);
  expect(west.troops()).toBe(reserve);
  expect(west.numTilesOwned()).toBe(area);
});
