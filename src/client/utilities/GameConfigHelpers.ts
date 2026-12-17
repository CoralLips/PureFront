import {
  Difficulty,
  GameMapSize,
  GameMapType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { GameConfig } from "@openfront/engine-api/Schemas";

/**
 * Maps a slider value (0-400) to the nations config value.
 * 0 → "disabled", value === defaultNationCount → "default", otherwise → number.
 */
export function sliderToNationsConfig(
  sliderValue: number,
  defaultNationCount: number,
): GameConfig["nations"] {
  if (sliderValue === 0) return "disabled";
  if (sliderValue === defaultNationCount) return "default";
  return sliderValue;
}

/**
 * Maps a nations config value to a slider-friendly number.
 * "disabled" → 0, "default" → defaultNationCount, number → number.
 */
export function nationsConfigToSlider(
  nations: GameConfig["nations"],
  defaultNationCount: number,
): number {
  if (nations === "disabled") return 0;
  if (nations === "default") return defaultNationCount;
  return nations;
}

export function toOptionalNumber(
  value: number | string | undefined,
): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const numeric = Number(trimmed);
    return Number.isFinite(numeric) ? numeric : undefined;
  }
  return undefined;
}

export function preventDisallowedKeys(
  e: KeyboardEvent,
  disallowedKeys: string[],
): void {
  if (disallowedKeys.includes(e.key)) {
    e.preventDefault();
  }
}

export function parseBoundedIntegerFromInput(
  input: HTMLInputElement,
  {
    min,
    max,
    stripPattern = /[eE+-]/g,
    radix = 10,
  }: {
    min: number;
    max: number;
    stripPattern?: RegExp;
    radix?: number;
  },
): number | undefined {
  input.value = input.value.replace(stripPattern, "");
  const value = parseInt(input.value, radix);

  if (isNaN(value) || value < min || value > max) {
    return undefined;
  }

  return value;
}

export function parseBoundedFloatFromInput(
  input: HTMLInputElement,
  { min, max }: { min: number; max: number },
): number | undefined {
  const value = parseFloat(input.value);

  if (isNaN(value) || value < min || value > max) {
    return undefined;
  }

  return value;
}

export function getBotsForCompactMap(
  bots: number,
  compactMapEnabled: boolean,
): number {
  if (compactMapEnabled && bots === 400) {
    return 100;
  }

  if (!compactMapEnabled && bots === 100) {
    return 400;
  }

  return bots;
}

export function getNationsForCompactMap(
  nations: number,
  defaultNationCount: number,
  compactMapEnabled: boolean,
): number {
  const compactCount = Math.max(0, Math.floor(defaultNationCount * 0.25));
  if (compactMapEnabled) {
    // Only reduce if at the full default
    if (nations === defaultNationCount) {
      return compactCount;
    }
    return nations;
  }
  // Restoring from compact: if at the compact default, go back to full default
  if (nations === compactCount) {
    return defaultNationCount;
  }
  return nations;
}

export function getRandomMapType(except?: GameMapType): GameMapType {
  const maps = Object.values(GameMapType).filter((map) => map !== except);
  const randIdx = Math.floor(Math.random() * maps.length);
  return maps[randIdx] as GameMapType;
}

// Normal-size playable mainland after prepareQuickMap removes islands.
// Keep this synchronous for the first render, checked in QuickPlayMap.test.ts.
export const QUICK_LAND_TILES = {
  [GameMapType.Asia]: 925_258,
  [GameMapType.SouthAmerica]: 1_206_976,
  [GameMapType.China]: 1_550_823,
  [GameMapType.Caucasus]: 833_194,
  [GameMapType.EuropeClassic]: 901_612,
  [GameMapType.Iceland]: 1_069_348,
  [GameMapType.YellowSea]: 1_039_202,
  [GameMapType.Korea]: 741_106,
  [GameMapType.Australia]: 1_299_606,
  [GameMapType.CaspianSea]: 867_958,
  [GameMapType.Crimea]: 934_076,
  [GameMapType.Italia]: 627_932,
  [GameMapType.IndianSubcontinent]: 1_919_986,
  [GameMapType.FingerLakes]: 1_620_861,
  [GameMapType.RioDeJaneiro]: 1_439_883,
  [GameMapType.Lemnos]: 871_373,
} as const;
type QuickMap = keyof typeof QUICK_LAND_TILES;
export const QUICK_MAPS = Object.keys(QUICK_LAND_TILES) as readonly QuickMap[];

export const QUICK_MAP_SIZE = GameMapSize.Normal;
export const QUICK_DIFFICULTY = Difficulty.Medium;
export const QUICK_OPPONENT_OPTIONS = [1, 3, 6, 10, 16, 24, 32] as const;

export function quickOpponentCount(map: GameMapType): number {
  const land = QUICK_LAND_TILES[quickMapFor(map)];
  return Math.max(1, Math.round(land / 60_000) - 1);
}

// A bookmark made before the land-only rules may point to an island map.
// Keep it in quick play without silently opening the full settings form.
export function quickMapFor(map: GameMapType): QuickMap {
  const selected = QUICK_MAPS.find((entry) => entry === map);
  if (selected) return selected;
  return map === GameMapType.Europe ? GameMapType.EuropeClassic : QUICK_MAPS[0];
}

export function getQuickMap(except?: GameMapType): GameMapType {
  const pool = QUICK_MAPS.filter((map) => map !== except);
  return pool[Math.floor(Math.random() * pool.length)];
}

export function getUpdatedDisabledUnits(
  disabledUnits: UnitType[],
  unit: UnitType,
  checked: boolean,
): UnitType[] {
  return checked
    ? [...disabledUnits, unit]
    : disabledUnits.filter((u) => u !== unit);
}
