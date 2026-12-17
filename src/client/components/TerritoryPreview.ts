import type { GameMap } from "@openfront/engine-api/game/GameMap";
import { GameMapType } from "@openfront/engine-api/game/GameTypes";
import { loadCachedTerrainMap } from "../TerrainMapFileLoader";
import { QUICK_MAP_SIZE } from "../utilities/GameConfigHelpers";

// Use the same terrain as the match, including the actual coastline. No
// fictitious player markers: players choose their starts in the engine.
function relief(map: GameMap): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  const w = (canvas.width = map.width());
  const h = (canvas.height = map.height());
  const context = canvas.getContext("2d")!;
  const image = context.createImageData(w, h);
  const pixels = image.data;
  const elevation = (i: number, base: number) =>
    i >= 0 && i < w * h && map.isLand(i) && !map.isImpassable(i)
      ? map.magnitude(i)
      : base;
  for (let i = 0; i < w * h; i++) {
    const offset = i * 4;
    let r: number, g: number, b: number;
    const m = map.magnitude(i);
    if (map.isLand(i) && !map.isImpassable(i)) {
      const slope =
        elevation(i + 1, m) -
        elevation(i - 1, m) +
        (elevation(i + w, m) - elevation(i - w, m));
      const shade = Math.max(-38, Math.min(32, slope * 4));
      const coast = map.isShoreline(i) ? 23 : 0;
      const hills = Math.min(m / 17, 1);
      const snow = Math.min(1, Math.max(0, (m - 18) / 10));
      r = 117 + 97 * hills + snow * 31 + shade + coast;
      g = 186 + 12 * hills + snow * 47 + shade + coast;
      b = 151 - 7 * hills + snow * 97 + shade + coast;
    } else {
      const depth = map.isLand(i) ? 0 : Math.pow(1 - Math.min(1, m / 16), 3);
      r = 12 + 26 * depth;
      g = 46 + 63 * depth;
      b = 72 + 62 * depth;
    }
    pixels[offset] = r;
    pixels[offset + 1] = g;
    pixels[offset + 2] = b;
    pixels[offset + 3] = 255;
  }
  context.putImageData(image, 0, 0);
  return canvas;
}

export class TerritoryPreview extends HTMLElement {
  private selected?: GameMapType;
  set map(value: GameMapType) {
    if (this.selected === value) return;
    this.selected = value;
    void this.draw(value);
  }

  private async draw(value: GameMapType) {
    try {
      // The match's miniature already reflects the full-size mainland.
      const { miniGameMap } = await loadCachedTerrainMap(
        value,
        QUICK_MAP_SIZE,
        true,
      );
      if (this.selected !== value || !this.isConnected) return;
      this.replaceChildren(relief(miniGameMap));
    } catch {
      // The catalog thumbnail remains a usable fallback when the full
      // terrain hasn't downloaded. Starting a game can retry that load.
    }
  }
}
customElements.define("territory-preview", TerritoryPreview);
