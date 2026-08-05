/**
 * Luna Prime — the walkway network.
 *
 * The park's paths are a *built* structure, not a texture painted on the
 * ground: every tile is a graded deck with a real thickness, a chamfered rim,
 * kerbs along its open edges, and steel gantries underneath wherever the deck
 * bridges a dip in the regolith. Four styles (plasteel, glowstone, gantry,
 * queue railing) share one geometry pipeline and differ in surface treatment.
 *
 * Draw calls: **four** for the entire network, whatever its size —
 *
 *   deck    merged mesh, plaza PBR pack, vertex-coloured
 *   metal   merged mesh, structural PBR pack, vertex-coloured
 *   glow    merged mesh, emissive crystal inlay (glowstone only)
 *   litter  one InstancedMesh with per-instance colour
 *
 * Rebuild strategy
 * ----------------
 * Geometry is cached per tile as typed arrays. A change (build event, terrain
 * edit, or the 3 Hz reconciliation scan) marks only the affected tiles dirty;
 * those tiles re-emit, and the family buffers are re-assembled with typed-array
 * copies — a memcpy, not a re-tessellation. Assembly happens at most once per
 * frame, in `update()`, so a click-drag of fifty path tiles costs one rebuild.
 *
 * Deck height
 * -----------
 * A walkway is graded, so the deck is not glued to the terrain. Path grid
 * vertices are seeded with the terrain height, Laplacian-smoothed across the
 * network, then clamped so the deck never sinks below the ground it crosses.
 * Crests stay flush; dips get bridged, and the bridge grows pillars.
 */
import * as THREE from 'three';

import { bus } from '@/core/events';
import { hash2 } from '@/core/rng';
import { getVertHeight, state } from '@/core/store';
import type { GameContext, System } from '@/core/system';
import { GRID_H, GRID_W, TILE_SIZE, tileKey } from '@/core/types';

import { getMaterial } from '@/assets/Materials';
import { pathDefs } from '@/build/Catalog';
import { sunAboveHorizon } from '@/world/Sky';
import { terrainHeightAt } from '@/world/Terrain';

// ---------------------------------------------------------------------------
// Constants — all metres, all authored against a 1.7 m guest
// ---------------------------------------------------------------------------

const TILE = TILE_SIZE;
const VW = GRID_W + 1;
const NVERT = VW * (GRID_H + 1);
const NTILE = GRID_W * GRID_H;

/** Deck surface sits this far proud of the graded height. */
const DECK_OFFSET = 0.06;
/** Slab thickness — what you see in the fascia along an open edge. */
const DECK_THICK = 0.24;
/** Width of the rim band that carries the kerb / chamfer. */
const EDGE_BAND = 0.26;
/**
 * Chamfer at the *outer* rim of the walkway, where the kerb lands.
 *
 * It used to run along every tile boundary as a "seam". That is a concave
 * crease every 4 m, and SSAO obligingly drew a dark line down each one — the
 * plaza came out looking like graph paper, with the grid visible from the far
 * side of the park. Panel seams are the texture's job; geometry only breaks
 * where the walkway actually ends.
 */
const EDGE_DROP = 0.03;
/** Kerb height above the deck. Ankle height — you can step over it. */
const KERB_H = 0.17;
/** Queue railing top rail. The art bible says handrails live at 1.0 m. */
const RAIL_H = 1.0;
/** Gantry decking rides proud of the graded surface: it is a raised catwalk. */
const GANTRY_LIFT = 0.4;
/** Air under the slab that justifies a support column. */
const SUPPORT_MIN = 0.5;

const SMOOTH_PASSES = 7;
const SMOOTH_MIX = 0.62;

/**
 * Metres of world per texture repeat on the deck.
 *
 * The plaza pack lays four panels per repeat, so 16 m puts a grout joint every
 * 4 m — and because deck UVs are world-space and tile edges are multiples of
 * 4 m, those joints land *exactly* on the tile boundaries. One deck plate per
 * tile, one grid instead of two. Anything smaller cross-hatches the texture's
 * panel grid against the build grid and the midway comes out as graph paper.
 */
const PANEL_DECK = 16;
const PANEL_METAL = 2;

/** Reconciliation scan interval (s). Catches terrain edits and silent writes. */
const SCAN_INTERVAL = 0.33;
/** Litter refresh interval (s). */
const LITTER_INTERVAL = 0.45;
const MAX_LITTER = 640;

// Direction tables. pathMask bits: N=1, E=2, S=4, W=8.
const DIR_DX = [0, 1, 0, -1];
const DIR_DZ = [-1, 0, 1, 0];

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

export type PathStyle = 'plasteel' | 'glowstone' | 'gantry' | 'queue';

const STYLE_BY_DEF: Record<string, PathStyle> = {
  'path-plasteel': 'plasteel',
  'path-glowstone': 'glowstone',
  'path-gantry': 'gantry',
  'path-queue': 'queue',
};

/**
 * Canonical path-style ordering. `TileOccupant.pathId` indexes this list, so
 * the build system and this renderer agree without a shared mutable registry.
 */
export const PATH_STYLE_IDS: readonly string[] = Object.freeze(pathDefs().map((d) => d.id));

const STYLES: PathStyle[] = PATH_STYLE_IDS.map((id) => STYLE_BY_DEF[id] ?? 'plasteel');

/** Index a catalog path def id back into `TileOccupant.pathId`. */
export function pathStyleIndex(defId: string): number {
  const i = PATH_STYLE_IDS.indexOf(defId);
  return i < 0 ? 0 : i;
}

function styleOf(pathId: number): PathStyle {
  return STYLES[pathId] ?? 'plasteel';
}

function styleLift(s: PathStyle): number {
  return s === 'gantry' ? GANTRY_LIFT : 0;
}

interface StylePaint {
  deck: number;
  rim: number;
  kerb: number;
  accent: number;
}

const PAINT: Record<PathStyle, StylePaint> = {
  // Deck plate with a signal-orange kerb cap — fairground boardwalk. The rim
  // is the same hue a shade down, not a second colour: a high-contrast frame
  // around every tile is what makes a tiled floor look like a spreadsheet.
  plasteel: { deck: 0xcbc8da, rim: 0xa6a3b8, kerb: 0xe0dded, accent: 0xff7a29 },
  // Darker, cooler deck so the crystal inlay has something to burn against.
  glowstone: { deck: 0xa9a6bf, rim: 0x8b889f, kerb: 0xcecbdd, accent: 0x4fd6ff },
  gantry: { deck: 0xb9c0cf, rim: 0x9aa1b1, kerb: 0xc6cdda, accent: 0xffd166 },
  queue: { deck: 0xbfbcd0, rim: 0x9e9bb0, kerb: 0xe0dded, accent: 0xff7a29 },
};

const BARE_METAL = 0xc8ccd8;
const DARK_STEEL = 0x8f94a6;
/** Litter is knocked toward this before it is placed. */
const GREY_PAPER = new THREE.Color(0.42, 0.41, 0.45);

// ---------------------------------------------------------------------------
// Network state
// ---------------------------------------------------------------------------

