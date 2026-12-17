import type { Game, Player } from "./Game";

// Rendering can skip unchanged fields without changing the simulation.
export class QuickDensityView {
  #dirty = false;

  readonly invalidate = () => {
    this.#dirty = true;
  };

  view(
    game: Game,
    mass: Float64Array,
    stationed: ReadonlyMap<Player, number>,
    hasRallies: boolean,
  ): Uint8Array | undefined {
    if (!this.#dirty && !hasRallies && (!stationed.size || game.ticks() % 4))
      return;
    const pixels = new Uint8Array(mass.length);
    this.#dirty = false;
    for (const [player] of stationed) {
      if (!player.isAlive()) continue;
      const total = player.troops(),
        recorded = stationed.get(player)!;
      const scale = player.numTilesOwned() / Math.max(1, total, recorded);
      const raised = Math.max(0, total - recorded) / Math.max(1, total);
      player.tiles().forEach((t) => {
        const ratio = total > 0 ? Math.max(0, mass[t] * scale + raised) : 0;
        pixels[t] =
          ratio < 1
            ? 1 + Math.round(127 * ratio)
            : 128 + Math.round((127 * (ratio - 1)) / (ratio + 3));
      });
    }
    // Only actual reserves tint a territory. The map already shows
    // the field army as a number. Tinting its last capture made it
    // look as if soldiers were wandering behind the active line.
    return pixels;
  }
}
