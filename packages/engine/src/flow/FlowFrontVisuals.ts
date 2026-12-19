import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import type { QuickFrontVisual } from "@openfront/engine-api/game/GameUpdates";
import type { Contact } from "./FlowTransport";

const SECTOR_BITS = 4; // 16 x 16 tiles
const SECTOR = 1 << SECTOR_BITS;
const MAX_FRONTS = 6;
const OWNER_RANGE = 1 << 12; // GameMap tile state reserves 12 bits per owner.
const priority = { clash: 0, hold: 1, breakthrough: 2 };

interface Sector {
  edge: Contact;
  kind: QuickFrontVisual["kind"];
  peak: number;
  total: number;
}

/** Ephemeral evidence from combat. No border queries or changes to orders. */
export class FlowFrontVisuals {
  private readonly sectors = new Map<number, Sector>();
  private previous = new Map<TileRef, Contact>();
  private current = new Map<TileRef, Contact>();
  private readonly columns: number;
  private readonly sectorCount: number;

  constructor(private readonly map: GameMap) {
    this.columns = Math.ceil(map.width() / SECTOR);
    this.sectorCount = this.columns * Math.ceil(map.height() / SECTOR);
  }

  beginTick(): void {
    this.sectors.clear();
    const reuse = this.previous;
    this.previous = this.current;
    this.current = reuse;
    this.current.clear();
  }

  forget(tile: TileRef): void {
    // Previous is a frozen snapshot for simultaneous attacks. Only a change
    // after a capture can invalidate that capture for the following tick.
    this.current.delete(tile);
  }

  captured(ct: Contact, cost: number): void {
    this.current.set(ct.dstTile, ct);
    // Only a paid, straight continuation in continueFront has remaining time.
    // Across ticks the last occupied tile must be this step's actual source.
    if (ct.remaining === undefined) {
      const last = this.previous.get(ct.srcTile);
      if (
        !last ||
        last.attackerID !== ct.attackerID ||
        last.defenderID !== ct.defenderID ||
        last.dstTile - last.srcTile !== ct.dstTile - ct.srcTile
      )
        return;
    }
    this.record(ct, "breakthrough", cost + ct.force);
  }

  resisted(ct: Contact, loss: number, guarded: boolean): void {
    if (!guarded) {
      // A column that just advanced and ran out of time is not stalled.
      if (ct.remaining !== undefined) return;
      // Both ends pay for a head-on clash. Only one reports the shared edge.
      if (ct.counter && ct.attackerID > ct.defenderID) return;
    }
    this.record(ct, guarded ? "hold" : "clash", loss);
  }

  private record(edge: Contact, kind: Sector["kind"], value: number): void {
    const { attackerID: a, defenderID: b } = edge;
    const tile = Math.min(edge.srcTile, edge.dstTile);
    const sector =
      (this.map.y(tile) >>> SECTOR_BITS) * this.columns +
      (this.map.x(tile) >>> SECTOR_BITS);
    // Keep simultaneous wars separate even at a three-way junction.
    const pair = Math.min(a, b) * OWNER_RANGE + Math.max(a, b);
    const key = pair * this.sectorCount + sector;
    const front = this.sectors.get(key);
    if (!front || priority[kind] > priority[front.kind]) {
      this.sectors.set(key, { edge, kind, peak: value, total: value });
    } else if (kind === front.kind) {
      front.total += value;
      // Anchor at a real contact, even when a sector straddles a river.
      if (
        value > front.peak ||
        (value === front.peak && edge.dstTile < front.edge.dstTile)
      ) {
        front.peak = value;
        front.edge = edge;
      }
    }
  }

  forViewer(viewerID: number): QuickFrontVisual[] {
    if (!this.sectors.size) return [];
    const own: Sector[] = [];
    for (const front of this.sectors.values()) {
      const { attackerID, defenderID } = front.edge;
      if (attackerID === viewerID || defenderID === viewerID) own.push(front);
    }
    own.sort((a, b) => b.total - a.total || a.edge.dstTile - b.edge.dstTile);
    const out: QuickFrontVisual[] = [];
    for (const { edge, kind, total } of own) {
      const attacking = edge.attackerID === viewerID;
      // Both players pushed on this exact edge. Show each their own approach.
      const reverse =
        !attacking &&
        kind === "clash" &&
        !!edge.counter &&
        edge.remaining === undefined;
      const from = reverse ? edge.dstTile : edge.srcTile;
      const to = reverse ? edge.srcTile : edge.dstTile;
      // A focused fight can straddle a sector seam.
      if (out.some((f) => this.map.euclideanDistSquared(f.to, to) < 12 ** 2))
        continue;
      out.push({
        from,
        to,
        kind,
        intensity: 0.25 + (0.75 * total) / (total + 64),
        attacking: attacking || reverse,
      });
      if (out.length === MAX_FRONTS) break;
    }
    return out;
  }
}