/** Path style index per tile, -1 where there is no path. */
const tileStyle = new Int8Array(NTILE).fill(-1);
/** Effective connectivity mask per tile. */
const tileMask = new Uint8Array(NTILE);
/** Deck top height at each grid vertex (already includes DECK_OFFSET). */
const deckY = new Float32Array(NVERT);
const prevDeckY = new Float32Array(NVERT);
const vertUsed = new Uint8Array(NVERT);
const smoothA = new Float32Array(NVERT);
const smoothB = new Float32Array(NVERT);

/** Tiles carrying a path, in scan order. Rebuilt on any topology change. */
let pathTiles = new Int32Array(256);
let pathTileCount = 0;
/** Grid vertices touched by a path. */
let activeVerts = new Int32Array(512);
let activeVertCount = 0;

const dirtyTiles = new Set<number>();
let topologyDirty = true;
let heightDirty = true;

// ---------------------------------------------------------------------------
// Public sampling API
// ---------------------------------------------------------------------------

function vertIndex(x: number, z: number): number {
  return z * VW + x;
}

/** True if the tile currently carries a walkway. */
export function isPathTile(tileX: number, tileZ: number): boolean {
  if (tileX < 0 || tileZ < 0 || tileX >= GRID_W || tileZ >= GRID_H) return false;
  return tileStyle[tileKey(tileX, tileZ)] >= 0;
}

/**
 * Height of the walking surface at a tile's centre — what the crowd renderer
 * puts guest feet on. Falls back to the terrain where there is no path.
 */
export function pathVisualHeight(tileX: number, tileZ: number): number {
  if (tileX < 0 || tileZ < 0 || tileX >= GRID_W || tileZ >= GRID_H) {
    return terrainHeightAt((tileX - GRID_W / 2 + 0.5) * TILE, (tileZ - GRID_H / 2 + 0.5) * TILE);
  }
  const t = tileKey(tileX, tileZ);
  const s = tileStyle[t];
  if (s < 0) {
    return terrainHeightAt((tileX - GRID_W / 2 + 0.5) * TILE, (tileZ - GRID_H / 2 + 0.5) * TILE);
  }
  const a = vertIndex(tileX, tileZ);
  const h = (deckY[a] + deckY[a + 1] + deckY[a + VW] + deckY[a + VW + 1]) * 0.25;
  return h + styleLift(styleOf(s));
}

/**
 * Same, but bilinear at continuous world coordinates — smooth under a walking
 * guest instead of stepping at every tile boundary.
 */
export function pathVisualHeightWorld(wx: number, wz: number): number {
  const fx = wx / TILE + GRID_W / 2;
  const fz = wz / TILE + GRID_H / 2;
  const tx = Math.floor(fx);
  const tz = Math.floor(fz);
  if (tx < 0 || tz < 0 || tx >= GRID_W || tz >= GRID_H) return terrainHeightAt(wx, wz);
  const s = tileStyle[tileKey(tx, tz)];
  if (s < 0) return terrainHeightAt(wx, wz);
  const u = fx - tx;
  const v = fz - tz;
  const a = vertIndex(tx, tz);
  const top = deckY[a] + (deckY[a + 1] - deckY[a]) * u;
  const bot = deckY[a + VW] + (deckY[a + VW + 1] - deckY[a + VW]) * u;
  return top + (bot - top) * v + styleLift(styleOf(s));
}

// ---------------------------------------------------------------------------
// Topology
// ---------------------------------------------------------------------------

function pushTile(t: number): void {
  if (pathTileCount === pathTiles.length) {
    const grown = new Int32Array(pathTiles.length * 2);
    grown.set(pathTiles);
    pathTiles = grown;
  }
  pathTiles[pathTileCount++] = t;
}

function pushVert(v: number): void {
  if (activeVertCount === activeVerts.length) {
    const grown = new Int32Array(activeVerts.length * 2);
    grown.set(activeVerts);
    activeVerts = grown;
  }
  activeVerts[activeVertCount++] = v;
}

/**
 * Reconcile the cached topology against `state.occupancy` / `state.pathMask`.
 * Cheap enough (~9 k comparisons) to run three times a second, which means the
 * network stays correct even if a system mutates tiles without an event.
 * Returns true if anything moved.
 */
function scanTopology(): boolean {
  const occ = state.occupancy;
  const mask = state.pathMask;
  let changed = false;

  for (let z = 0; z < GRID_H; z++) {
    for (let x = 0; x < GRID_W; x++) {
      const t = z * GRID_W + x;
      const o = occ[t];
      const style = o.kind === 'path' ? o.pathId | 0 : -1;

      let m = 0;
      if (style >= 0) {
        m = mask[t];
        if (m === 0) {
          // pathMask has not been authored for this tile — derive connectivity
          // from occupancy so a half-wired build system still renders sanely.
          for (let d = 0; d < 4; d++) {
            const nx = x + DIR_DX[d];
            const nz = z + DIR_DZ[d];
            if (nx < 0 || nz < 0 || nx >= GRID_W || nz >= GRID_H) continue;
            if (occ[nz * GRID_W + nx].kind === 'path') m |= 1 << d;
          }
        }
      }

      if (tileStyle[t] !== style || tileMask[t] !== m) {
        tileStyle[t] = style;
        tileMask[t] = m;
        changed = true;
        dirtyTiles.add(t);
        // Neighbours share the seam, so their rim treatment may change — and
        // the diagonals decide whether a neighbour is a crossing or a plaza.
        for (let dz = -1; dz <= 1; dz++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            const nz = z + dz;
            if (nx < 0 || nz < 0 || nx >= GRID_W || nz >= GRID_H) continue;
            dirtyTiles.add(nz * GRID_W + nx);
          }
        }
      }
    }
  }

  if (!changed) return false;

  pathTileCount = 0;
  activeVertCount = 0;
  vertUsed.fill(0);
  for (let z = 0; z < GRID_H; z++) {
    for (let x = 0; x < GRID_W; x++) {
      const t = z * GRID_W + x;
      if (tileStyle[t] < 0) continue;
      pushTile(t);
      for (let j = 0; j <= 1; j++) {
        for (let i = 0; i <= 1; i++) {
          const v = vertIndex(x + i, z + j);
          if (!vertUsed[v]) {
            vertUsed[v] = 1;
            pushVert(v);
          }
        }
      }
    }
  }
  return true;
}

/**
 * Grade the deck: seed with terrain, Laplacian-smooth across the network, then
 * clamp back above the ground. Marks tiles dirty whose corners actually moved.
 */
