// Shared by the input handler and the simulation. Footprints are sampled
// in input time, then held and released in game time.
export const GUARD_SAMPLE_MS = 100;
export const GUARD_FULL_SAMPLES = 30;
export const guardPaintKinds = ["start", "move", "resume", "quick"] as const;
export type GuardPaint = (typeof guardPaintKinds)[number];
