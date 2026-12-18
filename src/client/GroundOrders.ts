import type { TileRef } from "@openfront/engine-api/game/GameMap";
import type { PlayerID } from "@openfront/engine-api/game/GameTypes";
import type { EventBus } from "@openfront/shared/EventBus";
import type { GameRenderer } from "./hud/GameRenderer";
import { QuickTacticalVisualEvent } from "./hud/QuickTacticalVisuals";
import { modeCapabilities } from "./ModeCapabilities";
import { SendAttackIntentEvent } from "./Transport";
import { translateText } from "./Utils";
import type { GameView, PlayerView } from "./view";

export function guardTileAt(
  game: GameView,
  renderer: Pick<GameRenderer, "transformHandler" | "uiState">,
  active: boolean,
  x: number,
  y: number,
): TileRef | null {
  const me = game.myPlayer();
  if (
    !active ||
    game.inSpawnPhase() ||
    !me?.isAlive() ||
    renderer.uiState.ghostStructure !== null
  )
    return null;
  const cell = renderer.transformHandler.screenToWorldCoordinates(x, y);
  if (!game.isValidCoord(cell.x, cell.y)) return null;
  const tile = game.ref(cell.x, cell.y);
  return game.isLand(tile) &&
    !game.isImpassable(tile) &&
    game.ownerID(tile) === me.smallID()
    ? tile
    : null;
}

// Snapshot quick-play aim and ratio before asking the worker. Classic inputs
// retain the live ratio. In both modes the available troops are read on send.
export function issueGroundOrder(
  game: GameView,
  renderer: Pick<GameRenderer, "uiState">,
  eventBus: EventBus,
  myPlayer: PlayerView,
  active: () => boolean,
  tile: TileRef,
  paint?: SendAttackIntentEvent["paint"],
) {
  // A quick-play tap is a direct order. Don't redirect it if the border
  // moves while the worker is checking whether the attack is possible.
  const selection = modeCapabilities(game).directLandOrders
    ? {
        targetID: game.owner(tile).id(),
        ratio: renderer.uiState.attackRatio,
        strength: renderer.uiState.focusStrength,
      }
    : null;
  if (paint && (!active() || selection?.targetID !== myPlayer.id())) return;
  const sendOrder = (targetID: PlayerID | null) => {
    const ratio = selection?.ratio ?? renderer.uiState.attackRatio;
    if (selection) {
      const strength = selection.strength ?? 0;
      if (paint) {
        eventBus.emit(
          new QuickTacticalVisualEvent({
            kind: "guard_stroke",
            tile,
            phase: paint,
            focusStrength: strength,
          }),
        );
      } else if (targetID === myPlayer.id()) {
        eventBus.emit(
          new QuickTacticalVisualEvent({
            kind: "rally_tap",
            tile,
            focusStrength: strength,
          }),
        );
      } else {
        eventBus.emit(
          new QuickTacticalVisualEvent({
            kind: "attack_order",
            tile,
            focusStrength: strength,
            isEnemy: targetID !== null,
          }),
        );
      }
    }
    eventBus.emit(
      new SendAttackIntentEvent(
        targetID,
        myPlayer.troops() * ratio,
        selection ? tile : undefined,
        selection?.strength,
        paint,
      ),
    );
  };
  // Rallying on our own land is not an attackable action in the worker.
  if (selection && selection.targetID === myPlayer.id()) {
    if (myPlayer.isAlive() && !game.config().isReplay()) {
      sendOrder(selection.targetID);
    }
    return;
  }
  myPlayer
    .actions(tile, null)
    .then((actions) => {
      if (!active()) return;
      if (!actions.canAttack) {
        if (selection && game.isLand(tile) && !game.isImpassable(tile)) {
          eventBus.emit(
            new QuickTacticalVisualEvent({
              kind: "callout",
              tile,
              tone: "warn",
              text: translateText("quick_play.fb_no_path"),
            }),
          );
        }
        return;
      }
      const targetID = game.owner(tile).id();
      if (selection && selection.targetID !== targetID) return;
      sendOrder(targetID);
    })
    .catch((error) => {
      console.warn("Failed to check ground attack actions:", error);
    });
}
