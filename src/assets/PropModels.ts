/**
 * Cosmic Theme Park — procedural prop geometry.
 *
 * Everything a park is dressed with that is not a ride: the twelve shop /
 * facility stalls and the fourteen scenery pieces from `@/build/Catalog`.
 *
 * Draw-call model
 * ---------------
 * A midway is mostly *repeated* objects, so the two halves of this module are
 * built for different consumers:
 *
 *  * `buildShopModel(id)` returns a finished `Object3D`. A park has a handful
 *    of each stall, so they are unique meshes — but every stall is pre-merged
 *    down to **three opaque meshes** (painted body / fabric / signage+lights)
 *    plus one non-shadowing additive ground-glow quad. Four draw calls for a
 *    stall with ~90 authored elements.
 *  * `getSceneryTemplate(id)` returns merged `InstancedPart`s. A park has
 *    *hundreds* of lamps and benches, so the entity renderer builds one
 *    `InstancedMesh` per part. Cost is per **definition**, not per placement:
 *    all fourteen scenery types together are ~30 draw calls no matter how many
 *    are planted.
 *
 * Colour lives in a baked `color` vertex attribute, so one shared material
 * family covers every painted surface in the park. The emissive material is
 * patched so vertex colour drives `totalEmissiveRadiance` too — that is what
 * lets a single mesh carry warm bulbs, a magenta neon tube and a cyan strip
 * light at once.
 *
 * Everything is cached by def id and built lazily on first request; the whole
 * catalog costs ~25 ms of geometry work, once.
 *
 * Scale is checked against a 1.7 m guest: counter top 1.05 m, bench seat
 * 0.45 m, lamp 4.2 m, arch clearance 3.5 m, stall fascia ~5 m.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { getMaterial, getTexture, maxAnisotropy } from '@/assets/Materials';
import { Rng } from '@/core/rng';
import { state } from '@/core/store';

/**
 * One merged geometry + material pair, ready to become an `InstancedMesh`.
 *
 * NOTE for the entity renderer: a part whose `material.transparent` is true
 * (the additive glow pools, `material.name` starts with `prop.glow`) must be
 * created with `castShadow = false` — an additive quad has no meaningful
 * shadow and would stamp a dark ellipse on the ground underneath the prop.
 */
export interface InstancedPart {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
}

// ---------------------------------------------------------------------------
// Palette — sRGB hex, straight from the art bible
// ---------------------------------------------------------------------------

const P = {
  orange: 0xff7a29,
  red: 0xff3b57,
  custard: 0xffd166,
  mint: 0x4ff0c1,
  magenta: 0xff4fd8,
  cyan: 0x4fd6ff,
  deck: 0xe8e6f2,
  deckShadow: 0xa9a5bd,
  steel: 0x9aa0b4,
  darkSteel: 0x4a4a60,
  charcoal: 0x24222f,
  night: 0x151327,
  violet: 0x5a4a86,
  bronze: 0xb08040,
  copper: 0xc4703a,
  moss: 0x3f8f6a,
  warmWhite: 0xfff3d6,
  ice: 0xcfe9ff,
} as const;

/** Metres of surface per texture tile — the packs sit at repeat (1,1). */
const PAINT_D = 1.15;
const FABRIC_D = 0.85;

// ---------------------------------------------------------------------------
// Scratch transform state (hot path — allocation free)
// ---------------------------------------------------------------------------

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();

/**
 * Compose a placement matrix. The returned matrix is module scratch — it is
 * consumed immediately by `Part.add`, never stored.
 */
function xf(
  x = 0, y = 0, z = 0,
  rx = 0, ry = 0, rz = 0,
  sx = 1, sy = 1, sz = 1,
): THREE.Matrix4 {
  _e.set(rx, ry, rz);
  _q.setFromEuler(_e);
  _p.set(x, y, z);
  _s.set(sx, sy, sz);
  return _m.compose(_p, _q, _s);
}

// ---------------------------------------------------------------------------
// Primitive helpers
//
// Each returns a geometry whose UVs are already scaled to a real-world texel
// density, because the shared packs all sit at repeat (1,1) and tiling density
// belongs in the consumer's UVs.
// ---------------------------------------------------------------------------

function scaleUV(g: THREE.BufferGeometry, su: number, sv: number): void {
  const uv = g.getAttribute('uv') as THREE.BufferAttribute | undefined;
  if (!uv) return;
  const a = uv.array as Float32Array;
  for (let i = 0; i < a.length; i += 2) {
    a[i] *= su;
    a[i + 1] *= sv;
  }
  uv.needsUpdate = true;
}

/**
 * Box with per-face world-space UV density. `BoxGeometry` lays its 24 UVs out
 * as +X,-X (depth x height), +Y,-Y (width x depth), +Z,-Z (width x height), so
 * each pair gets its own scale and the texture never stretches across a face.
 */
function boxGeo(w: number, h: number, d: number, density = PAINT_D): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(w, h, d);
  if (density > 0) {
    const uv = g.getAttribute('uv') as THREE.BufferAttribute;
    const a = uv.array as Float32Array;
    const su = [d, d, w, w, w, w];
    const sv = [h, h, d, d, h, h];
    for (let f = 0; f < 6; f++) {
      const s0 = su[f] / density;
      const s1 = sv[f] / density;
      for (let v = 0; v < 4; v++) {
        const i = (f * 4 + v) * 2;
        a[i] *= s0;
        a[i + 1] *= s1;
      }
    }
    uv.needsUpdate = true;
  }
  return g;
}

function cylGeo(
  rTop: number, rBot: number, h: number,
  seg = 10, density = PAINT_D, open = false,
): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(rTop, rBot, h, seg, 1, open);
  if (density > 0) {
    const circ = Math.PI * (rTop + rBot);
    scaleUV(g, Math.max(1, Math.round(circ / density)), Math.max(0.25, h / density));
  }
  return g;
}

function sphereGeo(r: number, ws = 12, hs = 8, density = PAINT_D, phiLen = Math.PI * 2, thetaLen = Math.PI): THREE.BufferGeometry {
  const g = new THREE.SphereGeometry(r, ws, hs, 0, phiLen, 0, thetaLen);
  if (density > 0) {
    scaleUV(g, Math.max(1, Math.round((2 * Math.PI * r) / density)), Math.max(0.3, (Math.PI * r) / density));
  }
  return g;
}

function coneGeo(r: number, h: number, seg = 10, density = PAINT_D, open = false): THREE.BufferGeometry {
  const g = new THREE.ConeGeometry(r, h, seg, 1, open);
  if (density > 0) scaleUV(g, Math.max(1, Math.round((2 * Math.PI * r) / density)), Math.max(0.3, h / density));
  return g;
}

function torusGeo(r: number, tube: number, rs = 6, ts = 16, arc = Math.PI * 2, density = PAINT_D): THREE.BufferGeometry {
  const g = new THREE.TorusGeometry(r, tube, rs, ts, arc);
  if (density > 0) scaleUV(g, Math.max(1, (arc * r) / density), Math.max(1, (2 * Math.PI * tube) / density));
  return g;
}

function latheGeo(pts: readonly (readonly [number, number])[], seg = 12, density = PAINT_D): THREE.BufferGeometry {
  const v: THREE.Vector2[] = pts.map((p) => new THREE.Vector2(p[0], p[1]));
  const g = new THREE.LatheGeometry(v, seg);
  if (density > 0) {
    let rMax = 0;
    for (const p of pts) rMax = Math.max(rMax, p[0]);
    scaleUV(g, Math.max(1, Math.round((2 * Math.PI * rMax) / density)), 1);
  }
  return g;
}

function planeGeo(w: number, h: number, wSeg = 1, hSeg = 1): THREE.BufferGeometry {
  return new THREE.PlaneGeometry(w, h, wSeg, hSeg);
}

/**
 * Disc facing +Z. Its UVs span the bounding square 0..1, so `rectUV` drops an
 * atlas rectangle straight onto it — which is how a square icon rectangle ends
 * up inside a round neon ring with no square silhouette against the sky.
 */
function circleGeo(r: number, seg = 24): THREE.BufferGeometry {
  return new THREE.CircleGeometry(r, seg);
}

function tubeGeo(points: THREE.Vector3[], radius: number, tubular = 12, radial = 5, density = PAINT_D): THREE.BufferGeometry {
  const curve = new THREE.CatmullRomCurve3(points);
  const g = new THREE.TubeGeometry(curve, tubular, radius, radial, false);
  if (density > 0) scaleUV(g, Math.max(1, curve.getLength() / density), Math.max(1, (2 * Math.PI * radius) / density));
  return g;
}

/** Collapse every UV onto one point — used to sample a solid atlas swatch. */
function flatUV(g: THREE.BufferGeometry, u: number, v: number): THREE.BufferGeometry {
  const uv = g.getAttribute('uv') as THREE.BufferAttribute | undefined;
  if (uv) {
    const a = uv.array as Float32Array;
    for (let i = 0; i < a.length; i += 2) {
      a[i] = u;
      a[i + 1] = v;
    }
    uv.needsUpdate = true;
  }
  return g;
}

/** Remap 0..1 UVs into an atlas rectangle. */
function rectUV(g: THREE.BufferGeometry, r: UVRect): THREE.BufferGeometry {
  const uv = g.getAttribute('uv') as THREE.BufferAttribute | undefined;
  if (uv) {
    const a = uv.array as Float32Array;
    for (let i = 0; i < a.length; i += 2) {
      a[i] = r.u0 + a[i] * (r.u1 - r.u0);
      a[i + 1] = r.v0 + a[i + 1] * (r.v1 - r.v0);
    }
    uv.needsUpdate = true;
  }
  return g;
}

/** Sag profile of a hanging string, 0 at both ends. */
function catenary(t: number, sag: number): number {
  return -4 * sag * t * (1 - t);
}

// ---------------------------------------------------------------------------
// Merge builder
//
// Accumulates transformed geometry with a baked linear `color` attribute, then
// merges to one buffer. `mergeGeometries` demands identical attribute sets, so
// fabric parts carry `awave` on every geometry.
// ---------------------------------------------------------------------------

type WaveFn = (x: number, y: number, z: number) => number;

class Part {
  private geos: THREE.BufferGeometry[] = [];
  /**
   * Layout id written to the `avar` attribute, or `null` for parts that carry
   * no variant channel at all. `-1` means "always drawn"; 0..2 select one of
   * the crystal layouts (see `patchVariantShader`).
   */
  private variant: number | null = null;

  constructor(private readonly fabric = false, private readonly phase = 0) {}

  get empty(): boolean {
    return this.geos.length === 0;
  }

  /**
   * Tag every geometry added from now on with a layout id. Once called, the
   * whole part carries `avar`, so the merge stays attribute-consistent.
   */
  setVariant(v: number): this {
    this.variant = v;
    return this;
  }

  /** Adds `g` (consumed — do not reuse) transformed by `m`, tinted `hex`. */
  add(g: THREE.BufferGeometry, hex: number, m?: THREE.Matrix4, wave?: WaveFn): this {
    if (m) g.applyMatrix4(m);
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    if (!g.getAttribute('uv')) {
      const n = g.getAttribute('position').count;
      g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
    }
    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    const n = pos.count;
    _c.setHex(hex, THREE.SRGBColorSpace);
    const col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      col[i * 3] = _c.r;
      col[i * 3 + 1] = _c.g;
      col[i * 3 + 2] = _c.b;
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    if (this.fabric) {
      const w = new Float32Array(n * 2);
      for (let i = 0; i < n; i++) {
        w[i * 2] = wave ? wave(pos.getX(i), pos.getY(i), pos.getZ(i)) : 0;
        w[i * 2 + 1] = this.phase;
      }
      g.setAttribute('awave', new THREE.BufferAttribute(w, 2));
    }
    if (this.variant !== null) {
      const v = new Float32Array(n).fill(this.variant);
      g.setAttribute('avar', new THREE.BufferAttribute(v, 1));
    }
    // Drop anything the merge does not need and that would fail the union.
    for (const key of Object.keys(g.attributes)) {
      if (key !== 'position' && key !== 'normal' && key !== 'uv' && key !== 'color' && key !== 'awave' && key !== 'avar') {
        g.deleteAttribute(key);
      }
    }
    this.geos.push(g);
    return this;
  }

  build(): THREE.BufferGeometry | null {
    if (!this.geos.length) return null;
    const merged = this.geos.length === 1 ? this.geos[0] : mergeGeometries(this.geos, false);
    if (this.geos.length > 1) {
      for (const g of this.geos) g.dispose();
    }
    this.geos = [];
    if (!merged) return null;
    merged.computeBoundingSphere();
    ownedGeometries.push(merged);
    return merged;
  }
}

// ---------------------------------------------------------------------------
// Shared materials
// ---------------------------------------------------------------------------

const ownedGeometries: THREE.BufferGeometry[] = [];
const ownedMaterials: THREE.Material[] = [];
const ownedTextures: THREE.Texture[] = [];

/** Real seconds, pushed to animated prop shaders from `Material.onBeforeRender`. */
const propTime = { value: 0 };

let _paint: THREE.MeshStandardMaterial | null = null;
let _fabric: THREE.MeshPhysicalMaterial | null = null;
let _emissive: THREE.MeshStandardMaterial | null = null;
let _glow: THREE.MeshBasicMaterial | null = null;
let _crystal: THREE.MeshPhysicalMaterial | null = null;

/** Painted metal, white-tinted so the baked vertex colour does the painting. */
function matPaint(): THREE.MeshStandardMaterial {
  if (!_paint) {
    const m = (getMaterial('paintedMetal') as THREE.MeshStandardMaterial).clone();
    m.color = new THREE.Color(0xffffff);
    m.vertexColors = true;
    m.name = 'prop.paint';
    _paint = m;
    ownedMaterials.push(m);
  }
  return _paint;
}

/**
 * Canopy / bunting / pennant cloth. The vertex shader adds a gentle flutter
 * driven by the `awave` attribute (x = amplitude, y = phase) so no frame is
 * ever completely static; instanced props pick up an extra phase from their
 * own placement so a row of banners does not snap in unison.
 */
function matFabric(): THREE.MeshPhysicalMaterial {
  if (!_fabric) {
    const m = (getMaterial('canopy') as THREE.MeshPhysicalMaterial).clone();
    m.vertexColors = true;
    m.side = THREE.DoubleSide;
    m.name = 'prop.fabric';
    m.onBeforeCompile = (shader) => {
      shader.uniforms.uPropTime = propTime;
      shader.vertexShader = `attribute vec2 awave;\nuniform float uPropTime;\n${shader.vertexShader}`
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
  {
    float amp = awave.x;
    if (amp > 0.0001) {
      float ph = awave.y;
      #ifdef USE_INSTANCING
        ph += instanceMatrix[3].x * 0.63 + instanceMatrix[3].z * 0.41;
      #endif
      float t = uPropTime;
      float k = amp * amp;
      transformed.y += sin(t * 2.7 + ph + amp * 6.0) * 0.10 * k;
      transformed.x += cos(t * 2.1 + ph + amp * 4.5) * 0.07 * k;
      transformed.z += sin(t * 3.3 + ph * 1.7 + amp * 5.2) * 0.05 * k;
    }
  }`,
        );
    };
    m.customProgramCacheKey = () => 'cosmic-prop-fabric';
    m.onBeforeRender = () => {
      propTime.value = state.renderTime;
    };
    _fabric = m;
    ownedMaterials.push(m);
  }
  return _fabric;
}

/**
 * Practical lights: bulbs, neon tube, strip lighting, glowing fronds.
 *
 * Stock `MeshStandardMaterial` runs vertex colour into the diffuse term only,
 * so a single merged mesh could not carry more than one emissive colour. The
 * patch below folds `vColor` into `totalEmissiveRadiance`, which is what lets
 * one draw call hold a warm bulb string, a magenta tube and a dimmed
 * gradient-glowing frond at the same time.
 */
function matEmissive(): THREE.MeshStandardMaterial {
  if (!_emissive) {
    const m = new THREE.MeshStandardMaterial({
      color: 0x0d0d18,
      roughness: 0.32,
      metalness: 0,
      emissive: new THREE.Color(0xffffff),
      emissiveIntensity: 2.6,
      vertexColors: true,
    });
    m.envMapIntensity = 0.4;
    m.name = 'prop.emissive';
    m.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
  #ifdef USE_COLOR
    totalEmissiveRadiance *= vColor;
  #endif`,
      );
    };
    m.customProgramCacheKey = () => 'cosmic-prop-emissive';
    _emissive = m;
    ownedMaterials.push(m);
  }
  return _emissive;
}

/** Additive light pool / halo. Unlit, never a shadow caster. */
function matGlow(): THREE.MeshBasicMaterial {
  if (!_glow) {
    const m = new THREE.MeshBasicMaterial({
      map: getTexture('glow') ?? null,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      vertexColors: true,
      side: THREE.DoubleSide,
      toneMapped: true,
    });
    m.name = 'prop.glow';
    _glow = m;
    ownedMaterials.push(m);
  }
  return _glow;
}

/** Native crystal, tintable per shard through vertex colour. */
function matCrystal(): THREE.MeshPhysicalMaterial {
  if (!_crystal) {
    const m = (getMaterial('crystal') as THREE.MeshPhysicalMaterial).clone();
    m.vertexColors = true;
    m.name = 'prop.crystal';
    _crystal = m;
    ownedMaterials.push(m);
  }
  return _crystal;
}

// ---------------------------------------------------------------------------
// Per-instance layout variation
//
// A scenery def is one `InstancedMesh` per part, so every placement shares one
// geometry: baking a layout in means every crystal in the park is the same
// mesh at the same angle, which is exactly what the review called out. The fix
// keeps the single draw call and moves the variation into the vertex shader:
//
//  * three layouts live in one buffer, tagged with the `avar` attribute;
//  * a hash of the instance's own translation picks one and collapses the
//    other two to a degenerate point, so a third of the buffer rasterises;
//  * the same hash yaws the survivor through a full turn and scales it
//    0.78–1.24, which is variation the entity renderer's ±4° / ±8° cannot
//    reach.
//
// `avar < 0` opts out of the culling (single-layout defs) but keeps the yaw
// and scale. Because the vertex positions move, the shadow pass needs the same
// maths — the materials attach a patched `MeshDepthMaterial` to the mesh the
// first time they render.
// ---------------------------------------------------------------------------

const VARIANT_CHUNK = /* glsl */`
attribute float avar;
float cosmicHash21(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
/** x = layout index, y = yaw, z = uniform scale. */
vec3 cosmicVariantKey(vec2 ip) {
  float v = min(2.0, floor(cosmicHash21(ip) * 3.0));
  float yaw = cosmicHash21(ip + vec2(17.13, 5.71)) * 6.28318531;
  float sc = 0.78 + cosmicHash21(ip + vec2(41.71, 93.37)) * 0.46;
  return vec3(v, yaw, sc);
}
vec3 cosmicYaw(vec3 p, float a) {
  float c = cos(a);
  float s = sin(a);
  return vec3(c * p.x + s * p.z, p.y, -s * p.x + c * p.z);
}
`;

function patchVariantShader(shader: { vertexShader: string }): void {
  shader.vertexShader = `${VARIANT_CHUNK}\n${shader.vertexShader}`
    .replace(
      '#include <beginnormal_vertex>',
      `#include <beginnormal_vertex>
  #ifdef USE_INSTANCING
    objectNormal = cosmicYaw(objectNormal, cosmicVariantKey(vec2(instanceMatrix[3].x, instanceMatrix[3].z)).y);
  #endif`,
    )
    .replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
  #ifdef USE_INSTANCING
  {
    vec3 vkey = cosmicVariantKey(vec2(instanceMatrix[3].x, instanceMatrix[3].z));
    if (avar >= 0.0 && abs(avar - vkey.x) > 0.5) {
      transformed = vec3(0.0);
    } else {
      transformed = cosmicYaw(transformed, vkey.y) * vkey.z;
    }
  }
  #endif`,
    );
}

let _crystalVar: THREE.MeshPhysicalMaterial | null = null;
let _crystalLit: THREE.MeshStandardMaterial | null = null;
let _crystalGlow: THREE.MeshBasicMaterial | null = null;
let _crystalDepth: THREE.MeshDepthMaterial | null = null;

/**
 * Depth material for the varied crystals. Without it the shadow pass draws the
 * un-yawed union of all three layouts and the ground picks up a shadow that
 * does not match the prop standing on it.
 */
function matCrystalDepth(): THREE.MeshDepthMaterial {
  if (!_crystalDepth) {
    const m = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
    m.onBeforeCompile = patchVariantShader;
    m.customProgramCacheKey = () => 'cosmic-variant-depth';
    m.name = 'prop.crystal.depth';
    _crystalDepth = m;
    ownedMaterials.push(m);
  }
  return _crystalDepth;
}

/**
 * The shadow map is rendered before the main pass and never calls
 * `Material.onBeforeRender`, so the override is attached on the first main-pass
 * render of each mesh — one frame of stale shadow at startup, none after.
 */
function attachVariantDepth(object: THREE.Object3D): void {
  if (object.customDepthMaterial === undefined) object.customDepthMaterial = matCrystalDepth();
}

function matCrystalVaried(): THREE.MeshPhysicalMaterial {
  if (!_crystalVar) {
    const m = matCrystal().clone();
    m.name = 'prop.crystal.var';
    m.onBeforeCompile = patchVariantShader;
    m.customProgramCacheKey = () => 'cosmic-variant-crystal';
    m.onBeforeRender = (_r, _s, _c, _g, object) => attachVariantDepth(object);
    _crystalVar = m;
    ownedMaterials.push(m);
  }
  return _crystalVar;
}

function matCrystalLit(): THREE.MeshStandardMaterial {
  if (!_crystalLit) {
    const m = matEmissive().clone();
    m.name = 'prop.emissive.var';
    m.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
  #ifdef USE_COLOR
    totalEmissiveRadiance *= vColor;
  #endif`,
      );
      patchVariantShader(shader);
    };
    m.customProgramCacheKey = () => 'cosmic-variant-emissive';
    m.onBeforeRender = (_r, _s, _c, _g, object) => attachVariantDepth(object);
    _crystalLit = m;
    ownedMaterials.push(m);
  }
  return _crystalLit;
}

