import {
  createThemeSettings,
  type RenderSettings,
  type ThemeSettings,
} from "./RenderSettings";

/**
 * Crisp flat-pixel terrain palette for Quick Play, replacing OpenFront's
 * per-elevation noise gradients with clean solid color bands.
 */
export const QUICK_PLAY_PIXEL_TERRAIN = {
  backgroundColor: "#1b2632",
  oceanColor: "#2d6796",
  sandColor: "#e4d8a8",
  plainsColor: "#98cc78",
  highlandColor: "#d9c27e",
  mountainColor: "#dde3ea",
  flat: true,
} as const;

export const QUICK_PLAY_HUMAN_COLORS = [
  "#ff4d4f",
  "#2563eb",
  "#16a34a",
  "#f59e0b",
  "#06b6d4",
  "#9333ea",
  "#ec4899",
  "#ea580c",
  "#10b981",
  "#3b82f6",
  "#eab308",
  "#d946ef",
  "#14b8a6",
  "#ef4444",
  "#6366f1",
  "#84cc16",
  "#f97316",
  "#0ea5e9",
  "#a855f7",
  "#22c55e",
] as const;

export const QUICK_PLAY_NATION_COLORS = [
  "#e05a47",
  "#3b82c4",
  "#4aa96c",
  "#e0a526",
  "#2ca6a4",
  "#8e5ec2",
  "#d95b8c",
  "#de7c3b",
  "#5cb85c",
  "#5271d6",
  "#c9b42e",
  "#b459b8",
  "#2e98c4",
  "#d64f5e",
  "#689f38",
  "#e68a2e",
  "#3e9c82",
  "#7368c9",
  "#cc6a7f",
  "#c78d3a",
  "#3c9e58",
  "#4f7bb8",
  "#a68c2e",
  "#9e579d",
] as const;

/** Build the pure-color flat-pixel ThemeSettings used by Quick Play. */
export function createQuickPlayThemeSettings(): ThemeSettings {
  const base = createThemeSettings("default");
  return {
    ...base,
    humanColors: [...QUICK_PLAY_HUMAN_COLORS],
    nationColors: [...QUICK_PLAY_NATION_COLORS],
    borderDarken: 0.24,
    borderLightnessScale: 1,
    focusedBorderColor: "#1e293b",
    spawnHighlightColor: "#ffe047",
  };
}

/**
 * Apply the flat pixel-art visual preset for Quick Play onto a fresh
 * RenderSettings object before user graphics overrides are layered on top.
 */
export function applyQuickPlayVisualStyle(settings: RenderSettings): void {
  Object.assign(settings.terrain, QUICK_PLAY_PIXEL_TERRAIN);
  settings.passEnabled.territoryPatterns = false;
  settings.passEnabled.railroad = false;
  settings.passEnabled.unit = false;
  settings.passEnabled.falloutBloom = false;
  settings.passEnabled.falloutLight = false;
  settings.passEnabled.structure = false;
  settings.passEnabled.bar = false;
  settings.passEnabled.trail = false;
  settings.mapOverlay.territoryDefenseDarken = 1.0;
  settings.mapOverlay.defenseCheckerDarken = 1.0;
  settings.mapOverlay.territorySaturation = 1.0;
  settings.mapOverlay.territoryAlpha = 0.84;
  settings.mapOverlay.embargoTintRatio = 0.85;
  settings.mapOverlay.quickTroopDarken = 1.0;
  settings.mapOverlay.quickTroopLighten = 1.0;
  settings.theme = createQuickPlayThemeSettings();
}
