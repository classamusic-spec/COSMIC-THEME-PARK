/**
 * Cosmic Theme Park — the build system.
 *
 * Everything the player *does* to the world goes through this file: hovering,
 * placing, demolishing, laying walkways, sculpting the regolith and selecting
 * things. It is also the placement API every other system calls, so its one
 * absolute obligation is that `state.occupancy`, `state.pathMask` and
 * `entity.tiles` never disagree with each other. Pathfinding, the crowd, the
 * path renderer and the save file all read those three structures; a single
 * stale tile there is a guest walking through a wall for the rest of the game.
 *
 * The invariants, stated once so every mutation below can be checked against
 * them:
 *
 *  1. A tile is `building`/`scenery` **iff** exactly one live entity lists it
 *     in `entity.tiles`.
 *  2. A tile is `path` **iff** `pathMask` has been authored for it (possibly
 *     to 0, for a lone tile) and no entity claims it.
 *  3. `pathMask[t]` bit `d` is set **iff** the neighbour in direction `d`
 *     (N=1, E=2, S=4, W=8) is itself a path tile. Every write refreshes the
 *     tile *and its four neighbours*, because connectivity is symmetric.
 *
 * Tone: the reason strings come straight out of this file and onto the
 * player's screen, so they are written for a seven-year-old — they say what is
 * wrong and what to do about it, and they never blame anybody.
 */
import * as THREE from 'three';

import { formatCredits } from '@/core/clock';
import { bus, toast } from '@/core/events';
import { getVertHeight, state, surfaceIndex, vertKey } from '@/core/store';
import type { GameContext, System } from '@/core/system';
import {
  GRID_H,
  GRID_W,
  TILE_SIZE,
  inBounds,
  isRide,
  isShop,
  tileKey,
  tileToWorld,
  type CatalogItem,
  type PlacedEntity,
  type Rotation,
  type SurfaceKind,
  type TileCoord,
  type ToolMode,
} from '@/core/types';

import { getDef } from '@/build/Catalog';
import {
  consumeClick,
  consumeKeyPress,
  consumeSecondaryClick,
  isPointerOverUI,
  pointerDown,
  syncRaycaster,
} from '@/engine/Input';
import { PATH_STYLE_IDS, pathStyleIndex } from '@/world/Paths';
import { markTerrainDirty, terrainHeightAt } from '@/world/Terrain';

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/** Biggest height difference (m) a building footprint may span. */
const MAX_BUILD_DELTA = 1.2;
/** Walkways are graded by the path renderer, so they tolerate more slope. */
const MAX_PATH_DELTA = 2.6;
/** Fraction of the capital cost returned when something is demolished. */
const REFUND_FRACTION = 0.5;
/** In-game seconds a shop or facility spends behind scaffold. */
const SHOP_BUILD_SECONDS = 6;

/** Terrain brush radius in grid vertices, and its allowed range. */
const BRUSH_MIN = 1;
const BRUSH_MAX = 6;
/** Metres moved per terrain application at the centre of the brush. */
const BRUSH_STRENGTH = 0.24;
/** Seconds between terrain applications while the button is held. */
const BRUSH_INTERVAL = 0.05;
/** Credits per terrain application. */
const BRUSH_COST = 22;
/** Terrain is clamped to this envelope so nobody can dig to the mantle. */
const HEIGHT_LIMIT = 48;

/** Seconds between repeats of the same nagging toast. */
const NAG_INTERVAL = 1.6;

/** Direction tables. pathMask bits: N=1, E=2, S=4, W=8. */
const DIR_DX = [0, 1, 0, -1];
const DIR_DZ = [-1, 0, 1, 0];

const S_WATER = surfaceIndex('water');

// ---------------------------------------------------------------------------
// Public result type
// ---------------------------------------------------------------------------

export interface PlaceResult {
  ok: boolean;
  entityId: number;
  reason?: string;
}

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

/** Tile under the pointer, or null when the pointer is off-world or over UI. */
let hoverCell: TileCoord | null = null;
/** North-west tile of the footprint the current tool would occupy. */
let hoverOrigin: TileCoord | null = null;
/** World point the pointer ray struck, valid while `hoverCell` is non-null. */
const hoverPoint = new THREE.Vector3();
let hoverDistance = Infinity;
let hoverOk = false;
let hoverReason = '';

/** Live drag state for click-drag path laying / erasing. */
let dragMode: 'none' | 'lay' | 'erase' = 'none';
let dragLast = -1;
/** Tiles touched by the current erase drag, collected into one undo record. */
let dragErased: UndoPath | null = null;

/** Shops and facilities still behind scaffold: entity id -> seconds left. */
const building = new Map<number, number>();

/** Terrain brush. */
let brushRadius = 2;
let brushTimer = 0;
/** Height the current `level` stroke is flattening toward. */
let levelTarget = 0;
let levelValid = false;

let lastNag = 0;
let nagClock = 0;

// ---------------------------------------------------------------------------
// Undo — one shallow step back, because demolition asks no questions
// ---------------------------------------------------------------------------

interface UndoEntity {
  kind: 'entity';
  defId: string;
  x: number;
  z: number;
  rotation: Rotation;
  price: number;
  refund: number;
}

interface UndoPath {
  kind: 'path';
  defId: string;
  tiles: number[];
  refund: number;
}

type UndoRecord = UndoEntity | UndoPath;

const undoStack: UndoRecord[] = [];
const UNDO_DEPTH = 12;

