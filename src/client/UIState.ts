import { PlayerBuildableUnitType } from "@openfront/engine-api/game/GameTypes";

export interface UIState {
  attackRatio: number;
  /** Quick play only. Directional bias from 0 (even) to 100, independent of troops sent. */
  focusStrength?: number;
  /** Read live dialog state at the input event, including at hold maturity. */
  quickDialogOpen?: () => boolean;
  ghostStructure: PlayerBuildableUnitType | null;
  rocketDirectionUp: boolean;
  upgradeMultiplier: number;
}
