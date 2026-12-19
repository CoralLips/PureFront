import { AllPlayersStats, ClientID, Winner } from "../Schemas";
import { TileRef } from "./GameMap";
import {
  EmojiMessage,
  GameUpdates,
  Gold,
  MessageType,
  NameViewData,
  NukeState,
  PlayerID,
  PlayerType,
  SamLauncherState,
  Team,
  Tick,
  TrainType,
  TransportShipState,
  UnitType,
  WarshipState,
} from "./GameTypes";

export type QuickAttackReason =
  | "advancing"
  | "breakthrough"
  | "heavy_defense"
  | "counter_clash"
  | "cut_off"
  | "insufficient_troops"
  | "target_lost"
  | "no_path"
  | "merged"
  | "completed";

/** One tick of the viewer's own orders. Troop amounts use the engine's
 * native units (10 per displayed soldier). Ended orders appear once. */
export interface QuickAttackFeedbackUpdate {
  playerID: PlayerID;
  attackID?: string;
  contactTile: TileRef;
  state: "advancing" | "waiting" | "ended";
  reason: QuickAttackReason;
  advancedTiles: number;
  spentTroops: number;
  returnedTroops: number;
  availableTroops?: number;
}

export interface QuickDefenseAnchorUpdate {
  playerID: PlayerID;
  tile: TileRef;
  kind: "rally" | "guard";
  /** Share of the local reserve concentrated by this order (0–100%),
   * including charge, erosion and fade. */
  strength: number;
  /** Current garrison relative to an even deployment across owned land. */
  densityRatio: number;
  phase: "gathering" | "holding" | "fading";
  /** Time until the order fully expires, including its fade. */
  remainingTicks: number;
}

/** Active FlowV2 spatial push order for local HUD readout and cancellation. */
export interface QuickPushOrderUpdate {
  /** Cancellation token routed through cancel_attack ("flow:<id>"). */
  id: string;
  /** 0 = wilderness, >0 = Player smallID. */
  targetID: number;
  /** Remaining authorized push budget in engine troop units. */
  remaining: number;
  /** Initial authorized push budget in engine troop units. */
  initial: number;
  /** Locked concentration strength, 0..100. */
  focus: number;
  /** Active contact/aim tile for quick camera jump. */
  contact?: TileRef;
}

/** Active FlowV3 enemy push threatening the local viewer. */
export interface QuickIncomingOrderUpdate {
  id: string;
  attackerID: number;
  troops: number;
  contact: TileRef;
}

export type QuickHighlightKind = "split" | "swallow" | "hold_stop";

/** High-signal FlowV2 tactical moment for restrained audio and micro-visual feedback. */
export interface QuickHighlightEvent {
  kind: QuickHighlightKind;
  tile: TileRef;
  /** Detached tiles (split), trapped troops crushed (swallow), or enemy losses absorbed (hold_stop). */
  magnitude: number;
}

/** A resolved contact involving the local player. Direction is always
 * attacker to defender, including when the viewer is defending. */
export interface QuickFrontVisual {
  from: TileRef;
  to: TileRef;
  kind: "clash" | "hold" | "breakthrough";
  /** Relative strength in [0, 1]. */
  intensity: number;
  /** True if the local player is attacking. */
  attacking: boolean;
}

