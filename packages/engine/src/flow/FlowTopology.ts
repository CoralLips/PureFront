import type { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";

export const FLOW_BLOCK_SIZE = 8;

/**
 * Static passable-land macro graph built once per map.
 *
 * Each BLOCK_SIZE x BLOCK_SIZE square is split into its 4-connected passable
 * land components ("cells"). A 1-pixel river or mountain wall inside a block
 * therefore produces separate cells with zero connecting edge, preventing
 * cross-river troop leaks by construction.
 *
 * Every directed edge (u -> v) stores the exact count of shared passable
 * 4-neighbor pixel pairs (`edgeWidth`, 1..BLOCK_SIZE) and references the exact
 * pixel pairs so mixed/frontier cells enforce pixel-exact ownership cuts.
 */
export class FlowTopology {
  readonly width: number;
  readonly height: number;
  readonly blockSize: number;
  readonly numCells: number;

  /** Map pixel TileRef -> cellId, or -1 if water / impassable. */
  readonly tileToCell: Int32Array;

  /** Packed passable TileRefs belonging to each cell [cellTileOffset[c], cellTileOffset[c+1]). */
  readonly cellTileOffset: Int32Array;
  readonly cellTiles: Uint32Array;

  /** Cell centroids in pixel space. */
  readonly cellCx: Float32Array;
  readonly cellCy: Float32Array;

  /** Directed adjacency CSR per cell: [edgeOffset[c], edgeOffset[c+1]). */
  readonly edgeOffset: Int32Array;
  readonly edgeTarget: Int32Array;
  readonly edgeWidth: Uint8Array;
  /** Undirected edge index for pixel-pair lookup, with direction bit in edgeFlip. */
  readonly edgeUndir: Int32Array;
  /** 0 if u === pairA side, 1 if u === pairB side. */
  readonly edgeFlip: Uint8Array;

  /** Packed pixel pairs per undirected edge [pairOffset[e], pairOffset[e+1]). */
  readonly pairOffset: Int32Array;
  readonly pairA: Uint32Array;
  readonly pairB: Uint32Array;

  constructor(
    readonly map: GameMap,
    blockSize = FLOW_BLOCK_SIZE,
  ) {
    this.width = map.width();
    this.height = map.height();
    this.blockSize = blockSize;

    const totalPixels = this.width * this.height;
    const tileToCell = new Int32Array(totalPixels);
    tileToCell.fill(-1);

    const blocksX = Math.ceil(this.width / blockSize);
    const blocksY = Math.ceil(this.height / blockSize);

    const cellStarts: number[] = [];
    const cellCounts: number[] = [];
    const cellCxList: number[] = [];
    const cellCyList: number[] = [];
    const packedTiles: number[] = [];

    // Scratch BFS queue within one block (at most blockSize * blockSize tiles).
    const maxBlockTiles = blockSize * blockSize;
    const qx = new Int32Array(maxBlockTiles);
    const qy = new Int32Array(maxBlockTiles);

    let cellId = 0;
    for (let by = 0; by < blocksY; by++) {
      const y0 = by * blockSize;
      const y1 = Math.min(this.height, y0 + blockSize);
      for (let bx = 0; bx < blocksX; bx++) {
        const x0 = bx * blockSize;
        const x1 = Math.min(this.width, x0 + blockSize);

        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const ref = map.ref(x, y);
            if (
              tileToCell[ref] !== -1 ||
              !map.isLand(ref) ||
              map.isImpassable(ref)
            ) {
              continue;
            }
            const id = cellId++;
            const start = packedTiles.length;
            let head = 0;
            let tail = 0;
            qx[tail] = x;
            qy[tail] = y;
            tail++;
            tileToCell[ref] = id;

            let sumX = 0;
            let sumY = 0;
            while (head < tail) {
              const cx = qx[head];
              const cy = qy[head];
              head++;
              const cur = map.ref(cx, cy);
              packedTiles.push(cur);
              sumX += cx;
              sumY += cy;

              // 4-neighbors strictly inside this block.
              if (cx > x0) {
                const n = map.ref(cx - 1, cy);
                if (
                  tileToCell[n] === -1 &&
                  map.isLand(n) &&
                  !map.isImpassable(n)
                ) {
                  tileToCell[n] = id;
                  qx[tail] = cx - 1;
                  qy[tail] = cy;
                  tail++;
                }
              }
              if (cx + 1 < x1) {
                const n = map.ref(cx + 1, cy);
                if (
                  tileToCell[n] === -1 &&
                  map.isLand(n) &&
                  !map.isImpassable(n)
                ) {
                  tileToCell[n] = id;
                  qx[tail] = cx + 1;
                  qy[tail] = cy;
                  tail++;
                }
              }
              if (cy > y0) {
                const n = map.ref(cx, cy - 1);
                if (
                  tileToCell[n] === -1 &&
                  map.isLand(n) &&
                  !map.isImpassable(n)
                ) {
                  tileToCell[n] = id;
                  qx[tail] = cx;
                  qy[tail] = cy - 1;
                  tail++;
                }
              }
              if (cy + 1 < y1) {
                const n = map.ref(cx, cy + 1);
                if (
                  tileToCell[n] === -1 &&
                  map.isLand(n) &&
                  !map.isImpassable(n)
                ) {
                  tileToCell[n] = id;
                  qx[tail] = cx;
                  qy[tail] = cy + 1;
                  tail++;
                }
              }
            }

            const count = packedTiles.length - start;
            cellStarts.push(start);
            cellCounts.push(count);
            cellCxList.push(sumX / count);
            cellCyList.push(sumY / count);
          }
        }
      }
    }

    this.numCells = cellId;
    this.tileToCell = tileToCell;
    this.cellTileOffset = new Int32Array(cellId + 1);
    for (let c = 0; c < cellId; c++) {
      this.cellTileOffset[c] = cellStarts[c];
    }
    this.cellTileOffset[cellId] = packedTiles.length;
    this.cellTiles = Uint32Array.from(packedTiles);
    this.cellCx = Float32Array.from(cellCxList);
    this.cellCy = Float32Array.from(cellCyList);

    // Discover cross-block passable pixel pairs along East and South block borders.
    // Key undirected pair (u < v) -> index in undirEdges.
    const undirMap = new Map<number, number>();
    const undirU: number[] = [];
    const undirV: number[] = [];
    const undirPairsA: number[][] = [];
    const undirPairsB: number[][] = [];
    const stride = Math.max(1, cellId);

    const recordPair = (tA: TileRef, tB: TileRef) => {
      const cA = tileToCell[tA];
      const cB = tileToCell[tB];
      if (cA < 0 || cB < 0 || cA === cB) return;
      const u = cA < cB ? cA : cB;
      const v = cA < cB ? cB : cA;
      const pA = cA < cB ? tA : tB;
      const pB = cA < cB ? tB : tA;
      const key = u * stride + v;
      let idx = undirMap.get(key);
      if (idx === undefined) {
        idx = undirU.length;
        undirMap.set(key, idx);
        undirU.push(u);
        undirV.push(v);
        undirPairsA.push([pA]);
        undirPairsB.push([pB]);
      } else {
        undirPairsA[idx].push(pA);
        undirPairsB[idx].push(pB);
      }
    };

    // East block borders (x = bx * blockSize + blockSize - 1 -> x + 1).
    for (let bx = 0; bx < blocksX - 1; bx++) {
      const x = (bx + 1) * blockSize - 1;
      for (let y = 0; y < this.height; y++) {
        recordPair(map.ref(x, y), map.ref(x + 1, y));
      }
    }
    // South block borders (y = by * blockSize + blockSize - 1 -> y + 1).
    for (let by = 0; by < blocksY - 1; by++) {
      const y = (by + 1) * blockSize - 1;
      for (let x = 0; x < this.width; x++) {
        recordPair(map.ref(x, y), map.ref(x, y + 1));
      }
    }

    const numUndir = undirU.length;
    const degree = new Int32Array(cellId);
    let totalPairs = 0;
    for (let e = 0; e < numUndir; e++) {
      degree[undirU[e]]++;
      degree[undirV[e]]++;
      totalPairs += undirPairsA[e].length;
    }

    const edgeOffset = new Int32Array(cellId + 1);
    for (let c = 0; c < cellId; c++) {
      edgeOffset[c + 1] = edgeOffset[c] + degree[c];
    }

    const numDir = edgeOffset[cellId];
    const edgeTarget = new Int32Array(numDir);
    const edgeWidth = new Uint8Array(numDir);
    const edgeUndir = new Int32Array(numDir);
    const edgeFlip = new Uint8Array(numDir);
    const cursor = edgeOffset.slice();

    const pairOffset = new Int32Array(numUndir + 1);
    const pairA = new Uint32Array(totalPairs);
    const pairB = new Uint32Array(totalPairs);
    let pairCursor = 0;

    for (let e = 0; e < numUndir; e++) {
      const u = undirU[e];
      const v = undirV[e];
      const pAs = undirPairsA[e];
      const pBs = undirPairsB[e];
      const w = Math.min(255, pAs.length);

      pairOffset[e] = pairCursor;
      for (let k = 0; k < pAs.length; k++) {
        pairA[pairCursor] = pAs[k];
        pairB[pairCursor] = pBs[k];
        pairCursor++;
      }

      const du = cursor[u]++;
      edgeTarget[du] = v;
      edgeWidth[du] = w;
      edgeUndir[du] = e;
      edgeFlip[du] = 0;

      const dv = cursor[v]++;
      edgeTarget[dv] = u;
      edgeWidth[dv] = w;
      edgeUndir[dv] = e;
      edgeFlip[dv] = 1;
    }
    pairOffset[numUndir] = pairCursor;

    this.edgeOffset = edgeOffset;
    this.edgeTarget = edgeTarget;
    this.edgeWidth = edgeWidth;
    this.edgeUndir = edgeUndir;
    this.edgeFlip = edgeFlip;
    this.pairOffset = pairOffset;
    this.pairA = pairA;
    this.pairB = pairB;
  }

  cellTileCount(cell: number): number {
    return this.cellTileOffset[cell + 1] - this.cellTileOffset[cell];
  }
}
