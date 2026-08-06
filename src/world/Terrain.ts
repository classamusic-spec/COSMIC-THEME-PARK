/**
 * Luna Prime — terrain rendering.
 *
 * One material, nine chunk meshes (3x3, for frustum culling), one instanced
 * geology scatter, one merged crystal-spire cluster set and one merged distant
 * ridge apron. Twelve draw calls for the entire moon.
 *
 * The geology scatter — boulders, crystal shards, dust drifts and path-edge
 * gravel — is a single 1400-instance mesh that dresses the *whole* surface,
 * buildable pad included. It is gated per instance against `state.pathMask` and
 * `state.occupancy`, re-evaluated whenever the park changes, so ground that has
 * not been built on is ground rather than bare paper.
 *
 * The surface shader height/slope-blends the procedural PBR families from
 * `@/assets/Materials` using per-vertex surface weights derived from
 * `state.surfaces`, so tiles dissolve into each other instead of showing a
 * grid. Steep faces are forced to basalt, crystal glows and pulses (much harder
 * at night) and a high-frequency detail normal keeps close-ups from going soft.
 */
import * as THREE from 'three';

import { GRID_H, GRID_W, TILE_SIZE } from '@/core/types';
import { bus } from '@/core/events';
import { state, surfaceIndex } from '@/core/store';
import type { GameContext, System } from '@/core/system';
import { Rng, fbm2 } from '@/core/rng';
import { getTexture } from '@/assets/Materials';

import {
  ARCH_GAP,
  ARCH_PIER,
  PARK_HALF,
  basinDistance,
  craterAlbedo,
  frostGate,
  generateTerrain,
  getTerrainMeta,
  hollowAt,
  macroGrain,
  macroValue,
  slopeDarken,
} from '@/world/TerrainGen';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** World seed for Luna Prime. Fixed — the moon is the same every session. */
export const TERRAIN_SEED = 0x1a9e77;

const HALF_W = GRID_W / 2;
const HALF_H = GRID_H / 2;
const VW = GRID_W + 1;
const INV_TILE = 1 / TILE_SIZE;
const TAU = Math.PI * 2;

/** Chunks per axis. 3x3 = 9 draw calls, ~2 k triangles each. */
const CHUNKS = 3;
const CHUNK_TILES = Math.ceil(GRID_W / CHUNKS);

const S_CRYSTAL = surfaceIndex('crystal');
const S_BASALT = surfaceIndex('basalt');
const S_ICE = surfaceIndex('ice');
const S_PLAZA = surfaceIndex('plaza');
const S_WATER = surfaceIndex('water');

// --- geology scatter ---------------------------------------------------------

/** Hard cap on drawn scatter instances. All of them are one InstancedMesh. */
const SCATTER_MAX = 1400;
/**
 * Of that cap, the share reserved for boulders / shards / drifts, split between
 * the basin floor (where the camera lives in seven of eight shots) and the rim
 * and uplands beyond it. Weighting the floor is deliberate: a boulder on the
 * far rim is a sub-pixel speck, a boulder ten metres off the midway is ground.
 */
const ROCK_BUDGET_INNER = 340;
const ROCK_BUDGET_OUTER = 480;
/** Half-extent of the "inner" band: the buildable pad plus its surroundings. */
const INNER_HALF = PARK_HALF + 24;
/** Sample cell for the boulder pass, metres. */
const SCATTER_CELL = 7;
/**
 * Sample cell for the gravel pass, metres. Much finer than the boulder cell
 * because only the candidates that land in the path-edge band are ever drawn,
 * and that band has to be able to fill its budget.
 */
const GRAVEL_CELL = 1.9;
/** Floats per packed gravel candidate: pos3, scale3, rot3, colour3, u, u2. */
const GRAV_STRIDE = 14;
/** Clearance kept around paths, buildings, tracks and scenery, metres. */
const SCATTER_MARGIN = 1.5;
/**
 * Gravel keeps almost no margin. The whole point of it is that the walkway
 * stops in a scatter of loose stone rather than against a clean line, and a
 * 1.5 m keep-out is a 1.5 m clean line — measured, it pushed every pebble out
 * of the tile next to the kerb.
 */
const GRAVEL_MARGIN = 0.15;
/** How far gravel spills off a path edge, metres. */
const GRAVEL_REACH = 6;
/** Of the gravel budget, the share reserved for the path-edge spill band. */
const GRAVEL_SPILL_BUDGET = 420;
/** World x of the entrance approach road (mirrors TerrainGen's ENTRANCE_X). */
const ROAD_X = 2;

/**
 * One candidate scatter instance.
 *
 * The expensive half — noise, height, profile, colour — is resolved once in
 * `init()`. The cheap half — "is this tile a path, a building or free ground?"
 * — is re-evaluated whenever the park changes, because the buildable pad is
 * exactly where the camera lives and blanking a square kilometre of it (which
 * is what the old `PARK_HALF + 7` exclusion did) is what left the basin a
 * featureless lavender plain.
 */
interface ScatterItem {
  x: number;
  z: number;
  /** Footprint radius for the clearance test, metres. */
  clear: number;
  matrix: THREE.Matrix4;
  r: number;
  g: number;
  b: number;
  emit: number;
  /** Inside the pad-plus-margin band; budgeted separately from the uplands. */
  inner: boolean;
  /** Stable per-item uniform in 0..1 — gravel's path-proximity gate. */
  u: number;
  /** A second, independent uniform — the budget thinning gate. */
  u2: number;
}

/** Scratch colour and transform for instance writes. Never escape a call. */
const SCRATCH_COLOUR = new THREE.Color();
const SCRATCH_OBJ = new THREE.Object3D();

// ---------------------------------------------------------------------------
// Public sampling API — hot path, called thousands of times per frame
// ---------------------------------------------------------------------------

/** Bilinear terrain height at continuous world coordinates. */
export function terrainHeightAt(x: number, z: number): number {
  const h = state.heights;
  let fx = x * INV_TILE + HALF_W;
  let fz = z * INV_TILE + HALF_H;
  if (fx < 0) fx = 0;
  else if (fx > GRID_W) fx = GRID_W;
  if (fz < 0) fz = 0;
  else if (fz > GRID_H) fz = GRID_H;
  const x0 = fx | 0;
  const z0 = fz | 0;
  const x1 = x0 < GRID_W ? x0 + 1 : x0;
  const z1 = z0 < GRID_H ? z0 + 1 : z0;
  const tx = fx - x0;
  const tz = fz - z0;
  const r0 = z0 * VW;
  const r1 = z1 * VW;
  const a = h[r0 + x0];
  const b = h[r0 + x1];
  const c = h[r1 + x0];
  const d = h[r1 + x1];
  const top = a + (b - a) * tx;
  const bot = c + (d - c) * tx;
  return top + (bot - top) * tz;
}

/** Ground normal at world coordinates. Writes into `out` and returns it. */
export function terrainNormalAt(x: number, z: number, out: THREE.Vector3): THREE.Vector3 {
  const e = TILE_SIZE * 0.5;
  const hx = terrainHeightAt(x + e, z) - terrainHeightAt(x - e, z);
  const hz = terrainHeightAt(x, z + e) - terrainHeightAt(x, z - e);
  return out.set(-hx / (2 * e), 1, -hz / (2 * e)).normalize();
}

// ---------------------------------------------------------------------------
// Dirty-chunk bookkeeping (terrain editing)
// ---------------------------------------------------------------------------

const dirtyChunks = new Set<number>();

/**
 * Flag a rectangle of the grid for re-meshing after a terrain edit.
 * Coordinates are **tile** coordinates, inclusive. Rebuilds are amortised at
 * one chunk per frame so an edit never costs a frame spike.
 */
export function markTerrainDirty(minX: number, minZ: number, maxX: number, maxZ: number): void {
  const cx0 = Math.max(0, Math.floor(Math.min(minX, maxX) / CHUNK_TILES));
  const cz0 = Math.max(0, Math.floor(Math.min(minZ, maxZ) / CHUNK_TILES));
  const cx1 = Math.min(CHUNKS - 1, Math.floor(Math.max(minX, maxX) / CHUNK_TILES));
  const cz1 = Math.min(CHUNKS - 1, Math.floor(Math.max(minZ, maxZ) / CHUNK_TILES));
  for (let cz = cz0; cz <= cz1; cz++) {
    for (let cx = cx0; cx <= cx1; cx++) dirtyChunks.add(cz * CHUNKS + cx);
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function smooth01(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0 || 1e-6)));
  return t * t * (3 - 2 * t);
}

function ridgeNoise(x: number, y: number, seed: number): number {
  let amp = 1;
  let freq = 1;
  let sum = 0;
  let norm = 0;
  for (let i = 0; i < 4; i++) {
    const v = fbm2(x * freq, y * freq, 1, 2, 0.5, seed + i * 131);
    const r = 1 - Math.abs(v * 2 - 1);
    sum += amp * r * r;
    norm += amp;
    amp *= 0.5;
    freq *= 2.09;
  }
  return sum / norm;
}

function vh(x: number, z: number): number {
  const cx = x < 0 ? 0 : x > GRID_W ? GRID_W : x;
  const cz = z < 0 ? 0 : z > GRID_H ? GRID_H : z;
  return state.heights[cz * VW + cx];
}

function surfAt(x: number, z: number): number {
  const cx = x < 0 ? 0 : x >= GRID_W ? GRID_W - 1 : x;
  const cz = z < 0 ? 0 : z >= GRID_H ? GRID_H - 1 : z;
  return state.surfaces[cz * GRID_W + cx];
}

/** Surface index at a continuous world position. */
function surfAtWorld(wx: number, wz: number): number {
  return surfAt(Math.floor(wx * INV_TILE + HALF_W), Math.floor(wz * INV_TILE + HALF_H));
}

/**
 * True if anything the player has built comes within `radius` + margin of the
 * point. This is the per-sample gate that replaced the blanket park-pad
 * exclusion: a boulder is skipped because *its own tile* is a walkway or a shop
 * footing, not because it happens to stand inside the buildable square.
 */
function tileBlocked(wx: number, wz: number, radius: number, margin = SCATTER_MARGIN): boolean {
  const r = radius + margin;
  const x0 = Math.floor((wx - r) * INV_TILE + HALF_W);
  const x1 = Math.floor((wx + r) * INV_TILE + HALF_W);
  const z0 = Math.floor((wz - r) * INV_TILE + HALF_H);
  const z1 = Math.floor((wz + r) * INV_TILE + HALF_H);
  for (let tz = z0; tz <= z1; tz++) {
    if (tz < 0 || tz >= GRID_H) continue;
    for (let tx = x0; tx <= x1; tx++) {
      if (tx < 0 || tx >= GRID_W) continue;
      const t = tz * GRID_W + tx;
      if (state.pathMask[t] !== 0) return true;
      if (state.occupancy[t].kind !== 'empty') return true;
    }
  }
  return false;
}

/**
 * Distance from a world point to the nearest path tile *edge*, in metres,
 * searched out to `reach`. Returns `Infinity` if there is none in range.
 * Gravel uses this so the terrain/path boundary gets spill instead of
 * terminating at a clean line.
 */
function pathEdgeDistance(wx: number, wz: number, reach: number): number {
  const h = TILE_SIZE * 0.5;
  const x0 = Math.floor((wx - reach - h) * INV_TILE + HALF_W);
  const x1 = Math.floor((wx + reach + h) * INV_TILE + HALF_W);
  const z0 = Math.floor((wz - reach - h) * INV_TILE + HALF_H);
  const z1 = Math.floor((wz + reach + h) * INV_TILE + HALF_H);
  let best = Infinity;
  for (let tz = z0; tz <= z1; tz++) {
    if (tz < 0 || tz >= GRID_H) continue;
    const cz = (tz - HALF_H + 0.5) * TILE_SIZE;
    for (let tx = x0; tx <= x1; tx++) {
      if (tx < 0 || tx >= GRID_W) continue;
      const t = tz * GRID_W + tx;
      if (state.pathMask[t] === 0 && state.occupancy[t].kind !== 'path') continue;
      const cx = (tx - HALF_W + 0.5) * TILE_SIZE;
      const dx = Math.max(Math.abs(wx - cx) - h, 0);
      const dz = Math.max(Math.abs(wz - cz) - h, 0);
      const d = Math.sqrt(dx * dx + dz * dz);
      if (d < best) best = d;
    }
  }
  return best;
}

/**
 * Per-vertex surface weights: the one-hot vectors of the (up to) four tiles
 * touching this vertex, averaged. That one trick removes every tile seam —
 * each boundary gets a free 4 m ramp.
 */