export interface GameUpdateViewData {
  tick: number;
  updates: GameUpdates;
  /**
   * Packed tile updates as `[tileRef, state]` uint32 pairs.
   *
   * `tileRef` is a `TileRef` (fits in uint32), and `state` is the packed per-tile
   * state (`uint16`) stored in a `uint32` lane.
   */
  packedTileUpdates: Uint32Array;
  /** Quick play only. Row-major local troop concentration. 0 = no tint,
   * 128 = evenly held, 255 = massed. Omitted frames retain the last field. */
  quickTroopDensity?: Uint8Array;
  /** Ephemeral receipts, including refused orders without an attack ID. */
  quickAttackFeedback?: QuickAttackFeedbackUpdate[];
  /** Own live positions only. An empty list clears the previous frame. */
  quickDefenseAnchors?: QuickDefenseAnchorUpdate[];
  /** This tick's combat cues only. The live overlay owns their animation. */
  quickFronts?: QuickFrontVisual[];
  /** High-signal FlowV2 tactical moments for the local viewer (omitted when none). */
  quickHighlights?: QuickHighlightEvent[];
  /** Active FlowV2 push directives for the local viewer (empty clears). */
  quickPushOrders?: QuickPushOrderUpdate[];
  /** Active FlowV3 enemy attacks threatening the local viewer (empty clears). */
  quickIncomingOrders?: QuickIncomingOrderUpdate[];
  /** Sorted flat pairs [a1, b1, ...] of smallIDs actively fighting in FlowV3. */
  quickWarPairs?: number[];
  /** Local viewer's disjoint balances in engine units, before display rounding. */
  quickArmy?: {
    free: number;
    guard: number;
    attacking: number;
    singleBank: boolean;
  };
  /**
   * Optional packed motion plan records.
   *
   * When present, this buffer is expected to be transferred worker -> main
   * (similar to `packedTileUpdates`) to avoid structured-clone copies.
   */
  packedMotionPlans?: Uint32Array;
  /**
   * Packed per-player numeric stats as
   * `[smallID, tilesOwned, gold, troops, goldEarned]`
   * float64 quints — the fields that change for nearly every alive player
   * every tick. They travel here (transferred, not structured-cloned) instead
   * of in `PlayerUpdate` object diffs, which only carry them on a player's
   * first emission. Gold is exact in a float64 (game values stay far below
   * 2^53). Absent when no player's stats changed.
   */
  packedPlayerUpdates?: Float64Array;
  /**
   * Packed attack troop-count changes as
   * `[ownerSmallID, direction, index, troops]` float64 quads, where
   * `direction` is 0 for the owner's outgoingAttacks and 1 for
   * incomingAttacks, and `index` addresses that array. Troop counts change
   * every tick for every active attack, so they travel here instead of
   * re-sending whole attack arrays in PlayerUpdate diffs; the arrays
   * themselves are only resent when membership/order/retreating changes —
   * which also guarantees the receiver's indexes line up (see
   * packAttackTroopDeltas). Absent when no attack troop count changed.
   */
  packedAttackUpdates?: Float64Array;
  /**
   * Name placement per player. Only present on ticks where the worker
   * recomputed placements (spawn ticks, the first ticks, every 30th tick,
   * spawn end) — between those the values wouldn't change, so the record is
   * omitted instead of re-cloned every tick. Consumers keep the last applied
   * values.
   */
  playerNameViewData?: Record<string, NameViewData>;
  tickExecutionDuration?: number;
  pendingTurns?: number;
  /**
   * Packed tile refs that were inside a nuke blast radius this tick.
   * Used by the renderer to mark nukeable layer tiles as destroyed.
   * Absent when no nukes detonated.
   */
  packedNukeImpacts?: Uint32Array;
}

/**
 * Direction lane of a `packedAttackUpdates` quad: which of the owner's attack
 * arrays the index addresses. Encoder (PlayerImpl.toUpdate →
 * packAttackTroopDeltas) and decoder (client GameView.update) must both use
 * these.
 */
export const ATTACK_DELTA_OUTGOING = 0;
export const ATTACK_DELTA_INCOMING = 1;

export interface ErrorUpdate {
  errMsg: string;
  stack?: string;
}

export enum GameUpdateType {
  // Tile updates are delivered via `packedTileUpdates` on the outer GameUpdateViewData.
  Tile,
  Unit,
  Player,
  DisplayEvent,
  DisplayChatEvent,
  AllianceRequest,
  AllianceRequestReply,
  BrokeAlliance,
  AllianceExpired,
  AllianceExtension,
  TargetPlayer,
  Emoji,
  Win,
  Hash,
  UnitIncoming,
  BonusEvent,
  RailroadDestructionEvent,
  RailroadConstructionEvent,
  RailroadSnapEvent,
  ConquestEvent,
  EmbargoEvent,
  SpawnPhaseEnd,
  GamePaused,
  DonateEvent,
  QuickEnclosure,
  QuickOccupation,
  QuickEnclosureShortfall,
  QuickRally,
}