function rebuildHeightField(): void {
  const n = activeVertCount;
  for (let i = 0; i < n; i++) {
    const v = activeVerts[i];
    smoothA[v] = getVertHeight(state, v % VW, (v / VW) | 0);
  }

  let src = smoothA;
  let dst = smoothB;
  for (let pass = 0; pass < SMOOTH_PASSES; pass++) {
    for (let i = 0; i < n; i++) {
      const v = activeVerts[i];
      const x = v % VW;
      let sum = 0;
      let cnt = 0;
      if (x > 0 && vertUsed[v - 1]) { sum += src[v - 1]; cnt++; }
      if (x < GRID_W && vertUsed[v + 1]) { sum += src[v + 1]; cnt++; }
      if (v >= VW && vertUsed[v - VW]) { sum += src[v - VW]; cnt++; }
      if (v + VW < NVERT && vertUsed[v + VW]) { sum += src[v + VW]; cnt++; }
      dst[v] = cnt > 0 ? src[v] + (sum / cnt - src[v]) * SMOOTH_MIX : src[v];
    }
    const swap = src;
    src = dst;
    dst = swap;
  }

  for (let i = 0; i < n; i++) {
    const v = activeVerts[i];
    const ground = getVertHeight(state, v % VW, (v / VW) | 0);
    const graded = src[v];
    deckY[v] = (graded > ground ? graded : ground) + DECK_OFFSET;
  }

  // Anything whose corner heights moved has to re-emit.
  for (let i = 0; i < pathTileCount; i++) {
    const t = pathTiles[i];
    const x = t % GRID_W;
    const z = (t / GRID_W) | 0;
    const a = vertIndex(x, z);
    if (
      Math.abs(deckY[a] - prevDeckY[a]) > 1e-3 ||
      Math.abs(deckY[a + 1] - prevDeckY[a + 1]) > 1e-3 ||
      Math.abs(deckY[a + VW] - prevDeckY[a + VW]) > 1e-3 ||
      Math.abs(deckY[a + VW + 1] - prevDeckY[a + VW + 1]) > 1e-3
    ) {
      dirtyTiles.add(t);
    }
  }
  prevDeckY.set(deckY);
}

// ---------------------------------------------------------------------------
// Geometry builder
//
// Everything is emitted as quads with flat normals: kerbs, fascia and columns
// want crisp chunky bevels, and a deck of hard-edged plates is exactly what
// "bonded panels" should look like. `hint` fixes the winding so no emitter can
// get its face order wrong.
// ---------------------------------------------------------------------------

const _col = new THREE.Color();
const colorCache = new Map<number, [number, number, number]>();

function linear(hex: number): [number, number, number] {
  let c = colorCache.get(hex);
  if (!c) {
    _col.setHex(hex, THREE.SRGBColorSpace);
    c = [_col.r, _col.g, _col.b];
    colorCache.set(hex, c);
  }
  return c;
}

class Builder {
  readonly pos: number[] = [];
  readonly nrm: number[] = [];
  readonly uv: number[] = [];
  readonly col: number[] = [];
  readonly idx: number[] = [];
  private verts = 0;
  private r = 1;
  private g = 1;
  private b = 1;
  private shade = 1;
  private panel = PANEL_DECK;

  reset(): void {
    this.pos.length = 0;
    this.nrm.length = 0;
    this.uv.length = 0;
    this.col.length = 0;
    this.idx.length = 0;
    this.verts = 0;
  }

  get empty(): boolean {
    return this.verts === 0;
  }

  panelSize(p: number): void {
    this.panel = p;
  }

  /** `shade` multiplies the colour — cheap baked contact darkening. */
  colour(hex: number, shade = 1): void {
    const c = linear(hex);
    this.r = c[0];
    this.g = c[1];
    this.b = c[2];
    this.shade = shade;
  }

  quad(
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    dx: number, dy: number, dz: number,
    hx: number, hy: number, hz: number,
  ): void {
    // Flat normal from the first triangle.
    let nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
    let ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    let nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;

    let flip = false;
    if (nx * hx + ny * hy + nz * hz < 0) {
      flip = true;
      nx = -nx; ny = -ny; nz = -nz;
    }

    const base = this.verts;
    const px = [ax, bx, cx, dx];
    const py = [ay, by, cy, dy];
    const pz = [az, bz, cz, dz];
    const order = flip ? [3, 2, 1, 0] : [0, 1, 2, 3];

    // Vertical-ish faces get their U from the horizontal run and V from height;
    // horizontal faces get a plain world-XZ projection so panels line up across
    // the whole network.
    const flat = Math.abs(ny) > 0.7;
    let tx = 0;
    let tz = 0;
    if (!flat) {
      const tl = Math.hypot(nz, nx) || 1;
      tx = -nz / tl;
      tz = nx / tl;
    }

    for (let k = 0; k < 4; k++) {
      const i = order[k];
      const x = px[i];
      const y = py[i];
      const z = pz[i];
      this.pos.push(x, y, z);
      this.nrm.push(nx, ny, nz);
      if (flat) this.uv.push(x / this.panel, z / this.panel);
      else this.uv.push((x * tx + z * tz) / this.panel, y / this.panel);
      this.col.push(this.r * this.shade, this.g * this.shade, this.b * this.shade);
    }
    this.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    this.verts += 4;
  }

  /** Axis-aligned box. `top`/`bottom` faces are optional to save triangles. */
  box(
    cx: number, cy: number, cz: number,
    hx: number, hy: number, hz: number,
    withTop = true, withBottom = false,
  ): void {
    const x0 = cx - hx, x1 = cx + hx;
    const y0 = cy - hy, y1 = cy + hy;
    const z0 = cz - hz, z1 = cz + hz;
    if (withTop) this.quad(x0, y1, z0, x0, y1, z1, x1, y1, z1, x1, y1, z0, 0, 1, 0);
    if (withBottom) this.quad(x0, y0, z0, x1, y0, z0, x1, y0, z1, x0, y0, z1, 0, -1, 0);
    this.quad(x0, y0, z0, x0, y1, z0, x1, y1, z0, x1, y0, z0, 0, 0, -1);
    this.quad(x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1, 0, 0, 1);
    this.quad(x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0, -1, 0, 0);
    this.quad(x1, y0, z0, x1, y1, z0, x1, y1, z1, x1, y0, z1, 1, 0, 0);
  }

  /** Square tapered column — the standard park support pillar. */
  column(cx: number, cz: number, yTop: number, yBot: number, hTop: number, hBot: number): void {
    for (let d = 0; d < 4; d++) {
      const ax = cx + (d === 0 || d === 3 ? -1 : 1) * hTop;
      const az = cz + (d < 2 ? -1 : 1) * hTop;
      const e = (d + 1) & 3;
      const bx = cx + (e === 0 || e === 3 ? -1 : 1) * hTop;
      const bz = cz + (e < 2 ? -1 : 1) * hTop;
      const axb = cx + (ax - cx) / hTop * hBot;
      const azb = cz + (az - cz) / hTop * hBot;
      const bxb = cx + (bx - cx) / hTop * hBot;
      const bzb = cz + (bz - cz) / hTop * hBot;
      this.quad(
        ax, yTop, az, axb, yBot, azb, bxb, yBot, bzb, bx, yTop, bz,
        (ax + bx) * 0.5 - cx, 0, (az + bz) * 0.5 - cz,
      );
    }
  }
}

const bDeck = new Builder();
const bMetal = new Builder();
const bGlow = new Builder();

// ---------------------------------------------------------------------------
// Per-tile geometry cache
// ---------------------------------------------------------------------------

interface Chunk {
  pos: Float32Array;
  nrm: Float32Array;
  uv: Float32Array;
  col: Float32Array;
  idx: Uint32Array;
}

type TileGeo = [Chunk | null, Chunk | null, Chunk | null];

const tileGeo = new Map<number, TileGeo>();

function snapshot(b: Builder): Chunk | null {
  if (b.empty) return null;
  return {
    pos: Float32Array.from(b.pos),
    nrm: Float32Array.from(b.nrm),
    uv: Float32Array.from(b.uv),
    col: Float32Array.from(b.col),
    idx: Uint32Array.from(b.idx),
  };
}

