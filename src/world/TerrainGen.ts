/**
 * Luna Prime — deterministic terrain generation.
 *
 * The moon the park sits on is a single large impact structure: a broad,
 * shallow crater whose floor is the buildable park (flat, generous, boring on
 * purpose) surrounded by a raised rim, ejecta rays, ridged uplands, flat-topped
 * crystal shelves and a handful of dramatic spires that carry the silhouette.
 *
 * Everything here writes into `state.heights` (vertex grid, (W+1)x(H+1)) and
 * `state.surfaces` (per tile, indices into SURFACE_ORDER). Nothing in this file
 * touches three.js — `Terrain.ts` turns the field into geometry.
 *
 * Determinism: `Rng`/`fbm2`/`valueNoise2` from `@/core/rng` only. No Math.random.
 */
import { GRID_H, GRID_W, TILE_SIZE } from '@/core/types';
import { surfaceIndex, vertKey, type GameState } from '@/core/store';
import { Rng, fbm2, valueNoise2 } from '@/core/rng';

// ---------------------------------------------------------------------------
// Tunables — metres unless noted
// ---------------------------------------------------------------------------

const HALF_W = GRID_W / 2;
const HALF_H = GRID_H / 2;

/** Superellipse half-extent of the crater floor. Exponent is fixed at 4. */
export const BASIN_A = 134;

/**
 * Half-extent of the square that is *guaranteed* flat for building.
 * 104 m => a 52 x 52 tile pad, comfortably above the 50 x 50 requirement.
 */
export const PARK_HALF = 104;
const PARK_FEATHER = 28;
/** Maximum |height| inside the guaranteed pad. */
const PARK_CLAMP = 0.75;

/** World x of the entrance approach cut through the southern rim. */
const ENTRANCE_X = 2;
const CORRIDOR_HALF = 13;
const CORRIDOR_FEATHER = 26;

const TAU = Math.PI * 2;

// ---------------------------------------------------------------------------
// Small math
// ---------------------------------------------------------------------------

function clamp(v: number, a: number, b: number): number {
  return v < a ? a : v > b ? b : v;
}
function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0 || 1e-6));
  return t * t * (3 - 2 * t);
}

/** Squared-ridge fBm — the classic "mountain range" primitive. */
function ridge2(x: number, y: number, octaves: number, seed: number): number {
  let amp = 1;
  let freq = 1;
  let sum = 0;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    const n = valueNoise2(x * freq, y * freq, seed + i * 131);
    const r = 1 - Math.abs(n * 2 - 1);
    sum += amp * r * r;
    norm += amp;
    amp *= 0.52;
    freq *= 2.07;
  }
  return sum / norm;
}

// ---------------------------------------------------------------------------
// Basin shape
// ---------------------------------------------------------------------------

/** Superellipse (n = 4) radius, normalised so 1.0 is the crater floor edge. */
function seDist(x: number, z: number): number {
  const ax = (x * x) / (BASIN_A * BASIN_A);
  const az = (z * z) / (BASIN_A * BASIN_A);
  return Math.sqrt(Math.sqrt(ax * ax + az * az));
}

/**
 * Warped basin distance. The warp is masked to zero across the park floor so
 * the buildable pad can never be eaten by a wandering rim.
 * 0 at the centre, 1 at the floor edge, ~1.7 in the map corners.
 */
export function basinDistance(wx: number, wz: number, seed = 0): number {
  const d0 = seDist(wx, wz);
  const mask = smoothstep(0.74, 1.16, d0);
  if (mask <= 0) return d0;
  const amp = mask * 24;
  const ox = (fbm2(wx * 0.0068 + 5.1, wz * 0.0068 - 2.3, 3, 2, 0.5, seed + 41) - 0.5) * 2 * amp;
  const oz = (fbm2(wx * 0.0068 - 9.7, wz * 0.0068 + 6.9, 3, 2, 0.5, seed + 97) - 0.5) * 2 * amp;
  return seDist(wx + ox, wz + oz);
}

/** Crater cross-section: floor, inner wall, rim crest, outer ejecta apron. */
const CRATER_KEYS: ReadonlyArray<readonly [number, number]> = [
  [0.0, 0.0],
  [0.84, 0.05],
  [0.97, 1.35],
  [1.07, 7.1],
  [1.16, 9.9],
  [1.27, 8.3],
  [1.44, 4.5],
  [1.72, 3.1],
  [2.4, 2.2],
];

function craterProfile(d: number): number {
  const k = CRATER_KEYS;
  if (d <= k[0][0]) return k[0][1];
  for (let i = 0; i < k.length - 1; i++) {
    const a = k[i];
    const b = k[i + 1];
    if (d < b[0]) return lerp(a[1], b[1], smoothstep(a[0], b[0], d));
  }
  return k[k.length - 1][1];
}

// ---------------------------------------------------------------------------
// Feature descriptors — published so the renderer can dress them
// ---------------------------------------------------------------------------

export interface ShelfSpec {
  x: number;
  z: number;
  /** Footprint radius of the flat top. */
  radius: number;
  /** Absolute world Y of the flat top. */
  top: number;
}

export interface SpireSpec {
  x: number;
  z: number;
  /** Ground height at the spire base (after the plinth is raised). */
  y: number;
  height: number;
  radius: number;
  /** Number of shards in the cluster. */
  shards: number;
  seed: number;
}

export interface OutcropSpec {
  x: number;
  z: number;
  radius: number;
  height: number;
}

export interface PoolSpec {
  x: number;
  z: number;
  radius: number;
  /** World Y of the frozen surface. */
  surfaceY: number;
}

/**
 * An impact crater. Every airless surface is *made* of these, and their absence
 * is why the basin photographed as coloured paper: a 4 m grid carries a 20 m
 * bowl easily, and a bowl with a raised rim is the one feature that gives a
 * flat plain both a value range and a cast shadow at a grazing key.
 *
 * Craters at or above `CRATER_MIN_RELIEF` are stamped into the height field as
 * real geometry, so the *light* shades them rather than a painted ring — which
 * means they read as depressions at every time of day instead of only at the
 * one sun bearing a baked decal was authored for. Everything smaller
 * contributes albedo alone, which is how the guaranteed-flat build pad gets its
 * value break-up without losing a millimetre of flatness.
 */
export interface CraterSpec {
  x: number;
  z: number;
  radius: number;
  /** Bowl depth at the centre, metres. */
  depth: number;
  /** 0 = ancient and subdued, 1 = fresh, with a bright turned-dust rim. */
  fresh: number;
  seed: number;
}

/** Craters at or above this radius (m) are cut into the height field. */
const CRATER_MIN_RELIEF = 9;

/**
 * A flat basalt shelf slab — a fractured plate of bedrock lying tilted on the
 * regolith. These are the third geology archetype: the surface was reading as a
 * monoculture of boulders and glowing cones, and a slab is the one shape that
 * says "this dust is only a few metres deep" at a glance.
 */
export interface SlabSpec {
  x: number;
  z: number;
  /** World Y of the slab's underside, seated on the finished field. */
  y: number;
  /** Plan half-extents along / across the long axis. */
  lengthR: number;
  widthR: number;
  /** Plan bearing of the long axis, radians. */
  angle: number;
  /** Radians of tilt about the across-axis. A level slab reads as a floor tile. */
  tilt: number;
  thickness: number;
  seed: number;
}

/**
 * A frost patch — volatiles that never see the sun, condensed out onto the
 * regolith. Rendered by the surface shader (`ice` weight), not by geometry, so
 * a patch costs nothing but carries the bible's `#cfe9ff` and a wide roughness
 * variance that catches the grazing key.
 */
export interface FrostSpec {
  x: number;
  z: number;
  radius: number;
  seed: number;
}

/** The four hero-formation archetypes that carry the park's framing. */
export type HeroFormKind = 'spur' | 'mesa' | 'shelf' | 'arch';

/**
 * A large landscape mass on the ring around the build plateau. These are the
 * composition elements: every camera azimuth gets at least one of them in the
 * midground, and the two flanking the canonical framing yaw are the near
 * occluders that give the frame a foreground plane.
 */
