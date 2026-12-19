import type { GameMap } from "@openfront/engine-api/game/GameMap";
import { GameMapType } from "@openfront/engine-api/game/GameTypes";
import { loadCachedTerrainMap } from "../TerrainMapFileLoader";
import { QUICK_MAP_SIZE } from "../utilities/GameConfigHelpers";

export type PreviewMapLike = Pick<
  GameMap,
  "width" | "height" | "isLand" | "isImpassable" | "isShoreline" | "magnitude"
>;

interface Rgb {
  r: number;
  g: number;
  b: number;
}

const FACTION_PALETTE: readonly Rgb[] = [
  { r: 0xff, g: 0x4d, b: 0x4f },
  { r: 0x25, g: 0x63, b: 0xeb },
  { r: 0x16, g: 0xa3, b: 0x4a },
  { r: 0xf5, g: 0x9e, b: 0x0b },
  { r: 0xa8, g: 0x55, b: 0xf7 },
];

const SIM_STEP_MS = 66;
const RESTART_DOMINANCE = 0.82;
const MAX_STALL_TICKS = 22;

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return {
    r: Math.round(a.r + (b.r - a.r) * t),
    g: Math.round(a.g + (b.g - a.g) * t),
    b: Math.round(a.b + (b.b - a.b) * t),
  };
}

function buildFlatTerrainRgba(map: PreviewMapLike): {
  base: Uint8ClampedArray;
  passable: Uint8Array;
  passableIdx: number[];
} {
  const w = map.width();
  const h = map.height();
  const total = w * h;
  const base = new Uint8ClampedArray(total * 4);
  const passable = new Uint8Array(total);
  const passableIdx: number[] = [];

  const deepOcean: Rgb = { r: 0x1c, g: 0x4a, b: 0x70 };
  const coastalWater: Rgb = { r: 0x2d, g: 0x67, b: 0x96 };
  const sand: Rgb = { r: 0xe4, g: 0xd8, b: 0xa8 };
  const plains: Rgb = { r: 0x98, g: 0xcc, b: 0x78 };
  const highland: Rgb = { r: 0xd9, g: 0xc2, b: 0x7e };
  const mountain: Rgb = { r: 0xd5, g: 0xdc, b: 0xe3 };
  const impassableRock: Rgb = { r: 0x64, g: 0x70, b: 0x7d };

  for (let i = 0; i < total; i++) {
    let rgb: Rgb;
    const m = map.magnitude(i);
    if (map.isLand(i) && !map.isImpassable(i)) {
      passable[i] = 1;
      passableIdx.push(i);
      const land = m >= 20 ? mountain : m >= 10 ? highland : plains;
      rgb = map.isShoreline(i) ? mixRgb(land, sand, 0.48) : land;
    } else if (map.isLand(i)) {
      rgb = impassableRock;
    } else {
      rgb = m <= 4 ? coastalWater : deepOcean;
    }
    const o = i * 4;
    base[o] = rgb.r;
    base[o + 1] = rgb.g;
    base[o + 2] = rgb.b;
    base[o + 3] = 255;
  }

  return { base, passable, passableIdx };
}

export interface PreviewSim {
  readonly width: number;
  readonly height: number;
  readonly owner: Uint8Array;
  step(): void;
  sparkAt(x: number, y: number, continueStroke?: boolean): boolean;
  reset(nextSeed?: number): void;
  renderToImageData(out: Uint8ClampedArray): void;
}

/**
 * Lightweight deterministic live pixel skirmish simulator for the homepage
 * map frame. Keeps rendering purely CPU-side on small miniature maps so
 * the homepage loads instantaneously while staying directly playable.
 */
