import type { RenderSettings } from "./RenderSettings";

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

/**
 * Apply the flat pixel-art visual preset for Quick Play onto a fresh
 * RenderSettings object before user graphics overrides are layered on top.
 */
export function applyQuickPlayVisualStyle(settings: RenderSettings): void {
  Object.assign(settings.terrain, QUICK_PLAY_PIXEL_TERRAIN);
  settings.passEnabled.territoryPatterns = false;
  settings.mapOverlay.territorySaturation = 1.0;
  settings.mapOverlay.territoryAlpha = 0.8;
  settings.mapOverlay.quickTroopDarken = 0.52;
  settings.mapOverlay.quickTroopLighten = 0.5;
  settings.mapOverlay.quickTroopBlendMs = 60;
  settings.theme.borderDarken = 0.22;
  settings.theme.focusedBorderColor = "#ffffff";
}
