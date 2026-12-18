import {
  MIN_WILDERNESS_STRIDE,
  STARTING_MANPOWER,
} from "../configuration/EngineConfig";

const MAX_STRIDE = 2;
const HALF_SPEED_DENSITY = 400;
// Plains take 2,000 * 16.5 / troops units of time against two steps per tick.
const PLAINS_STRIDE_SCALE = 16_500;

/**
 * Fractional plains tiles per tick for one order. Frontage counts distinct
 * eligible destinations, restricted to the actual tip for a point order.
 * The caller handles local supply, terrain, payment and fractional carry.
 */
export function wildernessTilesPerTick(
  budgetRemaining: number,
  frontage: number,
  focus: number,
  budgetInitial: number,
): number {
  if (budgetRemaining <= 0 || frontage <= 0) return 0;

  // A point starts on one tile and spreads with the perimeter of its paid
  // area. On plains 0.8 * sqrt(raw spent) is 3.2 * sqrt(tiles gained).
  const tip = 1 + 0.8 * Math.sqrt(Math.max(0, budgetInitial - budgetRemaining));
  const spread = frontage - ((frontage - 1) * focus * Math.sqrt(focus)) / 3;
  // Smoothly concentrate above half focus. The tip's physical frontage
  // already excludes the flanks, so phase out the line-width discount.
  const t = Math.max(0, 2 * focus - 1);
  const point = t * t * (3 - 2 * t);
  const lanes = spread + (frontage - spread) * point;
  const width = spread + (tip - spread) * point;
  const stride = Math.max(
    MIN_WILDERNESS_STRIDE,
    Math.min(0.4, budgetRemaining / PLAINS_STRIDE_SCALE),
  );
  // Mean of the opening's 0..4 extra lanes and final tile rounding.
  const opening = (width + 2) * stride + 0.5;

  // Surplus troops fill unused marching capacity. The physical line always
  // caps travel, including a point order entering a one-tile pass.
  const capacity = lanes * MAX_STRIDE;
  const halfSpeed = lanes * HALF_SPEED_DENSITY;
  const surplus = Math.max(0, budgetRemaining - STARTING_MANPOWER);
  const march = (base: number, troops: number) =>
    base + ((capacity - base) * troops) / (troops + halfSpeed);
  return Math.min(
    march(lanes * MIN_WILDERNESS_STRIDE, budgetRemaining),
    march(opening, surplus),
  );
}