export interface HeroFormSpec {
  kind: HeroFormKind;
  /** Centre, world metres. */
  x: number;
  z: number;
  /** Ground height under the centre, sampled *after* the pad flatten. */
  baseY: number;
  /** Crest height above `baseY`. */
  height: number;
  /** Footprint half-extents along / across the plan axis. */
  lengthR: number;
  widthR: number;
  /** World-space direction of the long axis, radians, atan2(z, x) convention. */
  angle: number;
  /** Metres of rise across a tilted shelf, along +u. */
  tilt: number;
  seed: number;
}

/** Pier separation of an arch, as a fraction of `lengthR`. */
export const ARCH_GAP = 0.54;
/** Pier shoulder height, as a fraction of the arch's total height. */
export const ARCH_PIER = 0.58;

export interface TerrainMeta {
  seed: number;
  shelves: ShelfSpec[];
  spires: SpireSpec[];
  outcrops: OutcropSpec[];
  pools: PoolSpec[];
  slabs: SlabSpec[];
  frost: FrostSpec[];
  craters: CraterSpec[];
  heroForms: HeroFormSpec[];
  /** Per tile: 1 where the guaranteed-flat park pad is (keep scatter out). */
  parkMask: Uint8Array;
}

let meta: TerrainMeta = {
  seed: 0,
  shelves: [],
  spires: [],
  outcrops: [],
  pools: [],
  slabs: [],
  frost: [],
  craters: [],
  heroForms: [],
  parkMask: new Uint8Array(GRID_W * GRID_H),
};

/** The feature list produced by the last `generateTerrain()` call. */
export function getTerrainMeta(): TerrainMeta {
  return meta;
}

// ---------------------------------------------------------------------------
// Macro albedo field — the basin's *value* variation
// ---------------------------------------------------------------------------

/**
 * Three octaves of value variation at 220 m / 60 m / 18 m, remapped to a
 * 0.62–1.35 multiplier on the regolith vertex colour.
 *
 * This is the fix for the single most damaging measurement in the review: the
 * whole visible ground plane living inside a 33-value luminance band with 47 %
 * of the frame in one histogram bin. A surface with macro *noise* but no macro
 * *variation* photographs as coloured paper — a hundred metres of it is the
 * same brightness as the next hundred metres, so the eye reads it as a fill,
 * not a landscape. The three wavelengths are deliberately spread: 220 m is
 * basin-scale patchiness (whole regions of the floor light and dark), 60 m is
 * the drift/plate mottle, 18 m is the working grain that survives close up.
 *
 * The chunk field and the distant apron both call this at world coordinates, so
 * one continuous value field crosses the join.
 */
export function macroValue(wx: number, wz: number): number {
  const a = fbm2(wx / 220 + 4.1, wz / 220 - 7.3, 2, 2, 0.5, 77);
  const b = fbm2(wx / 60 + 11.7, wz / 60 + 3.9, 2, 2, 0.5, 909);
  const c = fbm2(wx / 18 - 5.2, wz / 18 + 8.6, 2, 2, 0.5, 313);
  const v = clamp01(0.5 + (a - 0.5) * 1.16 + (b - 0.5) * 0.78 + (c - 0.5) * 0.36);
  return 0.62 + v * 0.73;
}

/** The 18 m octave on its own, used by the shader to cross-fade pack scales. */
export function macroGrain(wx: number, wz: number): number {
  return fbm2(wx / 18 - 5.2, wz / 18 + 8.6, 2, 2, 0.5, 313);
}

/**
 * Slope darkening, as a multiplier on the vertex colour.
 *
 * Regolith slides off an incline and the plate underneath sits in its own
 * shade, so every face loses value regardless of which way the key is pointing.
 * `mix(1.0, 0.55, smoothstep(0.10, 0.45, slope))`.
 */
export function slopeDarken(slope: number): number {
  return 1 - 0.45 * smoothstep(0.10, 0.45, slope);
}

/** Slope magnitude (rise over run) around a grid *vertex*. */
export function vertexSlope(heights: Float32Array, ix: number, iz: number): number {
  const x0 = Math.max(0, ix - 1);
  const x1 = Math.min(GRID_W, ix + 1);
  const z0 = Math.max(0, iz - 1);
  const z1 = Math.min(GRID_H, iz + 1);
  const dx = (heights[vertKey(x1, iz)] - heights[vertKey(x0, iz)]) / ((x1 - x0) * TILE_SIZE || 1);
  const dz = (heights[vertKey(ix, z1)] - heights[vertKey(ix, z0)]) / ((z1 - z0) * TILE_SIZE || 1);
  return Math.sqrt(dx * dx + dz * dz);
}

// ---------------------------------------------------------------------------
// Hollow field — a cheap sky-occlusion proxy
// ---------------------------------------------------------------------------

/**
 * Per-vertex `h - boxBlur12m(h)`, in metres. Negative in hollows, positive on
 * crests, ~0 on the flat pad.
 *
 * Volatiles do not condense out on a dune crest. They survive where the sky is
 * occluded and the ground never sees a grazing sun — crater floors, rille
 * bottoms, the lee of a rim. Gating the frost weight on this instead of on a
 * free-standing noise field is the difference between frost that *means*
 * something topographically and the blotchy one-scale mask the review measured
 * sitting on crests and in troughs indiscriminately.
 */
const hollowField = new Float32Array((GRID_W + 1) * (GRID_H + 1));
const hollowScratch = new Float32Array((GRID_W + 1) * (GRID_H + 1));

/** 12 m separable box blur, then subtract. ~130 k ops; init only. */
function computeHollowField(heights: Float32Array): void {
  const VW = GRID_W + 1;
  const VH = GRID_H + 1;
  const R = 3; // 3 vertices either side = 12 m at TILE_SIZE 4
  const inv = 1 / (R * 2 + 1);
  for (let z = 0; z < VH; z++) {
    const row = z * VW;
    for (let x = 0; x < VW; x++) {
      let s = 0;
      for (let i = -R; i <= R; i++) {
        s += heights[row + clamp(x + i, 0, VW - 1)];
      }
      hollowScratch[row + x] = s * inv;
    }
  }
  for (let z = 0; z < VH; z++) {
    for (let x = 0; x < VW; x++) {
      let s = 0;
      for (let i = -R; i <= R; i++) {
        s += hollowScratch[clamp(z + i, 0, VH - 1) * VW + x];
      }
      hollowField[z * VW + x] = heights[z * VW + x] - s * inv;
    }
  }
}

/** Hollow term at a grid vertex, metres (negative = in a hollow). */
export function hollowAtVertex(ix: number, iz: number): number {
  return hollowField[clamp(iz, 0, GRID_H) * (GRID_W + 1) + clamp(ix, 0, GRID_W)];
}

/** Bilinear hollow term at world coordinates. */
export function hollowAt(wx: number, wz: number): number {
  const fx = clamp(wx / TILE_SIZE + HALF_W, 0, GRID_W);
  const fz = clamp(wz / TILE_SIZE + HALF_H, 0, GRID_H);
  const x0 = Math.floor(fx);
  const z0 = Math.floor(fz);
  const tx = fx - x0;
  const tz = fz - z0;
  const a = hollowAtVertex(x0, z0);
  const b = hollowAtVertex(x0 + 1, z0);
  const c = hollowAtVertex(x0, z0 + 1);
  const d = hollowAtVertex(x0 + 1, z0 + 1);
  return lerp(lerp(a, b, tx), lerp(c, d, tx), tz);
}

/**
 * Frost survival, 0..1 — `smoothstep(0, -0.8, hollow)`, i.e. nothing on a
 * crest, everything in a hollow 0.8 m or more below its own neighbourhood.
 */
export function frostGate(hollow: number): number {
  return smoothstep(0, -0.8, hollow);
}

// ---------------------------------------------------------------------------
// Crater albedo — bright turned rim, dark shadowed floor
// ---------------------------------------------------------------------------

/** Cell size of the crater lookup grid, metres. */
const CRATER_CELL = 48;
const CRATER_COLS = Math.ceil((GRID_W * TILE_SIZE) / CRATER_CELL) + 2;
let craterGrid: CraterSpec[][] = [];

