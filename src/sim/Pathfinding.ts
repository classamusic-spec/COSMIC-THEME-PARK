/**
 * Pathfinding — the walkway graph every guest and staff member moves on.
 *
 * The park grid is 96x96 = 9216 tiles, which is small enough that a well-tuned
 * A* is measured in microseconds. What actually kills a crowd sim is *garbage*:
 * a fresh `Float32Array` per query, a `Map` of visited nodes, a `sort()` used
 * as a priority queue. So everything here is a module-level typed array that is
 * allocated exactly once:
 *
 *  - open/closed membership is generation-stamped rather than cleared,
 *  - the priority queue is a binary heap over parallel typed arrays with
 *    decrease-key support (no duplicate nodes, no stale pops),
 *  - connected-component labels make "can A even reach B?" an O(1) integer
 *    compare, so the common failure case never touches the heap at all,
 *  - a per-tick expansion budget means a thundering herd of 600 guests all
 *    re-pathing on the same frame degrades into "some of you wait a tick"
 *    instead of a 40 ms hitch.
 *
 * The only allocation a successful query makes is the result array itself,
 * which the caller owns.
 *
 * Coordinates: every public function takes **tile** coordinates unless the name
 * says `World`. Returned paths are arrays of tile keys (`z * GRID_W + x`),
 * start tile first, goal tile last.
 */
import { bus } from '@/core/events';
import type { Rng } from '@/core/rng';
import { state } from '@/core/store';
import type { GameContext, System } from '@/core/system';
import { GRID_H, GRID_W, TILE_SIZE, inBounds } from '@/core/types';

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

const TILE_COUNT = GRID_W * GRID_H;

/** Hard ceiling on node expansions for a single query. */
const MAX_QUERY_EXPANSIONS = 4500;
/** Ceiling on node expansions summed across every query in one sim tick. */
const MAX_TICK_EXPANSIONS = 26_000;
/** Deferred requests served per tick, budget permitting. */
const MAX_DEFERRED_PER_TICK = 24;
/** Deferred queue high-water mark; beyond this the oldest request is rejected. */
const MAX_DEFERRED_QUEUE = 512;

/** How strongly crowd density inflates the cost of walking a tile. */
const DENSITY_COST = 0.16;
/** Density is clamped before it becomes cost, so a mob cannot make a tile infinite. */
const DENSITY_CLAMP = 8;
/** Exponential decay constant (per in-game second) for the density field. */
const DENSITY_DECAY = 6.5;
/** Litter makes a tile mildly unpleasant to walk. */
const LITTER_COST = 0.22;

/** Tie-breaking scale on the heuristic — nudges A* toward the goal on ties. */
const HEURISTIC_TIEBREAK = 1.0008;

/** Full occupancy rescans happen this often (in sim ticks) even without events. */
const SCAN_INTERVAL_TICKS = 4;

// ---------------------------------------------------------------------------
// Static scratch — allocated once, reused forever
// ---------------------------------------------------------------------------

/** 1 where the tile currently carries a walkable path, else 0. */
const walkable = new Uint8Array(TILE_COUNT);
/** Connected-component label per tile; -1 for non-walkable. */
const component = new Int32Array(TILE_COUNT);
/** Dense list of walkable tile indices (valid for `pathTileCount` entries). */
const pathTiles = new Int32Array(TILE_COUNT);
let pathTileCount = 0;

/** Crowd density, decayed every tick and fed by whoever is walking. */
const density = new Float32Array(TILE_COUNT);

/** A* scratch. `stamp` makes clearing free — a node is live iff stamp === gen. */
const gScore = new Float32Array(TILE_COUNT);
const cameFrom = new Int32Array(TILE_COUNT);
const stamp = new Uint32Array(TILE_COUNT);
/** 0 = untouched, 1 = open, 2 = closed. Only valid when stamp[t] === gen. */
const nodeState = new Uint8Array(TILE_COUNT);
let gen = 0;

/** Binary heap (1-based) over parallel arrays, with decrease-key via heapPos. */
const heapNode = new Int32Array(TILE_COUNT + 1);
const heapKey = new Float32Array(TILE_COUNT + 1);
const heapPos = new Int32Array(TILE_COUNT);
let heapSize = 0;

/** Reconstruction scratch — a path can never be longer than the tile count. */
const reverseScratch = new Int32Array(TILE_COUNT);
/** Flood-fill queue for component labelling. */
const floodQueue = new Int32Array(TILE_COUNT);

