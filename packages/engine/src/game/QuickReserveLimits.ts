// Derive the share in this direction: 1 - 0.7 would move a legal 3/10
// garrison by one floating-point step when checking an existing save.
export const MIN_LOCAL_DENSITY_RATIO = 0.3;
export const MAX_RESERVE_SHARE = 1 - MIN_LOCAL_DENSITY_RATIO;
export const MAX_LOCAL_DENSITY_RATIO = 4;

export function reserveShare(requested: number) {
  return Math.max(0, Math.min(MAX_RESERVE_SHARE, requested));
}

// A cut or retreat can put an existing garrison outside its new shore's
// limits. Move the excess in proportion to spare room (or collect a deficit
// in proportion to spare troops). One blend suffices and preserves rank.
export function limitRegionMass(
  mass: Float64Array,
  tiles: ArrayLike<number>,
  count: number,
  mean: number,
) {
  if (mean === 0) {
    for (let i = 0; i < count; i++) mass[tiles[i]] = 0;
    return;
  }
  const floor = mean * MIN_LOCAL_DENSITY_RATIO;
  const ceiling = mean * MAX_LOCAL_DENSITY_RATIO;
  let excess = 0;
  let sum = 0;
  for (let i = 0; i < count; i++) {
    const t = tiles[i];
    const value = Math.min(ceiling, Math.max(floor, mass[t]));
    excess += mass[t] - value;
    sum += value;
    mass[t] = value;
  }
  if (!excess) return;
  const target = excess > 0 ? ceiling : floor;
  const blend = excess / (count * target - sum);
  for (let i = 0; i < count; i++) {
    const t = tiles[i];
    mass[t] += (target - mass[t]) * blend;
  }
}