function buildCraterGrid(): void {
  craterGrid = new Array(CRATER_COLS * CRATER_COLS);
  for (let i = 0; i < craterGrid.length; i++) craterGrid[i] = [];
  const span = HALF_W * TILE_SIZE;
  for (const c of meta.craters) {
    const reach = c.radius * 1.5;
    const c0 = clamp(Math.floor((c.x - reach + span) / CRATER_CELL), 0, CRATER_COLS - 1);
    const c1 = clamp(Math.floor((c.x + reach + span) / CRATER_CELL), 0, CRATER_COLS - 1);
    const r0 = clamp(Math.floor((c.z - reach + span) / CRATER_CELL), 0, CRATER_COLS - 1);
    const r1 = clamp(Math.floor((c.z + reach + span) / CRATER_CELL), 0, CRATER_COLS - 1);
    for (let r = r0; r <= r1; r++) {
      for (let cc = c0; cc <= c1; cc++) craterGrid[r * CRATER_COLS + cc].push(c);
    }
  }
}

/**
 * Albedo multiplier from every crater covering this point.
 *
 * The old crater pass was an outline ring with no interior — an ink circle
 * drawn on the surface. A real crater has three albedo zones: a fine, shadowed,
 * slightly compacted floor that is *darker*; a sharp break at the crest; and a
 * ring of freshly turned bright dust one texel outside it. Together with the
 * stamped bowl geometry, that is what makes it read as a hole rather than a
 * decal — and unlike a baked "far wall dark, near wall light" gradient, it
 * stays correct as the sun sweeps round.
 */
export function craterAlbedo(wx: number, wz: number): number {
  const span = HALF_W * TILE_SIZE;
  const cx = clamp(Math.floor((wx + span) / CRATER_CELL), 0, CRATER_COLS - 1);
  const cz = clamp(Math.floor((wz + span) / CRATER_CELL), 0, CRATER_COLS - 1);
  const cell = craterGrid[cz * CRATER_COLS + cx];
  if (!cell || cell.length === 0) return 1;
  let mul = 1;
  for (const c of cell) {
    const dx = wx - c.x;
    const dz = wz - c.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d > c.radius * 1.5) continue;
    // Ragged plan: a perfect circle is exactly what makes a crater read as an
    // ink ring, and it is also what makes the repeat visible.
    const wob =
      (fbm2(wx / 7.5 + c.seed * 0.017, wz / 7.5 - c.seed * 0.011, 2, 2, 0.5, 1301) - 0.5) * 0.30;
    const q = (d / c.radius) * (1 + wob);
    const floorT = 1 - smoothstep(0.28, 0.88, q);
    mul *= 1 - (0.26 + 0.12 * c.fresh) * floorT;
    const rim = smoothstep(0.86, 1.00, q) * (1 - smoothstep(1.05, 1.32, q));
    mul *= 1 + (0.18 + 0.17 * c.fresh) * rim;
  }
  return clamp(mul, 0.45, 1.62);
}

// ---------------------------------------------------------------------------
// Height field
// ---------------------------------------------------------------------------

/** Dune bearing. Chosen to run across the canonical framing, not along it. */
const DUNE_COS = Math.cos(0.62);
const DUNE_SIN = Math.sin(0.62);

/**
 * Aeolian ripple field over the crater floor: long, low, warped transverse
 * dunes with sharp crests and soft troughs.
 *
 * This is the basin's macro *value* variation. A grazing key light catches the
 * crests and drops the troughs cold, which is the difference between a floor
 * that photographs as landscape and one that photographs as grey paper. The
 * amplitude is picked so that after `flattenForPark` — which keeps h * 0.2
 * inside the pad — the buildable ground still carries ~0.55 m of relief: read-
 * able at a grazing sun, an order of magnitude below anything a foundation or
 * a path could notice.
 */
function duneField(wx: number, wz: number, d: number, seed: number): number {
  const inBasin = 1 - smoothstep(0.86, 1.26, d);
  if (inBasin <= 0) return 0;
  const warp = (fbm2(wx / 118 + 3.4, wz / 118 - 8.1, 3, 2, 0.5, seed + 151) - 0.5) * 62;
  const u = wx * DUNE_COS + wz * DUNE_SIN + warp;
  const v = -wx * DUNE_SIN + wz * DUNE_COS;
  // Two beats, so the field carries both a long swell and a working ripple.
  const crest = Math.sin(u * (TAU / 47)) * 0.6 + Math.sin(u * (TAU / 123) + 1.7) * 0.4;
  // Dunes die and restart along their length instead of running to the horizon.
  const along = 0.34 + 0.66 * fbm2(v / 78 + 12.5, u / 240 - 4.2, 3, 2, 0.5, seed + 197);
  // Sharp windward crest, long slack trough.
  const shaped = crest >= 0 ? Math.pow(crest, 1.4) : -Math.pow(-crest, 0.8) * 0.66;
  return shaped * along * 2.9 * inBasin;
}

/** Base geology: undulation + crater + ejecta rays + ridged uplands + dunes. */
function baseHeight(wx: number, wz: number, seed: number): number {
  const d = basinDistance(wx, wz, seed);

  let h = craterProfile(d);

  // General undulation, suppressed across the crater floor.
  const relief = 0.18 + 0.82 * smoothstep(0.72, 1.08, d);
  h += (fbm2(wx / 96, wz / 96, 4, 2, 0.5, seed + 3) - 0.5) * 7.5 * relief;
  h += (fbm2(wx / 27, wz / 27, 3, 2, 0.5, seed + 17) - 0.5) * 2.2 * relief;
  h += (fbm2(wx / 8.5, wz / 8.5, 2, 2, 0.5, seed + 29) - 0.5) * 0.7 * relief;
  h += duneField(wx, wz, d, seed);

  // Ejecta rays: radial streaks thrown out over the rim.
  const ang = Math.atan2(wz, wx);
  const ray = fbm2(Math.cos(ang) * 2.6 + 13.1, Math.sin(ang) * 2.6 - 4.7, 3, 2, 0.5, seed + 61);
  const rayBand = smoothstep(0.96, 1.13, d) * (1 - smoothstep(1.28, 2.0, d));
  h += (ray - 0.42) * 7.2 * rayBand;

  // Ridged uplands beyond the apron: two scales so ranges have shoulders.
  const upland = smoothstep(1.04, 1.8, d);
  h += ridge2(wx / 150, wz / 150, 3, seed + 71) * 17 * upland;
  h += ridge2(wx / 58, wz / 58, 4, seed + 89) * 9 * upland * upland;

  return h;
}

/** Full height including shelves, outcrops, spire plinths and pools. */
function featureHeight(wx: number, wz: number, seed: number): number {
  let h = baseHeight(wx, wz, seed);

  // --- crystal shelves: flat tops, sharp faces -----------------------------
  for (const s of meta.shelves) {
    const dx = wx - s.x;
    const dz = wz - s.z;
    const dist = Math.sqrt(dx * dx + dz * dz);
    if (dist > s.radius * 1.5) continue;
    // Irregular plan so it does not read as a stamped cylinder.
    const wob = (fbm2(wx / 19 + 41, wz / 19 - 17, 3, 2, 0.5, seed + 211) - 0.5) * s.radius * 0.34;
    const r = s.radius + wob;
    // Narrow falloff => sharp face; the top stays perfectly flat.
    const m = 1 - smoothstep(r - 5.5, r + 1.5, dist);
    if (m <= 0) continue;
    h = lerp(h, s.top, m);
  }

  // --- basalt outcrops: lumpy positive masses ------------------------------
  for (const o of meta.outcrops) {
    const dx = wx - o.x;
    const dz = wz - o.z;
    const dist = Math.sqrt(dx * dx + dz * dz);
    if (dist > o.radius * 1.35) continue;
    const lump = 0.55 + 0.45 * ridge2(wx / 11 + 3, wz / 11 - 8, 3, seed + 307);
    const m = 1 - smoothstep(o.radius * 0.25, o.radius * 1.2, dist);
    h += o.height * m * m * lump;
  }

  // --- spire plinths -------------------------------------------------------
  for (const p of meta.spires) {
    const dx = wx - p.x;
    const dz = wz - p.z;
    const dist = Math.sqrt(dx * dx + dz * dz);
    const rr = p.radius * 4.2;
    if (dist > rr) continue;
    const m = 1 - smoothstep(rr * 0.2, rr, dist);
    h += 3.4 * m * m;
  }

  // --- frozen methane pools: flat-bottomed hollows with a frost lip --------
  for (const p of meta.pools) {
    const dx = wx - p.x;
    const dz = wz - p.z;
    const dist = Math.sqrt(dx * dx + dz * dz);
    if (dist > p.radius * 1.9) continue;
    const lip = (1 - smoothstep(p.radius * 0.95, p.radius * 1.6, dist)) *
      smoothstep(p.radius * 0.6, p.radius * 1.05, dist);
    h += lip * 0.9;
    const bowl = 1 - smoothstep(p.radius * 0.42, p.radius * 1.18, dist);
    h = lerp(h, p.surfaceY - 0.35, bowl);
  }

  return h;
}