let expansionBudget = MAX_TICK_EXPANSIONS;
let topologyDirty = true;
let scanCountdown = 0;
let topologyVersion = 1;

/** Rolling counters, surfaced by `pathfindingStats()` for the debug overlay. */
const stats = {
  queries: 0,
  hits: 0,
  misses: 0,
  rejectedByComponent: 0,
  budgetStarved: 0,
  expansions: 0,
};

// ---------------------------------------------------------------------------
// Heap
// ---------------------------------------------------------------------------

function heapClear(): void {
  heapSize = 0;
}

function heapSiftUp(start: number): void {
  let i = start;
  const t = heapNode[i];
  const k = heapKey[i];
  while (i > 1) {
    const p = i >> 1;
    if (heapKey[p] <= k) break;
    heapNode[i] = heapNode[p];
    heapKey[i] = heapKey[p];
    heapPos[heapNode[i]] = i;
    i = p;
  }
  heapNode[i] = t;
  heapKey[i] = k;
  heapPos[t] = i;
}

function heapSiftDown(start: number): void {
  let i = start;
  const t = heapNode[i];
  const k = heapKey[i];
  for (;;) {
    let c = i << 1;
    if (c > heapSize) break;
    if (c + 1 <= heapSize && heapKey[c + 1] < heapKey[c]) c += 1;
    if (heapKey[c] >= k) break;
    heapNode[i] = heapNode[c];
    heapKey[i] = heapKey[c];
    heapPos[heapNode[i]] = i;
    i = c;
  }
  heapNode[i] = t;
  heapKey[i] = k;
  heapPos[t] = i;
}

function heapPush(tile: number, key: number): void {
  heapSize += 1;
  heapNode[heapSize] = tile;
  heapKey[heapSize] = key;
  heapPos[tile] = heapSize;
  heapSiftUp(heapSize);
}

function heapPop(): number {
  const top = heapNode[1];
  const lastNode = heapNode[heapSize];
  const lastKey = heapKey[heapSize];
  heapSize -= 1;
  if (heapSize > 0) {
    heapNode[1] = lastNode;
    heapKey[1] = lastKey;
    heapPos[lastNode] = 1;
    heapSiftDown(1);
  }
  return top;
}

function heapDecrease(tile: number, key: number): void {
  const i = heapPos[tile];
  if (i < 1 || i > heapSize || heapNode[i] !== tile) return;
  if (key >= heapKey[i]) return;
  heapKey[i] = key;
  heapSiftUp(i);
}

// ---------------------------------------------------------------------------
// Topology
// ---------------------------------------------------------------------------

/**
 * Reconcile the cached walkable mask against `state.occupancy`.
 * ~9 k integer compares — cheap enough to run several times a second so the
 * network stays correct even if a system mutates tiles without an event.
 */
function scanWalkable(): boolean {
  const occ = state.occupancy;
  let changed = false;
  for (let i = 0; i < TILE_COUNT; i++) {
    const w = occ[i].kind === 'path' ? 1 : 0;
    if (walkable[i] !== w) {
      walkable[i] = w;
      changed = true;
    }
  }
  return changed;
}

/** Label every connected island of walkway, and rebuild the dense tile list. */
function rebuildComponents(): void {
  component.fill(-1);
  pathTileCount = 0;
  let label = 0;

  for (let seed = 0; seed < TILE_COUNT; seed++) {
    if (walkable[seed] === 0 || component[seed] !== -1) continue;
    let head = 0;
    let tail = 0;
    floodQueue[tail++] = seed;
    component[seed] = label;
    while (head < tail) {
      const t = floodQueue[head++];
      pathTiles[pathTileCount++] = t;
      const x = t % GRID_W;
      const z = (t / GRID_W) | 0;
      if (z > 0) {
        const n = t - GRID_W;
        if (walkable[n] === 1 && component[n] === -1) {
          component[n] = label;
          floodQueue[tail++] = n;
        }
      }
      if (x < GRID_W - 1) {
        const n = t + 1;
        if (walkable[n] === 1 && component[n] === -1) {
          component[n] = label;
          floodQueue[tail++] = n;
        }
      }
      if (z < GRID_H - 1) {
        const n = t + GRID_W;
        if (walkable[n] === 1 && component[n] === -1) {
          component[n] = label;
          floodQueue[tail++] = n;
        }
      }
      if (x > 0) {
        const n = t - 1;
        if (walkable[n] === 1 && component[n] === -1) {
          component[n] = label;
          floodQueue[tail++] = n;
        }
      }
    }
    label += 1;
  }

  // Density on tiles that stopped being walkway would otherwise never decay.
  for (let i = 0; i < TILE_COUNT; i++) {
    if (walkable[i] === 0 && density[i] !== 0) density[i] = 0;
  }

  topologyVersion += 1;
}

