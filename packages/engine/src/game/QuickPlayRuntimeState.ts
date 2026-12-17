import type { EngineConfig } from "../configuration/EngineConfig";

// Local turn input. Serialized only in QuickTroopFlow's existing strength slot.
export class QuickPlayRuntimeState {
  focusStrength?: number;
}

// Runners construct one config per game. Preserve the previous aliasing for
// callers that reuse a config or set the slider before constructing the game.
// The simulation holds the resolved state directly; no lookups on the hot path.
const legacy = new WeakMap<EngineConfig, QuickPlayRuntimeState>();

export function quickRuntimeFor(config: EngineConfig): QuickPlayRuntimeState {
  let state = legacy.get(config);
  if (!state) {
    state = new QuickPlayRuntimeState();
    legacy.set(config, state);
  }
  return state;
}