function matCrystalGlow(): THREE.MeshBasicMaterial {
  if (!_crystalGlow) {
    const m = matGlow().clone();
    m.name = 'prop.glow.var';
    m.onBeforeCompile = patchVariantShader;
    m.customProgramCacheKey = () => 'cosmic-variant-glow';
    _crystalGlow = m;
    ownedMaterials.push(m);
  }
  return _crystalGlow;
}

// ---------------------------------------------------------------------------
// Sign atlas
//
// One 512x1024 canvas per shop. The **upper half** carries everything that
// glows — the hand-painted fascia, the chalk menu board, a warm interior-light
// gradient and a row of solid swatches for bulbs and neon. Because it feeds
// `map` *and* `emissiveMap`, the whole lit half of a stall — sign lettering,
// bulb string, neon tube, window glow — collapses into one mesh with one
// material.
//
// The **lower half** carries the rear and side elevations: painted bodywork
// with plate seams, rivets, a stripe band and the shop's own wordmark. That is
// albedo, not light, so `atlasMaterial` patches the emissive term to zero
// below v = 0.5. Same texture, same material, same draw call — but a shop is
// now identifiable from behind instead of being four blank panels.
// ---------------------------------------------------------------------------

interface UVRect { u0: number; v0: number; u1: number; v1: number; }

const ATLAS_W = 512;
const ATLAS_H = 1024;
/** Atlas rows below this `v` are bodywork and are excluded from emissive. */
const ATLAS_LIT_V = 0.5;

function uvRect(x: number, y: number, w: number, h: number): UVRect {
  return {
    u0: x / ATLAS_W,
    v0: 1 - (y + h) / ATLAS_H,
    u1: (x + w) / ATLAS_W,
    v1: 1 - y / ATLAS_H,
  };
}

/** Centre point of a swatch, for `flatUV`. */
function uvPoint(x: number, y: number): [number, number] {
  return [x / ATLAS_W, 1 - y / ATLAS_H];
}

const R_SIGN = uvRect(6, 6, 500, 164);
const R_MENU = uvRect(8, 190, 232, 196);
const R_WINDOW = uvRect(256, 190, 248, 196);
/**
 * The roundel inside the fascia sign — the shop's vector product mark on its
 * dark disc. Re-used as an emissive badge on rear elevations and to fill the
 * neon halo rings, which shipped empty.
 */
const R_ICON = uvRect(30, 36, 104, 104);
/** Rear elevation treatment (bodywork, not emissive). */
const R_REAR = uvRect(0, 512, 512, 256);
/** Side elevation treatment (bodywork, not emissive). */
const R_SIDE = uvRect(0, 768, 512, 256);
const SW_BULB = uvPoint(32, 424);
const SW_NEON = uvPoint(96, 424);
const SW_LANTERN = uvPoint(160, 424);
const SW_TRIM = uvPoint(224, 424);
const SW_COOL = uvPoint(288, 424);
const SW_HOT = uvPoint(352, 424);
const SW_ACCENT2 = uvPoint(416, 424);

function css(hex: number): string {
  return `#${(hex >>> 0).toString(16).padStart(6, '0')}`;
}

function roundRect(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  c.beginPath();
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
}

const FONT_STACK = '"Arial Black", Impact, "DejaVu Sans", Verdana, sans-serif';

function fitFont(c: CanvasRenderingContext2D, text: string, maxW: number, startPx: number): number {
  let px = startPx;
  for (;;) {
    c.font = `900 ${px}px ${FONT_STACK}`;
    if (c.measureText(text).width <= maxW || px <= 13) return px;
    px -= 2;
  }
}

/** Greedy two-line wrap for long shop names. */
function wrapName(name: string): string[] {
  if (name.length <= 13) return [name];
  const words = name.split(' ');
  if (words.length < 2) return [name];
  const mid = Math.ceil(words.length / 2);
  return [words.slice(0, mid).join(' '), words.slice(mid).join(' ')];
}

type IconFn = (c: CanvasRenderingContext2D, cx: number, cy: number, s: number, ink: string, accent: string) => void;

/**
 * A rear or side elevation, painted into the lower half of the shop atlas.
 *
 * Everything on it is the shop's own authored palette: the body colour with a
 * sun-to-ground gradient and a grime rise, plate seams with a lit top edge and
 * a dark joint, the director-specified 3x3 rivet grid, a canopyA/canopyB
 * stripe band at fascia height, and the wordmark at 40 % of fascia scale in
 * `signInk` on a `signBg` plaque. That last one is the whole point: it is what
 * lets a viewer name the shop from the back.
 */
function drawBodyPanel(
  c: CanvasRenderingContext2D, spec: StallSpec, rng: Rng,
  x: number, y: number, w: number, h: number, side: boolean,
): void {
  const body = spec.body;

  // --- base coat ----------------------------------------------------------
  const g = c.createLinearGradient(0, y, 0, y + h);
  g.addColorStop(0, css(mix(body, 0xffffff, 0.13)));
  g.addColorStop(0.5, css(body));
  g.addColorStop(1, css(mix(body, 0x1a1626, 0.46)));
  c.fillStyle = g;
  c.fillRect(x, y, w, h);

  // --- plate seams: dark joint with a catching top edge --------------------
  const cols = side ? 5 : 6;
  const cw = w / cols;
  for (let i = 0; i <= cols; i++) {
    const px = Math.round(x + i * cw);
    c.fillStyle = 'rgba(12,10,20,0.55)';
    c.fillRect(px - 2, y, 4, h);
    c.fillStyle = 'rgba(255,246,226,0.13)';
    c.fillRect(px + 2, y, 1.5, h);
  }
  const railY = Math.round(y + h * 0.62);
  c.fillStyle = 'rgba(12,10,20,0.5)';
  c.fillRect(x, railY - 2, w, 4);
  c.fillStyle = 'rgba(255,246,226,0.15)';
  c.fillRect(x, railY + 2, w, 2);
  // Per-plate tone so no two panels read as the same flat colour.
  c.save();
  c.globalCompositeOperation = 'overlay';
  for (let i = 0; i < cols; i++) {
    for (let r = 0; r < 2; r++) {
      const t = rng.range(-0.09, 0.09);
      c.fillStyle = t > 0 ? `rgba(255,250,235,${t.toFixed(3)})` : `rgba(18,14,28,${(-t).toFixed(3)})`;
      c.fillRect(x + i * cw + 3, r === 0 ? y : railY + 3, cw - 6, r === 0 ? railY - y - 3 : y + h - railY - 6);
    }
  }
  c.restore();

  // --- stripe band at fascia height ---------------------------------------
  const bandH = Math.round(h * 0.15);
  const bandY = Math.round(y + h * 0.055);
  const stripes = side ? 14 : 18;
  for (let i = 0; i < stripes; i++) {
    c.fillStyle = css(i % 2 === 0 ? spec.canopyA : spec.canopyB);
    c.fillRect(x + (i * w) / stripes, bandY, w / stripes + 1, bandH);
  }
  c.fillStyle = css(mix(spec.trim, 0x000000, 0.25));
  c.fillRect(x, bandY - 6, w, 6);
  c.fillRect(x, bandY + bandH, w, 7);
  c.fillStyle = 'rgba(255,250,235,0.18)';
  c.fillRect(x, bandY + bandH + 7, w, 2);

  // --- wordmark plaque ----------------------------------------------------
  const lines = wrapName(spec.name.toUpperCase());
  const pw = Math.round(w * (side ? 0.58 : 0.5));
  const ph = Math.round(h * 0.3);
  const px0 = Math.round(x + (w - pw) / 2);
  const py0 = Math.round(y + h * 0.34);
  c.fillStyle = css(spec.signBg);
  roundRect(c, px0, py0, pw, ph, 10);
  c.fill();
  c.strokeStyle = css(spec.accent);
  c.lineWidth = 4;
  roundRect(c, px0 + 5, py0 + 5, pw - 10, ph - 10, 7);
  c.stroke();
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  const fpx = Math.min(...lines.map((l) => fitFont(c, l, pw - 26, lines.length > 1 ? 24 : 30)));
  c.font = `900 ${fpx}px ${FONT_STACK}`;
  c.fillStyle = css(spec.signInk);
  lines.forEach((line, i) => {
    c.fillText(line, px0 + pw / 2, py0 + ph / 2 + (i - (lines.length - 1) / 2) * fpx * 1.12);
  });
  // Small mark to the left of the plaque so the elevation carries the icon too.
  spec.icon(c, px0 - Math.round(pw * 0.24), py0 + ph / 2, Math.round(h * 0.085),
    css(mix(spec.signInk, body, 0.45)), css(mix(spec.accent, body, 0.4)));

  // --- 3x3 rivet grid -----------------------------------------------------
  for (let ry = 0; ry < 3; ry++) {
    for (let rx = 0; rx < 3; rx++) {
      const bx = x + w * (0.5 + (rx - 1) * 0.41);
      const by = y + h * (0.5 + (ry - 1) * 0.4);
      c.fillStyle = 'rgba(14,11,22,0.55)';
      c.beginPath(); c.arc(bx + 1.5, by + 1.5, 6, 0, Math.PI * 2); c.fill();
      c.fillStyle = css(mix(body, 0xffffff, 0.4));
      c.beginPath(); c.arc(bx, by, 5.5, 0, Math.PI * 2); c.fill();
      c.fillStyle = 'rgba(255,252,240,0.55)';
      c.beginPath(); c.arc(bx - 1.6, by - 1.8, 2, 0, Math.PI * 2); c.fill();
    }
  }

  // --- service furniture --------------------------------------------------
  if (side) {
    // Louvred intake, low on the flank.
    const lx = Math.round(x + w * 0.06);
    const ly = Math.round(y + h * 0.68);
    const lw = Math.round(w * 0.16);
    const lh = Math.round(h * 0.22);
    c.fillStyle = css(mix(spec.trim, 0x000000, 0.3));
    c.fillRect(lx, ly, lw, lh);
    for (let i = 0; i < 5; i++) {
      c.fillStyle = `rgba(230,236,255,${(0.16 - i * 0.02).toFixed(3)})`;
      c.fillRect(lx + 4, ly + 5 + (i * (lh - 8)) / 5, lw - 8, 3);
    }
  } else {
    // Service door with a kick plate and a handle.
    const dw = Math.round(w * 0.13);
    const dh = Math.round(h * 0.42);
    const dx = Math.round(x + w * 0.86 - dw / 2);
    const dy = Math.round(y + h - dh);
    c.fillStyle = css(mix(body, 0x0d0a16, 0.4));
    c.fillRect(dx, dy, dw, dh);
    c.strokeStyle = css(mix(spec.trim, 0xffffff, 0.15));
    c.lineWidth = 3;
    c.strokeRect(dx + 1.5, dy + 1.5, dw - 3, dh - 3);
    c.fillStyle = css(mix(P.steel, body, 0.2));
    c.fillRect(dx + 5, dy + dh - 16, dw - 10, 11);
    c.fillStyle = css(P.steel);
    c.fillRect(dx + dw - 12, dy + dh * 0.5, 7, 14);
  }

  // --- wear: grime rising from the ground, dust in the seams --------------
  const gr = c.createLinearGradient(0, y + h, 0, y + h * 0.42);
  gr.addColorStop(0, 'rgba(30,26,44,0.55)');
  gr.addColorStop(1, 'rgba(30,26,44,0)');
  c.fillStyle = gr;
  c.fillRect(x, y, w, h);
  c.save();
  c.globalCompositeOperation = 'multiply';
  for (let i = 0; i < 70; i++) {
    const sw = rng.range(4, 40);
    c.fillStyle = `rgba(34,28,50,${rng.range(0.06, 0.22).toFixed(3)})`;
    c.fillRect(rng.range(x, x + w - sw), rng.range(y, y + h - 4), sw, rng.range(1, 4));
  }
  c.restore();
  c.save();
  c.globalCompositeOperation = 'screen';
  for (let i = 0; i < 22; i++) {
    c.fillStyle = `rgba(255,248,228,${rng.range(0.03, 0.10).toFixed(3)})`;
    c.fillRect(rng.range(x, x + w - 30), rng.range(y + 2, y + 26), rng.range(10, 46), rng.range(0.8, 2.2));
  }
  c.restore();
}

function drawAtlas(spec: StallSpec): THREE.Texture {
  const canvas = document.createElement('canvas');
  canvas.width = ATLAS_W;
  canvas.height = ATLAS_H;
  const c = canvas.getContext('2d')!;
  const rng = new Rng(hashId(spec.id));

  c.fillStyle = '#05050a';
  c.fillRect(0, 0, ATLAS_W, ATLAS_H);

  // --- fascia sign --------------------------------------------------------
  const sx = 6, sy = 6, sw = 500, sh = 164;
  const grad = c.createLinearGradient(0, sy, 0, sy + sh);
  grad.addColorStop(0, css(spec.signBg));
  grad.addColorStop(1, css(mix(spec.signBg, 0x000000, 0.45)));
  c.fillStyle = grad;
  roundRect(c, sx, sy, sw, sh, 26);
  c.fill();

  // Painted border + inner keyline.
  c.strokeStyle = css(spec.accent);
  c.lineWidth = 9;
  roundRect(c, sx + 7, sy + 7, sw - 14, sh - 14, 20);
  c.stroke();
  c.strokeStyle = css(mix(spec.signInk, spec.signBg, 0.55));
  c.lineWidth = 2.5;
  roundRect(c, sx + 17, sy + 17, sw - 34, sh - 34, 13);
  c.stroke();

  // Fixing bolts in the corners.
  c.fillStyle = css(0xd8dcea);
  for (const [bx, by] of [[sx + 24, sy + 24], [sx + sw - 24, sy + 24], [sx + 24, sy + sh - 24], [sx + sw - 24, sy + sh - 24]]) {
    c.beginPath();
    c.arc(bx, by, 5.5, 0, Math.PI * 2);
    c.fill();
  }

  // Icon panel.
  const icx = sx + 76;
  const icy = sy + sh * 0.5;
  c.save();
  c.globalAlpha = 0.9;
  c.fillStyle = css(mix(spec.signBg, 0x000000, 0.6));
  c.beginPath();
  c.arc(icx, icy, 52, 0, Math.PI * 2);
  c.fill();
  c.restore();
  c.strokeStyle = css(spec.accent);
  c.lineWidth = 4;
  c.beginPath();
  c.arc(icx, icy, 52, 0, Math.PI * 2);
  c.stroke();
  spec.icon(c, icx, icy, 40, css(spec.signInk), css(spec.accent));

  // Name — emissive lettering, so it is the brightest thing on the board.
  const lines = wrapName(spec.name.toUpperCase());
  const textL = sx + 140;
  const textW = sw - 160;
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  const px = Math.min(
    ...lines.map((l) => fitFont(c, l, textW, lines.length > 1 ? 54 : 74)),
  );
  c.font = `900 ${px}px ${FONT_STACK}`;
  const lh = px * 1.06;
  lines.forEach((line, i) => {
    const ty = icy + (i - (lines.length - 1) / 2) * lh;
    c.save();
    c.shadowColor = css(spec.accent);
    c.shadowBlur = 26;
    c.fillStyle = css(0x0a0a12);
    c.fillText(line, textL + textW / 2 + 3, ty + 4);
    c.shadowBlur = 34;
    c.fillStyle = css(spec.signInk);
    c.fillText(line, textL + textW / 2, ty);
    c.restore();
  });

  // Hand-painted wear: chipped edges and a few scratches.
  c.save();
  c.globalCompositeOperation = 'multiply';
  for (let i = 0; i < 46; i++) {
    const w = rng.range(3, 26);
    c.fillStyle = `rgba(20,16,30,${rng.range(0.10, 0.34).toFixed(3)})`;
    c.fillRect(rng.range(sx, sx + sw - w), rng.range(sy, sy + sh - 5), w, rng.range(1.2, 4.2));
  }
  c.restore();
  c.save();
  c.globalCompositeOperation = 'screen';
  for (let i = 0; i < 14; i++) {
    c.fillStyle = `rgba(255,244,220,${rng.range(0.05, 0.16).toFixed(3)})`;
    c.fillRect(rng.range(sx, sx + sw - 20), rng.range(sy + 6, sy + 30), rng.range(8, 40), rng.range(0.8, 2.0));
  }
  c.restore();

  // --- chalk menu board ---------------------------------------------------
  const mx = 8, my = 190, mw = 232, mh = 196;
  c.fillStyle = '#0b0d16';
  roundRect(c, mx, my, mw, mh, 12);
  c.fill();
  c.strokeStyle = css(mix(spec.trim, 0xffffff, 0.2));
  c.lineWidth = 7;
  roundRect(c, mx + 4, my + 4, mw - 8, mh - 8, 9);
  c.stroke();
  c.fillStyle = css(spec.accent);
  c.fillRect(mx + 16, my + 22, mw - 32, 3);
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  c.font = `900 20px ${FONT_STACK}`;
  c.fillStyle = css(spec.accent);
  c.fillText('TODAY', mx + 16, my + 18);
  let ry = my + 52;
  for (const [item, price] of spec.menu) {
    c.font = `700 19px ${FONT_STACK}`;
    c.fillStyle = '#dfe6ff';
    c.fillText(item, mx + 18, ry);
    c.font = `900 19px ${FONT_STACK}`;
    c.fillStyle = css(P.custard);
    c.textAlign = 'right';
    c.fillText(price, mx + mw - 18, ry);
    c.textAlign = 'left';
    c.fillStyle = 'rgba(180,190,220,0.28)';
    c.fillRect(mx + 20, ry - 5, mw - 40, 1);
    ry += 32;
  }
  // Chalk dust.
  for (let i = 0; i < 200; i++) {
    c.fillStyle = `rgba(220,230,255,${rng.range(0.02, 0.10).toFixed(3)})`;
    c.fillRect(rng.range(mx + 8, mx + mw - 8), rng.range(my + 8, my + mh - 8), 1.6, 1.6);
  }

  // --- interior window glow ----------------------------------------------
  const wx = 256, wy = 190, ww = 248, wh = 196;
  const wg = c.createLinearGradient(0, wy + wh, 0, wy);
  wg.addColorStop(0, css(spec.warm));
  wg.addColorStop(0.45, css(mix(spec.warm, 0x000000, 0.35)));
  wg.addColorStop(1, css(mix(spec.warm, 0x000000, 0.86)));
  c.fillStyle = wg;
  c.fillRect(wx, wy, ww, wh);
  // Shelf silhouettes inside the stall.
  c.fillStyle = 'rgba(10,8,16,0.72)';
  for (let i = 0; i < 3; i++) {
    c.fillRect(wx + 8, wy + 40 + i * 52, ww - 16, 9);
    for (let j = 0; j < 6; j++) {
      const bw = rng.range(9, 20);
      c.fillRect(wx + 16 + j * 38 + rng.range(-4, 4), wy + 40 + i * 52 - rng.range(14, 30), bw, rng.range(14, 30));
    }
  }

  // --- solid swatches -----------------------------------------------------
  const swatches: [number, number][] = [
    [0, P.warmWhite],       // bulbs
    [64, spec.accent],      // neon
    [128, spec.lantern],    // lantern / warm practical
    [192, P.charcoal],      // dark trim
    [256, P.cyan],          // cool strip light
    [320, 0xffffff],        // hot white
    [384, spec.accent2],    // secondary accent
  ];
  for (const [x, col] of swatches) {
    c.fillStyle = css(col);
    c.fillRect(x, 400, 64, 48);
  }
  // Gutter under the swatch row stays black so stray UVs read as unlit.
  c.fillStyle = '#000000';
  c.fillRect(0, 452, ATLAS_W, 60);

  // --- rear / side elevations (lower half — bodywork, never emissive) -----
  drawBodyPanel(c, spec, rng, 0, 512, 512, 256, false);
  drawBodyPanel(c, spec, rng, 0, 768, 512, 256, true);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.anisotropy = maxAnisotropy();
  tex.needsUpdate = true;
  tex.name = `prop.atlas.${spec.id}`;
  ownedTextures.push(tex);
  return tex;
}

function mix(a: number, b: number, t: number): number {
  const ar = (a >> 16) & 255, ag = (a >> 8) & 255, ab = a & 255;
  const br = (b >> 16) & 255, bg = (b >> 8) & 255, bb = b & 255;
  const r = Math.round(ar + (br - ar) * t);
  const g = Math.round(ag + (bg - ag) * t);
  const bl = Math.round(ab + (bb - ab) * t);
  return (r << 16) | (g << 8) | bl;
}

function hashId(id: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function atlasMaterial(spec: StallSpec): THREE.MeshStandardMaterial {
  const tex = drawAtlas(spec);
  const m = new THREE.MeshStandardMaterial({
    map: tex,
    emissiveMap: tex,
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 2.2,
    roughness: 0.38,
    metalness: 0.05,
    vertexColors: false,
  });
  m.envMapIntensity = 0.7;
  m.name = `prop.sign.${spec.id}`;
  // The lower half of the atlas is painted bodywork sharing this texture for
  // albedo only. Without this it would glow like a sign and every rear
  // elevation in the park would read as a light box.
  m.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <emissivemap_fragment>',
      `#include <emissivemap_fragment>
  if (vEmissiveMapUv.y < ${ATLAS_LIT_V.toFixed(3)}) totalEmissiveRadiance *= 0.035;`,
    );
  };
  m.customProgramCacheKey = () => 'cosmic-prop-atlas';
  ownedMaterials.push(m);
  return m;
}

// ---------------------------------------------------------------------------
// Shop icons — small vector marks drawn straight onto the atlas
// ---------------------------------------------------------------------------

