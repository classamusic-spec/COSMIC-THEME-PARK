/**
 * Cosmic Theme Park — placed-entity renderer.
 *
 * Owns the visual for every `PlacedEntity` in `state.entities`: rides, shops,
 * facilities and scenery. The simulation owns the data; this file owns the
 * pixels.
 *
 * Draw-call model
 * ---------------
 * The three families are drawn very differently, because a park has very
 * different *counts* of each:
 *
 *  * **Rides** (tens) — one `RideModel` per placement from `@/assets/RideModels`.
 *    Each is already merged down to ~6–11 meshes and carries its own animator.
 *  * **Shops / facilities** (tens) — one `buildShopModel()` group per placement,
 *    four meshes each, all geometry shared between placements of the same def.
 *  * **Scenery** (hundreds) — never a per-placement object. Every placement of
 *    a def is one instance inside a shared `InstancedMesh` set built from
 *    `getSceneryTemplate()`. Cost is per *definition*, not per placement, so a
 *    park with four hundred lamps and benches costs the same ~30 draw calls as
 *    a park with four.
 *
 * Per-instance variation
 * ----------------------
 * The art bible forbids copy-paste rows. Every scenery instance gets a rotation
 * jitter of ±4°, a uniform scale jitter of ±8 % and a colour multiplier picked
 * from a small tint set — all derived deterministically from the entity id, so
 * a reloaded save looks identical. The tint rides on `InstancedMesh.instanceColor`,
 * which three multiplies into `vColor`; because the prop materials fold `vColor`
 * into `totalEmissiveRadiance` as well, the same one number quietly varies bulb
 * warmth across a string of lamps.
 *
 * Status reads instantly
 * ----------------------
 *  * `construction` — the finished machine is drawn as a mint hologram inside a
 *    lattice scaffold with amber warning strobes.
 *  * `broken` — a flashing amber beacon with a halo, plus a ballistic spark
 *    fountain at the ride's base.
 *  * `closed` — every emissive material is swapped for a dimmed variant, so the
 *    neon goes to standby without the structure disappearing.
 *
 * Everything else — selection ring, inverted-hull outline, build ghost — is
 * built lazily and torn down the moment it stops being needed.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { getMaterial, getTexture, neonMaterial } from '@/assets/Materials';
import {
  buildRideModel,
  disposeRideModels,
  type RideModel,
} from '@/assets/RideModels';
import {
  buildSceneryAnimated,
  buildShopModel,
  disposePropModels,
  getSceneryTemplate,
  type InstancedPart,
} from '@/assets/PropModels';
import { getDef } from '@/build/Catalog';
import { bus } from '@/core/events';
import { hash2 } from '@/core/rng';
import type { GameContext, System } from '@/core/system';
import {
  TILE_SIZE,
  isRide,
  tileToWorld,
  type CatalogItem,
  type EntityStatus,
  type PlacedEntity,
  type RideDef,
  type TileCoord,
} from '@/core/types';
import { terrainHeightAt } from '@/world/Terrain';

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

/** Beyond this, animated parts stop ticking and scenery instances switch off. */
const LOD_FAR = 180;
/** Hysteresis band so a prop on the boundary does not strobe in and out. */
const LOD_HYST = 14;
/** Per-placement animated scenery overlays are expensive; cull them sooner. */
const LOD_ANIM_SCENERY = 130;
/** Scenery visibility is re-evaluated over this many frames, round-robin. */
const VIS_SLICES = 6;

const TAU = Math.PI * 2;
const DEG = Math.PI / 180;

// ---------------------------------------------------------------------------
// Scratch — the per-frame path allocates nothing
// ---------------------------------------------------------------------------

const _v0 = new THREE.Vector3();
const _v1 = new THREE.Vector3();
const _q0 = new THREE.Quaternion();
const _e0 = new THREE.Euler();
const _s0 = new THREE.Vector3();
const _m0 = new THREE.Matrix4();
const _mProj = new THREE.Matrix4();
const _sphere = new THREE.Sphere();
const _frustum = new THREE.Frustum();
const _col = new THREE.Color();
const _box = new THREE.Box3();

function clamp(v: number, a: number, b: number): number {
  return v < a ? a : v > b ? b : v;
}

/** Deterministic 0..1 from an entity id and a channel index. */
function idNoise(id: number, channel: number): number {
  return hash2(id, channel, 0x5eed);
}

/**
 * Ground height for a footprint. Sampling the centre alone makes a 5×5 ride
 * hover at one corner on a slope, so the four corners and the centre are
 * averaged and the result nudged down a hair — a slab that bites very slightly
 * into the regolith reads as founded; one that floats reads as broken.
 */
function groundYFor(wx: number, wz: number, w: number, h: number): number {
  if (w <= 1 && h <= 1) return terrainHeightAt(wx, wz) - 0.02;
  const ex = (w * TILE_SIZE) * 0.5 - 0.4;
  const ez = (h * TILE_SIZE) * 0.5 - 0.4;
  const sum =
    terrainHeightAt(wx, wz) +
    terrainHeightAt(wx - ex, wz - ez) +
    terrainHeightAt(wx + ex, wz - ez) +
    terrainHeightAt(wx - ex, wz + ez) +
    terrainHeightAt(wx + ex, wz + ez);
  return sum / 5 - 0.06;
}

/** Footprint after rotation — odd quarter-turns swap the axes. */
function rotatedFootprint(w: number, h: number, rotation: number): { w: number; h: number } {
  return rotation & 1 ? { w: h, h: w } : { w, h };
}

// ---------------------------------------------------------------------------
// Shared, lazily-built resources
//
// Everything below is created on first use and freed in `dispose()`. Nothing
// here is a per-entity allocation.
// ---------------------------------------------------------------------------

const ownedGeo: THREE.BufferGeometry[] = [];
const ownedMat: THREE.Material[] = [];

function keepG<T extends THREE.BufferGeometry>(g: T): T {
  ownedGeo.push(g);
  return g;
}
function keepM<T extends THREE.Material>(m: T): T {
  ownedMat.push(m);
  return m;
}

/**
 * Dimmed variant of a material, for `closed`.
 *
 * `Material.copy()` does not carry `onBeforeCompile` / `customProgramCacheKey`
 * across — they are own properties, not prototype state — and the prop and ride
 * emissive materials depend on that patch to route vertex colour into
 * `totalEmissiveRadiance`. Cloning without re-hanging the hooks turns every
 * neon tube flat white, so they are copied by reference here. The cache key
 * stays identical, so three keeps sharing the compiled program.
 */
const dimCache = new Map<string, THREE.Material>();

function dimVariant(src: THREE.Material, k: number): THREE.Material {
  const key = `${src.uuid}@${k}`;
  let m = dimCache.get(key);
  if (m) return m;
  const clone = src.clone();
  clone.onBeforeCompile = src.onBeforeCompile;
  clone.customProgramCacheKey = src.customProgramCacheKey;
  const std = clone as THREE.MeshStandardMaterial;
  if (typeof std.emissiveIntensity === 'number') std.emissiveIntensity *= k;
  const basic = clone as unknown as { color?: THREE.Color; isMeshBasicMaterial?: boolean };
  if (basic.isMeshBasicMaterial && basic.color) basic.color.multiplyScalar(k);
  // The clone is invisible to `setEnvironment()`, so it would hold a reference
  // to a PMREM target the sky may later dispose. These are all near-black
  // emissive bases, so dropping the reflection costs nothing and cannot dangle.
  const env = clone as unknown as { envMap?: THREE.Texture | null };
  if ('envMap' in env) env.envMap = null;
  clone.name = `${src.name}.dim`;
  dimCache.set(key, clone);
  keepM(clone);
  return clone;
}