// ---------------------------------------------------------------------------
// Tile emission
// ---------------------------------------------------------------------------

/** Kerb cross-section: [inward offset, height above deck]. */
const KERB_PROFILE: ReadonlyArray<readonly [number, number]> = [
  [0, -EDGE_DROP],
  [0, KERB_H - 0.05],
  [0.05, KERB_H],
  [EDGE_BAND - 0.07, KERB_H],
  [EDGE_BAND, KERB_H - 0.07],
  [EDGE_BAND, 0],
];

interface TileFrame {
  x: number;
  z: number;
  /** World bounds. */
  x0: number;
  x1: number;
  z0: number;
  z1: number;
  /** Deck heights at the four corners, NW, NE, SW, SE. */
  h00: number;
  h10: number;
  h01: number;
  h11: number;
  mask: number;
  style: PathStyle;
  paint: StylePaint;
}

function heightAt(f: TileFrame, u: number, v: number): number {
  const top = f.h00 + (f.h10 - f.h00) * u;
  const bot = f.h01 + (f.h11 - f.h01) * u;
  return top + (bot - top) * v;
}

/** Endpoint data for one tile edge, in the order N, E, S, W. */
function edgeFrame(f: TileFrame, d: number): {
  ax: number; az: number; bx: number; bz: number;
  ya: number; yb: number; inX: number; inZ: number;
} {
  switch (d) {
    case 0: return { ax: f.x0, az: f.z0, bx: f.x1, bz: f.z0, ya: f.h00, yb: f.h10, inX: 0, inZ: 1 };
    case 1: return { ax: f.x1, az: f.z0, bx: f.x1, bz: f.z1, ya: f.h10, yb: f.h11, inX: -1, inZ: 0 };
    case 2: return { ax: f.x1, az: f.z1, bx: f.x0, bz: f.z1, ya: f.h11, yb: f.h01, inX: 0, inZ: -1 };
    default: return { ax: f.x0, az: f.z1, bx: f.x0, bz: f.z0, ya: f.h01, yb: f.h00, inX: 1, inZ: 0 };
  }
}

/**
 * Deck plate: a 3x3 grid of panels. Only the bands that run along an *open*
 * edge are chamfered and tinted; a tile that continues into its neighbour is
 * dead flat and the same colour all the way across, so a plaza reads as one
 * poured surface rather than a stack of coasters.
 */
function emitDeck(f: TileFrame, b: Builder, base: number, rim: number): void {
  const band = EDGE_BAND / TILE;
  const bs = [0, band, 1 - band, 1];
  // Which of N/E/S/W are open, as a per-corner drop test.
  const openN = !(f.mask & 1);
  const openE = !(f.mask & 2);
  const openS = !(f.mask & 4);
  const openW = !(f.mask & 8);
  const tileTone = hash2(f.x, f.z, 0x9a3);
  const drop = (u: number, v: number): number =>
    ((u === 0 && openW) || (u === 1 && openE) || (v === 0 && openN) || (v === 1 && openS))
      ? EDGE_DROP : 0;

  for (let j = 0; j < 3; j++) {
    for (let i = 0; i < 3; i++) {
      const u0 = bs[i], u1 = bs[i + 1], v0 = bs[j], v1 = bs[j + 1];
      const outer =
        (i === 0 && openW) || (i === 2 && openE) || (j === 0 && openN) || (j === 2 && openS);
      // Per-plate tone jitter — one tone per tile, because one tile is one
      // bonded plate. No two plates weather identically, and without this a
      // long midway is a single flat value that reads as printed vinyl.
      const jitter = 0.92 + tileTone * 0.16;
      b.colour(outer ? rim : base, jitter);
      const px0 = f.x0 + u0 * TILE, px1 = f.x0 + u1 * TILE;
      const pz0 = f.z0 + v0 * TILE, pz1 = f.z0 + v1 * TILE;
      const d00 = drop(u0, v0);
      const d10 = drop(u1, v0);
      const d01 = drop(u0, v1);
      const d11 = drop(u1, v1);
      b.quad(
        px0, heightAt(f, u0, v0) - d00, pz0,
        px0, heightAt(f, u0, v1) - d01, pz1,
        px1, heightAt(f, u1, v1) - d11, pz1,
        px1, heightAt(f, u1, v0) - d10, pz0,
        0, 1, 0,
      );
    }
  }
}

/** Slab fascia + underside along the open edges. This is the "built" read. */
function emitFascia(f: TileFrame, elevated: boolean): void {
  bDeck.panelSize(PANEL_DECK);
  for (let d = 0; d < 4; d++) {
    if (f.mask & (1 << d)) continue;
    const e = edgeFrame(f, d);
    bDeck.colour(f.paint.rim, 0.78);
    bDeck.quad(
      e.ax, e.ya - EDGE_DROP, e.az,
      e.ax, e.ya - DECK_THICK, e.az,
      e.bx, e.yb - DECK_THICK, e.bz,
      e.bx, e.yb - EDGE_DROP, e.bz,
      -e.inX, 0, -e.inZ,
    );
  }
  if (elevated) {
    bDeck.colour(f.paint.rim, 0.55);
    bDeck.quad(
      f.x0, f.h00 - DECK_THICK, f.z0,
      f.x1, f.h10 - DECK_THICK, f.z0,
      f.x1, f.h11 - DECK_THICK, f.z1,
      f.x0, f.h01 - DECK_THICK, f.z1,
      0, -1, 0,
    );
  }
}

/**
 * Kerb strip along one open edge. Glowstone gets a narrow lit reveal set into
 * the cap rather than an emissive cap: a 0.2 m wide glowing band running the
 * length of the promenade is a landing strip, not a walkway.
 */
function emitKerb(f: TileFrame, d: number): void {
  const e = edgeFrame(f, d);
  const glow = f.style === 'glowstone';
  bDeck.panelSize(PANEL_DECK);
  for (let i = 0; i < KERB_PROFILE.length - 1; i++) {
    const [d0, y0] = KERB_PROFILE[i];
    const [d1, y1] = KERB_PROFILE[i + 1];
    const dd = d1 - d0;
    const dy = y1 - y0;
    const top = i === 2;
    if (top) bDeck.colour(glow ? f.paint.kerb : f.paint.accent, 1);
    else bDeck.colour(f.paint.kerb, i === 0 ? 0.7 : 1);
    bDeck.quad(
      e.ax + e.inX * d0, e.ya + y0, e.az + e.inZ * d0,
      e.ax + e.inX * d1, e.ya + y1, e.az + e.inZ * d1,
      e.bx + e.inX * d1, e.yb + y1, e.bz + e.inZ * d1,
      e.bx + e.inX * d0, e.yb + y0, e.bz + e.inZ * d0,
      e.inX * -dy, dd, e.inZ * -dy,
    );
  }
  if (glow) {
    const g0 = EDGE_BAND - 0.15;
    const g1 = EDGE_BAND - 0.09;
    const gy = KERB_H + 0.004;
    bGlow.panelSize(PANEL_DECK);
    bGlow.colour(0xcdf4ff, 1);
    bGlow.quad(
      e.ax + e.inX * g0, e.ya + gy, e.az + e.inZ * g0,
      e.ax + e.inX * g1, e.ya + gy, e.az + e.inZ * g1,
      e.bx + e.inX * g1, e.yb + gy, e.bz + e.inZ * g1,
      e.bx + e.inX * g0, e.yb + gy, e.bz + e.inZ * g0,
      0, 1, 0,
    );
  }
}