const icons: Record<string, IconFn> = {
  noodles(c, cx, cy, s, ink, accent) {
    c.strokeStyle = ink; c.lineWidth = s * 0.13; c.lineCap = 'round';
    c.beginPath(); c.arc(cx, cy + s * 0.08, s * 0.62, 0.12 * Math.PI, 0.88 * Math.PI); c.stroke();
    c.beginPath(); c.moveTo(cx - s * 0.72, cy + s * 0.06); c.lineTo(cx + s * 0.72, cy + s * 0.06); c.stroke();
    c.strokeStyle = accent;
    for (let i = -1; i <= 1; i++) {
      c.beginPath();
      c.moveTo(cx + i * s * 0.28, cy + s * 0.02);
      c.bezierCurveTo(cx + i * s * 0.28 - s * 0.2, cy - s * 0.4, cx + i * s * 0.28 + s * 0.24, cy - s * 0.5, cx + i * s * 0.2, cy - s * 0.82);
      c.stroke();
    }
    c.strokeStyle = ink; c.lineWidth = s * 0.09;
    c.beginPath(); c.moveTo(cx + s * 0.42, cy - s * 0.95); c.lineTo(cx + s * 0.9, cy + s * 0.1); c.stroke();
    c.beginPath(); c.moveTo(cx + s * 0.62, cy - s * 0.98); c.lineTo(cx + s * 1.0, cy + s * 0.02); c.stroke();
  },
  burger(c, cx, cy, s, ink, accent) {
    c.fillStyle = ink;
    c.beginPath(); c.arc(cx, cy - s * 0.12, s * 0.72, Math.PI, 0); c.closePath(); c.fill();
    c.fillStyle = accent;
    c.fillRect(cx - s * 0.72, cy - s * 0.06, s * 1.44, s * 0.26);
    c.fillStyle = ink;
    roundRect(c, cx - s * 0.74, cy + s * 0.26, s * 1.48, s * 0.34, s * 0.16); c.fill();
    c.fillStyle = accent;
    for (let i = 0; i < 4; i++) {
      c.beginPath(); c.arc(cx - s * 0.44 + i * s * 0.3, cy - s * 0.46, s * 0.06, 0, Math.PI * 2); c.fill();
    }
  },
  cone(c, cx, cy, s, ink, accent) {
    c.fillStyle = accent;
    c.beginPath(); c.moveTo(cx - s * 0.42, cy - s * 0.05); c.lineTo(cx + s * 0.42, cy - s * 0.05); c.lineTo(cx, cy + s * 0.95); c.closePath(); c.fill();
    c.fillStyle = ink;
    c.beginPath(); c.arc(cx - s * 0.2, cy - s * 0.25, s * 0.3, 0, Math.PI * 2); c.fill();
    c.beginPath(); c.arc(cx + s * 0.2, cy - s * 0.25, s * 0.3, 0, Math.PI * 2); c.fill();
    c.beginPath(); c.arc(cx, cy - s * 0.6, s * 0.32, 0, Math.PI * 2); c.fill();
  },
  pretzel(c, cx, cy, s, ink, accent) {
    c.strokeStyle = ink; c.lineWidth = s * 0.22; c.lineCap = 'round';
    c.beginPath(); c.arc(cx - s * 0.32, cy + s * 0.1, s * 0.38, 0, Math.PI * 2); c.stroke();
    c.beginPath(); c.arc(cx + s * 0.32, cy + s * 0.1, s * 0.38, 0, Math.PI * 2); c.stroke();
    c.beginPath(); c.arc(cx, cy - s * 0.42, s * 0.42, 0.15 * Math.PI, 0.85 * Math.PI, true); c.stroke();
    c.fillStyle = accent;
    for (let i = 0; i < 5; i++) {
      c.beginPath(); c.arc(cx - s * 0.5 + i * s * 0.25, cy - s * 0.72 + (i % 2) * s * 0.16, s * 0.055, 0, Math.PI * 2); c.fill();
    }
  },
  fizz(c, cx, cy, s, ink, accent) {
    c.fillStyle = ink;
    c.beginPath(); c.moveTo(cx - s * 0.46, cy - s * 0.3); c.lineTo(cx + s * 0.46, cy - s * 0.3);
    c.lineTo(cx + s * 0.32, cy + s * 0.86); c.lineTo(cx - s * 0.32, cy + s * 0.86); c.closePath(); c.fill();
    c.strokeStyle = accent; c.lineWidth = s * 0.12; c.lineCap = 'round';
    c.beginPath(); c.moveTo(cx + s * 0.12, cy - s * 0.34); c.lineTo(cx + s * 0.46, cy - s * 0.95); c.stroke();
    c.fillStyle = accent;
    for (const [bx, by, br] of [[-0.2, -0.62, 0.11], [0.06, -0.82, 0.08], [-0.42, -0.9, 0.07]]) {
      c.beginPath(); c.arc(cx + bx * s, cy + by * s, br * s, 0, Math.PI * 2); c.fill();
    }
  },
  coffee(c, cx, cy, s, ink, accent) {
    c.fillStyle = ink;
    roundRect(c, cx - s * 0.52, cy - s * 0.24, s * 0.92, s * 0.94, s * 0.14); c.fill();
    c.strokeStyle = ink; c.lineWidth = s * 0.13;
    c.beginPath(); c.arc(cx + s * 0.48, cy + s * 0.16, s * 0.24, -0.5 * Math.PI, 0.5 * Math.PI); c.stroke();
    c.fillStyle = accent;
    c.fillRect(cx - s * 0.6, cy + s * 0.76, s * 1.12, s * 0.14);
    c.strokeStyle = accent; c.lineWidth = s * 0.1; c.lineCap = 'round';
    for (let i = -1; i <= 1; i++) {
      c.beginPath();
      c.moveTo(cx + i * s * 0.26, cy - s * 0.4);
      c.quadraticCurveTo(cx + i * s * 0.26 + s * 0.18, cy - s * 0.66, cx + i * s * 0.26, cy - s * 0.92);
      c.stroke();
    }
  },
  gift(c, cx, cy, s, ink, accent) {
    c.fillStyle = ink;
    roundRect(c, cx - s * 0.62, cy - s * 0.2, s * 1.24, s * 0.94, s * 0.1); c.fill();
    c.fillStyle = accent;
    c.fillRect(cx - s * 0.72, cy - s * 0.44, s * 1.44, s * 0.3);
    c.fillRect(cx - s * 0.12, cy - s * 0.44, s * 0.24, s * 1.18);
    c.strokeStyle = accent; c.lineWidth = s * 0.11;
    c.beginPath(); c.arc(cx - s * 0.24, cy - s * 0.6, s * 0.2, 0, Math.PI * 2); c.stroke();
    c.beginPath(); c.arc(cx + s * 0.24, cy - s * 0.6, s * 0.2, 0, Math.PI * 2); c.stroke();
  },
  hat(c, cx, cy, s, ink, accent) {
    c.fillStyle = ink;
    c.beginPath(); c.arc(cx, cy + s * 0.16, s * 0.6, Math.PI, 0); c.closePath(); c.fill();
    c.fillStyle = accent;
    c.fillRect(cx - s * 0.86, cy + s * 0.16, s * 1.72, s * 0.18);
    c.strokeStyle = accent; c.lineWidth = s * 0.1; c.lineCap = 'round';
    c.beginPath(); c.moveTo(cx, cy - s * 0.44); c.lineTo(cx + s * 0.3, cy - s * 0.94); c.stroke();
    c.beginPath(); c.arc(cx + s * 0.34, cy - s * 1.0, s * 0.12, 0, Math.PI * 2); c.fillStyle = accent; c.fill();
  },
  balloon(c, cx, cy, s, ink, accent) {
    c.fillStyle = ink;
    c.beginPath(); c.ellipse(cx - s * 0.34, cy - s * 0.26, s * 0.3, s * 0.36, 0, 0, Math.PI * 2); c.fill();
    c.beginPath(); c.ellipse(cx + s * 0.34, cy - s * 0.3, s * 0.28, s * 0.34, 0, 0, Math.PI * 2); c.fill();
    c.fillStyle = accent;
    c.beginPath(); c.ellipse(cx, cy - s * 0.66, s * 0.32, s * 0.38, 0, 0, Math.PI * 2); c.fill();
    c.strokeStyle = ink; c.lineWidth = s * 0.06;
    for (const dx of [-0.34, 0, 0.34]) {
      c.beginPath(); c.moveTo(cx + dx * s, cy + s * 0.06); c.quadraticCurveTo(cx + dx * s * 0.4, cy + s * 0.6, cx, cy + s * 0.95); c.stroke();
    }
  },
  restroom(c, cx, cy, s, ink, accent) {
    c.fillStyle = ink;
    c.beginPath(); c.arc(cx - s * 0.4, cy - s * 0.5, s * 0.19, 0, Math.PI * 2); c.fill();
    roundRect(c, cx - s * 0.56, cy - s * 0.24, s * 0.32, s * 0.7, s * 0.1); c.fill();
    c.fillRect(cx - s * 0.5, cy + s * 0.4, s * 0.08, s * 0.42);
    c.fillRect(cx - s * 0.36, cy + s * 0.4, s * 0.08, s * 0.42);
    c.fillStyle = accent;
    c.beginPath(); c.arc(cx + s * 0.42, cy - s * 0.5, s * 0.19, 0, Math.PI * 2); c.fill();
    c.beginPath(); c.moveTo(cx + s * 0.42, cy - s * 0.26); c.lineTo(cx + s * 0.74, cy + s * 0.46);
    c.lineTo(cx + s * 0.1, cy + s * 0.46); c.closePath(); c.fill();
    c.fillRect(cx + s * 0.3, cy + s * 0.46, s * 0.09, s * 0.36);
    c.fillRect(cx + s * 0.45, cy + s * 0.46, s * 0.09, s * 0.36);
  },
  medical(c, cx, cy, s, ink, accent) {
    c.fillStyle = accent;
    c.beginPath(); c.arc(cx, cy, s * 0.86, 0, Math.PI * 2); c.fill();
    c.fillStyle = ink;
    c.fillRect(cx - s * 0.18, cy - s * 0.6, s * 0.36, s * 1.2);
    c.fillRect(cx - s * 0.6, cy - s * 0.18, s * 1.2, s * 0.36);
  },
  info(c, cx, cy, s, ink, accent) {
    c.strokeStyle = accent; c.lineWidth = s * 0.16;
    c.beginPath(); c.arc(cx, cy, s * 0.76, 0, Math.PI * 2); c.stroke();
    c.fillStyle = ink;
    c.beginPath(); c.arc(cx, cy - s * 0.42, s * 0.13, 0, Math.PI * 2); c.fill();
    roundRect(c, cx - s * 0.12, cy - s * 0.16, s * 0.24, s * 0.66, s * 0.08); c.fill();
  },
};

// ---------------------------------------------------------------------------
// Stall specifications
// ---------------------------------------------------------------------------

type RoofStyle =
  | 'ramen' | 'diner' | 'dome' | 'gable' | 'neonbar' | 'tank'
  | 'market' | 'display' | 'balloon' | 'block' | 'med' | 'kiosk';

interface StallSpec {
  id: string;
  name: string;
  /** Footprint in metres (tiles x 4). */
  w: number;
  d: number;
  roof: RoofStyle;
  body: number;
  trim: number;
  accent: number;
  accent2: number;
  canopyA: number;
  canopyB: number;
  signBg: number;
  signInk: number;
  lantern: number;
  warm: number;
  menu: [string, string][];
  icon: IconFn;
}

const STALLS: Record<string, StallSpec> = {
  'shop-noodles': {
    id: 'shop-noodles', name: 'Nebula Noodles', w: 8, d: 8, roof: 'ramen',
    body: 0xb42b3c, trim: 0x3a1d22, accent: 0xffb03a, accent2: P.custard,
    canopyA: 0xd9414f, canopyB: 0xf2e2c4, signBg: 0x2a0f18, signInk: 0xffe6b0,
    lantern: 0xff9a3c, warm: 0xffbe6a,
    menu: [['Ramen Bowl', '7'], ['Spice Broth', '8'], ['Gyoza x5', '5'], ['Moon Tea', '3']],
    icon: icons.noodles,
  },
  'shop-burger': {
    id: 'shop-burger', name: 'Crater Burger', w: 8, d: 8, roof: 'diner',
    body: 0xe4e7f0, trim: 0xc9243f, accent: 0xff3b57, accent2: P.cyan,
    canopyA: 0xff3b57, canopyB: 0xf4f6ff, signBg: 0x14182c, signInk: 0xfff2d0,
    lantern: 0xfff0c8, warm: 0xffca7a,
    menu: [['Crater Melt', '8'], ['Double Rock', '11'], ['Dust Fries', '4'], ['Shake', '5']],
    icon: icons.burger,
  },
  'shop-cryocream': {
    id: 'shop-cryocream', name: 'Cryo Cream', w: 8, d: 8, roof: 'dome',
    body: 0xdff2ff, trim: 0x63b9e8, accent: 0x4fd6ff, accent2: 0xff9ad2,
    canopyA: 0x8fe6ff, canopyB: 0xffffff, signBg: 0x0d2a44, signInk: 0xd8f6ff,
    lantern: 0xbfe9ff, warm: 0x9fe0ff,
    menu: [['Nitro Scoop', '5'], ['Comet Swirl', '6'], ['Frost Float', '6'], ['Cone', '3']],
    icon: icons.cone,
  },
  'shop-pretzel': {
    id: 'shop-pretzel', name: 'Meteor Pretzel', w: 8, d: 8, roof: 'gable',
    body: 0xc98a3e, trim: 0x5c3a1e, accent: 0xffd166, accent2: 0xff7a29,
    canopyA: 0xffd166, canopyB: 0x8a4a22, signBg: 0x2b1a0c, signInk: 0xffe9b8,
    lantern: 0xffc46a, warm: 0xffb257,
    menu: [['Salt Twist', '5'], ['Sweet Dust', '6'], ['Cheese Dip', '2'], ['Warm Cider', '4']],
    icon: icons.pretzel,
  },
  'shop-ionfizz': {
    id: 'shop-ionfizz', name: 'Ion Fizz', w: 8, d: 8, roof: 'neonbar',
    body: 0x241a4a, trim: 0x120c28, accent: 0xff4fd8, accent2: 0x4fd6ff,
    canopyA: 0x3ad2ff, canopyB: 0xff4fd8, signBg: 0x120a2c, signInk: 0xbdf3ff,
    lantern: 0x7de8ff, warm: 0x6fd8ff,
    menu: [['Ion Fizz', '4'], ['Plasma Blue', '5'], ['Zero Cola', '4'], ['Slush', '5']],
    icon: icons.fizz,
  },
  'shop-darkmatter': {
    id: 'shop-darkmatter', name: 'Dark Matter Coffee', w: 8, d: 8, roof: 'tank',
    body: 0x2d2540, trim: 0xc4703a, accent: 0xff9a4f, accent2: 0xffd166,
    canopyA: 0x3b3157, canopyB: 0xc4703a, signBg: 0x150f24, signInk: 0xffd9a8,
    lantern: 0xff9a4f, warm: 0xffa056,
    menu: [['Singularity', '6'], ['Event Flat White', '6'], ['Redshift', '5'], ['Cocoa', '4']],
    icon: icons.coffee,
  },
  'shop-bazaar': {
    id: 'shop-bazaar', name: 'Star Bazaar', w: 12, d: 8, roof: 'market',
    body: 0x6f4bb0, trim: 0x2e1f52, accent: 0xffd166, accent2: 0x4ff0c1,
    canopyA: 0x7b2ff7, canopyB: 0xffd166, signBg: 0x1d1140, signInk: 0xffe9a8,
    lantern: 0xffcf7a, warm: 0xffc98f,
    menu: [['Plush Beast', '12'], ['Park Mug', '9'], ['Pennant', '6'], ['Star Map', '8']],
    icon: icons.gift,
  },
  'shop-astrohats': {
    id: 'shop-astrohats', name: 'Astro Hats', w: 8, d: 8, roof: 'display',
    body: 0x2f8f7a, trim: 0x14403a, accent: 0x4ff0c1, accent2: 0xff4fd8,
    canopyA: 0x4ff0c1, canopyB: 0x1d5b52, signBg: 0x0c2b28, signInk: 0xd6fff2,
    lantern: 0x8affdc, warm: 0x86f0d0,
    menu: [['Glow Visor', '9'], ['Foil Antenna', '7'], ['Big Helmet', '18'], ['Cap', '6']],
    icon: icons.hat,
  },
  'shop-balloons': {
    id: 'shop-balloons', name: 'Gravity Balloons', w: 8, d: 8, roof: 'balloon',
    body: 0xff7a29, trim: 0x8c3a10, accent: 0xffd166, accent2: 0xff4fd8,
    canopyA: 0xff7a29, canopyB: 0xffd166, signBg: 0x35160a, signInk: 0xfff0cc,
    lantern: 0xffc46a, warm: 0xffb673,
    menu: [['Floater', '6'], ['Twin Pack', '10'], ['Glow Orb', '8'], ['Tether', '2']],
    icon: icons.balloon,
  },
  'fac-recycler': {
    id: 'fac-recycler', name: 'Recycler Station', w: 12, d: 8, roof: 'block',
    body: 0xd9dceb, trim: 0x3f8f8a, accent: 0x4ff0c1, accent2: 0x4fd6ff,
    canopyA: 0x4ff0c1, canopyB: 0xe8e6f2, signBg: 0x0f2a2e, signInk: 0xd8fff4,
    lantern: 0xcffff0, warm: 0xbdf2e6,
    menu: [['Closed Loop', 'OK'], ['Water', 'OK'], ['Air Scrub', 'OK'], ['Baby Change', 'OK']],
    icon: icons.restroom,
  },
  'fac-medbay': {
    id: 'fac-medbay', name: 'Med Bay', w: 8, d: 8, roof: 'med',
    body: 0xf0f2fa, trim: 0xd0304a, accent: 0xff3b57, accent2: 0x4fd6ff,
    canopyA: 0xff3b57, canopyB: 0xffffff, signBg: 0x2a0c14, signInk: 0xffe4e8,
    lantern: 0xffd8d8, warm: 0xffd0c4,
    menu: [['Scraped Knee', 'FREE'], ['Nausea', 'FREE'], ['Hydration', 'FREE'], ['Rest Bunk', 'FREE']],
    icon: icons.medical,
  },
  'fac-infokiosk': {
    id: 'fac-infokiosk', name: 'Info Kiosk', w: 8, d: 8, roof: 'kiosk',
    body: 0x2b3f6b, trim: 0x16213c, accent: 0x4fd6ff, accent2: 0x4ff0c1,
    canopyA: 0x4fd6ff, canopyB: 0x1d2c4c, signBg: 0x0c1730, signInk: 0xd2f2ff,
    lantern: 0x9fe4ff, warm: 0x8fd8ff,
    menu: [['Park Map', 'FREE'], ['Lost Child', 'FREE'], ['Ride Times', 'FREE'], ['Locker', '2']],
    icon: icons.info,
  },
};

// ---------------------------------------------------------------------------
// Cloth geometry — canopies, scalloped valances, pennants
// ---------------------------------------------------------------------------

/**
 * One canopy panel: a slack quad that sags along its run and puffs between the
 * ribs either side of it. Panels are separate geometries so the merge leaves a
 * hard normal break at every seam — that crease, plus the alternating stripe
 * colour, is what reads as sewn fabric rather than a bent plane.
 */
