import type {
  GameUpdates,
  PlayerID,
} from "@openfront/engine-api/game/GameTypes";
import {
  GameUpdateType,
  type QuickRallyUpdate,
} from "@openfront/engine-api/game/GameUpdates";

const MIN_ENCLOSURE_TILES = 20;
const SHORTFALL_TICKS = 35;
const OCCUPATION_TICKS = 25;

// Tick-local readings and transient hints for one panel. No DOM, settings,
// timers, or renderer dependencies. A new game starts with a new model.
export class QuickPlayHudModel {
  rally?: QuickRallyUpdate;
  enclosure: {
    tiles: number;
    tick: number;
    shortfall?: { missing: number; cost: number };
  } | null = null;
  occupation: {
    tiles: number;
    spent: number;
    tick: number;
    expires: number;
    done: boolean;
  } | null = null;

  update(
    updates: Partial<GameUpdates> | null,
    player: { id(): PlayerID },
    attackingTroops: number,
    currentTick: () => number,
  ) {
    // A rally is a fresh measurement each tick, not a persistent notification.
    this.rally = updates?.[GameUpdateType.QuickRally]?.find(
      (event) => event.playerID === player.id(),
    );
    const payments = updates?.[GameUpdateType.QuickOccupation];
    if (this.occupation || payments?.length) {
      const tick = currentTick();
      if (this.occupation?.tick !== tick) {
        for (const payment of payments ?? []) {
          if (payment.playerID !== player.id()) continue;
          if (!this.occupation || this.occupation.done)
            this.occupation = {
              tiles: 0,
              spent: 0,
              tick,
              expires: 0,
              done: false,
            };
          this.occupation.tiles += payment.tiles;
          this.occupation.spent += payment.spent;
          this.occupation.tick = tick;
          this.occupation.expires = tick + OCCUPATION_TICKS;
        }
        if (this.occupation && tick >= this.occupation.expires)
          this.occupation = null;
      }
      if (this.occupation && !attackingTroops) this.occupation.done = true;
    }
    if (this.enclosure) {
      // Share the hint line with the total cost, which already includes the pocket.
      const duration = this.enclosure.shortfall
        ? SHORTFALL_TICKS
        : this.occupation
          ? 10
          : 30;
      if (currentTick() - this.enclosure.tick >= duration)
        this.enclosure = null;
    }
    const events = updates?.[GameUpdateType.QuickEnclosure];
    let tiles = 0;
    for (const event of events ?? []) {
      if (event.playerID === player.id()) tiles += event.tiles;
    }
    if (Math.abs(tiles) >= MIN_ENCLOSURE_TILES) {
      this.enclosure = { tiles, tick: currentTick() };
      return;
    }
    // A second order can pay the bill in the very same tick. A warning
    // must never replace its confirmation or become a paid tile count.
    const gap = updates?.[GameUpdateType.QuickEnclosureShortfall]?.find(
      (e) => e.playerID === player.id() && e.tiles >= MIN_ENCLOSURE_TILES,
    );
    if (gap) {
      this.enclosure = {
        tiles: gap.tiles,
        tick: currentTick(),
        shortfall: { missing: gap.missing, cost: gap.cost },
      };
    }
    // Allow the paid part of the push to be read after the longer warning.
    if (
      this.enclosure?.shortfall &&
      this.occupation &&
      this.occupation.tick >= this.enclosure.tick
    ) {
      this.occupation.expires = Math.max(
        this.occupation.expires,
        this.enclosure.tick + SHORTFALL_TICKS + 15,
      );
    }
  }
}
