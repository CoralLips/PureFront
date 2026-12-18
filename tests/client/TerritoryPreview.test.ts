import { describe, expect, it } from "vitest";
import {
  createPreviewSim,
  type PreviewMapLike,
} from "../../src/client/components/TerritoryPreview";

function makeIslandMap(width = 24, height = 18): PreviewMapLike {
  const isPassableCoord = (x: number, y: number) =>
    x >= 2 && x < width - 2 && y >= 2 && y < height - 2;
  const isRock = (x: number, y: number) => x === 12 && y >= 6 && y <= 11;
  return {
    width: () => width,
    height: () => height,
    isLand: (ref: number) => {
      const x = ref % width;
      const y = Math.floor(ref / width);
      return isPassableCoord(x, y);
    },
    isImpassable: (ref: number) => {
      const x = ref % width;
      const y = Math.floor(ref / width);
      return isRock(x, y);
    },
    isShoreline: (ref: number) => {
      const x = ref % width;
      const y = Math.floor(ref / width);
      return (
        isPassableCoord(x, y) &&
        (x === 2 || x === width - 3 || y === 2 || y === height - 3)
      );
    },
    magnitude: (ref: number) => {
      const x = ref % width;
      const y = Math.floor(ref / width);
      if (!isPassableCoord(x, y)) return x === 1 || y === 1 ? 2 : 9;
      return x === 10 && y === 8 ? 22 : 5;
    },
  };
}

describe("createPreviewSim", () => {
  it("spawns up to 5 factions strictly on passable land tiles", () => {
    const map = makeIslandMap();
    const sim = createPreviewSim(map, 42);
    const seenFactions = new Set<number>();
    for (let i = 0; i < sim.owner.length; i++) {
      const f = sim.owner[i];
      if (f > 0) {
        seenFactions.add(f);
        expect(map.isLand(i)).toBe(true);
        expect(map.isImpassable(i)).toBe(false);
      }
    }
    expect(seenFactions.size).toBe(5);
  });

  it("expands territory on step() and renders flat-pixel RGBA pixels with borders", () => {
    const map = makeIslandMap();
    const sim = createPreviewSim(map, 7);
    const ownedBefore = sim.owner.filter((v) => v > 0).length;
    for (let i = 0; i < 6; i++) sim.step();
    const ownedAfter = sim.owner.filter((v) => v > 0).length;
    expect(ownedAfter).toBeGreaterThan(ownedBefore);

    const out = new Uint8ClampedArray(sim.width * sim.height * 4);
    sim.renderToImageData(out);
    // Check ocean pixel (0,0) uses deep ocean tint & full alpha.
    expect(out[3]).toBe(255);
    expect(out[2]).toBeGreaterThan(out[0]);
  });

  it("sparks pushes on valid passable tiles and ignores water, rock, and out-of-bounds", () => {
    const map = makeIslandMap();
    const sim = createPreviewSim(map, 9);
    // Water corner (0,0), out-of-bounds (-1,0), impassable rock (12,8)
    expect(sim.sparkAt(0, 0)).toBe(false);
    expect(sim.sparkAt(-1, 5)).toBe(false);
    expect(sim.sparkAt(999, 5)).toBe(false);
    expect(sim.sparkAt(12, 8)).toBe(false);

    // Valid passable land (6, 9)
    expect(sim.sparkAt(6, 9)).toBe(true);
    const strokeFaction = sim.owner[9 * sim.width + 6];
    expect(strokeFaction).toBeGreaterThan(0);

    // Continuing a stroke across distant empty tiles keeps the same faction color.
    expect(sim.sparkAt(18, 9, true)).toBe(true);
    expect(sim.owner[9 * sim.width + 18]).toBe(strokeFaction);
  });

  it("restarts automatically when one faction dominates >82% of passable land", () => {
    const map = makeIslandMap(14, 12);
    const sim = createPreviewSim(map, 3);
    for (let y = 2; y < 10; y++) {
      for (let x = 2; x < 12; x++) {
        if (!map.isImpassable(y * 14 + x)) {
          sim.sparkAt(x, y);
        }
      }
    }
    const totalOwned = sim.owner.filter((v) => v > 0).length;
    expect(totalOwned).toBeGreaterThan(50);

    // Next few steps cross dominance or stall and reset cleanly back to initial spawn + pre-seed.
    for (let i = 0; i < 25; i++) sim.step();
    const factionsPresent = new Set(Array.from(sim.owner).filter((v) => v > 0));
    expect(factionsPresent.size).toBeGreaterThan(1);
  });
});