// ---------------------------------------------------------------------------
// Feature placement
// ---------------------------------------------------------------------------

/** True if (x,z) would sit on the entrance approach. */
function onCorridor(wx: number, wz: number, pad: number): boolean {
  return wz > 60 && Math.abs(wx - ENTRANCE_X) < CORRIDOR_FEATHER + pad;
}

/** True if the point is inside the guaranteed-flat park pad (plus margin). */
function onParkPad(wx: number, wz: number, pad: number): boolean {
  return Math.abs(wx) < PARK_HALF + pad && Math.abs(wz) < PARK_HALF + pad;
}

function fitsGrid(wx: number, wz: number, pad: number): boolean {
  const lim = HALF_W * TILE_SIZE - pad;
  return Math.abs(wx) < lim && Math.abs(wz) < lim;
}

function buildMeta(seed: number): TerrainMeta {
  const rng = new Rng((seed ^ 0x51ed3c7) >>> 0 || 7);
  const heroForms = buildHeroForms(seed);
  /** True if (x,z) falls inside a hero formation's footprint plus margin. */
  const onHero = (wx: number, wz: number, pad: number): boolean => {
    for (const f of heroForms) {
      const dx = wx - f.x;
      const dz = wz - f.z;
      const ca = Math.cos(f.angle);
      const sa = Math.sin(f.angle);
      const u = dx * ca + dz * sa;
      const v = -dx * sa + dz * ca;
      if (Math.hypot(u / (f.lengthR + pad), v / (f.widthR + pad)) < 1.35) return true;
    }
    return false;
  };
  const shelves: ShelfSpec[] = [];
  const spires: SpireSpec[] = [];
  const outcrops: OutcropSpec[] = [];
  const pools: PoolSpec[] = [];
  const slabs: SlabSpec[] = [];
  const frost: FrostSpec[] = [];
  const craters: CraterSpec[] = [];

  // --- crystal shelves ------------------------------------------------------
  const shelfCount = 5;
  for (let i = 0; i < shelfCount; i++) {
    for (let attempt = 0; attempt < 24; attempt++) {
      const ang = (i / shelfCount) * TAU + rng.range(-0.34, 0.34) + 0.55;
      const r = rng.range(150, 200);
      const radius = rng.range(24, 40);
      const x = Math.cos(ang) * r;
      const z = Math.sin(ang) * r;
      if (!fitsGrid(x, z, radius + 8)) continue;
      if (onCorridor(x, z, radius)) continue;
      if (onParkPad(x, z, radius)) continue;
      // A flat-topped shelf would saw the crest off a hero mass.
      if (onHero(x, z, radius)) continue;
      const base = baseHeight(x, z, seed);
      shelves.push({ x, z, radius, top: base + rng.range(5.5, 11) });
      break;
    }
  }

  // --- crystal spires: two on shelves, the rest out in the uplands ---------
  const spireCount = 4 + (rng.bool(0.5) ? 1 : 0);
  for (let i = 0; i < spireCount; i++) {
    if (i < 2 && shelves.length > i) {
      const s = shelves[i];
      const a = rng.range(0, TAU);
      const rr = rng.range(0, s.radius * 0.45);
      spires.push({
        x: s.x + Math.cos(a) * rr,
        z: s.z + Math.sin(a) * rr,
        y: s.top,
        height: rng.range(22, 34),
        radius: rng.range(3.6, 6.0),
        shards: rng.int(5, 7),
        seed: rng.int(1, 1 << 28),
      });
      continue;
    }
    for (let attempt = 0; attempt < 24; attempt++) {
      const ang = rng.range(0, TAU);
      const r = rng.range(140, 190);
      const x = Math.cos(ang) * r;
      const z = Math.sin(ang) * r;
      if (!fitsGrid(x, z, 26)) continue;
      if (onCorridor(x, z, 18)) continue;
      if (onParkPad(x, z, 12)) continue;
      spires.push({
        x,
        z,
        y: baseHeight(x, z, seed) + 3.4,
        height: rng.range(18, 30),
        radius: rng.range(3.0, 4.8),
        shards: rng.int(4, 7),
        seed: rng.int(1, 1 << 28),
      });
      break;
    }
  }

  // --- basalt outcrops ------------------------------------------------------
  const outcropCount = 11;
  for (let i = 0; i < outcropCount; i++) {
    for (let attempt = 0; attempt < 20; attempt++) {
      const ang = rng.range(0, TAU);
      const r = rng.range(126, 195);
      const x = Math.cos(ang) * r;
      const z = Math.sin(ang) * r;
      const radius = rng.range(9, 20);
      if (!fitsGrid(x, z, radius + 6)) continue;
      if (onCorridor(x, z, radius)) continue;
      if (onParkPad(x, z, radius * 0.5)) continue;
      outcrops.push({ x, z, radius, height: rng.range(4.5, 11) });
      break;
    }
  }

  // --- frozen methane pools -------------------------------------------------
  const poolCount = 4;
  for (let i = 0; i < poolCount; i++) {
    for (let attempt = 0; attempt < 28; attempt++) {
      const ang = rng.range(0, TAU);
      const r = i < 2 ? rng.range(118, 138) : rng.range(150, 182);
      const x = Math.cos(ang) * r;
      const z = Math.sin(ang) * r;
      const radius = rng.range(8, 16);
      if (!fitsGrid(x, z, radius + 10)) continue;
      if (onCorridor(x, z, radius + 6)) continue;
      if (onParkPad(x, z, radius)) continue;
      // Volatiles pool in hollows, never on the flank of a hero mass.
      if (onHero(x, z, radius)) continue;
      // Only settle in genuine low ground.
      const base = baseHeight(x, z, seed);
      const around =
        baseHeight(x + radius * 2, z, seed) +
        baseHeight(x - radius * 2, z, seed) +
        baseHeight(x, z + radius * 2, seed) +
        baseHeight(x, z - radius * 2, seed);
      if (base > around * 0.25 + 1.2) continue;
      pools.push({ x, z, radius, surfaceY: base - rng.range(1.6, 3.0) });
      break;
    }
  }

  // --- basalt shelf slabs ---------------------------------------------------
  // Bedrock plates, always tilted, clustered in loose fields so they read as
  // one fractured sheet rather than as litter. Same seeded placement loop as
  // every other archetype, so the moon stays identical between sessions.
  const SLAB_FIELDS = 9;
  for (let f = 0; f < SLAB_FIELDS; f++) {
    let fx = 0;
    let fz = 0;
    let ok = false;
    for (let attempt = 0; attempt < 24 && !ok; attempt++) {
      const ang = (f / SLAB_FIELDS) * TAU + rng.range(-0.5, 0.5);
      const r = rng.range(118, 200);
      fx = Math.cos(ang) * r;
      fz = Math.sin(ang) * r;
      if (!fitsGrid(fx, fz, 34)) continue;
      if (onCorridor(fx, fz, 22)) continue;
      if (onParkPad(fx, fz, 10)) continue;
      ok = true;
    }
    if (!ok) continue;
    // One bearing for the whole field: fractured bedrock shares a grain.
    const grain = rng.range(0, TAU);
    const n = rng.int(3, 6);
    for (let i = 0; i < n; i++) {
      const a = rng.range(0, TAU);
      const rr = rng.range(0, 22);
      const x = fx + Math.cos(a) * rr;
      const z = fz + Math.sin(a) * rr;
      const lengthR = rng.range(3.4, 8.6);
      if (!fitsGrid(x, z, lengthR + 6)) continue;
      if (onCorridor(x, z, lengthR)) continue;
      if (onParkPad(x, z, lengthR)) continue;
      let inPool = false;
      for (const p of pools) {
        if (Math.hypot(x - p.x, z - p.z) < p.radius * 1.5) { inPool = true; break; }
      }
      if (inPool) continue;
      slabs.push({
        x,
        z,
        y: 0,
        lengthR,
        widthR: lengthR * rng.range(0.46, 0.82),
        angle: grain + rng.range(-0.5, 0.5),
        // Never level: a flat plate photographs as a floor tile.
        tilt: rng.range(0.10, 0.36) * (rng.bool() ? 1 : -1),
        thickness: rng.range(0.45, 1.5),
        seed: rng.int(1, 1 << 28),
      });
    }
  }

  // --- frost patches --------------------------------------------------------
  // Volatiles only survive where the sky is occluded, so a candidate has to sit
  // measurably below its own surroundings before it is accepted. The render
  // pass gates the weight smoothly on the finished hollow field as well; this
  // pass just stops the *centres* from landing on dune crests.
  const FROST_COUNT = 20;
  for (let i = 0; i < FROST_COUNT; i++) {
    for (let attempt = 0; attempt < 30; attempt++) {
      const ang = rng.range(0, TAU);
      const r = rng.range(96, 205);
      const x = Math.cos(ang) * r;
      const z = Math.sin(ang) * r;
      const radius = rng.range(7, 19);
      if (!fitsGrid(x, z, radius + 6)) continue;
      if (onCorridor(x, z, radius)) continue;
      if (onParkPad(x, z, radius * 0.4)) continue;
      const here = baseHeight(x, z, seed);
      const ring =
        (baseHeight(x + 14, z, seed) +
          baseHeight(x - 14, z, seed) +
          baseHeight(x, z + 14, seed) +
          baseHeight(x, z - 14, seed)) * 0.25;
      // Last few attempts relax the test so the count never collapses.
      const need = attempt < 22 ? 0.45 : 0.0;
      if (here > ring - need) continue;
      frost.push({ x, z, radius, seed: rng.int(1, 1 << 28) });
      break;
    }
  }

  // --- impact craters -------------------------------------------------------
  // A power-law size draw over the whole map. The big ones become geometry and
  // give the plain its cast shadows; the small ones stay albedo and give it its
  // grain. Nothing is rejected on the park pad — a crater there contributes
  // colour only, so the guaranteed-flat contract is untouched.
  const CRATER_COUNT = 210;
  const span = HALF_W * TILE_SIZE - 6;
  for (let i = 0; i < CRATER_COUNT; i++) {
    const x = rng.range(-span, span);
    const z = rng.range(-span, span);
    // Many small, few large.
    const radius = 4.5 + 26 * Math.pow(rng.next(), 2.35);
    if (onCorridor(x, z, radius * 0.4) && radius > CRATER_MIN_RELIEF) continue;
    if (onHero(x, z, radius * 0.5) && radius > CRATER_MIN_RELIEF) continue;
    let inPool = false;
    for (const p of pools) {
      if (Math.hypot(x - p.x, z - p.z) < p.radius * 1.4) { inPool = true; break; }
    }
    if (inPool) continue;
    craters.push({
      x,
      z,
      radius,
      depth: radius * rng.range(0.10, 0.17),
      fresh: Math.pow(rng.next(), 2.2),
      seed: rng.int(1, 1 << 28),
    });
  }

  // Crystal verticals on the two hero shelves, so the ring silhouette has a
  // spike as well as slabs. `generateTerrain` re-seats the Y afterwards.
  for (const f of heroForms) {
    if (f.kind !== 'shelf') continue;
    spires.push({
      x: f.x + Math.cos(f.angle) * f.lengthR * 0.34,
      z: f.z + Math.sin(f.angle) * f.lengthR * 0.34,
      y: 0,
      height: rng.range(19, 27),
      radius: rng.range(3.2, 4.6),
      shards: rng.int(4, 6),
      seed: rng.int(1, 1 << 28),
    });
  }

  return {
    seed,
    shelves,
    spires,
    outcrops,
    pools,
    slabs,
    frost,
    craters,
    heroForms,
    parkMask: new Uint8Array(GRID_W * GRID_H),
  };
}