function canopyPanelGeo(
  x0: number, x1: number,
  zBack: number, zFront: number,
  yBack: number, yFront: number,
  sag: number, bulge: number,
): THREE.BufferGeometry {
  const NX = 3;
  const NZ = 4;
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  const w = x1 - x0;
  const depth = zFront - zBack;
  for (let j = 0; j <= NZ; j++) {
    const v = j / NZ;
    for (let i = 0; i <= NX; i++) {
      const u = i / NX;
      const x = x0 + w * u;
      const z = zBack + depth * v;
      let y = yBack + (yFront - yBack) * v;
      y -= sag * Math.sin(Math.PI * v);
      y += bulge * Math.sin(Math.PI * u) * (0.3 + 0.7 * v);
      pos.push(x, y, z);
      uv.push((u * w) / FABRIC_D, (v * depth) / FABRIC_D);
    }
  }
  for (let j = 0; j < NZ; j++) {
    for (let i = 0; i < NX; i++) {
      const a = j * (NX + 1) + i;
      const b = a + 1;
      const c = a + NX + 1;
      const d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** Scalloped valance: the skirt hanging off the canopy lip, one arc per panel. */
function valanceGeo(x0: number, x1: number, z: number, yTop: number, dropMin: number, dropMax: number): THREE.BufferGeometry {
  const N = 6;
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  const w = x1 - x0;
  for (let i = 0; i <= N; i++) {
    const u = i / N;
    const x = x0 + w * u;
    const drop = dropMin + (dropMax - dropMin) * Math.sin(Math.PI * u);
    pos.push(x, yTop, z);
    pos.push(x, yTop - drop, z + 0.035);
    uv.push((u * w) / FABRIC_D, 0, (u * w) / FABRIC_D, drop / FABRIC_D);
  }
  for (let i = 0; i < N; i++) {
    const a = i * 2;
    idx.push(a, a + 1, a + 2, a + 2, a + 1, a + 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** Bunting triangle, hanging from y = 0 in the XY plane. */
function pennantGeo(w: number, h: number): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(
    [-w / 2, 0, 0, w / 2, 0, 0, 0, -h, 0], 3,
  ));
  g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 1, w / FABRIC_D, 1, w / FABRIC_D * 0.5, 1 - h / FABRIC_D], 2));
  g.setIndex([0, 2, 1]);
  g.computeVertexNormals();
  return g;
}

/** Tapering flag flown from a pole along +X, hanging from y = 0. */
function flagGeo(len: number, hRoot: number, hTip: number): THREE.BufferGeometry {
  const NX = 5;
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i <= NX; i++) {
    const u = i / NX;
    const x = len * u;
    const h = hRoot + (hTip - hRoot) * u;
    const z = Math.sin(u * 3.4) * 0.10 * u;
    pos.push(x, 0, z);
    pos.push(x, -h, z * 1.4);
    uv.push(x / FABRIC_D, 0, x / FABRIC_D, h / FABRIC_D);
  }
  for (let i = 0; i < NX; i++) {
    const a = i * 2;
    idx.push(a, a + 1, a + 2, a + 2, a + 1, a + 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// ---------------------------------------------------------------------------
// Shared sub-assemblies
// ---------------------------------------------------------------------------

/** Slatted supply crate — box plus corner battens, so it reads as built. */
function addCrate(part: Part, x: number, y: number, z: number, s: number, ry: number, body: number, batten: number): void {
  part.add(boxGeo(s, s * 0.78, s * 0.86), body, xf(x, y + s * 0.39, z, 0, ry));
  const t = s * 0.075;
  for (const sx of [-1, 1]) {
    part.add(boxGeo(t, s * 0.8, t), batten, xf(x + sx * (s * 0.5 - t * 0.5), y + s * 0.39, z + s * 0.43 - t * 0.5, 0, ry));
    part.add(boxGeo(t, s * 0.8, t), batten, xf(x + sx * (s * 0.5 - t * 0.5), y + s * 0.39, z - s * 0.43 + t * 0.5, 0, ry));
  }
  part.add(boxGeo(s * 1.02, t, s * 0.88), batten, xf(x, y + s * 0.78, z, 0, ry));
  part.add(boxGeo(s * 1.02, t, s * 0.88), batten, xf(x, y + s * 0.4, z, 0, ry));
}

/** Pressure drum with rolled hoops. */
function addBarrel(part: Part, x: number, y: number, z: number, r: number, h: number, body: number, hoop: number): void {
  part.add(cylGeo(r, r, h, 12), body, xf(x, y + h / 2, z));
  part.add(torusGeo(r + 0.015, 0.035, 4, 12), hoop, xf(x, y + h * 0.22, z, Math.PI / 2));
  part.add(torusGeo(r + 0.015, 0.035, 4, 12), hoop, xf(x, y + h * 0.78, z, Math.PI / 2));
  part.add(cylGeo(r * 0.35, r * 0.35, 0.06, 8), hoop, xf(x, y + h + 0.03, z));
}

/** Bulb string on a catenary, with the cord as one tube. */
function addBulbString(
  paint: Part, lit: Part,
  x0: number, y0: number, z0: number,
  x1: number, y1: number, z1: number,
  sag: number, count: number, cordCol: number, bulbCol: number,
): void {
  const pts: THREE.Vector3[] = [];
  for (let i = 0; i <= 8; i++) {
    const t = i / 8;
    pts.push(new THREE.Vector3(
      x0 + (x1 - x0) * t,
      y0 + (y1 - y0) * t + catenary(t, sag),
      z0 + (z1 - z0) * t,
    ));
  }
  paint.add(tubeGeo(pts, 0.018, 14, 4), cordCol);
  for (let i = 1; i < count; i++) {
    const t = i / count;
    const y = y0 + (y1 - y0) * t + catenary(t, sag);
    const bx = x0 + (x1 - x0) * t;
    const bz = z0 + (z1 - z0) * t;
    lit.add(flatUV(sphereGeo(0.072, 6, 5, 0), SW_BULB[0], SW_BULB[1]), bulbCol, xf(bx, y - 0.085, bz));
    paint.add(cylGeo(0.022, 0.03, 0.05, 5), cordCol, xf(bx, y - 0.02, bz));
  }
}

/** Bunting: cord plus alternating fabric pennants. */
function addBunting(
  paint: Part, fabric: Part,
  x0: number, y0: number, z0: number,
  x1: number, y1: number, z1: number,
  sag: number, count: number, cordCol: number, a: number, b: number,
): void {
  const pts: THREE.Vector3[] = [];
  for (let i = 0; i <= 8; i++) {
    const t = i / 8;
    pts.push(new THREE.Vector3(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t + catenary(t, sag), z0 + (z1 - z0) * t));
  }
  paint.add(tubeGeo(pts, 0.015, 14, 4), cordCol);
  const ang = Math.atan2(z1 - z0, x1 - x0);
  for (let i = 0; i < count; i++) {
    const t = (i + 0.5) / count;
    const y = y0 + (y1 - y0) * t + catenary(t, sag);
    const px = x0 + (x1 - x0) * t;
    const pz = z0 + (z1 - z0) * t;
    fabric.add(
      pennantGeo(0.30, 0.42), i % 2 === 0 ? a : b,
      xf(px, y, pz, 0, -ang),
      (_x, vy) => THREE.MathUtils.clamp((y - vy) / 0.42, 0, 1) * 0.8,
    );
  }
}

/** Roll-up shutter: barrel plus part-lowered slats. */
function addShutter(part: Part, x: number, y: number, z: number, w: number, drop: number, body: number, trim: number): void {
  part.add(cylGeo(0.15, 0.15, w, 10), trim, xf(x, y, z, 0, 0, Math.PI / 2));
  part.add(cylGeo(0.09, 0.09, w + 0.12, 8), trim, xf(x, y, z, 0, 0, Math.PI / 2));
  const slats = Math.max(2, Math.round(drop / 0.11));
  for (let i = 0; i < slats; i++) {
    part.add(boxGeo(w - 0.04, 0.10, 0.045), i % 2 === 0 ? body : trim, xf(x, y - 0.16 - i * 0.108, z));
  }
  for (const sx of [-1, 1]) {
    part.add(boxGeo(0.07, drop + 0.4, 0.11), trim, xf(x + sx * (w / 2 + 0.03), y - drop / 2, z));
  }
}

/** Extraction pipe with an elbow and a rain cap. */
function addVentPipe(part: Part, x: number, y: number, z: number, h: number, body: number, trim: number): void {
  part.add(cylGeo(0.115, 0.13, h, 8), body, xf(x, y + h / 2, z));
  part.add(torusGeo(0.115, 0.03, 4, 8), trim, xf(x, y + h * 0.42, z, Math.PI / 2));
  // Quarter-bend: enters vertically at (x, y+h, z), leaves along +Z one radius up.
  part.add(torusGeo(0.24, 0.115, 6, 10, Math.PI / 2), body, xf(x, y + h, z + 0.24, 0, Math.PI / 2));
  part.add(cylGeo(0.115, 0.115, 0.3, 8), body, xf(x, y + h + 0.24, z + 0.39, Math.PI / 2));
  part.add(cylGeo(0.15, 0.15, 0.1, 8), trim, xf(x, y + h + 0.24, z + 0.52, Math.PI / 2));
  part.add(coneGeo(0.19, 0.16, 8), trim, xf(x, y + h + 0.24, z + 0.62, Math.PI / 2));
}

/**
 * Lit product roundel: a dished backing plate, a neon ring and the shop's own
 * vector mark from the fascia atlas. This is the badge that makes a rear or
 * side elevation nameable, and it is the thing that fills the neon halo rings
 * which previously enclosed nothing at all.
 */
function addIconRoundel(
  paint: Part, lit: Part, glow: Part, spec: StallSpec,
  x: number, y: number, z: number, ry: number, r: number, pool = true,
): void {
  const nx = Math.sin(ry);
  const nz = Math.cos(ry);
  const at = (d: number): THREE.Matrix4 => xf(x + nx * d, y, z + nz * d, 0, ry);
  // `xf` composes XYZ, so the disc axis lands on (sin ry, 0, cos ry) with
  // rx = PI/2 and rz = -ry.
  paint.add(cylGeo(r * 1.16, r * 1.2, 0.1, 20), mix(spec.body, P.charcoal, 0.55),
    xf(x + nx * 0.05, y, z + nz * 0.05, Math.PI / 2, 0, -ry));
  paint.add(torusGeo(r * 1.13, 0.05, 4, 20), spec.trim, at(0.1));
  lit.add(rectUV(circleGeo(r, 26), R_ICON), 0xffffff, at(0.115));
  lit.add(flatUV(torusGeo(r * 1.05, 0.045, 5, 22, Math.PI * 2, 0), SW_NEON[0], SW_NEON[1]), spec.accent, at(0.12));
  if (pool) glow.add(planeGeo(r * 4.6, r * 4.6), mix(spec.accent, 0x000000, 0.72), at(0.14));
}

/**
 * Service greebles: a roof vent box, a stacked crate pair, a conduit run down
 * one rear corner and a wall-mounted extractor. The arrangement is chosen by a
 * hash of the shop id, so no two stalls carry the same kit, and everything
 * merges into the painted body mesh — the draw-call count is unchanged.
 */
function addShopGreebles(paint: Part, lit: Part, spec: StallSpec, wallH: number, solidRoof: boolean): void {
  const h = hashId(`${spec.id}#greeble`);
  const hw = spec.w / 2;
  const hd = spec.d / 2;
  // A facility has a real roof deck over it, so its plant sits on the ground
  // against the back wall instead of on the parapet.
  const roofY = solidRoof ? 0.24 : 0.37 + wallH;
  const body = spec.body;
  const trim = spec.trim;
  const steelBody = mix(P.steel, body, 0.35);
  const slotX = (((h >>> 3) & 3) - 1.5) * spec.w * 0.16;
  const conduitS = ((h >>> 7) & 1) ? 1 : -1;
  const extractS = ((h >>> 11) & 1) ? 1 : -1;
  const crateS = ((h >>> 15) & 1) ? 1 : -1;
  const yaw = (((h >>> 19) & 7) / 7 - 0.5) * 0.5;

  // --- roof vent box ------------------------------------------------------
  {
    const vx = solidRoof ? -crateS * spec.w * 0.18 : slotX;
    const vz = solidRoof ? -hd - 0.28 : -hd + 1.15;
    paint.add(boxGeo(1.15, 0.62, 0.8), steelBody, xf(vx, roofY + 0.36, vz));
    paint.add(boxGeo(1.28, 0.09, 0.92), P.charcoal, xf(vx, roofY + 0.71, vz));
    paint.add(boxGeo(1.22, 0.06, 0.86), mix(trim, P.deck, 0.2), xf(vx, roofY + 0.05, vz));
    for (let i = 0; i < 4; i++) {
      paint.add(boxGeo(0.98, 0.055, 0.05), P.darkSteel, xf(vx, roofY + 0.18 + i * 0.13, vz + 0.42, -0.35));
    }
    for (const sx of [-1, 1]) {
      paint.add(cylGeo(0.045, 0.045, 0.6, 6), P.darkSteel, xf(vx + sx * 0.5, roofY + 0.4, vz - 0.44, 0, 0, sx * 0.25));
    }
    paint.add(cylGeo(0.055, 0.055, 0.34, 8), P.steel, xf(vx + 0.42, roofY + 0.86, vz));
    lit.add(flatUV(sphereGeo(0.075, 6, 5, 0), SW_LANTERN[0], SW_LANTERN[1]), spec.lantern, xf(vx + 0.42, roofY + 1.04, vz));
  }

  // --- stacked crate pair against the rear wall ---------------------------
  {
    const cx = crateS * (hw - 1.55);
    addCrate(paint, cx, 0.0, -hd - 0.03, 0.74, yaw, mix(body, P.charcoal, 0.38), P.charcoal);
    addCrate(paint, cx - crateS * 0.16, 0.58, -hd + 0.02, 0.62, yaw - 0.42, mix(body, P.deck, 0.28), P.charcoal);
    // A folded hand truck leaning on the stack.
    paint.add(boxGeo(0.08, 1.25, 0.08), P.darkSteel, xf(cx + crateS * 0.62, 0.62, -hd + 0.12, 0.22));
    paint.add(boxGeo(0.08, 1.25, 0.08), P.darkSteel, xf(cx + crateS * 0.82, 0.62, -hd + 0.12, 0.22));
    paint.add(boxGeo(0.34, 0.06, 0.3), spec.accent, xf(cx + crateS * 0.72, 0.1, -hd + 0.34));
    for (const sx of [-1, 1]) {
      paint.add(cylGeo(0.13, 0.13, 0.05, 8), P.charcoal, xf(cx + crateS * 0.72 + sx * 0.16, 0.14, -hd + 0.06, 0, 0, Math.PI / 2));
    }
  }

  // --- conduit run down one rear corner -----------------------------------
  {
    const px = conduitS * (hw - 0.5);
    const pz = -hd + 0.14;
    const top = roofY - 0.1;
    paint.add(cylGeo(0.065, 0.065, top - 0.55, 8), P.darkSteel, xf(px, 0.55 + (top - 0.55) / 2, pz));
    paint.add(cylGeo(0.048, 0.048, top - 0.9, 6), P.steel, xf(px - conduitS * 0.16, 0.7 + (top - 0.9) / 2, pz));
    for (let i = 0; i < 4; i++) {
      const cy = 0.8 + i * (top - 1.1) / 3;
      paint.add(boxGeo(0.34, 0.07, 0.11), P.charcoal, xf(px - conduitS * 0.08, cy, pz));
    }
    // Junction box + the horizontal run back along the rear wall.
    paint.add(boxGeo(0.42, 0.5, 0.24), mix(trim, P.deck, 0.25), xf(px, 2.4, pz - 0.02));
    paint.add(boxGeo(0.46, 0.06, 0.28), P.charcoal, xf(px, 2.67, pz - 0.02));
    lit.add(flatUV(boxGeo(0.16, 0.05, 0.05, 0), SW_COOL[0], SW_COOL[1]), P.cyan, xf(px, 2.22, pz - 0.15));
    paint.add(cylGeo(0.055, 0.055, spec.w * 0.42, 6), P.darkSteel, xf(px - conduitS * spec.w * 0.21, 2.62, pz, 0, 0, Math.PI / 2));
    paint.add(torusGeo(0.1, 0.055, 4, 8, Math.PI / 2), P.darkSteel, xf(px, 2.52, pz, 0, conduitS > 0 ? Math.PI : Math.PI / 2, 0));
  }

  // --- wall-mounted extractor ---------------------------------------------
  {
    const ex = extractS * (hw - 0.3);
    const ey = 2.32;
    const ez = -hd + 2.3;
    const rot = extractS * Math.PI / 2;
    paint.add(cylGeo(0.42, 0.42, 0.2, 14), steelBody, xf(ex + extractS * 0.1, ey, ez, 0, 0, rot));
    paint.add(torusGeo(0.43, 0.055, 4, 14), P.darkSteel, xf(ex + extractS * 0.2, ey, ez, 0, rot));
    for (let i = 0; i < 4; i++) {
      paint.add(boxGeo(0.06, 0.62, 0.16), P.steel, xf(ex + extractS * 0.19, ey, ez, 0, rot, (i / 4) * Math.PI));
    }
    paint.add(cylGeo(0.09, 0.09, 0.16, 8), P.charcoal, xf(ex + extractS * 0.21, ey, ez, 0, 0, rot));
    // Rain hood over the fan.
    paint.add(boxGeo(0.24, 0.06, 1.05), P.charcoal, xf(ex + extractS * 0.16, ey + 0.5, ez, 0, 0, -extractS * 0.35));
    paint.add(boxGeo(0.55, 0.16, 0.1), P.charcoal, xf(ex + extractS * 0.06, ey + 0.58, ez, 0, rot));
    // Drip stain below it — the wear the bible asks for, in geometry.
    paint.add(boxGeo(0.03, 1.6, 0.5), mix(body, P.charcoal, 0.5), xf(ex + extractS * 0.03, ey - 1.05, ez));
  }
}

// ---------------------------------------------------------------------------
// Stall assembly
// ---------------------------------------------------------------------------

interface BuiltMesh {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  cast: boolean;
  receive: boolean;
}

function buildStall(spec: StallSpec): BuiltMesh[] {
  const rng = new Rng(hashId(spec.id));
  const paint = new Part();
  const fabric = new Part(true, rng.range(0, Math.PI * 2));
  const lit = new Part();
  const glow = new Part();

  const W = spec.w;
  const D = spec.d;
  const hw = W / 2;
  const hd = D / 2;
  const body = spec.body;
  const trim = spec.trim;
  const worn = mix(body, P.deck, 0.55);
  const solidRoof = spec.roof === 'block' || spec.roof === 'med' || spec.roof === 'kiosk';
  /** The Info Kiosk is a hexagonal drum — it builds its own volume instead. */
  const hasShell = spec.roof !== 'kiosk';

  // --- plinth + deck ------------------------------------------------------
  paint.add(boxGeo(W - 0.2, 0.24, D - 0.2), trim, xf(0, 0.12, 0));
  paint.add(boxGeo(W - 0.8, 0.14, D - 0.8), P.deckShadow, xf(0, 0.30, 0));
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      paint.add(cylGeo(0.17, 0.21, 0.14, 8), P.charcoal, xf(sx * (hw - 0.45), 0.07, sz * (hd - 0.45)));
    }
  }
  // Kick rail around the plinth edge — the bit guests scuff.
  paint.add(boxGeo(W - 0.14, 0.07, 0.09), worn, xf(0, 0.235, hd - 0.06));

  // --- shell --------------------------------------------------------------
  const wallH = solidRoof ? 3.3 : 3.0;
  const headY = 0.37 + wallH - 0.25;
  const cz = hd - 1.05;
  if (hasShell) {
    paint.add(boxGeo(W - 0.5, wallH, 0.2), body, xf(0, 0.37 + wallH / 2, -hd + 0.35));
    paint.add(boxGeo(W - 0.5, 0.12, 0.26), trim, xf(0, 0.37 + wallH, -hd + 0.35));
    // Back-wall breakup: pilasters and a mid rail, so the biggest flat plane on
    // the model is never actually flat.
    const ribs = Math.max(3, Math.round(W / 2.0));
    for (let i = 0; i <= ribs; i++) {
      paint.add(boxGeo(0.16, wallH - 0.2, 0.09), mix(body, P.charcoal, 0.3),
        xf(-hw + 0.25 + ((W - 0.5) * i) / ribs, 0.37 + (wallH - 0.2) / 2, -hd + 0.28));
    }
    paint.add(boxGeo(W - 0.5, 0.1, 0.13), trim, xf(0, 0.37 + wallH * 0.55, -hd + 0.27));
    paint.add(boxGeo(W - 0.5, 0.14, 0.13), worn, xf(0, 0.52, -hd + 0.27));
    for (const sx of [-1, 1]) {
      paint.add(boxGeo(0.18, wallH - 0.3, D - 1.3), body, xf(sx * (hw - 0.42), 0.37 + (wallH - 0.3) / 2, -0.15));
      paint.add(boxGeo(0.24, 0.12, D - 1.3), trim, xf(sx * (hw - 0.42), 0.37 + wallH - 0.3, -0.15));
      paint.add(boxGeo(0.1, wallH - 0.5, 0.1), mix(body, P.charcoal, 0.3), xf(sx * (hw - 0.34), 0.37 + (wallH - 0.5) / 2, 0.6));
    }
    paint.add(boxGeo(W - 1.1, 0.08, D - 1.2), P.charcoal, xf(0, 0.41, -0.1));

    // Corner posts.
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        paint.add(cylGeo(0.075, 0.095, wallH + 0.1, 8), trim, xf(sx * (hw - 0.3), 0.37 + (wallH + 0.1) / 2, sz * (hd - 0.3)));
      }
    }
    paint.add(boxGeo(W - 0.6, 0.34, 0.26), trim, xf(0, headY, hd - 0.95));

    // --- rear + side skins ------------------------------------------------
    // The authored elevation graphics land on the outward faces of the shell:
    // body gradient, plate seams, rivets, stripe band and the wordmark. These
    // are quads on the existing atlas mesh, so they cost no draw call and the
    // structural boxes behind them keep casting the shadow.
    lit.add(rectUV(planeGeo(W - 0.56, wallH - 0.12), R_REAR), 0xffffff,
      xf(0, 0.37 + wallH / 2, -hd + 0.235, 0, Math.PI));
    for (const sx of [-1, 1]) {
      lit.add(rectUV(planeGeo(D - 1.34, wallH - 0.36), R_SIDE), 0xffffff,
        xf(sx * (hw - 0.322), 0.37 + (wallH - 0.3) / 2, -0.15, 0, sx * Math.PI / 2));
    }
    // Product roundel on the back wall and on both flanks — the badge that
    // names the shop from an elevation the fascia never reaches.
    addIconRoundel(paint, lit, glow, spec, 0, 0.37 + wallH * 0.72, -hd + 0.245, Math.PI, 0.62);
    for (const sx of [-1, 1]) {
      addIconRoundel(paint, lit, glow, spec, sx * (hw - 0.33), 0.37 + (wallH - 0.3) * 0.66, -0.35,
        sx * Math.PI / 2, 0.44, false);
    }
  }

  // --- counter (trading stall) or solid frontage (facility) ---------------
  if (hasShell && !solidRoof) {
    paint.add(boxGeo(W - 1.7, 0.86, 0.74), body, xf(0, 0.84, cz));
    paint.add(boxGeo(W - 1.9, 0.05, 0.5), P.charcoal, xf(0, 0.47, cz - 0.06));
    // Counter top at exactly 1.05 m, with a worn front lip.
    paint.add(boxGeo(W - 1.4, 0.1, 0.94), P.deck, xf(0, 1.0, cz));
    paint.add(boxGeo(W - 1.4, 0.075, 0.07), worn, xf(0, 0.985, cz + 0.5));
    paint.add(boxGeo(W - 1.4, 0.03, 0.05), mix(worn, 0xffffff, 0.35), xf(0, 1.045, cz + 0.485));
    // Front fascia panelling: three recessed panels.
    for (let i = -1; i <= 1; i++) {
      paint.add(boxGeo((W - 2.4) / 3.4, 0.5, 0.05), trim, xf(i * (W - 2.0) / 3.2, 0.78, cz + 0.39));
    }
    // Under-counter strip light: the thing that makes a stall glow at night.
    lit.add(flatUV(boxGeo(W - 1.5, 0.05, 0.06, 0), SW_LANTERN[0], SW_LANTERN[1]), spec.lantern, xf(0, 0.92, cz + 0.5));
    // Stock on the counter.
    for (let i = 0; i < 3; i++) {
      paint.add(boxGeo(0.34, 0.2, 0.3), [P.custard, P.mint, P.orange][i], xf(-W * 0.24 + i * W * 0.24, 1.15, cz - 0.2, 0, i * 0.5));
    }
  } else if (hasShell) {
    // Facilities present a wall to the midway, not a serving hatch.
    paint.add(boxGeo(W - 0.5, wallH, 0.2), body, xf(0, 0.37 + wallH / 2, hd - 0.4));
    paint.add(boxGeo(W - 0.5, 0.12, 0.28), trim, xf(0, 0.37 + wallH, hd - 0.4));
    paint.add(boxGeo(W - 0.5, 0.16, 0.14), worn, xf(0, 0.54, hd - 0.32));
  }

  // --- interior glow + shelving ------------------------------------------
  if (hasShell && !solidRoof) {
    lit.add(rectUV(planeGeo(W - 2.0, 1.5), R_WINDOW), 0xffffff, xf(0, 1.95, -hd + 0.48));
    lit.add(flatUV(boxGeo(W - 1.6, 0.055, 0.09, 0), SW_COOL[0], SW_COOL[1]), P.cyan, xf(0, headY - 0.24, hd - 1.02));
    paint.add(boxGeo(W - 2.2, 0.06, 0.3), P.charcoal, xf(0, 1.62, -hd + 0.62));
    paint.add(boxGeo(W - 2.2, 0.06, 0.3), P.charcoal, xf(0, 2.28, -hd + 0.62));
    // Ground light pool spilling out of the window.
    glow.add(planeGeo(W * 1.15, 5.0), mix(spec.warm, 0x000000, 0.30), xf(0, 0.05, hd + 0.7, -Math.PI / 2));
  }

  // --- canopy -------------------------------------------------------------
  if (!solidRoof) {
    // Lip at 3.04 m keeps the valance clear of a 1.7 m guest's head and leaves
    // the counter and the lit interior visible from the midway.
    const zBack = hd - 2.6;
    const zFront = hd + 1.05;
    const yBack = 3.68;
    const yFront = 3.04;
    const panels = Math.max(5, Math.round(W / 1.15));
    const cw = (W - 0.2) / panels;
    const waveFn: WaveFn = (_x, _y, z) => THREE.MathUtils.clamp((z - zBack) / (zFront - zBack), 0, 1) * 0.45;
    for (let i = 0; i < panels; i++) {
      const x0 = -hw + 0.1 + i * cw;
      const x1 = x0 + cw;
      fabric.add(
        canopyPanelGeo(x0, x1, zBack, zFront, yBack, yFront, 0.16, 0.075),
        i % 2 === 0 ? spec.canopyA : spec.canopyB,
        undefined, waveFn,
      );
      fabric.add(
        valanceGeo(x0, x1, zFront, yFront - 0.02, 0.16, 0.42),
        i % 2 === 0 ? spec.canopyB : spec.canopyA,
        undefined,
        (_x, y) => THREE.MathUtils.clamp((yFront - y) / 0.45, 0, 1) * 0.9,
      );
      // Seam rib over every join.
      if (i > 0) {
        const pts = [
          new THREE.Vector3(x0, yBack + 0.03, zBack),
          new THREE.Vector3(x0, yBack - 0.09, (zBack + zFront) / 2),
          new THREE.Vector3(x0, yFront + 0.03, zFront),
        ];
        paint.add(tubeGeo(pts, 0.028, 6, 4), trim);
      }
    }
    // Front rail carried on two real posts down to the deck, with knee braces
    // — the canopy has to look like it is held up by something.
    paint.add(cylGeo(0.05, 0.05, W - 0.1, 8), trim, xf(0, yFront + 0.04, zFront, 0, 0, Math.PI / 2));
    for (const sx of [-1, 1]) {
      const px = sx * (hw - 0.22);
      const postH = yFront - 0.30;
      paint.add(cylGeo(0.072, 0.098, postH, 8), trim, xf(px, 0.30 + postH / 2, zFront - 0.05));
      paint.add(cylGeo(0.155, 0.185, 0.14, 8), P.charcoal, xf(px, 0.37, zFront - 0.05));
      paint.add(torusGeo(0.09, 0.028, 4, 8), P.steel, xf(px, 1.55, zFront - 0.05, Math.PI / 2));
      paint.add(sphereGeo(0.085, 6, 5), P.steel, xf(px, yFront - 0.04, zFront - 0.05));
      // Diagonal brace from the post head back into the shell.
      paint.add(boxGeo(0.07, 0.07, 1.1), P.steel, xf(px, yFront - 0.32, zFront - 0.62, 0.55));
    }
  }

  // --- fascia sign --------------------------------------------------------
  const signY = hasShell ? (solidRoof ? 4.05 : 4.62) : 4.15;
  const signZ = hasShell ? (solidRoof ? hd - 0.25 : hd - 2.55) : 2.45;
  const signW = Math.min(W - 0.4, 7.4);
  if (!hasShell) {
    // Kiosk: the fascia hangs off a bracket above the drum.
    for (const sx of [-1, 1]) {
      paint.add(cylGeo(0.06, 0.06, 1.5, 6), P.steel, xf(sx * 1.1, signY - 0.75, signZ - 0.5, 0.4));
    }
  }
  paint.add(boxGeo(signW + 0.22, 1.5, 0.18), trim, xf(0, signY, signZ - 0.06));
  lit.add(rectUV(planeGeo(signW - 0.1, 1.24), R_SIGN), 0xffffff, xf(0, signY, signZ + 0.045));
  // The board stands clear of the roofline on every stall, so its back is in
  // shot from half the park. It is a double-sided blade sign, not a blank.
  lit.add(rectUV(planeGeo(signW - 0.1, 1.24), R_SIGN), 0xffffff, xf(0, signY, signZ - 0.155, 0, Math.PI));
  // Rear frame rails clear of the lettering, so the back of the board reads as
  // a built structure rather than a painted slab.
  for (const sy of [-1, 1]) {
    paint.add(cylGeo(0.05, 0.05, signW + 0.1, 6), P.steel, xf(0, signY + sy * 0.69, signZ - 0.2, 0, 0, Math.PI / 2));
  }
  for (const sx of [-1, 1]) {
    paint.add(boxGeo(0.08, 1.62, 0.08), P.steel, xf(sx * (signW / 2 - 0.02), signY, signZ - 0.2));
  }
  for (const sx of [-1, 1]) {
    paint.add(boxGeo(0.1, 0.9, 0.1), P.steel, xf(sx * (signW / 2 - 0.15), signY - 1.05, signZ - 0.1, 0.4));
    paint.add(cylGeo(0.07, 0.07, 0.34, 6), P.steel, xf(sx * (signW / 2 + 0.16), signY, signZ + 0.02, 0, 0, Math.PI / 2));
    lit.add(flatUV(sphereGeo(0.09, 6, 5, 0), SW_BULB[0], SW_BULB[1]), P.warmWhite, xf(sx * (signW / 2 + 0.34), signY, signZ + 0.02));
  }
  // Bulb row across the top of the sign.
  const bulbN = Math.max(6, Math.round(signW / 0.62));
  for (let i = 0; i <= bulbN; i++) {
    const bx = -signW / 2 + (signW * i) / bulbN;
    lit.add(flatUV(sphereGeo(0.062, 6, 4, 0), SW_BULB[0], SW_BULB[1]), P.warmWhite, xf(bx, signY + 0.83, signZ + 0.02));
    paint.add(cylGeo(0.025, 0.03, 0.07, 5), trim, xf(bx, signY + 0.77, signZ + 0.02));
  }

  // --- menu board ---------------------------------------------------------
  if (hasShell && !solidRoof) {
    const mx = -hw + 0.92;
    paint.add(boxGeo(1.16, 1.02, 0.1), trim, xf(mx, 2.05, hd - 0.82, 0, 0.28));
    lit.add(rectUV(planeGeo(0.98, 0.86), R_MENU), 0xffffff, xf(mx + 0.02, 2.05, hd - 0.75, 0, 0.28));
    paint.add(cylGeo(0.05, 0.05, 1.7, 6), P.steel, xf(mx - 0.02, 1.25, hd - 0.86));
  }

  // --- shutter, vent, crates ---------------------------------------------
  if (hasShell) {
    if (!solidRoof) addShutter(paint, 0, headY - 0.02, hd - 1.22, W - 1.6, 0.45, body, trim);
    addVentPipe(paint, hw - 1.1, 0.37 + wallH, -hd + 0.9, 1.5, P.steel, P.charcoal);
    addCrate(paint, -hw + 0.75, 0.24, -hd + 1.15, 0.72, 0.18, mix(body, P.charcoal, 0.35), P.charcoal);
    addCrate(paint, -hw + 0.72, 0.24 + 0.56, -hd + 1.2, 0.62, -0.32, mix(body, P.deck, 0.25), P.charcoal);
    addBarrel(paint, hw - 0.72, 0.24, -hd + 2.9, 0.33, 0.82, mix(trim, P.deck, 0.3), P.steel);
    addCrate(paint, hw - 0.78, 0.24, -hd + 2.1, 0.66, 0.5, mix(body, P.charcoal, 0.2), P.charcoal);

    // --- bulb string across the front ------------------------------------
    addBulbString(paint, lit,
      -hw + 0.15, solidRoof ? 3.55 : 3.42, hd + (solidRoof ? 0.2 : 0.72),
      hw - 0.15, solidRoof ? 3.55 : 3.42, hd + (solidRoof ? 0.2 : 0.72),
      0.30, 9, P.charcoal, P.warmWhite);

    addShopGreebles(paint, lit, spec, wallH, solidRoof);
  }

  // --- style-specific silhouette -----------------------------------------
  buildRoof(spec, paint, fabric, lit, glow, rng);

  const out: BuiltMesh[] = [];
  const gp = paint.build();
  if (gp) out.push({ geometry: gp, material: matPaint(), cast: true, receive: true });
  const gf = fabric.build();
  if (gf) out.push({ geometry: gf, material: matFabric(), cast: true, receive: true });
  // The atlas mesh now carries the rear and side bodywork as well as the
  // practicals, so it has to take shadow — a lit sign that ignores it is
  // invisible, a rear wall that ignores it looks pasted on. It still never
  // casts: a bulb sphere has no meaningful shadow.
  const gl = lit.build();
  if (gl) out.push({ geometry: gl, material: getAtlasMaterial(spec), cast: false, receive: true });
  const gg = glow.build();
  if (gg) out.push({ geometry: gg, material: matGlow(), cast: false, receive: false });
  return out;
}