const W6 = new Float32Array(6);
function vertexWeights(ix: number, iz: number): Float32Array {
  W6.fill(0);
  for (let j = -1; j <= 0; j++) {
    for (let i = -1; i <= 0; i++) {
      const s = surfAt(ix + i, iz + j);
      let slot = 0;
      if (s === S_BASALT) slot = 1;
      else if (s === S_CRYSTAL) slot = 2;
      else if (s === S_PLAZA) slot = 3;
      else if (s === S_ICE) slot = 4;
      else if (s === S_WATER) slot = 5;
      W6[slot] += 0.25;
    }
  }
  return W6;
}

/**
 * Macro albedo **value** modulation, baked into the vertex colour.
 *
 * The shader owns hue (see the palette lock in `terrainShade`); this owns
 * value. Four independent terms multiply together:
 *
 *  * `macroValue` — three octaves at 220 m / 60 m / 18 m, 0.62–1.35. This is
 *    the term the basin had none of: macro *noise* without macro *variation*
 *    photographs as coloured paper, because every hundred metres of it is the
 *    same brightness as the next hundred.
 *  * `craterAlbedo` — dark compacted floors and bright turned rims.
 *  * `slopeDarken` — `mix(1, 0.55, smoothstep(0.10, 0.45, slope))`; regolith
 *    slides off a face and the plate underneath sits in its own shade.
 *  * a small hue swing off the grain octave, so the field is not a pure grey
 *    multiply and dust-vs-plate reads as a colour shift as well as a value one.
 *
 * Both the chunk field and the distant apron call this, so the two halves of
 * the landscape carry one continuous value field across the join.
 *
 * `[3]` returns the grain octave, which the shader uses to cross-fade its three
 * pack scales.
 */
const MACRO = new Float32Array(4);
function macroTint(wx: number, wz: number, slope: number): Float32Array {
  const m = macroValue(wx, wz);
  const g = macroGrain(wx, wz);
  const v = m * craterAlbedo(wx, wz) * slopeDarken(slope);
  MACRO[0] = v * (0.94 + 0.06 * g);
  MACRO[1] = v * 0.97;
  MACRO[2] = v * (1.10 - 0.10 * g);
  MACRO[3] = g;
  return MACRO;
}

// ---------------------------------------------------------------------------
// Terrain surface shader
// ---------------------------------------------------------------------------

interface TerrainUniforms {
  uRegA: { value: THREE.Texture | null };
  uRegN: { value: THREE.Texture | null };
  uRegO: { value: THREE.Texture | null };
  uBasA: { value: THREE.Texture | null };
  uBasN: { value: THREE.Texture | null };
  uBasO: { value: THREE.Texture | null };
  uCryA: { value: THREE.Texture | null };
  uCryN: { value: THREE.Texture | null };
  uCryO: { value: THREE.Texture | null };
  uPlzA: { value: THREE.Texture | null };
  uPlzN: { value: THREE.Texture | null };
  uPlzO: { value: THREE.Texture | null };
  uTerrTime: { value: number };
  uTerrNight: { value: number };
  uKeyWarm: { value: number };
  uCrystalGlow: { value: THREE.Color };
}

const VERT_DECL = /* glsl */ `
attribute vec4 aSurfA;
attribute vec3 aSurfB;
varying vec4 vSurfA;
varying vec3 vSurfB;
varying vec3 vWPos;
varying vec3 vWNormal;
`;

const FRAG_DECL = /* glsl */ `
uniform sampler2D uRegA;
uniform sampler2D uRegN;
uniform sampler2D uRegO;
uniform sampler2D uBasA;
uniform sampler2D uBasN;
uniform sampler2D uBasO;
uniform sampler2D uCryA;
uniform sampler2D uCryN;
uniform sampler2D uCryO;
uniform sampler2D uPlzA;
uniform sampler2D uPlzN;
uniform sampler2D uPlzO;
uniform float uTerrTime;
uniform float uTerrNight;
uniform float uKeyWarm;
uniform vec3 uCrystalGlow;

varying vec4 vSurfA;
varying vec3 vSurfB;
varying vec3 vWPos;
varying vec3 vWNormal;

vec3 tAlbedo;
float tRough;
float tMetal;
float tAO;
vec3 tNormalW;
vec3 tEmissive;
float tFarIndirect;
float tFarSpec;
float tAerial;

vec3 unpackN( vec4 t ) { return t.xyz * 2.0 - 1.0; }

// --- the bible's palette, in the linear working space ----------------------
// The packs are authored to these hexes already, but a desaturated hex loses
// its identity the moment an amber key multiplies it — which is exactly how a
// violet moon photographed as brown sepia. So the dust and the rock are
// *rebuilt* from the palette here, using the texture only as a value ramp, and
// then pushed a little off grey so the hue survives the light.
const vec3 REG_LO  = vec3( 0.0423, 0.0382, 0.0844 );  // #3a3752 regolith base
const vec3 REG_HI  = vec3( 0.1530, 0.1442, 0.2622 );  // #6d6a8c sun-facing dust
const vec3 BAS_LO  = vec3( 0.0137, 0.0130, 0.0252 );  // #1f1e2c basalt
const vec3 BAS_HI  = vec3( 0.0685, 0.0612, 0.1275 );  // #4a4664 dusted basalt
const vec3 ICE_COL = vec3( 0.6240, 0.8148, 1.0000 );  // #cfe9ff volatiles
const vec3 MTH_COL = vec3( 0.0040, 0.0782, 0.1070 );  // #0d4f5c methane
const vec3 LUMA    = vec3( 0.2126, 0.7152, 0.0722 );

/** Push a colour away from its own grey. Keeps the hue, restores the chroma. */
vec3 chroma( vec3 c, float k ) {
  return max( vec3( 0.0 ), mix( vec3( dot( c, LUMA ) ), c, k ) );
}

void terrainShade() {
  vec3 P = vWPos;
  vec3 N = normalize( vWNormal );

  float wIce = vSurfB.x;
  float wWat = vSurfB.y;
  float macro = vSurfB.z;

  // Frost and liquid ride on top of a regolith base layer.
  float sReg = vSurfA.x + wIce + wWat;
  float sBas = vSurfA.y;
  float sCry = vSurfA.z;
  float sPlz = vSurfA.w;

  // Slope rule: anything steep is exposed basalt, whatever the tile claims.
  float slope = 1.0 - clamp( N.y, 0.0, 1.0 );
  float rock = smoothstep( 0.16, 0.44, slope );
  sBas = mix( sBas, 1.0, rock );
  float rest = 1.0 - sBas;
  float tsum = max( sReg + sCry + sPlz, 1e-4 );
  sReg = sReg / tsum * rest;
  sCry = sCry / tsum * rest;
  sPlz = sPlz / tsum * rest;
  wIce *= 1.0 - rock;
  wWat *= 1.0 - rock;

  float dist = length( vWPos - cameraPosition );
  // Anti-alias damp. Anisotropic filtering keeps far, grazing-angle texels
  // sharp, so without this the packs alias into glittering specks that bloom
  // then smears into coloured fireflies. Normals and roughness only.
  float farFlat = smoothstep( 40.0, 150.0, dist );
  // Aerial perspective is a *separate*, much longer ramp. Tying the colour
  // crush to the 40-150 m anti-alias ramp is what drew a hard tonal line across
  // the mid-frame: everything past 150 m collapsed to one flat violet while the
  // basin in front of it kept its full albedo. Distance has to arrive slowly.
  float airFade = smoothstep( 190.0, 950.0, dist );

  // Dust drifts across the deck panels and takes the concourse over entirely
  // at distance, so the panel grid never becomes a moire field.
  float plzDust = min( 0.86, 0.26 + 0.32 * macro + 0.55 * smoothstep( 40.0, 140.0, dist ) );
  sReg += sPlz * plzDust;
  sPlz *= 1.0 - plzDust;

  vec2 xz = P.xz;
  // Three scales, each rotated off the last, because two co-axial samples of
  // one pack still beat to a visible lattice — measured at a ~180 px pitch in
  // the midday frame, which is exactly the 10 m period the old near scale ran
  // at. 16 m / 47 m / 6.4 m, mixed by the macro grain, has no shared period.
  vec2 uReg1 = xz * 0.062;
  vec2 uReg2 = ( mat2( 0.802, -0.597, 0.597, 0.802 ) * xz ) * 0.0213 + vec2( 11.3, 7.7 );
  vec2 uReg3 = ( mat2( 0.487, 0.873, -0.873, 0.487 ) * xz ) * 0.157 + vec2( 3.1, 19.4 );
  vec2 uBas  = xz * 0.105;
  vec2 uCry  = xz * 0.088;
  // Rotated off the world axes and coarse-panelled, or the concourse reads as
  // graph paper from a distance.
  vec2 uPlz  = ( mat2( 0.914, 0.407, -0.407, 0.914 ) * xz ) * 0.115;
  vec2 uDet  = xz * 0.62;
#ifdef TERRAIN_LOD
  // The apron is 200-1200 m out: every one of the near-field refinements below
  // is already faded to nothing by farFlat at that range, so the LOD path
  // drops the samples and keeps the shading model bit-for-bit identical.
  vec2 uWall = uBas;
#else
  // Cheap "biplanar": pick the dominant wall axis rather than blending two.
  vec2 uWall = ( abs( N.x ) > abs( N.z ) ? P.zy : P.xy ) * 0.105;
#endif

  float mixMac = 0.34 + 0.34 * smoothstep( 0.26, 0.74, macro );
  // The third scale only ever gets a minority share, and its share swings with
  // the macro field, so no one repeat is ever dominant for long enough to read.
  float mixFine = 0.14 + 0.20 * smoothstep( 0.62, 0.18, macro );

  vec4 regA = mix(
    mix( texture2D( uRegA, uReg1 ), texture2D( uRegA, uReg2 ), mixMac ),
    texture2D( uRegA, uReg3 ), mixFine );
  vec3 regN = mix(
    mix( unpackN( texture2D( uRegN, uReg1 ) ), unpackN( texture2D( uRegN, uReg2 ) ), mixMac ),
    unpackN( texture2D( uRegN, uReg3 ) ), mixFine );
  vec4 regO = mix( texture2D( uRegO, uReg1 ), texture2D( uRegO, uReg3 ), mixFine );

#ifdef TERRAIN_LOD
  vec4 basA = texture2D( uBasA, uBas );
  vec3 basN = unpackN( texture2D( uBasN, uBas ) );
#else
  vec4 basA = mix( texture2D( uBasA, uBas ), texture2D( uBasA, uWall ), rock );
  vec3 basN = mix( unpackN( texture2D( uBasN, uBas ) ), unpackN( texture2D( uBasN, uWall ) ), rock );
#endif
  vec4 basO = texture2D( uBasO, uBas );

  vec4 cryA = texture2D( uCryA, uCry );
  vec3 cryN = unpackN( texture2D( uCryN, uCry ) );
  vec4 cryO = texture2D( uCryO, uCry );

  vec4 plzA = texture2D( uPlzA, uPlz );
  vec3 plzN = unpackN( texture2D( uPlzN, uPlz ) );
  vec4 plzO = texture2D( uPlzO, uPlz );

  // Crystal reads as *glow*, not white paint — the albedo has to stay dark.
  // Its bright facet seams are 2 cm features; past ~100 m they have to collapse
  // to a flat body colour or they strobe.
  cryA.rgb = mix( cryA.rgb * 0.55, vec3( 0.085, 0.150, 0.190 ), farFlat * 0.88 );

  // --- palette lock --------------------------------------------------------
  // Dust and rock are rebuilt from the bible's hexes off the pack's own value
  // ramp, so the ground owns its colour instead of inheriting the key light's.
  // Chroma is a *restoration*, not a boost: 1.0 is the bible's hex exactly.
  // 1.45 pushed #3a3752 (blue/red 1.41) out past 1.56 before the key was even
  // applied, and stacked on the cold-key hold below it measured 6.0 in the hero
  // frame. 1.12 keeps the dust from washing to grey under a bright key without
  // ever leaving the violet-grey the palette names.
  float regV = smoothstep( 0.030, 0.180, dot( regA.rgb, LUMA ) );
  vec3 regC = chroma( mix( REG_LO, REG_HI, regV ), 1.12 );
  float basV = smoothstep( 0.008, 0.090, dot( basA.rgb, LUMA ) );
  vec3 basC = chroma( mix( BAS_LO, BAS_HI, basV ), 1.40 );
  // Dust-vs-rock separation: the plates read near-black beside the dust, which
  // is what gives the basin its second value tier.
  basC *= 0.82;

  vec3 albedo = regC * sReg + basC * sBas + cryA.rgb * sCry + plzA.rgb * sPlz;

  // Slope darkening. The vertex colour already carries the big term (see
  // slopeDarken in TerrainGen); this is only the shaded-normal residual, so
  // that micro-relief inside a tile darkens too instead of the whole face
  // stepping at the vertex.
  albedo *= 1.0 - 0.12 * smoothstep( 0.10, 0.62, slope );

  // Hold the geology cold under an amber key. uKeyWarm is 0 at a neutral sun
  // and 1 at a deep golden-hour amber, so this does nothing at midday and does
  // its work exactly when the light is trying to turn a violet moon sepia.
  //
  // It is a *nudge*, not a correction: at (0.80, 1.02, 1.85) it was a 2.31:1
  // blue-over-red multiply that turned the moon navy in every golden-hour
  // frame. The bible's regolith is blue/red 1.41, and a warm key is *supposed*
  // to close that ratio a little — the amber sitting on cold dust is the whole
  // look. 1.30:1 holds the hue without repainting it.
  albedo *= mix( vec3( 1.0 ), vec3( 0.94, 1.00, 1.22 ), uKeyWarm );

  float luma = dot( albedo, LUMA );
  albedo = mix( albedo, vec3( luma ) * vec3( 0.92, 0.96, 1.12 ), airFade * 0.42 );
  // Drop the far contrast too, or the repeat of the macro pack shows up as a
  // lattice once the normal detail has been filtered away.
  albedo = mix( albedo, mix( albedo, vec3( 0.074, 0.070, 0.104 ), 0.34 ), airFade );
  albedo *= 1.0 - 0.10 * airFade;
  float rough = regO.g * sReg + basO.g * sBas + cryO.g * sCry + plzO.g * sPlz;
  float ao    = regO.r * sReg + basO.r * sBas + cryO.r * sCry + plzO.r * sPlz;
  float metal = 0.0;
  vec3 nts = normalize(
    regN * sReg + basN * sBas + cryN * sCry + plzN * sPlz + vec3( 0.0, 0.0, 1e-3 ) );

#ifndef TERRAIN_LOD
  // High-frequency detail normal, faded with distance so it never aliases.
  // dfade is already 0 everywhere the LOD material is used.
  float dfade = 1.0 - smoothstep( 20.0, 68.0, dist );
  vec3 det = unpackN( texture2D( uRegN, uDet ) );
  nts = normalize( vec3( nts.xy + det.xy * ( 0.8 * dfade ), nts.z ) );
#endif

  // --- frost overlay -------------------------------------------------------
  // Rime, not snow: it must stay a *tint* over the regolith underneath, and its
  // whole character is roughness *variance* — glazed patches next to matte
  // powder, so a grazing key finds a hard glint in the middle of a dull field.
  vec3 frost = ICE_COL * ( 0.30 + 0.34 * cryA.g );
  albedo = mix( albedo, frost, wIce * 0.88 );
  float frostGrain = clamp( 0.42 + 1.30 * ( cryA.g - 0.34 ) + 0.55 * ( regO.g - 0.5 ), 0.0, 1.0 );
  rough = mix( rough, mix( 0.13, 0.97, frostGrain ), wIce );
  ao = mix( ao, 1.0, wIce * 0.4 );
  nts = mix( nts, normalize( vec3( nts.xy * 0.45, 1.0 ) ), wIce * 0.55 );

  // --- frozen methane pool -------------------------------------------------
  float rip = sin( P.x * 1.9 + uTerrTime * 0.85 ) * sin( P.z * 2.3 - uTerrTime * 0.62 );
  float rip2 = sin( P.x * 0.62 - uTerrTime * 0.4 + P.z * 0.87 );
  albedo = mix( albedo, MTH_COL * ( 0.82 + 0.36 * rip2 ), wWat );
  rough = mix( rough, 0.045, wWat );
  metal = mix( metal, 0.16, wWat );
  ao = mix( ao, 1.0, wWat );
  nts = mix( nts, normalize( vec3( rip * 0.09, rip2 * 0.07, 1.0 ) ), wWat * 0.9 );

  // Normal maps alias harder than albedo at grazing angles — a flickering
  // normal is what turns a distant shelf into rainbow confetti under bloom.
  nts = normalize( mix( nts, vec3( 0.0, 0.0, 1.0 ), farFlat * 0.88 ) );

  // --- world-space normal from the XZ-planar tangent frame -----------------
  vec3 refAxis = abs( N.x ) < 0.9 ? vec3( 1.0, 0.0, 0.0 ) : vec3( 0.0, 0.0, 1.0 );
  vec3 T = normalize( refAxis - N * dot( refAxis, N ) );
  vec3 B = cross( N, T );
  tNormalW = normalize( T * nts.x + B * nts.y + N * nts.z );
  // Horizon convergence, part 1. Near the horizon the apron's rings and the
  // chunk field's last tiles are both seen at a grazing angle, and a few
  // degrees of normal difference there is worth a 5x difference in N.L under a
  // low key — which is precisely the dead-straight 20 px bright band the review
  // measured across the sky/terrain junction. Rolling the shading normal toward
  // geometric up over the same ramp that flattens the detail makes the two
  // surfaces answer the light identically, so there is nothing left to step.
  //
  // Gated on the surface already being near-horizontal: a cliff face at 300 m
  // is a *silhouette* and flattening its normal would iron the mid-distance
  // geology out of the frame, which trades one defect for a worse one.
  float flatSurf = smoothstep( 0.74, 0.95, N.y );
  tNormalW = normalize( mix( tNormalW, vec3( 0.0, 1.0, 0.0 ), farFlat * flatSurf * 0.85 ) );
  // Horizon convergence, part 2, published for the lighting stage. Dropping the
  // environment contribution from 0.45 to ~0.15 is the other half: a grazing
  // view of a bright banded planet is a Fresnel-boosted specular lobe, and that
  // is what put the *warm* in the warm band. The diffuse side rolls off far
  // more gently and much later, or the whole midground loses its ambient.
  tFarIndirect = mix( 1.0, 0.62, smoothstep( 200.0, 900.0, dist ) );
  tFarSpec = mix( 1.0, 0.12, smoothstep( 60.0, 260.0, dist ) );

  // --- crystal glow: very slow pulse, much stronger at night ---------------
  float pulse = 0.68 + 0.32 * sin( uTerrTime * 0.4 + P.x * 0.021 + P.z * 0.017 );
  float seam = smoothstep( 0.20, 0.72, dot( cryA.rgb, vec3( 0.28, 0.52, 0.20 ) ) );
  // Far crystal glows evenly rather than per-texel, or it sparkles like tinsel.
  seam = mix( seam, 0.45, farFlat );
  float glow = sCry * ( 0.24 + 0.90 * uTerrNight ) * ( 0.16 + 0.84 * seam * seam ) * pulse;
  tEmissive = uCrystalGlow * glow * 1.1;
  tEmissive += vec3( 0.24, 0.42, 0.70 ) * ( wIce * uTerrNight * 0.09 );

  tAlbedo = albedo;
  // Floor the roughness hard: sharp speculars on a 4 m grid are pure specular
  // aliasing, and bloom turns the aliasing into coloured fireflies.
  tRough = clamp( mix( rough, max( rough, 0.62 ), farFlat ), mix( 0.22, 0.06, wWat ), 1.0 );
  tMetal = metal;
  tAO = clamp( ao, 0.0, 1.0 );
  // Horizon convergence, part 3. Distance falloff *in front of* the terminating
  // edge, so the far field arrives at the horizon already sitting on the fog
  // colour that the distant-ridge band behind it is painted with. Without it
  // the moon simply stops at a line, which is the single most obvious tell that
  // a frame came out of a real-time renderer.
  tAerial = 1.0 - exp( - pow( max( dist - 120.0, 0.0 ) / 620.0, 1.7 ) );
}
`;