/** Glowstone: crystal inlay running down every connected direction. */
function emitInlay(f: TileFrame): void {
  bGlow.panelSize(PANEL_DECK);
  bGlow.colour(0xbdf2ff, 1);
  const cx = (f.x0 + f.x1) * 0.5;
  const cz = (f.z0 + f.z1) * 0.5;
  const lift = 0.022;

  // One crystal cabochon set into each plate, and that is all the deck gets.
  // Strips running the length of the walkway merge with their neighbours into
  // an unbroken rail of light, which bloom then turns into an airport runway;
  // the continuous line the promenade wants is the kerb reveal, and this is
  // the repeating stud that reads as *inlay* against it.
  // Size jitter: crystal is grown, not machined, and a perfectly regular grid
  // of identical studs reads as a machine part.
  const r = (popcount(f.mask) >= 3 ? 0.34 : 0.24) * (0.85 + hash2(f.x, f.z, 0x4c1) * 0.3);
  const y = heightAt(f, 0.5, 0.5) + lift;
  bGlow.quad(cx - r, y, cz - r, cx - r, y, cz + r, cx + r, y, cz + r, cx + r, y, cz - r, 0, 1, 0);
  // A slim bevel collar so the stud is set *into* the plate, not stuck on it.
  const o = r + 0.07;
  bDeck.panelSize(PANEL_DECK);
  bDeck.colour(f.paint.rim, 0.85);
  bDeck.quad(cx - o, y - 0.014, cz - o, cx - o, y - 0.014, cz + o, cx + o, y - 0.014, cz + o, cx + o, y - 0.014, cz - o, 0, 1, 0);
}

/** Plasteel / queue junction: an inlaid accent ring anchoring the crossing. */
function emitJunctionRing(f: TileFrame): void {
  const cx = (f.x0 + f.x1) * 0.5;
  const cz = (f.z0 + f.z1) * 0.5;
  const y = heightAt(f, 0.5, 0.5) + 0.02;
  const r = 0.66;
  const w = 0.09;
  bDeck.panelSize(PANEL_DECK);
  bDeck.colour(f.paint.accent, 1);
  // Four bars forming a square outline.
  bDeck.quad(cx - r, y, cz - r, cx - r, y, cz - r + w, cx + r, y, cz - r + w, cx + r, y, cz - r, 0, 1, 0);
  bDeck.quad(cx - r, y, cz + r - w, cx - r, y, cz + r, cx + r, y, cz + r, cx + r, y, cz + r - w, 0, 1, 0);
  bDeck.quad(cx - r, y, cz - r + w, cx - r, y, cz + r - w, cx - r + w, y, cz + r - w, cx - r + w, y, cz - r + w, 0, 1, 0);
  bDeck.quad(cx + r - w, y, cz - r + w, cx + r - w, y, cz + r - w, cx + r, y, cz + r - w, cx + r, y, cz - r + w, 0, 1, 0);
}

/** Queue railing: posts and a 1.0 m top rail along every open edge. */
function emitRailing(f: TileFrame): void {
  bMetal.panelSize(PANEL_METAL);
  for (let d = 0; d < 4; d++) {
    if (f.mask & (1 << d)) continue;
    const e = edgeFrame(f, d);
    const inset = EDGE_BAND + 0.1;
    const ax = e.ax + e.inX * inset;
    const az = e.az + e.inZ * inset;
    const bx = e.bx + e.inX * inset;
    const bz = e.bz + e.inZ * inset;

    for (let p = 0; p < 3; p++) {
      const t = 0.18 + p * 0.32;
      const px = ax + (bx - ax) * t;
      const pz = az + (bz - az) * t;
      const py = e.ya + (e.yb - e.ya) * t;
      bMetal.colour(f.paint.accent, 1);
      bMetal.box(px, py + RAIL_H * 0.5, pz, 0.055, RAIL_H * 0.5, 0.055, false, false);
      bMetal.colour(DARK_STEEL, 1);
      bMetal.box(px, py + 0.04, pz, 0.11, 0.04, 0.11, true, false);
    }

    const alongX = (bx - ax) * 0.5;
    const alongZ = (bz - az) * 0.5;
    const mx = (ax + bx) * 0.5;
    const mz = (az + bz) * 0.5;
    const my = (e.ya + e.yb) * 0.5;
    const hx = Math.abs(alongX) + 0.05;
    const hz = Math.abs(alongZ) + 0.05;
    bMetal.colour(f.paint.accent, 1);
    bMetal.box(mx, my + RAIL_H, mz, hx, 0.055, hz, true, true);
    bMetal.colour(BARE_METAL, 0.9);
    bMetal.box(mx, my + RAIL_H * 0.52, mz, hx * 0.98, 0.032, hz * 0.98, true, true);
  }
}

/** Gantry: open steel decking with a rib pattern and an edge frame. */
function emitGrating(f: TileFrame): void {
  bMetal.panelSize(PANEL_METAL);
  emitDeck(f, bMetal, f.paint.deck, f.paint.rim);

  // Raised ribs — the grating read at mid distance. Bars run across the
  // direction of travel, the way real walkway grating is laid.
  const ribs = 5;
  const travelZ = (f.mask & 0b0101) !== 0 && (f.mask & 0b1010) === 0;
  bMetal.colour(BARE_METAL, 0.92);
  for (let i = 0; i < ribs; i++) {
    const u = (i + 0.5) / ribs;
    if (travelZ) {
      const z = f.z0 + u * TILE;
      const ym = (heightAt(f, 0, u) + heightAt(f, 1, u)) * 0.5;
      bMetal.box((f.x0 + f.x1) * 0.5, ym + 0.035, z, TILE * 0.5, 0.045, 0.07, true, false);
    } else {
      const x = f.x0 + u * TILE;
      const ym = (heightAt(f, u, 0) + heightAt(f, u, 1)) * 0.5;
      bMetal.box(x, ym + 0.035, (f.z0 + f.z1) * 0.5, 0.07, 0.045, TILE * 0.5, true, false);
    }
  }

  // Edge frame on open sides only — a shared edge already has its neighbour's.
  bMetal.colour(DARK_STEEL, 1);
  for (let d = 0; d < 4; d++) {
    if (f.mask & (1 << d)) continue;
    const e = edgeFrame(f, d);
    const mx = (e.ax + e.bx) * 0.5 + e.inX * 0.11;
    const mz = (e.az + e.bz) * 0.5 + e.inZ * 0.11;
    const my = (e.ya + e.yb) * 0.5;
    const hx = Math.abs(e.bx - e.ax) * 0.5 + (e.inX === 0 ? 0 : 0.11);
    const hz = Math.abs(e.bz - e.az) * 0.5 + (e.inZ === 0 ? 0 : 0.11);
    bMetal.box(mx, my + 0.02, mz, Math.max(hx, 0.11), 0.16, Math.max(hz, 0.11), true, true);
  }
}