function refreshTopology(force: boolean): void {
  if (!force && !topologyDirty) return;
  topologyDirty = false;
  if (scanWalkable()) rebuildComponents();
}

// ---------------------------------------------------------------------------
// Cost model
// ---------------------------------------------------------------------------

function tileCost(t: number): number {
  let d = density[t];
  if (d > DENSITY_CLAMP) d = DENSITY_CLAMP;
  return 1 + d * DENSITY_COST + state.litter[t] * LITTER_COST;
}

// ---------------------------------------------------------------------------
// Public query API
// ---------------------------------------------------------------------------

/** True if the tile is currently a walkable path tile. */
export function isPathWalkable(x: number, z: number): boolean {
  if (!inBounds(x, z)) return false;
  return walkable[z * GRID_W + x] === 1;
}

/** Connected-component label of a tile, or -1 if it is not walkway. */
export function componentAt(x: number, z: number): number {
  if (!inBounds(x, z)) return -1;
  return component[z * GRID_W + x];
}

/** Same, by tile index. */
export function componentOfTile(tile: number): number {
  if (tile < 0 || tile >= TILE_COUNT) return -1;
  return component[tile];
}

/**
 * O(1) reachability test. Backed by the connected-component labels, so it is
 * safe to call it for every candidate destination of every guest, every tick.
 */
export function isReachable(sx: number, sz: number, tx: number, tz: number): boolean {
  if (!inBounds(sx, sz) || !inBounds(tx, tz)) return false;
  const a = component[sz * GRID_W + sx];
  if (a < 0) return false;
  return a === component[tz * GRID_W + tx];
}

/** Same, by tile index — avoids re-deriving x/z in hot scoring loops. */
export function isReachableTile(from: number, to: number): boolean {
  if (from < 0 || to < 0 || from >= TILE_COUNT || to >= TILE_COUNT) return false;
  const a = component[from];
  return a >= 0 && a === component[to];
}

/**
 * A* over the walkway network, 4-connected.
 *
 * Returns tile keys from start to goal inclusive, or `null` if there is no
 * route, if either end is not walkway, or if the per-tick expansion budget is
 * exhausted (in which case the caller should simply try again next tick).
 */
export function findPath(sx: number, sz: number, tx: number, tz: number): number[] | null {
  if (!inBounds(sx, sz) || !inBounds(tx, tz)) return null;
  const start = sz * GRID_W + sx;
  const goal = tz * GRID_W + tx;

  stats.queries += 1;

  if (walkable[start] === 0 || walkable[goal] === 0) {
    stats.misses += 1;
    return null;
  }
  if (start === goal) {
    stats.hits += 1;
    return [start];
  }
  if (component[start] < 0 || component[start] !== component[goal]) {
    stats.rejectedByComponent += 1;
    stats.misses += 1;
    return null;
  }
  if (expansionBudget <= 0) {
    stats.budgetStarved += 1;
    return null;
  }

  gen += 1;
  if (gen === 0xffffffff) {
    // Wrapped after ~4 billion queries. Reset so old stamps cannot alias.
    stamp.fill(0);
    gen = 1;
  }
  heapClear();

  const goalX = tx;
  const goalZ = tz;

  stamp[start] = gen;
  nodeState[start] = 1;
  gScore[start] = 0;
  cameFrom[start] = -1;
  heapPush(start, (Math.abs(sx - goalX) + Math.abs(sz - goalZ)) * HEURISTIC_TIEBREAK);

  let expansions = 0;
  let found = false;

  while (heapSize > 0) {
    const cur = heapPop();
    if (cur === goal) {
      found = true;
      break;
    }
    nodeState[cur] = 2;

    expansions += 1;
    if (expansions >= MAX_QUERY_EXPANSIONS) break;
    expansionBudget -= 1;
    if (expansionBudget <= 0) break;

    const cx = cur % GRID_W;
    const cz = (cur / GRID_W) | 0;
    const baseG = gScore[cur];

    for (let d = 0; d < 4; d++) {
      let nx = cx;
      let nz = cz;
      if (d === 0) nz -= 1;
      else if (d === 1) nx += 1;
      else if (d === 2) nz += 1;
      else nx -= 1;
      if (nx < 0 || nz < 0 || nx >= GRID_W || nz >= GRID_H) continue;

      const n = nz * GRID_W + nx;
      if (walkable[n] === 0) continue;

      const live = stamp[n] === gen;
      if (live && nodeState[n] === 2) continue;

      const tentative = baseG + tileCost(n);
      if (live && nodeState[n] === 1 && tentative >= gScore[n]) continue;

      stamp[n] = gen;
      gScore[n] = tentative;
      cameFrom[n] = cur;
      const f = tentative + (Math.abs(nx - goalX) + Math.abs(nz - goalZ)) * HEURISTIC_TIEBREAK;
      if (live && nodeState[n] === 1) {
        heapDecrease(n, f);
      } else {
        nodeState[n] = 1;
        heapPush(n, f);
      }
    }
  }

  stats.expansions += expansions;

  if (!found) {
    stats.misses += 1;
    return null;
  }

  // Reconstruct backwards into scratch, then flip into the caller's array.
  let count = 0;
  let node = goal;
  while (node !== -1) {
    reverseScratch[count++] = node;
    if (node === start) break;
    node = cameFrom[node];
    if (count >= TILE_COUNT) break;
  }
  const out = new Array<number>(count);
  for (let i = 0; i < count; i++) out[i] = reverseScratch[count - 1 - i];

  stats.hits += 1;
  return out;
}