function pushUndo(rec: UndoRecord): void {
  undoStack.push(rec);
  while (undoStack.length > UNDO_DEPTH) undoStack.shift();
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function clamp(v: number, a: number, b: number): number {
  return v < a ? a : v > b ? b : v;
}

/** Repeat-suppressed toast, so a held-down button cannot spam the HUD. */
function nag(text: string, tone: 'info' | 'warn' | 'bad' = 'warn'): void {
  if (nagClock - lastNag < NAG_INTERVAL) return;
  lastNag = nagClock;
  toast(text, tone);
}

/** Footprint after rotation — odd quarter-turns swap the axes. */
function rotatedFootprint(w: number, h: number, rotation: number): { w: number; h: number } {
  return rotation & 1 ? { w: h, h: w } : { w, h };
}

function normaliseRotation(rotation: number): Rotation {
  return (((Math.round(rotation) % 4) + 4) % 4) as Rotation;
}

/** The occupancy kind a catalog category writes into a tile. */
function occupantKindFor(def: CatalogItem): 'building' | 'scenery' {
  return def.category === 'scenery' ? 'scenery' : 'building';
}

/** Height spread across a rectangle of tiles, measured on the grid vertices. */
function footprintRelief(x: number, z: number, w: number, h: number): number {
  let lo = Infinity;
  let hi = -Infinity;
  for (let j = 0; j <= h; j++) {
    for (let i = 0; i <= w; i++) {
      const v = getVertHeight(state, x + i, z + j);
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  return hi - lo;
}

/** Mean ground height under a footprint — where the entity's anchor sits. */
function footprintGround(x: number, z: number, w: number, h: number): number {
  let sum = 0;
  let n = 0;
  for (let j = 0; j <= h; j++) {
    for (let i = 0; i <= w; i++) {
      sum += getVertHeight(state, x + i, z + j);
      n += 1;
    }
  }
  return n > 0 ? sum / n : 0;
}

function isPathTile(x: number, z: number): boolean {
  if (!inBounds(x, z)) return false;
  return state.occupancy[tileKey(x, z)].kind === 'path';
}

/**
 * Chebyshev distance from a tile to the nearest walkway, searched as expanding
 * rings. Returns `max + 1` when nothing is within range, which sorts last
 * without needing a special case at the call site.
 */
function distanceToPath(x: number, z: number, max = 8): number {
  if (isPathTile(x, z)) return 0;
  for (let r = 1; r <= max; r++) {
    for (let dz = -r; dz <= r; dz++) {
      const edge = dz === -r || dz === r;
      const step = edge ? 1 : 2 * r;
      for (let dx = -r; dx <= r; dx += step) {
        if (isPathTile(x + dx, z + dz)) return r;
      }
    }
  }
  return max + 1;
}

// ---------------------------------------------------------------------------
// Occupancy + connectivity bookkeeping
//
// Every write to `state.occupancy` in this file goes through one of these four
// functions, so invariants 1-3 have exactly four places to be wrong in.
// ---------------------------------------------------------------------------

/** Recompute one tile's connectivity mask from its neighbours. */
function refreshMask(x: number, z: number): void {
  if (!inBounds(x, z)) return;
  const t = tileKey(x, z);
  if (state.occupancy[t].kind !== 'path') {
    state.pathMask[t] = 0;
    return;
  }
  let m = 0;
  for (let d = 0; d < 4; d++) {
    if (isPathTile(x + DIR_DX[d], z + DIR_DZ[d])) m |= 1 << d;
  }
  state.pathMask[t] = m;
}

/** Refresh a tile and its four neighbours — connectivity is symmetric. */
function refreshMaskAround(x: number, z: number): void {
  refreshMask(x, z);
  for (let d = 0; d < 4; d++) refreshMask(x + DIR_DX[d], z + DIR_DZ[d]);
}

/** Claim a rectangle of tiles for an entity. Returns the tile-key list. */
function claimTiles(
  entityId: number,
  kind: 'building' | 'scenery',
  x: number,
  z: number,
  w: number,
  h: number,
): number[] {
  const tiles: number[] = [];
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const t = tileKey(x + i, z + j);
      state.occupancy[t] = { kind, entityId };
      state.pathMask[t] = 0;
      tiles.push(t);
    }
  }
  // A building butted against a walkway changes that walkway's open edges.
  for (const t of tiles) refreshMaskAround(t % GRID_W, (t / GRID_W) | 0);
  return tiles;
}

/** Release an entity's tiles, but only those still pointing back at it. */
function releaseTiles(entityId: number, tiles: readonly number[]): void {
  for (const t of tiles) {
    if (t < 0 || t >= state.occupancy.length) continue;
    const o = state.occupancy[t];
    if ((o.kind === 'building' || o.kind === 'scenery' || o.kind === 'track') && o.entityId !== entityId) {
      continue; // somebody else owns it now; leave their claim alone
    }
    state.occupancy[t] = { kind: 'empty' };
    state.pathMask[t] = 0;
  }
  for (const t of tiles) refreshMaskAround(t % GRID_W, (t / GRID_W) | 0);
}

// ---------------------------------------------------------------------------
// "Is everything still reachable?" — the check that protects a child's park
// ---------------------------------------------------------------------------

/** Scratch for the reachability flood fill. Allocated once. */
const floodQueue = new Int32Array(GRID_W * GRID_H);
let floodStamp = 0;
const floodMark = new Uint32Array(GRID_W * GRID_H);

/**
 * Flood the walkway network from the park gate, optionally pretending a set of
 * tiles has already been removed. Fills `floodMark` with the current stamp.
 */
function floodFromGate(blocked: ReadonlySet<number> | null): void {
  floodStamp += 1;
  if (floodStamp === 0xffffffff) {
    floodMark.fill(0);
    floodStamp = 1;
  }
  const gate = state.entranceTile;
  if (!inBounds(gate.x, gate.z)) return;
  const start = tileKey(gate.x, gate.z);
  if (state.occupancy[start].kind !== 'path' || blocked?.has(start)) return;

  let head = 0;
  let tail = 0;
  floodQueue[tail++] = start;
  floodMark[start] = floodStamp;
  while (head < tail) {
    const t = floodQueue[head++];
    const x = t % GRID_W;
    const z = (t / GRID_W) | 0;
    for (let d = 0; d < 4; d++) {
      const nx = x + DIR_DX[d];
      const nz = z + DIR_DZ[d];
      if (!inBounds(nx, nz)) continue;
      const n = tileKey(nx, nz);
      if (floodMark[n] === floodStamp) continue;
      if (blocked?.has(n)) continue;
      if (state.occupancy[n].kind !== 'path') continue;
      floodMark[n] = floodStamp;
      floodQueue[tail++] = n;
    }
  }
}

/**
 * Would removing `blocked` cut something off from the gate? Returns the name of
 * the first thing that would be stranded, or null if the park stays whole.
 *
 * Only called from the two operations that can actually sever a walkway
 * (erasing path, demolishing something whose tiles a queue runs through), so
 * the flood never runs on a hover.
 */
function strandedBy(blocked: ReadonlySet<number>): string | null {
  // Which access tiles matter right now.
  const anchors: Array<{ tile: number; name: string }> = [];
  for (const e of state.entities.values()) {
    const def = getDef(e.defId);
    if (!def || (def.category !== 'ride' && def.category !== 'shop' && def.category !== 'facility')) {
      continue;
    }
    const ent = e.entrance;
    if (!ent || !isPathTile(ent.x, ent.z)) continue;
    anchors.push({ tile: tileKey(ent.x, ent.z), name: def.name });
  }
  if (anchors.length === 0) return null;

  floodFromGate(null);
  const before = new Set<number>();
  for (const a of anchors) if (floodMark[a.tile] === floodStamp) before.add(a.tile);
  if (before.size === 0) return null;

  floodFromGate(blocked);
  for (const a of anchors) {
    if (!before.has(a.tile)) continue;
    if (floodMark[a.tile] !== floodStamp) return a.name;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Placement rules
// ---------------------------------------------------------------------------

interface Verdict {
  ok: boolean;
  reason?: string;
}

const OK: Verdict = { ok: true };

function evaluatePlacement(
  defId: string,
  x: number,
  z: number,
  rotation: number,
  opts: { ignoreCost?: boolean; ignoreLock?: boolean } = {},
): Verdict {
  const def = getDef(defId);
  if (!def) return { ok: false, reason: 'I do not know how to build that.' };

  if (def.category === 'path') return evaluatePath(defId, x, z, opts);

  if (!opts.ignoreLock && !state.unlocked.has(defId)) {
    return { ok: false, reason: `${def.name} has not been invented yet — research it first.` };
  }

  const fp = rotatedFootprint(def.footprint.w, def.footprint.h, rotation);

  if (!inBounds(x, z) || !inBounds(x + fp.w - 1, z + fp.h - 1)) {
    return { ok: false, reason: 'That is outside your park. Try a spot nearer the middle.' };
  }

  for (let j = 0; j < fp.h; j++) {
    for (let i = 0; i < fp.w; i++) {
      const t = tileKey(x + i, z + j);
      const o = state.occupancy[t];
      if (o.kind === 'path') {
        return { ok: false, reason: 'A walkway is in the way. Pick a spot beside it.' };
      }
      if (o.kind !== 'empty') {
        return { ok: false, reason: 'Something is already built here.' };
      }
      if (state.surfaces[t] === S_WATER) {
        return { ok: false, reason: 'That is a methane pool — nothing will stand up in it.' };
      }
    }
  }

  if (footprintRelief(x, z, fp.w, fp.h) > MAX_BUILD_DELTA) {
    return { ok: false, reason: 'The ground is too bumpy here. Flatten it first with the land tool.' };
  }

  if (!opts.ignoreCost && state.economy.cash < def.cost) {
    return {
      ok: false,
      reason: `${def.name} costs ${formatCredits(def.cost)} and you have ${formatCredits(state.economy.cash)}.`,
    };
  }

  return OK;
}

function evaluatePath(
  defId: string,
  x: number,
  z: number,
  opts: { ignoreCost?: boolean; ignoreLock?: boolean } = {},
): Verdict {
  const def = getDef(defId);
  if (!def || def.category !== 'path') {
    return { ok: false, reason: 'That is not a walkway.' };
  }
  if (!opts.ignoreLock && !state.unlocked.has(defId)) {
    return { ok: false, reason: `${def.name} has not been invented yet — research it first.` };
  }
  if (!inBounds(x, z)) {
    return { ok: false, reason: 'That is outside your park.' };
  }
  const t = tileKey(x, z);
  const o = state.occupancy[t];
  if (o.kind === 'path') {
    // Same style: nothing to do (a drag sweeping back over itself). Different
    // style: also nothing to do, so a re-paint never silently costs money.
    return { ok: false, reason: 'There is already a walkway here.' };
  }
  if (o.kind !== 'empty') {
    return { ok: false, reason: 'Something is built here. Knock it down first.' };
  }
  if (state.surfaces[t] === S_WATER) {
    return { ok: false, reason: 'Walkways do not float on methane.' };
  }
  if (footprintRelief(x, z, 1, 1) > MAX_PATH_DELTA) {
    return { ok: false, reason: 'That slope is too steep for a walkway.' };
  }
  if (!opts.ignoreCost && state.economy.cash < def.cost) {
    return {
      ok: false,
      reason: `A walkway tile costs ${formatCredits(def.cost)} and you have ${formatCredits(state.economy.cash)}.`,
    };
  }
  return OK;
}

/**
 * Can `defId` be placed with its north-west corner on tile (x, z)?
 * The reason string is shown to the player verbatim.
 */
export function canPlace(
  defId: string,
  x: number,
  z: number,
  rotation: number,
): { ok: boolean; reason?: string } {
  const v = evaluatePlacement(defId, x, z, rotation);
  return v.ok ? { ok: true } : { ok: false, reason: v.reason };
}

// ---------------------------------------------------------------------------
// Entrance / exit selection
// ---------------------------------------------------------------------------

interface Candidate {
  x: number;
  z: number;
  score: number;
}

/**
 * Pick the tiles guests queue at and step out onto.
 *
 * Every tile orthogonally touching the footprint is scored: an existing
 * walkway wins outright, otherwise the tile closest to one does, with a small
 * pull toward the park gate so a ride in open ground still faces the way the
 * crowd will arrive from. The exit is the best remaining candidate at least
 * two tiles from the entrance, so guests do not spill back into the queue.
 */
function pickAccess(x: number, z: number, w: number, h: number): {
  entrance?: TileCoord;
  exit?: TileCoord;
} {
  const gate = state.entranceTile;
  const cands: Candidate[] = [];

  const consider = (tx: number, tz: number): void => {
    if (!inBounds(tx, tz)) return;
    const o = state.occupancy[tileKey(tx, tz)];
    if (o.kind === 'building' || o.kind === 'scenery' || o.kind === 'track') return;
    const gateDist = Math.abs(tx - gate.x) + Math.abs(tz - gate.z);
    let score: number;
    if (o.kind === 'path') score = 1000 - gateDist * 0.35;
    else score = 400 - distanceToPath(tx, tz) * 40 - gateDist * 0.15;
    cands.push({ x: tx, z: tz, score });
  };

  for (let i = 0; i < w; i++) {
    consider(x + i, z - 1);
    consider(x + i, z + h);
  }
  for (let j = 0; j < h; j++) {
    consider(x - 1, z + j);
    consider(x + w, z + j);
  }

  if (cands.length === 0) return {};
  cands.sort((a, b) => b.score - a.score);

  const entrance = { x: cands[0].x, z: cands[0].z };
  let exit: TileCoord | undefined;
  for (let i = 1; i < cands.length; i++) {
    const c = cands[i];
    if (Math.max(Math.abs(c.x - entrance.x), Math.abs(c.z - entrance.z)) >= 2) {
      exit = { x: c.x, z: c.z };
      break;
    }
  }
  if (!exit && cands.length > 1) exit = { x: cands[1].x, z: cands[1].z };
  if (!exit) exit = { ...entrance };
  return { entrance, exit };
}

// ---------------------------------------------------------------------------
// Placement
// ---------------------------------------------------------------------------

/**
 * Build `defId` with its north-west corner on tile (x, z).
 * `opts.free` skips the charge and the research lock — that is the scenario
 * seeder's door, not the player's.
 */
export function placeEntity(
  defId: string,
  x: number,
  z: number,
  rotation: number,
  opts: { free?: boolean } = {},
): PlaceResult {
  const def = getDef(defId);
  if (!def) return { ok: false, entityId: -1, reason: 'I do not know how to build that.' };
  if (def.category === 'path') {
    // Walkways are not entities, but callers should not have to know that.
    const verdict = evaluatePath(defId, x, z, { ignoreCost: opts.free, ignoreLock: opts.free });
    if (!verdict.ok) return { ok: false, entityId: -1, reason: verdict.reason };
    placePath(defId, x, z, opts);
    return { ok: true, entityId: -1 };
  }

  const rot = normaliseRotation(rotation);
  const verdict = evaluatePlacement(defId, x, z, rot, {
    ignoreCost: opts.free,
    ignoreLock: opts.free,
  });
  if (!verdict.ok) return { ok: false, entityId: -1, reason: verdict.reason };

  const fp = rotatedFootprint(def.footprint.w, def.footprint.h, rot);
  const id = state.nextEntityId++;
  const kind = occupantKindFor(def);
  const tiles = claimTiles(id, kind, x, z, fp.w, fp.h);

  const nw = tileToWorld(x, z);
  const wx = nw.x + (fp.w - 1) * TILE_SIZE * 0.5;
  const wz = nw.z + (fp.h - 1) * TILE_SIZE * 0.5;
  const wy = footprintGround(x, z, fp.w, fp.h);

  const priced = isRide(def) || isShop(def);
  // Rides get their construction countdown from the ride system; shops keep
  // theirs here. A seeded or loaded park (elapsed 0) opens immediately, so the
  // world is alive the moment it is looked at.
  const fresh = state.clock.elapsed > 0.5;
  const status: PlacedEntity['status'] =
    !fresh || def.category === 'scenery' ? 'operating' : 'construction';

  const entity: PlacedEntity = {
    id,
    defId,
    category: def.category,
    origin: { x, z },
    rotation: rot,
    world: { x: wx, y: wy, z: wz },
    status,
    price: priced ? def.defaultPrice : 0,
    stats: {
      totalRiders: 0,
      revenue: 0,
      // Not zero: a brand-new ride is *unknown*, not unpopular, and a zero here
      // reads to the crowd sim as "nobody wants this" before anyone has tried it.
      popularity: 0.5,
    },
    tiles,
  };

  if (def.category === 'ride') {
    const access = pickAccess(x, z, fp.w, fp.h);
    entity.entrance = access.entrance;
    entity.exit = access.exit;
    entity.queue = [];
    entity.riders = [];
    entity.phase = 'idle';
    entity.cycleTimer = 0;
  } else if (def.category === 'shop' || def.category === 'facility') {
    const access = pickAccess(x, z, fp.w, fp.h);
    entity.entrance = access.entrance;
  }

  state.entities.set(id, entity);

  if (status === 'construction' && def.category !== 'ride') {
    building.set(id, SHOP_BUILD_SECONDS);
  }

  if (!opts.free && def.cost > 0) {
    bus.emit('economy:transaction', { label: `Built ${def.name}`, amount: -def.cost });
  }

  bus.emit('build:placed', { entityId: id, defId });
  return { ok: true, entityId: id };
}

/** Take something down. Refunds half its capital cost. */
export function removeEntity(entityId: number): boolean {
  const e = state.entities.get(entityId);
  if (!e) return false;
  const def = getDef(e.defId);

  releaseTiles(entityId, e.tiles);
  state.entities.delete(entityId);
  building.delete(entityId);

  let refund = 0;
  if (def && def.cost > 0) {
    refund = Math.round(def.cost * REFUND_FRACTION);
    // "Demolished" and "refund" are both load-bearing: the first routes this to
    // the construction line, the second makes the ledger credit it back.
    bus.emit('economy:transaction', {
      label: `Demolished ${def.name} — refund`,
      amount: refund,
    });
    pushUndo({
      kind: 'entity',
      defId: e.defId,
      x: e.origin.x,
      z: e.origin.z,
      rotation: e.rotation,
      price: e.price,
      refund,
    });
  }

  if (state.selection.entityId === entityId) {
    state.selection.entityId = -1;
    bus.emit('select:none', {});
  }

  bus.emit('build:removed', { entityId });
  if (def) {
    toast(`${def.name} taken down — ${formatCredits(refund)} back. Press Z to undo.`, 'info');
  }
  return true;
}

// ---------------------------------------------------------------------------
// Walkways
// ---------------------------------------------------------------------------

/** Lay one walkway tile. Cheap enough to call once per tile of a drag. */
export function placePath(defId: string, x: number, z: number, opts: { free?: boolean } = {}): boolean {
  const verdict = evaluatePath(defId, x, z, { ignoreCost: opts.free, ignoreLock: opts.free });
  if (!verdict.ok) {
    hoverReason = verdict.reason ?? '';
    return false;
  }
  const def = getDef(defId);
  if (!def) return false;

  const t = tileKey(x, z);
  state.occupancy[t] = { kind: 'path', pathId: pathStyleIndex(defId) };
  refreshMaskAround(x, z);

  if (!opts.free && def.cost > 0) {
    bus.emit('economy:transaction', { label: `Built ${def.name}`, amount: -def.cost });
  }
  bus.emit('build:placed', { entityId: -1, defId });
  return true;
}

/** Lift one walkway tile, refunding half. Refuses to strand a ride. */
export function removePath(x: number, z: number): boolean {
  if (!inBounds(x, z)) return false;
  const t = tileKey(x, z);
  const o = state.occupancy[t];
  if (o.kind !== 'path') return false;

  const blocked = new Set<number>([t]);
  const stranded = strandedBy(blocked);
  if (stranded) {
    nag(`That walkway is the only way to ${stranded}. Build another route first.`);
    return false;
  }

  const defId = PATH_STYLE_IDS[o.pathId] ?? PATH_STYLE_IDS[0];
  const def = getDef(defId);

  state.occupancy[t] = { kind: 'empty' };
  state.pathMask[t] = 0;
  refreshMaskAround(x, z);

  const refund = def && def.cost > 0 ? Math.round(def.cost * REFUND_FRACTION) : 0;
  if (refund > 0) {
    bus.emit('economy:transaction', {
      label: `Demolished ${def?.name ?? 'walkway'} — refund`,
      amount: refund,
    });
  }

  // A drag collects into one undo record so a swept-away run comes back whole.
  if (dragErased && dragErased.defId === defId) {
    dragErased.tiles.push(t);
    dragErased.refund += refund;
  } else {
    const rec: UndoPath = { kind: 'path', defId, tiles: [t], refund };
    dragErased = dragMode === 'erase' ? rec : null;
    pushUndo(rec);
  }

  bus.emit('build:removed', { entityId: -1 });
  return true;
}

// ---------------------------------------------------------------------------
// Hover — read by the entity renderer to draw its ghost
// ---------------------------------------------------------------------------

/** Tile under the pointer (the footprint's north-west corner while placing). */
export function hoverTile(): { x: number; z: number } | null {
  if (state.tool.kind === 'place') return hoverOrigin ? { ...hoverOrigin } : null;
  return hoverCell ? { ...hoverCell } : null;
}

/** Would the current tool succeed at the hovered tile? */
export function hoverValid(): boolean {
  return hoverOk;
}

/** Why the hover is invalid, for a UI that wants to show it. */
export function hoverMessage(): string {
  return hoverReason;
}

/** Terrain brush radius, in grid vertices. */
export function brushSize(): number {
  return brushRadius;
}

// ---------------------------------------------------------------------------
// Pointer -> world
// ---------------------------------------------------------------------------

const _origin = new THREE.Vector3();
const _dir = new THREE.Vector3();

/**
 * March the pointer ray against the height field.
 *
 * Sphere-tracing rather than a mesh raycast: it needs no scene graph, costs a
 * couple of dozen `terrainHeightAt` samples, and cannot be broken by another
 * system reordering its meshes. Steps shrink as the ray nears the ground, then
 * a short bisection lands it inside a centimetre.
 */
function raycastGround(ctx: GameContext, out: THREE.Vector3): boolean {
  ctx.camera.updateMatrixWorld();
  const ray = syncRaycaster(ctx.camera).ray;
  _origin.copy(ray.origin);
  _dir.copy(ray.direction);

  if (_dir.y > -0.005) return false; // looking at or above the horizon
  const startAbove = _origin.y - terrainHeightAt(_origin.x, _origin.z);
  if (startAbove <= 0) return false; // camera underground; nothing sane to hit

  const limit = Math.min(2400, (startAbove + HEIGHT_LIMIT) / -_dir.y);

  let t = 0;
  let prev = startAbove;
  // `terrainHeightAt` clamps outside the grid, so a ray that starts beyond the
  // edge still marches over a sensible surface and lands somewhere; whether the
  // landing is actually on the park is `inBounds`' business, not the march's.
  for (let i = 0; i < 220 && t < limit; i++) {
    const step = clamp(prev * 0.7, 0.6, 18);
    t += step;
    const px = _origin.x + _dir.x * t;
    const pz = _origin.z + _dir.z * t;
    const py = _origin.y + _dir.y * t;
    const diff = py - terrainHeightAt(px, pz);
    if (diff <= 0) {
      let lo = t - step;
      let hi = t;
      for (let k = 0; k < 14; k++) {
        const m = (lo + hi) * 0.5;
        const mx = _origin.x + _dir.x * m;
        const mz = _origin.z + _dir.z * m;
        const my = _origin.y + _dir.y * m;
        if (my - terrainHeightAt(mx, mz) > 0) lo = m;
        else hi = m;
      }
      out.set(_origin.x + _dir.x * hi, _origin.y + _dir.y * hi, _origin.z + _dir.z * hi);
      hoverDistance = hi;
      return true;
    }
    prev = diff;
  }
  return false;
}

function worldToTileCoord(wx: number, wz: number): TileCoord {
  return {
    x: Math.floor(wx / TILE_SIZE + GRID_W / 2),
    z: Math.floor(wz / TILE_SIZE + GRID_H / 2),
  };
}

// ---------------------------------------------------------------------------
// Terrain sculpting
// ---------------------------------------------------------------------------

/** True if any tile the brush touches carries something that must not move. */
function brushBlocked(vx: number, vz: number, r: number): boolean {
  const x0 = Math.max(0, vx - r - 1);
  const z0 = Math.max(0, vz - r - 1);
  const x1 = Math.min(GRID_W - 1, vx + r);
  const z1 = Math.min(GRID_H - 1, vz + r);
  for (let z = z0; z <= z1; z++) {
    for (let x = x0; x <= x1; x++) {
      const k = state.occupancy[tileKey(x, z)].kind;
      if (k === 'building' || k === 'scenery' || k === 'track') return true;
    }
  }
  return false;
}

function applyTerrain(op: 'raise' | 'lower' | 'level' | 'paint', surface: SurfaceKind | undefined): void {
  if (!hoverCell) return;
  const vx = Math.round(hoverPoint.x / TILE_SIZE + GRID_W / 2);
  const vz = Math.round(hoverPoint.z / TILE_SIZE + GRID_H / 2);
  const r = brushRadius;

  if (brushBlocked(vx, vz, op === 'paint' ? r - 1 : r)) {
    nag('There is something built on that ground. Move it before you reshape the land.');
    return;
  }

  const tx0 = Math.max(0, vx - r - 1);
  const tz0 = Math.max(0, vz - r - 1);
  const tx1 = Math.min(GRID_W - 1, vx + r);
  const tz1 = Math.min(GRID_H - 1, vz + r);

  if (op === 'paint') {
    const idx = surfaceIndex(surface ?? 'plaza');
    let painted = false;
    for (let z = Math.max(0, vz - r); z <= Math.min(GRID_H - 1, vz + r - 1); z++) {
      for (let x = Math.max(0, vx - r); x <= Math.min(GRID_W - 1, vx + r - 1); x++) {
        const d = Math.hypot(x + 0.5 - vx, z + 0.5 - vz);
        if (d > r) continue;
        const t = tileKey(x, z);
        if (state.surfaces[t] === idx) continue;
        state.surfaces[t] = idx;
        painted = true;
      }
    }
    if (!painted) return;
    markTerrainDirty(tx0, tz0, tx1, tz1);
    bus.emit('economy:transaction', { label: 'Landscaping', amount: -BRUSH_COST });
    return;
  }

  if (op === 'level' && !levelValid) {
    levelTarget = terrainHeightAt(hoverPoint.x, hoverPoint.z);
    levelValid = true;
  }

  let moved = false;
  for (let iz = Math.max(0, vz - r); iz <= Math.min(GRID_H, vz + r); iz++) {
    for (let ix = Math.max(0, vx - r); ix <= Math.min(GRID_W, vx + r); ix++) {
      const d = Math.hypot(ix - vx, iz - vz) / r;
      if (d > 1) continue;
      // Cosine falloff: a brush with a hard rim leaves a visible crater lip.
      const w = 0.5 + 0.5 * Math.cos(Math.min(1, d) * Math.PI);
      const k = vertKey(ix, iz);
      const before = state.heights[k];
      let after = before;
      if (op === 'raise') after = before + BRUSH_STRENGTH * w;
      else if (op === 'lower') after = before - BRUSH_STRENGTH * w;
      else after = before + (levelTarget - before) * Math.min(1, w * 0.55);
      after = clamp(after, -HEIGHT_LIMIT, HEIGHT_LIMIT);
      if (Math.abs(after - before) > 1e-5) {
        state.heights[k] = after;
        moved = true;
      }
    }
  }
  if (!moved) return;

  markTerrainDirty(tx0, tz0, tx1, tz1);
  bus.emit('economy:transaction', { label: 'Landscaping', amount: -BRUSH_COST });
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

const _gp = new THREE.Vector3();

/** Nearest guest under the pointer ray, or -1. */
function pickGuest(maxT: number): number {
  const o = _origin;
  const d = _dir;
  let best = -1;
  let bestT = maxT;
  for (const g of state.guests.values()) {
    _gp.set(g.pos.x - o.x, g.pos.y + 0.85 - o.y, g.pos.z - o.z);
    const t = _gp.dot(d);
    if (t <= 0.5 || t >= bestT) continue;
    const cx = _gp.x - d.x * t;
    const cy = _gp.y - d.y * t;
    const cz = _gp.z - d.z * t;
    // Generous radius: a 1.7 m guest at 60 m is a few pixels, and a child
    // clicking one should not have to be surgical about it.
    const r = 0.75 + t * 0.008;
    if (cx * cx + cy * cy + cz * cz > r * r) continue;
    bestT = t;
    best = g.id;
  }
  return best;
}

function inspectAt(cell: TileCoord): void {
  const guestId = pickGuest(hoverDistance + 1.5);
  if (guestId >= 0) {
    state.selection.guestId = guestId;
    state.selection.entityId = -1;
    bus.emit('select:guest', { guestId });
    return;
  }
  const o = state.occupancy[tileKey(cell.x, cell.z)];
  if (o.kind === 'building' || o.kind === 'scenery' || o.kind === 'track') {
    state.selection.entityId = o.entityId;
    state.selection.guestId = -1;
    bus.emit('select:entity', { entityId: o.entityId });
    return;
  }
  state.selection.entityId = -1;
  state.selection.guestId = -1;
  bus.emit('select:none', {});
}

// ---------------------------------------------------------------------------
// Undo
// ---------------------------------------------------------------------------

function undoLast(): void {
  const rec = undoStack.pop();
  if (!rec) {
    toast('Nothing to undo.', 'info');
    return;
  }
  if (rec.kind === 'entity') {
    const res = placeEntity(rec.defId, rec.x, rec.z, rec.rotation, { free: true });
    if (!res.ok) {
      toast(res.reason ?? 'That spot is not free any more.', 'warn');
      return;
    }
    const e = state.entities.get(res.entityId);
    if (e) e.price = rec.price;
    if (rec.refund > 0) {
      bus.emit('economy:transaction', { label: 'Rebuilt (undo)', amount: -rec.refund });
    }
    toast(`${getDef(rec.defId)?.name ?? 'Building'} put back.`, 'good');
    return;
  }
  let restored = 0;
  for (const t of rec.tiles) {
    if (placePath(rec.defId, t % GRID_W, (t / GRID_W) | 0, { free: true })) restored += 1;
  }
  if (restored > 0 && rec.refund > 0) {
    bus.emit('economy:transaction', { label: 'Rebuilt walkway (undo)', amount: -rec.refund });
  }
  toast(restored > 0 ? 'Walkway put back.' : 'That walkway cannot come back — something is there.', restored > 0 ? 'good' : 'warn');
}

// ---------------------------------------------------------------------------
// Drag helpers
// ---------------------------------------------------------------------------

/**
 * Walk an L from `from` to `to`, applying `fn` to every tile on the way.
 * A drag samples once per frame, so a fast sweep skips tiles; filling the gap
 * is the difference between a walkway and a dotted line.
 */
function walkLine(from: number, to: number, fn: (x: number, z: number) => void): void {
  let x = from % GRID_W;
  let z = (from / GRID_W) | 0;
  const tx = to % GRID_W;
  const tz = (to / GRID_W) | 0;
  let guard = 0;
  while ((x !== tx || z !== tz) && guard++ < GRID_W + GRID_H) {
    if (x !== tx) x += Math.sign(tx - x);
    else z += Math.sign(tz - z);
    fn(x, z);
  }
}

// ---------------------------------------------------------------------------
// Hover marker — the "you are here" ring the ghost does not cover
// ---------------------------------------------------------------------------

function makeSquareOutline(half: number, thick: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const idx: number[] = [];
  const bar = (cx: number, cz: number, hx: number, hz: number): void => {
    const b = pos.length / 3;
    pos.push(cx - hx, 0, cz - hz, cx + hx, 0, cz - hz, cx + hx, 0, cz + hz, cx - hx, 0, cz + hz);
    idx.push(b, b + 2, b + 1, b, b + 3, b + 2);
  };
  bar(0, -half + thick, half, thick);
  bar(0, half - thick, half, thick);
  bar(-half + thick, 0, thick, half - thick * 2);
  bar(half - thick, 0, thick, half - thick * 2);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}

// ---------------------------------------------------------------------------
// Scenario seeder
// ---------------------------------------------------------------------------

interface SeedProp {
  id: string;
  x: number;
  z: number;
  r?: number;
}

/** Gate column of the promenade. Tile 48 sits on the terrain's flat corridor. */
const MID_W = 47;
const MID_E = 48;

/**
 * The opening park: a lit promenade from the gate, a fountain roundabout, a
 * cross avenue and enough attractions that the first frame a player sees is a
 * working fairground rather than an empty crater.
 *
 * Everything here is placed `free`, and every id it uses is added to
 * `state.unlocked` so the player can extend what they can already see.
 */
export function seedStarterPark(): void {
  const s = state;
  if (s.entities.size > 0) return;
  for (let i = 0; i < s.occupancy.length; i++) {
    if (s.occupancy[i].kind === 'path') return;
  }

  const unlock = (id: string): void => {
    s.unlocked.add(id);
  };

  const layRect = (x0: number, z0: number, x1: number, z1: number, defId: string): void => {
    unlock(defId);
    for (let z = z0; z <= z1; z++) {
      for (let x = x0; x <= x1; x++) placePath(defId, x, z, { free: true });
    }
  };

  const GLOW = 'path-glowstone';
  const PLAS = 'path-plasteel';

  // Gate approach and the promenade north, two tiles wide.
  layRect(MID_W, 74, MID_E, GRID_H - 2, GLOW);
  layRect(MID_W, 30, MID_E, 61, GLOW);

  // The plaza, with a 3x3 hole kept clear for the fountain roundabout — the
  // promenade splits around it, which is what makes the square read as a
  // destination rather than a wide bit of corridor.
  unlock(GLOW);
  for (let z = 62; z <= 73; z++) {
    for (let x = 41; x <= 54; x++) {
      if (x >= 47 && x <= 49 && z >= 66 && z <= 68) continue;
      placePath(GLOW, x, z, { free: true });
    }
  }

  // Cross avenue and two short spurs out to the far attractions.
  layRect(33, 48, 62, 49, PLAS);
  layRect(41, 36, 42, 47, PLAS);
  layRect(53, 36, 54, 47, PLAS);

  // Every attraction below is positioned so at least one footprint edge butts
  // straight onto walkway — that is what lets `pickAccess` give it a real
  // queue tile instead of stranding it a few metres off the network.
  //
  // The list is deliberately short. Each ride model is worth tens of draw
  // calls, and the whole-game budget is 400 with the crowd and the HUD still
  // to pay for; six attractions with three height tiers reads as a park, and
  // twelve reads as a slideshow.
  const props: SeedProp[] = [
    // --- attractions: one per height tier, plus the headline coaster -------
    { id: 'ride-rocketpups', x: 49, z: 55 },
    { id: 'ride-lunarcarousel', x: 43, z: 55 },
    { id: 'ride-observatory', x: 49, z: 41, r: 1 },
    { id: 'coaster-cometchaser', x: 36, z: 40 },

    // --- shops along the gate approach ------------------------------------
    { id: 'shop-ionfizz', x: 45, z: 88 },
    { id: 'shop-burger', x: 49, z: 88 },
    { id: 'fac-recycler', x: 45, z: 82, r: 1 },
    { id: 'shop-noodles', x: 45, z: 77 },

    // --- shops and facilities around the plaza -----------------------------
    { id: 'shop-bazaar', x: 38, z: 66 },
    { id: 'fac-medbay', x: 39, z: 70 },

    // --- scenery: the plaza dressing ---------------------------------------
    { id: 'sce-fountain', x: 47, z: 66 },
    { id: 'sce-crystal', x: 39, z: 72 },
    { id: 'sce-crystal', x: 55, z: 72 },
    { id: 'sce-crystal', x: 39, z: 60 },
    { id: 'sce-crystal', x: 55, z: 60 },
  ];

  // Lamps, benches and bins down both sides of the midway — the things that
  // turn a corridor into a promenade once the sun goes down. These are all
  // instanced per definition, so a hundred lamps cost what one lamp costs;
  // it is the *variety* of definitions that is expensive, not the count.
  // Wherever a stall or a ride already stands the placement simply fails and
  // the dressing skips that bay.
  for (let z = 30; z <= 93; z += 4) {
    props.push({ id: 'sce-lamp', x: MID_W - 1, z });
    props.push({ id: 'sce-lamp', x: MID_E + 1, z });
  }
  for (let z = 32; z <= 92; z += 8) {
    props.push({ id: 'sce-bench', x: MID_W - 1, z: z + 1 });
    props.push({ id: 'sce-bin', x: MID_E + 1, z: z + 1 });
  }
  for (let z = 34; z <= 88; z += 14) {
    props.push({ id: 'sce-banner', x: MID_W - 1, z: z + 2 });
    props.push({ id: 'sce-banner', x: MID_E + 1, z: z + 2 });
  }
  // Avenue dressing.
  for (let x = 34; x <= 62; x += 6) {
    props.push({ id: 'sce-lamp', x, z: 47 });
    props.push({ id: 'sce-lamp', x, z: 50 });
  }
  props.push({ id: 'sce-planter', x: 45, z: 65 });
  props.push({ id: 'sce-planter', x: 51, z: 69 });
  props.push({ id: 'sce-planter', x: 45, z: 69 });
  props.push({ id: 'sce-planter', x: 51, z: 65 });

  let placed = 0;
  for (const p of props) {
    unlock(p.id);
    // Failures are expected and fine: the list is deliberately dense and the
    // placement rules decide what actually fits.
    if (placeEntity(p.id, p.x, p.z, p.r ?? 0, { free: true }).ok) placed += 1;
  }

  console.info(`[build] seeded starter park: ${placed} structures`);
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export class BuildSystem implements System {
  readonly name = 'build';

  private group = new THREE.Group();
  private squareMarker: THREE.Mesh | null = null;
  private ringMarker: THREE.Mesh | null = null;
  private markerGeos: THREE.BufferGeometry[] = [];
  private markerMat: THREE.MeshBasicMaterial | null = null;
  private unsub: Array<() => void> = [];

  init(ctx: GameContext): void {
    this.group.name = 'build';
    ctx.world.add(this.group);

    const mat = new THREE.MeshBasicMaterial({
      color: 0x4ff0c1,
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
      depthTest: false,
      blending: THREE.AdditiveBlending,
      toneMapped: true,
      side: THREE.DoubleSide,
    });
    mat.name = 'build.marker';
    this.markerMat = mat;

    const sq = makeSquareOutline(TILE_SIZE * 0.5, 0.14);
    const ring = new THREE.RingGeometry(0.88, 1.0, 44);
    ring.rotateX(-Math.PI / 2);
    this.markerGeos.push(sq, ring);

    this.squareMarker = new THREE.Mesh(sq, mat);
    this.squareMarker.name = 'build.marker.tile';
    this.squareMarker.frustumCulled = false;
    this.squareMarker.renderOrder = 5;
    this.squareMarker.visible = false;

    this.ringMarker = new THREE.Mesh(ring, mat);
    this.ringMarker.name = 'build.marker.brush';
    this.ringMarker.frustumCulled = false;
    this.ringMarker.renderOrder = 5;
    this.ringMarker.visible = false;

    this.group.add(this.squareMarker, this.ringMarker);

    this.unsub.push(
      bus.on('tool:changed', (tool: ToolMode) => {
        state.tool = tool;
        this.endDrag();
        levelValid = false;
        hoverReason = '';
      }),
      bus.on('state:reloaded', () => {
        building.clear();
        undoStack.length = 0;
        this.endDrag();
        hoverCell = null;
        hoverOrigin = null;
        hoverOk = false;
        // A save written mid-build must not leave a stall behind scaffold
        // forever — the ride system does the same for rides.
        for (const e of state.entities.values()) {
          if (e.category !== 'ride' && e.status === 'construction') e.status = 'operating';
        }
      }),
    );

    seedStarterPark();
  }

  // -- simulation ----------------------------------------------------------

  tick(dt: number, _ctx: GameContext): void {
    if (building.size === 0) return;
    for (const [id, left] of building) {
      const e = state.entities.get(id);
      if (!e) {
        building.delete(id);
        continue;
      }
      const rest = left - dt;
      if (rest > 0) {
        building.set(id, rest);
        continue;
      }
      building.delete(id);
      e.status = 'operating';
      const def = getDef(e.defId);
      if (def) toast(`${def.name} is open for business.`, 'good', e.world);
    }
  }

  // -- per frame -----------------------------------------------------------

  update(dt: number, ctx: GameContext): void {
    nagClock += dt;
    this.updateHover(ctx);
    this.handleInput(dt);
    this.updateMarker();
  }

  private updateHover(ctx: GameContext): void {
    if (isPointerOverUI()) {
      hoverCell = null;
      hoverOrigin = null;
      hoverOk = false;
      this.endDrag();
      return;
    }

    if (!raycastGround(ctx, hoverPoint)) {
      hoverCell = null;
      hoverOrigin = null;
      hoverOk = false;
      hoverDistance = Infinity;
      return;
    }

    const cell = worldToTileCoord(hoverPoint.x, hoverPoint.z);
    if (!inBounds(cell.x, cell.z)) {
      hoverCell = null;
      hoverOrigin = null;
      hoverOk = false;
      return;
    }
    hoverCell = cell;

    const tool = state.tool;
    if (tool.kind === 'place') {
      const def = getDef(tool.defId);
      if (!def) {
        hoverOrigin = cell;
        hoverOk = false;
        hoverReason = 'I do not know how to build that.';
        return;
      }
      // Centre the footprint on the cursor: a 5x5 ride anchored at its corner
      // feels like it is dragging behind the pointer.
      const fp = rotatedFootprint(def.footprint.w, def.footprint.h, tool.rotation);
      const ox = cell.x - ((fp.w - 1) >> 1);
      const oz = cell.z - ((fp.h - 1) >> 1);
      hoverOrigin = { x: ox, z: oz };
      const v = evaluatePlacement(tool.defId, ox, oz, tool.rotation);
      hoverOk = v.ok;
      hoverReason = v.reason ?? '';
      return;
    }

    hoverOrigin = cell;
    if (tool.kind === 'path') {
      const v = evaluatePath(tool.defId, cell.x, cell.z);
      hoverOk = v.ok;
      hoverReason = v.reason ?? '';
    } else if (tool.kind === 'demolish') {
      const o = state.occupancy[tileKey(cell.x, cell.z)];
      hoverOk = o.kind !== 'empty';
      hoverReason = hoverOk ? '' : 'There is nothing here to take down.';
    } else if (tool.kind === 'terrain') {
      const vx = Math.round(hoverPoint.x / TILE_SIZE + GRID_W / 2);
      const vz = Math.round(hoverPoint.z / TILE_SIZE + GRID_H / 2);
      hoverOk = !brushBlocked(vx, vz, tool.op === 'paint' ? brushRadius - 1 : brushRadius);
      hoverReason = hoverOk ? '' : 'Something is built on that ground.';
    } else {
      hoverOk = true;
      hoverReason = '';
    }
  }

  private handleInput(dt: number): void {
    if (consumeKeyPress('KeyZ')) undoLast();
    if (consumeKeyPress('BracketLeft')) brushRadius = Math.max(BRUSH_MIN, brushRadius - 1);
    if (consumeKeyPress('BracketRight')) brushRadius = Math.min(BRUSH_MAX, brushRadius + 1);

    const tool = state.tool;
    const cell = hoverCell;
    if (!cell) {
      this.endDrag();
      return;
    }

    switch (tool.kind) {
      case 'path':
        this.handlePathTool(tool.defId, cell);
        break;
      case 'place': {
        if (!consumeClick()) break;
        const origin = hoverOrigin ?? cell;
        const res = placeEntity(tool.defId, origin.x, origin.z, tool.rotation);
        if (!res.ok) nag(res.reason ?? 'That will not fit there.');
        break;
      }
      case 'demolish':
        this.handleDemolishTool(cell);
        break;
      case 'terrain':
        this.handleTerrainTool(dt, tool.op, tool.surface);
        break;
      case 'inspect':
        if (consumeClick()) inspectAt(cell);
        break;
      default:
        break;
    }

    // Right-click drops any build tool back to the inspect cursor. A *click*
    // is safe to claim: the camera rig only orbits on a right-*drag*, and the
    // input layer never reports a drag as a click.
    if (tool.kind !== 'inspect' && consumeSecondaryClick()) {
      bus.emit('tool:changed', { kind: 'inspect' });
    }
  }

  /**
   * Left button lays walkway, and holding it draws a run. The camera rig hands
   * left-drag over to whichever build tool is active, so the drag is ours.
   */
  private handlePathTool(defId: string, cell: TileCoord): void {
    const t = tileKey(cell.x, cell.z);

    if (!pointerDown(0)) {
      this.endDrag();
      // A press-and-release that never moved still lands one tile.
      if (consumeClick()) {
        if (!placePath(defId, cell.x, cell.z) && hoverReason) nag(hoverReason);
      }
      return;
    }

    if (dragMode !== 'lay') {
      this.endDrag();
      dragMode = 'lay';
    }
    if (dragLast === t) return;
    if (dragLast < 0) placePath(defId, cell.x, cell.z);
    else walkLine(dragLast, t, (x, z) => placePath(defId, x, z));
    dragLast = t;
    // The click that opened this drag has already done its work.
    consumeClick();
  }

  /**
   * Click takes one thing down. Dragging sweeps a *walkway* away, but never a
   * building — a child sweeping the cursor across the park should not lose
   * their coaster to a wobble of the hand.
   */
  private handleDemolishTool(cell: TileCoord): void {
    const t = tileKey(cell.x, cell.z);

    if (!pointerDown(0)) {
      this.endDrag();
      if (consumeClick()) this.demolishAt(cell);
      return;
    }

    if (dragMode !== 'erase') {
      this.endDrag();
      dragMode = 'erase';
    }
    if (dragLast === t) return;
    if (dragLast >= 0) {
      walkLine(dragLast, t, (x, z) => {
        if (state.occupancy[tileKey(x, z)].kind === 'path') removePath(x, z);
      });
      // Only a real drag consumes the click; a stationary press still resolves
      // as a click on release and takes the building under it down.
      consumeClick();
    }
    dragLast = t;
  }

  private handleTerrainTool(
    dt: number,
    op: 'raise' | 'lower' | 'level' | 'paint',
    surface: SurfaceKind | undefined,
  ): void {
    if (!pointerDown(0)) {
      brushTimer = 0;
      levelValid = false;
      consumeClick();
      return;
    }
    brushTimer -= dt;
    if (brushTimer > 0) return;
    brushTimer = BRUSH_INTERVAL;
    applyTerrain(op, surface);
    consumeClick();
  }

  private demolishAt(cell: TileCoord): void {
    const o = state.occupancy[tileKey(cell.x, cell.z)];
    if (o.kind === 'path') {
      removePath(cell.x, cell.z);
      return;
    }
    if (o.kind === 'building' || o.kind === 'scenery' || o.kind === 'track') {
      removeEntity(o.entityId);
      return;
    }
    nag('There is nothing here to take down.', 'info');
  }

  private endDrag(): void {
    dragMode = 'none';
    dragLast = -1;
    dragErased = null;
  }

  private updateMarker(): void {
    const sq = this.squareMarker;
    const ring = this.ringMarker;
    const mat = this.markerMat;
    if (!sq || !ring || !mat) return;

    const tool = state.tool;
    const wants =
      hoverCell !== null &&
      (tool.kind === 'path' || tool.kind === 'demolish' || tool.kind === 'terrain');
    if (!wants) {
      sq.visible = false;
      ring.visible = false;
      return;
    }

    mat.color.setHex(hoverOk ? 0x4ff0c1 : 0xff3b57, THREE.SRGBColorSpace);

    if (tool.kind === 'terrain') {
      sq.visible = false;
      ring.visible = true;
      const r = brushRadius * TILE_SIZE;
      ring.scale.set(r, 1, r);
      ring.position.set(
        hoverPoint.x,
        terrainHeightAt(hoverPoint.x, hoverPoint.z) + 0.2,
        hoverPoint.z,
      );
      return;
    }

    ring.visible = false;
    sq.visible = true;
    const cell = hoverCell as TileCoord;
    const w = tileToWorld(cell.x, cell.z);
    sq.position.set(w.x, terrainHeightAt(w.x, w.z) + 0.22, w.z);
  }

  dispose(): void {
    for (const off of this.unsub) off();
    this.unsub.length = 0;
    this.squareMarker?.removeFromParent();
    this.ringMarker?.removeFromParent();
    this.squareMarker = null;
    this.ringMarker = null;
    for (const g of this.markerGeos) g.dispose();
    this.markerGeos.length = 0;
    this.markerMat?.dispose();
    this.markerMat = null;
    this.group.removeFromParent();
    building.clear();
    undoStack.length = 0;
    hoverCell = null;
    hoverOrigin = null;
    hoverOk = false;
    dragMode = 'none';
    dragLast = -1;
    dragErased = null;
  }
}