/** Support gantry under an elevated slab. */
function emitSupport(f: TileFrame, gap: number): void {
  const cx = (f.x0 + f.x1) * 0.5;
  const cz = (f.z0 + f.z1) * 0.5;
  const deck = heightAt(f, 0.5, 0.5) - DECK_THICK;
  const ground = terrainHeightAt(cx, cz);
  bMetal.panelSize(PANEL_METAL);
  bMetal.colour(BARE_METAL, 0.95);
  bMetal.column(cx, cz, deck + 0.02, ground - 0.12, 0.24, 0.32);
  bMetal.colour(DARK_STEEL, 1);
  bMetal.box(cx, ground - 0.02, cz, 0.52, 0.11, 0.52, true, false);
  if (gap > 2.2) {
    // A bracing collar so a tall pier does not read as a bare stick.
    const my = ground + gap * 0.45;
    bMetal.colour(BARE_METAL, 0.8);
    bMetal.box(cx, my, cz, 0.44, 0.07, 0.44, true, true);
  }
  // Diagonal knee braces up to the slab, on the two long axes.
  if (gap > 1.1) {
    bMetal.colour(BARE_METAL, 0.85);
    for (let d = 0; d < 4; d++) {
      const ex = cx + DIR_DX[d] * (TILE * 0.5 - 0.5);
      const ez = cz + DIR_DZ[d] * (TILE * 0.5 - 0.5);
      const midX = (cx + ex) * 0.5;
      const midZ = (cz + ez) * 0.5;
      const my = deck - gap * 0.32;
      const hx = Math.abs(ex - cx) * 0.5 + 0.06;
      const hz = Math.abs(ez - cz) * 0.5 + 0.06;
      bMetal.box(midX, my, midZ, Math.max(hx, 0.06), 0.06, Math.max(hz, 0.06), true, true);
    }
  }
}

/** Dead ends get a pair of bollards so the walkway terminates deliberately. */
function emitBollards(f: TileFrame, openDir: number): void {
  const d = (openDir + 2) & 3;
  const e = edgeFrame(f, d);
  bMetal.panelSize(PANEL_METAL);
  for (let i = 0; i < 2; i++) {
    const t = 0.28 + i * 0.44;
    const inset = EDGE_BAND + 0.24;
    const px = e.ax + (e.bx - e.ax) * t + e.inX * inset;
    const pz = e.az + (e.bz - e.az) * t + e.inZ * inset;
    const py = e.ya + (e.yb - e.ya) * t;
    bMetal.colour(DARK_STEEL, 1);
    bMetal.box(px, py + 0.3, pz, 0.09, 0.3, 0.09, false, false);
    bGlow.panelSize(PANEL_METAL);
    bGlow.colour(0xffd9a8, 1);
    bGlow.box(px, py + 0.63, pz, 0.11, 0.05, 0.11, true, true);
  }
}

/** True if any of the four diagonal neighbours is also a path — i.e. the tile
 *  is part of an open square rather than a crossing of two corridors. */
function hasDiagonal(x: number, z: number): boolean {
  for (let i = 0; i < 4; i++) {
    const nx = x + (i & 1 ? 1 : -1);
    const nz = z + (i & 2 ? 1 : -1);
    if (nx < 0 || nz < 0 || nx >= GRID_W || nz >= GRID_H) continue;
    if (tileStyle[nz * GRID_W + nx] >= 0) return true;
  }
  return false;
}

function popcount(m: number): number {
  return ((m >> 0) & 1) + ((m >> 1) & 1) + ((m >> 2) & 1) + ((m >> 3) & 1);
}

function buildTile(t: number): void {
  bDeck.reset();
  bMetal.reset();
  bGlow.reset();

  const x = t % GRID_W;
  const z = (t / GRID_W) | 0;
  const style = styleOf(tileStyle[t]);
  const lift = styleLift(style);
  const a = vertIndex(x, z);

  const f: TileFrame = {
    x, z,
    x0: (x - GRID_W / 2) * TILE,
    x1: (x - GRID_W / 2 + 1) * TILE,
    z0: (z - GRID_H / 2) * TILE,
    z1: (z - GRID_H / 2 + 1) * TILE,
    h00: deckY[a] + lift,
    h10: deckY[a + 1] + lift,
    h01: deckY[a + VW] + lift,
    h11: deckY[a + VW + 1] + lift,
    mask: tileMask[t],
    style,
    paint: PAINT[style],
  };

  const centre = heightAt(f, 0.5, 0.5);
  const ground = terrainHeightAt((f.x0 + f.x1) * 0.5, (f.z0 + f.z1) * 0.5);
  const gap = centre - DECK_THICK - ground;
  const elevated = gap > 0.28;

  if (style === 'gantry') {
    // No plaza fascia here — the catwalk's own edge beams are its edge.
    emitGrating(f);
  } else {
    bDeck.panelSize(PANEL_DECK);
    emitDeck(f, bDeck, f.paint.deck, f.paint.rim);
    emitFascia(f, elevated);
    for (let d = 0; d < 4; d++) {
      if (!(f.mask & (1 << d))) emitKerb(f, d);
    }
  }

  if (style === 'glowstone') emitInlay(f);
  // The accent ring marks a *crossing*, so it only belongs where corridors
  // actually cross. Inside a plaza every tile has four neighbours and stamping
  // one on each turns the square into wallpaper — hence the diagonal test.
  if ((style === 'plasteel' || style === 'queue') && popcount(f.mask) >= 3 && !hasDiagonal(x, z)) {
    emitJunctionRing(f);
  }
  if (style === 'queue') emitRailing(f);

  // Piers every other tile — an 8 m bay, which is what a real walkway gantry
  // spans. One under every tile is a forest of legs nobody can see past.
  const bay = ((x + z) & 1) === 0;
  const wantsPier = style === 'gantry' ? bay : gap > SUPPORT_MIN && (bay || gap > 2);
  if (wantsPier) emitSupport(f, Math.max(gap, 0.7));

  if (popcount(f.mask) === 1) {
    for (let d = 0; d < 4; d++) {
      if (f.mask & (1 << d)) emitBollards(f, d);
    }
  }

  const geo: TileGeo = [snapshot(bDeck), snapshot(bMetal), snapshot(bGlow)];
  if (geo[0] || geo[1] || geo[2]) tileGeo.set(t, geo);
  else tileGeo.delete(t);
}

// ---------------------------------------------------------------------------
// Family meshes — one merged, growable buffer per material
// ---------------------------------------------------------------------------

class FamilyMesh {
  readonly mesh: THREE.Mesh;
  private geom: THREE.BufferGeometry;
  private pos: THREE.BufferAttribute;
  private nrm: THREE.BufferAttribute;
  private uv: THREE.BufferAttribute;
  private col: THREE.BufferAttribute;
  private idxAttr: THREE.BufferAttribute;
  private capV = 0;
  private capI = 0;
  private nv = 0;
  private ni = 0;
  private minX = 0; private maxX = 0;
  private minY = 0; private maxY = 0;
  private minZ = 0; private maxZ = 0;

