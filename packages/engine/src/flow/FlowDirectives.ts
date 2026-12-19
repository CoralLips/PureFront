import type { TileRef } from "@openfront/engine-api/game/GameMap";

export interface PushDirective {
  readonly id: number;
  readonly ownerID: number;
  readonly targetID: number; // 0 = TerraNullius, >0 = Player smallID
  aimTile: TileRef | undefined;
  aimX: number;
  aimY: number;
  /** Real departure shore. Follows the lead contact as the frontier moves. */
  sourceTile?: TileRef;
  /** Locked concentration in [0, 1] at order issuance. */
  readonly focus: number;
  budgetInitial: number;
  /** Surviving soldiers exclusively assigned to this order. */
  budgetRemaining: number;
  /** True once aimTile is captured by ownerID; switches 100% orders to radial spill. */
  arrived: boolean;
  /** Whether the first spatial concentration step has run. */
  deployed?: boolean;
  /** Missed contacts or unfunded marches since the last successful step. */
  idleTicks: number;
  /** Anchored breach target for 100% focus before arrival. */
  breachX: number;
  breachY: number;
  hasBreach: boolean;
}

export interface HoldDirective {
  readonly id: number;
  readonly ownerID: number;
  anchorTile: TileRef;
  readonly tiles: Set<TileRef>;
  /** Smooth C1 kernel weight per tile, shared by combat defense and GPU shading. */
  readonly weights: Map<TileRef, number>;
  /** Exact sum of weights across `tiles` for O(1) mass-conserving normalization. */
  weightSum: number;
  /** Maximum per-tile weight in `weights` (used for peak density capping). */
  maxWeight: number;
  readonly cells: Set<number>;
  /** Requested reserve share in (0, 0.7]. */
  share: number;
  /** Locked troops, and the remaining target during initial muster. */
  reserve: number;
  targetReserve: number;
  age: number;
  readonly holdTicks: number;
  readonly kind: "guard" | "rally";
  closed: boolean;
  /** Cumulative enemy losses inflicted while this fortified position held. */
  absorbedLoss?: number;
  /** Tick when a hold_stop highlight was last emitted for this directive. */
  lastHoldCueTick?: number;
}