export function createPreviewSim(map: PreviewMapLike, seed = 1): PreviewSim {
  const w = map.width();
  const h = map.height();
  const total = w * h;
  const { base, passable, passableIdx } = buildFlatTerrainRgba(map);
  const owner = new Uint8Array(total);
  const factions = FACTION_PALETTE.length;
  const frontiers: number[][] = Array.from({ length: factions + 1 }, () => []);
  const boostQueue: number[][] = Array.from({ length: factions + 1 }, () => []);
  const counts = new Uint32Array(factions + 1);

  let rng = seed >>> 0 || 1;
  let currentSeed = seed;
  let stallTicks = 0;
  let clickCount = 0;
  let strokeFaction = 0;

  const nextRand = () => {
    rng = (1664525 * rng + 1013904223) >>> 0;
    return rng / 0x100000000;
  };

  const reset = (nextSeed = currentSeed + 1) => {
    currentSeed = nextSeed;
    rng = (nextSeed * 2654435761) >>> 0 || 1;
    owner.fill(0);
    counts.fill(0);
    stallTicks = 0;
    strokeFaction = 0;
    for (let f = 1; f <= factions; f++) {
      frontiers[f].length = 0;
      boostQueue[f].length = 0;
    }
    if (passableIdx.length === 0) return;

    // Sample candidate coordinates to spread up to 5 spawns cleanly.
    const stride = Math.max(1, Math.floor(passableIdx.length / 260));
    const candidates: number[] = [];
    for (let i = 0; i < passableIdx.length; i += stride) {
      candidates.push(passableIdx[i]);
    }
    const chosen: number[] = [
      candidates[Math.floor(nextRand() * candidates.length)],
    ];
    while (chosen.length < factions && chosen.length < candidates.length) {
      let bestTile = -1;
      let bestMinDist = -1;
      for (const c of candidates) {
        if (owner[c] !== 0) continue;
        const cx = c % w;
        const cy = Math.floor(c / w);
        let minDist = Infinity;
        for (const picked of chosen) {
          const px = picked % w;
          const py = Math.floor(picked / w);
          const d = (cx - px) * (cx - px) + (cy - py) * (cy - py);
          if (d < minDist) minDist = d;
        }
        if (minDist > bestMinDist) {
          bestMinDist = minDist;
          bestTile = c;
        }
      }
      if (bestTile < 0) break;
      chosen.push(bestTile);
    }

    for (let idx = 0; idx < chosen.length; idx++) {
      const f = idx + 1;
      const center = chosen[idx];
      owner[center] = f;
      counts[f] = 1;
      frontiers[f].push(center);
    }
  };

  const tryClaim = (
    f: number,
    targetIdx: number,
    boosted: boolean,
  ): boolean => {
    if (!passable[targetIdx]) return false;
    const prev = owner[targetIdx];
    if (prev === f) return false;
    const m = map.magnitude(targetIdx);
    const terrainFactor = m >= 20 ? 0.45 : m >= 10 ? 0.68 : 0.94;
    const combatFactor = prev === 0 ? 1 : boosted ? 0.72 : 0.36;
    if (nextRand() > terrainFactor * combatFactor) return false;
    if (prev > 0) counts[prev]--;
    owner[targetIdx] = f;
    counts[f]++;
    frontiers[f].push(targetIdx);
    if (boosted) boostQueue[f].push(targetIdx);
    return true;
  };

  const expandTile = (f: number, tile: number, boosted: boolean): boolean => {
    const x = tile % w;
    const y = Math.floor(tile / w);
    let progressed = false;
    let hasExternalNeighbor = false;
    const neighbors = [
      x > 0 ? tile - 1 : -1,
      x + 1 < w ? tile + 1 : -1,
      y > 0 ? tile - w : -1,
      y + 1 < h ? tile + w : -1,
    ];
    for (const n of neighbors) {
      if (n < 0 || !passable[n]) continue;
      if (owner[n] !== f) {
        hasExternalNeighbor = true;
        if (tryClaim(f, n, boosted)) progressed = true;
      }
    }
    if (hasExternalNeighbor && owner[tile] === f && !boosted) {
      frontiers[f].push(tile);
    }
    return progressed;
  };

  const step = () => {
    if (passableIdx.length === 0) return;

    let maxOwned = 0;
    for (let f = 1; f <= factions; f++) {
      if (counts[f] > maxOwned) maxOwned = counts[f];
    }
    if (
      maxOwned >= passableIdx.length * RESTART_DOMINANCE ||
      stallTicks >= MAX_STALL_TICKS
    ) {
      reset(currentSeed + 1);
      return;
    }

    const baseBudget = Math.max(
      4,
      Math.min(44, Math.floor(Math.sqrt(passableIdx.length) * 0.42)),
    );
    let anyProgress = false;

    for (let f = 1; f <= factions; f++) {
      const bq = boostQueue[f];
      const boostSteps = Math.min(bq.length, 16);
      for (let i = 0; i < boostSteps; i++) {
        const idx = bq.shift()!;
        if (owner[idx] === f && expandTile(f, idx, true)) {
          anyProgress = true;
        }
      }

      const fq = frontiers[f];
      if (fq.length === 0) continue;
      const steps = Math.min(fq.length, baseBudget);
      for (let i = 0; i < steps; i++) {
        const pick = Math.floor(nextRand() * fq.length);
        const tile = fq[pick];
        fq[pick] = fq[fq.length - 1];
        fq.pop();
        if (owner[tile] === f && expandTile(f, tile, false)) {
          anyProgress = true;
        }
      }
      if (fq.length > 600) {
        fq.length = 600;
      }
    }

    stallTicks = anyProgress ? 0 : stallTicks + 1;
  };

  const sparkAt = (x: number, y: number, continueStroke = false): boolean => {
    if (x < 0 || y < 0 || x >= w || y >= h) return false;
    const center = y * w + x;
    if (!passable[center]) return false;

    // Keep one cohesive faction color across a single drag stroke;
    // on a fresh click, pick the nearby owner or cycle the palette.
    let chosenFaction =
      continueStroke && strokeFaction > 0 ? strokeFaction : owner[center];
    if (chosenFaction === 0) {
      let bestDist = Infinity;
      for (let r = 1; r <= 6 && chosenFaction === 0; r++) {
        for (let dy = -r; dy <= r; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -r; dx <= r; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= w) continue;
            const o = owner[ny * w + nx];
            if (o > 0) {
              const d = dx * dx + dy * dy;
              if (d < bestDist) {
                bestDist = d;
                chosenFaction = o;
              }
            }
          }
        }
      }
    }
    if (chosenFaction === 0) {
      clickCount++;
      chosenFaction = ((clickCount - 1) % factions) + 1;
    }
    strokeFaction = chosenFaction;

    const radius = Math.max(2, Math.min(5, Math.round(Math.min(w, h) / 48)));
    for (let dy = -radius; dy <= radius; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= h) continue;
      for (let dx = -radius; dx <= radius; dx++) {
        if (dx * dx + dy * dy > radius * radius) continue;
        const nx = x + dx;
        if (nx < 0 || nx >= w) continue;
        const idx = ny * w + nx;
        if (!passable[idx]) continue;
        const prev = owner[idx];
        if (prev !== chosenFaction) {
          if (prev > 0) counts[prev]--;
          owner[idx] = chosenFaction;
          counts[chosenFaction]++;
        }
        frontiers[chosenFaction].push(idx);
        boostQueue[chosenFaction].push(idx);
      }
    }
    stallTicks = 0;
    return true;
  };

  const renderToImageData = (out: Uint8ClampedArray) => {
    out.set(base);
    for (let i = 0; i < total; i++) {
      const f = owner[i];
      if (f === 0) continue;
      const x = i % w;
      const y = Math.floor(i / w);
      const isBorder =
        (x > 0 && passable[i - 1] && owner[i - 1] !== f) ||
        (x + 1 < w && passable[i + 1] && owner[i + 1] !== f) ||
        (y > 0 && passable[i - w] && owner[i - w] !== f) ||
        (y + 1 < h && passable[i + w] && owner[i + w] !== f);

      const fc = FACTION_PALETTE[f - 1];
      const o = i * 4;
      if (isBorder) {
        out[o] = Math.round(fc.r * 0.55);
        out[o + 1] = Math.round(fc.g * 0.55);
        out[o + 2] = Math.round(fc.b * 0.55);
      } else {
        out[o] = Math.round(base[o] * 0.16 + fc.r * 0.84);
        out[o + 1] = Math.round(base[o + 1] * 0.16 + fc.g * 0.84);
        out[o + 2] = Math.round(base[o + 2] * 0.16 + fc.b * 0.84);
      }
    }
  };

  reset(seed);
  // Pre-seed 10 quick ticks so the map opens already lively.
  for (let i = 0; i < 10; i++) step();

  return {
    width: w,
    height: h,
    owner,
    step,
    sparkAt,
    reset,
    renderToImageData,
  };
}