  constructor(name: string, material: THREE.Material, shadows: boolean) {
    this.geom = new THREE.BufferGeometry();
    this.pos = new THREE.BufferAttribute(new Float32Array(0), 3);
    this.nrm = new THREE.BufferAttribute(new Float32Array(0), 3);
    this.uv = new THREE.BufferAttribute(new Float32Array(0), 2);
    this.col = new THREE.BufferAttribute(new Float32Array(0), 3);
    this.idxAttr = new THREE.BufferAttribute(new Uint32Array(0), 1);
    this.mesh = new THREE.Mesh(this.geom, material);
    this.mesh.name = name;
    this.mesh.castShadow = shadows;
    this.mesh.receiveShadow = shadows;
    this.mesh.frustumCulled = true;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.visible = false;
  }

  private ensure(v: number, i: number): void {
    if (v <= this.capV && i <= this.capI) return;
    const capV = Math.max(1024, Math.ceil(Math.max(v, this.capV * 1.5)));
    const capI = Math.max(2048, Math.ceil(Math.max(i, this.capI * 1.5)));
    // Attribute buffers cannot be resized in place; three drops the old GPU
    // buffers when the geometry they belong to is disposed.
    this.geom.dispose();
    this.geom = new THREE.BufferGeometry();
    this.pos = new THREE.BufferAttribute(new Float32Array(capV * 3), 3);
    this.nrm = new THREE.BufferAttribute(new Float32Array(capV * 3), 3);
    this.uv = new THREE.BufferAttribute(new Float32Array(capV * 2), 2);
    this.col = new THREE.BufferAttribute(new Float32Array(capV * 3), 3);
    this.idxAttr = new THREE.BufferAttribute(new Uint32Array(capI), 1);
    this.geom.setAttribute('position', this.pos);
    this.geom.setAttribute('normal', this.nrm);
    this.geom.setAttribute('uv', this.uv);
    this.geom.setAttribute('color', this.col);
    this.geom.setIndex(this.idxAttr);
    this.mesh.geometry = this.geom;
    this.capV = capV;
    this.capI = capI;
  }

  begin(totalV: number, totalI: number): void {
    this.ensure(totalV, totalI);
    this.nv = 0;
    this.ni = 0;
    this.minX = this.minY = this.minZ = Infinity;
    this.maxX = this.maxY = this.maxZ = -Infinity;
  }

  push(c: Chunk): void {
    const base = this.nv;
    this.pos.array.set(c.pos, base * 3);
    this.nrm.array.set(c.nrm, base * 3);
    this.uv.array.set(c.uv, base * 2);
    this.col.array.set(c.col, base * 3);
    const idx = this.idxAttr.array as Uint32Array;
    for (let i = 0; i < c.idx.length; i++) idx[this.ni + i] = c.idx[i] + base;
    this.ni += c.idx.length;
    this.nv += c.pos.length / 3;
    for (let i = 0; i < c.pos.length; i += 3) {
      const x = c.pos[i], y = c.pos[i + 1], z = c.pos[i + 2];
      if (x < this.minX) this.minX = x;
      if (x > this.maxX) this.maxX = x;
      if (y < this.minY) this.minY = y;
      if (y > this.maxY) this.maxY = y;
      if (z < this.minZ) this.minZ = z;
      if (z > this.maxZ) this.maxZ = z;
    }
  }

  end(): void {
    if (this.nv === 0) {
      this.mesh.visible = false;
      this.geom.setDrawRange(0, 0);
      return;
    }
    this.pos.needsUpdate = true;
    this.nrm.needsUpdate = true;
    this.uv.needsUpdate = true;
    this.col.needsUpdate = true;
    this.idxAttr.needsUpdate = true;
    this.geom.setDrawRange(0, this.ni);
    const cx = (this.minX + this.maxX) * 0.5;
    const cy = (this.minY + this.maxY) * 0.5;
    const cz = (this.minZ + this.maxZ) * 0.5;
    const r = Math.hypot(this.maxX - cx, this.maxY - cy, this.maxZ - cz) + 0.5;
    this.geom.boundingSphere = new THREE.Sphere(new THREE.Vector3(cx, cy, cz), r);
    this.geom.boundingBox = new THREE.Box3(
      new THREE.Vector3(this.minX, this.minY, this.minZ),
      new THREE.Vector3(this.maxX, this.maxY, this.maxZ),
    );
    this.mesh.visible = true;
  }

