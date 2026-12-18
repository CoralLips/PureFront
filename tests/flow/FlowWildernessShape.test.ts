import {
  PlayerInfo,
  PlayerType,
  TerrainType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { getSpawnTiles } from "@openfront/engine/execution/Util";
import { describe, expect, it } from "vitest";
import { setup } from "../util/Setup";
import { UseRealAttackLogic } from "../util/TestConfig";

async function opening(
  budget: number,
  mountain = false,
  nation = false,
  focus = 0,
  aimX = 179,
) {
  const g = await setup(
    "big_plains",
    { customAllianceDuration: 0, disabledUnits: Object.values(UnitType) },
    [
      new PlayerInfo(
        "West",
        nation ? PlayerType.Nation : PlayerType.Human,
        "client01",
        "player01",
      ),
    ],
    undefined,
    UseRealAttackLogic,
  );
  g.config().quickPlay = true;
  g.config().flowV2 = true;
  g.config().troopIncreaseRate = () => 0;
  const owner = g.player("player01");
  const origin = g.ref(100, 100);
  const ridge = [];
  if (mountain) {
    for (let x = 106; x <= 111; x++) {
      for (let y = 94; y <= 106; y++) {
        const tile = g.ref(x, y);
        g.map().setMagnitude(tile, 20);
        ridge.push(tile);
      }
    }
    expect(g.map().terrainType(ridge[0])).toBe(TerrainType.Mountain);
  }
  for (const tile of getSpawnTiles(g, origin)) owner.conquer(tile);
  owner.setTroops(budget);
  g.executeNextTick();
  const flow = g.flowV2!;
  expect(
    flow.issuePush(
      owner,
      0,
      budget,
      nation ? undefined : g.ref(aimX, 100),
      focus,
    ),
  ).toBeDefined();
  const tick = (n: number) => {
    for (let i = 0; i < n; i++) g.executeNextTick();
  };
  const owned = (x: number, y: number) =>
    g.ownerID(g.ref(x, y)) === owner.smallID();
  const radiusRatio = () => {
    // Average the support radii in the four axial and four diagonal directions.
    // A square measures sqrt(2), a diamond measures 1 / sqrt(2).
    const axes = [0, 0, 0, 0];
    const diagonals = [0, 0, 0, 0];
    owner.tiles().forEach((tile) => {
      const x = g.x(tile) - 100;
      const y = g.y(tile) - 100;
      [x, -x, y, -y].forEach((v, i) => (axes[i] = Math.max(axes[i], v)));
      [x + y, x - y, -x + y, -x - y].forEach(
        (v, i) => (diagonals[i] = Math.max(diagonals[i], v)),
      );
    });
    return (
      diagonals.reduce((a, b) => a + b) /
      (Math.SQRT2 * axes.reduce((a, b) => a + b))
    );
  };
  return { tick, radiusRatio, owned, owner };
}

describe("uniform wilderness front geometry", () => {
  it.each([
    [5000, 30, false],
    [25000, 50, true],
    [100000, 20, true],
  ] as const)(
    "stays round with budget %i after %i ticks (aimless %s)",
    async (budget, ticks, nation) => {
      const board = await opening(budget, false, nation);
      board.tick(ticks);
      const ratio = board.radiusRatio();
      expect(ratio).toBeGreaterThanOrEqual(0.9);
      expect(ratio).toBeLessThanOrEqual(1.12);
      expect(board.owner.troops()).toBe(
        budget - (board.owner.numTilesOwned() - 52) * 16,
      );
    },
  );
  it("keeps a slight directional bias continuous with uniform expansion", async () => {
    const board = await opening(5000, false, false, 1);
    board.tick(30);
    expect(board.radiusRatio()).toBeGreaterThanOrEqual(0.9);
    expect(board.radiusRatio()).toBeLessThanOrEqual(1.12);
  });

  it("widens around a reached point while lower focus covers more of the flanks", async () => {
    const point = await opening(5000, false, false, 100, 115);
    point.tick(80);
    for (const [x, y] of [
      [115, 100],
      [115, 106],
      [115, 94],
      [121, 100],
      [109, 100],
    ]) {
      expect(point.owned(x, y), `missing ${x},${y}`).toBe(true);
    }
    const depths = [];
    for (const focus of [0, 20, 50, 100]) {
      const board = await opening(5000, false, false, focus);
      board.tick(30);
      let tip = 100;
      while (board.owned(tip + 1, 100)) tip++;
      depths.push(tip);
    }
    for (let i = 1; i < depths.length; i++)
      expect(depths[i]).toBeGreaterThan(depths[i - 1]);
  });

  it("follows the plains around a mountain before crossing its centre", async () => {
    const board = await opening(50_000, true);
    for (let i = 0; i < 35; i++) {
      board.tick(1);
      if (
        board.owned(111, 100) ||
        board.owned(111, 93) ||
        board.owned(111, 107)
      )
        break;
    }
    expect(board.owned(111, 93) || board.owned(111, 107)).toBe(true);
    expect(board.owned(111, 100)).toBe(false);
    board.tick(20);
    expect(board.owned(111, 100)).toBe(true);
  });
});