export class TerritoryPreview extends HTMLElement {
  private selected?: GameMapType;
  private rafId: number | null = null;
  private cleanupCanvas: (() => void) | null = null;
  private startLoop: (() => void) | null = null;

  private readonly onGameStarting = () => {
    this.pauseAnimation();
  };

  private readonly onMenuRestored = () => {
    if (this.isConnected && !document.body.classList.contains("in-game")) {
      this.startLoop?.();
    }
  };

  connectedCallback() {
    document.addEventListener("game-starting", this.onGameStarting);
    document.addEventListener("menu-restored", this.onMenuRestored);
    this.onMenuRestored();
  }

  set map(value: GameMapType) {
    if (this.selected === value) return;
    this.selected = value;
    void this.draw(value);
  }

  disconnectedCallback() {
    document.removeEventListener("game-starting", this.onGameStarting);
    document.removeEventListener("menu-restored", this.onMenuRestored);
    this.stopAnimation();
  }

  private pauseAnimation() {
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private stopAnimation() {
    this.pauseAnimation();
    this.startLoop = null;
    this.cleanupCanvas?.();
    this.cleanupCanvas = null;
  }

  private async draw(value: GameMapType) {
    this.stopAnimation();
    try {
      const { miniGameMap } = await loadCachedTerrainMap(
        value,
        QUICK_MAP_SIZE,
        true,
      );
      if (this.selected !== value || !this.isConnected) return;

      const sim = createPreviewSim(miniGameMap, value.length * 31 + 7);
      const canvas = document.createElement("canvas");
      canvas.width = sim.width;
      canvas.height = sim.height;
      const context = canvas.getContext("2d");
      if (!context) return;
      const image = context.createImageData(sim.width, sim.height);

      const paint = () => {
        sim.renderToImageData(image.data);
        context.putImageData(image, 0, 0);
      };

      const pointToTile = (e: PointerEvent) => {
        const rect = canvas.getBoundingClientRect();
        const scale = Math.min(
          rect.width / canvas.width,
          rect.height / canvas.height,
        );
        if (!(scale > 0)) return null;
        const offsetX = (rect.width - canvas.width * scale) / 2;
        const offsetY = (rect.height - canvas.height * scale) / 2;
        return {
          x: Math.floor((e.clientX - rect.left - offsetX) / scale),
          y: Math.floor((e.clientY - rect.top - offsetY) / scale),
        };
      };

      let dragging = false;
      const handleSpark = (e: PointerEvent, continueStroke: boolean) => {
        const pt = pointToTile(e);
        if (pt && sim.sparkAt(pt.x, pt.y, continueStroke)) {
          paint();
        }
      };
      const onPointerDown = (e: PointerEvent) => {
        if (e.button !== 0) return;
        dragging = true;
        handleSpark(e, false);
      };
      const onPointerMove = (e: PointerEvent) => {
        if (!dragging || (e.buttons & 1) === 0) return;
        handleSpark(e, true);
      };
      const onPointerUp = () => {
        dragging = false;
      };

      canvas.addEventListener("pointerdown", onPointerDown);
      canvas.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", onPointerUp);
      this.cleanupCanvas = () => {
        canvas.removeEventListener("pointerdown", onPointerDown);
        canvas.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", onPointerUp);
      };

      paint();
      this.replaceChildren(canvas);

      if (typeof requestAnimationFrame === "function") {
        let lastStep = performance.now();
        const loop = (now: number) => {
          if (
            this.selected !== value ||
            !this.isConnected ||
            document.body.classList.contains("in-game")
          ) {
            this.rafId = null;
            return;
          }
          if (!document.hidden && now - lastStep >= SIM_STEP_MS) {
            lastStep = now;
            sim.step();
            paint();
          }
          this.rafId = requestAnimationFrame(loop);
        };
        this.startLoop = () => {
          if (this.rafId !== null || this.selected !== value) return;
          lastStep = performance.now();
          this.rafId = requestAnimationFrame(loop);
        };
        if (!document.body.classList.contains("in-game")) {
          this.startLoop();
        }
      }
    } catch {
      // The catalog thumbnail remains a usable fallback when full terrain hasn't downloaded.
    }
  }
}
customElements.define("territory-preview", TerritoryPreview);