  dispose(): void {
    this.geom.dispose();
    this.mesh.removeFromParent();
  }
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export class PathSystem implements System {
  readonly name = 'paths';

  private group = new THREE.Group();
  private families: FamilyMesh[] = [];
  private materials: THREE.Material[] = [];
  private glowMat: THREE.MeshStandardMaterial | null = null;

  private litterMesh: THREE.InstancedMesh | null = null;
  private litterGeom: THREE.BufferGeometry | null = null;
  private litterMat: THREE.MeshStandardMaterial | null = null;
  private litterTimer = 0;

  private scanTimer = 0;
  private unsub: Array<() => void> = [];

  init(ctx: GameContext): void {
    this.group.name = 'paths';
    ctx.world.add(this.group);

    // Cloned so the shared library material is never mutated. `envMap` is
    // cleared so these fall back to `scene.environment`, which the sky system
    // replaces (and disposes) every few seconds.
    const deckMat = (getMaterial('plaza') as THREE.MeshStandardMaterial).clone();
    deckMat.name = 'path.deck';
    deckMat.color = new THREE.Color(0xffffff);
    deckMat.vertexColors = true;
    deckMat.envMap = null;
    deckMat.envMapIntensity = 0.75;
    // The plaza pack authors a deep grout groove in albedo, AO *and* normal.
    // At terrain scale that reads as texture; at 1.75 m plates underfoot the
    // three stack into black grid lines, so the seams are pulled back to a
    // soft grey and the walkway stops looking like tiled bathroom floor.
    deckMat.aoMapIntensity = 0.45;
    deckMat.normalScale.set(0.55, 0.55);

    const metalMat = (getMaterial('gantry') as THREE.MeshStandardMaterial).clone();
    metalMat.name = 'path.metal';
    metalMat.color = new THREE.Color(0xffffff);
    metalMat.vertexColors = true;
    metalMat.envMap = null;
    metalMat.envMapIntensity = 1.15;
    // The library gantry metal sits at 0.75 metalness, which on an airless
    // moon means every strut in shadow returns pure black — correct, and
    // unreadable. Half-metal keeps the sheen and lets the violet ambient
    // actually land on the structure.
    metalMat.metalness = 0.45;
    metalMat.roughness = 0.4;

    const glowMat = new THREE.MeshStandardMaterial({
      color: 0x11202c,
      roughness: 0.22,
      metalness: 0,
      vertexColors: true,
      emissive: new THREE.Color(0x4fd6ff),
      emissiveIntensity: 2.2,
    });
    glowMat.name = 'path.glow';
    glowMat.envMapIntensity = 0.5;
    this.glowMat = glowMat;

    this.materials.push(deckMat, metalMat, glowMat);
    this.families = [
      new FamilyMesh('path.deck', deckMat, true),
      new FamilyMesh('path.metal', metalMat, true),
      new FamilyMesh('path.glow', glowMat, false),
    ];
    for (const f of this.families) this.group.add(f.mesh);

    this.initLitter();

    const mark = (): void => {
      topologyDirty = true;
      heightDirty = true;
    };
    this.unsub.push(bus.on('build:placed', mark));
    this.unsub.push(bus.on('build:removed', mark));
    this.unsub.push(bus.on('state:reloaded', () => {
      mark();
      // A load replaces the whole grid: throw the geometry cache away.
      tileGeo.clear();
      tileStyle.fill(-1);
      tileMask.fill(0);
    }));

    // First build, so the network is on screen from frame one.
    this.rebuild();
  }

  private initLitter(): void {
    const g = new THREE.IcosahedronGeometry(0.12, 0);
    g.scale(1, 0.55, 1);
    const pos = g.getAttribute('position');
    // Crumple it so a piece of litter is not a tidy little gem.
    for (let i = 0; i < pos.count; i++) {
      const j = hash2(i, 3, 0x1177) - 0.5;
      const k = hash2(i, 7, 0x2288) - 0.5;
      pos.setXYZ(i, pos.getX(i) * (1 + j * 0.7), pos.getY(i) * (1 + k * 0.9), pos.getZ(i) * (1 + k * 0.7));
    }
    g.computeVertexNormals();
    const uv = new Float32Array(pos.count * 2);
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    this.litterGeom = g;

    const mat = (getMaterial('paintedMetal') as THREE.MeshStandardMaterial).clone();
    mat.name = 'path.litter';
    mat.color = new THREE.Color(0xffffff);
    mat.roughness = 0.78;
    mat.envMap = null;
    mat.envMapIntensity = 0.6;
    this.litterMat = mat;

    const mesh = new THREE.InstancedMesh(g, mat, MAX_LITTER);
    mesh.name = 'path.litter';
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.count = 0;
    this.litterMesh = mesh;
    this.group.add(mesh);
  }

  // -------------------------------------------------------------------------

  /** Re-emit dirty tiles, then re-assemble the family buffers. */
  private rebuild(): void {
    if (topologyDirty) {
      if (scanTopology()) heightDirty = true;
      topologyDirty = false;
    }
    if (heightDirty) {
      rebuildHeightField();
      heightDirty = false;
    }
    if (dirtyTiles.size === 0) return;

    for (const t of dirtyTiles) {
      if (tileStyle[t] < 0) tileGeo.delete(t);
      else buildTile(t);
    }
    dirtyTiles.clear();

    // Totals first so each family allocates once.
    const vTotal = [0, 0, 0];
    const iTotal = [0, 0, 0];
    for (let i = 0; i < pathTileCount; i++) {
      const geo = tileGeo.get(pathTiles[i]);
      if (!geo) continue;
      for (let k = 0; k < 3; k++) {
        const c = geo[k];
        if (!c) continue;
        vTotal[k] += c.pos.length / 3;
        iTotal[k] += c.idx.length;
      }
    }
    for (let k = 0; k < 3; k++) this.families[k].begin(vTotal[k], iTotal[k]);
    for (let i = 0; i < pathTileCount; i++) {
      const geo = tileGeo.get(pathTiles[i]);
      if (!geo) continue;
      for (let k = 0; k < 3; k++) {
        const c = geo[k];
        if (c) this.families[k].push(c);
      }
    }
    for (let k = 0; k < 3; k++) this.families[k].end();
  }

  // -------------------------------------------------------------------------

  private _m = new THREE.Matrix4();
  private _q = new THREE.Quaternion();
  private _e = new THREE.Euler();
  private _v = new THREE.Vector3();
  private _s = new THREE.Vector3();
  private _c = new THREE.Color();

  /** Scatter instanced debris on dirty tiles. Deterministic, hash-driven. */
  private refreshLitter(): void {
    const mesh = this.litterMesh;
    if (!mesh) return;
    const litter = state.litter;
    let n = 0;

    for (let i = 0; i < pathTileCount && n < MAX_LITTER; i++) {
      const t = pathTiles[i];
      const amount = litter[t];
      if (amount < 0.06) continue;
      const x = t % GRID_W;
      const z = (t / GRID_W) | 0;
      const pieces = Math.min(3, 1 + Math.floor(amount * 3));
      const y = pathVisualHeight(x, z);
      const cx = (x - GRID_W / 2 + 0.5) * TILE;
      const cz = (z - GRID_H / 2 + 0.5) * TILE;
      for (let p = 0; p < pieces && n < MAX_LITTER; p++) {
        const hx = hash2(t, p, 0x5a17);
        const hz = hash2(t, p, 0x77c3);
        const hr = hash2(t, p, 0x2f81);
        this._v.set(cx + (hx - 0.5) * (TILE - 1.1), y + 0.05, cz + (hz - 0.5) * (TILE - 1.1));
        this._e.set(hr * 1.2, hr * 6.28, hx * 0.9);
        this._q.setFromEuler(this._e);
        const s = 0.7 + hz * 0.7;
        this._s.set(s, s, s);
        this._m.compose(this._v, this._q, this._s);
        mesh.setMatrixAt(n, this._m);
        // Wrappers and cups: custard, mint and rocket red — but pulled well
        // down in saturation and value, or the walkway looks like confetti.
        const tint = hr < 0.4 ? 0xffd166 : hr < 0.72 ? 0x4ff0c1 : 0xff3b57;
        this._c.setHex(tint, THREE.SRGBColorSpace).lerp(GREY_PAPER, 0.45);
        this._c.multiplyScalar(0.5 + hx * 0.3);
        mesh.setColorAt(n, this._c);
        n++;
      }
    }

    mesh.count = n;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.visible = n > 0;
  }

  // -------------------------------------------------------------------------

  update(dt: number, ctx: GameContext): void {
    this.scanTimer += dt;
    if (this.scanTimer >= SCAN_INTERVAL) {
      this.scanTimer = 0;
      topologyDirty = true;
      heightDirty = true;
    }
    // At most one assembly per frame, however many tiles changed.
    this.rebuild();

    this.litterTimer += dt;
    if (this.litterTimer >= LITTER_INTERVAL) {
      this.litterTimer = 0;
      this.refreshLitter();
    }

    // Crystal inlay: barely there in daylight, the midway's guide-light at
    // night, with a slow breathing pulse so the frame is never static.
    if (this.glowMat) {
      const sun = sunAboveHorizon(ctx.state.clock.dayFraction);
      const night = 1 - Math.min(1, Math.max(0, sun * 2.2));
      const pulse = 0.94 + 0.06 * Math.sin(ctx.state.renderTime * 1.1);
      // Bloom multiplies this hard along a continuous strip: past ~1.8 the
      // promenade stops being lit paving and becomes a runway.
      this.glowMat.emissiveIntensity = (0.3 + night * 1.05) * pulse;
    }
  }

  dispose(): void {
    for (const off of this.unsub) off();
    this.unsub.length = 0;
    for (const f of this.families) f.dispose();
    this.families.length = 0;
    for (const m of this.materials) m.dispose();
    this.materials.length = 0;
    this.glowMat = null;
    this.litterMesh?.removeFromParent();
    this.litterMesh = null;
    this.litterGeom?.dispose();
    this.litterGeom = null;
    this.litterMat?.dispose();
    this.litterMat = null;
    this.group.removeFromParent();
    tileGeo.clear();
    tileStyle.fill(-1);
    tileMask.fill(0);
    deckY.fill(0);
    prevDeckY.fill(0);
    vertUsed.fill(0);
    pathTileCount = 0;
    activeVertCount = 0;
    dirtyTiles.clear();
    topologyDirty = true;
    heightDirty = true;
    colorCache.clear();
  }
}
