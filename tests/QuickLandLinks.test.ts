import { GameMapImpl } from "@openfront/engine-lib/game/GameMapImpl";
import { TileSet } from "@openfront/engine-lib/game/TileSet";
import { PseudoRandom } from "@openfront/engine-lib/PseudoRandom";
import { QuickLandLinks } from "@openfront/engine/game/QuickLandLinks";
import { expect, it } from "vitest";

// Compare the incremental bridge check to a fresh flood after every
// capture, including diagonal contacts, loops, and multi-way splits.
it("matches a full land traversal across repeated cuts and reconnections", () => {
  const size = 16;
  const map = new GameMapImpl(
    size,
    size,
    new Uint8Array(size * size).fill(133),
    size * size,
  );
  const armies = [new TileSet(), new TileSet()];
  const players = armies.map((tiles, i) => ({
    smallID: () => i + 1,
    tiles: () => tiles,
  }));
  const random = new PseudoRandom(117);
  const index = new QuickLandLinks(map, new Uint32Array(size * size));
  for (const p of players) index.hasIslands(p);
  const fresh = () => new QuickLandLinks(map, new Uint32Array(size * size));
  const update = (tile: number, owner: number) => {
    const prev = map.ownerID(tile);
    if (prev === owner) return;
    if (prev) armies[prev - 1].delete(tile);
    if (owner) armies[owner - 1].add(tile);
    map.setOwnerID(tile, owner);
    index.change(tile, prev, owner);
    const reference = fresh();
    for (const p of players) {
      const labels = index.islandLabels(p);
      const expected = reference.islandLabels(p);
      expect(!!labels).toBe(!!expected);
      const normalize = (l: Readonly<Uint32Array> | undefined) => {
        const roots = new Map<number, number>();
        const regions: number[] = [];
        for (const t of p.tiles()) {
          const id = l?.[t] ?? 0;
          if (!roots.has(id)) roots.set(id, t);
          regions.push(roots.get(id)!);
        }
        return regions;
      };
      expect(normalize(labels)).toEqual(normalize(expected));
    }
  };
  for (let t = 0; t < size * size; t++) update(t, 1);
  for (let i = 0; i < 1500; i++)
    update(random.nextInt(0, size * size), random.nextInt(0, 3));
});