/**
 * Nearest walkway tile to a tile coordinate, searched as expanding square
 * rings. Returns `null` if nothing walkable is within `maxRadius` tiles.
 */
export function nearestPathTile(
  x: number,
  z: number,
  maxRadius = 8,
): { x: number; z: number } | null {
  const cx = Math.round(x);
  const cz = Math.round(z);
  if (inBounds(cx, cz) && walkable[cz * GRID_W + cx] === 1) return { x: cx, z: cz };

  for (let r = 1; r <= maxRadius; r++) {
    let bestX = -1;
    let bestZ = -1;
    let bestD = Infinity;
    for (let dz = -r; dz <= r; dz++) {
      const onZEdge = dz === -r || dz === r;
      const stepX = onZEdge ? 1 : 2 * r;
      for (let dx = -r; dx <= r; dx += stepX) {
        const nx = cx + dx;
        const nz = cz + dz;
        if (!inBounds(nx, nz)) continue;
        if (walkable[nz * GRID_W + nx] === 0) continue;
        const ddx = nx - x;
        const ddz = nz - z;
        const d = ddx * ddx + ddz * ddz;
        if (d < bestD) {
          bestD = d;
          bestX = nx;
          bestZ = nz;
        }
      }
    }
    if (bestX >= 0) return { x: bestX, z: bestZ };
  }
  return null;
}

/** Nearest walkway tile to a continuous world position. */
export function nearestPathTileWorld(
  wx: number,
  wz: number,
  maxRadius = 8,
): { x: number; z: number } | null {
  return nearestPathTile(
    Math.floor(wx / TILE_SIZE + GRID_W / 2),
    Math.floor(wz / TILE_SIZE + GRID_H / 2),
    maxRadius,
  );
}

/** Number of walkable tiles in the park right now. */
export function walkableTileCount(): number {
  return pathTileCount;
}

/** A uniformly random walkway tile index, or -1 if the park has no paths. */
export function randomPathTile(r: Rng): number {
  if (pathTileCount === 0) return -1;
  return pathTiles[Math.min(pathTileCount - 1, Math.floor(r.next() * pathTileCount))];
}

/**
 * A random walkway tile in the same connected component as `fromTile`,
 * preferring somewhere at least `minDist` tiles away so wandering guests
 * actually travel. Falls back to any reachable tile.
 */