/**
 * True for anything that carries light — the set `closed` dims.
 *
 * Note the emissive *colour* test: every `MeshStandardMaterial` reports
 * `emissiveIntensity === 1` whether or not it emits, so intensity alone would
 * match painted panels and clone the entire park.
 */
function isLightMaterial(m: THREE.Material): boolean {
  const std = m as THREE.MeshStandardMaterial;
  const e = std.emissive;
  if (e && e.r + e.g + e.b > 0.02 && (std.emissiveIntensity ?? 0) > 0.01) return true;
  return m.name.includes('glow');
}

// --- selection ring --------------------------------------------------------

let ringMat: THREE.ShaderMaterial | null = null;

function selectionRingMaterial(): THREE.ShaderMaterial {
  if (ringMat) return ringMat;
  ringMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uColor: { value: new THREE.Color(0x4ff0c1) },
    },
    vertexShader: `
      attribute vec2 aRing;
      varying vec2 vRing;
      void main() {
        vRing = aRing;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float uTime;
      uniform vec3 uColor;
      varying vec2 vRing;
      void main() {
        // Soft across the band, dashed around it, breathing over time.
        float band = smoothstep(0.0, 0.32, vRing.x) * smoothstep(1.0, 0.68, vRing.x);
        float sweep = fract(vRing.y * 28.0 - uTime * 0.9);
        float dash = mix(0.42, 1.0, smoothstep(0.42, 0.5, sweep) * smoothstep(1.0, 0.92, sweep));
        float chase = pow(max(0.0, sin((vRing.y - uTime * 0.16) * 6.2831)), 10.0);
        float pulse = 0.72 + 0.28 * sin(uTime * 3.4);
        float a = band * dash * pulse * 0.8 + chase * band * 0.9;
        gl_FragColor = vec4(uColor * (0.9 + chase * 1.1), a);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: true,
  });
  ringMat.name = 'entity.selectRing';
  return keepM(ringMat);
}

/**
 * A flat annulus whose vertices are pinned to the terrain, built in world space
 * so the object itself stays at the origin and never fights a parent transform.
 * Rebuilt only when the selection changes.
 */
function buildRingGeometry(cx: number, cz: number, r0: number, r1: number): THREE.BufferGeometry {
  const seg = 96;
  const pos = new Float32Array((seg + 1) * 2 * 3);
  const ring = new Float32Array((seg + 1) * 2 * 2);
  const idx: number[] = [];
  for (let i = 0; i <= seg; i++) {
    const t = i / seg;
    const a = t * TAU;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    for (let k = 0; k < 2; k++) {
      const r = k === 0 ? r0 : r1;
      const x = cx + ca * r;
      const z = cz + sa * r;
      const o = (i * 2 + k) * 3;
      pos[o] = x;
      pos[o + 1] = terrainHeightAt(x, z) + 0.14;
      pos[o + 2] = z;
      const ro = (i * 2 + k) * 2;
      ring[ro] = k;
      ring[ro + 1] = t;
    }
    if (i < seg) {
      const b = i * 2;
      idx.push(b, b + 1, b + 3, b, b + 3, b + 2);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('aRing', new THREE.BufferAttribute(ring, 2));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}

// --- selection halo + brackets ---------------------------------------------

/**
 * The "soft outline".
 *
 * An inverted-hull outline is the textbook answer and it is the wrong one here:
 * the ride and prop geometry arrives pre-merged, and RideModels deliberately
 * flips the winding of canopy under-shells (`inward()`), so extruding along the
 * vertex normal pushes those faces *through* the model and the hull covers the
 * very thing it is meant to trace.
 *
 * A depth-tested additive halo behind the entity has no such failure mode: the
 * machine occludes the middle of the quad, so only the fringe survives — a soft
 * glowing rim around the true silhouette, whatever the geometry does, for one
 * draw call.
 */
let haloSelMat: THREE.MeshBasicMaterial | null = null;
let haloSelGeo: THREE.BufferGeometry | null = null;

function selectionHalo(): { geo: THREE.BufferGeometry; mat: THREE.MeshBasicMaterial } {
  if (!haloSelGeo) haloSelGeo = keepG(new THREE.PlaneGeometry(2, 2));
  if (!haloSelMat) {
    haloSelMat = keepM(
      new THREE.MeshBasicMaterial({
        map: getTexture('glow') ?? null,
        color: new THREE.Color(0x4ff0c1),
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        toneMapped: true,
      }),
    );
    haloSelMat.name = 'entity.selectHalo';
  }
  return { geo: haloSelGeo, mat: haloSelMat };
}

/**
 * Four floating corner brackets around the entity's envelope — the piece that
 * makes the selection legible for a seven-year-old at a glance. Merged to one
 * geometry, cached per envelope size.
 */
const bracketCache = new Map<string, THREE.BufferGeometry>();

function bracketGeometry(w: number, d: number, h: number): THREE.BufferGeometry {
  const key = `${w.toFixed(1)}x${d.toFixed(1)}x${h.toFixed(1)}`;
  const cached = bracketCache.get(key);
  if (cached) return cached;
  const parts: THREE.BufferGeometry[] = [];
  const hw = w * 0.5;
  const hd = d * 0.5;
  const arm = Math.max(0.6, Math.min(w, d) * 0.18);
  const bar = Math.max(0.07, Math.min(w, d) * 0.02);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      for (const sy of [0, 1]) {
        const y = sy ? h : 0;
        const yOff = sy ? -arm * 0.5 : arm * 0.5;
        // Three bars meeting at the corner: two horizontal, one vertical.
        const a = new THREE.BoxGeometry(arm, bar, bar);
        a.translate(sx * (hw - arm * 0.5), y, sz * hd);
        parts.push(a);
        const b = new THREE.BoxGeometry(bar, bar, arm);
        b.translate(sx * hw, y, sz * (hd - arm * 0.5));
        parts.push(b);
        const c = new THREE.BoxGeometry(bar, arm, bar);
        c.translate(sx * hw, y + yOff, sz * hd);
        parts.push(c);
      }
    }
  }
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  const out = merged ?? new THREE.BufferGeometry();
  out.computeBoundingSphere();
  bracketCache.set(key, out);
  keepG(out);
  return out;
}

let bracketMat: THREE.MeshBasicMaterial | null = null;

function bracketMaterial(): THREE.MeshBasicMaterial {
  if (!bracketMat) {
    bracketMat = keepM(
      new THREE.MeshBasicMaterial({
        color: new THREE.Color(0x63f5cd),
        transparent: true,
        opacity: 0.7,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        toneMapped: true,
      }),
    );
    bracketMat.name = 'entity.selectBracket';
  }
  return bracketMat;
}

// --- holographic preview (build ghost + under-construction machine) --------

/**
 * A translucent scanline hologram.
 *
 * Deliberately *not* the shared `holo` material from `@/assets/Materials`: that
 * one is authored for a single thin object like the projector's planet, and
 * running a whole ride through it stacks a hundred additive layers into a solid
 * white-green blob. Straight alpha over front faces only keeps the silhouette
 * readable however much geometry is behind it.
 */
function makeHoloMaterial(name: string, hex: number): THREE.ShaderMaterial {
  const m = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(hex) },
      uTime: { value: 0 },
    },
    vertexShader: `
      varying vec3 vN;
      varying vec3 vV;
      varying float vY;
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vN = normalize(normalMatrix * normal);
        vV = normalize(-mv.xyz);
        vY = (modelMatrix * vec4(position, 1.0)).y;
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: `
      uniform vec3 uColor;
      uniform float uTime;
      varying vec3 vN;
      varying vec3 vV;
      varying float vY;
      void main() {
        float fres = pow(1.0 - clamp(dot(normalize(vN), normalize(vV)), 0.0, 1.0), 2.2);
        float scan = 0.55 + 0.45 * sin(vY * 5.5 - uTime * 2.6);
        float sweep = smoothstep(0.86, 1.0, sin(vY * 0.9 - uTime * 1.1));
        float a = 0.18 + fres * 0.42 + scan * 0.06 + sweep * 0.18;
        gl_FragColor = vec4(uColor * (0.26 + fres * 0.8 + scan * 0.14 + sweep * 0.5), a);
      }
    `,
    transparent: true,
    depthWrite: false,
    side: THREE.FrontSide,
    blending: THREE.NormalBlending,
    toneMapped: true,
  });
  m.name = name;
  return keepM(m);
}