function createTerrainUniforms(): TerrainUniforms {
  const T = (n: string): THREE.Texture | null => getTexture(n) ?? null;
  return {
    uRegA: { value: T('regolith.albedo') },
    uRegN: { value: T('regolith.normal') },
    uRegO: { value: T('regolith.orm') },
    uBasA: { value: T('basalt.albedo') },
    uBasN: { value: T('basalt.normal') },
    uBasO: { value: T('basalt.orm') },
    uCryA: { value: T('crystal.albedo') },
    uCryN: { value: T('crystal.normal') },
    uCryO: { value: T('crystal.orm') },
    uPlzA: { value: T('plaza.albedo') },
    uPlzN: { value: T('plaza.normal') },
    uPlzO: { value: T('plaza.orm') },
    uTerrTime: { value: 0 },
    uTerrNight: { value: 0 },
    uKeyWarm: { value: 0 },
    uCrystalGlow: { value: new THREE.Color(0x4fd6ff) },
  };
}

/**
 * The one terrain shading model, in two builds.
 *
 * `lod = true` is the distant-apron build. It is the *same* material class, the
 * same `onBeforeCompile`, the same envMapIntensity, the same roughness floor and
 * the same fog — it only drops texture fetches whose contribution is already
 * multiplied by zero at apron range. The apron and the chunk field are one
 * continuous landscape; shading them with two different models is what put a
 * hard tonal seam across the middle of the frame, and no amount of colour
 * tweaking fixes a seam whose cause is two lighting responses.
 */
function createTerrainMaterial(
  uniforms: TerrainUniforms,
  lod: boolean,
): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 1,
    metalness: 0,
    vertexColors: true,
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 1,
    dithering: true,
  });
  material.name = lod ? 'terrainApron' : 'terrain';
  material.envMapIntensity = 0.45;

  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);

    shader.vertexShader = (VERT_DECL + shader.vertexShader)
      .replace(
        '#include <beginnormal_vertex>',
        `#include <beginnormal_vertex>
  vWNormal = normalize( mat3( modelMatrix ) * objectNormal );`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
  vSurfA = aSurfA;
  vSurfB = aSurfB;
  vWPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;`,
      );

    shader.fragmentShader = ((lod ? '#define TERRAIN_LOD 1\n' : '') + FRAG_DECL + shader.fragmentShader)
      .replace(
        '#include <map_fragment>',
        `terrainShade();
  diffuseColor.rgb *= tAlbedo;`,
      )
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = tRough;')
      .replace('#include <metalnessmap_fragment>', 'float metalnessFactor = tMetal;')
      .replace(
        '#include <normal_fragment_maps>',
        'normal = normalize( ( viewMatrix * vec4( tNormalW, 0.0 ) ).xyz );',
      )
      .replace('#include <emissivemap_fragment>', 'totalEmissiveRadiance = tEmissive;')
      .replace(
        '#include <aomap_fragment>',
        `reflectedLight.indirectDiffuse *= tAO * tFarIndirect;
  reflectedLight.indirectSpecular *= mix( 1.0, tAO, 0.6 ) * tFarSpec;`,
      )
      // Terrain-only aerial perspective. This runs *after* the scene's own
      // FogExp2 (which at 0.0005-0.0009 density does essentially nothing at
      // apron range) and lands the far field on the same colour the horizon
      // ridge band is painted with, so the two meet without a step.
      .replace(
        '#include <fog_fragment>',
        `#include <fog_fragment>
#ifdef USE_FOG
  gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor * 0.88, tAerial * 0.90 );
#endif`,
      );
  };
  material.customProgramCacheKey = (): string =>
    lod ? 'cosmic-terrain-lod-v3' : 'cosmic-terrain-v3';

  return material;
}

// ---------------------------------------------------------------------------
// Chunk meshes
// ---------------------------------------------------------------------------

interface Chunk {
  mesh: THREE.Mesh;
  geo: THREE.BufferGeometry;
  x0: number;
  z0: number;
  nx: number;
  nz: number;
  pos: Float32Array;
  nrm: Float32Array;
  col: Float32Array;
  sa: Float32Array;
  sb: Float32Array;
}