export type GameUpdate =
  | UnitUpdate
  | PlayerUpdate
  | AllianceRequestUpdate
  | AllianceRequestReplyUpdate
  | BrokeAllianceUpdate
  | AllianceExpiredUpdate
  | DisplayMessageUpdate
  | DisplayChatMessageUpdate
  | TargetPlayerUpdate
  | EmojiUpdate
  | WinUpdate
  | HashUpdate
  | UnitIncomingUpdate
  | AllianceExtensionUpdate
  | BonusEventUpdate
  | RailroadConstructionUpdate
  | RailroadDestructionUpdate
  | RailroadSnapUpdate
  | ConquestUpdate
  | EmbargoUpdate
  | SpawnPhaseEndUpdate
  | GamePausedUpdate
  | DonateEventUpdate
  | QuickEnclosureUpdate
  | QuickOccupationUpdate
  | QuickEnclosureShortfallUpdate
  | QuickRallyUpdate;

/** Local garrison at the rally point, relative to an even deployment. */
export interface QuickRallyUpdate {
  type: GameUpdateType.QuickRally;
  playerID: PlayerID;
  densityRatio: number;
  releasing: boolean;
}

/** The closing order could not pay for an entirely surrounded pocket. */
export interface QuickEnclosureShortfallUpdate {
  type: GameUpdateType.QuickEnclosureShortfall;
  playerID: PlayerID;
  tiles: number;
  /** Both amounts are in engine troop units, as for QuickOccupation. */
  missing: number;
  cost: number;
}

/** Paid captures this tick, including pockets. Excludes drafts and refunds. */
export interface QuickOccupationUpdate {
  type: GameUpdateType.QuickOccupation;
  playerID: PlayerID;
  tiles: number;
  spent: number;
}

export interface QuickEnclosureUpdate {
  type: GameUpdateType.QuickEnclosure;
  playerID: PlayerID;
  /** Signed change from the pocket alone, excluding the attack that closed it. */
  tiles: number;
}

export interface BonusEventUpdate {
  type: GameUpdateType.BonusEvent;
  player: PlayerID;
  tile: TileRef;
  gold: number;
  troops: number;
}

export interface RailroadConstructionUpdate {
  type: GameUpdateType.RailroadConstructionEvent;
  id: number;
  tiles: TileRef[];
}

export interface RailroadDestructionUpdate {
  type: GameUpdateType.RailroadDestructionEvent;
  id: number;
}

export interface RailroadSnapUpdate {
  type: GameUpdateType.RailroadSnapEvent;
  originalId: number;
  newId1: number;
  newId2: number;
  tiles1: TileRef[];
  tiles2: TileRef[];
}

export interface ConquestUpdate {
  type: GameUpdateType.ConquestEvent;
  conquerorId: PlayerID;
  conqueredId: PlayerID;
  gold: Gold;
}

export interface DonateEventUpdate {
  type: GameUpdateType.DonateEvent;
  donationType: "troops" | "gold";
  senderId: PlayerID;
  recipientId: PlayerID;
  amount: bigint;
}

export interface UnitUpdate {
  type: GameUpdateType.Unit;
  unitType: UnitType;
  troops: number;
  id: number;
  ownerID: number;
  lastOwnerID?: number;
  // TODO: make these tilerefs
  pos: TileRef;
  lastPos: TileRef;
  isActive: boolean;
  reachedTarget: boolean;
  warshipState?: WarshipState;
  transportShipState?: TransportShipState;
  nukeState?: NukeState;
  targetable: boolean;
  markedForDeletion: number | false;
  targetUnitId?: number; // Only for trade ships
  targetTile?: TileRef; // Only for nukes
  health?: number;
  underConstruction?: boolean;
  missileTimerQueue: number[];
  level: number;
  hasTrainStation: boolean;
  trainType?: TrainType; // Only for trains
  loaded?: boolean; // Only for trains
  samUpgrade?: SamLauncherState;
}

export interface AttackUpdate {
  attackerID: number;
  targetID: number;
  troops: number;
  id: string;
  retreating: boolean;
}

/**
 * Player snapshot delivered worker -> main thread.
 *
 * Only `type` and `id` are guaranteed. Every other field is omitted when its
 * value matches the previous emission for the same player. The first emission
 * for a player always includes all fields; consumers must handle subsequent
 * partial updates by merging into local state, not overwriting.
 *
 * When adding a field here, also wire it into diffPlayerUpdate() and
 * applyStateUpdate() in PlayerStateUpdate.ts — otherwise it is only ever sent on
 * the first emission and later changes are silently dropped.
 */
