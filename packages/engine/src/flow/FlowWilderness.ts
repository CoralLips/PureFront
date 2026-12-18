import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import { TerrainType } from "@openfront/engine-api/game/GameTypes";
import {
  MIN_WILDERNESS_STRIDE,
  STARTING_MANPOWER,
} from "../configuration/EngineConfig";

const MAX_STRIDE = 2;
const HALF_SPEED_DENSITY = 400;
// Plains take 2,000 * 16.5 / troops units of time against two steps per tick.
const PLAINS_STRIDE_SCALE = 16_500;
const ROUGHNESS = 0.15;

/**
 * Arrival times on the advancing edge, in plains-tile distances. Keep just
 * the cells still supplying the front, never a second copy of the map.
 */
export class WildernessWave {
  private edge = new Map<TileRef, number>();
  private next = new Map<TileRef, number>();
  private reach = 0;

  beginTick(
    map: GameMap,
    contacts: readonly { srcTile: TileRef; dstTile: TileRef }[],
    width: number,
    focus: number,
  ) {
    let left = Infinity,
      top = Infinity,
      right = -Infinity,
      bottom = -Infinity;
    for (const { srcTile, dstTile } of contacts) {
      const x = map.x(dstTile),
        y = map.y(dstTile);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
      const time = this.edge.get(srcTile);
      if (time !== undefined) this.next.set(srcTile, time);
    }
    const old = this.edge;
    this.edge = this.next;
    this.next = old;
    old.clear();
    // A four-connected front can advance at most one diagonal half-step per
    // tick. Limit radial speed as well when supply saturates the whole edge.
    // Estimate arc length for marching pace only. Clamp the rise to the
    // actual span so that noise on a straight shoreline adds no free lanes.
    const rise = Math.min(contacts.length - width, right - left, bottom - top);
    this.reach =
      this.reach === 0
        ? 1 + ROUGHNESS
        : this.reach + (rise ? Math.SQRT1_2 + (1 - Math.SQRT1_2) * focus : 1);
    return Math.sqrt(width * width + (rise * (1 - focus)) ** 2);
  }

  at(tile: TileRef): number {
    return this.edge.get(tile) ?? 0;
  }

  // Upwind eikonal update: (t-x)^2 + (t-y)^2 = step^2. Use only real
  // orthogonal contacts. Two opposite neighbours do not count as two axes.
  arrival(x: number, y: number, terrain: TerrainType, noise: number): number {
    // Classic route preference, separate from the occupation price.
    const mag =
      terrain === TerrainType.Plains
        ? 1
        : terrain === TerrainType.Highland
          ? 1.5
          : 2;
    const step = mag * (1 + ROUGHNESS * (2 * noise - 1));
    const delta = Math.abs(x - y);
    const t =
      Math.min(x, y) +
      (delta >= step
        ? step
        : (delta + Math.sqrt(2 * step * step - delta * delta)) / 2);
    return t <= this.reach ? t : Infinity;
  }

  capture(tile: TileRef, arrival: number) {
    this.edge.set(tile, arrival);
  }
}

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
