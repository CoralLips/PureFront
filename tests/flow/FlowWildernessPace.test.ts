import {
  PlayerInfo,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { getSpawnTiles } from "@openfront/engine/execution/Util";
import { wildernessTilesPerTick } from "@openfront/engine/flow/FlowWilderness";
import { describe, expect, it } from "vitest";
import { setup } from "../util/Setup";
import { UseRealAttackLogic } from "../util/TestConfig";

// Locked focus in percent and cumulative plains gains after 1, 2 and 3 seconds.
const openings = [
  { focus: 0, expected: [98, 189, 249] },
  { focus: 50, expected: [87, 168, 226] },
  { focus: 100, expected: [43, 118, 185] },
];

describe("wilderness pace", () => {
  it.each(openings)(
    "tracks the plains opening with $focus% focus",
    ({ focus, expected }) => {
      // Approximate a compact front by its circumference. The point order
      // only has the tip's lanes available, even as conquered area grows.
      let progress = 0;
      for (const target of expected) {
        for (let tick = 0; tick < 10; tick++) {
          const paid = Math.floor(progress);
          const frontage =
            focus === 100 ? 9 : 2 * Math.sqrt(Math.PI * (52 + paid));
          progress += wildernessTilesPerTick(
            5_000 - paid * 16,
            frontage,
            focus / 100,
            5_000,
          );
        }
        expect(Math.abs(Math.floor(progress) - target)).toBeLessThan(10);
      }
    },
  );

  it.each(openings)(
    "pays exactly for the full plains push with $focus% focus",
    async ({ focus, expected }) => {
      const g = await setup(
        "big_plains",
        { customAllianceDuration: 0, disabledUnits: Object.values(UnitType) },
        [new PlayerInfo("West", PlayerType.Human, "client01", "player01")],
        undefined,
        UseRealAttackLogic,
      );
      g.config().quickPlay = true;
      g.config().flowV2 = true;
      g.config().troopIncreaseRate = () => 0;
      const west = g.player("player01");
      for (const tile of getSpawnTiles(g, g.ref(50, 100))) west.conquer(tile);
      west.setTroops(5_000);
      g.executeNextTick();
      const start = west.numTilesOwned();
      expect(start).toBe(52);
      const flow = g.flowV2!;
      const id = west.smallID();
      expect(
        flow.issuePush(west, 0, 5_000, g.ref(190, 100), focus),
      ).toBeDefined();

      const samples: number[] = [];
      for (let tick = 1; tick <= 140; tick++) {
        g.executeNextTick();
        const gained = west.numTilesOwned() - start;
        const remaining = 5_000 - 16 * gained;
        expect(west.troops(), `tick ${tick}`).toBe(remaining);
        const onMap = flow.field.computeExactMassByPlayer().get(id);
        expect(onMap, `tick ${tick}`).toBeCloseTo(remaining, 6);
        if (tick <= 30 && tick % 10 === 0) samples.push(gained);
        if (flow.activePushes(id).length === 0) break;
      }
      expect(samples).toHaveLength(3);
      for (const [i, target] of expected.entries()) {
        expect
          .soft(
            Math.abs(samples[i] - target),
            `gains ${samples}, expected ${expected}`,
          )
          .toBeLessThanOrEqual(12);
      }
      expect.soft(west.numTilesOwned() - start).toBe(312);
      expect.soft(west.troops()).toBe(8);
      expect(flow.activePushes(id)).toHaveLength(0);
    },
  );

  it("approaches full focus smoothly at fixed frontage", () => {
    for (const troops of [5_000, 555_000]) {
      const pace = (focus: number) =>
        wildernessTilesPerTick(troops, 24, focus, troops);
      expect(Math.abs(pace(0.98) - pace(0.99))).toBeLessThan(0.1);
      expect(Math.abs(pace(0.99) - pace(1))).toBeLessThan(0.1);
    }
  });

  it("scales with troops and frontage without outrunning a narrow pass", () => {
    const pace = (troops: number, lanes: number) =>
      wildernessTilesPerTick(troops, lanes, 0, troops);
    expect(pace(0, 20)).toBe(0);
    expect(pace(5_000, 0)).toBe(0);
    expect(pace(120_000, 200)).toBeLessThan(pace(555_000, 200));
    expect(pace(555_000, 200)).toBeGreaterThan(3 * pace(555_000, 50));
    for (const focus of [0, 0.5, 1]) {
      const speed = wildernessTilesPerTick(555_000, 1, focus, 600_000);
      expect(speed).toBeGreaterThan(1);
      expect(speed).toBeLessThanOrEqual(2);
    }
  });
});
