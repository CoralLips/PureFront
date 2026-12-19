import type { TileRef } from "@openfront/engine-api/game/GameMap";
import {
  MessageType,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import {
  AttackUpdate,
  GameUpdateType,
  QuickIncomingOrderUpdate,
  UnitIncomingUpdate,
} from "@openfront/engine-api/game/GameUpdates";
import { renderTroops } from "@openfront/engine-lib/Format";
import { assetUrl } from "@openfront/shared/AssetUrls";
import { EventBus } from "@openfront/shared/EventBus";
import { html, LitElement } from "lit";
import { customElement, state } from "lit/decorators.js";
import { Controller } from "../../Controller";
import { themeProvider } from "../../theme/ThemeProvider";
import {
  GoToPlayerEvent,
  GoToPositionEvent,
  GoToUnitEvent,
} from "../../TransformHandler";
import {
  CancelAttackIntentEvent,
  CancelBoatIntentEvent,
  counterAttackTroops,
  SendAttackIntentEvent,
} from "../../Transport";
import { UIState } from "../../UIState";
import { translateText } from "../../Utils";
import { GameView, PlayerView, UnitView } from "../../view";
import { getColoredSprite } from "../SpriteLoader";
const soldierIcon = assetUrl("images/SoldierIcon.svg");
const swordIcon = assetUrl("images/SwordIcon.svg");

@customElement("attacks-display")
export class AttacksDisplay extends LitElement implements Controller {
  public eventBus: EventBus;
  public game: GameView;
  public uiState: UIState;

  private active: boolean = false;
  private incomingBoatIDs: Set<number> = new Set();
  private spriteDataURLCache: Map<string, string> = new Map();
  @state() private _isVisible: boolean = false;
  @state() private incomingAttacks: AttackUpdate[] = [];
  @state() private outgoingAttacks: AttackUpdate[] = [];
  @state() private outgoingLandAttacks: AttackUpdate[] = [];
  @state() private flowOutgoingEnemies: {
    targetID: number;
    troops: number;
    ids: string[];
    contact?: TileRef;
  }[] = [];
  @state() private flowOutgoingWilderness: {
    troops: number;
    ids: string[];
    contact?: TileRef;
  } | null = null;
  @state() private flowIncoming: QuickIncomingOrderUpdate[] = [];
  @state() private outgoingBoats: UnitView[] = [];
  @state() private incomingBoats: UnitView[] = [];

  createRenderRoot() {
    return this;
  }

  init() {}

  tick() {
    this.active = true;

    if (!this._isVisible && !this.game.inSpawnPhase()) {
      this._isVisible = true;
    }

    const myPlayer = this.game.myPlayer();
    if (!myPlayer || !myPlayer.isAlive()) {
      if (this._isVisible) {
        this._isVisible = false;
      }
      return;
    }

    // Track incoming boat unit IDs from UnitIncoming events
    const updates = this.game.updatesSinceLastTick();
    if (updates) {
      for (const event of updates[
        GameUpdateType.UnitIncoming
      ] as UnitIncomingUpdate[]) {
        if (
          event.playerID === myPlayer.smallID() &&
          event.messageType === MessageType.NAVAL_INVASION_INBOUND
        ) {
          this.incomingBoatIDs.add(event.unitID);
        }
      }
    }

    // Resolve incoming boats from tracked IDs, remove inactive ones
    const resolvedIncomingBoats: UnitView[] = [];
    for (const unitID of this.incomingBoatIDs) {
      const unit = this.game.unit(unitID);
      if (unit && unit.isActive() && unit.type() === UnitType.TransportShip) {
        resolvedIncomingBoats.push(unit);
      } else {
        this.incomingBoatIDs.delete(unitID);
      }
    }
    this.incomingBoats = resolvedIncomingBoats;

    this.incomingAttacks = myPlayer.incomingAttacks().filter((a) => {
      const t = (this.game.playerBySmallID(a.attackerID) as PlayerView).type();
      return t !== PlayerType.Bot;
    });

    this.outgoingAttacks = myPlayer
      .outgoingAttacks()
      .filter((a) => a.targetID !== 0);

    this.outgoingLandAttacks = myPlayer
      .outgoingAttacks()
      .filter((a) => a.targetID === 0);

    if (this.game.quickPlay) {
      const flowOut = this.game.quickPushOrders?.() ?? [];
      const byTarget = new Map<
        number,
        { targetID: number; troops: number; ids: string[]; contact?: TileRef }
      >();
      let wildTroops = 0;
      const wildIDs: string[] = [];
      let wildContact: TileRef | undefined;
      for (const order of flowOut) {
        if (order.targetID === 0) {
          wildTroops += order.remaining;
          wildIDs.push(order.id);
          wildContact ??= order.contact;
          continue;
        }
        const group = byTarget.get(order.targetID);
        if (group) {
          group.troops += order.remaining;
          group.ids.push(order.id);
          group.contact ??= order.contact;
        } else {
          byTarget.set(order.targetID, {
            targetID: order.targetID,
            troops: order.remaining,
            ids: [order.id],
            contact: order.contact,
          });
        }
      }
      this.flowOutgoingEnemies = Array.from(byTarget.values());
      this.flowOutgoingWilderness =
        wildIDs.length > 0
          ? { troops: wildTroops, ids: wildIDs, contact: wildContact }
          : null;
      this.flowIncoming = [...(this.game.quickIncomingOrders?.() ?? [])];
    } else {
      this.flowOutgoingEnemies = [];
      this.flowOutgoingWilderness = null;
      this.flowIncoming = [];
    }

    this.outgoingBoats = myPlayer
      .units()
      .filter((u) => u.type() === UnitType.TransportShip);

    this.requestUpdate();
  }

  private renderButton(options: {
    content: any;
    onClick?: () => void;
    className?: string;
    disabled?: boolean;
    translate?: boolean;
    hidden?: boolean;
  }) {
    const {
      content,
      onClick,
      className = "",
      disabled = false,
      translate = true,
      hidden = false,
    } = options;

    if (hidden) {
      return html``;
    }

    return html`
      <button
        class="${className}"
        @click=${onClick}
        ?disabled=${disabled}
        ?translate=${translate}
      >
        ${content}
      </button>
    `;
  }

  private emitCancelAttackIntents(ids: readonly string[]) {
    const myPlayer = this.game.myPlayer();
    if (!myPlayer) return;
    for (const id of ids) {
      this.eventBus.emit(new CancelAttackIntentEvent(id));
    }
  }

  private jumpToContact(contact?: TileRef, fallbackPlayerID?: number) {
    if (contact !== undefined) {
      this.eventBus.emit(
        new GoToPositionEvent(this.game.x(contact), this.game.y(contact)),
      );
      return;
    }
    if (fallbackPlayerID !== undefined) {
      this.emitGoToPlayerEvent(fallbackPlayerID);
    }
  }

  private handleFlowRetaliate(order: QuickIncomingOrderUpdate) {
    const attacker = this.game.playerBySmallID(order.attackerID) as PlayerView;
    if (!attacker) return;
    const myPlayer = this.game.myPlayer();
    if (!myPlayer) return;
    const counterTroops = counterAttackTroops(
      order.troops,
      this.uiState.attackRatio * myPlayer.troops(),
    );
    this.eventBus.emit(
      new SendAttackIntentEvent(
        attacker.id(),
        counterTroops,
        order.contact,
        this.uiState.focusStrength ?? 0,
      ),
    );
  }

  private renderFlowIncomingAttacks() {
    if (this.flowIncoming.length === 0) return html``;

    return this.flowIncoming.map(
      (order) => html`
        <div
          data-flow-incoming-chip
          class="flex items-center gap-0.5 w-full bg-gray-800/92 backdrop-blur-sm sm:rounded-lg px-1.5 py-0.5 overflow-hidden"
        >
          ${this.renderButton({
            content: html`<span class="inline-flex items-center"
                ><img
                  src="${soldierIcon}"
                  class="h-4 w-4"
                  style="filter: brightness(0) saturate(100%) invert(27%) sepia(91%) saturate(4551%) hue-rotate(348deg) brightness(89%) contrast(97%)"
                />↓</span
              ><span class="ml-1">${renderTroops(order.troops)}</span>
              <span class="truncate ml-1"
                >${(
                  this.game.playerBySmallID(order.attackerID) as PlayerView
                )?.displayName()}</span
              >`,
            onClick: () => this.jumpToContact(order.contact, order.attackerID),
            className:
              "text-left text-red-400 inline-flex items-center gap-0.5 lg:gap-1 min-w-0",
            translate: false,
          })}
          ${this.renderButton({
            content: html`<img
              src="${swordIcon}"
              class="h-4 w-4"
              style="filter: brightness(0) saturate(100%) invert(27%) sepia(91%) saturate(4551%) hue-rotate(348deg) brightness(89%) contrast(97%)"
            />`,
            onClick: () => this.handleFlowRetaliate(order),
            className:
              "ml-auto inline-flex items-center justify-center cursor-pointer bg-red-900/50 hover:bg-red-800/70 sm:rounded-lg px-1.5 py-1 border border-red-700/50",
            translate: false,
          })}
        </div>
      `,
    );
  }

  private renderFlowOutgoingAttacks() {
    if (this.flowOutgoingEnemies.length === 0) return html``;

    return this.flowOutgoingEnemies.map(
      (group) => html`
        <div
          data-flow-outgoing-enemy-chip
          class="flex items-center gap-0.5 w-full bg-gray-800/92 backdrop-blur-sm sm:rounded-lg px-1.5 py-0.5 overflow-hidden"
        >
          ${this.renderButton({
            content: html`<span class="inline-flex items-center"
                ><img
                  src="${soldierIcon}"
                  class="h-4 w-4"
                  style="filter: brightness(0) saturate(100%) invert(62%) sepia(80%) saturate(500%) hue-rotate(175deg) brightness(100%)"
                />↑</span
              ><span class="ml-1">${renderTroops(group.troops)}</span>
              <span class="truncate ml-1"
                >${(
                  this.game.playerBySmallID(group.targetID) as PlayerView
                )?.displayName()}</span
              >`,
            onClick: () => this.jumpToContact(group.contact, group.targetID),
            className:
              "text-left text-aquarius inline-flex items-center gap-0.5 lg:gap-1 min-w-0",
            translate: false,
          })}
          ${this.renderButton({
            content: "❌",
            onClick: () => this.emitCancelAttackIntents(group.ids),
            className: "ml-auto text-left shrink-0 cursor-pointer",
            translate: false,
          })}
        </div>
      `,
    );
  }

  private renderFlowOutgoingWilderness() {
    const wild = this.flowOutgoingWilderness;
    if (!wild) return html``;

    return html`
      <div
        data-flow-outgoing-wilderness-chip
        class="flex items-center gap-0.5 w-full bg-gray-800/92 backdrop-blur-sm sm:rounded-lg px-1.5 py-0.5 overflow-hidden"
      >
        ${this.renderButton({
          content: html`<span class="inline-flex items-center"
              ><img
                src="${soldierIcon}"
                class="h-4 w-4"
                style="filter: brightness(0) saturate(100%) invert(62%) sepia(80%) saturate(500%) hue-rotate(175deg) brightness(100%)"
              />↑</span
            ><span class="ml-1">${renderTroops(wild.troops)}</span>
            ${translateText("help_modal.ui_wilderness")}`,
          onClick: () => this.jumpToContact(wild.contact),
          className:
            "text-left text-aquarius inline-flex items-center gap-0.5 lg:gap-1 min-w-0",
          translate: false,
        })}
        ${this.renderButton({
          content: "❌",
          onClick: () => this.emitCancelAttackIntents(wild.ids),
          className: "ml-auto text-left shrink-0 cursor-pointer",
          translate: false,
        })}
      </div>
    `;
  }

  private emitCancelAttackIntent(id: string) {
    const myPlayer = this.game.myPlayer();
    if (!myPlayer) return;
    this.eventBus.emit(new CancelAttackIntentEvent(id));
  }

  private emitBoatCancelIntent(id: number) {
    const myPlayer = this.game.myPlayer();
    if (!myPlayer) return;
    this.eventBus.emit(new CancelBoatIntentEvent(id));
  }

  private emitGoToPlayerEvent(attackerID: number) {
    const attacker = this.game.playerBySmallID(attackerID) as PlayerView;
    this.eventBus.emit(new GoToPlayerEvent(attacker));
  }

  private getBoatSpriteDataURL(unit: UnitView): string {
    const owner = unit.owner();
    const key = `boat-${owner.id()}`;
    const cached = this.spriteDataURLCache.get(key);
    if (cached) return cached;
    try {
      const canvas = getColoredSprite(unit, themeProvider.current());
      const dataURL = canvas.toDataURL();
      this.spriteDataURLCache.set(key, dataURL);
      return dataURL;
    } catch {
      return "";
    }
  }

  private async attackWarningOnClick(attack: AttackUpdate) {
    const playerView = this.game.playerBySmallID(attack.attackerID);
    if (playerView !== undefined) {
      if (playerView instanceof PlayerView) {
        const attacks = await playerView.attackClusteredPositions(attack.id);
        const pos = attacks[0]?.positions[0];

        if (!pos) {
          this.emitGoToPlayerEvent(attack.attackerID);
        } else {
          this.eventBus.emit(new GoToPositionEvent(pos.x, pos.y));
        }
      }
    } else {
      this.emitGoToPlayerEvent(attack.attackerID);
    }
  }

  private handleRetaliate(attack: AttackUpdate) {
    const attacker = this.game.playerBySmallID(attack.attackerID) as PlayerView;
    if (!attacker) return;

    const myPlayer = this.game.myPlayer();
    if (!myPlayer) return;

    const counterTroops = counterAttackTroops(
      attack.troops,
      this.uiState.attackRatio * myPlayer.troops(),
    );
    this.eventBus.emit(new SendAttackIntentEvent(attacker.id(), counterTroops));
  }

  private renderIncomingAttacks() {
    if (this.incomingAttacks.length === 0) return html``;

    return this.incomingAttacks.map(
      (attack) => html`
        <div
          class="flex items-center gap-0.5 w-full bg-gray-800/92 backdrop-blur-sm sm:rounded-lg px-1.5 py-0.5 overflow-hidden"
        >
          ${this.renderButton({
            content: html`<span class="inline-flex items-center"
                ><img
                  src="${soldierIcon}"
                  class="h-4 w-4"
                  style="filter: brightness(0) saturate(100%) invert(27%) sepia(91%) saturate(4551%) hue-rotate(348deg) brightness(89%) contrast(97%)"
                />↓</span
              ><span class="ml-1">${renderTroops(attack.troops)}</span>
              <span class="truncate ml-1"
                >${(
                  this.game.playerBySmallID(attack.attackerID) as PlayerView
                )?.displayName()}</span
              >
              ${
                attack.retreating
                  ? `(${translateText("events_display.retreating")}...)`
                  : ""
              } `,
            onClick: () => this.attackWarningOnClick(attack),
            className:
              "text-left text-red-400 inline-flex items-center gap-0.5 lg:gap-1 min-w-0",
            translate: false,
          })}
          ${
            !attack.retreating
              ? this.renderButton({
                  content: html`<img
                    src="${swordIcon}"
                    class="h-4 w-4"
                    style="filter: brightness(0) saturate(100%) invert(27%) sepia(91%) saturate(4551%) hue-rotate(348deg) brightness(89%) contrast(97%)"
                  />`,
                  onClick: () => this.handleRetaliate(attack),
                  className:
                    "ml-auto inline-flex items-center justify-center cursor-pointer bg-red-900/50 hover:bg-red-800/70 sm:rounded-lg px-1.5 py-1 border border-red-700/50",
                  translate: false,
                })
              : ""
          }
        </div>
      `,
    );
  }

  private renderOutgoingAttacks() {
    if (this.outgoingAttacks.length === 0) return html``;

    return this.outgoingAttacks.map(
      (attack) => html`
        <div
          class="flex items-center gap-0.5 w-full bg-gray-800/92 backdrop-blur-sm sm:rounded-lg px-1.5 py-0.5 overflow-hidden"
        >
          ${this.renderButton({
            content: html`<span class="inline-flex items-center"
                ><img
                  src="${soldierIcon}"
                  class="h-4 w-4"
                  style="filter: brightness(0) saturate(100%) invert(62%) sepia(80%) saturate(500%) hue-rotate(175deg) brightness(100%)"
                />↑</span
              ><span class="ml-1">${renderTroops(attack.troops)}</span>
              <span class="truncate ml-1"
                >${(
                  this.game.playerBySmallID(attack.targetID) as PlayerView
                )?.displayName()}</span
              > `,
            onClick: async () => this.attackWarningOnClick(attack),
            className:
              "text-left text-aquarius inline-flex items-center gap-0.5 lg:gap-1 min-w-0",
            translate: false,
          })}
          ${
            !attack.retreating
              ? this.renderButton({
                  content: "❌",
                  onClick: () => this.emitCancelAttackIntent(attack.id),
                  className: "ml-auto text-left shrink-0",
                  disabled: attack.retreating,
                })
              : html`<span class="ml-auto truncate text-aquarius"
                  >(${translateText("events_display.retreating")}...)</span
                >`
          }
        </div>
      `,
    );
  }

  private renderOutgoingLandAttacks() {
    if (this.outgoingLandAttacks.length === 0) return html``;

    return this.outgoingLandAttacks.map(
      (landAttack) => html`
        <div
          class="flex items-center gap-0.5 w-full bg-gray-800/92 backdrop-blur-sm sm:rounded-lg px-1.5 py-0.5 overflow-hidden"
        >
          ${this.renderButton({
            content: html`<span class="inline-flex items-center"
                ><img
                  src="${soldierIcon}"
                  class="h-4 w-4"
                  style="filter: brightness(0) saturate(100%) invert(62%) sepia(80%) saturate(500%) hue-rotate(175deg) brightness(100%)"
                />↑</span
              ><span class="ml-1">${renderTroops(landAttack.troops)}</span>
              ${translateText("help_modal.ui_wilderness")}`,
            className:
              "text-left text-aquarius inline-flex items-center gap-0.5 lg:gap-1 min-w-0",
            translate: false,
          })}
          ${
            !landAttack.retreating
              ? this.renderButton({
                  content: "❌",
                  onClick: () => this.emitCancelAttackIntent(landAttack.id),
                  className: "ml-auto text-left shrink-0",
                  disabled: landAttack.retreating,
                })
              : html`<span class="ml-auto truncate text-aquarius"
                  >(${translateText("events_display.retreating")}...)</span
                >`
          }
        </div>
      `,
    );
  }

  private getBoatTargetName(boat: UnitView): string {
    const target = boat.targetTile();
    if (target === undefined) return "";
    const ownerID = this.game.ownerID(target);
    if (ownerID === 0) return translateText("help_modal.ui_wilderness");
    const player = this.game.playerBySmallID(ownerID) as PlayerView;
    return player?.displayName() ?? "";
  }

  private renderBoatIcon(boat: UnitView) {
    const dataURL = this.getBoatSpriteDataURL(boat);
    if (!dataURL) return html``;
    return html`<img
      src="${dataURL}"
      class="h-5 w-5 inline-block"
      style="image-rendering: pixelated"
    />`;
  }

  private getBoatETA(boat: UnitView): string {
    const plan = this.game.motionPlans().get(boat.id());
    if (!plan) return "";

    const planSteps = plan.path.length;
    const planTicks = planSteps * plan.ticksPerStep;
    const planEndTick = plan.startTick + planTicks;

    const remainingTicks = planEndTick - this.game.ticks();
    if (remainingTicks <= 0) return "0s";
    const remainingMs = remainingTicks * this.game.config().msPerTick();
    const remainingSeconds = Math.ceil(remainingMs / 1000);

    // e.g. return 1s, 35s, 59s, 1m, 1m1s, 1m59s, 2m, etc
    const m = Math.floor(remainingSeconds / 60); // minutes
    const s = remainingSeconds % 60; // seconds
    return (m ? `${m}m` : "") + (s ? `${s}s` : "");
  }

  private renderBoats() {
    if (this.outgoingBoats.length === 0) return html``;

    return this.outgoingBoats.map(
      (boat) => html`
        <div
          class="flex items-center gap-0.5 w-full bg-gray-800/92 backdrop-blur-sm sm:rounded-lg px-1.5 py-0.5 overflow-hidden"
        >
          ${this.renderButton({
            content: html`${this.renderBoatIcon(boat)}
              <span class="inline-block min-w-[3rem] text-right"
                >${renderTroops(boat.troops())}</span
              >
              <span class="truncate text-xs ml-1"
                >${this.getBoatTargetName(boat)}</span
              >
              <span class="text-xs ml-1 text-slate-300"
                >${this.getBoatETA(boat)}</span
              >`,
            onClick: () => this.eventBus.emit(new GoToUnitEvent(boat)),
            className:
              "text-left text-aquarius inline-flex items-center gap-0.5 lg:gap-1 min-w-0",
            translate: false,
          })}
          ${
            boat.transportShipState().isRetreating
              ? html`<span class="ml-auto truncate text-aquarius"
                  >(${translateText("events_display.retreating")}...)</span
                >`
              : this.renderButton({
                  content: "\u274C",
                  onClick: () => this.emitBoatCancelIntent(boat.id()),
                  className: "ml-auto text-left shrink-0",
                  disabled: boat.transportShipState().isRetreating,
                })
          }
        </div>
      `,
    );
  }

  private renderIncomingBoats() {
    if (this.incomingBoats.length === 0) return html``;

    return this.incomingBoats.map(
      (boat) => html`
        <div
          class="flex items-center gap-0.5 w-full bg-gray-800/92 backdrop-blur-sm sm:rounded-lg px-1.5 py-0.5 overflow-hidden"
        >
          ${this.renderButton({
            content: html`${this.renderBoatIcon(boat)}
              <span class="inline-block min-w-[3rem] text-right"
                >${renderTroops(boat.troops())}</span
              >
              <span class="truncate text-xs ml-1"
                >${boat.owner()?.displayName()}</span
              >
              <span class="text-xs ml-1 text-slate-300"
                >${this.getBoatETA(boat)}</span
              >`,
            onClick: () => this.eventBus.emit(new GoToUnitEvent(boat)),
            className:
              "text-left text-red-400 inline-flex items-center gap-0.5 lg:gap-1 min-w-0",
            translate: false,
          })}
        </div>
      `,
    );
  }

  render() {
    if (!this.active || !this._isVisible) {
      return html``;
    }

    const hasAnything =
      this.outgoingAttacks.length > 0 ||
      this.outgoingLandAttacks.length > 0 ||
      this.flowOutgoingEnemies.length > 0 ||
      this.flowOutgoingWilderness !== null ||
      this.outgoingBoats.length > 0 ||
      this.incomingAttacks.length > 0 ||
      this.flowIncoming.length > 0 ||
      this.incomingBoats.length > 0;

    if (!hasAnything) {
      return html``;
    }

    return html`
      <div
        class="w-full mb-1 mt-1 sm:mt-0 pointer-events-auto grid grid-cols-2 gap-1 text-white text-sm lg:text-base max-h-[7rem] overflow-y-auto"
      >
        ${this.renderOutgoingAttacks()} ${this.renderFlowOutgoingAttacks()}
        ${this.renderOutgoingLandAttacks()}
        ${this.renderFlowOutgoingWilderness()} ${this.renderBoats()}
        ${this.renderIncomingAttacks()} ${this.renderFlowIncomingAttacks()}
        ${this.renderIncomingBoats()}
      </div>
    `;
  }
}
