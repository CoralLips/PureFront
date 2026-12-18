import {
  zPlayerRef,
  zRef,
  zTile,
  zTiles,
} from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import { paceSchema } from "../execution/utils/QuickAttackPace";
import { guardState } from "./GuardField";
import { rallySchema } from "./QuickRallies";

const frontSchema = z.object({
  // Fraction of this order drawn from a prepared position, not extra troops.
  launch: z
    .object({ tile: zTile(), radius: z.number(), share: z.number() })
    .optional(),
  aim: zTile().optional(),
  deploymentOrigin: zTile().optional(),
  origin: zTile(),
  strength: z.number(),
  width: z.number(),
  age: z.number(),
  openings: z.array(zTile()).optional(),
});
const fieldSchema = z.custom<Float64Array>((v) => v instanceof Float64Array);
export const QuickTroopFlowSchema = z.object({
  mass: fieldSchema,
  strength: z.number().optional(),
  stationed: z.array(z.tuple([zPlayerRef(), z.number()])),
  // Normally empty at a tick boundary. A snapshot immediately after an
  // ownership edit must retain the shore-local work still to be settled.
  newLand: z.array(z.tuple([zPlayerRef(), zTiles()])).optional(),
  rallies: z.array(z.tuple([zPlayerRef(), rallySchema])),
  guards: z.array(z.tuple([zPlayerRef(), guardState])).optional(),
  fronts: z.array(z.tuple([zRef(), frontSchema])),
  paces: z.array(paceSchema).optional(),
});

export type FlowState = z.infer<typeof QuickTroopFlowSchema>;
export type Front = z.infer<typeof frontSchema>;

export function copyFront(front: Front): Front {
  return front.openings
    ? { ...front, openings: front.openings.slice() }
    : { ...front };
}