function fillChunk(c: Chunk): void {
  const { x0, z0, nx, nz, pos, nrm, col, sa, sb } = c;
  let v = 0;
  for (let j = 0; j <= nz; j++) {
    const iz = z0 + j;
    const wz = (iz - HALF_H) * TILE_SIZE;
    for (let i = 0; i <= nx; i++) {
      const ix = x0 + i;
      const wx = (ix - HALF_W) * TILE_SIZE;

      const p = v * 3;
      pos[p] = wx;
      pos[p + 1] = vh(ix, iz);
      pos[p + 2] = wz;

      // Analytic normal from the shared height field: identical on both sides
      // of a chunk seam, so the seam is invisible.
      const nxv = (vh(ix - 1, iz) - vh(ix + 1, iz)) / (2 * TILE_SIZE);
      const nzv = (vh(ix, iz - 1) - vh(ix, iz + 1)) / (2 * TILE_SIZE);
      const inv = 1 / Math.sqrt(nxv * nxv + 1 + nzv * nzv);
      nrm[p] = nxv * inv;
      nrm[p + 1] = inv;
      nrm[p + 2] = nzv * inv;

      // Large-scale value variation so the ground is never a uniform field.
      const slope = Math.sqrt(nxv * nxv + nzv * nzv);
      const mv = macroTint(wx, wz, slope);
      const m = mv[3];
      col[p] = mv[0];
      col[p + 1] = mv[1];
      col[p + 2] = mv[2];

      const w = vertexWeights(ix, iz);
      const a = v * 4;
      // Volatiles only survive where the sky is occluded. Gating the frost
      // weight on the hollow field is what stops rime sitting on dune crests
      // and in troughs with equal indifference. Whatever the gate takes away
      // has to go back to bare regolith, or the weights stop summing to one and
      // the tile darkens instead of losing its frost.
      const ice = w[4] * frostGate(hollowAt(wx, wz));
      sa[a] = w[0] + (w[4] - ice);
      sa[a + 1] = w[1];
      sa[a + 2] = w[2];
      sa[a + 3] = w[3];
      sb[p] = ice;
      sb[p + 1] = w[5];
      sb[p + 2] = m;

      v++;
    }
  }
}

function buildChunk(material: THREE.Material, cx: number, cz: number): Chunk {
  const x0 = cx * CHUNK_TILES;
  const z0 = cz * CHUNK_TILES;
  const nx = Math.min(CHUNK_TILES, GRID_W - x0);
  const nz = Math.min(CHUNK_TILES, GRID_H - z0);
  const vcount = (nx + 1) * (nz + 1);

  const pos = new Float32Array(vcount * 3);
  const nrm = new Float32Array(vcount * 3);
  const col = new Float32Array(vcount * 3);
  const sa = new Float32Array(vcount * 4);
  const sb = new Float32Array(vcount * 3);

  const idx = new Uint32Array(nx * nz * 6);
  let k = 0;
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const a = j * (nx + 1) + i;
      const b = a + 1;
      const c = a + (nx + 1);
      const d = c + 1;
      idx[k++] = a; idx[k++] = c; idx[k++] = b;
      idx[k++] = b; idx[k++] = c; idx[k++] = d;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.setAttribute('aSurfA', new THREE.BufferAttribute(sa, 4));
  geo.setAttribute('aSurfB', new THREE.BufferAttribute(sb, 3));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));

  const mesh = new THREE.Mesh(geo, material);
  mesh.name = `terrain-${cx}-${cz}`;
  // The moon's own relief must occlude the sun. Without this every ridge, mesa
  // and crater rim is lit identically on both sides and the landscape has no
  // readable form at all — you can only perceive it as a silhouette against
  // the sky. Hard terrain shadows are the frame's strongest depth cue.
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();

  const chunk: Chunk = { mesh, geo, x0, z0, nx, nz, pos, nrm, col, sa, sb };
  fillChunk(chunk);
  geo.computeBoundingSphere();
  geo.computeBoundingBox();
  return chunk;
}

function refreshChunk(c: Chunk): void {
  fillChunk(c);
  c.geo.attributes.position.needsUpdate = true;
  c.geo.attributes.normal.needsUpdate = true;
  c.geo.attributes.color.needsUpdate = true;
  c.geo.attributes.aSurfA.needsUpdate = true;
  c.geo.attributes.aSurfB.needsUpdate = true;
  c.geo.computeBoundingSphere();
  c.geo.computeBoundingBox();
}

// ---------------------------------------------------------------------------
// Faceted prism primitive — boulders, shards and spires all come from this
// ---------------------------------------------------------------------------

interface Ring {
  y: number;
  r: number;
}

type P3 = [number, number, number];
type P2 = [number, number];

function createPrism(sides: number, rings: Ring[], rng: Rng, jitter: number): THREE.BufferGeometry {
  const cs: number[] = [];
  const sn: number[] = [];
  for (let i = 0; i < sides; i++) {
    const rj = 1 + rng.range(-jitter, jitter);
    const a = (i / sides) * TAU + rng.range(-0.14, 0.14);
    cs.push(Math.cos(a) * rj);
    sn.push(Math.sin(a) * rj);
  }

  const pos: number[] = [];
  const nrm: number[] = [];
  const uv: number[] = [];

  const va = new THREE.Vector3();
  const vb = new THREE.Vector3();
  const vc = new THREE.Vector3();
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const nv = new THREE.Vector3();

  const tri = (p0: P3, p1: P3, p2: P3, u0: P2, u1: P2, u2: P2): void => {
    va.set(p0[0], p0[1], p0[2]);
    vb.set(p1[0], p1[1], p1[2]);
    vc.set(p2[0], p2[1], p2[2]);
    e1.subVectors(vb, va);
    e2.subVectors(vc, va);
    nv.crossVectors(e1, e2).normalize();
    if (!Number.isFinite(nv.x)) nv.set(0, 1, 0);
    pos.push(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], p2[0], p2[1], p2[2]);
    for (let i = 0; i < 3; i++) nrm.push(nv.x, nv.y, nv.z);
    uv.push(u0[0], u0[1], u1[0], u1[1], u2[0], u2[1]);
  };

  const pt = (k: number, i: number): P3 => {
    const j = i % sides;
    return [cs[j] * rings[k].r, rings[k].y, sn[j] * rings[k].r];
  };

  for (let k = 0; k < rings.length - 1; k++) {
    for (let i = 0; i < sides; i++) {
      const u0 = i / sides;
      const u1 = (i + 1) / sides;
      const v0 = rings[k].y;
      const v1 = rings[k + 1].y;
      tri(pt(k, i), pt(k + 1, i), pt(k, i + 1), [u0, v0], [u0, v1], [u1, v0]);
      tri(pt(k, i + 1), pt(k + 1, i), pt(k + 1, i + 1), [u1, v0], [u0, v1], [u1, v1]);
    }
  }

  const last = rings.length - 1;
  const top = rings[last];
  const bot = rings[0];
  const apex: P3 = [0, top.y + top.r * 0.4, 0];
  const nadir: P3 = [0, bot.y - bot.r * 0.1, 0];
  for (let i = 0; i < sides; i++) {
    tri(pt(last, i), apex, pt(last, i + 1),
      [i / sides, top.y], [0.5, top.y + 0.3], [(i + 1) / sides, top.y]);
    tri(pt(0, i + 1), nadir, pt(0, i),
      [(i + 1) / sides, bot.y], [0.5, bot.y - 0.2], [i / sides, bot.y]);
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  return g;
}

// ---------------------------------------------------------------------------
// Generated textures owned by this system
// ---------------------------------------------------------------------------

/**
 * Vertical emissive ramp for the crystal: dark at the base, bright at the tip.
 *
 * The spires used to take the *cellular albedo pack* as their emissive map,
 * which meant the bubble pattern itself was what glowed — the read was blue
 * bubble-wrap, not crystal, and a bright cell landing on the flat tip facet
 * produced a hard-edged white quad that sailed straight through the bloom
 * threshold. A low-frequency ramp glows like light trapped in a body of
 * mineral, and it is clamped below 1 so no facet can blow out on its own.
 */
