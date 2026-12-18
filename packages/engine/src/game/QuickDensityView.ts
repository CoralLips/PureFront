import type { Game } from "./Game";
import type { QuickMassField } from "./QuickMassField";

// Rendering can skip unchanged fields without changing the simulation.
export class QuickDensityView {
  #dirty = false;

  readonly invalidate = () => {
    this.#dirty = true;
  };

  view(
    game: Game,
    field: QuickMassField,
    hasRallies: boolean,
  ): Uint8Array | undefined {
    const { mass, stationed } = field;
    if (!this.#dirty && !hasRallies && (!stationed.size || game.ticks() % 4))
      return;
    const pixels = new Uint8Array(mass.length);
    this.#dirty = false;
    for (const [player] of stationed) {
      if (!player.isAlive()) continue;
      const ratioAt = field.densityRatio(player);
      player.tiles().forEach((t) => {
        const ratio = ratioAt(t);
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