const atlasCache = new Map<string, THREE.MeshStandardMaterial>();
function getAtlasMaterial(spec: StallSpec): THREE.MeshStandardMaterial {
  let m = atlasCache.get(spec.id);
  if (!m) {
    m = atlasMaterial(spec);
    atlasCache.set(spec.id, m);
  }
  return m;
}

/** The per-shop crown: the thing that identifies a stall from 40 m away. */
function buildRoof(spec: StallSpec, paint: Part, fabric: Part, lit: Part, glow: Part, rng: Rng): void {
  const W = spec.w;
  const D = spec.d;
  const hw = W / 2;
  const hd = D / 2;
  const body = spec.body;
  const trim = spec.trim;

  switch (spec.roof) {
    // ---- Nebula Noodles: paper-lantern ramen bar -------------------------
    case 'ramen': {
      // Twin upturned eaves over the back block.
      for (const sz of [-1, 1]) {
        paint.add(boxGeo(W - 0.3, 0.14, 1.5), trim, xf(0, 3.72 + sz * 0.12, -hd + 1.3 + sz * 0.75, sz * 0.20));
      }
      paint.add(boxGeo(W - 0.1, 0.18, 0.3), body, xf(0, 3.95, -hd + 1.3));
      for (const sx of [-1, 1]) {
        paint.add(boxGeo(0.3, 0.16, 0.5), spec.accent, xf(sx * (hw - 0.2), 3.86, -hd + 0.55, 0, 0, sx * -0.5));
      }
      // Hanging paper lanterns over the counter.
      for (let i = -1; i <= 1; i++) {
        const lx = i * (W * 0.28);
        paint.add(cylGeo(0.012, 0.012, 0.44, 4), P.charcoal, xf(lx, 2.9, hd - 1.6));
        lit.add(flatUV(sphereGeo(0.30, 10, 8, 0), SW_LANTERN[0], SW_LANTERN[1]), spec.lantern, xf(lx, 2.4, hd - 1.6, 0, 0, 0, 1, 1.25, 1));
        paint.add(cylGeo(0.09, 0.09, 0.06, 8), P.charcoal, xf(lx, 2.78, hd - 1.6));
        paint.add(cylGeo(0.07, 0.07, 0.05, 8), P.charcoal, xf(lx, 2.03, hd - 1.6));
      }
      // Noren curtain strips under the header.
      const strips = 6;
      for (let i = 0; i < strips; i++) {
        const sx = -W * 0.32 + (i * W * 0.64) / (strips - 1);
        fabric.add(
          canopyPanelGeo(sx - 0.16, sx + 0.16, -0.001, 0, 3.02, 2.28, 0, 0),
          i % 2 === 0 ? spec.canopyA : mix(spec.canopyA, 0x000000, 0.3),
          xf(0, 0, hd - 1.45),
          (_x, y) => THREE.MathUtils.clamp((3.02 - y) / 0.8, 0, 1) * 0.7,
        );
      }
      addBunting(paint, fabric, -hw + 0.2, 3.35, hd - 2.6, hw - 0.2, 3.35, hd - 2.6, 0.22, 9, P.charcoal, spec.canopyA, spec.canopyB);
      break;
    }

    // ---- Crater Burger: chrome diner -------------------------------------
    case 'diner': {
      // Barrel-vault roof.
      const vault = new THREE.CylinderGeometry(1.55, 1.55, W - 0.2, 14, 1, false, 0, Math.PI);
      scaleUV(vault, 6, 4);
      paint.add(vault, P.deck, xf(0, 3.3, -hd + 1.9, 0, 0, Math.PI / 2));
      paint.add(torusGeo(1.55, 0.07, 5, 14, Math.PI), P.steel, xf(-hw + 0.1, 3.3, -hd + 1.9, 0, Math.PI / 2));
      paint.add(torusGeo(1.55, 0.07, 5, 14, Math.PI), P.steel, xf(hw - 0.1, 3.3, -hd + 1.9, 0, Math.PI / 2));
      // Ribs at 1.2 m pitch plus a ridge cap and two accent runs. Without these
      // the vault is the largest unbroken white surface in the park and it
      // reads as an untextured cylinder from the midway.
      for (let i = -2; i <= 2; i++) {
        paint.add(torusGeo(1.585, 0.055, 4, 14, Math.PI), P.deckShadow, xf(i * 1.2, 3.3, -hd + 1.9, 0, Math.PI / 2));
        paint.add(torusGeo(1.545, 0.022, 4, 14, Math.PI), P.steel, xf(i * 1.2 + 0.075, 3.3, -hd + 1.9, 0, Math.PI / 2));
      }
      // Ridge cap along the crown.
      paint.add(cylGeo(0.11, 0.11, W - 0.16, 8), P.steel, xf(0, 4.86, -hd + 1.9, 0, 0, Math.PI / 2));
      paint.add(boxGeo(W - 0.16, 0.05, 0.3), P.deckShadow, xf(0, 4.79, -hd + 1.9));
      for (const sx of [-1, 1]) {
        paint.add(sphereGeo(0.13, 8, 6), P.steel, xf(sx * (W / 2 - 0.08), 4.86, -hd + 1.9));
      }
      // Longitudinal speed flashes laid on the shoulders of the vault. `phi` is
      // measured from +Z, so PI/2 is the crown; the strip is rotated about X by
      // PI/2 - phi to sit tangent to the shell.
      for (const sa of [-1, 1]) {
        for (const [off, th, col] of [[0.60, 0.24, spec.accent], [0.76, 0.07, P.custard], [0.86, 0.05, P.steel]] as const) {
          const phi = Math.PI / 2 + sa * off;
          paint.add(boxGeo(W - 0.24, 0.045, th), col,
            xf(0, 3.3 + 1.572 * Math.sin(phi), -hd + 1.9 + 1.572 * Math.cos(phi), Math.PI / 2 - phi));
        }
      }
      // Chrome speed stripes down the flanks.
      for (const sx of [-1, 1]) {
        for (let i = 0; i < 3; i++) {
          paint.add(boxGeo(0.06, 0.12, D - 1.8), i === 1 ? spec.accent : P.steel,
            xf(sx * (hw - 0.32), 1.5 + i * 0.22, -0.1));
        }
      }
      // Fin tails.
      for (const sx of [-1, 1]) {
        paint.add(boxGeo(0.1, 1.0, 1.3), spec.accent, xf(sx * (hw - 0.15), 3.5, -hd + 0.85, -0.45));
        lit.add(flatUV(boxGeo(0.06, 0.16, 1.0, 0), SW_NEON[0], SW_NEON[1]), spec.accent,
          xf(sx * (hw - 0.08), 3.95, -hd + 0.9, -0.45));
      }
      // Neon halo ring behind the sign. It faces the back of the park, where it
      // was the hero object of the street shot with nothing inside it — the
      // disc below is the shop's own mark, filling the ring from both sides.
      lit.add(flatUV(torusGeo(1.05, 0.055, 5, 20, Math.PI * 2, 0), SW_NEON[0], SW_NEON[1]), spec.accent,
        xf(0, 4.25, hd - 2.95));
      paint.add(cylGeo(0.99, 0.99, 0.07, 22), mix(spec.trim, P.charcoal, 0.5), xf(0, 4.25, hd - 2.95, Math.PI / 2));
      lit.add(rectUV(circleGeo(0.95, 28), R_ICON), 0xffffff, xf(0, 4.25, hd - 3.0, 0, Math.PI));
      lit.add(rectUV(circleGeo(0.95, 28), R_ICON), 0xffffff, xf(0, 4.25, hd - 2.90));
      lit.add(flatUV(torusGeo(1.05, 0.02, 4, 20, Math.PI * 2, 0), SW_HOT[0], SW_HOT[1]), 0xffffff,
        xf(0, 4.25, hd - 2.95));
      // Mounting yoke, so the ring is held up by something.
      for (const sx of [-1, 1]) {
        paint.add(boxGeo(0.09, 1.1, 0.09), P.steel, xf(sx * 1.02, 3.72, hd - 2.95, 0, 0, sx * 0.24));
      }
      glow.add(planeGeo(3.4, 3.4), mix(spec.accent, 0x000000, 0.62), xf(0, 4.25, hd - 3.05));
      break;
    }

    // ---- Cryo Cream: fogged igloo ----------------------------------------
    case 'dome': {
      const dome = sphereGeo(2.5, 16, 8, PAINT_D, Math.PI * 2, Math.PI * 0.5);
      paint.add(dome, P.deck, xf(0, 3.1, -hd + 2.2, 0, 0, 0, 1.5, 0.62, 0.95));
      // Frost ribs.
      for (let i = 0; i < 5; i++) {
        const a = -1.15 + i * 0.575;
        paint.add(torusGeo(2.4, 0.055, 4, 12, Math.PI * 0.55), spec.trim,
          xf(0, 3.12, -hd + 2.2, 0, a + Math.PI * 0.5, 0, 1.5, 0.62, 1));
      }
      lit.add(flatUV(torusGeo(1.6, 0.06, 5, 18, Math.PI * 2, 0), SW_COOL[0], SW_COOL[1]), P.cyan,
        xf(0, 3.16, -hd + 2.2, Math.PI / 2, 0, 0, 1.5, 1, 1));
      // Cone finial.
      paint.add(coneGeo(0.42, 1.15, 10), mix(P.custard, P.copper, 0.4), xf(0, 4.35, -hd + 2.2, Math.PI));
      for (const [oy, r, col] of [[5.05, 0.42, 0xffd9ee], [5.4, 0.36, 0xdff6ff], [5.68, 0.28, 0xffffff]] as const) {
        paint.add(sphereGeo(r, 12, 9), col, xf(0, oy, -hd + 2.2));
      }
      lit.add(flatUV(sphereGeo(0.14, 8, 6, 0), SW_HOT[0], SW_HOT[1]), 0xffe9f4, xf(0, 5.9, -hd + 2.2));
      // Chiller vents at the base, breathing cold.
      for (const sx of [-1, 1]) {
        paint.add(boxGeo(0.5, 0.34, 0.22), P.steel, xf(sx * (hw - 1.0), 0.55, hd - 0.35));
        lit.add(flatUV(boxGeo(0.4, 0.05, 0.06, 0), SW_COOL[0], SW_COOL[1]), P.cyan, xf(sx * (hw - 1.0), 0.55, hd - 0.24));
        glow.add(planeGeo(1.8, 1.8), mix(P.cyan, 0x000000, 0.7), xf(sx * (hw - 1.0), 0.06, hd + 0.35, -Math.PI / 2));
      }
      break;
    }

    // ---- Meteor Pretzel: gabled bakery -----------------------------------
    case 'gable': {
      for (const sx of [-1, 1]) {
        paint.add(boxGeo(W * 0.56, 0.16, 3.0), sx > 0 ? spec.canopyA : mix(spec.canopyA, P.copper, 0.4),
          xf(sx * W * 0.24, 3.85, -hd + 1.9, 0, 0, sx * -0.42));
      }
      paint.add(boxGeo(0.26, 0.2, 3.1), trim, xf(0, 4.42, -hd + 1.9));
      // Gable end plate.
      paint.add(boxGeo(W - 0.6, 0.9, 0.14), body, xf(0, 3.75, -hd + 0.42));
      // Chimney with a warm glow.
      paint.add(boxGeo(0.5, 1.3, 0.5), mix(trim, P.deck, 0.2), xf(hw - 1.5, 4.3, -hd + 1.4));
      paint.add(boxGeo(0.64, 0.14, 0.64), P.charcoal, xf(hw - 1.5, 4.98, -hd + 1.4));
      lit.add(flatUV(boxGeo(0.34, 0.06, 0.34, 0), SW_LANTERN[0], SW_LANTERN[1]), spec.lantern, xf(hw - 1.5, 5.03, -hd + 1.4));
      // Giant pretzel finial.
      const px = 0, py = 5.15, pz = -hd + 1.9;
      paint.add(torusGeo(0.34, 0.11, 6, 14), mix(P.copper, P.custard, 0.35), xf(px - 0.3, py, pz));
      paint.add(torusGeo(0.34, 0.11, 6, 14), mix(P.copper, P.custard, 0.35), xf(px + 0.3, py, pz));
      paint.add(torusGeo(0.42, 0.11, 6, 14, Math.PI * 1.2), mix(P.copper, P.custard, 0.35), xf(px, py + 0.42, pz, 0, 0, Math.PI * 0.9));
      paint.add(cylGeo(0.07, 0.07, 0.65, 6), trim, xf(px, py - 0.62, pz));
      break;
    }

    // ---- Ion Fizz: neon soda bar ------------------------------------------
    case 'neonbar': {
      // Backlit bottle wall.
      for (let r = 0; r < 3; r++) {
        for (let i = 0; i < 9; i++) {
          const bx = -W * 0.36 + (i * W * 0.72) / 8;
          const col = i % 3 === 0 ? spec.accent : i % 3 === 1 ? spec.accent2 : P.custard;
          lit.add(flatUV(cylGeo(0.055, 0.075, 0.3, 6, 0), i % 2 ? SW_NEON[0] : SW_COOL[0], i % 2 ? SW_NEON[1] : SW_COOL[1]),
            col, xf(bx, 1.75 + r * 0.66, -hd + 0.62));
        }
      }
      // Neon arch over the counter.
      lit.add(flatUV(torusGeo(W * 0.36, 0.06, 5, 22, Math.PI, 0), SW_NEON[0], SW_NEON[1]), spec.accent,
        xf(0, 2.75, hd - 1.5));
      lit.add(flatUV(torusGeo(W * 0.30, 0.05, 5, 20, Math.PI, 0), SW_COOL[0], SW_COOL[1]), spec.accent2,
        xf(0, 2.75, hd - 1.55));
      glow.add(planeGeo(6.4, 3.4), mix(spec.accent, 0x000000, 0.6), xf(0, 3.4, hd - 1.7));
      // Giant cup finial.
      paint.add(cylGeo(0.62, 0.44, 1.3, 12), spec.accent2, xf(0, 4.6, -hd + 2.0));
      paint.add(torusGeo(0.63, 0.07, 5, 12), P.deck, xf(0, 5.22, -hd + 2.0, Math.PI / 2));
      paint.add(cylGeo(0.09, 0.09, 1.1, 6), spec.accent, xf(0.25, 5.6, -hd + 2.0, 0, 0, -0.26));
      lit.add(flatUV(cylGeo(0.56, 0.42, 0.1, 12, 0), SW_NEON[0], SW_NEON[1]), spec.accent, xf(0, 5.2, -hd + 2.0));
      // Vertical neon strips on the posts.
      for (const sx of [-1, 1]) {
        lit.add(flatUV(boxGeo(0.06, 2.5, 0.06, 0), SW_NEON[0], SW_NEON[1]), spec.accent,
          xf(sx * (hw - 0.2), 1.9, hd - 0.28));
      }
      break;
    }

    // ---- Dark Matter Coffee: brew tanks -----------------------------------
    case 'tank': {
      for (let i = -1; i <= 1; i += 2) {
        const tx = i * 1.5;
        paint.add(cylGeo(0.52, 0.52, 1.5, 12), P.steel, xf(tx, 4.35, -hd + 1.9));
        paint.add(sphereGeo(0.52, 12, 6, PAINT_D, Math.PI * 2, Math.PI * 0.5), P.steel, xf(tx, 5.1, -hd + 1.9));
        paint.add(cylGeo(0.55, 0.55, 0.1, 12), spec.trim, xf(tx, 3.66, -hd + 1.9));
        paint.add(torusGeo(0.53, 0.05, 4, 12), spec.trim, xf(tx, 4.7, -hd + 1.9, Math.PI / 2));
        lit.add(flatUV(boxGeo(0.07, 1.0, 0.05, 0), SW_LANTERN[0], SW_LANTERN[1]), spec.lantern, xf(tx, 4.3, -hd + 1.38));
      }
      // Cross pipes + pressure gauge.
      paint.add(cylGeo(0.1, 0.1, 3.0, 8), spec.trim, xf(0, 5.15, -hd + 1.9, 0, 0, Math.PI / 2));
      paint.add(cylGeo(0.09, 0.09, 1.2, 8), spec.trim, xf(0, 4.5, -hd + 1.9));
      paint.add(cylGeo(0.2, 0.2, 0.1, 10), P.deck, xf(0, 4.0, -hd + 1.35, Math.PI / 2));
      paint.add(boxGeo(W - 0.9, 0.16, 1.9), mix(trim, P.charcoal, 0.4), xf(0, 3.5, -hd + 1.9));
      // Copper serving rail.
      paint.add(cylGeo(0.045, 0.045, W - 1.6, 8), P.copper, xf(0, 1.28, hd - 0.62, 0, 0, Math.PI / 2));
      for (const sx of [-1, 1]) {
        paint.add(cylGeo(0.035, 0.035, 0.26, 6), P.copper, xf(sx * (W / 2 - 0.85), 1.15, hd - 0.62));
      }
      break;
    }

    // ---- Star Bazaar: open market tent -----------------------------------
    case 'market': {
      // A second canopy tier over the back, and hanging stock.
      const panels = 8;
      const cw = (W - 0.4) / panels;
      for (let i = 0; i < panels; i++) {
        const x0 = -hw + 0.2 + i * cw;
        fabric.add(
          canopyPanelGeo(x0, x0 + cw, -hd + 0.4, hd - 2.6, 4.55, 3.95, 0.2, 0.09),
          i % 2 === 0 ? spec.canopyA : spec.canopyB,
          undefined, (_x, _y, z) => THREE.MathUtils.clamp((z + hd - 0.4) / D, 0, 1) * 0.3,
        );
      }
      paint.add(cylGeo(0.06, 0.06, W - 0.3, 8), trim, xf(0, 4.58, -hd + 0.45, 0, 0, Math.PI / 2));
      for (const sx of [-1, 1]) {
        paint.add(cylGeo(0.09, 0.12, 4.6, 8), trim, xf(sx * (hw - 0.35), 2.35, -hd + 0.5));
      }
      // Hanging plush moon-beasts.
      for (let i = 0; i < 5; i++) {
        const px = -W * 0.34 + (i * W * 0.68) / 4;
        const col = [P.magenta, P.custard, P.mint, P.orange, P.cyan][i];
        paint.add(cylGeo(0.012, 0.012, 0.32, 4), P.charcoal, xf(px, 3.6, hd - 2.75));
        paint.add(sphereGeo(0.21, 10, 8), col, xf(px, 3.28, hd - 2.75));
        paint.add(sphereGeo(0.11, 8, 6), col, xf(px - 0.14, 3.44, hd - 2.75));
        paint.add(sphereGeo(0.11, 8, 6), col, xf(px + 0.14, 3.44, hd - 2.75));
      }
      // Display table in front of the counter.
      paint.add(boxGeo(W - 3.0, 0.1, 1.0), P.deck, xf(0, 0.92, hd - 0.15));
      for (const sx of [-1, 1]) {
        paint.add(boxGeo(0.1, 0.9, 0.9), trim, xf(sx * (W / 2 - 1.7), 0.47, hd - 0.15));
      }
      for (let i = 0; i < 4; i++) {
        paint.add(boxGeo(0.34, 0.24, 0.34), [P.mint, P.custard, P.magenta, P.cyan][i],
          xf(-1.6 + i * 1.1, 1.09, hd - 0.15, 0, i * 0.4));
      }
      addBunting(paint, fabric, -hw + 0.3, 4.5, -hd + 0.55, hw - 0.3, 4.5, -hd + 0.55, 0.28, 11, P.charcoal, P.custard, P.magenta);
      break;
    }

    // ---- Astro Hats: display posts ----------------------------------------
    case 'display': {
      paint.add(boxGeo(W - 0.7, 0.9, 1.1), body, xf(0, 3.85, -hd + 1.2));
      paint.add(boxGeo(W - 0.5, 0.14, 1.3), trim, xf(0, 4.35, -hd + 1.2));
      for (let i = -1; i <= 1; i++) {
        const px = i * 2.1;
        paint.add(cylGeo(0.09, 0.14, 1.1, 8), trim, xf(px, 1.6, hd - 2.0));
        paint.add(cylGeo(0.28, 0.22, 0.08, 10), P.charcoal, xf(px, 2.18, hd - 2.0));
        // Helmet on a stand.
        paint.add(sphereGeo(0.3, 12, 9), P.deck, xf(px, 2.44, hd - 2.0));
        lit.add(flatUV(sphereGeo(0.28, 10, 6, 0, Math.PI * 1.1, Math.PI * 0.55), SW_COOL[0], SW_COOL[1]), spec.accent2,
          xf(px, 2.46, hd - 2.0, 0.3, -Math.PI * 0.55));
        paint.add(cylGeo(0.02, 0.02, 0.4, 4), spec.accent, xf(px + 0.16, 2.85, hd - 2.05, 0, 0, -0.3));
        lit.add(flatUV(sphereGeo(0.055, 6, 5, 0), SW_NEON[0], SW_NEON[1]), spec.accent, xf(px + 0.22, 3.03, hd - 2.05));
      }
      // Tall accent pylon.
      paint.add(boxGeo(0.42, 5.2, 0.42), trim, xf(-hw + 0.35, 2.9, -hd + 0.45));
      lit.add(flatUV(boxGeo(0.12, 4.4, 0.12, 0), SW_NEON[0], SW_NEON[1]), spec.accent, xf(-hw + 0.35, 3.0, -hd + 0.21));
      paint.add(coneGeo(0.34, 0.7, 6), spec.accent, xf(-hw + 0.35, 5.85, -hd + 0.45));
      break;
    }

    // ---- Gravity Balloons: floating cluster -------------------------------
    case 'balloon': {
      paint.add(boxGeo(W - 0.8, 0.7, 1.0), body, xf(0, 3.75, -hd + 1.1));
      const cols = [P.magenta, P.custard, P.cyan, P.orange, P.mint, 0xff8fb8, 0xa8f0ff, 0xffe08a, 0xc9a4ff];
      const r2 = new Rng(0x8a11c);
      for (let i = 0; i < 9; i++) {
        const a = (i / 9) * Math.PI * 2 + r2.range(-0.2, 0.2);
        const rad = 0.5 + r2.range(0, 1.35);
        const bx = Math.cos(a) * rad;
        const bz = Math.sin(a) * rad * 0.7 - hd + 2.3;
        const by = 5.0 + r2.range(0, 1.5);
        const br = 0.34 + r2.range(0, 0.14);
        paint.add(sphereGeo(br, 10, 8), cols[i], xf(bx, by, bz, 0, 0, 0, 1, 1.14, 1));
        paint.add(coneGeo(br * 0.28, br * 0.4, 6), cols[i], xf(bx, by - br * 1.18, bz, Math.PI));
        const pts = [
          new THREE.Vector3(bx, by - br * 1.35, bz),
          new THREE.Vector3(bx * 0.5, (by + 3.4) / 2 - 0.4, (bz - hd + 2.3) * 0.5 + 0.6),
          new THREE.Vector3(0, 3.45, -hd + 2.1),
        ];
        paint.add(tubeGeo(pts, 0.012, 10, 3), P.deckShadow);
        lit.add(flatUV(sphereGeo(br * 0.34, 6, 5, 0), SW_BULB[0], SW_BULB[1]), cols[i], xf(bx, by - br * 0.2, bz + br * 0.7));
      }
      paint.add(cylGeo(0.13, 0.17, 0.5, 8), trim, xf(0, 3.6, -hd + 2.1));
      break;
    }

    // ---- Recycler Station: solid facility block ---------------------------
    case 'block': {
      paint.add(boxGeo(W - 0.3, 0.5, D - 0.3), P.deck, xf(0, 3.75, 0));
      paint.add(boxGeo(W + 0.2, 0.16, D + 0.2), trim, xf(0, 4.05, 0));
      // Two door bays with lit thresholds.
      for (const sx of [-1, 1]) {
        const dx = sx * (W * 0.24);
        paint.add(boxGeo(2.0, 2.5, 0.22), mix(body, P.charcoal, 0.45), xf(dx, 1.62, hd - 0.28));
        paint.add(boxGeo(2.3, 0.22, 0.34), trim, xf(dx, 2.98, hd - 0.28));
        paint.add(boxGeo(0.14, 2.5, 0.34), trim, xf(dx - 1.08, 1.62, hd - 0.28));
        paint.add(boxGeo(0.14, 2.5, 0.34), trim, xf(dx + 1.08, 1.62, hd - 0.28));
        lit.add(flatUV(boxGeo(1.9, 0.08, 0.07, 0), SW_COOL[0], SW_COOL[1]), spec.accent, xf(dx, 2.86, hd - 0.12));
        lit.add(flatUV(planeGeo(0.5, 0.5), SW_COOL[0], SW_COOL[1]), spec.accent, xf(dx, 2.2, hd - 0.16));
        glow.add(planeGeo(3.0, 3.0), mix(spec.accent, 0x000000, 0.72), xf(dx, 0.05, hd + 0.6, -Math.PI / 2));
      }
      // Roof scrubber stacks.
      for (let i = -1; i <= 1; i++) {
        paint.add(cylGeo(0.34, 0.38, 1.1, 10), P.steel, xf(i * 2.6, 4.6, -hd + 1.6));
        paint.add(cylGeo(0.44, 0.4, 0.12, 10), trim, xf(i * 2.6, 5.2, -hd + 1.6));
        paint.add(torusGeo(0.36, 0.04, 4, 10), trim, xf(i * 2.6, 4.35, -hd + 1.6, Math.PI / 2));
      }
      break;
    }

    // ---- Med Bay ----------------------------------------------------------
    case 'med': {
      const dome = sphereGeo(2.2, 16, 8, PAINT_D, Math.PI * 2, Math.PI * 0.5);
      paint.add(dome, P.deck, xf(0, 3.55, 0, 0, 0, 0, 1.75, 0.45, 1.7));
      paint.add(boxGeo(W - 0.4, 0.16, D - 0.4), trim, xf(0, 3.5, 0));
      // Cross badge.
      lit.add(flatUV(boxGeo(1.5, 0.42, 0.12, 0), SW_NEON[0], SW_NEON[1]), spec.accent, xf(0, 2.95, hd - 0.18));
      lit.add(flatUV(boxGeo(0.42, 1.5, 0.12, 0), SW_NEON[0], SW_NEON[1]), spec.accent, xf(0, 2.95, hd - 0.18));
      // Beacon.
      paint.add(cylGeo(0.26, 0.3, 0.16, 10), P.charcoal, xf(0, 4.12, 0));
      lit.add(flatUV(sphereGeo(0.26, 10, 6, 0, Math.PI * 2, Math.PI * 0.5), SW_NEON[0], SW_NEON[1]), spec.accent, xf(0, 4.2, 0));
      glow.add(planeGeo(2.6, 2.6), mix(spec.accent, 0x000000, 0.66), xf(0, 4.3, 0.02));
      // Glazed door.
      paint.add(boxGeo(1.7, 2.4, 0.14), mix(P.cyan, P.deck, 0.5), xf(0, 1.6, hd - 0.3));
      paint.add(boxGeo(1.9, 0.16, 0.24), trim, xf(0, 2.86, hd - 0.3));
      for (const sx of [-1, 1]) {
        paint.add(boxGeo(0.14, 2.4, 0.24), trim, xf(sx * 0.93, 1.6, hd - 0.3));
        lit.add(flatUV(boxGeo(0.08, 2.2, 0.07, 0), SW_COOL[0], SW_COOL[1]), spec.accent2, xf(sx * 1.06, 1.6, hd - 0.18));
      }
      glow.add(planeGeo(3.6, 3.6), mix(0xffffff, 0x000000, 0.7), xf(0, 0.05, hd + 0.7, -Math.PI / 2));
      break;
    }

    // ---- Info Kiosk -------------------------------------------------------
    case 'kiosk': {
      // Hexagonal drum instead of a box shell.
      paint.add(cylGeo(2.3, 2.45, 2.7, 6), body, xf(0, 1.7, 0));
      paint.add(cylGeo(2.5, 2.5, 0.16, 6), trim, xf(0, 3.12, 0));
      paint.add(coneGeo(3.1, 1.2, 6), trim, xf(0, 3.75, 0));
      paint.add(cylGeo(0.12, 0.12, 0.9, 6), P.steel, xf(0, 4.6, 0));
      lit.add(flatUV(sphereGeo(0.24, 10, 8, 0), SW_COOL[0], SW_COOL[1]), spec.accent, xf(0, 5.1, 0));
      glow.add(planeGeo(2.6, 2.6), mix(spec.accent, 0x000000, 0.66), xf(0, 5.1, 0.02));
      // Holo info panels on three faces.
      for (let i = 0; i < 3; i++) {
        const a = (i - 1) * (Math.PI / 3);
        const px = Math.sin(a) * 2.36;
        const pz = Math.cos(a) * 2.36;
        lit.add(rectUV(planeGeo(1.5, 1.0), R_MENU), 0xffffff, xf(px, 2.15, pz, 0, a));
        paint.add(boxGeo(1.7, 1.16, 0.09), trim, xf(px * 0.98, 2.15, pz * 0.98, 0, a));
      }
      // The drum has no back to hide behind: the three rear faces carry the
      // info mark and the wordmark strip so the kiosk reads from every angle.
      for (let i = 0; i < 3; i++) {
        const a = Math.PI + (i - 1) * (Math.PI / 3);
        const px = Math.sin(a) * 2.34;
        const pz = Math.cos(a) * 2.34;
        addIconRoundel(paint, lit, glow, spec, px, 2.32, pz, a, 0.5, false);
        lit.add(rectUV(planeGeo(1.9, 0.62), R_REAR), 0xffffff, xf(px * 1.006, 1.24, pz * 1.006, 0, a));
      }
      // Direction signpost.
      paint.add(cylGeo(0.1, 0.13, 4.4, 8), trim, xf(-hw + 1.0, 2.2, hd - 1.0));
      for (let i = 0; i < 3; i++) {
        const s = i % 2 === 0 ? 1 : -1;
        paint.add(boxGeo(1.5, 0.34, 0.08), [spec.accent, P.custard, spec.accent2][i],
          xf(-hw + 1.0 + s * 0.72, 2.9 + i * 0.5, hd - 1.0, 0, s * 0.4));
      }
      glow.add(planeGeo(6.0, 6.0), mix(spec.accent, 0x000000, 0.78), xf(0, 0.05, 0, -Math.PI / 2));
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// Scenery templates
//
// Each returns merged parts in a fixed order — solid, emissive, glow — so the
// entity renderer can build one InstancedMesh per part and hold every lamp in
// the park in three draw calls.
// ---------------------------------------------------------------------------

function finish(...pairs: [Part, THREE.Material][]): InstancedPart[] {
  const out: InstancedPart[] = [];
  for (const [p, m] of pairs) {
    if (p.empty) continue;
    const g = p.build();
    if (g) out.push({ geometry: g, material: m });
  }
  return out;
}

/** Soft additive pool on the ground under a practical light. */
function glowPool(part: Part, x: number, z: number, size: number, hex: number, y = 0.05): void {
  part.add(planeGeo(size, size), hex, xf(x, y, z, -Math.PI / 2));
}

/** Beacon Lamp — 4.2 m, warm globe, pool of light on the walkway. */
function sceLamp(): InstancedPart[] {
  const solid = new Part();
  const lit = new Part();
  const glow = new Part();

  solid.add(cylGeo(0.30, 0.40, 0.20, 10), P.charcoal, xf(0, 0.10, 0));
  solid.add(cylGeo(0.22, 0.30, 0.12, 10), P.darkSteel, xf(0, 0.25, 0));
  solid.add(torusGeo(0.24, 0.035, 4, 10), P.steel, xf(0, 0.32, 0, Math.PI / 2));
  solid.add(cylGeo(0.072, 0.105, 3.15, 8), P.charcoal, xf(0, 1.88, 0));
  // Fluting so the post is not a bare tube.
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2;
    solid.add(boxGeo(0.022, 2.7, 0.022), P.darkSteel, xf(Math.cos(a) * 0.085, 1.85, Math.sin(a) * 0.085, 0, -a));
  }
  solid.add(torusGeo(0.115, 0.03, 4, 8), P.steel, xf(0, 0.62, 0, Math.PI / 2));
  solid.add(torusGeo(0.10, 0.028, 4, 8), P.steel, xf(0, 3.30, 0, Math.PI / 2));
  // Lantern cage + hood.
  solid.add(cylGeo(0.30, 0.14, 0.10, 8), P.darkSteel, xf(0, 3.40, 0));
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + 0.4;
    solid.add(boxGeo(0.028, 0.5, 0.028), P.charcoal, xf(Math.cos(a) * 0.235, 3.66, Math.sin(a) * 0.235));
  }
  solid.add(coneGeo(0.40, 0.34, 8), P.charcoal, xf(0, 4.05, 0));
  solid.add(torusGeo(0.38, 0.035, 4, 8), P.steel, xf(0, 3.92, 0, Math.PI / 2));
  solid.add(sphereGeo(0.075, 6, 5), P.steel, xf(0, 4.26, 0));

  lit.add(sphereGeo(0.24, 10, 8, 0), P.warmWhite, xf(0, 3.66, 0, 0, 0, 0, 1, 1.15, 1));
  lit.add(torusGeo(0.20, 0.028, 4, 10, Math.PI * 2, 0), P.custard, xf(0, 3.40, 0, Math.PI / 2));

  // Halo around the globe (two crossed quads) + the pool it throws down.
  glow.add(planeGeo(1.7, 1.7), mix(P.custard, 0x000000, 0.5), xf(0, 3.66, 0));
  glow.add(planeGeo(1.7, 1.7), mix(P.custard, 0x000000, 0.5), xf(0, 3.66, 0, 0, Math.PI / 2));
  glowPool(glow, 0, 0, 5.6, mix(P.custard, 0x000000, 0.66), 0.06);
  return finish([solid, matPaint()], [lit, matEmissive()], [glow, matGlow()]);
}

/** Observation Bench — seat at 0.45 m, slatted, cast side frames. */
function sceBench(): InstancedPart[] {
  const solid = new Part();
  const lit = new Part();
  const seat = 0.45;

  for (const sx of [-1, 1]) {
    const x = sx * 0.72;
    solid.add(boxGeo(0.085, seat, 0.10), P.darkSteel, xf(x, seat / 2, 0.24));
    solid.add(boxGeo(0.085, seat, 0.10), P.darkSteel, xf(x, seat / 2, -0.22));
    solid.add(boxGeo(0.10, 0.07, 0.62), P.darkSteel, xf(x, 0.04, 0.01));
    solid.add(boxGeo(0.10, 0.09, 0.62), P.charcoal, xf(x, seat - 0.02, 0.01));
    // Back stanchion, raked.
    solid.add(boxGeo(0.09, 0.52, 0.09), P.darkSteel, xf(x, 0.68, -0.30, -0.17));
    // Armrest.
    solid.add(boxGeo(0.09, 0.06, 0.46), P.orange, xf(x, 0.70, 0.02));
    solid.add(cylGeo(0.045, 0.045, 0.24, 6), P.darkSteel, xf(x, 0.58, 0.24));
  }
  // Seat slats.
  for (let i = 0; i < 4; i++) {
    solid.add(boxGeo(1.62, 0.045, 0.125), i % 2 === 0 ? P.orange : mix(P.orange, P.deck, 0.22),
      xf(0, seat, -0.24 + i * 0.165));
  }
  // Back slats.
  for (let i = 0; i < 3; i++) {
    solid.add(boxGeo(1.62, 0.045, 0.11), i % 2 === 0 ? P.orange : mix(P.orange, P.deck, 0.22),
      xf(0, 0.60 + i * 0.15, -0.29 - i * 0.026, -0.17));
  }
  // Bolt heads.
  for (const sx of [-1, 1]) {
    for (let i = 0; i < 3; i++) {
      solid.add(cylGeo(0.022, 0.022, 0.02, 6), P.steel, xf(sx * 0.72, seat + 0.025, -0.2 + i * 0.2, Math.PI / 2));
    }
  }
  lit.add(boxGeo(1.4, 0.03, 0.05, 0), mix(P.mint, 0x000000, 0.45), xf(0, 0.40, 0.20));
  return finish([solid, matPaint()], [lit, matEmissive()]);
}

/** Recycler Bin — 1.1 m, hooded, mint indicator ring. */
function sceBin(): InstancedPart[] {
  const solid = new Part();
  const lit = new Part();
  solid.add(cylGeo(0.17, 0.21, 0.10, 10), P.charcoal, xf(0, 0.05, 0));
  solid.add(cylGeo(0.30, 0.25, 0.76, 12), P.mint, xf(0, 0.48, 0));
  solid.add(torusGeo(0.305, 0.035, 4, 12), P.darkSteel, xf(0, 0.30, 0, Math.PI / 2));
  solid.add(torusGeo(0.305, 0.04, 4, 12), P.darkSteel, xf(0, 0.84, 0, Math.PI / 2));
  solid.add(cylGeo(0.24, 0.31, 0.13, 12), P.charcoal, xf(0, 0.93, 0));
  solid.add(sphereGeo(0.24, 12, 5, PAINT_D, Math.PI * 2, Math.PI * 0.5), P.charcoal, xf(0, 0.99, 0, 0, 0, 0, 1, 0.5, 1));
  // Chute mouth.
  solid.add(boxGeo(0.30, 0.17, 0.07), 0x0d0d16, xf(0, 0.88, 0.27));
  solid.add(boxGeo(0.36, 0.05, 0.05), P.deck, xf(0, 0.98, 0.27));
  // Vertical ribs.
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    solid.add(boxGeo(0.03, 0.66, 0.03), mix(P.mint, 0x000000, 0.4), xf(Math.cos(a) * 0.275, 0.5, Math.sin(a) * 0.275, 0, -a));
  }
  lit.add(torusGeo(0.28, 0.022, 4, 12, Math.PI * 2, 0), P.mint, xf(0, 0.66, 0, Math.PI / 2));
  return finish([solid, matPaint()], [lit, matEmissive()]);
}