let ghostMat: THREE.ShaderMaterial | null = null;
let constructionMat: THREE.ShaderMaterial | null = null;

function ghostMaterial(): THREE.ShaderMaterial {
  if (!ghostMat) ghostMat = makeHoloMaterial('entity.ghost', 0x4ff0c1);
  return ghostMat;
}

/** Mint preview of the finished machine, shown inside its scaffold. */
function constructionMaterial(): THREE.ShaderMaterial {
  if (!constructionMat) constructionMat = makeHoloMaterial('entity.construction', 0x6ff2d0);
  return constructionMat;
}

let padMat: THREE.ShaderMaterial | null = null;

/** The tile pad under a ghost: a grid of cells with a bright border. */
function ghostPadMaterial(): THREE.ShaderMaterial {
  if (padMat) return padMat;
  padMat = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(0x4ff0c1) },
      uTime: { value: 0 },
      uTiles: { value: new THREE.Vector2(1, 1) },
    },
    vertexShader: `
      varying vec2 vUvp;
      void main() {
        vUvp = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 uColor;
      uniform float uTime;
      uniform vec2 uTiles;
      varying vec2 vUvp;
      float lineMask(float v, float w) {
        float d = min(fract(v), 1.0 - fract(v));
        return 1.0 - smoothstep(0.0, w, d);
      }
      void main() {
        vec2 g = vUvp * uTiles;
        float grid = max(lineMask(g.x, 0.05), lineMask(g.y, 0.05));
        vec2 e = min(vUvp, 1.0 - vUvp);
        float border = 1.0 - smoothstep(0.0, 0.03, min(e.x, e.y));
        float sweep = 0.5 + 0.5 * sin((vUvp.x + vUvp.y) * 6.0 - uTime * 3.0);
        // Mostly a drawn grid, not a filled slab — the ground must stay visible
        // so the player can judge what is underneath before committing.
        float a = (grid * 0.22 + border * 0.7 + 0.035) * (0.6 + sweep * 0.4);
        gl_FragColor = vec4(uColor * (0.7 + border * 1.4 + grid * 0.5), a);
      }
    `,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    toneMapped: true,
  });
  padMat.name = 'entity.ghostPad';
  return keepM(padMat);
}

// --- broken / construction FX ---------------------------------------------

let sparkGeo: THREE.BufferGeometry | null = null;
let sparkMat: THREE.MeshBasicMaterial | null = null;
let haloGeo: THREE.BufferGeometry | null = null;
let haloMat: THREE.MeshBasicMaterial | null = null;
let beaconGeo: THREE.BufferGeometry | null = null;

function sparkResources(): { geo: THREE.BufferGeometry; mat: THREE.MeshBasicMaterial } {
  if (!sparkGeo) sparkGeo = keepG(new THREE.PlaneGeometry(0.7, 0.7));
  if (!sparkMat) {
    sparkMat = keepM(
      new THREE.MeshBasicMaterial({
        map: getTexture('spark') ?? getTexture('glow') ?? null,
        color: new THREE.Color(0xffb257),
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        toneMapped: true,
      }),
    );
    sparkMat.name = 'entity.spark';
  }
  return { geo: sparkGeo, mat: sparkMat };
}

function haloResources(): { geo: THREE.BufferGeometry; mat: THREE.MeshBasicMaterial } {
  if (!haloGeo) haloGeo = keepG(new THREE.PlaneGeometry(3.4, 3.4));
  if (!haloMat) {
    haloMat = keepM(
      new THREE.MeshBasicMaterial({
        map: getTexture('glow') ?? null,
        color: new THREE.Color(0xffb020),
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        toneMapped: true,
      }),
    );
    haloMat.name = 'entity.halo';
  }
  return { geo: haloGeo, mat: haloMat };
}

function beaconGeometry(): THREE.BufferGeometry {
  if (!beaconGeo) beaconGeo = keepG(new THREE.SphereGeometry(0.34, 10, 8));
  return beaconGeo;
}

/**
 * Construction scaffold: corner standards, three lifts of ledgers, diagonal
 * bracing and a kick board. Cached per footprint+height so a row of half-built
 * stalls shares one buffer.
 */
const scaffoldCache = new Map<string, THREE.BufferGeometry>();

