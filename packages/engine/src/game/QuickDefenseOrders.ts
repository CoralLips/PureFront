import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import { PlayerType } from "@openfront/engine-api/game/GameTypes";
import {
  GameUpdateType,
  type QuickDefenseAnchorUpdate,
} from "@openfront/engine-api/game/GameUpdates";
import type { GuardPaint } from "@openfront/engine-api/game/QuickGuard";
import type {
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";
import type { Game, Player } from "./Game";
import { GuardField } from "./GuardField";
import type { QuickLandTraversal } from "./QuickLandTraversal";
import type { QuickMassField } from "./QuickMassField";
import { HOLD_TICKS, QuickRallies, type Rally } from "./QuickRallies";

type GuardState = ReturnType<GuardField["snapshot"]>;

export type ReportAnchor = (
  tile: TileRef,
  kind: QuickDefenseAnchorUpdate["kind"],
  share: number,
  phase: QuickDefenseAnchorUpdate["phase"],
  remainingTicks: number,
) => void;

// Separate points on the same shore share one field. Independent shores
// may use different orders but must never redistribute the same reserve.
export class QuickDefenseOrders {
  private readonly waves: QuickRallies;
  private readonly guards = new Map<Player, GuardField>();
  private readonly map: GameMap;

  constructor(
    private readonly game: Game,
    private readonly land: QuickLandTraversal,
    private readonly field: QuickMassField,
    private readonly changed: () => void,
  ) {
    this.map = land.map;
    this.waves = new QuickRallies(land, field, changed);
  }

  get hasRallies() {
    return this.waves.rallies.size > 0;
  }

  preparedFor(player: Player): Pick<GuardField, "prepared"> | undefined {
    return this.guards.get(player);
  }

  anchors(player: Player): QuickDefenseAnchorUpdate[] {
    const total = player.troops();
    if (!player.isAlive() || !(total > 0)) return [];
    const anchors: QuickDefenseAnchorUpdate[] = [];
    // Read the same field as QuickDensityView. Calling density() here would
    // settle pending land changes just because a viewer requested a frame.
    const recorded = this.field.stationed.get(player) ?? 0;
    const scale = player.numTilesOwned() / Math.max(total, recorded);
    const raised = Math.max(0, total - recorded) / total;
    const add: ReportAnchor = (tile, kind, share, phase, remainingTicks) => {
      if (
        !(share > 0) ||
        remainingTicks <= 0 ||
        this.map.ownerID(tile) !== player.smallID() ||
        !this.map.isLand(tile)
      )
        return;
      anchors.push({
        playerID: player.id(),
        tile,
        kind,
        strength: Math.min(1, share) * 100,
        densityRatio: Math.max(0, this.field.mass[tile] * scale + raised),
        phase,
        remainingTicks,
      });
    };
    this.waves.forEachAnchor(player, add);
    this.guards.get(player)?.forEachAnchor(add);
    return anchors;
  }

  // Component labels can change after a capture. Recheck live ink when a
  // bridge reconnects a rally to a painted shore, giving paint priority.
  private reconcile(player: Player, field: GuardField) {
    let rallied: Set<number> | undefined;
    let guarded: Set<number> | undefined;
    let replaced = false;
    for (const [rally, owner] of this.waves.rallies) {
      if (owner !== player) continue;
      const labels = this.land.links.islandLabels(player);
      if (labels) {
        guarded ??= field.regions(labels);
        const label = labels[rally.tile];
        if (!guarded.has(label)) {
          (rallied ??= new Set()).add(label);
          continue;
        }
      }
      this.waves.rallies.delete(rally);
      replaced = true;
    }
    return { rallied, replaced };
  }

  interruptStroke(player: Player) {
    this.guards.get(player)?.interruptStroke();
  }

  paint(
    player: Player,
    tile: TileRef,
    troops: number,
    strength: number,
    phase: GuardPaint | "pulse",
    carry?: Rally,
  ) {
    if (
      !player.isAlive() ||
      !(player.troops() > 0) ||
      !(troops > 0) ||
      this.map.ownerID(tile) !== player.smallID()
    ) {
      if (phase === "start" || phase === "quick") this.interruptStroke(player);
      return;
    }
    this.field.sync(player);
    let field = this.guards.get(player);
    if (!field) this.guards.set(player, (field = new GuardField(this.map)));
    field.paint(
      player,
      tile,
      Math.min(1, troops / player.troops()),
      strength / 100,
      phase,
      (id, center, radius, visit) => {
        const count = this.land.flood(
          id,
          center,
          Math.ceil(radius * Math.SQRT2),
        );
        for (let i = 0; i < count; i++) visit(this.land.order[i]);
      },
      this.land.links.islandLabels(player),
      phase === "quick" ? this.waves.distantRally(player, tile) : carry,
    );
    field.enforceLimits(player, this.land.links);
    const { rallied } = this.reconcile(player, field);
    field.distribute(player, this.field.mass, this.land.links, rallied);
    this.changed();
  }

  rally(player: Player, tile: TileRef, troops: number, strength: number) {
    const field = this.guards.get(player);
    if (field) {
      const labels = this.land.links.islandLabels(player);
      if (!labels || field.regions(labels).has(labels[tile])) {
        this.paint(player, tile, troops, strength, "pulse");
        return;
      }
    }
    const carry = this.waves.rally(player, tile, troops, strength);
    if (carry) this.paint(player, tile, troops, strength, "pulse", carry);
  }

  prepare() {
    for (const [p] of this.field.stationed) {
      if (!p.isAlive()) {
        this.field.stationed.delete(p);
        this.guards.delete(p);
        this.changed();
        continue;
      }
      const field = this.guards.get(p);
      if (field) {
        const dirty = field.tick();
        const trimmed = field.enforceLimits(p, this.land.links);
        // Losing a whole guarded island also leaves one connected mainland.
        // Without surviving ink it is no longer a guard/rally conflict.
        if (field.empty && !this.land.links.hasIslands(p)) {
          this.guards.delete(p);
          this.changed();
          if (this.waves.hasOrder(p)) {
            this.waves.prepare(p);
          } else {
            p.tiles().forEach((t) => {
              this.field.mass[t] = 0;
            });
            this.field.stationed.delete(p);
          }
          continue;
        }
        const { rallied, replaced } = this.reconcile(p, field);
        if (
          dirty ||
          trimmed ||
          replaced ||
          p.troops() !== this.field.stationed.get(p)
        ) {
          this.field.sync(p);
          field.distribute(p, this.field.mass, this.land.links, rallied);
          this.changed();
        }
        if (!field.empty) {
          if (rallied) this.waves.prepare(p);
          continue;
        }
        this.guards.delete(p);
      }
      this.waves.prepare(p);
    }
  }

  advance() {
    this.waves.advanceAll(this.guards);
  }

  loseGuard(tile: TileRef, oldID: number) {
    if (this.guards.size) {
      const previous = this.game.playerBySmallID(oldID);
      if (previous.isPlayer()) this.guards.get(previous)?.lose(tile);
    }
  }

  loseRally(tile: TileRef, oldID: number) {
    this.waves.lose(tile, oldID);
  }

  report() {
    // Show the player's latest rally, sampled after this tick's combat.
    // Visual attack pressure is not part of the actual defending garrison.
    let age = Infinity;
    let reading;
    for (const [rally, player] of this.waves.rallies) {
      if (
        player.type() !== PlayerType.Human ||
        !player.isAlive() ||
        !player.troops() ||
        rally.age > age ||
        !rally.strength ||
        this.map.ownerID(rally.tile) !== player.smallID()
      )
        continue;
      age = rally.age;
      reading = {
        type: GameUpdateType.QuickRally as const,
        playerID: player.id(),
        densityRatio:
          (this.field.density(player, rally.tile) * player.numTilesOwned()) /
          player.troops(),
        releasing: rally.age > HOLD_TICKS,
      };
    }
    if (reading) this.game.addUpdate(reading);
  }

  snapshot(w: SnapshotWriter) {
    return {
      rallies: Array.from(this.waves.rallies, ([v, p]): [number, Rally] => [
        w.player(p),
        { ...v },
      ]),
      ...(this.guards.size && {
        guards: Array.from(this.guards, ([p, field]): [number, GuardState] => [
          w.player(p),
          field.snapshot(),
        ]),
      }),
    };
  }

  restore(
    r: SnapshotReader,
    rallies: [number, Rally][],
    guards?: [number, GuardState][],
  ) {
    for (const [id, rally] of rallies)
      this.waves.rallies.set({ ...rally }, r.player(id));
    for (const [id, strokes] of guards ?? []) {
      const field = new GuardField(this.map);
      field.restore(strokes);
      this.guards.set(r.player(id), field);
    }
  }
}
