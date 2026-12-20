import { GameConfigPatch } from "@openfront/engine-api/Schemas";
import { GameEvent } from "@openfront/shared/EventBus";

// Sent from the lobby screens, which load before the game client: here, not
// in Transport, so emitting them doesn't pull the connection into the
// homepage's bundle.

export class SendKickPlayerIntentEvent implements GameEvent {
  constructor(public readonly target: string) {}
}

export class SendUpdateGameConfigIntentEvent implements GameEvent {
  constructor(public readonly config: GameConfigPatch) {}
}

export class SendToggleGameStartTimer implements GameEvent {
  constructor() {}
}

// Switch between playing and watching from the lobby screen.
export class SendSpectateEvent implements GameEvent {
  constructor(public readonly spectator: boolean) {}
}

// Local UI only. No wire intent or recorded pause turn is needed for results.
export class QuickResultVisibilityEvent implements GameEvent {
  constructor(public readonly visible: boolean) {}
}

// Sent on the current match bus only. Before the HUD mounts, Back can
// cancel loading directly without waiting for a confirmation listener.
export class QuickExitRequest implements GameEvent {
  handled = false;
}