export function randomReachableTile(r: Rng, fromTile: number, minDist = 6): number {
  if (pathTileCount === 0) return -1;
  const comp = componentOfTile(fromTile);
  if (comp < 0) return -1;
  const fx = fromTile % GRID_W;
  const fz = (fromTile / GRID_W) | 0;
  let fallback = -1;
  for (let attempt = 0; attempt < 12; attempt++) {
    const t = pathTiles[Math.min(pathTileCount - 1, Math.floor(r.next() * pathTileCount))];
    if (component[t] !== comp) continue;
    fallback = t;
    const dx = (t % GRID_W) - fx;
    const dz = ((t / GRID_W) | 0) - fz;
    if (Math.abs(dx) + Math.abs(dz) >= minDist) return t;
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// Crowd density field
// ---------------------------------------------------------------------------

/** Add crowd pressure to a tile. Guests call this once per tick. */
export function addDensity(tile: number, amount: number): void {
  if (tile < 0 || tile >= TILE_COUNT) return;
  density[tile] += amount;
}

/** Current crowd pressure on a tile (roughly "guests standing here"). */
export function densityAt(tile: number): number {
  if (tile < 0 || tile >= TILE_COUNT) return 0;
  return density[tile];
}

/**
 * Bumps whenever the walkway network changes shape. Callers that cache derived
 * data (entity access tiles, for instance) compare against this to invalidate.
 */
export function pathTopologyVersion(): number {
  return topologyVersion;
}

/** Force an immediate rescan — used after a bulk load. */
export function markPathNetworkDirty(): void {
  topologyDirty = true;
}

export interface PathfindingStats {
  queries: number;
  hits: number;
  misses: number;
  rejectedByComponent: number;
  budgetStarved: number;
  expansions: number;
  walkableTiles: number;
  components: number;
}

export function pathfindingStats(): PathfindingStats {
  let comps = 0;
  for (let i = 0; i < pathTileCount; i++) {
    const c = component[pathTiles[i]];
    if (c + 1 > comps) comps = c + 1;
  }
  return {
    queries: stats.queries,
    hits: stats.hits,
    misses: stats.misses,
    rejectedByComponent: stats.rejectedByComponent,
    budgetStarved: stats.budgetStarved,
    expansions: stats.expansions,
    walkableTiles: pathTileCount,
    components: comps,
  };
}

// ---------------------------------------------------------------------------
// Deferred requests — for callers that can wait a tick or two
// ---------------------------------------------------------------------------

export type PathCallback = (path: number[] | null) => void;

interface DeferredRequest {
  sx: number;
  sz: number;
  tx: number;
  tz: number;
  cb: PathCallback;
}

const deferred: DeferredRequest[] = [];

/**
 * Queue a path query to be solved on a later tick within the global budget.
 * Use this for anything that is not needed this instant; it is what keeps a
 * simultaneous re-path of the whole crowd off the frame.
 */
export function requestPath(
  sx: number,
  sz: number,
  tx: number,
  tz: number,
  cb: PathCallback,
): void {
  if (deferred.length >= MAX_DEFERRED_QUEUE) {
    const dropped = deferred.shift();
    dropped?.cb(null);
  }
  deferred.push({ sx, sz, tx, tz, cb });
}

function serviceDeferred(): void {
  let served = 0;
  while (deferred.length > 0 && served < MAX_DEFERRED_PER_TICK && expansionBudget > 0) {
    const req = deferred.shift();
    if (!req) break;
    served += 1;
    req.cb(findPath(req.sx, req.sz, req.tx, req.tz));
  }
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export class PathfindingSystem implements System {
  readonly name = 'pathfinding';

  private unsub: Array<() => void> = [];

  init(_ctx: GameContext): void {
    component.fill(-1);
    const mark = (): void => {
      topologyDirty = true;
    };
    this.unsub.push(bus.on('build:placed', mark));
    this.unsub.push(bus.on('build:removed', mark));
    this.unsub.push(
      bus.on('state:reloaded', () => {
        walkable.fill(0);
        density.fill(0);
        topologyDirty = true;
        refreshTopology(true);
      }),
    );

    refreshTopology(true);
  }

  tick(dt: number, _ctx: GameContext): void {
    // Registered before the crowd systems, so this runs first every tick:
    // budget reset, then topology, then density decay, then deferred work.
    expansionBudget = MAX_TICK_EXPANSIONS;

    scanCountdown -= 1;
    if (topologyDirty || scanCountdown <= 0) {
      scanCountdown = SCAN_INTERVAL_TICKS;
      refreshTopology(true);
    }

    const decay = Math.exp(-DENSITY_DECAY * dt);
    for (let i = 0; i < pathTileCount; i++) {
      const t = pathTiles[i];
      const d = density[t] * decay;
      density[t] = d < 0.001 ? 0 : d;
    }

    serviceDeferred();
  }

  dispose(): void {
    for (const off of this.unsub) off();
    this.unsub.length = 0;
    for (const req of deferred) req.cb(null);
    deferred.length = 0;
    walkable.fill(0);
    component.fill(-1);
    density.fill(0);
    pathTileCount = 0;
    heapClear();
  }
}