function createTipRamp(): THREE.DataTexture {
  const W = 4;
  const H = 64;
  const data = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    const t = y / (H - 1);
    // Bright shoulder and tip, dark foot, plus two soft internal bands so the
    // body has depth rather than reading as a painted gradient.
    let g = 0.035 + Math.pow(t, 1.7) * 0.70;
    g *= 0.87 + 0.13 * Math.sin(t * 8.5 + 0.6);
    const b = Math.round(Math.min(0.78, g) * 255);
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      data[i] = b;
      data[i + 1] = b;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

/** Soft radial falloff for the crystal ground pool. Alpha only; RGB is white. */
function createPoolDecal(): THREE.DataTexture {
  const N = 64;
  const data = new Uint8Array(N * N * 4);
  const c = (N - 1) * 0.5;
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const r = Math.min(1, Math.hypot(x - c, y - c) / c);
      // Hot core, long soft tail — a light pool has no edge.
      const a = Math.pow(1 - r, 2.6) * (0.55 + 0.45 * (1 - r));
      const i = (y * N + x) * 4;
      data[i] = 255;
      data[i + 1] = 255;
      data[i + 2] = 255;
      data[i + 3] = Math.round(Math.max(0, Math.min(1, a)) * 255);
    }
  }
  const tex = new THREE.DataTexture(data, N, N, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export class TerrainSystem implements System {
  readonly name = 'terrain';

  private group = new THREE.Group();
  private chunks: Chunk[] = [];
  private material!: THREE.MeshStandardMaterial;
  private uniforms!: TerrainUniforms;

  private props: THREE.InstancedMesh | null = null;
  private propGeo: THREE.BufferGeometry | null = null;
  private propMat: THREE.MeshStandardMaterial | null = null;
  private propGlow = { value: 0.4 };

  /** Scatter candidates, resolved once; gated per park change. */
  private rockItems: ScatterItem[] = [];
  /** Packed gravel candidates, `GRAV_STRIDE` floats each. */
  private gravBuf = new Float32Array(0);
  private gravCount = 0;
  private rockOk = new Uint8Array(0);
  private gravOk = new Uint8Array(0);
  /** Set when the park changed; cleared when the scatter has been re-gated. */
  private scatterDirty = true;
  /** False until the first gate pass has run — see the seed-park note below. */
  private scatterReady = false;
  /** Debounce, in real seconds — a dragged path is one rebuild, not sixty. */
  private scatterTimer = 0;

  private spires: THREE.Mesh | null = null;
  private spireMat: THREE.MeshStandardMaterial | null = null;
  private spireRamp: THREE.DataTexture | null = null;

  private pools: THREE.Mesh | null = null;
  private poolMat: THREE.MeshBasicMaterial | null = null;
  private poolTex: THREE.DataTexture | null = null;

  private slabs: THREE.InstancedMesh | null = null;
  private slabGeo: THREE.BufferGeometry | null = null;

  private ridge: THREE.Mesh | null = null;
  private ridgeMat: THREE.MeshStandardMaterial | null = null;

  private arches: THREE.Mesh | null = null;
  private archMat: THREE.MeshStandardMaterial | null = null;

  /** The scene's shadow-casting key, found lazily. Observed, never mutated. */
  private key: THREE.DirectionalLight | null = null;

  private offReload: (() => void) | null = null;

  init(ctx: GameContext): void {
    const s = ctx.state;

    // Only generate if nothing has already populated the field (save load).
    let sum = 0;
    for (let i = 0; i < s.heights.length; i += 37) sum += Math.abs(s.heights[i]);
    if (sum < 1e-6) generateTerrain(s, TERRAIN_SEED);

    this.uniforms = createTerrainUniforms();
    this.material = createTerrainMaterial(this.uniforms, false);

    for (let cz = 0; cz < CHUNKS; cz++) {
      for (let cx = 0; cx < CHUNKS; cx++) {
        const c = buildChunk(this.material, cx, cz);
        this.chunks.push(c);
        this.group.add(c.mesh);
      }
    }

    this.buildSpires();
    this.buildLightPools();
    this.buildArches();
    this.buildScatter();
    this.buildSlabs();
    this.buildRidge();

    // A save load rewrites heights/surfaces wholesale — re-mesh everything.
    const offReload = bus.on('state:reloaded', () => {
      markTerrainDirty(0, 0, GRID_W - 1, GRID_H - 1);
      this.scatterDirty = true;
      this.scatterTimer = 0;
    });
    // The scatter is gated on paths and occupancy, neither of which exists yet:
    // the build system seeds the park after every system has initialised. So
    // the first gate pass runs on the first frame, and again — debounced —
    // whenever the player changes the park.
    const markScatter = (): void => {
      this.scatterDirty = true;
      // Debounce only *after* the first population. The park seed fires this
      // ~200 times before the first frame is ever drawn, and re-arming the
      // window on each one would hold the entire scatter off screen for the
      // whole of the opening shot.
      if (this.scatterReady) this.scatterTimer = 0.7;
    };
    const offPlaced = bus.on('build:placed', markScatter);
    const offRemoved = bus.on('build:removed', markScatter);
    this.offReload = (): void => {
      offReload();
      offPlaced();
      offRemoved();
    };

    this.group.name = 'terrain';
    ctx.world.add(this.group);
  }

  // -- crystal spires -------------------------------------------------------

  private buildSpires(): void {
    const specs = getTerrainMeta().spires;
    if (specs.length === 0) return;

    const pos: number[] = [];
    const nrm: number[] = [];
    const uv: number[] = [];
    const uv1: number[] = [];
    const col: number[] = [];

    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const eul = new THREE.Euler();
    const sc = new THREE.Vector3();
    const tr = new THREE.Vector3();
    const nm = new THREE.Matrix3();
    const v = new THREE.Vector3();
    // Dark mineral body. The colour on a crystal comes from the light inside
    // it, not from a pale albedo — a light body plus an emissive map is what
    // made these read as painted plastic.
    const cA = new THREE.Color(0x11303f);
    const cB = new THREE.Color(0x4a86a4);
    const cTmp = new THREE.Color();

    for (const sp of specs) {
      const rng = new Rng((sp.seed >>> 0) || 11);
      for (let i = 0; i < sp.shards; i++) {
        const lead = i === 0;
        // Per-instance uniform scale, +/-20 %, on top of the role variation.
        const jit = rng.range(0.8, 1.2);
        const hgt = (lead ? sp.height : sp.height * rng.range(0.3, 0.78)) * jit;
        const rad = (lead ? sp.radius : sp.radius * rng.range(0.32, 0.7)) * jit;
        const a = rng.range(0, TAU);
        const off = lead ? rng.range(0, sp.radius * 0.3) : rng.range(sp.radius * 0.7, sp.radius * 2.6);
        const tilt = lead ? rng.range(0, 0.08) : rng.range(0.06, 0.32);

        // Tapered prism with a bevelled shoulder and a blunt top facet. The old
        // profile ran a smooth taper to a point, which is a traffic cone at any
        // scale; a crystal terminates in a shoulder and a small crown.
        const rings: Ring[] = [
          { y: 0, r: 1.0 },
          { y: 0.30, r: 0.95 },
          { y: 0.62, r: 0.85 },
          { y: 0.81, r: 0.68 },
          { y: 0.90, r: 0.42 },
          { y: 1.0, r: 0.21 },
        ];
        const g = createPrism(rng.int(5, 7), rings, rng, 0.22);

        // Random spin about Y so no two shards share a facet orientation.
        eul.set(Math.cos(a) * tilt, rng.range(0, TAU), Math.sin(a) * tilt);
        q.setFromEuler(eul);
        sc.set(rad, hgt, rad);
        tr.set(sp.x + Math.cos(a) * off, sp.y - hgt * 0.05, sp.z + Math.sin(a) * off);
        m.compose(tr, q, sc);
        nm.getNormalMatrix(m);

        const gp = g.attributes.position as THREE.BufferAttribute;
        const gn = g.attributes.normal as THREE.BufferAttribute;
        const gu = g.attributes.uv as THREE.BufferAttribute;
        for (let k = 0; k < gp.count; k++) {
          const localY = gp.getY(k);
          v.fromBufferAttribute(gp, k).applyMatrix4(m);
          pos.push(v.x, v.y, v.z);
          v.fromBufferAttribute(gn, k).applyMatrix3(nm).normalize();
          nrm.push(v.x, v.y, v.z);
          uv.push(gu.getX(k) * 2.4, gu.getY(k) * hgt * 0.2);
          const t = Math.min(1, Math.max(0, localY));
          // Second channel: normalised base-to-tip, for the emissive ramp only.
          uv1.push(0.5, t);
          cTmp.copy(cA).lerp(cB, t * t * 0.85 + 0.08);
          col.push(cTmp.r, cTmp.g, cTmp.b);
        }
        g.dispose();
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setAttribute('uv1', new THREE.Float32BufferAttribute(uv1, 2));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.computeBoundingSphere();

    const ramp = createTipRamp();
    ramp.channel = 1;
    this.spireRamp = ramp;

    const mat = new THREE.MeshStandardMaterial({
      color: 0x9fd8ec,
      // The cellular pack now drives *roughness*, so the facets catch and lose
      // the key across their faces instead of emitting the bubble pattern.
      roughness: 0.92,
      metalness: 0,
      vertexColors: true,
      emissive: new THREE.Color(0x4fd6ff),
      emissiveIntensity: 1.6,
      // No albedo map at all. The cellular pack's bright cell walls were the
      // "bubble wrap" everyone could see; the body colour is the vertex ramp
      // and the pack's only job now is roughness.
      roughnessMap: getTexture('crystal.albedo') ?? null,
      emissiveMap: ramp,
      dithering: true,
    });
    mat.name = 'crystalSpire';
    mat.envMapIntensity = 0.8;
    // Remap the cellular map into a *band* of roughness rather than using it
    // raw. Raw, its bright seams land at roughness 0.05 on sub-pixel facets and
    // bloom plus chromatic aberration turn every one of them into a coloured
    // firefly — the speckle that made these read as bauble glass.
    mat.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <roughnessmap_fragment>',
        `float spireCell = clamp( texture2D( roughnessMap, vRoughnessMapUv ).g * 1.15, 0.0, 1.0 );
  // Facet variance is a close-up quality. Past ~180 m a cell is a couple of
  // pixels wide and the variance stops being material and starts being glitter,
  // so it flattens to the mean and the spire holds one clean silhouette value.
  float spireNear = 1.0 - smoothstep( 70.0, 190.0, length( vViewPosition ) );
  float roughnessFactor = mix( 0.62, mix( 0.42, 0.80, spireCell ), spireNear );`,
      );
    };
    mat.customProgramCacheKey = (): string => 'cosmic-spire-v4';

    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'crystalSpires';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();

    this.spires = mesh;
    this.spireMat = mat;
    this.group.add(mesh);
  }

  // -- crystal ground light pools -------------------------------------------

  /**
   * The pool of light a glowing formation throws onto the ground under it.
   *
   * The material rules make this mandatory for every emissive surface, and its
   * absence is why the spires looked pasted onto the regolith rather than lit
   * by it. One merged additive mesh for every cluster: one draw call, no
   * lights, and it conforms to the terrain so it never floats or z-fights.
   */
  private buildLightPools(): void {
    const specs = getTerrainMeta().spires;
    if (specs.length === 0) return;

    const SEG = 10;
    const pos: number[] = [];
    const uv: number[] = [];
    const idx: number[] = [];
    let base = 0;

    for (const sp of specs) {
      // Cluster width is the outer shard offset; the pool reaches well past it.
      const R = sp.radius * 2.6 * 1.6;
      for (let j = 0; j <= SEG; j++) {
        for (let i = 0; i <= SEG; i++) {
          const u = i / SEG;
          const w = j / SEG;
          const x = sp.x + (u - 0.5) * 2 * R;
          const z = sp.z + (w - 0.5) * 2 * R;
          pos.push(x, terrainHeightAt(x, z) + 0.08, z);
          uv.push(u, w);
        }
      }
      for (let j = 0; j < SEG; j++) {
        for (let i = 0; i < SEG; i++) {
          const a = base + j * (SEG + 1) + i;
          const b = a + 1;
          const c = a + SEG + 1;
          const d = c + 1;
          idx.push(a, c, b, b, c, d);
        }
      }
      base += (SEG + 1) * (SEG + 1);
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setIndex(idx);
    geo.computeBoundingSphere();

    const tex = createPoolDecal();
    const mat = new THREE.MeshBasicMaterial({
      color: 0x4fd6ff,
      map: tex,
      transparent: true,
      opacity: 0.2,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: true,
      fog: true,
    });
    mat.name = 'decal.crystalPool';

    const mesh = new THREE.Mesh(geo, mat);
    // The `decal.` prefix keeps the lighting rig's shadow policy off it.
    mesh.name = 'decal.crystalPool';
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.renderOrder = 2;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();

    this.pools = mesh;
    this.poolMat = mat;
    this.poolTex = tex;
    this.group.add(mesh);
  }

  // -- basalt shelf slabs ---------------------------------------------------

  /**
   * Tilted plates of exposed bedrock. The third geology archetype: without it
   * the surface is boulders and glowing cones and nothing else, and a moon made
   * of two shapes reads as a monoculture from the first frame.
   */
  private buildSlabs(): void {
    const slabs = getTerrainMeta().slabs;
    if (slabs.length === 0 || !this.propMat) return;

    const rng = new Rng(0x51ab03);
    const rings: Ring[] = [
      { y: 0, r: 0.88 },
      { y: 0.45, r: 1.0 },
      { y: 1.0, r: 0.82 },
    ];
    const geo = createPrism(5, rings, rng, 0.26);
    {
      const uvA = geo.attributes.uv as THREE.BufferAttribute;
      const arr = uvA.array as Float32Array;
      for (let i = 0; i < arr.length; i++) arr[i] *= 0.35;
      uvA.needsUpdate = true;
    }
    geo.computeBoundingSphere();

    const dummy = new THREE.Object3D();
    const colour = new THREE.Color();
    const count = slabs.length;

    // The scatter material carries an `aEmit` instanced attribute; the slabs
    // share the material (no second program, no second texture set) so they
    // have to carry the attribute too, at zero.
    geo.setAttribute('aEmit', new THREE.InstancedBufferAttribute(new Float32Array(count), 1));

    const mesh = new THREE.InstancedMesh(geo, this.propMat, count);
    mesh.name = 'geologySlabs';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;

    for (let i = 0; i < count; i++) {
      const s = slabs[i];
      dummy.position.set(s.x, s.y, s.z);
      dummy.rotation.set(0, 0, 0);
      dummy.rotateY(s.angle);
      dummy.rotateZ(s.tilt);
      dummy.scale.set(s.lengthR, s.thickness, s.widthR);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
      // #1f1e2c basalt: the hue ratio of the hex, at a level that reads dark
      // against the dust once the basalt pack has been multiplied through it.
      const v = 0.86 + ((s.seed % 97) / 97) * 0.5;
      colour.setRGB(0.098 * v, 0.093 * v, 0.172 * v);
      mesh.setColorAt(i, colour);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;

    this.slabs = mesh;
    this.slabGeo = geo;
    this.group.add(mesh);
  }

  // -- hero arches ----------------------------------------------------------

  /**
   * The span of every `arch` hero formation. The piers are height field — only
   * the thing you can see daylight under has to be geometry.
   *
   * This is the frame's focal point: a 39 m basalt arch on the far rim, read-
   * able at silhouette from anywhere in the park and the one landmark the eye
   * lands on after the foreground masses hand it off.
   *
   * Four things had to be true before it could carry that job, and none of them
   * were:
   *
   *  1. **It has to reach the ground.** The old sweep ran a fixed parameter
   *     range (S0 = -1.3 to S1 = 1.3) on the assumption that the pier stamp
   *     always rose to meet it. At this formation it does not, and the left leg
   *     terminated in a flat diagonal cut hanging in mid-air. The span is now
   *     *marched*: each leg extends until its centreline is at least
   *     `BURY_FACTOR` tube-radii below the finished height field at that XZ,
   *     then the end ring is capped. There is no parameter it can stop at.
   *  2. **It has to be the same rock as everything else.** It runs the terrain
   *     material, with `aSurfA` biased hard to the basalt channel, so it picks
   *     up `uBasA`/`uBasN`/`uBasO`, the palette lock and the cold-key hold. The
   *     slope rule inside the shader forces the legs to the biplanar wall
   *     sample, which is what gives them vertical strata instead of a smear.
   *  3. **It has to have value range.** The vertex colour drives a ramp from
   *     `#1f1e2c` to `#4a4664` — the bible's basalt pair — normalised to a
   *     multiplier so it modulates the shader's albedo instead of fighting it.
   *     Sunlit crown and shadowed underside are now four stops apart.
   *  4. **It must not read as a rubber hoop.** Per-ring radius modulation of
   *     +/-25 % along the span, four gaussian erosion notches cut horizontally
   *     round the tube, and a 14-sided smooth-shaded section instead of seven
   *     flat facets.
   */
  private buildArches(): void {
    const forms = getTerrainMeta().heroForms.filter((f) => f.kind === 'arch');
    if (forms.length === 0) return;

    /** Sides of the swept section. Seven read as facets; fourteen reads as rock. */
    const SIDES = 14;
    /** How many tube radii of the leg have to be underground before it stops. */
    const BURY_FACTOR = 1.5;
    /** Hard stop on the march, in sweep parameter. Never reached in practice. */
    const S_LIMIT = 4.2;

    // The bible's basalt pair. The terrain shader already builds its absolute
    // albedo from these two hexes, so the vertex colour cannot be the colour —
    // it has to be the *multiplier* that ramps between them. Both are therefore
    // normalised to their geometric-mean luminance and pulled 60 % of the way
    // back to grey, which keeps the value range (0.44 -> 1.86, four stops) while
    // stopping the top of the crown from going frankly blue.
    const cLow = new THREE.Color(0x1f1e2c);
    const cHigh = new THREE.Color(0x4a4664);
    const lum = (c: THREE.Color): number => c.r * 0.2126 + c.g * 0.7152 + c.b * 0.0722;
    const ref = Math.sqrt(lum(cLow) * lum(cHigh)) || 1;
    const ramp = (c: THREE.Color, out: THREE.Color): THREE.Color => {
      const l = lum(c) || 1e-4;
      return out.setRGB(
        (l / ref) * (0.4 * (c.r / l) + 0.6),
        (l / ref) * (0.4 * (c.g / l) + 0.6),
        (l / ref) * (0.4 * (c.b / l) + 0.6),
      );
    };
    const mLow = ramp(cLow, new THREE.Color());
    const mHigh = ramp(cHigh, new THREE.Color());
    const cTmp = new THREE.Color();

    const pos: number[] = [];
    const uv: number[] = [];
    const idx: number[] = [];
    let vbase = 0;

    for (const f of forms) {
      const rng = new Rng((f.seed >>> 0) || 17);
      const ca = Math.cos(f.angle);
      const sa = Math.sin(f.angle);
      const gap = f.lengthR * ARCH_GAP;
      const pierTop = f.baseY + f.height * ARCH_PIER;
      const apexY = f.baseY + f.height;
      const rise = Math.max(1, apexY - pierTop);

      // Per-facet radius jitter, shared down the whole span so the arch reads
      // as one weathered mass rather than a stack of independent rings.
      const jit: number[] = [];
      const ang: number[] = [];
      for (let k = 0; k < SIDES; k++) {
        jit.push(1 + rng.range(-0.26, 0.22));
        ang.push((k / SIDES) * TAU + rng.range(-0.10, 0.10));
      }
      // A wind-cut arch is never symmetric: one leg is thicker and the crown
      // sits off centre, which is what stops it reading as a rubber hoop.
      const skew = rng.range(-0.2, 0.2);
      const legBias = rng.range(0.1, 0.24);
      const ph1 = rng.range(0, TAU);
      const ph2 = rng.range(0, TAU);
      const ph3 = rng.range(0, TAU);

      const centreY = (s: number): number => {
        const q = s - skew;
        return apexY - rise * q * q;
      };
      const groundY = (s: number): number => {
        const u = s * gap;
        return terrainHeightAt(f.x + ca * u, f.z + sa * u);
      };
      /** Half-thickness of the section at `s`, before notches. */
      const sectionN = (s: number): number => {
        const q = s - skew;
        const swell = 0.54 + 0.46 * q * q + legBias * Math.max(0, -s);
        return f.widthR * 0.48 * swell;
      };
      const sectionW = (s: number): number => {
        const q = s - skew;
        return f.widthR * 0.74 * (0.82 + 0.18 * q * q);
      };
      const tubeR = (s: number): number => (sectionN(s) + sectionW(s)) * 0.5;

      // --- march each leg into the ground ------------------------------------
      // Not a parameter range: a search. The leg stops when — and only when —
      // its centreline is BURY_FACTOR tube-radii under the finished field.
      const march = (dir: 1 | -1): number => {
        let s = 0;
        for (let i = 1; i <= Math.ceil(S_LIMIT / 0.025); i++) {
          s = dir * i * 0.025;
          if (centreY(s) <= groundY(s) - BURY_FACTOR * tubeR(s)) return s;
        }
        return dir * S_LIMIT;
      };
      const sMin = march(-1);
      const sMax = march(1);

      const span = sMax - sMin;
      const STEPS = Math.max(36, Math.min(76, Math.round(span * 18)));

      // Four erosion notches cut horizontally round the tube. Placed clear of
      // the buried ends so they always land somewhere the eye can see them.
      const notches: Array<{ s: number; d: number; w: number }> = [];
      for (let i = 0; i < 4; i++) {
        const t = (i + 0.5 + rng.range(-0.22, 0.22)) / 4;
        notches.push({
          s: sMin + 0.14 * span + t * span * 0.72,
          d: rng.range(0.24, 0.38),
          w: rng.range(0.055, 0.115),
        });
      }
      /** Radius modulation: +/-25 % swell along the span, minus the notches. */
      const modAt = (s: number): number => {
        let m = 1 + 0.155 * Math.sin(s * 2.05 + ph1) + 0.095 * Math.sin(s * 4.73 + ph2);
        for (const n of notches) {
          const t = (s - n.s) / n.w;
          m *= 1 - n.d * Math.exp(-t * t);
        }
        return m;
      };

      const ringStart = vbase;
      for (let i = 0; i <= STEPS; i++) {
        const s = sMin + (span * i) / STEPS;
        const q = s - skew;
        const u = s * gap;
        const y = centreY(s);
        // Analytic tangent, so the sweep frame stays exact.
        const du = gap;
        const dy = -2 * rise * q;
        const tl = Math.hypot(du, dy) || 1;
        const tu = du / tl;
        const ty = dy / tl;
        // In-plane normal.
        const nu = -ty;
        const ny = tu;

        const mod = modAt(s);
        const tN = sectionN(s) * mod;
        const tW = sectionW(s) * mod;

        for (let k = 0; k < SIDES; k++) {
          const th = ang[k];
          // Slow facet drift down the span: a constant cross-section is what
          // makes a swept tube look extruded rather than eroded.
          const j = jit[k] * (1 + 0.12 * Math.sin(s * 3.1 + k * 2.27 + ph3));
          const rn = Math.cos(th) * tN * j;
          const rw = Math.sin(th) * tW * j;
          const lu = u + nu * rn;
          const ly = y + ny * rn;
          pos.push(f.x + ca * lu - sa * rw, ly, f.z + sa * lu + ca * rw);
          uv.push(k / SIDES, i * 0.5);
        }
      }

      for (let i = 0; i < STEPS; i++) {
        for (let k = 0; k < SIDES; k++) {
          const k2 = (k + 1) % SIDES;
          const a = ringStart + i * SIDES + k;
          const b = ringStart + i * SIDES + k2;
          const c = ringStart + (i + 1) * SIDES + k;
          const d = ringStart + (i + 1) * SIDES + k2;
          idx.push(a, b, c, b, d, c);
        }
      }
      vbase = ringStart + (STEPS + 1) * SIDES;

      // --- cap both buried ends ----------------------------------------------
      // A swept tube with open ends is a hole in the shadow map and a hole in
      // the silhouette the moment the ground under it moves.
      for (const end of [0, STEPS]) {
        const s = end === 0 ? sMin : sMax;
        const u = s * gap;
        const capY = centreY(s) - tubeR(s) * 0.7;
        const cx = f.x + ca * u;
        const cz = f.z + sa * u;
        pos.push(cx, capY, cz);
        uv.push(0.5, 0.5);
        const centre = vbase;
        vbase += 1;
        for (let k = 0; k < SIDES; k++) {
          const k2 = (k + 1) % SIDES;
          const a = ringStart + end * SIDES + k;
          const b = ringStart + end * SIDES + k2;
          if (end === 0) idx.push(centre, b, a);
          else idx.push(centre, a, b);
        }
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setIndex(idx);
    // Smooth, area-weighted normals across a 14-sided section: the flat-shaded
    // seven-sided facets were visible from 300 m and were the loudest single
    // "this is a swept primitive" tell in the frame.
    geo.computeVertexNormals();

    // The sweep frame (u, y, across) is right-handed, so u x across = -y and
    // the obvious winding puts every face normal *into* the tube — an inward
    // arch renders as an unlit black cut-out. Detect it from the mean of
    // (normal . outward) and flip the whole index buffer once if it is wrong.
    {
      const nAttr = geo.attributes.normal as THREE.BufferAttribute;
      const pAttr = geo.attributes.position as THREE.BufferAttribute;
      let dot = 0;
      const cx = forms[0].x;
      const cz = forms[0].z;
      for (let i = 0; i < pAttr.count; i += 7) {
        const ox = pAttr.getX(i) - cx;
        const oz = pAttr.getZ(i) - cz;
        dot += nAttr.getX(i) * ox + nAttr.getZ(i) * oz;
      }
      if (dot < 0) {
        const ia = geo.index as THREE.BufferAttribute;
        const arr = ia.array as ArrayLike<number> & { [k: number]: number };
        for (let i = 0; i < ia.count; i += 3) {
          const t = arr[i + 1];
          arr[i + 1] = arr[i + 2];
          arr[i + 2] = t;
        }
        ia.needsUpdate = true;
        geo.computeVertexNormals();
      }
    }

    // --- vertex colour + surface weights, off the finished normals -----------
    {
      const pAttr = geo.attributes.position as THREE.BufferAttribute;
      const nAttr = geo.attributes.normal as THREE.BufferAttribute;
      const n = pAttr.count;
      const col = new Float32Array(n * 3);
      const sa4 = new Float32Array(n * 4);
      const sb3 = new Float32Array(n * 3);
      const f0 = forms[0];
      for (let i = 0; i < n; i++) {
        const x = pAttr.getX(i);
        const y = pAttr.getY(i);
        const z = pAttr.getZ(i);
        const ny = nAttr.getY(i);
        // Height up the mass, plus how much sky the facet can see. A crown top
        // and a crown underside are the same height; only the second term tells
        // them apart, and that separation is the whole reason the old arch
        // photographed as one flat value.
        const hT = Math.min(1, Math.max(0, (y - f0.baseY) / Math.max(1, f0.height)));
        const skyT = 0.5 + 0.5 * ny;
        const grain = macroGrain(x, z);
        const t = Math.min(1, Math.max(0,
          0.34 * (hT * hT * 0.8 + 0.1) + 0.52 * skyT * skyT + 0.14 * grain));
        cTmp.copy(mLow).lerp(mHigh, t);
        col[i * 3] = cTmp.r;
        col[i * 3 + 1] = cTmp.g;
        col[i * 3 + 2] = cTmp.b;
        // Pure basalt: uBasA / uBasN / uBasO, the palette lock, the cold hold.
        sa4[i * 4 + 1] = 1;
        sb3[i * 3 + 2] = grain;
      }
      geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
      geo.setAttribute('aSurfA', new THREE.BufferAttribute(sa4, 4));
      geo.setAttribute('aSurfB', new THREE.BufferAttribute(sb3, 3));
    }
    geo.computeBoundingSphere();

    // The terrain material itself — same program, same palette lock, same
    // key-warmth hold, no second shading model to reconcile.
    const mat = createTerrainMaterial(this.uniforms, false);
    mat.name = 'heroArch';

    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'heroArches';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();

    this.arches = mesh;
    this.archMat = mat;
    this.group.add(mesh);
  }

  // -- geology scatter ------------------------------------------------------

  /**
   * Boulders, crystal shards, dust drifts and gravel — one geometry, one
   * material, one InstancedMesh, one draw call for every loose rock on the moon.
   *
   * Two things were wrong with the old build and both are fixed here:
   *
   *  1. It excluded the entire `PARK_HALF + 7` square — a square kilometre of
   *     ground, and the square the camera sits in for seven of eight shots. The
   *     exclusion is now per sample: an instance is dropped only where its own
   *     footprint touches a path or an occupied tile (plus 1.5 m), so the ground
   *     *between* the walkways is dressed like ground.
   *  2. Its density function was keyed off `basinDistance` alone, which is ~0
   *     across the whole basin floor — so even without the exclusion the floor
   *     would have been bare. The floor now carries a base density of its own.
   *
   * Placement is resolved once here; the path/occupancy gate is re-evaluated in
   * `refreshScatter()` whenever the park changes.
   */
  private buildScatter(): void {
    const rng = new Rng(0x7e44a1);
    const meta = getTerrainMeta();

    // A shouldered profile, not a smooth taper — a smooth taper reads as a
    // traffic cone the moment it is scaled tall.
    const rings: Ring[] = [
      { y: 0, r: 0.92 },
      { y: 0.3, r: 1.04 },
      { y: 0.62, r: 0.76 },
      { y: 0.88, r: 0.4 },
      { y: 1.0, r: 0.16 },
    ];
    const geo = createPrism(7, rings, rng, 0.32);
    // Zoom the UVs right in: mapping a whole 512 px pack onto a 1 m boulder
    // puts sub-pixel white flecks everywhere, and bloom + chromatic aberration
    // turn those into rainbow confetti at range.
    {
      const uvA = geo.attributes.uv as THREE.BufferAttribute;
      const arr = uvA.array as Float32Array;
      for (let i = 0; i < arr.length; i++) arr[i] *= 0.3;
      uvA.needsUpdate = true;
    }
    geo.computeBoundingSphere();

    const dummy = new THREE.Object3D();
    const colour = new THREE.Color();
    const rocks: ScatterItem[] = [];
    const gravel: ScatterItem[] = [];

    const inPool = (wx: number, wz: number): boolean => {
      for (const p of meta.pools) {
        if (Math.hypot(wx - p.x, wz - p.z) < p.radius * 1.35) return true;
      }
      return false;
    };

    const span = HALF_W * TILE_SIZE;

    // --- boulders, crystal shards and dust drifts, over the whole moon -------
    for (let pass = 0; pass < 2; pass++) {
      const jitter = pass * 3.5;
      for (let gz = -span; gz < span; gz += SCATTER_CELL) {
        for (let gx = -span; gx < span; gx += SCATTER_CELL) {
          const wx = gx + jitter + rng.range(0, SCATTER_CELL);
          const wz = gz + jitter + rng.range(0, SCATTER_CELL);
          if (Math.abs(wx) > span - 4 || Math.abs(wz) > span - 4) continue;

          // The entrance approach stays legible as a road. Gravel still spills
          // into it below; only the big masses keep out.
          if (wz > 60 && Math.abs(wx - ROAD_X) < 11) continue;

          const surf = surfAtWorld(wx, wz);
          if (surf === S_PLAZA || surf === S_WATER) continue;
          if (inPool(wx, wz)) continue;

          const d = basinDistance(wx, wz, TERRAIN_SEED);
          // Rim, ejecta apron and uplands keep the heavy scatter; the basin
          // floor — where the camera lives — gets a base density of its own.
          const density = Math.min(
            0.9,
            smooth01(0.74, 1.02, d) * 0.42 +
              smooth01(1.04, 1.5, d) * 0.5 +
              0.34 * (1 - smooth01(0.88, 1.2, d)),
          );
          if (rng.next() > density) continue;

          const y = terrainHeightAt(wx, wz);

          let kind = 0; // 0 boulder, 1 crystal shard, 2 dust drift
          if ((surf === S_CRYSTAL && rng.bool(0.7)) || (d > 1.15 && rng.bool(0.05))) kind = 1;
          else if (d < 1.06 || surf === S_ICE) kind = rng.bool(0.42) ? 2 : 0;

          let sx: number;
          let sy: number;
          let sz: number;
          let emit = 0;
          if (kind === 1) {
            // Chunky, varied shards. Tall skinny cones read as traffic cones.
            sx = rng.range(0.55, 1.5);
            sy = sx * rng.range(1.6, 4.4);
            sz = sx * rng.range(0.65, 1.3);
            colour.setHSL(0.53 + rng.range(-0.04, 0.03), 0.55, 0.26 + rng.range(-0.07, 0.12));
            emit = rng.range(0.2, 0.5);
          } else if (kind === 2) {
            sx = rng.range(2.4, 6.2);
            sy = rng.range(0.22, 0.7);
            sz = sx * rng.range(0.7, 1.3);
            // A dust drift *is* the dust, so it sits at the dust's own value.
            colour.setHSL(0.71 + rng.range(-0.03, 0.03), 0.30, 0.34 + rng.range(-0.06, 0.14));
          } else {
            // Inside the basin the boulder class runs smaller — a 3 m block in
            // the middle of the midway reads as an obstacle, a 1 m one reads as
            // ground. The size classes still overlap, so the field keeps its
            // silhouette variety.
            const big = smooth01(0.9, 1.15, d);
            sx = rng.range(0.55, 1.2 + 1.8 * big);
            sy = sx * rng.range(0.55, 1.05);
            sz = sx * rng.range(0.78, 1.3);
            // A boulder is the same rock as the ground, one value tier down —
            // not a black hole. At L 0.14 these photographed as silhouettes cut
            // out of the dust field rather than as masses standing on it; the
            // grounding comes from the contact-darkening foot and the cast
            // shadow, not from painting the whole rock near-black.
            colour.setHSL(0.7 + rng.range(-0.04, 0.04), 0.32, 0.23 + rng.range(-0.05, 0.16));
          }

          const tilt = kind === 1 ? rng.range(0, 0.3) : rng.range(0, 0.16);
          dummy.position.set(wx, y - sy * (kind === 1 ? 0.1 : 0.22), wz);
          dummy.rotation.set(
            Math.cos(rng.range(0, TAU)) * tilt,
            rng.range(0, TAU),
            Math.sin(rng.range(0, TAU)) * tilt,
          );
          dummy.scale.set(sx, sy, sz);
          dummy.updateMatrix();
          rocks.push({
            x: wx,
            z: wz,
            clear: Math.max(sx, sz) * 0.6,
            matrix: dummy.matrix.clone(),
            r: colour.r,
            g: colour.g,
            b: colour.b,
            emit,
            inner: Math.abs(wx) < INNER_HALF && Math.abs(wz) < INNER_HALF,
            u: rng.next(),
            u2: rng.next(),
          });
        }
      }
    }

    // --- gravel: the third size class ----------------------------------------
    // 0.25-0.6 m clumps, biased hard to the path edges so the walkway does not
    // terminate against clean ground.
    //
    // The spill band is a thin ribbon — the ground within 6 m of a walkway is a
    // few thousand square metres out of a hundred thousand — so it has to be
    // *sampled* far more finely than the boulder field or it starves: measured
    // at a 3.2 m cell, only 75 of 5575 candidates landed in the band. At 1.9 m
    // over the pad it is five times that, which is what makes the edge read.
    //
    // At that sample count a candidate cannot afford a Matrix4 and an object
    // header each, so gravel lives in one packed Float32Array and its matrices
    // are composed at write time, for the ~500 that are actually drawn.
    const gspan = Math.min(span - 4, PARK_HALF + 16);
    const gravBuf: number[] = [];
    for (let gz = -gspan; gz < gspan; gz += GRAVEL_CELL) {
      for (let gx = -gspan; gx < gspan; gx += GRAVEL_CELL) {
        const wx = gx + rng.range(0, GRAVEL_CELL);
        const wz = gz + rng.range(0, GRAVEL_CELL);
        if (surfAtWorld(wx, wz) === S_WATER) continue;
        if (inPool(wx, wz)) continue;
        if (rng.next() > 0.62) continue;

        const sx = rng.range(0.25, 0.6);
        const sy = sx * rng.range(0.42, 0.85);
        const sz = sx * rng.range(0.75, 1.45);
        // Same dust/rock hue family as the boulders, one value tier lighter so
        // the pebbles catch the key where a boulder's flank is already in shade.
        colour.setHSL(0.7 + rng.range(-0.05, 0.05), 0.28, 0.26 + rng.range(-0.06, 0.16));
        const tilt = rng.range(0, 0.42);
        gravBuf.push(
          wx, terrainHeightAt(wx, wz) - sy * 0.34, wz,
          sx, sy, sz,
          Math.cos(rng.range(0, TAU)) * tilt, rng.range(0, TAU), Math.sin(rng.range(0, TAU)) * tilt,
          colour.r, colour.g, colour.b,
          rng.next(), rng.next(),
        );
      }
    }

    if (rocks.length === 0 && gravBuf.length === 0) {
      geo.dispose();
      return;
    }
    this.rockItems = rocks;
    this.gravBuf = Float32Array.from(gravBuf);
    this.gravCount = (gravBuf.length / GRAV_STRIDE) | 0;
    this.rockOk = new Uint8Array(rocks.length);
    this.gravOk = new Uint8Array(this.gravCount);

    const mat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 1,
      metalness: 0,
      map: getTexture('basalt.albedo') ?? null,
      normalMap: getTexture('basalt.normal') ?? null,
      // No roughness map: the regolith pack carries glass-fleck spots at
      // roughness 0.13, and on sub-pixel scatter geometry those turn into
      // coloured specular fireflies once bloom gets hold of them.
      dithering: true,
    });
    mat.name = 'geologyScatter';
    mat.normalScale.set(0.9, 0.9);
    mat.envMapIntensity = 0.35;
    const glow = this.propGlow;
    const warm = this.uniforms.uKeyWarm;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uPropGlow = glow;
      shader.uniforms.uKeyWarm = warm;
      shader.vertexShader = `attribute float aEmit;\nvarying float vEmit;\nvarying float vFoot;\n${shader.vertexShader}`
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
  vEmit = aEmit;
  // Contact darkening, part 2. Every prism in this mesh — boulder, shard,
  // drift, gravel clump and shelf slab — has its base ring at local y = 0, so
  // the bottom third of any of them is the part sitting in its own dust.
  vFoot = 1.0 - smoothstep( 0.0, 0.42, position.y );`,
        );
      shader.fragmentShader = `varying float vEmit;\nvarying float vFoot;\nuniform float uPropGlow;\nuniform float uKeyWarm;\n${shader.fragmentShader}`
        // Same cold-hold as the surface shader. Boulders and plates are the
        // same geology as the ground they sit on and must swing with it, or the
        // scatter reads as warm gravel strewn over a violet moon.
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
  diffuseColor.rgb *= mix( vec3( 1.0 ), vec3( 0.94, 1.00, 1.22 ), uKeyWarm );
  // A 0.3 m gravel clump is far too small to catch its own cast shadow in the
  // map, so without this it floats exactly the way the litter decals do.
  diffuseColor.rgb *= mix( 1.0, 0.46, vFoot );`,
        )
        .replace(
          '#include <emissivemap_fragment>',
          'totalEmissiveRadiance = vColor * ( vEmit * uPropGlow );',
        );
    };
    mat.customProgramCacheKey = (): string => 'cosmic-geology-v3';

    geo.setAttribute(
      'aEmit',
      new THREE.InstancedBufferAttribute(new Float32Array(SCATTER_MAX), 1),
    );

    const mesh = new THREE.InstancedMesh(geo, mat, SCATTER_MAX);
    mesh.name = 'geologyScatter';
    // Contact darkening, part 1: a boulder that casts nothing floats on the
    // surface.
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.instanceColor = new THREE.InstancedBufferAttribute(
      new Float32Array(SCATTER_MAX * 3),
      3,
    );
    mesh.count = 0;

    this.props = mesh;
    this.propGeo = geo;
    this.propMat = mat;
    this.group.add(mesh);
  }

  /**
   * Decide which scatter candidates are actually drawn, and write them into the
   * instanced mesh.
   *
   * Cheap by construction: no noise, no height sampling, no allocation — just a
   * tile lookup per candidate. Runs once on the first frame (paths are laid by
   * the build system *after* terrain init) and again, debounced, whenever the
   * player builds or demolishes.
   */
  private refreshScatter(): void {
    const mesh = this.props;
    if (!mesh) return;
    const rocks = this.rockItems;
    const gb = this.gravBuf;
    const emitAttr = mesh.geometry.getAttribute('aEmit') as THREE.InstancedBufferAttribute;
    const colAttr = mesh.instanceColor;

    // Pass 1: which candidates are clear of everything the player has built,
    // and — for gravel — close enough to a walkway edge to read as spill.
    let nRockIn = 0;
    let nRockOut = 0;
    for (let i = 0; i < rocks.length; i++) {
      const it = rocks[i];
      const ok = !tileBlocked(it.x, it.z, it.clear);
      this.rockOk[i] = ok ? 1 : 0;
      if (ok) {
        if (it.inner) nRockIn++;
        else nRockOut++;
      }
    }
    // Gravel is gated in two classes with two budgets: the spill band along the
    // walkway edges (1 = spill), and a thinner dusting of the open ground
    // between them (2 = field). Sharing one budget let the field — which covers
    // fifty times the area — swallow the spill, and the path edge is the half
    // that matters, because it is the join the eye lands on.
    let nSpill = 0;
    let nField = 0;
    for (let i = 0; i < this.gravCount; i++) {
      const o = i * GRAV_STRIDE;
      let cls = 0;
      if (!tileBlocked(gb[o], gb[o + 2], 0.2, GRAVEL_MARGIN)) {
        const u = gb[o + 12];
        const dEdge = pathEdgeDistance(gb[o], gb[o + 2], GRAVEL_REACH);
        if (dEdge <= GRAVEL_REACH) {
          // Steep falloff inside the band: with a fixed instance budget, an
          // even 6 m spread reads as "a few pebbles somewhere near the path"
          // while the same count concentrated in the first couple of metres
          // reads as the walkway spilling into the dust, which is the defect.
          if (u < 1 - 0.45 * Math.pow(dEdge / GRAVEL_REACH, 0.55)) cls = 1;
        } else if (u < 0.16) cls = 2;
      }
      this.gravOk[i] = cls;
      if (cls === 1) nSpill++;
      else if (cls === 2) nField++;
    }

    // Pass 2: thin each class to its budget with its own stable per-item
    // uniform, so the survivors stay evenly spread instead of the loop simply
    // running out of instances halfway across the map.
    const inBudget = Math.min(ROCK_BUDGET_INNER, nRockIn);
    const outBudget = Math.min(ROCK_BUDGET_OUTER, nRockOut);
    const spillBudget = Math.min(GRAVEL_SPILL_BUDGET, nSpill);
    const fieldBudget = Math.max(
      0,
      Math.min(SCATTER_MAX - inBudget - outBudget - spillBudget, nField),
    );
    const keepIn = nRockIn > 0 ? inBudget / nRockIn : 0;
    const keepOut = nRockOut > 0 ? outBudget / nRockOut : 0;
    const keepSpill = nSpill > 0 ? spillBudget / nSpill : 0;
    const keepField = nField > 0 ? fieldBudget / nField : 0;

    const colour = SCRATCH_COLOUR;
    let n = 0;
    const write = (it: ScatterItem): void => {
      mesh.setMatrixAt(n, it.matrix);
      colour.setRGB(it.r, it.g, it.b);
      mesh.setColorAt(n, colour);
      emitAttr.setX(n, it.emit);
      n++;
    };
    for (let i = 0; i < rocks.length && n < SCATTER_MAX; i++) {
      if (this.rockOk[i] && rocks[i].u2 < (rocks[i].inner ? keepIn : keepOut)) write(rocks[i]);
    }
    const dummy = SCRATCH_OBJ;
    for (let i = 0; i < this.gravCount && n < SCATTER_MAX; i++) {
      const cls = this.gravOk[i];
      if (!cls) continue;
      const o = i * GRAV_STRIDE;
      if (gb[o + 13] >= (cls === 1 ? keepSpill : keepField)) continue;
      dummy.position.set(gb[o], gb[o + 1], gb[o + 2]);
      dummy.scale.set(gb[o + 3], gb[o + 4], gb[o + 5]);
      dummy.rotation.set(gb[o + 6], gb[o + 7], gb[o + 8]);
      dummy.updateMatrix();
      mesh.setMatrixAt(n, dummy.matrix);
      colour.setRGB(gb[o + 9], gb[o + 10], gb[o + 11]);
      mesh.setColorAt(n, colour);
      emitAttr.setX(n, 0);
      n++;
    }

    mesh.count = n;
    mesh.instanceMatrix.needsUpdate = true;
    emitAttr.needsUpdate = true;
    if (colAttr) colAttr.needsUpdate = true;
    this.scatterReady = true;
  }

  // -- distant ridge apron --------------------------------------------------

  private buildRidge(): void {
    const step = 1;
    const peri: Array<{ x: number; z: number; h: number }> = [];
    const push = (ix: number, iz: number): void => {
      peri.push({
        x: (ix - HALF_W) * TILE_SIZE,
        z: (iz - HALF_H) * TILE_SIZE,
        h: vh(ix, iz),
      });
    };
    for (let i = 0; i < GRID_W; i += step) push(i, 0);
    for (let i = 0; i < GRID_H; i += step) push(GRID_W, i);
    for (let i = GRID_W; i > 0; i -= step) push(i, GRID_H);
    for (let i = GRID_H; i > 0; i -= step) push(0, i);
    const n = peri.length;

    interface RingSpec {
      k: number;
      circ: number;
      amp: number;
      base: number;
      follow: number;
    }
    const specs: RingSpec[] = [
      // Foothills only: the sky system owns the 1 km horizon range, so this
      // apron just carries the eye from the playable grid out to meet it.
      { k: 1.0, circ: 0.0, amp: 0, base: 0, follow: 1 },
      { k: 1.28, circ: 0.1, amp: 8, base: 1.5, follow: 0.65 },
      { k: 1.9, circ: 0.36, amp: 19, base: 4, follow: 0.3 },
      { k: 2.8, circ: 0.68, amp: 32, base: 7, follow: 0.08 },
      { k: 3.9, circ: 0.94, amp: 26, base: 4, follow: 0 },
      { k: 5.2, circ: 1.0, amp: 9, base: -12, follow: 0 },
    ];

    // --- vertex grid: rings x perimeter, indexed ----------------------------
    const rings = specs.length;
    const vcount = rings * n;
    const pos = new Float32Array(vcount * 3);
    const col = new Float32Array(vcount * 3);
    // Constant, mid-range surface weights. The apron is upland rock under a
    // dust mantle, and holding the weights constant means the shader takes
    // exactly the same path here as it does on the chunk field.
    const sa = new Float32Array(vcount * 4);
    const sb = new Float32Array(vcount * 3);

    for (let s = 0; s < rings; s++) {
      const spec = specs[s];
      for (let i = 0; i < n; i++) {
        const p = peri[i];
        const len = Math.hypot(p.x, p.z) || 1;
        const cx = (p.x / len) * 240 * spec.k;
        const cz = (p.z / len) * 240 * spec.k;
        const x = p.x * spec.k * (1 - spec.circ) + cx * spec.circ;
        const z = p.z * spec.k * (1 - spec.circ) + cz * spec.circ;
        let h = spec.base + p.h * spec.follow;
        if (spec.amp > 0) {
          const r1 = ridgeNoise(x / 195, z / 195, 60271);
          const r2 = ridgeNoise(x / 68, z / 68, 917);
          h += (Math.pow(r1, 1.7) * 0.78 + Math.pow(r2, 2.1) * 0.22) * spec.amp;
        }
        const v = s * n + i;
        const q = v * 3;
        pos[q] = x;
        pos[q + 1] = h;
        pos[q + 2] = z;

        // Same macro value field as the chunks, sampled at the same world
        // scale, so the join carries one continuous brightness. The apron has
        // no per-vertex normal yet at this point, so it takes the ring's own
        // radial gradient as its slope term.
        const slopeApron =
          s > 0 && spec.amp > 0 ? Math.min(0.5, spec.amp / 140) : 0.04;
        const mv = macroTint(x, z, slopeApron);
        col[q] = mv[0];
        col[q + 1] = mv[1];
        col[q + 2] = mv[2];

        const a = v * 4;
        sa[a] = 0.62;      // regolith
        sa[a + 1] = 0.38;  // basalt
        sa[a + 2] = 0;
        sa[a + 3] = 0;
        sb[q] = 0;
        sb[q + 1] = 0;
        sb[q + 2] = mv[3]; // macro, drives the pack blend exactly as on a chunk
      }
    }

    const idx = new Uint32Array((rings - 1) * n * 6);
    let k = 0;
    for (let s = 0; s < rings - 1; s++) {
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const a = s * n + i;
        const b = s * n + j;
        const c = (s + 1) * n + i;
        const d = (s + 1) * n + j;
        idx[k++] = a; idx[k++] = c; idx[k++] = b;
        idx[k++] = b; idx[k++] = c; idx[k++] = d;
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.setAttribute('aSurfA', new THREE.BufferAttribute(sa, 4));
    geo.setAttribute('aSurfB', new THREE.BufferAttribute(sb, 3));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    // Smooth, area-weighted normals. The old build wrote hard facet normals,
    // which is what put visible faceting on the range silhouettes; the chunk
    // field has always been smooth-shaded and the apron has to match it.
    geo.computeVertexNormals();
    // The perimeter walk runs clockwise on two of the four grid edges, so the
    // ring quads come out wound opposite to the chunk grid and every normal
    // points into the moon — the apron renders unlit, which is a seam of its
    // own kind. Detect it from the mean normal and flip once.
    {
      const nAttr = geo.attributes.normal as THREE.BufferAttribute;
      const na = nAttr.array as Float32Array;
      let sumY = 0;
      for (let i = 1; i < na.length; i += 3) sumY += na[i];
      if (sumY < 0) {
        for (let i = 0; i < na.length; i++) na[i] = -na[i];
        for (let i = 0; i < idx.length; i += 3) {
          const t = idx[i + 1];
          idx[i + 1] = idx[i + 2];
          idx[i + 2] = t;
        }
        (geo.index as THREE.BufferAttribute).needsUpdate = true;
      }
    }
    // The innermost ring sits exactly on the grid perimeter, shared with the
    // chunk field. Its normal has to be the chunk's analytic normal or the
    // shading kinks along the join — the seam we are here to remove.
    {
      const nAttr = geo.attributes.normal as THREE.BufferAttribute;
      const tmpN = new THREE.Vector3();
      for (let i = 0; i < n; i++) {
        terrainNormalAt(pos[i * 3], pos[i * 3 + 2], tmpN);
        nAttr.setXYZ(i, tmpN.x, tmpN.y, tmpN.z);
      }
      nAttr.needsUpdate = true;
    }
    geo.computeBoundingSphere();

    // Defect fix: the apron used to carry its own MeshStandardMaterial at a
    // different roughness and envMapIntensity, with its own vertex colours and
    // its own tint hack. Two shading models on one continuous surface can never
    // be reconciled by tuning, so it now runs the terrain material itself.
    const mat = createTerrainMaterial(this.uniforms, true);

    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'distantRidge';
    // Casting is off by policy (a 1 km backdrop would shadow the whole park),
    // but it receives, exactly like a chunk.
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();

    this.ridge = mesh;
    this.ridgeMat = mat;
    this.group.add(mesh);
  }

  // -- per-frame ------------------------------------------------------------

  /**
   * How amber the key light currently is, 0..1.
   *
   * Read straight off the scene's shadow-casting directional light rather than
   * imported from the lighting rig, so this stays a one-way observation with no
   * module coupling. It is what lets the geology hold the bible's cold violet
   * through a golden-hour key that is, by design, very warm.
   */
  private keyWarmth(ctx: GameContext): number {
    if (!this.key) {
      ctx.scene.traverse((o) => {
        const l = o as THREE.DirectionalLight;
        if (!this.key && l.isDirectionalLight && l.castShadow) this.key = l;
      });
      if (!this.key) return 0;
    }
    const c = this.key.color;
    const r = Math.max(c.r, 1e-4);
    const w = ((r - c.b) / r) * 1.6;
    return w < 0 ? 0 : w > 1 ? 1 : w;
  }

  update(dt: number, ctx: GameContext): void {
    const t = ctx.timeUniform.value;
    const f = ((ctx.state.clock.dayFraction % 1) + 1) % 1;
    // 1 = deep night, 0 = full day. Self-contained so the terrain never has to
    // wait on the sky system to publish an ephemeris.
    const night = Math.min(1, 1 - smooth01(0.19, 0.33, f) + smooth01(0.83, 0.97, f));

    this.uniforms.uTerrTime.value = t;
    this.uniforms.uTerrNight.value = night;
    this.uniforms.uKeyWarm.value = this.keyWarmth(ctx);

    const pulse = 0.72 + 0.28 * Math.sin(t * 0.45);
    this.propGlow.value = (0.14 + 0.85 * night) * pulse;
    if (this.spireMat) this.spireMat.emissiveIntensity = (0.55 + 1.75 * night) * pulse;
    // The ground pool is driven by exactly the same night factor as the crystal
    // that casts it, so the light and its pool can never disagree.
    if (this.poolMat) this.poolMat.opacity = (0.05 + 0.42 * night) * pulse;

    // Re-gate the geology scatter against the built park. A few thousand tile
    // lookups, no allocation, and never more than once per debounce window.
    if (this.scatterDirty) {
      this.scatterTimer -= dt;
      if (this.scatterTimer <= 0) {
        this.scatterDirty = false;
        this.refreshScatter();
      }
    }

    // Amortised rebuild: at most one chunk per frame.
    if (dirtyChunks.size > 0) {
      const it = dirtyChunks.values().next();
      if (!it.done) {
        dirtyChunks.delete(it.value);
        const c = this.chunks[it.value];
        if (c) refreshChunk(c);
      }
    }
  }

  dispose(): void {
    this.offReload?.();
    this.offReload = null;
    for (const c of this.chunks) c.geo.dispose();
    this.chunks.length = 0;
    this.material?.dispose();
    this.props?.dispose();
    this.propGeo?.dispose();
    this.propMat?.dispose();
    this.spires?.geometry.dispose();
    this.spireMat?.dispose();
    this.spireRamp?.dispose();
    this.pools?.geometry.dispose();
    this.poolMat?.dispose();
    this.poolTex?.dispose();
    this.slabs?.dispose();
    this.slabGeo?.dispose();
    this.arches?.geometry.dispose();
    this.archMat?.dispose();
    this.ridge?.geometry.dispose();
    this.ridgeMat?.dispose();
    this.group.removeFromParent();
    this.group.clear();
    this.props = null;
    this.spires = null;
    this.spireRamp = null;
    this.pools = null;
    this.poolMat = null;
    this.poolTex = null;
    this.slabs = null;
    this.slabGeo = null;
    this.arches = null;
    this.ridge = null;
    this.rockItems = [];
    this.gravBuf = new Float32Array(0);
    this.gravCount = 0;
    this.rockOk = new Uint8Array(0);
    this.gravOk = new Uint8Array(0);
    this.scatterReady = false;
    this.scatterDirty = true;
    this.scatterTimer = 0;
    dirtyChunks.clear();
  }
}