/**
 * Cut the big craters into the height field: parabolic bowl, sharp crest, a
 * raised ejecta rim that falls away outside it. Guarded off the build pad and
 * the entrance approach so no crater can ever eat buildable ground.
 */
function stampCraters(heights: Float32Array, seed: number): void {
  for (const c of meta.craters) {
    if (c.radius < CRATER_MIN_RELIEF) continue;
    const reach = c.radius * 1.4 + TILE_SIZE;
    const ix0 = Math.max(0, Math.floor((c.x - reach) / TILE_SIZE + HALF_W));
    const ix1 = Math.min(GRID_W, Math.ceil((c.x + reach) / TILE_SIZE + HALF_W));
    const iz0 = Math.max(0, Math.floor((c.z - reach) / TILE_SIZE + HALF_H));
    const iz1 = Math.min(GRID_H, Math.ceil((c.z + reach) / TILE_SIZE + HALF_H));
    for (let iz = iz0; iz <= iz1; iz++) {
      const wz = (iz - HALF_H) * TILE_SIZE;
      for (let ix = ix0; ix <= ix1; ix++) {
        const wx = (ix - HALF_W) * TILE_SIZE;
        const guard = padGuard(wx, wz) * corridorGuard(wx, wz);
        if (guard <= 0.001) continue;
        const dx = wx - c.x;
        const dz = wz - c.z;
        const wob =
          (fbm2(wx / 7.5 + c.seed * 0.017, wz / 7.5 - c.seed * 0.011, 2, 2, 0.5, seed + 1301) - 0.5) *
          0.30;
        const q = (Math.hypot(dx, dz) / c.radius) * (1 + wob);
        let dh = 0;
        if (q < 0.88) {
          const t = q / 0.88;
          dh = -c.depth * (1 - t * t);
        } else if (q < 1.30) {
          dh = c.depth * 0.40 * Math.sin(((q - 0.88) / 0.42) * Math.PI);
        } else {
          continue;
        }
        heights[vertKey(ix, iz)] += dh * guard;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Hero geology — the composition ring
// ---------------------------------------------------------------------------

/**
 * Authored, not scattered. The crater floor is a 208 m flat pad by contract,
 * so the only ground that may carry a large mass is the annulus just outside
 * it — and that annulus is exactly where the scripted cameras sit. Ten
 * stations ring the plateau on a 132-156 m radius:
 *
 *  * Bearings 206 and 243 flank the canonical framing yaw. From the hero and
 *    skyline vantages they sit 50-60 m off the lens and enter the frame from
 *    the left and right edges — the near occluders the frame was missing.
 *  * Bearings 344 / 22 / 62 / 112 land across the far rim, spread over the
 *    horizon so the skyline has four separated masses rather than one band.
 *  * The rest close the ring, so an orbiting player never finds an azimuth
 *    with nothing but dust in the midground.
 *
 * Bearing is atan2(z, x) in degrees. Every footprint is masked out below a
 * Chebyshev radius of 106 m, so the build plateau is untouched by construction
 * rather than by luck.
 */
interface HeroStation {
  bearing: number;
  radius: number;
  kind: HeroFormKind;
  height: number;
  lengthR: number;
  widthR: number;
  /** Long-axis bearing, degrees. */
  axis: number;
  tilt: number;
}

const HERO_STATIONS: readonly HeroStation[] = [
  // --- the two near framing masses ----------------------------------------
  { bearing: 243, radius: 134, kind: 'spur', height: 38, lengthR: 35, widthR: 15, axis: 82, tilt: 0 },
  { bearing: 206, radius: 139, kind: 'mesa', height: 34, lengthR: 31, widthR: 23, axis: 12, tilt: 0 },
  // --- ring closure --------------------------------------------------------
  { bearing: 274, radius: 131, kind: 'shelf', height: 24, lengthR: 33, widthR: 21, axis: 155, tilt: 8 },
  { bearing: 176, radius: 132, kind: 'spur', height: 26, lengthR: 30, widthR: 12, axis: 40, tilt: 0 },
  { bearing: 313, radius: 156, kind: 'mesa', height: 20, lengthR: 26, widthR: 21, axis: 0, tilt: 0 },
  { bearing: 142, radius: 141, kind: 'spur', height: 24, lengthR: 28, widthR: 12, axis: 106, tilt: 0 },
  // --- the far skyline -----------------------------------------------------
  { bearing: 344, radius: 147, kind: 'shelf', height: 29, lengthR: 34, widthR: 23, axis: 70, tilt: -9 },
  { bearing: 112, radius: 144, kind: 'mesa', height: 27, lengthR: 27, widthR: 23, axis: 0, tilt: 0 },
  { bearing: 62, radius: 151, kind: 'arch', height: 39, lengthR: 38, widthR: 13, axis: 140, tilt: 0 },
  { bearing: 22, radius: 156, kind: 'spur', height: 34, lengthR: 36, widthR: 14, axis: 116, tilt: 0 },
];

const DEG = Math.PI / 180;

function buildHeroForms(seed: number): HeroFormSpec[] {
  const rng = new Rng((seed ^ 0x2b7f1d3) >>> 0 || 13);
  const out: HeroFormSpec[] = [];
  for (const s of HERO_STATIONS) {
    const b = s.bearing * DEG + rng.range(-0.035, 0.035);
    const r = s.radius * rng.range(0.97, 1.03);
    const x = Math.cos(b) * r;
    const z = Math.sin(b) * r;
    if (!fitsGrid(x, z, s.lengthR + 10)) continue;
    out.push({
      kind: s.kind,
      x,
      z,
      baseY: 0,
      height: s.height * rng.range(0.94, 1.06),
      lengthR: s.lengthR,
      widthR: s.widthR,
      angle: s.axis * DEG + rng.range(-0.08, 0.08),
      tilt: s.tilt,
      seed: rng.int(1, 1 << 28),
    });
  }
  return out;
}

/**
 * 0 across the guaranteed-flat pad, 1 clear of it. The 14 m ramp is deliberate:
 * a hero mass rising 25 m over it is a 60-degree inner wall, which is the
 * amphitheatre read we want, and it means no formation can ever creep onto
 * buildable ground.
 */
function padGuard(wx: number, wz: number): number {
  return smoothstep(PARK_HALF + 2, PARK_HALF + 16, Math.max(Math.abs(wx), Math.abs(wz)));
}

/** 0 on the entrance approach, 1 clear of it. */
function corridorGuard(wx: number, wz: number): number {
  if (wz < 40) return 1;
  const across = smoothstep(CORRIDOR_HALF + 7, CORRIDOR_FEATHER + 24, Math.abs(wx - ENTRANCE_X));
  return 1 - (1 - across) * smoothstep(40, 78, wz);
}

/**
 * The hero formation owning this ground, and how far into it we are (0 at the
 * rim of the footprint, 1 at the centre). The shelves only turn crystal across
 * their crown — an emissive slab the full size of the footprint reads as a
 * backlit swimming pool rather than an outcrop.
 */
export function heroFormAt(wx: number, wz: number): { form: HeroFormSpec; core: number } | null {
  for (const f of meta.heroForms) {
    const dx = wx - f.x;
    const dz = wz - f.z;
    const ca = Math.cos(f.angle);
    const sa = Math.sin(f.angle);
    const u = dx * ca + dz * sa;
    const v = -dx * sa + dz * ca;
    const e = Math.hypot(u / f.lengthR, v / f.widthR);
    if (e < 1.05) return { form: f, core: 1 - clamp01(e / 1.05) };
  }
  return null;
}

/**
 * Stamps the hero ring into the finished height field.
 *
 * Runs *after* `flattenForPark` on purpose — the pad feather reaches out to
 * 132 m and would otherwise flatten the inner half of the ring back into the
 * basin. Each form only touches the vertices inside its own bounding box, so
 * the whole pass is a few thousand samples.
 */
function stampHeroForms(heights: Float32Array, seed: number): void {
  for (const f of meta.heroForms) {
    f.baseY = sampleField(heights, f.x, f.z);

    const ca = Math.cos(f.angle);
    const sa = Math.sin(f.angle);
    const reach = Math.max(f.lengthR, f.widthR) * 1.75 + TILE_SIZE;
    const ix0 = Math.max(0, Math.floor((f.x - reach) / TILE_SIZE + HALF_W));
    const ix1 = Math.min(GRID_W, Math.ceil((f.x + reach) / TILE_SIZE + HALF_W));
    const iz0 = Math.max(0, Math.floor((f.z - reach) / TILE_SIZE + HALF_H));
    const iz1 = Math.min(GRID_H, Math.ceil((f.z + reach) / TILE_SIZE + HALF_H));

    const gap = f.lengthR * ARCH_GAP;
    const pierTop = f.baseY + f.height * ARCH_PIER;

    for (let iz = iz0; iz <= iz1; iz++) {
      const wz = (iz - HALF_H) * TILE_SIZE;
      for (let ix = ix0; ix <= ix1; ix++) {
        const wx = (ix - HALF_W) * TILE_SIZE;
        const guard = padGuard(wx, wz) * corridorGuard(wx, wz);
        if (guard <= 0.001) continue;

        const dx = wx - f.x;
        const dz = wz - f.z;
        const u = dx * ca + dz * sa;
        const v = -dx * sa + dz * ca;

        const k = vertKey(ix, iz);
        const h = heights[k];
        // Break every plan outline, at two scales, so nothing reads as a
        // stamped ellipse and no two formations share a profile.
        const wob =
          (fbm2(wx / 17 + f.seed * 0.013, wz / 17 - f.seed * 0.007, 3, 2, 0.5, seed + 821) - 0.5) *
            0.34 +
          (fbm2(wx / 6.5 - f.seed * 0.021, wz / 6.5 + f.seed * 0.005, 2, 2, 0.5, seed + 823) - 0.5) *
            0.11;
        // Columnar fracture: a coarse blocky break-up of the crest, which is
        // what stops a mass reading as a melted sandcastle.
        const frac =
          0.80 +
          0.20 *
            Math.pow(
              fbm2(wx / 9.5 + f.seed * 0.03, wz / 9.5 - f.seed * 0.017, 2, 2, 0.5, seed + 827),
              0.6,
            ) *
            2;
        // Slabs keep most of their flat top; only spurs get the full fracture.
        const fracSoft = 1 + (frac - 1) * 0.45;

        if (f.kind === 'spur') {
          const e = Math.hypot(u / f.lengthR, v / f.widthR) * (1 + wob);
          if (e >= 1.45) continue;
          // Flat-shouldered core: the flanks fall away hard, no dome.
          const core = Math.pow(1 - smoothstep(0.42, 1.0, e), 0.68);
          // Two or three pinnacles along the crest instead of one long loaf.
          const pin = 0.52 + 0.48 * Math.abs(Math.sin((u / f.lengthR) * 2.6 + f.seed * 0.11));
          // Knife the crest across the short axis.
          const knife = 1 - 0.5 * Math.min(1, Math.abs(v) / f.widthR);
          // A horn at one end: the sharp vertical that gives the ring rhythm.
          const hornU = (u - f.lengthR * 0.54) / (f.widthR * 0.44);
          const hornV = v / (f.widthR * 0.40);
          const horn = Math.pow(1 - smoothstep(0.12, 1.0, Math.hypot(hornU, hornV) * (1 + wob)), 0.8);
          heights[k] =
            h +
            f.height * core * pin * knife * frac * guard +
            f.height * 0.72 * horn * guard +
            f.height *
              0.11 *
              (1 -
                smoothstep(
                  0.45,
                  1.0,
                  Math.hypot(u / (f.lengthR * 1.35), v / (f.widthR * 2.1)),
                )) *
              guard;
          continue;
        }

        if (f.kind === 'mesa' || f.kind === 'shelf') {
          const e = Math.hypot(u / f.lengthR, v / f.widthR) * (1 + wob);
          if (e >= 1.45) continue;
          const top =
            f.baseY + f.height * fracSoft + (f.kind === 'shelf' ? (f.tilt * u) / f.lengthR : 0);
          // ~60 degree wall: steep enough to force the shader's basalt rule and
          // to throw a hard shadow, shallow enough to survive a 4 m grid.
          const m = 1 - smoothstep(f.kind === 'shelf' ? 0.72 : 0.80, 1.0, e);
          let nh = h;
          if (m > 0 && top > h) nh = h + (top - h) * m * guard;
          // Upper tier: two steps in the silhouette rather than one slab.
          const tier = f.baseY + f.height * (f.kind === 'shelf' ? 1.16 : 1.3) * fracSoft;
          const mt = 1 - smoothstep(0.16, 0.46, e * (1 + wob * 0.6));
          if (mt > 0 && tier > nh) nh = nh + (tier - nh) * mt * guard;
          // Talus: a tight debris collar, not a wide cone.
          nh += f.height * 0.13 * (1 - smoothstep(0.98, 1.4, e)) * guard;
          heights[k] = nh;
          continue;
        }

        // --- arch: one fin with a window; the span is geometry in Terrain.ts -
        let nh = h;
        // The fin the arch is cut from.
        const ef = Math.hypot(u / f.lengthR, v / f.widthR) * (1 + wob);
        if (ef < 1.4) {
          const fin = f.baseY + f.height * 0.52 * fracSoft;
          const m = 1 - smoothstep(0.42, 1.0, ef);
          if (m > 0 && fin > nh) nh = nh + (fin - nh) * m * guard;
          nh += f.height * 0.1 * (1 - smoothstep(0.95, 1.38, ef)) * guard;
        }
        // Two piers, one either side of the window.
        for (let p = 0; p < 2; p++) {
          const du = u - (p === 0 ? -gap : gap);
          const e = Math.hypot(du / (f.widthR * 1.2), v / f.widthR) * (1 + wob);
          if (e >= 1.4) continue;
          const m = 1 - smoothstep(0.5, 1.0, e);
          const t = f.baseY + (pierTop - f.baseY) * fracSoft;
          if (m > 0 && t > nh) nh = nh + (t - nh) * m * guard;
        }
        // Cut the window back out between them.
        const win = 1 - smoothstep(0.25, 1.0, Math.hypot(u / (gap * 0.72), v / (f.widthR * 1.5)));
        if (win > 0) {
          const floor = f.baseY + f.height * 0.14;
          if (floor < nh) nh = nh + (floor - nh) * win * guard;
        }
        heights[k] = nh;
      }
    }

    // Re-seat on the finished mass so the renderer can hang the arch span.
    f.baseY = sampleField(heights, f.x, f.z);
  }
}

// ---------------------------------------------------------------------------
// The rille — the frame's leading line
// ---------------------------------------------------------------------------

interface RilleNode {
  x: number;
  z: number;
  w: number;
  depth: number;
}

/**
 * A collapsed lava tube running down off the uplands, through the crater rim
 * and out to die on the basin floor. It is aimed along the canonical framing
 * bearing on purpose: from the hero and skyline vantages it runs away from the
 * lens down the middle of the frame, which is the leading line the composition
 * had none of. It also notches the rim, so the horizon silhouette has a break.
 */
function buildRille(seed: number): RilleNode[] {
  const nodes: RilleNode[] = [];
  const N = 30;
  for (let i = 0; i < N; i++) {
    const t = i / (N - 1);
    const r = 244 - 96 * t;
    const b = 0.733 + Math.sin(t * 3.9 + 0.55) * 0.13 - t * 0.06 +
      (fbm2(t * 5.1, 3.3, 2, 2, 0.5, seed + 977) - 0.5) * 0.08;
    nodes.push({
      x: Math.cos(b) * r,
      z: Math.sin(b) * r,
      w: 9 + 10 * (1 - t),
      depth: 1.6 + 8.4 * (1 - smoothstep(0.5, 1.0, t)),
    });
  }
  return nodes;
}

function stampRille(heights: Float32Array, seed: number): void {
  const nodes = buildRille(seed);
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x - n.w * 2.2);
    maxX = Math.max(maxX, n.x + n.w * 2.2);
    minZ = Math.min(minZ, n.z - n.w * 2.2);
    maxZ = Math.max(maxZ, n.z + n.w * 2.2);
  }
  const ix0 = Math.max(0, Math.floor(minX / TILE_SIZE + HALF_W));
  const ix1 = Math.min(GRID_W, Math.ceil(maxX / TILE_SIZE + HALF_W));
  const iz0 = Math.max(0, Math.floor(minZ / TILE_SIZE + HALF_H));
  const iz1 = Math.min(GRID_H, Math.ceil(maxZ / TILE_SIZE + HALF_H));

  for (let iz = iz0; iz <= iz1; iz++) {
    const wz = (iz - HALF_H) * TILE_SIZE;
    for (let ix = ix0; ix <= ix1; ix++) {
      const wx = (ix - HALF_W) * TILE_SIZE;
      const guard = padGuard(wx, wz) * corridorGuard(wx, wz);
      if (guard <= 0.001) continue;

      // Nearest point on the polyline, and the channel section there.
      let best = Infinity;
      let bw = 12;
      let bd = 6;
      for (let i = 0; i < nodes.length - 1; i++) {
        const a = nodes[i];
        const b = nodes[i + 1];
        const ex = b.x - a.x;
        const ez = b.z - a.z;
        const len2 = ex * ex + ez * ez || 1;
        const t = clamp01(((wx - a.x) * ex + (wz - a.z) * ez) / len2);
        const px = a.x + ex * t;
        const pz = a.z + ez * t;
        const dd = Math.hypot(wx - px, wz - pz);
        if (dd < best) {
          best = dd;
          bw = lerp(a.w, b.w, t);
          bd = lerp(a.depth, b.depth, t);
        }
      }
      const wobble = (fbm2(wx / 21 + 6.1, wz / 21 - 3.7, 3, 2, 0.5, seed + 1013) - 0.5) * 0.34;
      const q = (best / bw) * (1 + wobble);
      if (q >= 1.9) continue;

      const k = vertKey(ix, iz);
      // Flat-ish floor, steep walls.
      const cut = 1 - smoothstep(0.42, 1.0, q);
      // Spoil levees along the lip.
      const lip = (1 - smoothstep(1.0, 1.75, q)) * smoothstep(0.86, 1.12, q);
      heights[k] += (-bd * cut + bd * 0.16 * lip) * guard;
    }
  }
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/** Height the entrance approach should sit at for a given world z. */
function corridorY(wz: number): number {
  return Math.max(0, wz - 128) * 0.019;
}

function carveCorridor(heights: Float32Array): void {
  for (let iz = 0; iz <= GRID_H; iz++) {
    const wz = (iz - HALF_H) * TILE_SIZE;
    if (wz < 40) continue;
    const along = smoothstep(40, 74, wz);
    for (let ix = 0; ix <= GRID_W; ix++) {
      const wx = (ix - HALF_W) * TILE_SIZE;
      const across = 1 - smoothstep(CORRIDOR_HALF, CORRIDOR_FEATHER, Math.abs(wx - ENTRANCE_X));
      const w = across * along;
      if (w <= 0.001) continue;
      const k = vertKey(ix, iz);
      heights[k] = lerp(heights[k], corridorY(wz), w);
    }
  }
}

/**
 * Guarantees the buildable pad. Every vertex inside the +/-`PARK_HALF` square
 * is pulled to within +/-0.75 m of datum, feathering out over `PARK_FEATHER`
 * so there is no crease where the pad meets the crater floor.
 *
 * Safe to call repeatedly (idempotent) — `generateTerrain` already calls it.
 */
export function flattenForPark(state: GameState): void {
  const heights = state.heights;
  for (let iz = 0; iz <= GRID_H; iz++) {
    const wz = (iz - HALF_H) * TILE_SIZE;
    for (let ix = 0; ix <= GRID_W; ix++) {
      const wx = (ix - HALF_W) * TILE_SIZE;
      const cheb = Math.max(Math.abs(wx), Math.abs(wz));
      const m = 1 - smoothstep(PARK_HALF, PARK_HALF + PARK_FEATHER, cheb);
      if (m <= 0) continue;
      const k = vertKey(ix, iz);
      const h = heights[k];
      // Keep a whisper of undulation so the pad is not a dead plane.
      const flat = clamp(h * 0.2, -PARK_CLAMP, PARK_CLAMP);
      heights[k] = lerp(h, flat, m);
    }
  }
}

/** Slope magnitude (rise over run) across one tile. */
function tileSlope(heights: Float32Array, x: number, z: number): number {
  const h00 = heights[vertKey(x, z)];
  const h10 = heights[vertKey(x + 1, z)];
  const h01 = heights[vertKey(x, z + 1)];
  const h11 = heights[vertKey(x + 1, z + 1)];
  const dx = (h10 + h11 - h00 - h01) * 0.5 / TILE_SIZE;
  const dz = (h01 + h11 - h00 - h10) * 0.5 / TILE_SIZE;
  return Math.sqrt(dx * dx + dz * dz);
}

function assignSurfaces(state: GameState, seed: number): void {
  const { heights, surfaces } = state;
  const S_REGOLITH = surfaceIndex('regolith');
  const S_CRYSTAL = surfaceIndex('crystal');
  const S_BASALT = surfaceIndex('basalt');
  const S_ICE = surfaceIndex('ice');
  const S_PLAZA = surfaceIndex('plaza');
  const S_WATER = surfaceIndex('water');

  const mask = meta.parkMask;

  for (let z = 0; z < GRID_H; z++) {
    const wz = (z - HALF_H + 0.5) * TILE_SIZE;
    for (let x = 0; x < GRID_W; x++) {
      const wx = (x - HALF_W + 0.5) * TILE_SIZE;
      const ti = z * GRID_W + x;

      const h =
        (heights[vertKey(x, z)] +
          heights[vertKey(x + 1, z)] +
          heights[vertKey(x, z + 1)] +
          heights[vertKey(x + 1, z + 1)]) * 0.25;
      const slope = tileSlope(heights, x, z);
      const d = basinDistance(wx, wz, seed);

      const inPad = Math.abs(wx) < PARK_HALF && Math.abs(wz) < PARK_HALF;
      mask[ti] = inPad ? 1 : 0;

      let surf = S_REGOLITH;

      // 1. Only the arrival apron is developed ground on day one — the rest of
      //    the basin is virgin regolith until the player lays it. A big
      //    pre-baked concourse reads as a tiling grid from any distance.
      const apronWob = fbm2(wz / 19 + 4.5, wx / 19 - 2, 2, 2, 0.5, seed + 411) - 0.5;
      const inApron =
        wz > 118 && Math.abs(wx - ENTRANCE_X) < 9 + apronWob * 5;
      if (inApron) surf = S_PLAZA;

      // 2. crystal: shelf tops, spire aprons, veins in the uplands.
      let crystal = false;
      for (const s of meta.shelves) {
        if (Math.hypot(wx - s.x, wz - s.z) < s.radius * 0.98 && Math.abs(h - s.top) < 2.4) {
          crystal = true;
          break;
        }
      }
      if (!crystal) {
        for (const p of meta.spires) {
          if (Math.hypot(wx - p.x, wz - p.z) < p.radius * 3.6) {
            crystal = true;
            break;
          }
        }
      }
      if (!crystal && d > 1.05) {
        const vein = fbm2(wx / 23 - 12, wz / 23 + 5, 4, 2, 0.5, seed + 503);
        if (vein > 0.665 && slope < 0.42) crystal = true;
      }
      if (crystal) surf = S_CRYSTAL;

      // 2b. hero ring: shelves are crystal shelves, everything else is rock.
      //     A mesa keeps its dust cap; only its walls turn to basalt, via the
      //     slope rule below.
      const hero = heroFormAt(wx, wz);
      if (hero) {
        if (hero.form.kind === 'shelf') surf = hero.core > 0.42 ? S_CRYSTAL : S_BASALT;
        else if (hero.form.kind !== 'mesa') surf = S_BASALT;
      }

      // 3. basalt: outcrops and every steep face.
      let basalt = slope > 0.42;
      if (!basalt) {
        for (const o of meta.outcrops) {
          if (Math.hypot(wx - o.x, wz - o.z) < o.radius * 0.92) {
            basalt = true;
            break;
          }
        }
      }
      if (basalt) surf = S_BASALT;

      // 4. frost in cold hollows — *genuine* hollows, measured off the finished
      //    height field, not a free-standing noise mask that lands on dune
      //    crests as readily as in troughs.
      if (!basalt && d > 0.94) {
        const hollow = hollowAt(wx, wz);
        if (hollow < -0.35) surf = S_ICE;
      }

      // 4b. authored frost patches: volatiles condensed out in permanent shade.
      //     Ragged edged — a circular patch reads as a stamped decal.
      if (!basalt) {
        for (const fp of meta.frost) {
          const dd = Math.hypot(wx - fp.x, wz - fp.z);
          if (dd > fp.radius * 1.45) continue;
          const wob =
            (fbm2(wx / 12 + fp.seed * 0.011, wz / 12 - fp.seed * 0.007, 3, 2, 0.5, seed + 733) -
              0.5) * fp.radius * 0.7;
          if (dd < fp.radius + wob) {
            surf = S_ICE;
            break;
          }
        }
      }

      // 4c. bedrock exposed under the shelf slabs, so a plate never sits on an
      //     unbroken dust field.
      for (const sl of meta.slabs) {
        const dx2 = wx - sl.x;
        const dz2 = wz - sl.z;
        const ca = Math.cos(sl.angle);
        const sa2 = Math.sin(sl.angle);
        const u = dx2 * ca + dz2 * sa2;
        const v = -dx2 * sa2 + dz2 * ca;
        if (Math.hypot(u / (sl.lengthR * 1.5), v / (sl.widthR * 1.6)) < 1) {
          surf = S_BASALT;
          break;
        }
      }

      // 5. pools win outright.
      for (const p of meta.pools) {
        const dist = Math.hypot(wx - p.x, wz - p.z);
        if (dist < p.radius * 1.32) {
          surf = h < p.surfaceY + 0.5 ? S_WATER : S_ICE;
          break;
        }
      }

      surfaces[ti] = surf;
    }
  }
}

/**
 * Fills `state.heights` and `state.surfaces` for Luna Prime.
 * Deterministic for a given `seed`. ~25 ms; call from `init()`, never a frame.
 */
export function generateTerrain(state: GameState, seed: number): void {
  const s = (seed >>> 0) || 0x9e3779b9;
  meta = buildMeta(s);

  const heights = state.heights;
  for (let iz = 0; iz <= GRID_H; iz++) {
    const wz = (iz - HALF_H) * TILE_SIZE;
    for (let ix = 0; ix <= GRID_W; ix++) {
      heights[vertKey(ix, iz)] = featureHeight((ix - HALF_W) * TILE_SIZE, wz, s);
    }
  }

  carveCorridor(heights);
  flattenForPark(state);

  // The composition ring goes on *after* the pad flatten: its feather reaches
  // 132 m and would otherwise iron the inner half of the ring flat again.
  stampHeroForms(heights, s);
  stampRille(heights, s);
  stampCraters(heights, s);

  // Sky occlusion proxy and the crater lookup grid both need the *finished*
  // field, so they are the last thing generation does.
  computeHollowField(heights);
  buildCraterGrid();

  // Re-seat the published spire bases on the finished field so the renderer
  // does not float or bury them.
  for (const p of meta.spires) {
    p.y = sampleField(heights, p.x, p.z) - 0.4;
  }
  // Seat the slabs on the finished field too, and bury them a little so no
  // plate hovers over a dip in the regolith.
  for (const sl of meta.slabs) {
    sl.y = sampleField(heights, sl.x, sl.z) - sl.thickness * 0.45;
  }

  assignSurfaces(state, s);
}

/** Bilinear sample of an arbitrary height field (used during generation). */
function sampleField(heights: Float32Array, wx: number, wz: number): number {
  const fx = clamp(wx / TILE_SIZE + HALF_W, 0, GRID_W);
  const fz = clamp(wz / TILE_SIZE + HALF_H, 0, GRID_H);
  const x0 = Math.floor(fx);
  const z0 = Math.floor(fz);
  const x1 = Math.min(GRID_W, x0 + 1);
  const z1 = Math.min(GRID_H, z0 + 1);
  const tx = fx - x0;
  const tz = fz - z0;
  const h00 = heights[vertKey(x0, z0)];
  const h10 = heights[vertKey(x1, z0)];
  const h01 = heights[vertKey(x0, z1)];
  const h11 = heights[vertKey(x1, z1)];
  return lerp(lerp(h00, h10, tx), lerp(h01, h11, tx), tz);
}