/** Xenoflora Planter — 2.1 m, sealed pot of bioluminescent fronds. */
function scePlanter(): InstancedPart[] {
  const solid = new Part();
  const lit = new Part();
  const glow = new Part();
  solid.add(cylGeo(0.60, 0.50, 0.58, 6), P.violet, xf(0, 0.29, 0, 0, 0.52));
  solid.add(cylGeo(0.66, 0.62, 0.10, 6), P.deck, xf(0, 0.61, 0, 0, 0.52));
  solid.add(cylGeo(0.54, 0.60, 0.08, 6), P.charcoal, xf(0, 0.04, 0, 0, 0.52));
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2 + 0.52;
    solid.add(boxGeo(0.05, 0.55, 0.05), P.deck, xf(Math.cos(a) * 0.53, 0.30, Math.sin(a) * 0.53, 0, -a));
  }
  solid.add(cylGeo(0.50, 0.50, 0.06, 8), 0x241d33, xf(0, 0.64, 0));

  const r = new Rng(0x51a17e);
  for (let f = 0; f < 9; f++) {
    const a = (f / 9) * Math.PI * 2 + r.range(-0.25, 0.25);
    const lean = r.range(0.24, 0.62);
    const len = r.range(0.42, 0.60);
    const dx = Math.cos(a);
    const dz = Math.sin(a);
    let x = dx * 0.12;
    let z = dz * 0.12;
    let y = 0.66;
    let tilt = 0.06;
    const cols = [0x1f6b57, 0x2f9c72, P.mint];
    for (let s = 0; s < 3; s++) {
      const seg = len * (1 - s * 0.14);
      const rTop = 0.055 - s * 0.016;
      const rBot = 0.075 - s * 0.016;
      x += Math.sin(tilt) * dx * seg * 0.5;
      z += Math.sin(tilt) * dz * seg * 0.5;
      const yc = y + Math.cos(tilt) * seg * 0.5;
      solid.add(cylGeo(rTop, rBot, seg, 5), cols[s], xf(x, yc, z, dz * tilt, 0, -dx * tilt));
      x += Math.sin(tilt) * dx * seg * 0.5;
      z += Math.sin(tilt) * dz * seg * 0.5;
      y = yc + Math.cos(tilt) * seg * 0.5;
      tilt += lean * 0.5;
    }
    lit.add(sphereGeo(0.075, 7, 6, 0), P.mint, xf(x, y + 0.03, z));
    lit.add(sphereGeo(0.05, 6, 5, 0), 0x9dfff0, xf(x + dx * 0.12, y - 0.09, z + dz * 0.12));
  }
  lit.add(torusGeo(0.52, 0.02, 4, 12, Math.PI * 2, 0), mix(P.mint, 0x000000, 0.5), xf(0, 0.66, 0, Math.PI / 2));
  glowPool(glow, 0, 0, 3.0, mix(P.mint, 0x000000, 0.84), 0.06);
  return finish([solid, matPaint()], [lit, matEmissive()], [glow, matGlow()]);
}