function scaffoldGeometry(w: number, d: number, h: number): THREE.BufferGeometry {
  const key = `${w.toFixed(1)}x${d.toFixed(1)}x${h.toFixed(1)}`;
  const cached = scaffoldCache.get(key);
  if (cached) return cached;

  const parts: THREE.BufferGeometry[] = [];
  const hw = w * 0.5;
  const hd = d * 0.5;
  const lifts = Math.max(2, Math.min(5, Math.round(h / 3.4)));
  const tube = (
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    r: number,
  ): void => {
    _v0.set(bx - ax, by - ay, bz - az);
    const len = _v0.length();
    if (len < 1e-3) return;
    const g = new THREE.CylinderGeometry(r, r, len, 6, 1, true);
    _v1.copy(_v0).normalize();
    _q0.setFromUnitVectors(new THREE.Vector3(0, 1, 0), _v1);
    _v0.set((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5);
    _s0.set(1, 1, 1);
    g.applyMatrix4(_m0.compose(_v0, _q0, _s0));
    parts.push(g);
  };

  const corners: [number, number][] = [
    [-hw, -hd], [hw, -hd], [hw, hd], [-hw, hd],
  ];
  // Standards + base plates.
  for (const [cx, cz] of corners) {
    tube(cx, 0, cz, cx, h, cz, 0.075);
    const plate = new THREE.BoxGeometry(0.34, 0.08, 0.34);
    plate.translate(cx, 0.04, cz);
    parts.push(plate);
  }
  // Ledgers at each lift, plus a diagonal per bay that alternates direction.
  for (let l = 1; l <= lifts; l++) {
    const y = (l / lifts) * h;
    for (let c = 0; c < 4; c++) {
      const [ax, az] = corners[c];
      const [bx, bz] = corners[(c + 1) & 3];
      tube(ax, y, az, bx, y, bz, 0.05);
      const yPrev = ((l - 1) / lifts) * h;
      if ((c + l) & 1) tube(ax, yPrev, az, bx, y, bz, 0.038);
      else tube(bx, yPrev, bz, ax, y, az, 0.038);
    }
    // Toe board — every other lift only, or the cage reads as solid shelving.
    if (l & 1) continue;
    for (let c = 0; c < 4; c++) {
      const [ax, az] = corners[c];
      const [bx, bz] = corners[(c + 1) & 3];
      const len = Math.hypot(bx - ax, bz - az);
      const board = new THREE.BoxGeometry(len, 0.13, 0.04);
      const ang = Math.atan2(bz - az, bx - ax);
      _e0.set(0, -ang, 0);
      _q0.setFromEuler(_e0);
      _v0.set((ax + bx) * 0.5, y + 0.12, (az + bz) * 0.5);
      _s0.set(1, 1, 1);
      board.applyMatrix4(_m0.compose(_v0, _q0, _s0));
      parts.push(board);
    }
  }

  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  const out = merged ?? new THREE.BufferGeometry();
  out.computeBoundingSphere();
  scaffoldCache.set(key, out);
  keepG(out);
  return out;
}

/** Six subtly different tint multipliers — nothing bold, just anti-copy-paste. */
const TINTS: readonly [number, number, number][] = [
  [1.00, 1.00, 1.00],
  [1.07, 0.99, 0.93],
  [0.94, 1.00, 1.08],
  [1.04, 1.03, 0.94],
  [0.96, 0.95, 1.03],
  [1.02, 0.97, 1.00],
];

// ---------------------------------------------------------------------------
// Per-entity visual records
// ---------------------------------------------------------------------------

type Family = 'ride' | 'shop' | 'scenery';

/** What a status swap replaced on one mesh, so it can be put back exactly. */
interface MeshSwap {
  material: THREE.Material | THREE.Material[];
  castShadow: boolean;
}

interface StatusFX {
  /** Scaffold + hologram material swap for `construction`. */
  scaffold?: THREE.Mesh;
  strobes?: THREE.Mesh;
  /** Beacon + halo + sparks for `broken`. */
  beacon?: THREE.Mesh;
  halo?: THREE.Mesh;
  sparks?: THREE.InstancedMesh;
  /** Materials replaced by the current status. */
  swapped?: Map<THREE.Mesh, MeshSwap>;
}

interface EntityVisual {
  id: number;
  defId: string;
  family: Family;
  /** World anchor and the terrain-snapped ground height under it. */
  x: number;
  z: number;
  y: number;
  rotY: number;
  radius: number;
  /** Rotated footprint in metres — what the scaffold and pad measure against. */
  spanX: number;
  spanZ: number;
  /** Centre of the culling sphere, in world space. */
  cy: number;

  /** Rides and shops only. */
  root?: THREE.Group;
  ride?: RideModel;
  /** The ride's `InstancedMesh` movers, hidden at far LOD. */
  movers?: THREE.InstancedMesh[];

  /** Scenery only. */
  group?: SceneryGroup;
  slot?: number;
  scale?: number;
  tint?: number;
  animated?: THREE.Object3D;
  /** Current LOD/frustum verdict for a scenery instance. */
  shown?: boolean;

  status: EntityStatus;
  fx?: StatusFX;
  far: boolean;
}

/**
 * One `InstancedMesh` set per scenery definition, grown in powers of two.
 *
 * Slots are kept **densely packed** and `InstancedMesh.count` is pinned to the
 * live total. Three draws `count` instances whether or not their matrices are
 * degenerate, so a group with spare capacity would otherwise bill the whole
 * park for empty slots — with a heavy prop like the crystal cluster that is the
 * difference between 20 k and 130 k triangles.
 */
interface SceneryGroup {
  defId: string;
  parts: InstancedPart[];
  meshes: THREE.InstancedMesh[];
  capacity: number;
  /** Dense: indices 0..occupants.length-1 are all live. */
  occupants: EntityVisual[];
  dirty: boolean;
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

interface GhostEntry {
  root: THREE.Group;
  ride?: RideModel;
  radius: number;
}

/**
 * The build system, if it is far enough along to publish a hover. Both members
 * are optional and every call site guards, so a stubbed or missing build system
 * simply means "no ghost".
 */
interface BuildHoverSource extends System {
  hoverTile?(): TileCoord | null | undefined;
  hoverValid?(): boolean;
}

export class EntityRenderSystem implements System {
  readonly name = 'entities';

  private ctx!: GameContext;
  private root = new THREE.Group();
  private sceneryRoot = new THREE.Group();
  private fxRoot = new THREE.Group();

  private visuals = new Map<number, EntityVisual>();
  private sceneryGroups = new Map<string, SceneryGroup>();
  /** Stable iteration order for the amortised visibility pass. */
  private sceneryList: EntityVisual[] = [];
  private visCursor = 0;

  private offs: Array<() => void> = [];

  // --- selection ---
  private selectedId = -1;
  private selectRing: THREE.Mesh | null = null;
  private selectHalo: THREE.Mesh | null = null;
  private selectBrackets: THREE.Mesh | null = null;
  private selectBaseY = 0;

  // --- ghost ---
  private ghostRoot = new THREE.Group();
  private ghostCache = new Map<string, GhostEntry>();
  private ghostOrder: string[] = [];
  private ghostDefId = '';
  private ghostPad: THREE.Mesh | null = null;
  private ghostPadKey = '';

  private time = 0;

  // -------------------------------------------------------------------------

  init(ctx: GameContext): void {
    this.ctx = ctx;
    this.root.name = 'entities';
    this.sceneryRoot.name = 'entities.scenery';
    this.fxRoot.name = 'entities.fx';
    this.ghostRoot.name = 'entities.ghost';
    this.ghostRoot.visible = false;
    this.root.add(this.sceneryRoot, this.fxRoot, this.ghostRoot);
    ctx.world.add(this.root);

    this.offs.push(
      bus.on('build:placed', ({ entityId }) => this.add(entityId)),
      bus.on('build:removed', ({ entityId }) => this.remove(entityId)),
      bus.on('select:entity', ({ entityId }) => this.select(entityId)),
      bus.on('select:guest', () => this.select(-1)),
      bus.on('select:none', () => this.select(-1)),
      bus.on('state:reloaded', () => this.resync()),
      bus.on('tool:changed', () => this.refreshGhostDef()),
    );

    // Anything the sim placed before this system booted (e.g. a loaded save).
    this.resync();
  }

  // --- lifecycle ----------------------------------------------------------

  /** Drop every visual and rebuild from `state.entities`. */
  private resync(): void {
    for (const id of [...this.visuals.keys()]) this.remove(id);
    for (const id of this.ctx.state.entities.keys()) this.add(id);
    if (this.selectedId >= 0) this.select(this.selectedId);
  }

  private add(entityId: number): void {
    if (this.visuals.has(entityId)) this.remove(entityId);
    const e = this.ctx.state.entities.get(entityId);
    if (!e) return;
    const def = getDef(e.defId);
    if (!def) return;

    const fp = rotatedFootprint(def.footprint.w, def.footprint.h, e.rotation);
    const x = e.world?.x ?? 0;
    const z = e.world?.z ?? 0;
    const y = groundYFor(x, z, fp.w, fp.h);
    const rotY = e.rotation * (Math.PI / 2);

    let v: EntityVisual;
    if (def.category === 'ride') {
      v = this.createRide(e, def, x, y, z, rotY, fp);
    } else if (def.category === 'shop' || def.category === 'facility') {
      v = this.createShop(e, x, y, z, rotY, fp);
    } else if (def.category === 'scenery') {
      v = this.createScenery(e, x, y, z, rotY, fp);
    } else {
      return;
    }

    this.visuals.set(entityId, v);
    this.applyStatus(v, e.status, true);
  }

  private createRide(
    e: PlacedEntity, def: CatalogItem,
    x: number, y: number, z: number, rotY: number,
    fp: { w: number; h: number },
  ): EntityVisual {
    const model = buildRideModel(e.defId);
    const root = new THREE.Group();
    root.name = `ride:${e.id}`;
    root.position.set(x, y, z);
    root.rotation.y = rotY;
    root.add(model.root);
    this.root.add(root);
    const height = isRide(def) ? def.envelopeHeight : 8;
    const movers: THREE.InstancedMesh[] = [];
    model.root.traverse((o) => {
      const im = o as THREE.InstancedMesh;
      if (im.isInstancedMesh) movers.push(im);
    });
    return {
      id: e.id,
      defId: e.defId,
      family: 'ride',
      x, y, z, rotY,
      radius: Math.max(model.radius, height * 0.6, Math.max(fp.w, fp.h) * TILE_SIZE * 0.71) + 2,
      spanX: fp.w * TILE_SIZE,
      spanZ: fp.h * TILE_SIZE,
      cy: y + height * 0.5,
      root,
      ride: model,
      movers,
      status: e.status,
      far: false,
    };
  }

  private createShop(
    e: PlacedEntity, x: number, y: number, z: number, rotY: number,
    fp: { w: number; h: number },
  ): EntityVisual {
    const obj = buildShopModel(e.defId);
    const root = new THREE.Group();
    root.name = `shop:${e.id}`;
    root.position.set(x, y, z);
    root.rotation.y = rotY;
    root.add(obj);
    this.root.add(root);
    _box.setFromObject(obj);
    const height = Number.isFinite(_box.max.y) ? Math.max(2, _box.max.y) : 5;
    const span = Math.max(fp.w, fp.h) * TILE_SIZE;
    return {
      id: e.id,
      defId: e.defId,
      family: 'shop',
      x, y, z, rotY,
      radius: Math.max(span * 0.75, height * 0.6) + 1.5,
      spanX: fp.w * TILE_SIZE,
      spanZ: fp.h * TILE_SIZE,
      cy: y + height * 0.5,
      root,
      status: e.status,
      far: false,
    };
  }

  private createScenery(
    e: PlacedEntity, x: number, y: number, z: number, rotY: number,
    fp: { w: number; h: number },
  ): EntityVisual {
    const group = this.sceneryGroupFor(e.defId);
    const def = getDef(e.defId);
    const height = def && def.category === 'scenery' ? def.height : 3;

    // Deterministic jitter — the art bible's anti-copy-paste rule.
    const jitterRot = (idNoise(e.id, 1) * 2 - 1) * 4 * DEG;
    const scale = 1 + (idNoise(e.id, 2) * 2 - 1) * 0.08;
    const tint = Math.floor(idNoise(e.id, 3) * TINTS.length) % TINTS.length;

    const v: EntityVisual = {
      id: e.id,
      defId: e.defId,
      family: 'scenery',
      x, y, z,
      rotY: rotY + jitterRot,
      radius: Math.max(Math.max(fp.w, fp.h) * TILE_SIZE * 0.6, height * 0.6) + 0.8,
      spanX: fp.w * TILE_SIZE,
      spanZ: fp.h * TILE_SIZE,
      cy: y + height * 0.5,
      group,
      scale,
      tint,
      shown: true,
      status: e.status,
      far: false,
    };
    v.slot = this.claimSlot(group, v);
    this.writeSceneryInstance(v, true);

    const anim = buildSceneryAnimated(e.defId);
    if (anim) {
      anim.position.set(x, y, z);
      anim.rotation.y = v.rotY;
      anim.scale.setScalar(scale);
      this.sceneryRoot.add(anim);
      v.animated = anim;
    }
    this.sceneryList.push(v);
    return v;
  }

  private remove(entityId: number): void {
    const v = this.visuals.get(entityId);
    if (!v) return;
    this.visuals.delete(entityId);
    this.clearStatusFX(v);

    if (v.family === 'scenery') {
      if (v.group && v.slot !== undefined) this.releaseSlot(v.group, v.slot);
      if (v.animated) {
        v.animated.removeFromParent();
        v.animated = undefined;
      }
      const i = this.sceneryList.indexOf(v);
      if (i >= 0) this.sceneryList.splice(i, 1);
    } else {
      v.ride?.dispose();
      v.root?.removeFromParent();
      v.root?.clear();
    }
    if (this.selectedId === entityId) this.select(-1);
  }

  // --- scenery instancing -------------------------------------------------

  private sceneryGroupFor(defId: string): SceneryGroup {
    let g = this.sceneryGroups.get(defId);
    if (g) return g;
    g = {
      defId,
      parts: getSceneryTemplate(defId),
      meshes: [],
      capacity: 0,
      occupants: [],
      dirty: false,
    };
    this.sceneryGroups.set(defId, g);
    this.growGroup(g, 16);
    return g;
  }

  /**
   * Reallocate the instanced meshes at a larger capacity and re-stamp every
   * live instance. Only ever runs on the 16 / 32 / 64 … boundaries, so a park
   * that grows to four hundred lamps pays for it five times in total.
   */
  private growGroup(g: SceneryGroup, capacity: number): void {
    for (const m of g.meshes) {
      m.removeFromParent();
      m.dispose();
    }
    g.meshes.length = 0;
    g.capacity = capacity;

    for (const part of g.parts) {
      const im = new THREE.InstancedMesh(part.geometry, part.material, capacity);
      // Additive light pools have no meaningful shadow — casting one stamps a
      // dark ellipse under the very prop that is supposed to be lighting the
      // ground. PropModels flags them by material name.
      const glow = part.material.transparent || part.material.name.startsWith('prop.glow');
      im.castShadow = !glow;
      im.receiveShadow = !glow;
      im.name = `scenery:${g.defId}`;
      im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      im.frustumCulled = false;
      // Allocate the colour buffer up front so `USE_INSTANCING_COLOR` is set
      // from the first compile rather than forcing a shader rebuild later.
      im.instanceColor = new THREE.InstancedBufferAttribute(
        new Float32Array(capacity * 3).fill(1),
        3,
      );
      im.instanceColor.setUsage(THREE.DynamicDrawUsage);
      this.sceneryRoot.add(im);
      g.meshes.push(im);
    }

    for (let i = 0; i < g.occupants.length; i++) this.writeSceneryInstance(g.occupants[i], true);
    this.syncGroupCount(g);
    g.dirty = true;
  }

  /** Only the live prefix is submitted; the spare capacity costs nothing. */
  private syncGroupCount(g: SceneryGroup): void {
    for (const m of g.meshes) m.count = g.occupants.length;
  }

  private claimSlot(g: SceneryGroup, v: EntityVisual): number {
    if (g.occupants.length >= g.capacity) this.growGroup(g, Math.max(16, g.capacity * 2));
    const slot = g.occupants.length;
    g.occupants.push(v);
    this.syncGroupCount(g);
    return slot;
  }

  /** Swap-with-last so the live prefix stays dense. */
  private releaseSlot(g: SceneryGroup, slot: number): void {
    const last = g.occupants.length - 1;
    if (slot < 0 || last < 0) return;
    if (slot !== last) {
      const moved = g.occupants[last];
      g.occupants[slot] = moved;
      moved.slot = slot;
      this.writeSceneryInstance(moved, true);
    }
    g.occupants.pop();
    this.syncGroupCount(g);
    g.dirty = true;
  }

  private writeSceneryInstance(v: EntityVisual, withColour = false): void {
    const g = v.group;
    if (!g || v.slot === undefined) return;
    const s = (v.shown === false ? 0 : 1) * (v.scale ?? 1);
    _v0.set(v.x, v.y, v.z);
    _e0.set(0, v.rotY, 0);
    _q0.setFromEuler(_e0);
    _s0.set(s, s, s);
    _m0.compose(_v0, _q0, _s0);
    for (const m of g.meshes) m.setMatrixAt(v.slot, _m0);
    if (withColour) {
      const t = TINTS[v.tint ?? 0];
      const b = 0.94 + idNoise(v.id, 4) * 0.16;
      _col.setRGB(t[0] * b, t[1] * b, t[2] * b);
      for (const m of g.meshes) m.setColorAt(v.slot, _col);
      for (const m of g.meshes) {
        if (m.instanceColor) m.instanceColor.needsUpdate = true;
      }
    }
    g.dirty = true;
  }

  // --- status -------------------------------------------------------------

  private applyStatus(v: EntityVisual, status: EntityStatus, force = false): void {
    if (!force && v.status === status) return;
    this.clearStatusFX(v);
    v.status = status;

    if (v.family === 'scenery') return;
    const root = v.root;
    if (!root) return;
    const fx: StatusFX = {};

    if (status === 'construction') {
      v.fx = fx;
      // Swap the whole machine to the hologram — the player sees exactly what
      // is being built, ghosted, inside its own scaffold.
      const holo = constructionMaterial();
      const swapped = new Map<THREE.Mesh, MeshSwap>();
      fx.swapped = swapped;
      root.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        swapped.set(mesh, { material: mesh.material, castShadow: mesh.castShadow });
        mesh.material = holo;
        mesh.castShadow = false;
      });
      // Hug the footprint, not the envelope sphere — a scaffold standing two
      // tiles clear of the building it is wrapping looks like a fence.
      const sx = v.spanX + 1.2;
      const sz = v.spanZ + 1.2;
      const height = Math.max(3.5, (v.cy - v.y) * 2 * 0.78);
      const scaf = new THREE.Mesh(
        scaffoldGeometry(sx, sz, height),
        getMaterial('structuralMetal'),
      );
      scaf.position.set(v.x, v.y, v.z);
      scaf.castShadow = true;
      scaf.receiveShadow = true;
      this.fxRoot.add(scaf);
      fx.scaffold = scaf;

      // Four amber standards-top warning lamps, merged into one draw call.
      const bulbs: THREE.BufferGeometry[] = [];
      const hw = sx * 0.5;
      const hd = sz * 0.5;
      for (const [qx, qz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
        const b = new THREE.SphereGeometry(0.17, 8, 6);
        b.translate(qx * hw, height + 0.12, qz * hd);
        bulbs.push(b);
      }
      const merged = mergeGeometries(bulbs, false);
      for (const b of bulbs) b.dispose();
      if (merged) {
        const strobes = new THREE.Mesh(merged, neonMaterial(0xffb020, 4));
        strobes.position.set(v.x, v.y, v.z);
        this.fxRoot.add(strobes);
        fx.strobes = strobes;
      }
      return;
    }

    if (status === 'closed') {
      const swapped = new Map<THREE.Mesh, MeshSwap>();
      root.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        const mat = mesh.material;
        if (Array.isArray(mat)) {
          if (!mat.some(isLightMaterial)) return;
          swapped.set(mesh, { material: mat, castShadow: mesh.castShadow });
          mesh.material = mat.map((m) => (isLightMaterial(m) ? dimVariant(m, 0.12) : m));
        } else if (isLightMaterial(mat)) {
          swapped.set(mesh, { material: mat, castShadow: mesh.castShadow });
          mesh.material = dimVariant(mat, 0.12);
        }
      });
      if (swapped.size) {
        fx.swapped = swapped;
        v.fx = fx;
      }
      return;
    }

    if (status === 'broken') {
      v.fx = fx;
      const { geo: hg, mat: hm } = haloResources();
      const beacon = new THREE.Mesh(beaconGeometry(), neonMaterial(0xff9a1e, 3.4));
      const top = v.cy + (v.cy - v.y) * 0.55 + 0.6;
      beacon.position.set(v.x, top, v.z);
      this.fxRoot.add(beacon);
      fx.beacon = beacon;

      const halo = new THREE.Mesh(hg, hm);
      halo.position.copy(beacon.position);
      this.fxRoot.add(halo);
      fx.halo = halo;

      const { geo: sg, mat: sm } = sparkResources();
      const sparks = new THREE.InstancedMesh(sg, sm, 24);
      sparks.frustumCulled = false;
      sparks.castShadow = false;
      sparks.receiveShadow = false;
      sparks.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      sparks.position.set(v.x, v.y, v.z);
      this.fxRoot.add(sparks);
      fx.sparks = sparks;
      return;
    }
  }

  private clearStatusFX(v: EntityVisual): void {
    const fx = v.fx;
    if (!fx) return;
    if (fx.swapped) {
      for (const [mesh, prev] of fx.swapped) {
        mesh.material = prev.material;
        mesh.castShadow = prev.castShadow;
      }
      fx.swapped.clear();
    }
    for (const o of [fx.scaffold, fx.strobes, fx.beacon, fx.halo]) {
      o?.removeFromParent();
    }
    if (fx.sparks) {
      fx.sparks.removeFromParent();
      fx.sparks.dispose();
    }
    v.fx = undefined;
  }

  // --- selection ----------------------------------------------------------

  private select(entityId: number): void {
    this.clearSelection();
    this.selectedId = entityId;
    if (entityId < 0) return;
    const v = this.visuals.get(entityId);
    if (!v) return;

    const r = Math.max(2.2, v.radius * 0.92);
    const ring = new THREE.Mesh(
      buildRingGeometry(v.x, v.z, r, r + Math.max(0.55, r * 0.16)),
      selectionRingMaterial(),
    );
    ring.frustumCulled = false;
    ring.renderOrder = 3;
    this.fxRoot.add(ring);
    this.selectRing = ring;

    // Soft outline: a depth-tested additive halo the entity itself occludes,
    // so only a glowing fringe survives around the true silhouette.
    const envH = Math.max(1.6, (v.cy - v.y) * 2);
    const { geo: hg, mat: hm } = selectionHalo();
    const halo = new THREE.Mesh(hg, hm);
    halo.position.set(v.x, v.y + envH * 0.5, v.z);
    halo.scale.setScalar(Math.max(v.spanX, v.spanZ, envH) * 1.25);
    halo.renderOrder = 1;
    halo.frustumCulled = false;
    this.fxRoot.add(halo);
    this.selectHalo = halo;

    const brackets = new THREE.Mesh(
      bracketGeometry(v.spanX + 1.0, v.spanZ + 1.0, envH + 0.6),
      bracketMaterial(),
    );
    brackets.name = 'selection.brackets';
    brackets.position.set(v.x, v.y, v.z);
    brackets.rotation.y = v.rotY;
    brackets.renderOrder = 3;
    brackets.frustumCulled = false;
    this.fxRoot.add(brackets);
    this.selectBrackets = brackets;
    this.selectBaseY = v.y;
  }

  private clearSelection(): void {
    if (this.selectRing) {
      this.selectRing.removeFromParent();
      this.selectRing.geometry.dispose();
      this.selectRing = null;
    }
    this.selectHalo?.removeFromParent();
    this.selectHalo = null;
    this.selectBrackets?.removeFromParent();
    this.selectBrackets = null;
    this.selectedId = -1;
  }

  // --- ghost --------------------------------------------------------------

  private refreshGhostDef(): void {
    const tool = this.ctx.state.tool;
    const defId = tool.kind === 'place' ? tool.defId : '';
    if (defId === this.ghostDefId) return;
    this.ghostDefId = defId;
    // `clear()` detaches the footprint pad along with the old preview, so the
    // pad handle has to go with it or the next frame keeps a dangling child.
    this.ghostRoot.clear();
    this.ghostPad?.geometry.dispose();
    this.ghostPad = null;
    this.ghostPadKey = '';
    this.ghostRoot.visible = false;
    if (!defId) return;
    const entry = this.ghostFor(defId);
    if (entry) this.ghostRoot.add(entry.root);
  }

  /** Builds (or re-issues) a material-overridden preview object for a def. */
  private ghostFor(defId: string): GhostEntry | null {
    const cached = this.ghostCache.get(defId);
    if (cached) return cached;
    const def = getDef(defId);
    if (!def) return null;

    const root = new THREE.Group();
    root.name = `ghost:${defId}`;
    let ride: RideModel | undefined;
    let radius = Math.max(def.footprint.w, def.footprint.h) * TILE_SIZE * 0.6;

    if (def.category === 'ride') {
      ride = buildRideModel(defId);
      root.add(ride.root);
      radius = ride.radius;
    } else if (def.category === 'shop' || def.category === 'facility') {
      root.add(buildShopModel(defId));
    } else if (def.category === 'scenery') {
      for (const part of getSceneryTemplate(defId)) {
        root.add(new THREE.Mesh(part.geometry, part.material));
      }
    } else {
      return null;
    }

    const gm = ghostMaterial();
    root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.material = gm;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.renderOrder = 4;
    });

    const entry: GhostEntry = { root, ride, radius };
    this.ghostCache.set(defId, entry);
    this.ghostOrder.push(defId);
    // Keep a handful warm; beyond that the memory is not worth the rebuild.
    while (this.ghostOrder.length > 6) {
      const evict = this.ghostOrder.shift()!;
      if (evict === this.ghostDefId) {
        this.ghostOrder.push(evict);
        break;
      }
      const old = this.ghostCache.get(evict);
      if (old) {
        old.root.removeFromParent();
        old.ride?.dispose();
        old.root.clear();
        this.ghostCache.delete(evict);
      }
    }
    return entry;
  }

  private updateGhost(): void {
    const tool = this.ctx.state.tool;
    if (tool.kind !== 'place') {
      if (this.ghostRoot.visible) this.ghostRoot.visible = false;
      if (this.ghostDefId) this.refreshGhostDef();
      return;
    }
    if (tool.defId !== this.ghostDefId) this.refreshGhostDef();
    const entry = this.ghostCache.get(this.ghostDefId);
    const def = getDef(this.ghostDefId);
    if (!entry || !def) {
      this.ghostRoot.visible = false;
      return;
    }

    // The build system is written by another agent and may not exist yet, or
    // may not expose a hover. Either way: no hover, no ghost, no crash.
    const build = this.ctx.get<BuildHoverSource>('build');
    const tile = typeof build?.hoverTile === 'function' ? build.hoverTile() : null;
    if (!tile) {
      this.ghostRoot.visible = false;
      return;
    }
    const valid = typeof build?.hoverValid === 'function' ? build.hoverValid() !== false : true;

    const fp = rotatedFootprint(def.footprint.w, def.footprint.h, tool.rotation);
    const nw = tileToWorld(tile.x, tile.z);
    const cx = nw.x + (fp.w - 1) * TILE_SIZE * 0.5;
    const cz = nw.z + (fp.h - 1) * TILE_SIZE * 0.5;
    const cy = groundYFor(cx, cz, fp.w, fp.h);

    entry.root.position.set(0, 0, 0);
    this.ghostRoot.position.set(cx, cy, cz);
    this.ghostRoot.rotation.y = tool.rotation * (Math.PI / 2);
    this.ghostRoot.visible = true;

    const col = valid ? 0x4ff0c1 : 0xff3b57;
    (ghostMaterial().uniforms.uColor.value as THREE.Color).setHex(col, THREE.SRGBColorSpace);
    ghostMaterial().uniforms.uTime.value = this.time;

    // Footprint pad, rebuilt only when the tile span changes.
    const key = `${fp.w}x${fp.h}`;
    if (!this.ghostPad || this.ghostPadKey !== key) {
      this.ghostPad?.removeFromParent();
      this.ghostPad?.geometry.dispose();
      const g = new THREE.PlaneGeometry(fp.w * TILE_SIZE, fp.h * TILE_SIZE, fp.w, fp.h);
      g.rotateX(-Math.PI / 2);
      this.ghostPad = new THREE.Mesh(g, ghostPadMaterial());
      this.ghostPad.frustumCulled = false;
      this.ghostPad.renderOrder = 3;
      this.ghostRoot.add(this.ghostPad);
      this.ghostPadKey = key;
    }
    // The pad lives under the (rotated) ghost root, so counter-rotate it and
    // keep it axis-aligned with the grid it is measuring.
    this.ghostPad.rotation.y = -tool.rotation * (Math.PI / 2);
    this.ghostPad.position.y = 0.06;
    const padU = ghostPadMaterial().uniforms;
    (padU.uColor.value as THREE.Color).setHex(col, THREE.SRGBColorSpace);
    padU.uTime.value = this.time;
    (padU.uTiles.value as THREE.Vector2).set(fp.w, fp.h);
  }

  // --- per-frame ----------------------------------------------------------

  update(_dt: number, ctx: GameContext): void {
    this.time = ctx.state.renderTime;
    const t = this.time;
    const cam = ctx.camera;

    cam.updateMatrixWorld();
    _mProj.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_mProj);
    const camX = cam.position.x;
    const camY = cam.position.y;
    const camZ = cam.position.z;

    if (constructionMat) constructionMat.uniforms.uTime.value = t;

    // --- rides, shops, per-entity status FX -------------------------------
    for (const v of this.visuals.values()) {
      const e = ctx.state.entities.get(v.id);
      if (!e) continue;
      if (e.status !== v.status) this.applyStatus(v, e.status);

      const dx = v.x - camX;
      const dy = v.cy - camY;
      const dz = v.z - camZ;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const far = v.far ? dist > LOD_FAR - LOD_HYST : dist > LOD_FAR;
      const farChanged = far !== v.far;
      v.far = far;

      if (v.family === 'scenery') {
        if (v.animated) v.animated.visible = dist < LOD_ANIM_SCENERY;
        continue;
      }
      if (!v.root) continue;

      // Far LOD: the movers are a handful of pixels at this range and they are
      // frozen anyway, so drop them entirely. On a big park this is ~30 draw
      // calls back on the wide establishing shot.
      if (farChanged && v.movers) {
        for (const m of v.movers) m.visible = !far;
      }

      _sphere.center.set(v.x, v.cy, v.z);
      _sphere.radius = v.radius;
      const inView = _frustum.intersectsSphere(_sphere);
      v.root.visible = inView;
      if (v.fx?.scaffold) v.fx.scaffold.visible = inView;
      if (v.fx?.strobes) v.fx.strobes.visible = inView;
      if (!inView) {
        if (v.fx?.beacon) v.fx.beacon.visible = false;
        if (v.fx?.halo) v.fx.halo.visible = false;
        if (v.fx?.sparks) v.fx.sparks.visible = false;
        continue;
      }

      if (v.ride && !far) {
        const def = getDef(v.defId);
        const running = e.status === 'operating' || e.status === 'testing';
        const progress = def && isRide(def) ? ridePhaseProgress(e, def) : 0;
        v.ride.animate(t, running ? (e.phase ?? 'idle') : 'idle', progress);
      }

      if (v.fx) this.updateStatusFX(v, t, cam);
    }

    // --- scenery visibility, amortised over VIS_SLICES frames -------------
    this.updateSceneryVisibility(camX, camY, camZ);
    for (const g of this.sceneryGroups.values()) {
      if (!g.dirty) continue;
      for (const m of g.meshes) m.instanceMatrix.needsUpdate = true;
      g.dirty = false;
    }

    // --- selection ---------------------------------------------------------
    if (this.selectRing) selectionRingMaterial().uniforms.uTime.value = t;
    if (this.selectHalo) {
      this.selectHalo.quaternion.copy(cam.quaternion);
      const breathe = 0.86 + 0.14 * Math.sin(t * 2.1);
      selectionHalo().mat.opacity = 0.5 * breathe;
    }
    if (this.selectBrackets) {
      // A slow rise-and-settle so the frame never sits completely dead.
      this.selectBrackets.position.y = this.selectBaseY + 0.18 + Math.sin(t * 1.7) * 0.16;
      bracketMaterial().opacity = 0.5 + 0.28 * Math.sin(t * 3.1);
    }

    // --- ghost -------------------------------------------------------------
    this.updateGhost();
  }

  private updateStatusFX(v: EntityVisual, t: number, cam: THREE.PerspectiveCamera): void {
    const fx = v.fx;
    if (!fx) return;

    if (fx.strobes) {
      // Slow amber blink on the scaffold corners.
      fx.strobes.visible = Math.sin(t * 2.4) > -0.2;
    }

    if (fx.beacon && fx.halo) {
      const flash = Math.sin(t * 7.4);
      fx.beacon.visible = flash > -0.1;
      const s = 0.75 + Math.max(0, flash) * 0.55;
      fx.beacon.scale.setScalar(s);
      fx.halo.visible = fx.beacon.visible;
      fx.halo.scale.setScalar(0.7 + Math.max(0, flash) * 0.9);
      fx.halo.quaternion.copy(cam.quaternion);
    }

    if (fx.sparks) {
      fx.sparks.visible = true;
      const n = fx.sparks.count;
      // Three fault points spaced around the machine's skirt. Emitting from the
      // centre buries the whole shower inside the ride's own base slab.
      const rim = Math.max(v.spanX, v.spanZ) * 0.36;
      for (let i = 0; i < n; i++) {
        const vent = i % 3;
        const ventAng = (vent / 3) * TAU + 0.4;
        const ox = Math.cos(ventAng) * rim;
        const oz = Math.sin(ventAng) * rim;
        const life = 0.42 + idNoise(v.id, 20 + i) * 0.42;
        const k = ((t / life) + idNoise(v.id, 40 + i)) % 1;
        const ang = ventAng + (idNoise(v.id, 60 + i) - 0.5) * 1.5;
        const speed = 1.1 + idNoise(v.id, 80 + i) * 1.6;
        const r = speed * k * 0.7;
        const y = 0.9 + speed * 1.7 * k - 5.2 * k * k;
        const fade = (1 - k) * (1 - k);
        const sc = 0.35 + fade * 0.95;
        _v0.set(ox + Math.cos(ang) * r, Math.max(0.08, y), oz + Math.sin(ang) * r);
        _s0.set(sc, sc, sc);
        _m0.compose(_v0, cam.quaternion, _s0);
        fx.sparks.setMatrixAt(i, _m0);
      }
      fx.sparks.instanceMatrix.needsUpdate = true;
    }
  }

  /**
   * Distance + frustum verdict per scenery instance, spread over VIS_SLICES
   * frames and written only when the answer changes. A park with 600 props
   * therefore touches ~100 of them per frame and usually writes none.
   */
  private updateSceneryVisibility(camX: number, camY: number, camZ: number): void {
    const list = this.sceneryList;
    const n = list.length;
    if (!n) return;
    const slice = Math.ceil(n / VIS_SLICES);
    for (let k = 0; k < slice; k++) {
      const v = list[this.visCursor % n];
      this.visCursor += 1;
      const dx = v.x - camX;
      const dy = v.cy - camY;
      const dz = v.z - camZ;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const wasShown = v.shown !== false;
      const nearLimit = wasShown ? LOD_FAR : LOD_FAR - LOD_HYST;
      let show = dist <= nearLimit;
      if (show) {
        _sphere.center.set(v.x, v.cy, v.z);
        _sphere.radius = v.radius;
        show = _frustum.intersectsSphere(_sphere);
      }
      if (show !== wasShown) {
        v.shown = show;
        this.writeSceneryInstance(v);
      }
    }
    if (this.visCursor > 1e9) this.visCursor = 0;
  }

  // --- teardown -----------------------------------------------------------

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;

    for (const id of [...this.visuals.keys()]) this.remove(id);
    this.visuals.clear();
    this.sceneryList.length = 0;

    for (const g of this.sceneryGroups.values()) {
      for (const m of g.meshes) {
        m.removeFromParent();
        m.dispose();
      }
      g.meshes.length = 0;
    }
    this.sceneryGroups.clear();

    this.clearSelection();

    for (const entry of this.ghostCache.values()) {
      entry.root.removeFromParent();
      entry.ride?.dispose();
      entry.root.clear();
    }
    this.ghostCache.clear();
    this.ghostOrder.length = 0;
    this.ghostPad?.geometry.dispose();
    this.ghostPad = null;
    this.ghostPadKey = '';
    this.ghostDefId = '';

    this.root.removeFromParent();
    this.root.clear();
    this.sceneryRoot.clear();
    this.fxRoot.clear();
    this.ghostRoot.clear();

    for (const g of ownedGeo) g.dispose();
    for (const m of ownedMat) m.dispose();
    ownedGeo.length = 0;
    ownedMat.length = 0;
    scaffoldCache.clear();
    bracketCache.clear();
    dimCache.clear();
    ringMat = null;
    ghostMat = null;
    constructionMat = null;
    padMat = null;
    sparkGeo = null;
    sparkMat = null;
    haloGeo = null;
    haloMat = null;
    haloSelGeo = null;
    haloSelMat = null;
    bracketMat = null;
    beaconGeo = null;

    // This system is the only consumer of the shared model caches, so the
    // geometry they hold goes with it.
    disposeRideModels();
    disposePropModels();
  }
}

/** 0..1 through the ride's current phase, from the sim's countdown timer. */
function ridePhaseProgress(e: PlacedEntity, def: RideDef): number {
  const phase = e.phase ?? 'idle';
  const dur =
    phase === 'running' ? def.rideDuration
      : phase === 'loading' || phase === 'unloading' ? def.loadDuration
        : 0;
  if (dur <= 0) return 0;
  const remaining = e.cycleTimer ?? 0;
  return clamp(1 - remaining / dur, 0, 1);
}
