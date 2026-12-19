import { PlayerType } from "@openfront/engine-api/game/GameTypes";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyQuickPlayVisualStyle,
  createQuickPlayThemeSettings,
  QUICK_PLAY_HUMAN_COLORS,
  QUICK_PLAY_NATION_COLORS,
  QUICK_PLAY_PIXEL_TERRAIN,
} from "../../../src/client/render/gl/QuickPlayVisualStyle";
import { applyGraphicsOverrides } from "../../../src/client/render/gl/RenderOverrides";
import { createRenderSettings } from "../../../src/client/render/gl/RenderSettings";
import {
  encodeTerrainTile,
  hexToRgb,
  type TerrainColorOverrides,
} from "../../../src/client/render/gl/utils/ColorUtils";
import { themeProvider } from "../../../src/client/theme/ThemeProvider";
import type { PlayerView } from "../../../src/client/view";

function sampleTile(tb: number, colors?: TerrainColorOverrides): number[] {
  const out = new Uint8Array(4);
  encodeTerrainTile(tb, out, 0, colors);
  return Array.from(out);
}

describe("quick-play flat pixel visual style", () => {
  afterEach(() => {
    themeProvider.reset();
  });

  it("preserves continuous elevation gradients when flat mode is disabled", () => {
    const plainsLow = sampleTile(0x80 | 0);
    const plainsHigh = sampleTile(0x80 | 5);
    expect(plainsLow).not.toEqual(plainsHigh);

    const waterShallow = sampleTile(1);
    const waterDeep = sampleTile(8);
    expect(waterShallow).not.toEqual(waterDeep);
  });

  it("renders crisp flat bands and 2-step ocean depth when flat mode is enabled", () => {
    const palette: TerrainColorOverrides = {
      backgroundColor: hexToRgb(QUICK_PLAY_PIXEL_TERRAIN.backgroundColor)!,
      oceanColor: hexToRgb(QUICK_PLAY_PIXEL_TERRAIN.oceanColor)!,
      sandColor: hexToRgb(QUICK_PLAY_PIXEL_TERRAIN.sandColor)!,
      plainsColor: hexToRgb(QUICK_PLAY_PIXEL_TERRAIN.plainsColor)!,
      highlandColor: hexToRgb(QUICK_PLAY_PIXEL_TERRAIN.highlandColor)!,
      mountainColor: hexToRgb(QUICK_PLAY_PIXEL_TERRAIN.mountainColor)!,
      flat: true,
    };

    expect(sampleTile(0x80 | 0, palette)).toEqual(
      sampleTile(0x80 | 8, palette),
    );
    expect(sampleTile(0x80 | 0, palette)).toEqual([
      ...palette.plainsColor!,
      255,
    ]);

    expect(sampleTile(0x80 | 10, palette)).toEqual(
      sampleTile(0x80 | 18, palette),
    );
    expect(sampleTile(0x80 | 10, palette)).toEqual([
      ...palette.highlandColor!,
      255,
    ]);

    expect(sampleTile(0x80 | 20, palette)).toEqual(
      sampleTile(0x80 | 29, palette),
    );
    expect(sampleTile(0x80 | 20, palette)).toEqual([
      ...palette.mountainColor!,
      255,
    ]);

    expect(sampleTile(0x80 | 0x40, palette)).toEqual([
      ...palette.sandColor!,
      255,
    ]);

    expect(sampleTile(0x80 | 31, palette)).toEqual([
      ...palette.backgroundColor!,
      255,
    ]);

    const oceanBase = palette.oceanColor!;
    expect(sampleTile(2, palette)).toEqual([...oceanBase, 255]);
    expect(sampleTile(7, palette)).toEqual([
      oceanBase[0] - 12,
      oceanBase[1] - 12,
      oceanBase[2] - 12,
      255,
    ]);

    expect(sampleTile(0x40, palette)).toEqual([
      Math.round(0.75 * oceanBase[0] + 63.75),
      Math.round(0.75 * oceanBase[1] + 63.75),
      Math.round(0.75 * oceanBase[2] + 63.75),
      255,
    ]);
  });

  it("configures quick-play flat pixel defaults while respecting explicit user overrides", () => {
    const settings = createRenderSettings();
    applyQuickPlayVisualStyle(settings);

    expect(settings.terrain.flat).toBe(true);
    expect(settings.terrain.oceanColor).toBe(
      QUICK_PLAY_PIXEL_TERRAIN.oceanColor,
    );
    expect(settings.passEnabled.territoryPatterns).toBe(false);
    expect(settings.mapOverlay.territorySaturation).toBe(1.0);
    expect(settings.mapOverlay.territoryAlpha).toBe(0.84);
    expect(settings.mapOverlay.embargoTintRatio).toBe(0.85);
    expect(settings.mapOverlay.quickTroopDarken).toBe(0.42);
    expect(settings.mapOverlay.quickTroopLighten).toBe(0.28);
    expect(settings.mapOverlay.quickTroopBlendMs).toBe(190);
    expect(settings.theme.borderDarken).toBe(0.24);
    expect(settings.theme.focusedBorderColor).toBe("#1e293b");

    applyGraphicsOverrides(settings, {
      terrain: { oceanColor: "#112233" },
    });
    expect(settings.terrain.oceanColor).toBe("#112233");
    expect(settings.terrain.flat).toBe(true);
  });

  it("leaves the configured density interpolation period intact", () => {
    const settings = createRenderSettings();
    settings.mapOverlay.quickTroopBlendMs = 150;
    applyQuickPlayVisualStyle(settings);
    expect(settings.mapOverlay.quickTroopBlendMs).toBe(150);
  });

  it("wires pure-color human and nation palettes into ThemeProvider without affecting classic resets", () => {
    const themeSettings = createQuickPlayThemeSettings();
    expect(themeSettings.humanColors).toEqual([...QUICK_PLAY_HUMAN_COLORS]);
    expect(themeSettings.nationColors).toEqual([...QUICK_PLAY_NATION_COLORS]);
    expect(themeSettings.borderDarken).toBe(0.24);
    expect(themeSettings.focusedBorderColor).toBe("#1e293b");

    const humanPlayer = {
      id: () => "human-1",
      team: () => null,
      type: () => PlayerType.Human,
    } as unknown as PlayerView;
    const nationPlayer = {
      id: () => "nation-1",
      team: () => null,
      type: () => PlayerType.Nation,
    } as unknown as PlayerView;

    themeProvider.reset(themeSettings);
    const quickHumanHex = themeProvider
      .current()
      .territoryColor(humanPlayer)
      .toHex();
    const quickNationHex = themeProvider
      .current()
      .territoryColor(nationPlayer)
      .toHex();
    expect(QUICK_PLAY_HUMAN_COLORS).toContain(quickHumanHex);
    expect(QUICK_PLAY_NATION_COLORS).toContain(quickNationHex);
    expect(themeProvider.current().focusedBorderColor().toHex()).toBe(
      "#1e293b",
    );

    themeProvider.reset();
    expect(themeProvider.current().focusedBorderColor().toHex()).toBe(
      "#e6e6e6",
    );
  });
});