/** Glass Tree — 7.5 m grown crystal. */
function sceGlassTree(): InstancedPart[] {
  const cryst = new Part();
  const lit = new Part();
  const glow = new Part();
  const r = new Rng(0x61a55e);

  cryst.add(cylGeo(0.42, 0.72, 1.9, 6), 0x8fe4ff, xf(0, 0.95, 0, 0, 0.3));
  cryst.add(cylGeo(0.30, 0.44, 1.8, 6), 0xa8ecff, xf(0.06, 2.75, 0.03, 0.02, 0.9, 0.03));
  cryst.add(cylGeo(0.18, 0.32, 1.5, 6), 0xc4f2ff, xf(0.12, 4.4, 0.05, 0.02, 1.5, 0.04));
  for (let i = 0; i < 5; i++) {
    cryst.add(torusGeo(0.4 - i * 0.05, 0.05, 4, 8), 0x6fd2ff, xf(0.02 * i, 0.7 + i * 0.9, 0.02 * i, Math.PI / 2));
  }
  // Branch shards fanning out of the crown.
  for (let i = 0; i < 9; i++) {
    const a = (i / 9) * Math.PI * 2 + r.range(-0.2, 0.2);
    const lift = r.range(0.5, 1.15);
    const len = r.range(1.3, 2.2);
    const rad = r.range(0.9, 1.6);
    const x = Math.cos(a) * rad * 0.55;
    const z = Math.sin(a) * rad * 0.55;
    const y = 5.0 + lift;
    cryst.add(coneGeo(r.range(0.11, 0.2), len, 5), i % 2 ? 0xbdf0ff : 0x7fdcff,
      xf(x, y, z, Math.sin(a) * 0.55, 0, -Math.cos(a) * 0.55));
    lit.add(sphereGeo(0.07, 6, 5, 0), P.cyan, xf(x, y - len * 0.4, z));
  }
  cryst.add(coneGeo(0.24, 1.4, 6), 0xdaf8ff, xf(0.12, 6.7, 0.05));
  lit.add(sphereGeo(0.14, 8, 6, 0), 0xd8f8ff, xf(0.12, 7.3, 0.05));
  glowPool(glow, 0, 0, 6.0, mix(P.cyan, 0x000000, 0.85), 0.06);
  return finish([cryst, matCrystal()], [lit, matEmissive()], [glow, matGlow()]);
}

/**
 * One crystal shard: a tapered hexagonal prism capped with a six-sided
 * pyramid, because a real crystal terminates in a point and a flat-topped
 * cylinder is what made these read as traffic cones.
 */
function addShard(
  part: Part, x: number, z: number, h: number, rad: number,
  leanX: number, leanZ: number, yaw: number, tint: number,
): void {
  const capH = Math.min(h * 0.34, rad * 2.8);
  const bodyH = h - capH;
  const rTop = rad * 0.52;
  // One matrix for the whole shard, pivoting at the base, so the lean carries
  // the cap and the facet with it instead of shearing them off the axis.
  const m = xf(x, 0, z, leanZ, yaw, -leanX).clone();
  const body = cylGeo(rTop, rad, bodyH, 6);
  body.translate(0, bodyH / 2, 0);
  part.add(body, tint, m);
  const cap = coneGeo(rTop * 1.04, capH, 6);
  cap.translate(0, bodyH + capH / 2 - 0.02, 0);
  part.add(cap, mix(tint, 0xffffff, 0.25), m);
  // Cleavage facet — a thin bright sliver up one face.
  const facet = boxGeo(rad * 0.30, bodyH * 0.70, rad * 0.07);
  facet.translate(rad * 0.78, bodyH * 0.44, 0);
  part.add(facet, mix(tint, 0xffffff, 0.45), m);
}

/** The lit collar where a shard erupts from the regolith. */
function addShardCollar(part: Part, x: number, z: number, rad: number, yaw: number): void {
  part.add(cylGeo(rad * 1.12, rad * 1.26, 0.10, 6, 0), mix(P.cyan, 0x000000, 0.25), xf(x, 0.05, z, 0, yaw));
}

type ShardSpec = [x: number, z: number, h: number, rad: number, lean: number];

/**
 * Crystal Cluster layouts. Three genuinely different silhouettes so the seed
 * park is not one prop repeated: a tall spire, a low fan and a leaning twin.
 * Heights are 6.5 / 3.2 / 4.8 m against a 1.7 m guest.
 */
const CRYSTAL_LAYOUTS: readonly { shards: readonly ShardSpec[]; rubble: number; pool: number; seed: number }[] = [
  {
    // 0 — tall three-spike spire, tight footprint, reads as a landmark.
    seed: 0x0c3157, rubble: 5, pool: 6.4,
    shards: [
      [0, 0, 6.5, 0.50, 0.05], [0.66, 0.38, 4.4, 0.34, 0.20], [-0.58, 0.46, 3.3, 0.30, 0.24],
      [0.22, -0.72, 2.1, 0.22, 0.30], [-0.62, -0.52, 1.5, 0.18, 0.34],
    ],
  },
  {
    // 1 — low nine-shard fan, wide and splayed, fills a plaza edge.
    seed: 0x51e7a3, rubble: 7, pool: 8.2,
    shards: [
      [0, 0.15, 3.2, 0.36, 0.10], [0.95, 0.05, 2.6, 0.30, 0.34], [-0.90, 0.22, 2.8, 0.31, 0.36],
      [1.72, -0.35, 1.9, 0.24, 0.46], [-1.68, -0.28, 2.0, 0.25, 0.48], [0.52, -1.05, 1.5, 0.20, 0.42],
      [-0.55, -1.12, 1.3, 0.19, 0.44], [2.25, 0.55, 1.1, 0.16, 0.52], [-2.15, 0.62, 1.2, 0.17, 0.54],
    ],
  },
  {
    // 2 — leaning twin, an A-frame silhouette with a shared base.
    seed: 0x9b2d41, rubble: 6, pool: 7.0,
    shards: [
      [-0.52, 0.10, 4.8, 0.44, 0.30], [0.62, -0.12, 3.9, 0.38, -0.34], [0.05, 0.92, 2.2, 0.24, 0.22],
      [-1.35, -0.62, 1.6, 0.20, 0.38], [1.28, 0.70, 1.4, 0.19, 0.36],
    ],
  },
] as const;

function addCrystalLayout(cryst: Part, lit: Part, glow: Part, index: number): void {
  const L = CRYSTAL_LAYOUTS[index];
  const r = new Rng(L.seed);
  for (const [x, z, h, rad, lean] of L.shards) {
    const a = Math.atan2(z, x) + r.range(-0.4, 0.4);
    const tint = mix(0x4fd6ff, 0xd8f6ff, r.next() * 0.6);
    addShard(cryst, x, z, h, rad, Math.cos(a) * lean, Math.sin(a) * lean, r.range(0, 1.05), tint);
    addShardCollar(lit, x, z, rad, r.range(0, 1.05));
  }
  // Base rubble — chips half-buried around the foot.
  const spread = 1.2 + L.pool * 0.16;
  for (let i = 0; i < L.rubble; i++) {
    const a = (i / L.rubble) * Math.PI * 2 + r.range(-0.35, 0.35);
    const rad = spread * r.range(0.6, 1.0);
    cryst.add(coneGeo(r.range(0.11, 0.19), r.range(0.32, 0.6), 5), 0x63d8ff,
      xf(Math.cos(a) * rad, 0.2, Math.sin(a) * rad, Math.sin(a) * 0.45, r.range(0, 1.2), -Math.cos(a) * 0.45));
  }
  glowPool(glow, 0, 0, L.pool, mix(P.cyan, 0x000000, 0.80), 0.06);
}

/**
 * Crystal Cluster — the signature prop of Luna Prime. The default id carries
 * all three layouts and lets the vertex shader pick per placement; the
 * `-spire` / `-fan` / `-twin` ids each carry one, for authored placement.
 */
function sceCrystalMixed(): InstancedPart[] {
  const cryst = new Part();
  const lit = new Part();
  const glow = new Part();
  for (let v = 0; v < CRYSTAL_LAYOUTS.length; v++) {
    cryst.setVariant(v);
    lit.setVariant(v);
    glow.setVariant(v);
    addCrystalLayout(cryst, lit, glow, v);
  }
  return finish([cryst, matCrystalVaried()], [lit, matCrystalLit()], [glow, matCrystalGlow()]);
}

function sceCrystalOne(index: number): () => InstancedPart[] {
  return () => {
    const cryst = new Part().setVariant(-1);
    const lit = new Part().setVariant(-1);
    const glow = new Part().setVariant(-1);
    addCrystalLayout(cryst, lit, glow, index);
    return finish([cryst, matCrystalVaried()], [lit, matCrystalLit()], [glow, matCrystalGlow()]);
  };
}

/** Coolant Fountain — 3.4 m, luminous coolant arcing in low gravity. */
function sceFountain(): InstancedPart[] {
  const solid = new Part();
  const lit = new Part();
  const glow = new Part();

  solid.add(latheGeo([
    [2.70, 0], [2.72, 0.42], [2.58, 0.60], [2.40, 0.52], [2.38, 0.14], [1.0, 0.12], [0, 0.10],
  ], 26), P.deck, xf(0, 0, 0));
  solid.add(torusGeo(2.55, 0.13, 6, 26), P.deckShadow, xf(0, 0.60, 0, Math.PI / 2));
  // Panelled skirt.
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2;
    solid.add(boxGeo(0.7, 0.34, 0.06), P.violet, xf(Math.cos(a) * 2.72, 0.28, Math.sin(a) * 2.72, 0, -a + Math.PI / 2));
  }
  solid.add(latheGeo([
    [0.95, 0.12], [0.80, 0.32], [0.52, 0.60], [0.44, 1.15], [0.66, 1.30], [0.34, 1.46], [0.26, 1.80],
  ], 16), P.deck, xf(0, 0, 0));
  solid.add(latheGeo([
    [0.05, 1.80], [1.05, 1.94], [1.10, 2.14], [0.90, 2.08], [0.14, 1.94],
  ], 18), P.deck, xf(0, 0, 0));
  solid.add(torusGeo(1.06, 0.07, 5, 18), P.deckShadow, xf(0, 2.08, 0, Math.PI / 2));
  solid.add(sphereGeo(0.24, 10, 8), P.deck, xf(0, 2.32, 0));
  solid.add(coneGeo(0.16, 0.9, 8), P.deckShadow, xf(0, 2.90, 0));

  // Coolant surfaces.
  lit.add(cylGeo(2.32, 2.32, 0.03, 26, 0), mix(P.cyan, 0x000000, 0.55), xf(0, 0.44, 0));
  lit.add(cylGeo(0.98, 0.98, 0.03, 18, 0), mix(0x9ff0ff, 0x000000, 0.35), xf(0, 2.02, 0));
  // Arcs of coolant thrown clear of the upper bowl.
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    const dx = Math.cos(a);
    const dz = Math.sin(a);
    const pts: THREE.Vector3[] = [];
    for (let s = 0; s <= 6; s++) {
      const t = s / 6;
      const rad = 0.9 + t * 1.3;
      pts.push(new THREE.Vector3(dx * rad, 2.18 + Math.sin(t * Math.PI * 0.9) * 0.62 - t * t * 1.5, dz * rad));
    }
    lit.add(tubeGeo(pts, 0.045, 10, 5, 0), mix(0xbdf4ff, 0x000000, 0.15));
  }
  lit.add(torusGeo(2.44, 0.03, 4, 26, Math.PI * 2, 0), mix(P.cyan, 0x000000, 0.4), xf(0, 0.53, 0, Math.PI / 2));
  glowPool(glow, 0, 0, 9.5, mix(P.cyan, 0x000000, 0.68), 0.07);
  return finish([solid, matPaint()], [lit, matEmissive()], [glow, matGlow()]);
}

/** Neon Arch — 6.5 m apex, 3.5 m+ clearance, frames a walkway. */
function sceArch(): InstancedPart[] {
  const solid = new Part();
  const lit = new Part();
  const glow = new Part();
  const R = 4.3;
  const legY = 2.2;

  for (const sx of [-1, 1]) {
    const x = sx * R;
    solid.add(boxGeo(1.3, 0.30, 1.3), P.charcoal, xf(x, 0.15, 0));
    solid.add(boxGeo(1.0, 0.14, 1.0), P.deckShadow, xf(x, 0.36, 0));
    solid.add(cylGeo(0.26, 0.36, legY - 0.4, 10), P.deck, xf(x, 0.43 + (legY - 0.4) / 2, 0));
    solid.add(torusGeo(0.30, 0.05, 4, 10), P.orange, xf(x, 1.15, 0, Math.PI / 2));
    solid.add(torusGeo(0.28, 0.05, 4, 10), P.orange, xf(x, legY + 0.02, 0, Math.PI / 2));
    // Leg lantern.
    solid.add(boxGeo(0.3, 0.44, 0.3), P.charcoal, xf(x, 1.75, 0.42));
    lit.add(boxGeo(0.22, 0.32, 0.22, 0), P.custard, xf(x, 1.75, 0.42));
    glowPool(glow, x, 0, 3.8, mix(P.custard, 0x000000, 0.70), 0.06);
  }
  // Structural arch + neon inside it.
  solid.add(torusGeo(R, 0.28, 8, 30, Math.PI), P.deck, xf(0, legY, 0));
  solid.add(torusGeo(R + 0.28, 0.06, 4, 30, Math.PI), P.deckShadow, xf(0, legY, 0));
  solid.add(torusGeo(R - 0.28, 0.06, 4, 30, Math.PI), P.deckShadow, xf(0, legY, 0));
  lit.add(torusGeo(R - 0.08, 0.055, 5, 30, Math.PI, 0), P.magenta, xf(0, legY, 0.30));
  lit.add(torusGeo(R - 0.08, 0.055, 5, 30, Math.PI, 0), P.cyan, xf(0, legY, -0.30));
  lit.add(torusGeo(R - 0.42, 0.045, 5, 26, Math.PI, 0), P.orange, xf(0, legY, 0));
  // Bulbs marching over the extrados.
  for (let i = 0; i <= 16; i++) {
    const a = (i / 16) * Math.PI;
    const x = Math.cos(a) * (R + 0.34);
    const y = legY + Math.sin(a) * (R + 0.34);
    lit.add(sphereGeo(0.075, 6, 5, 0), P.warmWhite, xf(x, y, 0));
    solid.add(cylGeo(0.03, 0.035, 0.08, 5), P.charcoal, xf(Math.cos(a) * (R + 0.28), legY + Math.sin(a) * (R + 0.28), 0, 0, 0, a - Math.PI / 2));
  }
  // Crest plate at the apex.
  solid.add(boxGeo(2.4, 0.62, 0.16), P.charcoal, xf(0, legY + R - 0.42, 0));
  lit.add(boxGeo(2.0, 0.10, 0.06, 0), P.mint, xf(0, legY + R - 0.28, 0.09));
  lit.add(boxGeo(1.5, 0.10, 0.06, 0), P.custard, xf(0, legY + R - 0.56, 0.09));
  glow.add(planeGeo(11.0, 6.0), mix(P.magenta, 0x000000, 0.80), xf(0, legY + 1.8, 0.34));
  return finish([solid, matPaint()], [lit, matEmissive()], [glow, matGlow()]);
}