export interface PlayerUpdate {
  type: GameUpdateType.Player;
  id: PlayerID;
  nameViewData?: NameViewData;
  clientID?: ClientID | null;
  name?: string;
  displayName?: string;
  clanTag?: string | null;
  nationFlag?: string | null;
  team?: Team;
  smallID?: number;
  playerType?: PlayerType;
  isAlive?: boolean;
  isDisconnected?: boolean;
  killedBy?: ClientID | null;
  deathPosition?: number | null;
  tilesOwned?: number;
  gold?: Gold;
  /** Cumulative ship-trade revenue (changes only on arrivals, so it diffs). */
  tradeGold?: Gold;
  /** Cumulative train revenue: own trains + external stops at own stations. */
  trainGold?: Gold;
  /** Cumulative piracy revenue: captured-ship payouts. */
  piracyGold?: Gold;
  /** Cumulative gold received from all sources (workers, trade, ...). */
  goldEarned?: Gold;
  troops?: number;
  allies?: number[];
  embargoes?: Set<PlayerID>;
  isTraitor?: boolean;
  traitorRemainingTicks?: number;
  inDoomsdayClock?: boolean;
  isDecaying?: boolean;
  markedDoomsdayClockTick?: number;
  targets?: number[];
  outgoingEmojis?: EmojiMessage[];
  outgoingAttacks?: AttackUpdate[];
  incomingAttacks?: AttackUpdate[];
  outgoingAllianceRequests?: PlayerID[];
  alliances?: AllianceView[];
  hasSpawned?: boolean;
  spawnTile?: TileRef;
  betrayals?: number;
  lastDeleteUnitTick?: Tick;
  isLobbyCreator?: boolean;
}

export interface AllianceView {
  id: number;
  other: PlayerID;
  createdAt: Tick;
  expiresAt: Tick;
  hasExtensionRequest: boolean;
}

export interface AllianceRequestUpdate {
  type: GameUpdateType.AllianceRequest;
  requestorID: number;
  recipientID: number;
  createdAt: Tick;
}

export interface AllianceRequestReplyUpdate {
  type: GameUpdateType.AllianceRequestReply;
  request: AllianceRequestUpdate;
  accepted: boolean;
}

export interface BrokeAllianceUpdate {
  type: GameUpdateType.BrokeAlliance;
  traitorID: number;
  betrayedID: number;
  allianceID: number;
}

export interface AllianceExpiredUpdate {
  type: GameUpdateType.AllianceExpired;
  player1ID: number;
  player2ID: number;
}

export interface AllianceExtensionUpdate {
  type: GameUpdateType.AllianceExtension;
  playerID: number;
  allianceID: number;
}

export interface TargetPlayerUpdate {
  type: GameUpdateType.TargetPlayer;
  playerID: number;
  targetID: number;
}

export interface EmojiUpdate {
  type: GameUpdateType.Emoji;
  emoji: EmojiMessage;
}

export interface DisplayMessageUpdate {
  type: GameUpdateType.DisplayEvent;
  message: string;
  messageType: MessageType;
  goldAmount?: bigint;
  playerID: number | null;
  params?: Record<string, string | number>;
  unitID?: number;
  focusPlayerID?: number;
}

export type DisplayChatMessageUpdate = {
  type: GameUpdateType.DisplayChatEvent;
  key: string;
  category: string;
  target: string | undefined;
  playerID: number | null;
  isFrom: boolean;
  recipient: string;
};

export interface WinUpdate {
  type: GameUpdateType.Win;
  allPlayersStats: AllPlayersStats;
  winner: Winner;
}

export interface HashUpdate {
  type: GameUpdateType.Hash;
  tick: Tick;
  hash: number;
}

export interface UnitIncomingUpdate {
  type: GameUpdateType.UnitIncoming;
  unitID: number;
  message: string;
  messageType: MessageType;
  playerID: number;
}

export interface EmbargoUpdate {
  type: GameUpdateType.EmbargoEvent;
  event: "start" | "stop";
  playerID: number;
  embargoedID: number;
}

export interface SpawnPhaseEndUpdate {
  type: GameUpdateType.SpawnPhaseEnd;
  startTick: Tick;
}

export interface GamePausedUpdate {
  type: GameUpdateType.GamePaused;
  paused: boolean;
}