/** Banner Pole — 6 m, pennant flutters in the fabric shader. */
function sceBanner(): InstancedPart[] {
  const solid = new Part();
  const flag = new Part(true, 0.0);
  const lit = new Part();

  solid.add(boxGeo(0.56, 0.20, 0.56), P.charcoal, xf(0, 0.10, 0));
  solid.add(cylGeo(0.22, 0.30, 0.16, 10), P.darkSteel, xf(0, 0.26, 0));
  solid.add(cylGeo(0.055, 0.09, 5.4, 8), P.deck, xf(0, 3.02, 0));
  solid.add(torusGeo(0.09, 0.025, 4, 8), P.orange, xf(0, 1.2, 0, Math.PI / 2));
  solid.add(torusGeo(0.075, 0.025, 4, 8), P.orange, xf(0, 4.6, 0, Math.PI / 2));
  solid.add(sphereGeo(0.115, 10, 8), P.custard, xf(0, 5.78, 0));
  solid.add(coneGeo(0.075, 0.20, 6), P.custard, xf(0, 5.95, 0));
  solid.add(cylGeo(0.025, 0.025, 0.9, 5), P.deck, xf(0.42, 5.35, 0, 0, 0, Math.PI / 2));
  lit.add(sphereGeo(0.055, 6, 5, 0), P.custard, xf(0, 6.06, 0));

  flag.add(flagGeo(1.55, 1.15, 0.72), P.magenta, xf(0.06, 5.32, 0), (x) => THREE.MathUtils.clamp(x / 1.6, 0, 1));
  flag.add(flagGeo(1.45, 0.34, 0.22), P.custard, xf(0.06, 4.12, 0.01), (x) => THREE.MathUtils.clamp(x / 1.5, 0, 1) * 0.8);
  return finish([solid, matPaint()], [flag, matFabric()], [lit, matEmissive()]);
}

/** Founder Statue — 5.8 m including plinth, bronze, pointing at the sky. */
function sceStatue(): InstancedPart[] {
  const solid = new Part();
  const lit = new Part();
  const glow = new Part();
  const bronze = P.bronze;
  const dark = mix(P.bronze, P.charcoal, 0.45);

  solid.add(boxGeo(2.5, 0.32, 2.5), P.deckShadow, xf(0, 0.16, 0));
  solid.add(boxGeo(2.1, 0.10, 2.1), P.deck, xf(0, 0.37, 0));
  solid.add(boxGeo(1.9, 0.86, 1.9), P.deck, xf(0, 0.85, 0));
  solid.add(boxGeo(2.1, 0.12, 2.1), P.deckShadow, xf(0, 1.34, 0));
  solid.add(boxGeo(1.7, 0.10, 1.7), P.deck, xf(0, 1.44, 0));
  solid.add(boxGeo(1.0, 0.44, 0.07), dark, xf(0, 0.92, 0.96));
  lit.add(boxGeo(0.86, 0.30, 0.03, 0), mix(P.mint, 0x000000, 0.35), xf(0, 0.92, 1.0));

  const base = 1.49;
  // Legs and boots.
  for (const sx of [-1, 1]) {
    solid.add(boxGeo(0.34, 0.20, 0.56), dark, xf(sx * 0.26, base + 0.10, 0.06));
    solid.add(cylGeo(0.16, 0.20, 1.0, 8), bronze, xf(sx * 0.26, base + 0.68, 0, sx * 0.04));
    solid.add(torusGeo(0.17, 0.04, 4, 8), dark, xf(sx * 0.26, base + 1.16, 0, Math.PI / 2));
  }
  solid.add(boxGeo(0.78, 0.36, 0.48), bronze, xf(0, base + 1.36, 0));
  solid.add(cylGeo(0.44, 0.38, 1.05, 10), bronze, xf(0, base + 2.02, 0));
  solid.add(boxGeo(0.72, 0.5, 0.44), bronze, xf(0, base + 2.28, 0.04));
  solid.add(boxGeo(0.62, 0.82, 0.34), dark, xf(0, base + 2.10, -0.38));
  solid.add(cylGeo(0.09, 0.09, 0.5, 6), P.steel, xf(-0.18, base + 2.66, -0.44));
  solid.add(cylGeo(0.09, 0.09, 0.5, 6), P.steel, xf(0.18, base + 2.66, -0.44));
  // Arms — one down, one thrown up.
  solid.add(sphereGeo(0.22, 10, 8), bronze, xf(-0.5, base + 2.5, 0));
  solid.add(cylGeo(0.12, 0.16, 1.0, 7), bronze, xf(-0.62, base + 2.02, 0.06, 0, 0, 0.16));
  solid.add(sphereGeo(0.13, 8, 6), dark, xf(-0.70, base + 1.5, 0.10));
  solid.add(sphereGeo(0.22, 10, 8), bronze, xf(0.5, base + 2.5, 0));
  solid.add(cylGeo(0.13, 0.16, 0.95, 7), bronze, xf(0.70, base + 2.86, -0.04, 0, 0, -0.25));
  solid.add(cylGeo(0.10, 0.13, 0.9, 7), bronze, xf(0.80, base + 3.72, -0.02, 0, 0, -0.06));
  solid.add(sphereGeo(0.135, 8, 6), dark, xf(0.82, base + 4.22, -0.02));
  solid.add(cylGeo(0.04, 0.05, 0.24, 5), dark, xf(0.82, base + 4.4, -0.02));
  // Head + helmet.
  solid.add(cylGeo(0.14, 0.16, 0.16, 8), dark, xf(0, base + 2.62, 0));
  solid.add(sphereGeo(0.31, 12, 10), P.deck, xf(0, base + 2.90, 0));
  lit.add(sphereGeo(0.285, 10, 6, 0, Math.PI * 1.05, Math.PI * 0.62), mix(P.cyan, 0x000000, 0.42),
    xf(0, base + 2.90, 0, 0.2, -Math.PI * 0.52));
  solid.add(torusGeo(0.31, 0.035, 4, 12), dark, xf(0, base + 2.78, 0, Math.PI / 2));
  solid.add(cylGeo(0.02, 0.025, 0.4, 5), P.steel, xf(0.2, base + 3.28, -0.08, 0, 0, -0.28));
  lit.add(sphereGeo(0.045, 6, 5, 0), P.red, xf(0.27, base + 3.45, -0.10));
  glowPool(glow, 0, 0, 5.0, mix(P.custard, 0x000000, 0.88), 0.06);
  return finish([solid, matPaint()], [lit, matEmissive()], [glow, matGlow()]);
}

/** Holo Projector — 8 m, throws a rotating planet over the plaza. */
function sceHolo(): InstancedPart[] {
  const solid = new Part();
  const lit = new Part();
  const glow = new Part();
  solid.add(cylGeo(1.15, 1.35, 0.32, 12), P.charcoal, xf(0, 0.16, 0));
  solid.add(cylGeo(1.0, 1.1, 0.12, 12), P.deckShadow, xf(0, 0.37, 0));
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2 + 0.5;
    solid.add(boxGeo(0.24, 1.5, 0.4), P.deck, xf(Math.cos(a) * 0.82, 1.0, Math.sin(a) * 0.82, 0, -a, Math.cos(a) * 0.12));
    lit.add(boxGeo(0.10, 0.9, 0.05, 0), mix(P.cyan, 0x000000, 0.4), xf(Math.cos(a) * 0.98, 1.0, Math.sin(a) * 0.98, 0, -a));
  }
  solid.add(cylGeo(0.34, 0.46, 1.7, 10), P.deck, xf(0, 1.35, 0));
  solid.add(torusGeo(0.4, 0.06, 4, 12), P.violet, xf(0, 1.9, 0, Math.PI / 2));
  solid.add(cylGeo(0.66, 0.56, 0.5, 12), P.charcoal, xf(0, 2.45, 0));
  solid.add(torusGeo(0.66, 0.07, 5, 14), P.cyan, xf(0, 2.32, 0, Math.PI / 2));
  lit.add(cylGeo(0.5, 0.5, 0.05, 14, 0), 0xbdf2ff, xf(0, 2.72, 0));
  lit.add(torusGeo(0.58, 0.03, 4, 14, Math.PI * 2, 0), P.cyan, xf(0, 2.74, 0, Math.PI / 2));
  // Projection cone.
  const cone = coneGeo(1.9, 3.3, 14, 0, true);
  glow.add(cone, mix(P.cyan, 0x000000, 0.86), xf(0, 4.45, 0, Math.PI));
  glowPool(glow, 0, 0, 8.0, mix(P.cyan, 0x000000, 0.80), 0.06);
  return finish([solid, matPaint()], [lit, matEmissive()], [glow, matGlow()]);
}

/** Astro Topiary — 3.2 m moon-beast trimmed out of vacuum moss. */
function sceTopiary(): InstancedPart[] {
  const solid = new Part();
  const lit = new Part();
  const moss = P.moss;
  const mossDark = mix(P.moss, P.charcoal, 0.45);

  solid.add(cylGeo(1.15, 1.25, 0.18, 12), P.deckShadow, xf(0, 0.09, 0));
  solid.add(cylGeo(1.05, 1.1, 0.12, 12), 0x241d33, xf(0, 0.22, 0));
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      solid.add(cylGeo(0.17, 0.22, 0.95, 8), mossDark, xf(sx * 0.52, 0.72, sz * 0.46));
      solid.add(sphereGeo(0.2, 8, 6), mossDark, xf(sx * 0.52, 1.15, sz * 0.46));
    }
  }
  solid.add(sphereGeo(0.95, 14, 10), moss, xf(0, 1.72, 0, 0, 0, 0, 1.25, 0.86, 1.0));
  solid.add(sphereGeo(0.58, 12, 9), moss, xf(0, 2.42, 0.82));
  // Trunk curling down.
  for (let i = 0; i < 4; i++) {
    const t = i / 3;
    solid.add(sphereGeo(0.20 - t * 0.05, 8, 6), moss,
      xf(0, 2.28 - t * 0.5 - t * t * 0.25, 1.25 + t * 0.4));
  }
  for (const sx of [-1, 1]) {
    solid.add(sphereGeo(0.34, 10, 7), mossDark, xf(sx * 0.55, 2.72, 0.72, 0, 0, sx * 0.3, 0.42, 1.0, 0.9));
  }
  solid.add(coneGeo(0.16, 0.6, 7), mossDark, xf(0, 2.05, -1.05, -0.7));
  lit.add(sphereGeo(0.07, 6, 5, 0), P.custard, xf(-0.24, 2.55, 1.28));
  lit.add(sphereGeo(0.07, 6, 5, 0), P.custard, xf(0.24, 2.55, 1.28));
  const r = new Rng(0x70b1a2);
  for (let i = 0; i < 9; i++) {
    const a = r.range(0, Math.PI * 2);
    const b = r.range(-0.6, 0.9);
    lit.add(sphereGeo(0.035, 5, 4, 0), mix(P.mint, 0x000000, 0.3),
      xf(Math.cos(a) * 1.14, 1.75 + b * 0.7, Math.sin(a) * 0.92));
  }
  return finish([solid, matPaint()], [lit, matEmissive()]);
}

/** Sound Tower — 5 m mast with four horns. */
function sceSpeaker(): InstancedPart[] {
  const solid = new Part();
  const lit = new Part();
  solid.add(boxGeo(0.66, 0.14, 0.66), P.charcoal, xf(0, 0.07, 0));
  solid.add(boxGeo(0.5, 0.08, 0.5), P.deckShadow, xf(0, 0.17, 0));
  solid.add(cylGeo(0.075, 0.12, 4.0, 8), P.deck, xf(0, 2.2, 0));
  for (let i = 0; i < 3; i++) {
    solid.add(torusGeo(0.10, 0.025, 4, 8), P.orange, xf(0, 0.7 + i * 1.2, 0, Math.PI / 2));
  }
  // Guy struts.
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2;
    solid.add(cylGeo(0.022, 0.022, 1.5, 4), P.steel,
      xf(Math.cos(a) * 0.28, 0.75, Math.sin(a) * 0.28, Math.sin(a) * 0.42, 0, -Math.cos(a) * 0.42));
  }
  solid.add(cylGeo(0.20, 0.24, 0.34, 8), P.charcoal, xf(0, 4.32, 0));
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
    const dx = Math.cos(a);
    const dz = Math.sin(a);
    const horn = coneGeo(0.32, 0.62, 8, PAINT_D, true);
    solid.add(horn, P.deck, xf(dx * 0.42, 4.45, dz * 0.42, dz * 1.25, 0, -dx * 1.25));
    solid.add(cylGeo(0.11, 0.13, 0.2, 8), P.darkSteel, xf(dx * 0.20, 4.4, dz * 0.20, dz * 1.25, 0, -dx * 1.25));
    lit.add(torusGeo(0.32, 0.02, 4, 10, Math.PI * 2, 0), mix(P.cyan, 0x000000, 0.5),
      xf(dx * 0.70, 4.55, dz * 0.70, dz * 1.25 + Math.PI / 2, 0, -dx * 1.25));
  }
  solid.add(coneGeo(0.16, 0.3, 8), P.orange, xf(0, 4.68, 0));
  lit.add(sphereGeo(0.06, 6, 5, 0), P.mint, xf(0, 4.88, 0));
  lit.add(boxGeo(0.1, 0.16, 0.05, 0), P.mint, xf(0, 1.6, 0.13));
  return finish([solid, matPaint()], [lit, matEmissive()]);
}

/** Firework Launcher — 1.6 m mortar rack. */
function sceFirework(): InstancedPart[] {
  const solid = new Part();
  const lit = new Part();
  solid.add(boxGeo(1.6, 0.46, 1.1), P.darkSteel, xf(0, 0.23, 0));
  solid.add(boxGeo(1.68, 0.07, 1.18), P.charcoal, xf(0, 0.48, 0));
  for (const sx of [-1, 1]) {
    solid.add(boxGeo(0.08, 0.5, 0.08), P.charcoal, xf(sx * 0.78, 0.25, 0.53));
    solid.add(boxGeo(0.08, 0.5, 0.08), P.charcoal, xf(sx * 0.78, 0.25, -0.53));
  }
  // Hazard stripes.
  for (let i = 0; i < 4; i++) {
    solid.add(boxGeo(0.16, 0.34, 0.04), i % 2 === 0 ? P.custard : P.charcoal, xf(-0.55 + i * 0.36, 0.24, 0.57, 0, 0, 0.5));
  }
  for (let i = 0; i < 5; i++) {
    const x = -0.56 + i * 0.28;
    const tilt = (i - 2) * 0.09;
    solid.add(cylGeo(0.125, 0.135, 1.02, 8), i % 2 === 0 ? P.red : P.orange, xf(x, 1.02, 0, 0, 0, -tilt));
    solid.add(torusGeo(0.13, 0.022, 4, 8), P.charcoal, xf(x + Math.sin(tilt) * 0.42, 1.45, 0, Math.PI / 2, 0, -tilt));
    lit.add(cylGeo(0.10, 0.10, 0.03, 8, 0), mix(P.custard, 0x000000, 0.4), xf(x + Math.sin(tilt) * 0.5, 1.52, 0, 0, 0, -tilt));
  }
  solid.add(boxGeo(0.34, 0.3, 0.22), P.deck, xf(-0.92, 0.62, 0.2, 0, 0.3));
  lit.add(boxGeo(0.22, 0.16, 0.03, 0), P.mint, xf(-0.90, 0.66, 0.32, 0, 0.3));
  return finish([solid, matPaint()], [lit, matEmissive()]);
}

/** Fallback so an unmodelled id is still visibly *something*. */
function scePlaceholder(): InstancedPart[] {
  const solid = new Part();
  addCrate(solid, 0, 0, 0, 1.0, 0.2, P.violet, P.charcoal);
  return finish([solid, matPaint()]);
}

const SCENERY_BUILDERS: Record<string, () => InstancedPart[]> = {
  'sce-lamp': sceLamp,
  'sce-bench': sceBench,
  'sce-bin': sceBin,
  'sce-planter': scePlanter,
  'sce-glasstree': sceGlassTree,
  // Default id mixes all three layouts per placement; the three explicit ids
  // let the catalog and the seed park plant a chosen silhouette.
  'sce-crystal': sceCrystalMixed,
  'sce-crystal-spire': sceCrystalOne(0),
  'sce-crystal-fan': sceCrystalOne(1),
  'sce-crystal-twin': sceCrystalOne(2),
  'sce-fountain': sceFountain,
  'sce-arch': sceArch,
  'sce-banner': sceBanner,
  'sce-statue': sceStatue,
  'sce-holo': sceHolo,
  'sce-topiary': sceTopiary,
  'sce-speaker': sceSpeaker,
  'sce-firework': sceFirework,
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const shopCache = new Map<string, BuiltMesh[]>();
const sceneryCache = new Map<string, InstancedPart[]>();
const animatedCache = new Map<string, () => THREE.Object3D>();

/**
 * A finished shop / facility, origin at the centre of its footprint on the
 * ground, front facing +Z. Static parts are pre-merged to three opaque meshes;
 * the fourth object is the additive light pool, which never casts a shadow.
 *
 * Geometry and materials are cached per def id and shared between every
 * placement — only the wrapper `Group` and its `Mesh`es are new.
 */
export function buildShopModel(defId: string): THREE.Object3D {
  let built = shopCache.get(defId);
  if (!built) {
    const spec = STALLS[defId];
    built = spec ? buildStall(spec) : buildStall(STALLS['fac-infokiosk']);
    shopCache.set(defId, built);
  }
  const group = new THREE.Group();
  group.name = `shop:${defId}`;
  for (const b of built) {
    const mesh = new THREE.Mesh(b.geometry, b.material);
    mesh.castShadow = b.cast;
    mesh.receiveShadow = b.receive;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    group.add(mesh);
  }
  return group;
}

/**
 * Merged, instanceable parts for a scenery def, ordered solid -> emissive ->
 * glow. The returned array and its contents are shared: never mutate them, and
 * create the `InstancedMesh` with `castShadow = false` for any part whose
 * material is transparent (the additive glow pools).
 */
export function getSceneryTemplate(defId: string): InstancedPart[] {
  let parts = sceneryCache.get(defId);
  if (!parts) {
    // Unknown crystal ids fall back to a layout rather than a crate, so a new
    // catalog entry named `sce-crystal-<anything>` still plants crystal.
    const fallback = defId.startsWith('sce-crystal')
      ? sceCrystalOne(hashId(defId) % CRYSTAL_LAYOUTS.length)
      : scePlaceholder;
    const build = SCENERY_BUILDERS[defId] ?? fallback;
    parts = build();
    sceneryCache.set(defId, parts);
  }
  return parts;
}

/**
 * Per-placement animated overlay, or null when the piece needs none.
 *
 * Banners and canopies are deliberately *not* here: their flutter lives in the
 * fabric vertex shader, which keeps a hundred banners at zero extra draw calls.
 * Only the rare, expensive pieces — the fountain's spray ring and the holo
 * projector's planet — get real per-instance objects.
 */
export function buildSceneryAnimated(defId: string): THREE.Object3D | null {
  const make = animatedCache.get(defId) ?? createAnimatedFactory(defId);
  return make ? make() : null;
}

function createAnimatedFactory(defId: string): (() => THREE.Object3D) | null {
  if (defId === 'sce-holo') {
    const planetGeo = sphereGeo(1.35, 20, 14, 0);
    const ringGeo = torusGeo(2.05, 0.05, 5, 30, Math.PI * 2, 0);
    const bandGeo = torusGeo(1.36, 0.02, 4, 24, Math.PI * 2, 0);
    ownedGeometries.push(planetGeo, ringGeo, bandGeo);
    const factory = (): THREE.Object3D => {
      const g = new THREE.Group();
      g.name = 'holo-anim';
      const holo = getMaterial('holo');
      const planet = new THREE.Mesh(planetGeo, holo);
      planet.position.y = 5.9;
      const ring = new THREE.Mesh(ringGeo, holo);
      ring.position.y = 5.9;
      ring.rotation.set(Math.PI / 2 - 0.34, 0, 0.18);
      const bands = new THREE.Group();
      for (let i = -1; i <= 1; i++) {
        const b = new THREE.Mesh(bandGeo, holo);
        b.position.y = 5.9 + i * 0.55;
        b.scale.setScalar(Math.sqrt(Math.max(0.08, 1 - (i * 0.55 / 1.35) ** 2)));
        b.rotation.x = Math.PI / 2;
        bands.add(b);
      }
      planet.onBeforeRender = () => {
        const t = state.renderTime;
        const bob = Math.sin(t * 0.55) * 0.14;
        planet.rotation.y = t * 0.22;
        planet.position.y = 5.9 + bob;
        bands.rotation.y = -t * 0.16;
        bands.position.y = bob;
        ring.position.y = 5.9 + bob;
        ring.rotation.z = 0.18 + t * 0.09;
      };
      g.add(planet, ring, bands);
      return g;
    };
    animatedCache.set(defId, factory);
    return factory;
  }

  if (defId === 'sce-fountain') {
    // A second, offset spray ring that slowly rotates over the static arcs.
    const part = new Part();
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
      const dx = Math.cos(a);
      const dz = Math.sin(a);
      const pts: THREE.Vector3[] = [];
      for (let s = 0; s <= 6; s++) {
        const t = s / 6;
        const rad = 0.55 + t * 1.55;
        pts.push(new THREE.Vector3(dx * rad, 2.24 + Math.sin(t * Math.PI * 0.95) * 0.78 - t * t * 1.62, dz * rad));
      }
      part.add(tubeGeo(pts, 0.036, 10, 5, 0), mix(0xdff8ff, 0x000000, 0.1));
    }
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2;
      part.add(sphereGeo(0.07, 6, 5, 0), mix(P.cyan, 0xffffff, 0.5), xf(Math.cos(a) * 2.15, 0.62, Math.sin(a) * 2.15));
    }
    const geo = part.build();
    if (!geo) return null;
    const factory = (): THREE.Object3D => {
      const mesh = new THREE.Mesh(geo, matEmissive());
      mesh.name = 'fountain-anim';
      mesh.onBeforeRender = () => {
        const t = state.renderTime;
        mesh.rotation.y = t * 0.35;
        mesh.position.y = Math.sin(t * 1.7) * 0.035;
      };
      return mesh;
    };
    animatedCache.set(defId, factory);
    return factory;
  }

  return null;
}

/** Frees every geometry, material and canvas texture this module allocated. */
export function disposePropModels(): void {
  for (const g of ownedGeometries) g.dispose();
  for (const m of ownedMaterials) m.dispose();
  for (const t of ownedTextures) t.dispose();
  ownedGeometries.length = 0;
  ownedMaterials.length = 0;
  ownedTextures.length = 0;
  shopCache.clear();
  sceneryCache.clear();
  animatedCache.clear();
  atlasCache.clear();
  _paint = null;
  _fabric = null;
  _emissive = null;
  _glow = null;
  _crystal = null;
}
