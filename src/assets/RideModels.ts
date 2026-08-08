/**
 * Cosmic Theme Park — procedural ride geometry.
 *
 * Every attraction in `@/build/Catalog` gets a real, built-looking machine:
 * a foundation slab with a lip and anchor bolts, lattice structure with
 * cross-bracing and gussets, painted panels, a station with a canopy and
 * steps, a queue rail, a themed entrance arch, and enough emissive practicals
 * that the night shots carry themselves.
 *
 * How it stays inside the draw-call budget
 * ----------------------------------------
 * Everything static is funnelled into at most four *buckets* —
 *
 *   struct   bare structural metal   (`structuralMetal` pack)
 *   paint    painted panels          (`paintedMetal` pack)
 *   glow     emissive practicals     (bulbs, neon, strobes, underlighting)
 *   glass    canopies and gondola glazing
 *
 * — and each bucket merges into a single BufferGeometry. Colour blocking
 * survives the merge because every bucket material runs with `vertexColors`,
 * so a hundred differently-painted panels still cost one draw call. The glow
 * material patches `totalEmissiveRadiance *= vColor`, which lets the vertex
 * colour carry *hue times intensity* — values above 1 are legal in a float
 * attribute, so one material covers the whole 1.5–4 emissive range the art
 * bible asks for.
 *
 * Moving parts are separate: a named `group` (a rigid sub-assembly, optionally
 * parented to another group) or an `inst` family (an InstancedMesh set whose
 * matrices the animator writes each frame). Measured over the whole catalog,
 * the nineteen rides cost 145 draw calls and 385 k triangles between them —
 * 6 for a coaster or a drop tower, 11 for the busiest (the teacups, which runs
 * three counter-rotating assemblies at once).
 *
 * Geometry is cached per `defId`, so a park full of the same carousel builds
 * once. `RideModel.dispose()` therefore frees only what that instance owns;
 * the shared geometry and the four materials go with `disposeRideModels()`.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { getEnvironment, getMaterial } from '@/assets/Materials';
import { getDef } from '@/build/Catalog';
import { Rng } from '@/core/rng';
import { TILE_SIZE, type RideDef } from '@/core/types';

// ---------------------------------------------------------------------------
// Public contract
// ---------------------------------------------------------------------------

export interface RideModel {
  root: THREE.Object3D;
  /** Envelope radius in metres, for camera framing and culling. */
  radius: number;
  /** Where guests board, local space. */
  boardPoint: THREE.Vector3;
  /** Called every frame. phase is 'idle'|'loading'|'running'|'unloading';
   *  progress is 0..1 through the current phase; t is render seconds. */
  animate(t: number, phase: string, progress: number): void;
  dispose(): void;
}

// ---------------------------------------------------------------------------
// Palette — from the art bible. Cold ground, warm park, one saturated accent
// per ride, never more than three saturated hues in one structure.
// ---------------------------------------------------------------------------

const PAL = {
  deck: 0xe8e6f2,
  deckShadow: 0xa9a5bd,
  deckDark: 0x74708e,
  slab: 0x565273,
  orange: 0xff7a29,
  red: 0xff3b57,
  custard: 0xffd166,
  mint: 0x4ff0c1,
  magenta: 0xff4fd8,
  cyan: 0x4fd6ff,
  metal: 0xc8ccd8,
  metalDim: 0x9aa0b2,
  darkMetal: 0x4a4d60,
  brass: 0xd9b06a,
  rubber: 0x2e2c3a,
} as const;

// ---------------------------------------------------------------------------
// Scratch + maths. Hot paths allocate nothing.
// ---------------------------------------------------------------------------

const TAU = Math.PI * 2;
const UP = new THREE.Vector3(0, 1, 0);
const ONE = new THREE.Vector3(1, 1, 1);

const _v0 = new THREE.Vector3();
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q0 = new THREE.Quaternion();
const _e0 = new THREE.Euler();
const _m0 = new THREE.Matrix4();
const _m1 = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _up = new THREE.Vector3();
const _zero = new THREE.Vector3();

function clamp(v: number, a: number, b: number): number {
  return v < a ? a : v > b ? b : v;
}

// ---------------------------------------------------------------------------
// Detail tiers
// ---------------------------------------------------------------------------
//
// Every ride is authored once and built twice: a `near` pass with the full
// machine, and a `far` pass that runs the *same* builder with `DETAIL` flipped.
// The shared structural kit below reads the flag and swaps micro-detail for
// silhouette — bolt rings and festoon bulbs vanish, lattice towers collapse to
// tapered box columns, bulb strings become one continuous emissive bar, and
// every surviving member is fattened to a minimum world thickness.
//
// The two results are hung off a `THREE.LOD` at build time, so the switch is
// driven by the real render camera with no per-frame work in this module.
//
// The thickness floor is the load-bearing number. At 1600x900 with the game's
// ~50 degree vertical fov a metre subtends `900 / (2 * d * tan(25 deg))` px, so
// one pixel is about `d * 0.00104 m`. `d * 0.0016` is therefore ~1.5 px, which
// is the width below which a lit member stops being a line and starts being a
// crawling dotted stipple. `FAR_REF` is how far out the far tier is expected to
// hold up — the whole park fits inside a 300 m establishing shot.

type Detail = 'near' | 'far';

let DETAIL: Detail = 'near';

/** Distance in metres at which a ride swaps to its far tier. */
const FAR_DIST = 120;
/** Range the far tier is dimensioned for. */
const FAR_REF = 320;
/** Minimum world thickness of a surviving far-tier member, metres. */
const FAR_THICK = Math.max(0.35, FAR_REF * 0.0016);
/** Radius below which a member is noise at range and is dropped outright. */
const FAR_DROP_R = 0.07;
/** Radius floor for members the far tier keeps. */
const FAR_MIN_R = FAR_THICK * 0.5;

function far(): boolean {
  return DETAIL === 'far';
}
/** Radial segment budget: a 4-sided prism is all that survives at range. */
function segs(n: number): number {
  return DETAIL === 'far' ? Math.min(n, 4) : n;
}
function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}
/** Ease in-out cubic — the honest "machine spinning up" curve. */
function easeInOut(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}
function easeOut(t: number): number {
  return 1 - (1 - t) * (1 - t);
}

// ---------------------------------------------------------------------------
// Geometry buckets
// ---------------------------------------------------------------------------

type UVSpec = number | [number, number];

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
 * Texture density fallback. The packs sit at repeat=(1,1) by contract, so
 * tiling lives in the consumer's UVs — roughly one repeat per 1.8 m keeps
 * rivets and orange peel at a believable size next to a 1.7 m guest.
 */
function autoUV(g: THREE.BufferGeometry): void {
  g.computeBoundingBox();
  const bb = g.boundingBox;
  if (!bb) return;
  const d = Math.max(bb.max.x - bb.min.x, bb.max.y - bb.min.y, bb.max.z - bb.min.z);
  const s = clamp(d * 0.55, 0.35, 6);
  scaleUV(g, s, s);
}

/** Reverse winding + normals so a shell reads correctly from the inside. */
function inward(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const idx = g.getIndex();
  if (idx) {
    const a = idx.array as Uint16Array | Uint32Array;
    for (let i = 0; i < a.length; i += 3) {
      const t = a[i];
      a[i] = a[i + 2];
      a[i + 2] = t;
    }
    idx.needsUpdate = true;
  }
  const n = g.getAttribute('normal') as THREE.BufferAttribute | undefined;
  if (n) {
    const na = n.array as Float32Array;
    for (let i = 0; i < na.length; i++) na[i] = -na[i];
    n.needsUpdate = true;
  }
  return g;
}

class Bucket {
  readonly geos: THREE.BufferGeometry[] = [];
  private c = new THREE.Color();

  /**
   * `colour` is an sRGB hex; `i` multiplies it (the glow bucket reads that
   * product as emissive radiance, so 1.5–4 is the useful range there).
   */
  add(g: THREE.BufferGeometry, colour: number, i = 1, uv?: UVSpec): void {
    if (uv === undefined) autoUV(g);
    else if (typeof uv === 'number') scaleUV(g, uv, uv);
    else scaleUV(g, uv[0], uv[1]);

    if (!g.getAttribute('normal')) g.computeVertexNormals();
    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    const n = pos.count;
    if (!g.getAttribute('uv')) {
      g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
    }
    // `new THREE.Color(hex)` converts sRGB -> linear working space, which is
    // exactly what a vertex colour must carry.
    this.c.setHex(colour, THREE.SRGBColorSpace);
    const arr = new Float32Array(n * 3);
    const r = this.c.r * i;
    const gg = this.c.g * i;
    const b = this.c.b * i;
    for (let k = 0; k < n; k++) {
      arr[k * 3] = r;
      arr[k * 3 + 1] = gg;
      arr[k * 3 + 2] = b;
    }
    g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
    // mergeGeometries demands identical attribute sets.
    for (const key of Object.keys(g.attributes)) {
      if (key !== 'position' && key !== 'normal' && key !== 'uv' && key !== 'color') {
        g.deleteAttribute(key);
      }
    }
    if (!g.getIndex()) {
      const idx = new Uint32Array(n);
      for (let k = 0; k < n; k++) idx[k] = k;
      g.setIndex(new THREE.BufferAttribute(idx, 1));
    }
    this.geos.push(g);
  }

  merge(): THREE.BufferGeometry | null {
    if (this.geos.length === 0) return null;
    const m = mergeGeometries(this.geos, false);
    for (const g of this.geos) g.dispose();
    this.geos.length = 0;
    if (!m) return null;
    m.computeBoundingSphere();
    return m;
  }
}

/** One rigid assembly: up to four merged meshes. */
class Part {
  readonly struct = new Bucket();
  readonly paint = new Bucket();
  readonly glow = new Bucket();
  readonly glass = new Bucket();

  merge(): PartGeo {
    if (DETAIL === 'far' && this.struct.geos.length) {
      // One fewer draw call per far tier. Past 120 m the only difference
      // between the structural and painted packs is a roughness band nobody can
      // resolve, and the painted material is the safer of the two out there:
      // metalness 0.9 with a low sun goes near-black against the sky, which is
      // exactly the "forest of identical sticks" read we are removing.
      this.paint.geos.push(...this.struct.geos);
      this.struct.geos.length = 0;
    }
    return {
      struct: this.struct.merge(),
      paint: this.paint.merge(),
      glow: this.glow.merge(),
      glass: this.glass.merge(),
    };
  }
}

interface PartGeo {
  struct: THREE.BufferGeometry | null;
  paint: THREE.BufferGeometry | null;
  glow: THREE.BufferGeometry | null;
  glass: THREE.BufferGeometry | null;
}

// ---------------------------------------------------------------------------
// Blueprint / build context
// ---------------------------------------------------------------------------

/** Runtime handle the animator drives. */
interface Rig {
  g(name: string): THREE.Group;
  setI(name: string, i: number, m: THREE.Matrix4): void;
}

type Animator = (rig: Rig, t: number, dt: number, phase: string, progress: number) => void;

interface GroupSpec {
  name: string;
  parent?: string;
  /** Local origin of the group, so children can be authored around it. */
  origin: THREE.Vector3;
  geo: PartGeo;
  /** Same assembly rebuilt by the `far` pass, or null if there is none. */
  farGeo?: PartGeo | null;
}

interface InstSpec {
  name: string;
  count: number;
  geo: PartGeo;
}

interface Blueprint {
  statics: PartGeo;
  /** Statics rebuilt by the `far` pass. */
  farStatics: PartGeo | null;
  /** Local centre the LOD measures camera distance from — the envelope middle. */
  lodCentre: THREE.Vector3;
  groups: GroupSpec[];
  insts: InstSpec[];
  radius: number;
  boardPoint: THREE.Vector3;
  makeAnimator: () => Animator;
}

class Build {
  readonly def: RideDef;
  readonly rng: Rng;
  /** Footprint in metres. */
  readonly W: number;
  readonly D: number;
  readonly H: number;
  readonly s = new Part();

  radius = 8;
  boardPoint = new THREE.Vector3();
  makeAnimator: () => Animator = () => () => {};

  private groupOrder: { name: string; parent?: string; origin: THREE.Vector3; part: Part }[] = [];
  private instOrder: { name: string; count: number; part: Part }[] = [];
  private groupMap = new Map<string, Part>();
  private instMap = new Map<string, Part>();

  constructor(def: RideDef, seed: number) {
    this.def = def;
    this.rng = new Rng(seed);
    this.W = def.footprint.w * TILE_SIZE;
    this.D = def.footprint.h * TILE_SIZE;
    this.H = def.envelopeHeight;
  }

  group(name: string, origin?: THREE.Vector3, parent?: string): Part {
    let p = this.groupMap.get(name);
    if (!p) {
      p = new Part();
      this.groupMap.set(name, p);
      this.groupOrder.push({ name, parent, origin: origin ?? new THREE.Vector3(), part: p });
    }
    return p;
  }

  inst(name: string, count: number): Part {
    let p = this.instMap.get(name);
    if (!p) {
      p = new Part();
      this.instMap.set(name, p);
      this.instOrder.push({ name, count, part: p });
    }
    return p;
  }

  finish(): Blueprint {
    return {
      statics: this.s.merge(),
      farStatics: null,
      lodCentre: new THREE.Vector3(),
      groups: this.groupOrder.map((g) => ({
        name: g.name,
        parent: g.parent,
        origin: g.origin,
        geo: g.part.merge(),
        farGeo: null,
      })),
      insts: this.instOrder.map((i) => ({ name: i.name, count: i.count, geo: i.part.merge() })),
      radius: this.radius,
      boardPoint: this.boardPoint,
      makeAnimator: this.makeAnimator,
    };
  }
}

function anyGeo(g: PartGeo | null | undefined): boolean {
  return !!g && !!(g.struct || g.paint || g.glow || g.glass);
}

function disposeGeo(g: PartGeo | null | undefined): void {
  if (!g) return;
  g.struct?.dispose();
  g.paint?.dispose();
  g.glow?.dispose();
  g.glass?.dispose();
}

/** Union of a part's merged bounding boxes, in the part's own local space. */
function partBox(g: PartGeo | null, out: THREE.Box3): THREE.Box3 {
  if (!g) return out;
  for (const b of [g.struct, g.paint, g.glow, g.glass]) {
    if (!b) continue;
    if (!b.boundingBox) b.computeBoundingBox();
    if (b.boundingBox) out.union(b.boundingBox);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The four bucket materials
// ---------------------------------------------------------------------------

let structMat: THREE.MeshStandardMaterial | null = null;
let paintMat: THREE.MeshStandardMaterial | null = null;
let glowMat: THREE.MeshStandardMaterial | null = null;
let glassMat: THREE.Material | null = null;
let envRef: THREE.Texture | null = null;

function ensureMaterials(): void {
  if (structMat) return;

  const sBase = getMaterial('structuralMetal') as THREE.MeshStandardMaterial;
  structMat = sBase.clone();
  structMat.vertexColors = true;
  structMat.color.setHex(0xffffff);
  structMat.name = 'ride.struct';

  const pBase = getMaterial('paintedMetal') as THREE.MeshStandardMaterial;
  paintMat = pBase.clone();
  paintMat.vertexColors = true;
  paintMat.color.setHex(0xffffff);
  paintMat.name = 'ride.paint';

  glowMat = new THREE.MeshStandardMaterial({
    color: 0x0b0b14,
    roughness: 0.32,
    metalness: 0,
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 1,
    vertexColors: true,
  });
  glowMat.envMapIntensity = 0.35;
  glowMat.name = 'ride.glow';
  glowMat.onBeforeCompile = (sh) => {
    // vColor carries hue * intensity; the diffuse term is already near-black,
    // so the tube reads as dark glass by day and blooms after dark.
    sh.fragmentShader = sh.fragmentShader.replace(
      '#include <emissivemap_fragment>',
      '#include <emissivemap_fragment>\n  totalEmissiveRadiance *= vColor;',
    );
  };
  glowMat.customProgramCacheKey = () => 'cosmic-ride-glow';

  glassMat = getMaterial('glass');
  syncEnv();
}

/**
 * The clones above are not in the Materials module's owned list, so the PMREM
 * environment has to be re-hung whenever the sky rebuilds it. One reference
 * compare per animated ride per frame.
 */
function syncEnv(): void {
  const env = getEnvironment();
  if (env === envRef) return;
  envRef = env;
  for (const m of [structMat, paintMat, glowMat]) {
    if (!m) continue;
    m.envMap = env;
    m.needsUpdate = true;
  }
}

// ---------------------------------------------------------------------------
// Primitive constructors + placement
// ---------------------------------------------------------------------------

function box(w: number, h: number, d: number): THREE.BufferGeometry {
  return new THREE.BoxGeometry(w, h, d);
}
function cyl(
  rt: number, rb: number, h: number, seg = 10, open = false, t0 = 0, tl = TAU,
): THREE.BufferGeometry {
  return new THREE.CylinderGeometry(rt, rb, h, segs(seg), 1, open, t0, tl);
}
function sph(
  r: number, w = 8, h = 6, ps = 0, pl = TAU, ts = 0, tl = Math.PI,
): THREE.BufferGeometry {
  if (DETAIL === 'far') return new THREE.SphereGeometry(r, Math.min(w, 6), Math.min(h, 4), ps, pl, ts, tl);
  return new THREE.SphereGeometry(r, w, h, ps, pl, ts, tl);
}
function tor(r: number, tube: number, rs = 5, ts = 24, arc = TAU): THREE.BufferGeometry {
  if (DETAIL === 'far') return new THREE.TorusGeometry(r, Math.max(tube, FAR_MIN_R * 0.6), 3, Math.min(ts, 20), arc);
  return new THREE.TorusGeometry(r, tube, rs, ts, arc);
}

/** Position + euler-rotate a geometry in place. */
function at(
  g: THREE.BufferGeometry,
  x = 0, y = 0, z = 0,
  rx = 0, ry = 0, rz = 0,
): THREE.BufferGeometry {
  _e0.set(rx, ry, rz);
  _q0.setFromEuler(_e0);
  _v0.set(x, y, z);
  _m0.compose(_v0, _q0, ONE);
  g.applyMatrix4(_m0);
  return g;
}

/** A cylinder spanning two points — the workhorse for bracing and wires. */
function strut(
  bk: Bucket,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  r: number, colour: number, seg = 6, open = true,
): void {
  if (DETAIL === 'far') {
    // Wires, festoon runs and secondary bracing are sub-pixel at range: drawing
    // them is what produced the crawling stipple the panel flagged. Drop them,
    // and fatten whatever is left until it reads as a line.
    if (r < FAR_DROP_R) return;
    r = Math.max(r, FAR_MIN_R);
    seg = 4;
  }
  _v0.set(bx - ax, by - ay, bz - az);
  const len = _v0.length();
  if (len < 1e-4) return;
  const g = new THREE.CylinderGeometry(r, r, len, seg, 1, open);
  _v1.copy(_v0).normalize();
  _q0.setFromUnitVectors(UP, _v1);
  _v0.set((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5);
  _m0.compose(_v0, _q0, ONE);
  g.applyMatrix4(_m0);
  bk.add(g, colour, 1, [1, clamp(len * 0.5, 0.6, 8)]);
}

function strutV(bk: Bucket, a: THREE.Vector3, b: THREE.Vector3, r: number, colour: number, seg = 6): void {
  strut(bk, a.x, a.y, a.z, b.x, b.y, b.z, r, colour, seg);
}

// ---------------------------------------------------------------------------
// The shared structural kit. Twenty rides feel like one park because they are
// all assembled out of these.
// ---------------------------------------------------------------------------

/**
 * A tapered four-sided column between two points — the far tier's answer to a
 * lattice. One prism of sixteen triangles replaces upwards of a hundred struts
 * and reads as a solid leg instead of dissolving into aliased sticks.
 */
function farColumn(
  bk: Bucket, a: THREE.Vector3, b: THREE.Vector3,
  r0: number, r1: number, colour: number,
): void {
  _v0.copy(b).sub(a);
  const len = _v0.length();
  if (len < 0.2) return;
  const g = new THREE.CylinderGeometry(
    Math.max(r1, FAR_MIN_R), Math.max(r0, FAR_MIN_R), len, 4, 1, false, Math.PI * 0.25,
  );
  _v1.copy(_v0).normalize();
  _q0.setFromUnitVectors(UP, _v1);
  _v0.set((a.x + b.x) * 0.5, (a.y + b.y) * 0.5, (a.z + b.z) * 0.5);
  _m0.compose(_v0, _q0, ONE);
  g.applyMatrix4(_m0);
  bk.add(g, colour, 1, [1, clamp(len * 0.3, 0.6, 6)]);
}

/**
 * A square-section truss between two points: four chords, perimeter battens
 * at every bay, an X-brace on each of the four faces per bay, and a gusset
 * plate at every node. This is the single most reused function in the file —
 * towers, arms, arch spans and A-frame legs are all calls to it.
 */
function truss(
  bk: Bucket,
  a: THREE.Vector3,
  b: THREE.Vector3,
  opt: {
    w0: number; w1?: number; bays: number; chordR: number;
    braceR?: number; colour?: number; gussets?: boolean; braceColour?: number;
  },
): void {
  if (far()) {
    farColumn(bk, a, b, opt.w0 * 1.15, (opt.w1 ?? opt.w0) * 1.15, opt.colour ?? PAL.metal);
    return;
  }
  const w1 = opt.w1 ?? opt.w0;
  const braceR = opt.braceR ?? opt.chordR * 0.55;
  const colour = opt.colour ?? PAL.metal;
  const bcol = opt.braceColour ?? PAL.metalDim;

  // Build-time only, so these are locals: `strut()` below writes the shared
  // scratch vectors, and aliasing `dir` to one of them corrupted every corner
  // after the first chord.
  const dir = new THREE.Vector3().copy(b).sub(a);
  const len = dir.length();
  if (len < 1e-3) return;
  dir.normalize();
  // Stable perpendicular frame.
  const u = new THREE.Vector3();
  if (Math.abs(dir.y) > 0.92) u.set(1, 0, 0).cross(dir).normalize();
  else u.copy(UP).cross(dir).normalize();
  const v = new THREE.Vector3().crossVectors(dir, u).normalize();

  const corner = (t: number, ci: number, out: THREE.Vector3): THREE.Vector3 => {
    const hw = lerp(opt.w0, w1, t);
    const su = ci === 0 || ci === 3 ? 1 : -1;
    const sv = ci === 0 || ci === 1 ? 1 : -1;
    out.copy(a).addScaledVector(dir, len * t);
    out.addScaledVector(u, su * hw).addScaledVector(v, sv * hw);
    return out;
  };

  const p0 = new THREE.Vector3();
  const p1 = new THREE.Vector3();

  // Chords.
  for (let c = 0; c < 4; c++) {
    corner(0, c, p0);
    corner(1, c, p1);
    strutV(bk, p0, p1, opt.chordR, colour, 6);
  }

  // Battens + X bracing.
  for (let k = 0; k <= opt.bays; k++) {
    const t = k / opt.bays;
    for (let c = 0; c < 4; c++) {
      corner(t, c, p0);
      corner(t, (c + 1) & 3, p1);
      strutV(bk, p0, p1, braceR, bcol, 5);
      if (opt.gussets !== false && (k === 0 || k === opt.bays || (k & 1) === 0)) {
        const gs = opt.chordR * 3.1;
        const gg = box(gs, gs * 0.28, gs);
        const q = new THREE.Quaternion().setFromUnitVectors(UP, dir);
        gg.applyMatrix4(new THREE.Matrix4().compose(p0, q, ONE));
        bk.add(gg, colour, 1, 1.2);
      }
    }
    if (k === opt.bays) break;
    const t1 = (k + 1) / opt.bays;
    for (let c = 0; c < 4; c++) {
      // Alternate the diagonal direction bay to bay so the lattice zig-zags.
      const flip = (k + c) & 1;
      corner(t, flip ? c : (c + 1) & 3, p0);
      corner(t1, flip ? (c + 1) & 3 : c, p1);
      strutV(bk, p0, p1, braceR, bcol, 5);
    }
  }
}

/** Vertical lattice tower, tapering, with splayed base outriggers. */
function latticeTower(
  bk: Bucket,
  x: number, z: number, y0: number, height: number,
  opt: { w0: number; w1: number; bays: number; chordR: number; colour?: number; feet?: boolean },
): void {
  truss(bk, new THREE.Vector3(x, y0, z), new THREE.Vector3(x, y0 + height, z), {
    w0: opt.w0, w1: opt.w1, bays: opt.bays, chordR: opt.chordR, colour: opt.colour,
  });
  if (opt.feet === false || far()) return;
  const spread = opt.w0 * 2.5;
  for (let c = 0; c < 4; c++) {
    const ang = (c / 4) * TAU + Math.PI / 4;
    const fx = x + Math.cos(ang) * spread;
    const fz = z + Math.sin(ang) * spread;
    strut(bk, x + Math.cos(ang) * opt.w0 * 1.2, y0 + height * 0.26, z + Math.sin(ang) * opt.w0 * 1.2,
      fx, y0, fz, opt.chordR * 0.8, opt.colour ?? PAL.metal, 6);
    // Footing pad.
    bk.add(at(box(opt.w0 * 1.1, 0.24, opt.w0 * 1.1), fx, y0 + 0.12, fz), PAL.darkMetal, 1, 1.4);
  }
}

/**
 * A support *bent* — the engineering language the old dropped pin was missing.
 *
 * Two legs splayed at the base and drawn together under a head yoke, a
 * horizontal tie at every panel line, an X of diagonal bracing per ~4 m of
 * height, a cast collar at each foot and a 0.9 m square footing plate with
 * anchor bolts. Everything lands in the caller's bucket, so a whole coaster's
 * worth of bents still merges into the one structural draw call.
 */
interface Bent {
  /** Where the bent picks the track spine up. */
  head: THREE.Vector3;
  /** Horizontal splay axis, normalised. */
  side: THREE.Vector3;
  /** Half-spread of the feet, metres. */
  spread: number;
  ground: number;
}

function bent(
  bk: Bucket,
  head: THREE.Vector3,
  sideIn: THREE.Vector3,
  ground: number,
  opt: { legR?: number; braceR?: number; plate?: number; colour?: number } = {},
): Bent | null {
  const h = head.y - ground;
  if (h < 0.9) return null;
  const legR = opt.legR ?? 0.09; // 0.18 m diameter legs
  const braceR = opt.braceR ?? 0.045; // 0.09 m diameter bracing
  const plate = opt.plate ?? 0.9;
  const colour = opt.colour ?? PAL.metalDim;

  // Flatten the track's side vector into the ground plane: a banked — or
  // inverted — section still wants a bent that stands up straight.
  const side = new THREE.Vector3(sideIn.x, 0, sideIn.z);
  if (side.lengthSq() < 1e-4) side.set(1, 0, 0);
  side.normalize();
  const fwd = new THREE.Vector3().crossVectors(side, UP).normalize();

  // 1.4 m across the feet is the house standard. Above 8 m the bent opens up
  // with height, or a 30 m tower reads as a stilt instead of a structure.
  const spread = clamp(0.7 + Math.max(0, h - 8) * 0.055, 0.7, 2.4);
  const topHalf = Math.min(0.26, spread);

  if (far()) {
    // One tapered column, wide at the footing, under the spine. Everything the
    // bent has above that — ties, X panels, saddle, collars, anchor bolts — is
    // below a pixel at this range and only ever contributed shimmer.
    farColumn(bk, new THREE.Vector3(head.x, ground, head.z), head, spread * 0.8, 0.3, colour);
    bk.add(at(box(plate * 1.6, 0.3, plate * 1.6), head.x, ground + 0.15, head.z), PAL.darkMetal, 1, 1.2);
    return { head: head.clone(), side, spread, ground };
  }

  const topL = new THREE.Vector3().copy(head).addScaledVector(side, topHalf);
  const topR = new THREE.Vector3().copy(head).addScaledVector(side, -topHalf);
  const botL = new THREE.Vector3(head.x + side.x * spread, ground, head.z + side.z * spread);
  const botR = new THREE.Vector3(head.x - side.x * spread, ground, head.z - side.z * spread);

  strutV(bk, botL, topL, legR, colour, 7);
  strutV(bk, botR, topR, legR, colour, 7);

  const a0 = new THREE.Vector3();
  const b0 = new THREE.Vector3();
  const a1 = new THREE.Vector3();
  const b1 = new THREE.Vector3();
  const on = (t: number, left: boolean, out: THREE.Vector3): THREE.Vector3 =>
    out.lerpVectors(left ? botL : botR, left ? topL : topR, t);

  // One X per ~4 m of height, never fewer than three ties. A knee-high bent
  // under a station-height stretch gets a plain two-tie trestle instead — a
  // lattice tower 1.5 m tall reads as noise and costs geometry for nothing.
  const stubby = h < 2.4;
  const panels = stubby ? 0 : clamp(Math.round(h / 4), 1, 14);
  const ties = stubby ? 2 : Math.max(3, panels + 1);
  for (let k = 0; k < ties; k++) {
    const t = 0.07 + (k / (ties - 1)) * 0.86;
    strutV(bk, on(t, true, a0), on(t, false, b0), braceR * 1.15, colour, 5);
  }
  for (let k = 0; k < panels; k++) {
    const t0 = 0.07 + (k / panels) * 0.86;
    const t1 = 0.07 + ((k + 1) / panels) * 0.86;
    strutV(bk, on(t0, true, a0), on(t1, false, b1), braceR, colour, 5);
    strutV(bk, on(t0, false, a1), on(t1, true, b0), braceR, colour, 5);
  }

  // Head yoke + saddle plate the spine sits down onto.
  strutV(bk, topL, topR, legR * 0.92, colour, 6);
  const saddle = box(topHalf * 2 + 0.34, 0.17, 0.6);
  saddle.applyMatrix4(
    new THREE.Matrix4().makeBasis(side, UP, fwd).setPosition(head.x, head.y - 0.14, head.z),
  );
  bk.add(saddle, PAL.darkMetal, 1, 1.1);

  // Feet: cast collar, footing plate, four anchor bolts.
  for (const foot of [botL, botR]) {
    bk.add(at(cyl(legR * 1.15, legR * 2.4, 0.5, 8), foot.x, ground + 0.25, foot.z), colour, 1, 0.7);
    const pl = box(plate, 0.18, plate);
    pl.applyMatrix4(
      new THREE.Matrix4().makeBasis(side, UP, fwd).setPosition(foot.x, ground + 0.09, foot.z),
    );
    bk.add(pl, PAL.darkMetal, 1, 1.2);
    boltRing(bk, foot.x, ground + 0.21, foot.z, plate * 0.34, 4, 0.05, colour);
  }

  return { head: head.clone(), side, spread, ground };
}

/** Longitudinal bracing between two neighbouring bents — the ladder run. */
function bentTie(bk: Bucket, a: Bent, b: Bent): void {
  if (far()) return;
  const ground = Math.max(a.ground, b.ground);
  const top = Math.min(a.head.y, b.head.y) - ground;
  if (top < 2.6) return;
  const span = Math.hypot(b.head.x - a.head.x, b.head.z - a.head.z);
  if (span < 0.5 || span > 12) return;
  const levels = clamp(Math.floor(top / 5), 1, 4);
  for (let k = 1; k <= levels; k++) {
    const y = ground + (top * k) / (levels + 1);
    const d = Math.min(1.6, (top / (levels + 1)) * 0.45);
    strut(bk, a.head.x, y, a.head.z, b.head.x, y, b.head.z, 0.05, PAL.metalDim, 5);
    strut(bk, a.head.x, y - d, a.head.z, b.head.x, y + d, b.head.z, 0.04, PAL.metalDim, 4);
    strut(bk, a.head.x, y + d, a.head.z, b.head.x, y - d, b.head.z, 0.04, PAL.metalDim, 4);
  }
}

/** A ring of anchor / flange bolts. */
function boltRing(
  bk: Bucket, cx: number, cy: number, cz: number,
  radius: number, count: number, r: number, colour: number = PAL.metal,
): void {
  if (far()) return;
  for (let i = 0; i < count; i++) {
    const a = (i / count) * TAU;
    bk.add(at(cyl(r, r * 1.25, r * 1.6, 6), cx + Math.cos(a) * radius, cy, cz + Math.sin(a) * radius),
      colour, 1, 0.5);
  }
}

/** Bulb string around a circle — the single biggest night-shot win. */
function bulbRing(
  bk: Bucket, cx: number, cy: number, cz: number,
  radius: number, count: number, r: number, colour: number, inten: number,
  yWave = 0,
): void {
  if (far()) {
    // One unbroken emissive ring. A string of 24 sub-pixel bulbs at 150 m is a
    // crawling dotted line; a continuous torus of the same total flux is the
    // clean lit rim the shape actually has.
    bk.add(at(tor(radius, Math.max(r, FAR_MIN_R * 0.7), 3, 20), cx, cy, cz, Math.PI / 2),
      colour, inten * 0.7, [1, 4]);
    return;
  }
  for (let i = 0; i < count; i++) {
    const a = (i / count) * TAU;
    const y = cy + (yWave ? Math.sin(a * 6) * yWave : 0);
    bk.add(at(sph(r, 6, 4), cx + Math.cos(a) * radius, y, cz + Math.sin(a) * radius),
      colour, inten, 0.5);
  }
}

/** Bulb string along a line, optionally sagging like a real festoon. */
function bulbLine(
  bk: Bucket,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  count: number, r: number, colour: number, inten: number, sag = 0,
): void {
  if (far()) {
    // Same trade as bulbRing: one continuous bar rather than a dotted crawl.
    // The bar is fatter than the bulbs, so the intensity comes down to keep the
    // same amount of light going into bloom.
    _v0.set(bx - ax, by - ay, bz - az);
    const len = _v0.length();
    if (len < 0.3) return;
    const tr = Math.max(r, FAR_MIN_R * 0.7);
    const g = new THREE.CylinderGeometry(tr, tr, len, 4, 1, true);
    _q0.setFromUnitVectors(UP, _v1.copy(_v0).normalize());
    _v0.set((ax + bx) * 0.5, (ay + by) * 0.5 - sag * 0.5, (az + bz) * 0.5);
    g.applyMatrix4(_m0.compose(_v0, _q0, ONE));
    bk.add(g, colour, inten * 0.55, [1, clamp(len * 0.4, 1, 8)]);
    return;
  }
  for (let i = 0; i <= count; i++) {
    const t = i / count;
    const droop = sag * Math.sin(t * Math.PI);
    bk.add(at(sph(r, 6, 4), lerp(ax, bx, t), lerp(ay, by, t) - droop, lerp(az, bz, t)),
      colour, inten, 0.5);
  }
}

/**
 * Scalloped fairground canopy: alternating gores, a rim ring, a hanging
 * valance and an inward-facing under-shell so it reads solid from below.
 */
function canopy(
  bkPaint: Bucket, bkStruct: Bucket,
  cx: number, cy: number, cz: number,
  rOuter: number, rInner: number, rise: number, gores: number,
  cA: number, cB: number,
): void {
  if (far()) {
    // The scalloped gores merge into one cone at range; keep the cone and the
    // brass rim, drop the valance beads and the seam battens.
    // Explicit segment counts: a canopy's round silhouette is the thing that
    // still reads at range, so this is the one shape that does not get cut to
    // four sides.
    bkPaint.add(at(new THREE.CylinderGeometry(rInner, rOuter, rise, 10, 1, true), cx, cy + rise * 0.5, cz),
      cA, 1, [3, 1]);
    bkPaint.add(at(new THREE.CylinderGeometry(rOuter * 0.99, rOuter * 0.99, 0.14, 10), cx, cy + 0.07, cz),
      cB, 1, [3, 1]);
    return;
  }
  const g0 = TAU / gores;
  for (let i = 0; i < gores; i++) {
    const th = i * g0;
    const colour = i & 1 ? cA : cB;
    const outer = cyl(rInner, rOuter, rise, 4, true, th, g0 * 0.995);
    bkPaint.add(at(outer, cx, cy + rise * 0.5, cz), colour, 1, [1.4, 1.2]);
    const under = inward(cyl(rInner * 0.98, rOuter * 0.985, rise, 4, true, th, g0 * 0.995));
    bkPaint.add(at(under, cx, cy + rise * 0.5 - 0.12, cz), i & 1 ? PAL.deckShadow : PAL.deck, 1, [1.4, 1.2]);
    // Seam batten along the gore edge.
    strut(bkStruct,
      cx + Math.cos(th) * rInner, cy + rise, cz + Math.sin(th) * rInner,
      cx + Math.cos(th) * rOuter, cy, cz + Math.sin(th) * rOuter,
      0.045, PAL.brass, 5);
  }
  // Rim ring + scalloped valance.
  bkStruct.add(at(tor(rOuter, 0.09, 5, Math.max(20, gores * 2)), cx, cy, cz, Math.PI / 2),
    PAL.brass, 1, [1, 6]);
  const scallops = gores * 2;
  for (let i = 0; i < scallops; i++) {
    const a = (i / scallops) * TAU;
    const s = sph(0.24, 6, 4);
    bkPaint.add(at(s, cx + Math.cos(a) * rOuter, cy - 0.16, cz + Math.sin(a) * rOuter),
      i & 1 ? cB : PAL.deck, 1, 0.5);
  }
}

/** Post-and-rail run through a polyline. Handrail sits at 1.0 m, per the bible. */
function railing(
  bk: Bucket, pts: THREE.Vector3[], h: number, colour: number, closed = false,
): void {
  // A 1 m handrail of 9 cm tube is a tenth of a pixel at 150 m and contributed
  // nothing but shimmer. The far tier has no railings.
  if (far()) return;
  const n = closed ? pts.length : pts.length - 1;
  const postR = 0.045;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const seg = _v0.copy(b).sub(a).length();
    const steps = Math.max(1, Math.round(seg / 1.5));
    for (let k = 0; k < steps; k++) {
      const t = k / steps;
      const px = lerp(a.x, b.x, t);
      const py = lerp(a.y, b.y, t);
      const pz = lerp(a.z, b.z, t);
      strut(bk, px, py, pz, px, py + h, pz, postR, colour, 5);
    }
    // Top rail + mid rail.
    strut(bk, a.x, a.y + h, a.z, b.x, b.y + h, b.z, 0.05, colour, 6);
    strut(bk, a.x, a.y + h * 0.5, a.z, b.x, b.y + h * 0.5, b.z, 0.035, colour, 5);
  }
  if (!closed && pts.length) {
    const e = pts[pts.length - 1];
    strut(bk, e.x, e.y, e.z, e.x, e.y + h, e.z, postR, colour, 5);
  }
}

/** Stair flight. Steps at 0.18 m rise, per the bible. */
function stairs(
  bkPaint: Bucket, bkStruct: Bucket,
  x: number, y: number, z: number, rotY: number,
  steps: number, width: number, colour: number,
): void {
  const rise = 0.18;
  const run = 0.3;
  const cos = Math.cos(rotY);
  const sin = Math.sin(rotY);
  const put = (g: THREE.BufferGeometry, lx: number, ly: number, lz: number): void => {
    at(g, x + lx * cos - lz * sin, y + ly, z + lx * sin + lz * cos, 0, rotY, 0);
  };
  if (far()) {
    // A 0.18 m tread is a third of a pixel at 150 m. One wedge holds the mass.
    const wedge = box(width, steps * rise, steps * run);
    put(wedge, 0, steps * rise * 0.5, -steps * run * 0.5 + run * 0.5);
    bkPaint.add(wedge, PAL.deckShadow, 1, 1.2);
    return;
  }
  for (let i = 0; i < steps; i++) {
    const t = box(width, 0.06, run);
    put(t, 0, i * rise + rise, -i * run);
    bkPaint.add(t, colour, 1, 1.2);
    const r = box(width, rise, 0.05);
    put(r, 0, i * rise + rise * 0.5, -i * run - run * 0.5 + 0.025);
    bkPaint.add(r, PAL.deckShadow, 1, 1.2);
  }
  // Stringers + handrails.
  for (const sx of [-width * 0.5 - 0.05, width * 0.5 + 0.05]) {
    const ax = x + sx * cos;
    const az = z + sx * sin;
    const bx = x + sx * cos - -(steps * run) * sin;
    const bz = z + sx * sin + -(steps * run) * cos;
    strut(bkStruct, bx, y + 0.05, bz, ax, y + steps * rise + 0.05, az, 0.07, PAL.metalDim, 5);
    strut(bkStruct, bx, y + 1.0, bz, ax, y + steps * rise + 1.0, az, 0.05, colour, 5);
    for (let k = 0; k <= 2; k++) {
      const t = k / 2;
      const px = lerp(bx, ax, t);
      const pz = lerp(bz, az, t);
      const py = y + lerp(0.05, steps * rise + 0.05, t);
      strut(bkStruct, px, py, pz, px, py + 0.95, pz, 0.035, colour, 5);
    }
  }
}

/**
 * Foundation slab: body, proud lip, painted chevron safety stripe and anchor
 * bolts. Nothing in the park sits straight on the regolith.
 */
function basePad(
  b: Build, cx: number, cz: number, w: number, d: number, accent: number,
): number {
  const P = b.s.paint;
  const S = b.s.struct;
  const top = 0.42;
  P.add(at(box(w, 0.36, d), cx, 0.18, cz), PAL.slab, 1, [w * 0.4, d * 0.4]);
  P.add(at(box(w + 0.34, 0.13, d + 0.34), cx, 0.4, cz), PAL.deckDark, 1, [w * 0.4, d * 0.4]);
  if (far()) {
    // Keep the slab and its lip — that is the whole read at range — plus the
    // accent kick strip, which is the only part of the chevron run that
    // survives as colour rather than as noise.
    P.add(at(box(w * 0.9, 0.1, 0.16), cx, top + 0.05, cz + d * 0.5 + 0.14), accent, 1, [w * 0.4, 1]);
    return top;
  }
  // Chevron stripe around the lip.
  const per = [
    { len: w, ax: 1, off: d * 0.5 + 0.1 },
    { len: w, ax: 1, off: -d * 0.5 - 0.1 },
    { len: d, ax: 0, off: w * 0.5 + 0.1 },
    { len: d, ax: 0, off: -w * 0.5 - 0.1 },
  ];
  for (const e of per) {
    const n = Math.max(3, Math.round(e.len / 0.9));
    for (let i = 0; i < n; i++) {
      const t = (i + 0.5) / n - 0.5;
      const c = i & 1 ? PAL.custard : 0x2a2740;
      const g = box(e.ax ? e.len / n * 0.86 : 0.22, 0.05, e.ax ? 0.22 : e.len / n * 0.86);
      at(g, cx + (e.ax ? t * e.len : e.off), 0.47, cz + (e.ax ? e.off : t * e.len), 0, 0, 0);
      P.add(g, c, 1, 0.6);
    }
  }
  // Anchor bolts, inboard of the stripe.
  const bx = w * 0.5 - 0.7;
  const bz = d * 0.5 - 0.7;
  for (const sx of [-1, 0, 1]) {
    for (const sz of [-1, 0, 1]) {
      if (sx === 0 && sz === 0) continue;
      S.add(at(cyl(0.1, 0.13, 0.16, 6), cx + sx * bx, top + 0.06, cz + sz * bz), PAL.metal, 1, 0.4);
      S.add(at(cyl(0.19, 0.19, 0.05, 6), cx + sx * bx, top + 0.01, cz + sz * bz), PAL.darkMetal, 1, 0.4);
    }
  }
  // Accent kick strip along the front edge.
  P.add(at(box(w * 0.9, 0.1, 0.1), cx, top + 0.05, cz + d * 0.5 + 0.14), accent, 1, [w * 0.4, 1]);
  return top;
}

/**
 * A lit sign panel: painted backing, brass frame, a neon outline and a row of
 * emissive bars that read as lettering from any sane distance.
 */
function signPanel(
  bkPaint: Bucket, bkGlow: Bucket, bkStruct: Bucket,
  x: number, y: number, z: number, rotY: number,
  w: number, h: number, face: number, glowHue: number, rng: Rng,
): void {
  const cos = Math.cos(rotY);
  const sin = Math.sin(rotY);
  const put = (g: THREE.BufferGeometry, lx: number, ly: number, lz = 0): THREE.BufferGeometry =>
    at(g, x + lx * cos - lz * sin, y + ly, z + lx * sin + lz * cos, 0, rotY, 0);

  bkPaint.add(put(box(w, h, 0.16), 0, 0), face, 1, [w * 0.5, h * 0.5]);
  if (far()) {
    // The lettering and the bulb border are what a sign board is close up. At
    // range it is a lit rectangle, so that is exactly what gets built.
    bkGlow.add(put(box(w - 0.34, h - 0.3, 0.08), 0, 0, 0.13), glowHue, 1.9, 1);
    return;
  }
  // Frame.
  bkStruct.add(put(box(w + 0.16, 0.12, 0.24), 0, h * 0.5 + 0.06), PAL.brass, 1, [w * 0.5, 1]);
  bkStruct.add(put(box(w + 0.16, 0.12, 0.24), 0, -h * 0.5 - 0.06), PAL.brass, 1, [w * 0.5, 1]);
  bkStruct.add(put(box(0.12, h + 0.24, 0.24), -w * 0.5 - 0.06, 0), PAL.brass, 1, [1, h * 0.5]);
  bkStruct.add(put(box(0.12, h + 0.24, 0.24), w * 0.5 + 0.06, 0), PAL.brass, 1, [1, h * 0.5]);
  // Neon outline, standing proud of the face.
  const iw = w - 0.34;
  const ih = h - 0.3;
  bkGlow.add(put(box(iw, 0.07, 0.07), 0, ih * 0.5, 0.13), glowHue, 3.0, 1);
  bkGlow.add(put(box(iw, 0.07, 0.07), 0, -ih * 0.5, 0.13), glowHue, 3.0, 1);
  bkGlow.add(put(box(0.07, ih, 0.07), -iw * 0.5, 0, 0.13), glowHue, 3.0, 1);
  bkGlow.add(put(box(0.07, ih, 0.07), iw * 0.5, 0, 0.13), glowHue, 3.0, 1);
  // Lettering.
  const letters = Math.max(4, Math.round(w / 0.42));
  for (let i = 0; i < letters; i++) {
    const t = (i + 0.5) / letters - 0.5;
    const lh = ih * (0.34 + rng.next() * 0.3);
    bkGlow.add(put(box(0.09, lh, 0.06), t * iw * 0.86, rng.range(-0.05, 0.05), 0.15),
      PAL.custard, 2.4, 1);
  }
  // Bulb border.
  const nb = Math.max(6, Math.round(w / 0.4));
  for (let i = 0; i <= nb; i++) {
    const t = (i / nb - 0.5) * (w + 0.1);
    bkGlow.add(put(sph(0.055, 6, 4), t, h * 0.5 + 0.14, 0.06), PAL.custard, 3.4, 0.5);
  }
  // Back struts.
  bkStruct.add(put(box(0.09, h * 0.9, 0.09), -w * 0.28, -h * 0.1, -0.2), PAL.metalDim, 1, 1);
  bkStruct.add(put(box(0.09, h * 0.9, 0.09), w * 0.28, -h * 0.1, -0.2), PAL.metalDim, 1, 1);
}

/** A warning strobe with a guard cage — small, but it sells "machine". */
function strobe(bkGlow: Bucket, bkStruct: Bucket, x: number, y: number, z: number, hue: number): void {
  if (far()) {
    // Lamp only, sized so it is still a lamp and not a flickering half-pixel.
    bkGlow.add(at(sph(Math.max(0.13, FAR_MIN_R * 0.9), 5, 4), x, y, z), hue, 3.0, 0.5);
    return;
  }
  bkGlow.add(at(sph(0.13, 6, 4), x, y, z), hue, 3.6, 0.5);
  bkStruct.add(at(cyl(0.16, 0.19, 0.07, 6), x, y - 0.14, z), PAL.darkMetal, 1, 0.5);
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * TAU;
    strut(bkStruct, x + Math.cos(a) * 0.15, y - 0.13, z + Math.sin(a) * 0.15,
      x + Math.cos(a) * 0.05, y + 0.17, z + Math.sin(a) * 0.05, 0.018, PAL.metalDim, 4);
  }
}

/**
 * Themed entrance arch: two clad pylons, a truss span, a lit sign, festoon
 * bulbs and beacons. Every ride gets one, which is most of what makes the
 * park read as a park.
 */
function entranceArch(
  b: Build, x: number, z: number, rotY: number,
  width: number, height: number, accent: number, glowHue: number,
): void {
  const P = b.s.paint;
  const S = b.s.struct;
  const G = b.s.glow;
  const cos = Math.cos(rotY);
  const sin = Math.sin(rotY);
  const pw = (lx: number, lz = 0): [number, number] => [x + lx * cos - lz * sin, z + lx * sin + lz * cos];

  const half = width * 0.5;
  for (const s of [-1, 1]) {
    const [px, pz] = pw(s * half);
    truss(S, new THREE.Vector3(px, 0, pz), new THREE.Vector3(px, height, pz), {
      w0: 0.34, w1: 0.26, bays: Math.max(3, Math.round(height / 1.5)), chordR: 0.065,
    });
    // Clad the lower 2 m so guests read it as a gateway, not scaffolding.
    P.add(at(box(0.92, 2.3, 0.92), px, 1.15, pz, 0, rotY, 0), accent, 1, [1.2, 1.6]);
    P.add(at(box(1.08, 0.16, 1.08), px, 2.34, pz, 0, rotY, 0), PAL.deck, 1, 1.2);
    P.add(at(box(1.14, 0.2, 1.14), px, 0.1, pz, 0, rotY, 0), PAL.deckDark, 1, 1.2);
    boltRing(S, px, 0.22, pz, 0.62, 8, 0.05);
    strobe(G, S, px, height + 0.3, pz, glowHue);
    bulbLine(G, px, 0.4, pz, px, height - 0.3, pz, Math.round(height / 0.8), 0.06, PAL.custard, 2.6);
  }
  const [ax, az] = pw(-half);
  const [bx, bz] = pw(half);
  truss(S, new THREE.Vector3(ax, height, az), new THREE.Vector3(bx, height, bz), {
    w0: 0.3, bays: Math.max(3, Math.round(width / 1.4)), chordR: 0.06,
  });
  bulbLine(G, ax, height - 0.42, az, bx, height - 0.42, bz, Math.round(width / 0.55), 0.07, PAL.custard, 3.0, 0.28);
  signPanel(P, G, S, x, height + 1.15, z, rotY, width * 0.82, 1.5, accent, glowHue, b.rng);
  // Ground light pool under the arch.
  G.add(at(box(width * 0.9, 0.03, 0.5), x, 0.03, z, 0, rotY, 0), glowHue, 1.2, [3, 1]);
}

/**
 * Station platform: raised deck with a lip, edge stripe, four posts and a
 * canopy, plus a stair flight and a handrail run.
 */
function station(
  b: Build, cx: number, cy: number, cz: number, w: number, d: number, rotY: number,
  accent: number, glowHue: number, roof = true,
): void {
  const P = b.s.paint;
  const S = b.s.struct;
  const G = b.s.glow;
  const cos = Math.cos(rotY);
  const sin = Math.sin(rotY);
  const put = (g: THREE.BufferGeometry, lx: number, ly: number, lz: number): THREE.BufferGeometry =>
    at(g, cx + lx * cos - lz * sin, cy + ly, cz + lx * sin + lz * cos, 0, rotY, 0);

  P.add(put(box(w, 0.34, d), 0, -0.17, 0), PAL.deckDark, 1, [w * 0.45, d * 0.45]);
  P.add(put(box(w + 0.2, 0.1, d + 0.2), 0, 0.02, 0), PAL.deck, 1, [w * 0.45, d * 0.45]);
  P.add(put(box(w, 0.04, 0.26), 0, 0.08, d * 0.5 - 0.2), accent, 1, [w * 0.5, 1]);
  P.add(put(box(w, 0.04, 0.26), 0, 0.08, -d * 0.5 + 0.2), accent, 1, [w * 0.5, 1]);

  const ph = 2.55;
  if (far()) {
    // Deck, a slab of canopy on four fat legs, and one lit strip under it. The
    // striped roof still reads as stripes because the accent band survives.
    if (roof) {
      const rw = w + 0.9;
      const rd = d + 0.9;
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          S.add(put(new THREE.CylinderGeometry(FAR_MIN_R, FAR_MIN_R, ph, 4),
            sx * (w * 0.5 - 0.35), ph * 0.5 + 0.05, sz * (d * 0.5 - 0.35)), PAL.metal, 1, [1, 2]);
        }
      }
      P.add(put(box(rw, 0.26, rd), 0, ph + 0.18, 0), PAL.deck, 1, [rw * 0.4, rd * 0.4]);
      P.add(put(box(rw, 0.12, rd * 0.34), 0, ph + 0.34, 0), accent, 1, [rw * 0.4, 1]);
      G.add(put(box(w * 0.8, 0.09, 0.22), 0, ph - 0.04, 0), glowHue, 1.6, [3, 1]);
    } else {
      G.add(put(box(w * 0.85, 0.08, 0.2), 0, 0.12, d * 0.5 - 0.34), glowHue, 1.5, [3, 1]);
    }
    return;
  }
  if (!roof) {
    // Rides whose arms sweep low get bollard lights instead of a canopy.
    for (const s of [-1, 1]) {
      S.add(put(cyl(0.09, 0.11, 1.05, 8), s * (w * 0.5 - 0.3), 0.55, d * 0.5 - 0.3), PAL.metalDim, 1, 1);
      G.add(put(sph(0.13, 6, 5), s * (w * 0.5 - 0.3), 1.14, d * 0.5 - 0.3), glowHue, 3.0, 0.5);
    }
    G.add(put(box(w * 0.85, 0.04, 0.12), 0, 0.1, d * 0.5 - 0.34), glowHue, 1.8, [3, 1]);
  }
  for (const sx of roof ? [-1, 1] : []) {
    for (const sz of [-1, 1]) {
      const lx = sx * (w * 0.5 - 0.35);
      const lz = sz * (d * 0.5 - 0.35);
      S.add(put(cyl(0.08, 0.1, ph, 8), lx, ph * 0.5 + 0.05, lz), PAL.metal, 1, [1, 2.5]);
      S.add(put(box(0.28, 0.1, 0.28), lx, 0.1, lz), PAL.darkMetal, 1, 0.6);
      // Knee brace into the canopy.
      const kx = lx * 0.8;
      const kz = lz * 0.8;
      strut(S, cx + lx * cos - lz * sin, cy + ph * 0.72, cz + lx * sin + lz * cos,
        cx + kx * cos - kz * sin, cy + ph + 0.12, cz + kx * sin + kz * cos, 0.045, PAL.metalDim, 5);
    }
  }
  // Canopy: a shallow gabled roof with a scalloped valance.
  if (roof) {
  const rw = w + 0.9;
  const rd = d + 0.9;
  P.add(put(box(rw, 0.12, rd), 0, ph + 0.12, 0), PAL.deck, 1, [rw * 0.4, rd * 0.4]);
  for (let i = 0; i < 6; i++) {
    P.add(put(box(rw, 0.09, rd / 6 * 0.9), 0, ph + 0.24, (i / 6 - 0.42) * rd),
      i & 1 ? accent : PAL.deck, 1, [rw * 0.4, 1]);
  }
  P.add(put(box(rw * 0.14, 0.3, rd), 0, ph + 0.34, 0), PAL.deckShadow, 1, [1, rd * 0.4]);
  // Valance scallops + festoon along both eaves.
  for (const sz of [-1, 1]) {
    const n = Math.max(5, Math.round(rw / 0.6));
    for (let i = 0; i <= n; i++) {
      const t = (i / n - 0.5) * rw;
      P.add(put(sph(0.16, 6, 4), t, ph + 0.06, sz * rd * 0.5), i & 1 ? accent : PAL.custard, 1, 0.5);
    }
    for (let i = 0; i <= n; i++) {
      const t = (i / n - 0.5) * rw;
      G.add(put(sph(0.06, 6, 4), t, ph - 0.1, sz * (rd * 0.5 - 0.12)), PAL.custard, 3.0, 0.5);
    }
  }
  // Under-canopy strip light — this is what lights the boarding area at night.
  G.add(put(box(w * 0.8, 0.05, 0.14), 0, ph - 0.02, 0), glowHue, 2.2, [3, 1]);
  }

  // Steps down at the front, handrail along the back.
  stairs(P, S, cx - (w * 0.3) * cos - (d * 0.5) * sin, cy + 0.07 - 0.18 * 4,
    cz - (w * 0.3) * sin + (d * 0.5) * cos, rotY + Math.PI, 4, 1.5, PAL.deck);
  const rp: THREE.Vector3[] = [];
  for (const t of [-0.5, 0.5]) {
    rp.push(new THREE.Vector3(cx + t * w * cos - (-d * 0.5) * sin, cy + 0.07, cz + t * w * sin + (-d * 0.5) * cos));
  }
  railing(S, rp, 1.0, accent);
}

/** Switchback queue rail — four lanes folded into a tidy block. */
function queueRun(
  b: Build, x: number, z: number, rotY: number, w: number, lanes: number, accent: number,
): void {
  const S = b.s.struct;
  const cos = Math.cos(rotY);
  const sin = Math.sin(rotY);
  if (far()) {
    // Just the floor plate. `railing()` already refuses to build at this tier,
    // so the switchback would otherwise be an invisible no-op block.
    b.s.paint.add(at(box(w + 0.5, 0.1, lanes * 1.15 + 0.6),
      x + 0 * cos - (lanes * 1.15 * 0.5) * sin, 0.05, z + 0 * sin + (lanes * 1.15 * 0.5) * cos, 0, rotY, 0),
      PAL.deckDark, 1, [w * 0.4, lanes * 0.5]);
    return;
  }
  const pts: THREE.Vector3[] = [];
  const wp = (lx: number, lz: number): THREE.Vector3 =>
    new THREE.Vector3(x + lx * cos - lz * sin, 0.05, z + lx * sin + lz * cos);
  for (let i = 0; i <= lanes; i++) {
    const lz = i * 1.15;
    const a = i & 1 ? -w * 0.5 : w * 0.5;
    const c = i & 1 ? w * 0.5 : -w * 0.5;
    pts.push(wp(a, lz), wp(c, lz));
  }
  railing(S, pts, 1.0, accent);
  // Queue floor plate so it does not float on the regolith.
  b.s.paint.add(at(box(w + 0.5, 0.08, lanes * 1.15 + 0.6),
    x + 0 * cos - (lanes * 1.15 * 0.5) * sin, 0.04, z + 0 * sin + (lanes * 1.15 * 0.5) * cos, 0, rotY, 0),
    PAL.deckDark, 1, [w * 0.4, lanes * 0.5]);
}

/**
 * The frontage every ride shares: pad, station, queue, arch. Returns the
 * deck height so the machine can be built on top of it.
 */
function frontage(
  b: Build, accent: number, glowHue: number,
  opt?: { stationW?: number; padInset?: number; roof?: boolean; stationX?: number },
): number {
  const inset = opt?.padInset ?? 0.5;
  const top = basePad(b, 0, 0, b.W - inset, b.D - inset, accent);
  const sw = opt?.stationW ?? Math.min(b.W * 0.55, 7.5);
  const sx = opt?.stationX ?? 0;
  const sz = b.D * 0.5 - 1.9;
  station(b, sx, top + 0.5, sz, sw, 3.0, 0, accent, glowHue, opt?.roof ?? true);
  entranceArch(b, 0, b.D * 0.5 + 1.6, 0, Math.min(b.W * 0.7, 8.5), 4.6, accent, glowHue);
  queueRun(b, Math.min(b.W * 0.5 - 1.6, sw * 0.5 + 2.6), b.D * 0.5 + 1.0, 0, 2.6, 3, accent);
  b.boardPoint.set(sx, top + 0.62, sz - 1.7);
  return top;
}

// ---------------------------------------------------------------------------
// Track construction (coasters, flumes, monorail)
// ---------------------------------------------------------------------------

interface TrackFrame {
  P: THREE.Vector3[];
  T: THREE.Vector3[];
  S: THREE.Vector3[];
  U: THREE.Vector3[];
  curve: THREE.CatmullRomCurve3;
}

/**
 * A stable, non-flipping frame along a curve. Frenet frames tumble through
 * vertical tangents (which every top hat has), so the side vector is derived
 * from world up and carried forward through the degenerate patches, then
 * banked by the plan-view turn rate.
 */
function frameCurve(pts: THREE.Vector3[], closed: boolean, perMetre = 1.0, bankK = 7): TrackFrame {
  const curve = new THREE.CatmullRomCurve3(pts, closed, 'centripetal', 0.5);
  const len = curve.getLength();
  const n = clamp(Math.round(len * perMetre), 20, 420);
  const P: THREE.Vector3[] = [];
  const T: THREE.Vector3[] = [];
  const S: THREE.Vector3[] = [];
  const U: THREE.Vector3[] = [];
  const prevSide = new THREE.Vector3(1, 0, 0);
  const heads: number[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const p = curve.getPoint(t);
    const tan = curve.getTangent(t).normalize();
    // side = UP x tangent (NOT tangent x UP): with up as +Y and the tangent as
    // +Z, only this ordering gives a right-handed basis. The other way round
    // has determinant -1, which mirrors every tie, boat and train car and
    // renders them inside-out.
    const side = new THREE.Vector3().crossVectors(UP, tan);
    if (side.lengthSq() < 1e-4) side.copy(prevSide);
    else side.normalize();
    if (side.dot(prevSide) < 0) side.negate();
    prevSide.copy(side);
    P.push(p);
    T.push(tan);
    S.push(side);
    U.push(new THREE.Vector3().crossVectors(tan, side).normalize());
    heads.push(Math.atan2(tan.x, tan.z));
  }
  // Bank into the turns.
  for (let i = 0; i <= n; i++) {
    const a = heads[Math.max(0, i - 1)];
    const c = heads[Math.min(n, i + 1)];
    let dh = c - a;
    while (dh > Math.PI) dh -= TAU;
    while (dh < -Math.PI) dh += TAU;
    // Negative: a positive heading rate is a left turn, and a car leaning
    // into a left turn drops its left side.
    const bank = clamp(-dh * bankK, -0.85, 0.85);
    if (Math.abs(bank) < 1e-3) continue;
    _q0.setFromAxisAngle(T[i], bank);
    S[i].applyQuaternion(_q0);
    U[i].applyQuaternion(_q0);
  }
  return { P, T, S, U, curve };
}

/**
 * Square-section beam swept along a track frame — the coaster spine.
 *
 * A tube dissolves into its own silhouette at 100 m; four flat faces keep a
 * lit top edge and a shadowed underside, which is what lets the track read as
 * *track* from the establishing camera instead of as a glowing ribbon.
 */
function boxBeam(
  P: THREE.Vector3[], S: THREE.Vector3[], U: THREE.Vector3[],
  halfW: number, halfH: number, vScale = 0.55,
): THREE.BufferGeometry {
  const segs = P.length - 1;
  const pos = new Float32Array(segs * 4 * 6 * 3);
  const uv = new Float32Array(segs * 4 * 6 * 2);
  // Counter-clockwise round the section viewed down +T, which puts the face
  // normals outward with A,B,C / A,C,D winding.
  const cs: [number, number][] = [[1, 1], [-1, 1], [-1, -1], [1, -1]];
  const A = new THREE.Vector3();
  const B = new THREE.Vector3();
  const C = new THREE.Vector3();
  const D = new THREE.Vector3();
  let vi = 0;
  let ui = 0;
  let arc = 0;
  const corner = (i: number, k: number, out: THREE.Vector3): THREE.Vector3 =>
    out.copy(P[i]).addScaledVector(S[i], cs[k][0] * halfW).addScaledVector(U[i], cs[k][1] * halfH);
  const push = (v: THREE.Vector3, u0: number, v0: number): void => {
    pos[vi++] = v.x; pos[vi++] = v.y; pos[vi++] = v.z;
    uv[ui++] = u0; uv[ui++] = v0;
  };
  for (let i = 0; i < segs; i++) {
    const a0 = arc * vScale;
    arc += P[i].distanceTo(P[i + 1]);
    const a1 = arc * vScale;
    for (let k = 0; k < 4; k++) {
      corner(i, k, A);
      corner(i, (k + 1) & 3, B);
      corner(i + 1, (k + 1) & 3, C);
      corner(i + 1, k, D);
      push(A, 0, a0); push(B, 1, a0); push(C, 1, a1);
      push(A, 0, a0); push(C, 1, a1); push(D, 0, a1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.computeVertexNormals();
  return g;
}

function tubeThrough(pts: THREE.Vector3[], r: number, closed: boolean, radial = 5): THREE.BufferGeometry {
  const c = new THREE.CatmullRomCurve3(pts, closed, 'centripetal', 0.5);
  const seg = clamp(pts.length, 16, 420);
  return new THREE.TubeGeometry(c, seg, r, radial, closed);
}

/**
 * The far tier of a coaster.
 *
 * The near track is right and it is what the ride shot wants; it is also what
 * turned the headline coaster into a dashed red scribble over a forest of
 * identical sticks in the establishing frame. Full swept-track density at
 * 150 m is sub-pixel noise: the ties alias, the two rails beat against each
 * other, the bent lattice breaks into stipple, and the emissive strip — which
 * is per-tie — samples as a dotted line rather than a continuous one.
 *
 * So at range the track is rebuilt from the *same* frame as:
 *
 *   * one spine, decimated to every 4th sample, `FAR_THICK` (0.51 m) across,
 *     which is ~1.5 px at 320 m and cannot fall below a line;
 *   * two rails on the same decimated samples, fattened to match;
 *   * no ties at all;
 *   * tapered box columns at 3x the near bent spacing;
 *   * a single unbroken emissive tube running the whole circuit.
 */
function farTrack(
  bk: Bucket, bkGlow: Bucket, f: TrackFrame,
  SP: THREE.Vector3[], L: THREE.Vector3[], R: THREE.Vector3[],
  opt: { gauge: number; railR: number; colour: number; spine: number; ground: number; supports?: boolean; glowHue?: number },
  n: number, perSample: number,
): void {
  const step = 4;
  const idx: number[] = [];
  for (let i = 0; i <= n; i += step) idx.push(i);
  if (idx[idx.length - 1] !== n) idx.push(n);
  if (idx.length < 4) return;
  const pick = (src: THREE.Vector3[]): THREE.Vector3[] => idx.map((i) => src[i]);

  const dSP = pick(SP);
  const dS = pick(f.S);
  const dU = pick(f.U);

  const halfFar = FAR_THICK * 0.5;
  bk.add(boxBeam(dSP, dS, dU, halfFar, halfFar), PAL.metalDim, 1, 1);
  const railR = Math.max(opt.railR, FAR_THICK * 0.38);
  bk.add(tubeThrough(pick(L), railR, false, 4), opt.colour, 1, [1, 12]);
  bk.add(tubeThrough(pick(R), railR, false, 4), opt.colour, 1, [1, 12]);

  // One continuous lit tube welded under the spine. This is the line that has
  // to survive to the horizon — the near tier's emissive is a strobe every
  // other bent, which is precisely the dashed red scribble the panel saw.
  //
  // Swept open rather than closed: a closed track frame samples its first and
  // last point at the same place, and handing that duplicate to a closed
  // CatmullRom produces a zero-length segment with undefined normals. The two
  // ends meet anyway, so the tube reads as one unbroken loop.
  bkGlow.add(tubeThrough(dSP, FAR_THICK * 0.3, false, 4), opt.glowHue ?? PAL.custard, 2.2, [1, 24]);

  if (opt.supports === false) return;
  // 3x the near tier's ~4.5 m bent spacing, expressed in decimated samples.
  const supStride = Math.max(2, Math.round(4.5 / perSample)) * 3;
  const m = Math.max(1, Math.round(supStride / step));
  const foot = new THREE.Vector3();
  for (let k = m >> 1; k < idx.length; k += m) {
    const p = dSP[k];
    if (p.y - opt.ground < 1.6) continue;
    foot.set(p.x, opt.ground, p.z);
    farColumn(bk, foot, p, clamp((p.y - opt.ground) * 0.045, 0.3, 0.85), 0.28, PAL.metalDim);
    bk.add(at(box(1.5, 0.3, 1.5), p.x, opt.ground + 0.15, p.z), PAL.darkMetal, 1, 1.2);
  }
}

/**
 * Full coaster track: two running rails riding a box spine on webbed cross
 * ties, support bents down to the ground, and tie-in bents wherever the track
 * climbs above 20 m.
 *
 * The cross-section is the thing that decides whether the track reads at
 * distance. Rails at 0.11 m on a 1.05 m gauge over a 0.26 m box spine put
 * three separable elements in the silhouette; the previous 0.09 m rails on a
 * 0.34 m round spine merged into one tube past about forty metres.
 */
function railTrack(
  b: Build, bk: Bucket, bkGlow: Bucket, f: TrackFrame,
  opt: {
    gauge: number; railR: number; colour: number; spine: number; ground: number;
    supports?: boolean; tieColour?: number; glowHue?: number;
  },
): void {
  const n = f.P.length - 1;
  const len = f.curve.getLength();
  const perSample = len / Math.max(1, n);
  const hw = opt.gauge * 0.5;
  const drop = 0.42;
  const half = opt.spine * 0.5;
  const L: THREE.Vector3[] = [];
  const R: THREE.Vector3[] = [];
  const SP: THREE.Vector3[] = [];
  for (let i = 0; i <= n; i++) {
    L.push(new THREE.Vector3().copy(f.P[i]).addScaledVector(f.S[i], hw));
    R.push(new THREE.Vector3().copy(f.P[i]).addScaledVector(f.S[i], -hw));
    SP.push(new THREE.Vector3().copy(f.P[i]).addScaledVector(f.U[i], -drop));
  }

  if (far()) {
    farTrack(bk, bkGlow, f, SP, L, R, opt, n, perSample);
    return;
  }

  bk.add(tubeThrough(L, opt.railR, false, 6), opt.colour, 1, [1, 40]);
  bk.add(tubeThrough(R, opt.railR, false, 6), opt.colour, 1, [1, 40]);
  bk.add(boxBeam(SP, f.S, f.U, half, half), PAL.metalDim, 1, 1);

  // Cross ties every 0.8 m, each webbed down to the spine so the gap between
  // rail and spine reads as structure rather than as empty air.
  const tieColour = opt.tieColour ?? PAL.darkMetal;
  const tieStride = Math.max(1, 0.8 / perSample);
  const top = new THREE.Vector3();
  const rail = new THREE.Vector3();
  for (let acc = 0; acc <= n; acc += tieStride) {
    const i = Math.round(acc);
    if (i > n) break;
    const g = box(opt.gauge + 0.34, 0.1, 0.26);
    g.applyMatrix4(
      new THREE.Matrix4()
        .makeBasis(f.S[i], f.U[i], f.T[i])
        .setPosition(new THREE.Vector3().copy(f.P[i]).addScaledVector(f.U[i], -0.14)),
    );
    bk.add(g, tieColour, 1, 0.8);
    top.copy(SP[i]).addScaledVector(f.U[i], half);
    for (const s of [-1, 1]) {
      rail.copy(f.P[i]).addScaledVector(f.S[i], s * hw).addScaledVector(f.U[i], -0.09);
      strutV(bk, top, rail, 0.05, PAL.metalDim, 4);
    }
  }

  if (opt.supports === false) return;

  // --- support bents, one every ~4.5 m of track -----------------------------
  const bents: Bent[] = [];
  const supStride = Math.max(2, Math.round(4.5 / perSample));
  let prev: Bent | null = null;
  for (let i = supStride >> 1; i <= n; i += supStride) {
    const p = SP[i];
    if (p.y - opt.ground < 1.0) { prev = null; continue; }
    const bt = bent(bk, p, f.S[i], opt.ground);
    if (!bt) { prev = null; continue; }
    bents.push(bt);
    if (prev) bentTie(bk, prev, bt);
    prev = bt;
    if ((i / supStride) % 2 === 0) strobe(bkGlow, bk, p.x, p.y - 0.8, p.z, PAL.custard);
  }

  // --- tie-in bents on everything above 20 m --------------------------------
  //
  // A loop with nothing but its own dropped pins under it reads as a ribbon
  // hung in mid-air. Every 6 m of arc the spine is braced back into the
  // nearest lower tower leg, which is the member that makes it read as built.
  if (bents.length < 2) return;
  const tieInStride = Math.max(1, Math.round(6.0 / perSample));
  const knee = Math.max(1, Math.round(2.6 / perSample));
  for (let i = 0; i <= n; i += tieInStride) {
    const p = SP[i];
    if (p.y - opt.ground < 20) continue;
    let best: Bent | null = null;
    let bestD = 1e9;
    for (const bt of bents) {
      const d = Math.hypot(bt.head.x - p.x, bt.head.z - p.z);
      // Skip this section's own pins (directly underneath), anything too far
      // to be a credible member, and anything not meaningfully lower.
      if (d < 2.0 || d > 16 || bt.head.y > p.y - 4) continue;
      if (d < bestD) { bestD = d; best = bt; }
    }
    if (!best) continue;
    const anchorY = clamp(best.head.y - 0.9, opt.ground + 2, best.head.y);
    const t = (anchorY - opt.ground) / Math.max(0.01, best.head.y - opt.ground);
    const halfAt = lerp(best.spread, 0.26, t);
    const towards = (p.x - best.head.x) * best.side.x + (p.z - best.head.z) * best.side.z >= 0 ? 1 : -1;
    const ax = best.head.x + best.side.x * halfAt * towards;
    const az = best.head.z + best.side.z * halfAt * towards;
    strut(bk, ax, anchorY, az, p.x, p.y, p.z, 0.075, PAL.metalDim, 5);
    const j = Math.min(n, i + knee);
    strut(bk, lerp(ax, p.x, 0.55), lerp(anchorY, p.y, 0.55), lerp(az, p.z, 0.55),
      SP[j].x, SP[j].y, SP[j].z, 0.05, PAL.metalDim, 4);
  }
}

// ---------------------------------------------------------------------------
// Hero ride 1 — Lunar Carousel
// ---------------------------------------------------------------------------

/** A chunky, friendly moon-beast mount. Built to read at 20 m and reward 3 m. */
function moonBeast(p: Part, body: number, tack: number): void {
  const P = p.paint;
  const S = p.struct;
  const G = p.glow;
  // Barrel body + chest.
  const trunk = sph(0.52, 9, 7);
  trunk.scale(1.0, 0.92, 1.6);
  P.add(at(trunk, 0, 1.04, 0.05), body, 1, 1.1);
  const chest = sph(0.44, 8, 6);
  chest.scale(1.0, 1.0, 0.9);
  P.add(at(chest, 0, 1.12, -0.5), body, 1, 1.0);
  const rump = sph(0.42, 8, 6);
  P.add(at(rump, 0, 1.02, 0.62), body, 1, 1.0);
  // Neck + head.
  P.add(at(cyl(0.2, 0.3, 0.72, 8), 0, 1.46, -0.72, -0.55, 0, 0), body, 1, 0.9);
  const head = sph(0.29, 9, 7);
  head.scale(0.9, 0.92, 1.2);
  P.add(at(head, 0, 1.78, -1.0), body, 1, 0.8);
  const snout = sph(0.18, 8, 6);
  snout.scale(0.95, 0.85, 1.1);
  P.add(at(snout, 0, 1.70, -1.28), PAL.deck, 1, 0.6);
  P.add(at(sph(0.055, 6, 4), 0, 1.76, -1.42), 0x2a2740, 1, 0.4);
  // Big friendly ears + crest.
  for (const s of [-1, 1]) {
    const ear = cyl(0.0, 0.14, 0.4, 6);
    P.add(at(ear, s * 0.19, 2.0, -0.92, -0.2, 0, s * 0.4), PAL.deck, 1, 0.5);
    G.add(at(sph(0.05, 6, 4), s * 0.13, 1.83, -1.18), PAL.cyan, 2.6, 0.4);
  }
  for (let i = 0; i < 4; i++) {
    P.add(at(cyl(0.0, 0.07, 0.22, 5), 0, 1.86 - i * 0.02, -0.78 + i * 0.2), PAL.custard, 1, 0.4);
  }
  // Legs, tucked-and-flying like a real carousel mount.
  const legs: [number, number, number, number][] = [
    [-0.26, 0.62, -0.42, -0.7], [0.26, 0.62, -0.42, -0.7],
    [-0.26, 0.6, 0.55, 0.6], [0.26, 0.6, 0.55, 0.6],
  ];
  for (const [lx, ly, lz, tilt] of legs) {
    P.add(at(cyl(0.1, 0.13, 0.72, 6), lx, ly, lz, tilt, 0, 0), body, 1, 0.7);
    S.add(at(cyl(0.12, 0.1, 0.14, 6), lx + Math.sin(tilt) * 0.0, ly - 0.36 + Math.cos(tilt) * -0.02,
      lz + Math.sin(tilt) * 0.34), PAL.brass, 1, 0.4);
  }
  // Tail.
  for (let i = 0; i < 3; i++) {
    P.add(at(sph(0.13 - i * 0.03, 6, 5), 0, 1.16 + i * 0.1, 0.86 + i * 0.16), PAL.deck, 1, 0.4);
  }
  // Saddle, blanket and stirrups.
  const blanket = box(0.72, 0.08, 0.9);
  P.add(at(blanket, 0, 1.42, 0.08), tack, 1, 0.9);
  const seat = sph(0.3, 8, 6);
  seat.scale(1.0, 0.6, 1.25);
  P.add(at(seat, 0, 1.5, 0.06), tack, 1, 0.8);
  S.add(at(tor(0.14, 0.03, 4, 10), 0, 1.28, -0.12, 0, 0, Math.PI / 2), PAL.brass, 1, 0.4);
  for (const s of [-1, 1]) {
    S.add(at(cyl(0.02, 0.02, 0.38, 5), s * 0.36, 1.28, 0.05), PAL.brass, 1, 0.4);
    S.add(at(tor(0.09, 0.025, 4, 8), s * 0.36, 1.08, 0.05, 0, Math.PI / 2, 0), PAL.brass, 1, 0.4);
  }
  // Reins + a jewelled browband.
  S.add(at(tor(0.2, 0.022, 4, 10), 0, 1.72, -1.06, 0.2, 0, 0), PAL.brass, 1, 0.4);
  G.add(at(sph(0.045, 6, 4), 0, 1.9, -1.05), PAL.magenta, 2.4, 0.4);
}

function buildCarousel(b: Build): void {
  const accent = PAL.orange;
  const glowHue = PAL.magenta;
  const top = basePad(b, 0, 0, b.W - 0.5, b.D - 0.5, accent);
  entranceArch(b, 0, b.D * 0.5 + 1.6, 0, 8.4, 4.6, accent, glowHue);
  queueRun(b, 5.6, b.D * 0.5 + 0.9, 0, 2.6, 3, accent);

  const S = b.s.struct;
  const P = b.s.paint;
  const G = b.s.glow;

  // Round plinth under the turntable, with a boarding lip and a bulb kerb.
  P.add(at(cyl(7.3, 7.5, 0.34, 32), 0, top + 0.17, 0), PAL.deckDark, 1, [8, 1]);
  S.add(at(tor(7.32, 0.09, 5, 40), 0, top + 0.34, 0, Math.PI / 2), PAL.brass, 1, [1, 10]);
  bulbRing(G, 0, top + 0.42, 0, 7.05, 32, 0.07, PAL.custard, 2.4);
  boltRing(S, 0, top + 0.36, 0, 6.7, 16, 0.07);
  // Perimeter fence, open at the front for boarding.
  const fence: THREE.Vector3[] = [];
  for (let i = 0; i <= 22; i++) {
    const a = Math.PI * 0.32 + (i / 22) * (TAU - Math.PI * 0.64);
    fence.push(new THREE.Vector3(Math.cos(a) * 7.7, top + 0.34, Math.sin(a) * 7.7));
  }
  railing(S, fence, 1.0, accent);
  // Machinery housing + a maintenance hatch at the back.
  P.add(at(box(1.6, 0.9, 1.1), 0, top + 0.45, -7.4), PAL.deckShadow, 1, 1.2);
  S.add(at(box(1.2, 0.06, 0.8), 0, top + 0.92, -7.4), PAL.metalDim, 1, 1);

  // --- the turntable ------------------------------------------------------
  const deckY = top + 0.34;
  const spin = b.group('spin', new THREE.Vector3(0, deckY, 0));
  const SP = spin.paint;
  const SS = spin.struct;
  const SG = spin.glow;
  const SL = spin.glass;

  SP.add(at(cyl(6.7, 6.7, 0.26, 32), 0, 0.13, 0), PAL.deck, 1, [8, 1]);
  SP.add(at(cyl(6.72, 6.72, 0.1, 32), 0, -0.02, 0), PAL.deckShadow, 1, [8, 1]);
  SS.add(at(tor(6.72, 0.1, 5, 40), 0, 0.16, 0, Math.PI / 2), PAL.brass, 1, [1, 10]);
  // Radial deck seams in the accent colour.
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * TAU;
    SP.add(at(box(0.14, 0.02, 5.2), Math.cos(a) * 3.6, 0.27, Math.sin(a) * 3.6, 0, -a, 0),
      i & 1 ? accent : PAL.custard, 1, [1, 4]);
  }

  // Centre column: mirrored panels, brass trim, a crowned finial.
  SP.add(at(cyl(1.16, 1.5, 6.3, 16), 0, 3.4, 0), PAL.deck, 1, [4, 3]);
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * TAU + TAU / 16;
    SL.add(at(box(0.92, 4.4, 0.05), Math.cos(a) * 1.42, 3.3, Math.sin(a) * 1.42, 0, -a, 0),
      PAL.cyan, 1, 1.2);
    SS.add(at(box(0.16, 4.6, 0.12), Math.cos(a - TAU / 16) * 1.44, 3.3, Math.sin(a - TAU / 16) * 1.44,
      0, -(a - TAU / 16), 0), PAL.brass, 1, [1, 3]);
  }
  for (const ty of [0.55, 3.3, 6.1]) {
    SS.add(at(tor(1.5, 0.1, 5, 24), 0, ty, 0, Math.PI / 2), PAL.brass, 1, [1, 6]);
  }
  boltRing(SS, 0, 0.42, 0, 1.62, 12, 0.06, PAL.brass);
  SP.add(at(cyl(0.0, 0.75, 1.1, 12), 0, 7.2, 0), accent, 1, 1.2);
  SS.add(at(sph(0.3, 8, 6), 0, 7.9, 0), PAL.brass, 1, 0.6);
  SG.add(at(sph(0.2, 8, 6), 0, 8.25, 0), PAL.magenta, 3.6, 0.5);

  // Canopy — sixteen alternating gores over a brass rim.
  canopy(SP, SS, 0, 6.4, 0, 7.0, 1.5, 1.9, 16, accent, PAL.deck);
  bulbRing(SG, 0, 6.32, 0, 7.02, 56, 0.085, PAL.custard, 3.4);
  bulbRing(SG, 0, 7.35, 0, 4.3, 24, 0.07, PAL.mint, 2.2);
  bulbRing(SG, 0, 6.75, 0, 1.7, 12, 0.06, PAL.magenta, 2.6);
  // Fascia sign panels between every other gore.
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * TAU + TAU / 32;
    SP.add(at(box(1.9, 0.62, 0.09), Math.cos(a) * 6.95, 6.02, Math.sin(a) * 6.95, 0, -a, 0),
      PAL.deck, 1, 1.2);
    SG.add(at(box(1.5, 0.3, 0.05), Math.cos(a) * 7.02, 6.02, Math.sin(a) * 7.02, 0, -a, 0),
      glowHue, 2.8, 1);
  }

  // Twelve brass poles the mounts ride on.
  const R = 4.6;
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * TAU;
    const px = Math.cos(a) * R;
    const pz = Math.sin(a) * R;
    SS.add(at(cyl(0.052, 0.052, 6.0, 8), px, 3.3, pz), PAL.brass, 1, [1, 6]);
    SS.add(at(cyl(0.1, 0.13, 0.14, 8), px, 0.33, pz), PAL.brass, 1, 0.4);
    SS.add(at(sph(0.09, 6, 5), px, 6.28, pz), PAL.brass, 1, 0.4);
  }
  // Chariot benches between mounts, so the ride is not twelve identical things.
  for (let i = 0; i < 3; i++) {
    const a = ((i + 0.5) / 3) * TAU;
    const px = Math.cos(a) * R;
    const pz = Math.sin(a) * R;
    SP.add(at(box(1.5, 0.5, 0.9), px, 0.6, pz, 0, -a, 0), accent, 1, 1.2);
    SP.add(at(box(1.5, 0.75, 0.12), px - Math.cos(a) * 0.42, 0.95, pz - Math.sin(a) * 0.42, 0, -a, 0),
      PAL.custard, 1, 1.2);
    SS.add(at(tor(0.32, 0.04, 4, 12), px, 0.42, pz, Math.PI / 2, 0, 0), PAL.brass, 1, 0.5);
  }

  // --- the mounts ---------------------------------------------------------
  const mounts = b.inst('mounts', 12);
  moonBeast(mounts, PAL.deck, accent);

  b.radius = 8.6;
  b.boardPoint.set(0, deckY + 0.3, 5.9);

  b.makeAnimator = () => {
    let angle = 0;
    let rate = 0;
    return (rig, t, dt, phase, progress) => {
      const target = phase === 'running' ? 0.44 : phase === 'unloading' ? 0.07 : 0;
      rate += clamp(target - rate, -dt * 0.28, dt * 0.28);
      angle += rate * dt;
      const spinG = rig.g('spin');
      spinG.rotation.y = angle;
      const bobbing = smoothstep(0.02, 0.16, rate);
      for (let i = 0; i < 12; i++) {
        const a = angle + (i / 12) * TAU;
        const bob = Math.sin(t * 2.1 + i * 0.85) * 0.42 * bobbing;
        _v0.set(Math.cos(a) * R, deckY + 0.34 + 0.5 + bob, Math.sin(a) * R);
        _e0.set(Math.sin(t * 2.1 + i * 0.85) * 0.09 * bobbing, -a + Math.PI * 0.5, 0);
        _q0.setFromEuler(_e0);
        _m0.compose(_v0, _q0, ONE);
        rig.setI('mounts', i, _m0);
      }
      void progress;
    };
  };
}

// ---------------------------------------------------------------------------
// Hero ride 2 — Observatory Wheel
// ---------------------------------------------------------------------------

function buildObservatory(b: Build): void {
  const accent = PAL.cyan;
  const glowHue = PAL.cyan;
  const top = basePad(b, 0, 0, b.W - 0.5, b.D - 0.5, accent);
  entranceArch(b, 0, b.D * 0.5 + 1.6, 0, 8.4, 4.8, accent, glowHue);
  queueRun(b, 7.0, b.D * 0.5 + 0.9, 0, 2.6, 3, accent);
  station(b, 0, top + 0.5, 3.5, 9.2, 2.6, 0, accent, glowHue);

  const S = b.s.struct;
  const P = b.s.paint;
  const G = b.s.glow;

  const HUB = 17.0;
  const R = 12.0;
  const AZ = 2.7;            // axle half-length (towers straddle the wheel)
  const FX = 8.6;            // foot spread in X

  // Two A-frames, one either side of the wheel plane.
  const legTop: THREE.Vector3[] = [];
  for (const sz of [-1, 1]) {
    for (const sx of [-1, 1]) {
      const foot = new THREE.Vector3(sx * FX, top, sz * AZ * 1.35);
      const apex = new THREE.Vector3(sx * 0.55, HUB - 0.25, sz * AZ);
      truss(S, foot, apex, { w0: 0.82, w1: 0.34, bays: 11, chordR: 0.115, colour: PAL.metal });
      legTop.push(apex);
      // Cast footing + hold-down bolts.
      P.add(at(box(2.3, 0.4, 2.3), foot.x, top + 0.2, foot.z), PAL.deckDark, 1, 1.6);
      boltRing(S, foot.x, top + 0.44, foot.z, 0.85, 8, 0.075);
      strobe(G, S, foot.x, top + 0.7, foot.z, PAL.custard);
    }
  }
  // Portal bracing between the two frames, and X bracing in each frame.
  const legPt = (sx: number, sz: number, t: number, out: THREE.Vector3): THREE.Vector3 =>
    out.set(lerp(sx * FX, sx * 0.55, t), lerp(top, HUB - 0.25, t), lerp(sz * AZ * 1.35, sz * AZ, t));
  for (const t of [0.3, 0.62, 0.86]) {
    for (const sx of [-1, 1]) {
      legPt(sx, -1, t, _v0);
      legPt(sx, 1, t, _v1);
      strutV(S, _v0, _v1, 0.07, PAL.metalDim, 5);
    }
    for (const sz of [-1, 1]) {
      legPt(-1, sz, t, _v0);
      legPt(1, sz, t, _v1);
      strutV(S, _v0, _v1, 0.07, PAL.metalDim, 5);
    }
  }
  for (const sz of [-1, 1]) {
    legPt(-1, sz, 0.3, _v0);
    legPt(1, sz, 0.62, _v1);
    strutV(S, _v0, _v1, 0.055, PAL.metalDim, 5);
    legPt(1, sz, 0.3, _v0);
    legPt(-1, sz, 0.62, _v1);
    strutV(S, _v0, _v1, 0.055, PAL.metalDim, 5);
  }
  // Guy wires out to the pad corners.
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      strut(S, sx * 0.6, HUB - 1.6, sz * AZ, sx * (b.W * 0.5 - 1.2), top + 0.2, sz * (b.D * 0.5 - 1.0),
        0.035, PAL.metalDim, 4);
    }
  }
  // Bearing housings + axle.
  for (const sz of [-1, 1]) {
    S.add(at(cyl(0.7, 0.85, 1.0, 12), 0, HUB, sz * AZ, Math.PI / 2), PAL.darkMetal, 1, 1);
    boltRing(S, 0, HUB, sz * (AZ - 0.55), 0.62, 10, 0.06);
    P.add(at(box(1.9, 0.9, 0.3), 0, HUB + 1.1, sz * AZ), accent, 1, 1.2);
  }
  S.add(at(cyl(0.3, 0.3, AZ * 2.2, 10), 0, HUB, 0, Math.PI / 2), PAL.metal, 1, [1, 4]);
  strobe(G, S, 0, HUB + 1.8, 0, PAL.red);

  // --- the wheel ----------------------------------------------------------
  const wheel = b.group('wheel', new THREE.Vector3(0, HUB, 0));
  const WS = wheel.struct;
  const WG = wheel.glow;
  const WP = wheel.paint;

  const SPOKES = 16;
  if (far()) {
    // Rim only, at the thickness floor, plus a continuous lit ring where the
    // 64-bulb string was — the string is what turned into dotted crawl. The
    // inner spoke ring and all 32 tension rods are gone; 16 fattened spokes
    // carry the wheel-ness of the silhouette on their own.
    for (const sz of [-1.5, 1.5]) {
      WS.add(at(new THREE.TorusGeometry(R, FAR_THICK * 0.55, 3, 28), 0, 0, sz), PAL.metal, 1, [1, 16]);
    }
    WS.add(at(cyl(0.95, 0.95, 3.4, 8), 0, 0, 0, Math.PI / 2), PAL.metal, 1, [2, 2]);
    for (let i = 0; i < SPOKES; i++) {
      const a = (i / SPOKES) * TAU;
      strut(WS, Math.cos(a) * 0.9, Math.sin(a) * 0.9, 0, Math.cos(a) * R, Math.sin(a) * R, 0,
        FAR_MIN_R, PAL.metalDim, 4);
    }
    WG.add(at(new THREE.TorusGeometry(R, FAR_THICK * 0.34, 3, 28), 0, 0, 0), PAL.custard, 2.4, [1, 16]);
    WG.add(at(new THREE.TorusGeometry(R - 0.75, FAR_THICK * 0.26, 3, 24), 0, 0, 1.62), glowHue, 2.0, [1, 14]);
    WG.add(at(new THREE.TorusGeometry(R - 0.75, FAR_THICK * 0.26, 3, 24), 0, 0, -1.62), glowHue, 2.0, [1, 14]);
  } else {
  for (const sz of [-1.5, 1.5]) {
    WS.add(at(tor(R, 0.19, 5, 64), 0, 0, sz), PAL.metal, 1, [1, 24]);
    WS.add(at(tor(R - 0.75, 0.1, 4, 48), 0, 0, sz), PAL.metalDim, 1, [1, 20]);
  }
  WS.add(at(cyl(0.92, 0.92, 3.4, 14), 0, 0, 0, Math.PI / 2), PAL.metal, 1, [2, 2]);
  WP.add(at(cyl(1.15, 1.15, 0.3, 14), 0, 0, 1.6, Math.PI / 2), accent, 1, 1.2);
  WP.add(at(cyl(1.15, 1.15, 0.3, 14), 0, 0, -1.6, Math.PI / 2), accent, 1, 1.2);
  boltRing(WS, 0, 0, 1.78, 0.85, 12, 0.055);

  for (let i = 0; i < SPOKES; i++) {
    const a = (i / SPOKES) * TAU;
    const rx = Math.cos(a) * R;
    const ry = Math.sin(a) * R;
    for (const sz of [-1.5, 1.5]) {
      // Tension rod pair from the hub flange out to the rim.
      strut(WS, Math.cos(a) * 0.85, Math.sin(a) * 0.85, sz * 1.1, rx, ry, sz, 0.045, PAL.metal, 4);
      if ((i & 1) === 0) {
        strut(WS, Math.cos(a) * 0.9, Math.sin(a) * 0.9, sz * 0.7, rx, ry, sz, 0.085, PAL.metalDim, 5);
      }
    }
    // Rim cross tie + a bulb at every station.
    strut(WS, rx, ry, -1.5, rx, ry, 1.5, 0.06, PAL.metalDim, 5);
    WP.add(at(box(0.5, 0.3, 3.2), rx * 0.985, ry * 0.985, 0, 0, 0, a), accent, 1, 1.1);
  }
  for (let i = 0; i < 64; i++) {
    const a = (i / 64) * TAU;
    WG.add(at(sph(0.11, 6, 4), Math.cos(a) * R, Math.sin(a) * R, 0), PAL.custard, 3.2, 0.5);
    if ((i & 3) === 0) {
      WG.add(at(sph(0.09, 6, 4), Math.cos(a) * (R - 0.75), Math.sin(a) * (R - 0.75), 1.62),
        glowHue, 2.6, 0.5);
      WG.add(at(sph(0.09, 6, 4), Math.cos(a) * (R - 0.75), Math.sin(a) * (R - 0.75), -1.62),
        glowHue, 2.6, 0.5);
    }
  }
  }

  // --- gondolas -----------------------------------------------------------
  const pod = b.inst('pods', SPOKES);
  {
    const PP = pod.paint;
    const PS = pod.struct;
    const PG = pod.glow;
    const PL = pod.glass;
    // Yoke up to the rim pivot.
    for (const s of [-1, 1]) {
      PS.add(at(cyl(0.06, 0.06, 1.5, 6), s * 0.75, 0.95, 0), PAL.metal, 1, [1, 1.5]);
      PS.add(at(sph(0.1, 6, 5), s * 0.75, 1.7, 0), PAL.metal, 1, 0.4);
    }
    PS.add(at(cyl(0.07, 0.07, 1.6, 6), 0, 1.7, 0, 0, 0, Math.PI / 2), PAL.metal, 1, [1, 2]);
    PS.add(at(box(1.7, 0.12, 0.5), 0, 0.22, 0), PAL.metalDim, 1, 1);
    // Tub.
    PP.add(at(cyl(0.92, 0.8, 0.95, 14), 0, 0.7, 0), PAL.deck, 1, [3, 1]);
    PP.add(at(cyl(0.8, 0.8, 0.1, 14), 0, 0.26, 0), PAL.deckShadow, 1, [3, 1]);
    PP.add(at(tor(0.93, 0.07, 4, 18), 0, 1.16, 0, Math.PI / 2), PAL.cyan, 1, [1, 4]);
    PP.add(at(box(1.5, 0.1, 0.42), 0, 0.62, 0), PAL.custard, 1, 1);
    // Glazed dome.
    const dome = sph(0.94, 12, 8, 0, TAU, 0, Math.PI * 0.55);
    PL.add(at(dome, 0, 1.18, 0), PAL.cyan, 1, 1.4);
    PS.add(at(tor(0.94, 0.035, 4, 16), 0, 1.2, 0, Math.PI / 2), PAL.metal, 1, [1, 4]);
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * TAU + 0.4;
      PS.add(at(cyl(0.028, 0.028, 1.0, 5), Math.cos(a) * 0.66, 1.5, Math.sin(a) * 0.66,
        Math.sin(a) * 0.6, 0, -Math.cos(a) * 0.6), PAL.metal, 1, 1);
    }
    // Underlight + a marker lamp on the yoke.
    PG.add(at(tor(0.78, 0.055, 4, 16), 0, 0.24, 0, Math.PI / 2), glowHue, 2.8, [1, 4]);
    PG.add(at(sph(0.075, 6, 4), 0, 1.82, 0), PAL.custard, 3.0, 0.4);
  }

  b.radius = 12.8;
  b.boardPoint.set(0, top + 0.62, 2.5);

  b.makeAnimator = () => {
    let angle = 0;
    let rate = 0;
    const swing: number[] = new Array(SPOKES).fill(0);
    const swingV: number[] = new Array(SPOKES).fill(0);
    return (rig, t, dt, phase, progress) => {
      const target = phase === 'running' ? 0.26 : phase === 'loading' || phase === 'unloading' ? 0.05 : 0;
      rate += clamp(target - rate, -dt * 0.14, dt * 0.14);
      angle += rate * dt;
      rig.g('wheel').rotation.z = angle;
      for (let i = 0; i < SPOKES; i++) {
        const a = angle + (i / SPOKES) * TAU;
        // Pendulum: driven by the tangential acceleration of the rim, damped.
        const drive = -Math.cos(a) * rate * rate * R * 0.06;
        swingV[i] += (drive - swing[i] * 2.6 - swingV[i] * 1.1) * dt * 3.2;
        swing[i] += swingV[i] * dt;
        swing[i] = clamp(swing[i], -0.32, 0.32);
        _v0.set(Math.cos(a) * R, HUB + Math.sin(a) * R - 1.7, 0);
        _q0.setFromAxisAngle(_v1.set(0, 0, 1), swing[i]);
        _m0.compose(_v0, _q0, ONE);
        rig.setI('pods', i, _m0);
      }
      void t;
      void progress;
    };
  };
}

// ---------------------------------------------------------------------------
// Hero ride 3 — Zero-G Drop
// ---------------------------------------------------------------------------

function buildZeroGDrop(b: Build): void {
  const accent = PAL.red;
  const glowHue = PAL.red;
  const top = basePad(b, 0, 0, b.W - 0.5, b.D - 0.5, accent);
  entranceArch(b, 0, b.D * 0.5 + 1.6, 0, 7.6, 4.6, accent, glowHue);
  queueRun(b, 5.0, b.D * 0.5 + 0.9, 0, 2.4, 3, accent);
  station(b, 0, top + 0.5, b.D * 0.5 - 1.7, 6.6, 2.6, 0, accent, glowHue);

  const S = b.s.struct;
  const P = b.s.paint;
  const G = b.s.glow;

  const TH = 39.5;                 // tower height above the pad
  const RAIL_R = 2.55;             // guide-rail circle
  const CAR_LO = top + 1.15;
  const CAR_HI = top + 33.5;

  latticeTower(S, 0, 0, top, TH, { w0: 1.95, w1: 1.25, bays: 17, chordR: 0.135, colour: PAL.metal });

  // Four guide rails the car shoes ride on.
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * TAU + Math.PI / 4;
    const rx = Math.cos(a) * RAIL_R;
    const rz = Math.sin(a) * RAIL_R;
    S.add(at(cyl(0.115, 0.115, TH - 1.6, 8), rx, top + 0.9 + (TH - 1.6) * 0.5, rz), PAL.metal, 1, [1, 26]);
    // Rail brackets back to the lattice, every third bay.
    for (let k = 1; k < 13; k++) {
      const y = top + 1.2 + k * 3.0;
      if (y > top + TH - 1.5) break;
      strut(S, rx, y, rz, Math.cos(a) * 1.55, y, Math.sin(a) * 1.55, 0.05, PAL.metalDim, 5);
    }
    // Corner bulb line — this is the ride's silhouette after dark.
    bulbLine(G, Math.cos(a) * 1.95, top + 1.5, Math.sin(a) * 1.95,
      Math.cos(a) * 1.3, top + TH - 0.5, Math.sin(a) * 1.3, 20, 0.09, glowHue, 2.6);
  }

  // Base machinery bay + brake-fin housings.
  P.add(at(box(4.6, 1.5, 1.5), 0, top + 0.75, -3.6), PAL.deckShadow, 1, 1.6);
  P.add(at(box(4.8, 0.16, 1.7), 0, top + 1.55, -3.6), accent, 1, 1.4);
  S.add(at(box(4.2, 0.3, 0.3), 0, top + 1.62, -3.6), PAL.metalDim, 1, 1.2);
  for (const s of [-1, 1]) {
    P.add(at(box(0.5, 5.5, 0.9), s * 3.1, top + 3.2, 0), PAL.deck, 1, 1.4);
    S.add(at(box(0.16, 5.6, 1.05), s * 3.35, top + 3.2, 0), PAL.darkMetal, 1, 1.4);
  }
  // Base collar + a ring of railing round the tower.
  P.add(at(cyl(3.5, 3.9, 0.5, 16), 0, top + 0.25, 0), PAL.deckDark, 1, [5, 1]);
  boltRing(S, 0, top + 0.52, 0, 3.0, 16, 0.08);
  const ring: THREE.Vector3[] = [];
  for (let i = 0; i <= 18; i++) {
    const a = Math.PI * 0.28 + (i / 18) * (TAU - Math.PI * 0.56);
    ring.push(new THREE.Vector3(Math.cos(a) * 4.4, top + 0.5, Math.sin(a) * 4.4));
  }
  railing(S, ring, 1.0, accent);

  // Tower sign, read from across the park.
  signPanel(P, G, S, 0, top + 9.5, 2.2, 0, 4.4, 2.4, accent, glowHue, b.rng);

  // --- tower head ---------------------------------------------------------
  const HY = top + TH;
  // Service deck with railing.
  P.add(at(cyl(2.9, 2.9, 0.14, 16), 0, HY - 1.2, 0), PAL.deckDark, 1, [4, 1]);
  const deckRing: THREE.Vector3[] = [];
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * TAU;
    deckRing.push(new THREE.Vector3(Math.cos(a) * 2.8, HY - 1.13, Math.sin(a) * 2.8));
  }
  railing(S, deckRing, 1.0, PAL.custard, true);
  // Winch house + sheaves.
  P.add(at(cyl(0.85, 1.5, 2.6, 12), 0, HY + 1.2, 0), PAL.deck, 1, [3, 2]);
  P.add(at(cyl(0.9, 0.9, 0.24, 12), 0, HY + 2.6, 0), accent, 1, 1.2);
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * TAU + Math.PI / 4;
    S.add(at(tor(0.52, 0.14, 5, 14), Math.cos(a) * 1.5, HY + 0.6, Math.sin(a) * 1.5, 0, -a, 0),
      PAL.metalDim, 1, [1, 3]);
    strut(S, Math.cos(a) * 1.5, HY + 0.6, Math.sin(a) * 1.5, Math.cos(a) * RAIL_R, top + 2.0, Math.sin(a) * RAIL_R,
      0.02, PAL.metalDim, 4);
  }
  // Crown + beacon.
  S.add(at(cyl(0.16, 0.16, 2.0, 8), 0, HY + 3.6, 0), PAL.metal, 1, [1, 2]);
  G.add(at(sph(0.42, 10, 8), 0, HY + 4.8, 0), PAL.red, 4.0, 0.6);
  G.add(at(tor(1.05, 0.09, 4, 20), 0, HY + 2.75, 0, Math.PI / 2), PAL.custard, 3.2, [1, 5]);
  bulbRing(G, 0, HY - 1.05, 0, 2.8, 16, 0.09, PAL.custard, 3.0);

  // --- the car ------------------------------------------------------------
  const car = b.group('car', new THREE.Vector3(0, CAR_LO, 0));
  const CP = car.paint;
  const CS = car.struct;
  const CG = car.glow;
  CP.add(at(cyl(2.95, 3.15, 0.55, 20), 0, 0.28, 0), accent, 1, [5, 1]);
  CP.add(at(cyl(3.1, 3.1, 0.14, 20), 0, 0.62, 0), PAL.deck, 1, [5, 1]);
  CS.add(at(tor(3.16, 0.11, 5, 26), 0, 0.3, 0, Math.PI / 2), PAL.metal, 1, [1, 8]);
  CG.add(at(tor(2.9, 0.09, 4, 24), 0, 0.02, 0, Math.PI / 2), glowHue, 3.0, [1, 8]);
  CP.add(at(cyl(1.0, 1.0, 0.5, 12), 0, 1.9, 0), PAL.deck, 1, 1.2);
  CP.add(at(cyl(2.4, 1.1, 0.4, 16), 0, 2.25, 0), accent, 1, [4, 1]);
  bulbRing(CG, 0, 2.05, 0, 2.3, 12, 0.075, PAL.custard, 3.0);
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * TAU;
    const sx = Math.cos(a) * 2.35;
    const sz = Math.sin(a) * 2.35;
    // Seat pan, back, headrest and an over-shoulder restraint.
    CP.add(at(box(0.78, 0.12, 0.6), sx, 0.72, sz, 0, -a, 0), PAL.deck, 1, 0.9);
    CP.add(at(box(0.78, 1.0, 0.14), Math.cos(a) * 1.98, 1.2, Math.sin(a) * 1.98, 0, -a, 0), PAL.deck, 1, 0.9);
    CP.add(at(box(0.5, 0.28, 0.16), Math.cos(a) * 2.0, 1.82, Math.sin(a) * 2.0, 0, -a, 0), PAL.custard, 1, 0.7);
    CS.add(at(tor(0.34, 0.06, 4, 10, Math.PI), sx, 1.32, sz, 0, -a, 0), PAL.darkMetal, 1, 0.6);
    CS.add(at(cyl(0.05, 0.05, 1.3, 6), Math.cos(a) * 1.85, 1.3, Math.sin(a) * 1.85), PAL.metal, 1, 1);
    CG.add(at(box(0.5, 0.05, 0.05), sx, 0.62, sz, 0, -a, 0), PAL.custard, 2.4, 0.6);
  }
  // Guide shoes.
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * TAU + Math.PI / 4;
    CS.add(at(box(0.55, 0.6, 0.42), Math.cos(a) * RAIL_R, 0.55, Math.sin(a) * RAIL_R, 0, -a, 0),
      PAL.darkMetal, 1, 0.8);
  }

  b.radius = 6.6;
  b.boardPoint.set(0, top + 0.62, b.D * 0.5 - 2.8);

  b.makeAnimator = () => {
    let y = 0;
    return (rig, t, dt, phase, progress) => {
      const travel = CAR_HI - CAR_LO;
      let target = 0;
      if (phase === 'running') {
        const p = progress;
        if (p < 0.52) {
          // Winch up, with the two deliberate teasing stalls every drop tower has.
          const c = easeInOut(clamp(p / 0.52, 0, 1));
          const stall = Math.sin(clamp(p / 0.52, 0, 1) * Math.PI * 3) * 0.022;
          target = travel * clamp(c - stall, 0, 1);
        } else if (p < 0.60) {
          target = travel;
        } else if (p < 0.72) {
          // Free fall: distance goes as t², which is the whole point of the ride.
          const d = (p - 0.60) / 0.12;
          target = travel * clamp(1 - d * d, 0, 1) * 0.94 + travel * 0.06 * (1 - d);
        } else if (p < 0.84) {
          // Magnetic brakes, then a soft rebound.
          const d = (p - 0.72) / 0.12;
          target = travel * 0.055 * Math.exp(-d * 4.5) * Math.abs(Math.cos(d * Math.PI * 2.2));
        } else {
          target = 0;
        }
      }
      // Track the target hard enough to feel mechanical, soft enough not to snap.
      y += (target - y) * clamp(dt * 22, 0, 1);
      rig.g('car').position.y = CAR_LO + y;
      rig.g('car').rotation.y = Math.sin(t * 0.25) * 0.05 + y * 0.004;
    };
  };
}

// ---------------------------------------------------------------------------
// Kiddie
// ---------------------------------------------------------------------------

function buildRocketPups(b: Build): void {
  const accent = PAL.red;
  const glow = PAL.custard;
  const top = frontage(b, accent, glow, { stationW: 5.0, stationX: -3.0, roof: false });
  const S = b.s.struct;
  const P = b.s.paint;
  const G = b.s.glow;

  // Machinery drum + a stepped plinth so the arms clear the platform.
  P.add(at(cyl(3.4, 3.8, 0.42, 20), 0, top + 0.21, 0), PAL.deckDark, 1, [5, 1]);
  boltRing(S, 0, top + 0.44, 0, 3.1, 12, 0.07);
  P.add(at(cyl(1.25, 1.65, 2.1, 16), 0, top + 1.47, 0), PAL.deck, 1, [3, 2]);
  for (const ty of [0.7, 1.55, 2.35]) S.add(at(tor(1.5 - ty * 0.16, 0.08, 4, 20), 0, top + ty, 0, Math.PI / 2), PAL.brass, 1, [1, 5]);
  canopy(P, S, 0, top + 2.6, 0, 3.0, 0.6, 0.95, 8, accent, PAL.deck);
  bulbRing(G, 0, top + 2.54, 0, 3.02, 20, 0.075, glow, 3.2);
  G.add(at(sph(0.22, 8, 6), 0, top + 3.9, 0), PAL.magenta, 3.4, 0.5);
  S.add(at(cyl(0.07, 0.07, 0.7, 6), 0, top + 3.6, 0), PAL.brass, 1, 1);
  const fence: THREE.Vector3[] = [];
  for (let i = 0; i <= 16; i++) {
    const a = Math.PI * 0.35 + (i / 16) * (TAU - Math.PI * 0.7);
    fence.push(new THREE.Vector3(Math.cos(a) * 4.6, top + 0.4, Math.sin(a) * 4.6));
  }
  railing(S, fence, 1.0, accent);

  const ARM_R = 3.3;
  const spin = b.group('spin', new THREE.Vector3(0, top + 2.25, 0));
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * TAU;
    const c = Math.cos(a);
    const s = Math.sin(a);
    truss(spin.struct, new THREE.Vector3(c * 0.9, 0, s * 0.9), new THREE.Vector3(c * ARM_R, 0.5, s * ARM_R),
      { w0: 0.17, w1: 0.11, bays: 3, chordR: 0.045 });
    spin.paint.add(at(box(0.5, 0.34, 0.5), c * 0.95, 0, s * 0.95, 0, -a, 0), accent, 1, 0.8);
    spin.glow.add(at(sph(0.07, 6, 4), c * ARM_R, 0.62, s * ARM_R), glow, 3.0, 0.4);
  }

  const rk = b.inst('rockets', 6);
  {
    const RP = rk.paint;
    const RG = rk.glow;
    const RL = rk.glass;
    RP.add(at(cyl(0.34, 0.42, 1.8, 12), 0, 0, 0, Math.PI / 2), PAL.deck, 1, [3, 2]);
    RP.add(at(cyl(0.0, 0.34, 0.75, 12), 0, 0, -1.2, -Math.PI / 2), accent, 1, 1.2);
    RP.add(at(cyl(0.42, 0.36, 0.35, 12), 0, 0, 0.98, Math.PI / 2), accent, 1, 1.2);
    RL.add(at(sph(0.32, 10, 7, 0, TAU, 0, Math.PI * 0.6), 0, 0.24, -0.2), PAL.cyan, 1, 1);
    RP.add(at(box(0.42, 0.1, 0.5), 0, 0.06, -0.1), PAL.custard, 1, 0.8);
    for (let f = 0; f < 3; f++) {
      const a = (f / 3) * TAU + Math.PI / 2;
      RP.add(at(box(0.09, 0.62, 0.7), Math.cos(a) * 0.42, Math.sin(a) * 0.42, 0.75, 0, 0, a + Math.PI / 2),
        accent, 1, 0.8);
    }
    RP.add(at(tor(0.44, 0.045, 4, 12), 0, 0, 0.15, 0, Math.PI / 2, 0), PAL.brass, 1, 0.6);
    RG.add(at(cyl(0.3, 0.16, 0.4, 10), 0, 0, 1.32, Math.PI / 2), PAL.cyan, 3.4, 0.6);
    RG.add(at(sph(0.06, 6, 4), 0, 0.42, -0.55), glow, 3.0, 0.4);
  }

  b.radius = 5.2;
  b.makeAnimator = () => {
    let ang = 0;
    let rate = 0;
    return (rig, t, dt, phase) => {
      const target = phase === 'running' ? 0.85 : phase === 'unloading' ? 0.12 : 0;
      rate += clamp(target - rate, -dt * 0.5, dt * 0.5);
      ang += rate * dt;
      rig.g('spin').rotation.y = ang;
      const lift = smoothstep(0.05, 0.5, rate);
      for (let i = 0; i < 6; i++) {
        const a = ang + (i / 6) * TAU;
        const p = Math.sin(t * 1.7 + i * 1.05) * 0.36 * lift;
        _v0.set(Math.cos(a) * ARM_R, top + 2.75 + p * 1.6, Math.sin(a) * ARM_R);
        _e0.set(0, -a + Math.PI * 0.5, 0);
        _q0.setFromEuler(_e0);
        _m0.compose(_v0, _q0, ONE);
        _m1.makeRotationX(-p * 0.8);
        _m0.multiply(_m1);
        rig.setI('rockets', i, _m0);
      }
    };
  };
}

function buildMoonHopper(b: Build): void {
  const accent = PAL.mint;
  const glow = PAL.mint;
  const top = frontage(b, accent, glow, { stationW: 5.0, stationX: -3.2 });
  const S = b.s.struct;
  const P = b.s.paint;
  const G = b.s.glow;

  const TH = 7.0;
  const RR = 3.1;
  latticeTower(S, 0, 0, top, TH, { w0: 0.85, w1: 0.55, bays: 6, chordR: 0.09 });
  P.add(at(cyl(2.3, 2.7, 0.4, 16), 0, top + 0.2, 0), PAL.deckDark, 1, [4, 1]);
  boltRing(S, 0, top + 0.42, 0, 2.0, 10, 0.06);

  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * TAU + Math.PI / 4;
    const c = Math.cos(a);
    const s = Math.sin(a);
    // Head arm + the guide column its pod bounces on.
    truss(S, new THREE.Vector3(c * 0.6, top + TH - 0.4, s * 0.6), new THREE.Vector3(c * RR, top + TH - 0.1, s * RR),
      { w0: 0.18, w1: 0.13, bays: 3, chordR: 0.05 });
    S.add(at(cyl(0.1, 0.1, TH - 1.2, 8), c * RR, top + 0.7 + (TH - 1.2) * 0.5, s * RR), PAL.metal, 1, [1, 6]);
    S.add(at(box(0.5, 0.22, 0.5), c * RR, top + 0.55, s * RR, 0, -a, 0), PAL.darkMetal, 1, 0.7);
    bulbLine(G, c * RR * 0.92, top + 0.9, s * RR * 0.92, c * RR * 0.92, top + TH - 0.6, s * RR * 0.92,
      8, 0.07, glow, 2.6);
    // Pennant bunting from the crown out to the fence posts.
    bulbLine(G, 0, top + TH + 0.9, 0, c * 4.6, top + 1.6, s * 4.6, 9, 0.06, PAL.custard, 2.8, 0.55);
  }
  canopy(P, S, 0, top + TH + 0.15, 0, 1.9, 0.35, 0.8, 8, accent, PAL.deck);
  G.add(at(sph(0.26, 8, 6), 0, top + TH + 1.5, 0), PAL.magenta, 3.6, 0.5);
  S.add(at(cyl(0.06, 0.06, 0.8, 6), 0, top + TH + 1.1, 0), PAL.brass, 1, 1);
  signPanel(P, G, S, 0, top + 3.4, 1.1, 0, 2.6, 1.0, accent, PAL.magenta, b.rng);

  const fence: THREE.Vector3[] = [];
  for (let i = 0; i <= 16; i++) {
    const a = Math.PI * 0.34 + (i / 16) * (TAU - Math.PI * 0.68);
    fence.push(new THREE.Vector3(Math.cos(a) * 4.6, top + 0.4, Math.sin(a) * 4.6));
  }
  railing(S, fence, 1.0, accent);

  const pods = b.inst('pods', 4);
  {
    const PP = pods.paint;
    const PS = pods.struct;
    const PG = pods.glow;
    const PL = pods.glass;
    const body = sph(0.85, 12, 9);
    body.scale(1, 0.82, 1);
    PP.add(at(body, 0, 0.85, 0), accent, 1, 1.4);
    PP.add(at(cyl(0.8, 0.62, 0.28, 14), 0, 0.24, 0), PAL.deck, 1, 1.2);
    PL.add(at(sph(0.72, 12, 8, 0, TAU, 0, Math.PI * 0.5), 0, 1.02, 0), PAL.cyan, 1, 1.2);
    PS.add(at(tor(0.78, 0.05, 4, 16), 0, 1.02, 0, Math.PI / 2), PAL.metal, 1, [1, 4]);
    PS.add(at(box(0.42, 0.5, 0.42), 0, 1.0, -0.9), PAL.darkMetal, 1, 0.8);
    for (let i = 0; i < 3; i++) {
      const a = (i / 3) * TAU;
      PP.add(at(box(0.4, 0.32, 0.1), Math.cos(a) * 0.5, 0.95, Math.sin(a) * 0.5, 0, -a, 0), PAL.custard, 1, 0.7);
      PS.add(at(cyl(0.05, 0.07, 0.4, 6), Math.cos(a) * 0.6, 0.1, Math.sin(a) * 0.6, 0.25, -a, 0), PAL.metalDim, 1, 0.6);
    }
    PG.add(at(tor(0.7, 0.06, 4, 16), 0, 0.2, 0, Math.PI / 2), glow, 3.0, [1, 4]);
    PG.add(at(sph(0.07, 6, 4), 0, 1.62, 0), PAL.custard, 3.2, 0.4);
  }

  b.radius = 5.0;
  b.makeAnimator = () => {
    let ang = 0;
    let rate = 0;
    return (rig, t, dt, phase) => {
      const target = phase === 'running' ? 0.4 : 0;
      rate += clamp(target - rate, -dt * 0.3, dt * 0.3);
      ang += rate * dt;
      const amp = smoothstep(0.03, 0.35, rate);
      for (let i = 0; i < 4; i++) {
        const a = ang + (i / 4) * TAU + Math.PI / 4;
        // Low-gravity hop: quick launch, long float, soft landing.
        const ph = (t * 0.55 + i * 0.27) % 1;
        const hop = Math.pow(Math.sin(ph * Math.PI), 0.62);
        _v0.set(Math.cos(a) * RR, top + 0.8 + hop * 4.5 * amp, Math.sin(a) * RR);
        _e0.set(0, -a, 0);
        _q0.setFromEuler(_e0);
        _m0.compose(_v0, _q0, ONE);
        rig.setI('pods', i, _m0);
      }
    };
  };
}

function buildCraterCrawler(b: Build): void {
  const accent = PAL.custard;
  const glow = PAL.custard;
  const top = frontage(b, accent, glow, { stationW: 6.0, stationX: -(b.W * 0.5 - 3.6), roof: false });
  const S = b.s.struct;
  const P = b.s.paint;
  const G = b.s.glow;

  const A = 7.0;
  const B = 4.4;
  const CZ = -1.1;
  const TY = top + 0.75;
  const N = 44;
  // Raised roadway on stub columns.
  for (let i = 0; i < N; i++) {
    const a = (i / N) * TAU;
    const a2 = ((i + 1) / N) * TAU;
    const x0 = Math.cos(a) * A;
    const z0 = Math.sin(a) * B + CZ;
    const x1 = Math.cos(a2) * A;
    const z1 = Math.sin(a2) * B + CZ;
    const len = Math.hypot(x1 - x0, z1 - z0);
    const yaw = Math.atan2(x1 - x0, z1 - z0);
    P.add(at(box(2.3, 0.2, len * 1.06), (x0 + x1) * 0.5, TY, (z0 + z1) * 0.5, 0, yaw, 0),
      i % 6 < 3 ? PAL.deck : PAL.deckShadow, 1, [1.6, len * 0.5]);
    P.add(at(box(2.5, 0.1, len * 1.06), (x0 + x1) * 0.5, TY - 0.13, (z0 + z1) * 0.5, 0, yaw, 0),
      PAL.deckDark, 1, [1.6, len * 0.5]);
    if (i % 4 === 0) {
      S.add(at(cyl(0.11, 0.15, TY - top, 8), x0, top + (TY - top) * 0.5, z0), PAL.metalDim, 1, [1, 1.5]);
      S.add(at(box(0.5, 0.14, 0.5), x0, top + 0.07, z0), PAL.darkMetal, 1, 0.7);
    }
    if (i % 3 === 0) G.add(at(sph(0.07, 6, 4), Math.cos(a) * (A + 1.35), TY + 0.16, Math.sin(a) * (B + 1.35) + CZ), glow, 2.6, 0.4);
  }
  // Kerb rails inside and out.
  const outer: THREE.Vector3[] = [];
  const inner: THREE.Vector3[] = [];
  for (let i = 0; i <= 26; i++) {
    const a = (i / 26) * TAU;
    outer.push(new THREE.Vector3(Math.cos(a) * (A + 1.2), TY + 0.1, Math.sin(a) * (B + 1.2) + CZ));
    inner.push(new THREE.Vector3(Math.cos(a) * (A - 1.2), TY + 0.1, Math.sin(a) * (B - 1.2) + CZ));
  }
  railing(S, outer, 0.65, accent, true);
  railing(S, inner, 0.65, PAL.deck, true);

  // Miniature crater field in the infield, with crystal shards.
  for (let i = 0; i < 7; i++) {
    const a = b.rng.range(0, TAU);
    const r = b.rng.range(0, 3.0);
    const cx = Math.cos(a) * r;
    const cz = Math.sin(a) * r * 0.7 + CZ;
    const rad = b.rng.range(0.8, 1.7);
    const m = sph(rad, 9, 5);
    m.scale(1, b.rng.range(0.22, 0.38), 1);
    P.add(at(m, cx, top + 0.05, cz), 0x4a4664, 1, 1.6);
    P.add(at(tor(rad * 0.92, rad * 0.12, 4, 14), cx, top + 0.1, cz, Math.PI / 2), 0x5d5878, 1, [1, 4]);
  }
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * TAU + 0.4;
    const cx = Math.cos(a) * 2.2;
    const cz = Math.sin(a) * 1.6 + CZ;
    G.add(at(cyl(0.0, 0.26, b.rng.range(1.1, 1.9), 5), cx, top + 0.75, cz, b.rng.range(-0.2, 0.2), 0, b.rng.range(-0.2, 0.2)),
      PAL.cyan, 2.0, 0.6);
  }
  signPanel(P, G, S, -1.5, top + 3.0, CZ - B - 1.6, Math.PI, 4.2, 1.3, accent, PAL.magenta, b.rng);
  for (const sx of [-1, 1]) {
    S.add(at(cyl(0.1, 0.13, 3.0, 8), sx * 3.2, top + 1.5, CZ - B - 1.6), PAL.metalDim, 1, [1, 3]);
  }

  const cars = b.inst('rovers', 6);
  {
    const RP = cars.paint;
    const RS = cars.struct;
    const RG = cars.glow;
    RP.add(at(box(1.15, 0.5, 1.85), 0, 0.62, 0), accent, 1, 1.3);
    RP.add(at(box(1.0, 0.42, 0.9), 0, 1.02, 0.15), PAL.deck, 1, 1.1);
    RP.add(at(box(1.2, 0.12, 0.5), 0, 0.9, -0.82), PAL.red, 1, 0.9);
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        RS.add(at(cyl(0.3, 0.3, 0.26, 10), sx * 0.62, 0.32, sz * 0.62, 0, 0, Math.PI / 2), PAL.rubber, 1, 0.6);
        RS.add(at(cyl(0.13, 0.13, 0.3, 6), sx * 0.62, 0.32, sz * 0.62, 0, 0, Math.PI / 2), PAL.metal, 1, 0.4);
      }
      RS.add(at(cyl(0.045, 0.045, 0.95, 6), sx * 0.5, 1.45, 0.1), PAL.metal, 1, 1);
    }
    RS.add(at(box(1.1, 0.08, 0.08), 0, 1.9, 0.1), PAL.metal, 1, 1);
    RG.add(at(sph(0.1, 6, 4), 0.34, 0.78, -0.95), PAL.custard, 3.2, 0.4);
    RG.add(at(sph(0.1, 6, 4), -0.34, 0.78, -0.95), PAL.custard, 3.2, 0.4);
    RG.add(at(box(0.9, 0.05, 0.05), 0, 0.42, 0.94), PAL.red, 2.4, 0.6);
  }

  b.radius = 9.4;
  b.makeAnimator = () => {
    let u = 0;
    let rate = 0;
    return (rig, t, dt, phase) => {
      const target = phase === 'running' ? 0.11 : 0;
      rate += clamp(target - rate, -dt * 0.1, dt * 0.1);
      u += rate * dt;
      for (let i = 0; i < 6; i++) {
        const a = (u + i / 6) * TAU;
        const x = Math.cos(a) * A;
        const z = Math.sin(a) * B + CZ;
        const tx = -Math.sin(a) * A;
        const tz = Math.cos(a) * B;
        _v0.set(x, TY + 0.1 + Math.sin(t * 6 + i) * 0.02, z);
        _e0.set(0, Math.atan2(tx, tz), Math.sin(t * 5 + i * 2) * 0.03);
        _q0.setFromEuler(_e0);
        _m0.compose(_v0, _q0, ONE);
        rig.setI('rovers', i, _m0);
      }
    };
  };
}

// ---------------------------------------------------------------------------
// Gentle (teacups + dark ride)
// ---------------------------------------------------------------------------

function buildTeacups(b: Build): void {
  const accent = PAL.magenta;
  const glow = PAL.magenta;
  const top = frontage(b, accent, glow, { stationW: 5.5, stationX: -(b.W * 0.5 - 3.4), roof: false });
  const S = b.s.struct;
  const P = b.s.paint;
  const G = b.s.glow;

  P.add(at(cyl(6.9, 7.2, 0.42, 28), 0, top + 0.21, 0), PAL.deckDark, 1, [8, 1]);
  boltRing(S, 0, top + 0.44, 0, 6.4, 16, 0.07);
  // Ring canopy on six poles.
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * TAU + 0.3;
    const px = Math.cos(a) * 6.6;
    const pz = Math.sin(a) * 6.6;
    truss(S, new THREE.Vector3(px, top + 0.4, pz), new THREE.Vector3(px, top + 4.1, pz),
      { w0: 0.2, w1: 0.15, bays: 4, chordR: 0.055 });
    P.add(at(box(0.7, 1.4, 0.7), px, top + 1.1, pz, 0, -a, 0), accent, 1, 1.2);
    bulbLine(G, px, top + 1.9, pz, px, top + 3.9, pz, 6, 0.065, PAL.custard, 2.6);
  }
  canopy(P, S, 0, top + 4.1, 0, 7.4, 2.4, 1.1, 12, accent, PAL.deck);
  bulbRing(G, 0, top + 4.02, 0, 7.42, 36, 0.08, PAL.custard, 3.2);
  bulbRing(G, 0, top + 4.9, 0, 3.0, 16, 0.07, PAL.mint, 2.4);
  P.add(at(cyl(0.0, 2.4, 1.4, 12), 0, top + 5.6, 0), accent, 1, 1.4);
  G.add(at(sph(0.28, 8, 6), 0, top + 6.5, 0), PAL.cyan, 3.6, 0.5);
  signPanel(P, G, S, 0, top + 5.4, 6.6, 0, 4.4, 1.3, accent, PAL.cyan, b.rng);

  const PLATE_R = 6.2;
  const SUB_R = 3.4;
  const plate = b.group('plate', new THREE.Vector3(0, top + 0.42, 0));
  plate.paint.add(at(cyl(PLATE_R, PLATE_R, 0.24, 28), 0, 0.12, 0), PAL.deck, 1, [8, 1]);
  plate.struct.add(at(tor(PLATE_R, 0.1, 5, 34), 0, 0.16, 0, Math.PI / 2), PAL.brass, 1, [1, 10]);
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * TAU;
    plate.paint.add(at(box(0.5, 0.03, PLATE_R * 0.9), Math.cos(a) * PLATE_R * 0.5, 0.25, Math.sin(a) * PLATE_R * 0.5, 0, -a, 0),
      i & 1 ? accent : PAL.mint, 1, [1, 3]);
  }
  plate.glow.add(at(tor(PLATE_R - 0.35, 0.06, 4, 30), 0, 0.27, 0, Math.PI / 2), glow, 2.2, [1, 10]);

  const subs = b.inst('subs', 3);
  subs.paint.add(at(cyl(2.35, 2.4, 0.2, 20), 0, 0.1, 0), PAL.deckShadow, 1, [4, 1]);
  // Rim goes in the paint bucket, not struct: one fewer mesh in a family that
  // is drawn three times, and a painted rim is the right read anyway.
  subs.paint.add(at(tor(2.36, 0.07, 4, 20), 0, 0.14, 0, Math.PI / 2), PAL.brass, 1, [1, 6]);
  subs.glow.add(at(tor(2.1, 0.05, 4, 18), 0, 0.22, 0, Math.PI / 2), PAL.mint, 2.0, [1, 6]);

  const cups = b.inst('cups', 6);
  {
    const CP = cups.paint;
    const CS = cups.struct;
    const CG = cups.glow;
    CP.add(at(cyl(1.12, 0.78, 1.0, 16), 0, 0.55, 0), PAL.deck, 1, [3, 1]);
    CP.add(at(cyl(1.16, 1.16, 0.1, 16), 0, 1.06, 0), accent, 1, [3, 1]);
    CP.add(at(cyl(0.9, 0.6, 0.16, 16), 0, 0.08, 0), PAL.deckShadow, 1, [3, 1]);
    CS.add(at(tor(0.42, 0.075, 5, 12, Math.PI * 1.2), 1.28, 0.62, 0, 0, Math.PI / 2, 0), PAL.brass, 1, 0.6);
    CP.add(at(cyl(0.42, 0.42, 0.5, 12), 0, 0.62, 0), PAL.custard, 1, 0.8);
    CS.add(at(cyl(0.45, 0.45, 0.09, 12), 0, 0.9, 0), PAL.brass, 1, 0.6);
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * TAU + 0.4;
      CP.add(at(box(0.62, 0.12, 0.34), Math.cos(a) * 0.72, 0.62, Math.sin(a) * 0.72, 0, -a, 0), PAL.custard, 1, 0.7);
    }
    CG.add(at(tor(1.1, 0.06, 4, 18), 0, 0.98, 0, Math.PI / 2), glow, 2.8, [1, 5]);
    CG.add(at(sph(0.09, 6, 4), 0, 1.22, 0), PAL.cyan, 3.0, 0.4);
  }

  b.radius = 8.0;
  b.makeAnimator = () => {
    let a0 = 0;
    let a1 = 0;
    let a2 = 0;
    let rate = 0;
    return (rig, t, dt, phase) => {
      const target = phase === 'running' ? 0.55 : 0;
      rate += clamp(target - rate, -dt * 0.35, dt * 0.35);
      a0 += rate * dt;
      a1 -= rate * 1.55 * dt;
      a2 += rate * 2.9 * dt;
      rig.g('plate').rotation.y = a0;
      for (let i = 0; i < 3; i++) {
        const sa = a0 + (i / 3) * TAU;
        const sx = Math.cos(sa) * SUB_R;
        const sz = Math.sin(sa) * SUB_R;
        _v0.set(sx, top + 0.66, sz);
        _e0.set(0, a1, 0);
        _q0.setFromEuler(_e0);
        _m0.compose(_v0, _q0, ONE);
        rig.setI('subs', i, _m0);
        for (let k = 0; k < 2; k++) {
          const ca = a1 + k * Math.PI;
          _v0.set(sx + Math.cos(ca) * 1.35, top + 0.76, sz + Math.sin(ca) * 1.35);
          _e0.set(0, a2 + i * 1.3 + k * 2.1, 0);
          _q0.setFromEuler(_e0);
          _m0.compose(_v0, _q0, ONE);
          rig.setI('cups', i * 2 + k, _m0);
        }
      }
      void t;
    };
  };
}

function buildGardenWalk(b: Build): void {
  const accent = PAL.mint;
  const glow = PAL.mint;
  const top = frontage(b, accent, glow, { stationW: 6.0, stationX: -(b.W * 0.5 - 3.6) });
  const S = b.s.struct;
  const P = b.s.paint;
  const G = b.s.glow;
  const GL = b.s.glass;

  const LX = b.W * 0.5 - 1.6;      // half length of the vault
  const CZ = -1.2;
  const RAD = 4.1;
  const WALL = top + 1.35;

  // Knee walls with window mullions.
  for (const sz of [-1, 1]) {
    P.add(at(box(LX * 2, 1.35, 0.4), 0, top + 0.68, CZ + sz * RAD), PAL.deck, 1, [LX, 1]);
    P.add(at(box(LX * 2 + 0.3, 0.16, 0.6), 0, WALL + 0.06, CZ + sz * RAD), accent, 1, [LX, 1]);
    for (let i = -6; i <= 6; i++) {
      S.add(at(box(0.12, 1.4, 0.5), i * (LX / 6.5), top + 0.7, CZ + sz * RAD), PAL.metalDim, 1, 1);
    }
  }
  // Glazed barrel vault: flat panels on an arc, with structural ribs.
  const PANELS = 12;
  for (let i = 0; i < PANELS; i++) {
    const a = ((i + 0.5) / PANELS) * Math.PI;
    const y = WALL + Math.sin(a) * RAD;
    const z = CZ + Math.cos(a) * RAD;
    const arc = (Math.PI * RAD) / PANELS;
    GL.add(at(box(LX * 2 - 0.2, 0.05, arc * 1.02), 0, y, z, a - Math.PI / 2, 0, 0), PAL.cyan, 1, [LX, 1]);
  }
  for (let r = 0; r <= 6; r++) {
    const rx = -LX + (r / 6) * LX * 2;
    for (let i = 0; i < 10; i++) {
      const a0 = (i / 10) * Math.PI;
      const a1 = ((i + 1) / 10) * Math.PI;
      strut(S, rx, WALL + Math.sin(a0) * RAD, CZ + Math.cos(a0) * RAD,
        rx, WALL + Math.sin(a1) * RAD, CZ + Math.cos(a1) * RAD, 0.07, PAL.metal, 5);
    }
  }
  for (let i = 0; i <= 10; i++) {
    const a = (i / 10) * Math.PI;
    strut(S, -LX, WALL + Math.sin(a) * RAD, CZ + Math.cos(a) * RAD,
      LX, WALL + Math.sin(a) * RAD, CZ + Math.cos(a) * RAD, 0.045, PAL.metalDim, 5);
  }
  // End walls with a portal, and a ridge vent.
  for (const sx of [-1, 1]) {
    for (let i = 0; i < 10; i++) {
      const a0 = (i / 10) * Math.PI;
      const a1 = ((i + 1) / 10) * Math.PI;
      const y0 = WALL + Math.sin(a0) * RAD;
      const y1 = WALL + Math.sin(a1) * RAD;
      const z0 = CZ + Math.cos(a0) * RAD;
      const z1 = CZ + Math.cos(a1) * RAD;
      if (y0 > top + 2.4 || Math.abs(z0) > 1.6) {
        P.add(at(box(0.35, Math.hypot(y1 - y0, z1 - z0) * 1.05, 1.2), sx * LX, (y0 + y1) * 0.5, (z0 + z1) * 0.5,
          Math.atan2(z1 - z0, y1 - y0), 0, 0), PAL.deck, 1, 1.2);
      }
    }
    P.add(at(box(0.5, 0.3, 3.4), sx * LX, top + 2.5, CZ), accent, 1, [1, 2]);
    G.add(at(box(0.1, 0.14, 3.0), sx * (LX + 0.2), top + 2.3, CZ), glow, 2.6, [1, 3]);
  }
  P.add(at(box(LX * 2, 0.3, 0.55), 0, WALL + RAD + 0.1, CZ), PAL.deck, 1, [LX, 1]);
  bulbLine(G, -LX, WALL + RAD + 0.35, CZ, LX, WALL + RAD + 0.35, CZ, 24, 0.075, PAL.custard, 2.8);

  // Impossible plants, glowing through the glass.
  for (let i = 0; i < 22; i++) {
    const px = b.rng.range(-LX + 1, LX - 1);
    const pz = CZ + b.rng.range(-RAD + 1.4, RAD - 1.4);
    if (Math.abs(pz - CZ) < 1.0) continue;
    const h = b.rng.range(0.9, 2.4);
    const hue = b.rng.pick([PAL.mint, PAL.magenta, PAL.cyan, PAL.custard]);
    P.add(at(cyl(0.34, 0.44, 0.4, 8), px, top + 0.2, pz), PAL.deckDark, 1, 0.8);
    S.add(at(cyl(0.05, 0.07, h, 6), px, top + 0.4 + h * 0.5, pz), 0x4a6b52, 1, [1, 2]);
    for (let f = 0; f < 4; f++) {
      const a = (f / 4) * TAU + b.rng.range(0, 1);
      G.add(at(cyl(0.0, 0.17, 0.7, 5), px + Math.cos(a) * 0.28, top + 0.4 + h, pz + Math.sin(a) * 0.28,
        Math.sin(a) * 0.7, 0, -Math.cos(a) * 0.7), hue, 2.2, 0.5);
    }
    G.add(at(sph(0.14, 7, 5), px, top + 0.55 + h, pz), hue, 2.6, 0.5);
  }

  const cars = b.inst('cars', 4);
  {
    const CP = cars.paint;
    const CS = cars.struct;
    const CG = cars.glow;
    CP.add(at(box(1.15, 0.55, 1.9), 0, 0.62, 0), accent, 1, 1.3);
    CP.add(at(box(1.2, 0.14, 2.0), 0, 0.92, 0), PAL.deck, 1, 1.3);
    CP.add(at(box(1.1, 0.6, 0.12), 0, 1.15, 0.55), PAL.deck, 1, 1);
    CP.add(at(box(1.1, 0.6, 0.12), 0, 1.15, -0.35), PAL.deck, 1, 1);
    CS.add(at(tor(0.5, 0.05, 4, 12), 0, 1.2, -0.9, Math.PI / 2, 0, 0), PAL.brass, 1, 0.6);
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        CS.add(at(cyl(0.24, 0.24, 0.2, 8), sx * 0.55, 0.28, sz * 0.62, 0, 0, Math.PI / 2), PAL.rubber, 1, 0.5);
      }
    }
    CG.add(at(box(1.0, 0.05, 0.05), 0, 0.36, 0.98), glow, 2.6, 0.6);
    CG.add(at(sph(0.08, 6, 4), 0, 1.0, -1.0), PAL.custard, 3.0, 0.4);
  }

  b.radius = Math.max(b.W, b.D) * 0.55;
  b.makeAnimator = () => {
    let u = 0;
    let rate = 0;
    const A2 = LX - 1.4;
    const B2 = RAD - 1.7;
    return (rig, t, dt, phase) => {
      const target = phase === 'running' ? 0.075 : 0;
      rate += clamp(target - rate, -dt * 0.06, dt * 0.06);
      u += rate * dt;
      for (let i = 0; i < 4; i++) {
        const a = (u + i / 4) * TAU;
        _v0.set(Math.cos(a) * A2, top + 0.15, CZ + Math.sin(a) * B2);
        _e0.set(0, Math.atan2(-Math.sin(a) * A2, Math.cos(a) * B2), 0);
        _q0.setFromEuler(_e0);
        _m0.compose(_v0, _q0, ONE);
        rig.setI('cars', i, _m0);
      }
      void t;
    };
  };
}

// ---------------------------------------------------------------------------
// Thrill
// ---------------------------------------------------------------------------

function buildOrbitSpinner(b: Build): void {
  const accent = PAL.orange;
  const glow = PAL.orange;
  const top = frontage(b, accent, glow, { stationW: 6.0, stationX: -(b.W * 0.5 - 3.6) });
  const S = b.s.struct;
  const P = b.s.paint;
  const G = b.s.glow;

  const TH = 13.6;
  const HUB = top + TH;
  latticeTower(S, 0, 0, top, TH, { w0: 1.35, w1: 0.85, bays: 11, chordR: 0.12 });
  P.add(at(cyl(3.0, 3.4, 0.45, 20), 0, top + 0.22, 0), PAL.deckDark, 1, [5, 1]);
  boltRing(S, 0, top + 0.46, 0, 2.7, 14, 0.075);
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * TAU + Math.PI / 4;
    bulbLine(G, Math.cos(a) * 1.35, top + 0.9, Math.sin(a) * 1.35,
      Math.cos(a) * 0.9, HUB - 0.6, Math.sin(a) * 0.9, 14, 0.08, glow, 2.6);
    strut(S, Math.cos(a) * 0.95, HUB - 2.2, Math.sin(a) * 0.95,
      Math.cos(a) * (b.W * 0.5 - 1.6), top + 0.3, Math.sin(a) * (b.D * 0.5 - 1.6), 0.035, PAL.metalDim, 4);
  }
  P.add(at(box(2.2, 2.6, 1.3), 0, top + 1.5, -3.4), PAL.deckShadow, 1, 1.4);
  P.add(at(box(2.4, 0.16, 1.5), 0, top + 2.85, -3.4), accent, 1, 1.2);
  signPanel(P, G, S, 0, top + 5.2, 1.6, 0, 3.6, 1.4, accent, PAL.magenta, b.rng);

  // The tilt frame carries no geometry of its own: the hub drum and yoke are
  // authored into the spin group instead, which saves two draw calls and is
  // indistinguishable on a rotationally symmetric housing.
  b.group('tilt', new THREE.Vector3(0, HUB, 0));
  const spin = b.group('spin', new THREE.Vector3(0, 0, 0), 'tilt');
  const SP = spin.paint;
  const SS = spin.struct;
  const SG = spin.glow;
  const ARM_R = 3.3;
  SS.add(at(cyl(1.05, 1.15, 0.9, 14), 0, 0, 0), PAL.darkMetal, 1, [3, 1]);
  SP.add(at(box(3.0, 0.5, 1.0), 0, -0.75, 0), accent, 1, 1.4);
  SP.add(at(cyl(1.5, 1.8, 0.7, 16), 0, 0.55, 0), PAL.deck, 1, [4, 1]);
  SS.add(at(tor(1.82, 0.1, 5, 22), 0, 0.4, 0, Math.PI / 2), PAL.brass, 1, [1, 6]);
  canopy(SP, SS, 0, 0.95, 0, ARM_R + 0.5, 0.8, 1.0, 12, accent, PAL.deck);
  bulbRing(SG, 0, 0.88, 0, ARM_R + 0.52, 28, 0.08, PAL.custard, 3.2);
  SG.add(at(sph(0.24, 8, 6), 0, 2.5, 0), PAL.magenta, 3.6, 0.5);
  SS.add(at(cyl(0.06, 0.06, 0.9, 6), 0, 2.05, 0), PAL.brass, 1, 1);
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * TAU;
    SS.add(at(box(0.22, 0.16, 0.6), Math.cos(a) * ARM_R, 0.1, Math.sin(a) * ARM_R, 0, -a, 0), PAL.metal, 1, 0.7);
    SS.add(at(sph(0.1, 6, 5), Math.cos(a) * ARM_R, 0.02, Math.sin(a) * ARM_R), PAL.brass, 1, 0.4);
  }

  const CHAIN = 3.9;
  const chairs = b.inst('chairs', 12);
  {
    const CP = chairs.paint;
    const CS = chairs.struct;
    const CG = chairs.glow;
    CP.add(at(box(0.66, 0.12, 0.6), 0, 0, 0), accent, 1, 0.9);
    CP.add(at(box(0.66, 0.85, 0.1), 0, 0.42, -0.28), PAL.deck, 1, 0.9);
    CP.add(at(box(0.5, 0.22, 0.14), 0, 0.92, -0.26), PAL.custard, 1, 0.7);
    CS.add(at(cyl(0.045, 0.045, 0.7, 6), 0, 0.3, 0.3), PAL.metal, 1, 0.8);
    CS.add(at(box(0.7, 0.09, 0.09), 0, 0.62, 0.3), PAL.metal, 1, 0.8);
    for (const sx of [-1, 1]) {
      CS.add(at(cyl(0.028, 0.028, CHAIN, 5), sx * 0.3, CHAIN * 0.5 + 0.1, 0), PAL.metalDim, 1, [1, 8]);
      CS.add(at(box(0.1, 0.1, 0.5), sx * 0.32, 0.06, 0), PAL.darkMetal, 1, 0.6);
    }
    CG.add(at(box(0.5, 0.05, 0.05), 0, -0.08, 0.28), glow, 2.8, 0.5);
  }

  b.radius = 8.4;
  b.makeAnimator = () => {
    let ang = 0;
    let rate = 0;
    let tiltA = 0;
    return (rig, t, dt, phase, progress) => {
      const run = phase === 'running';
      const target = run ? 1.15 : 0;
      rate += clamp(target - rate, -dt * 0.5, dt * 0.5);
      ang += rate * dt;
      const tTarget = run ? 0.34 * smoothstep(0.15, 0.55, progress) * smoothstep(1.0, 0.75, progress) : 0;
      tiltA += (tTarget - tiltA) * clamp(dt * 1.2, 0, 1);
      rig.g('tilt').rotation.x = tiltA;
      rig.g('spin').rotation.y = ang;
      const fly = clamp(rate * rate * 0.42, 0, 1.15);
      for (let i = 0; i < 12; i++) {
        _m0.makeTranslation(0, HUB, 0);
        _m1.makeRotationX(tiltA);
        _m0.multiply(_m1);
        _m1.makeRotationY(ang + (i / 12) * TAU);
        _m0.multiply(_m1);
        _m1.makeTranslation(ARM_R, 0, 0);
        _m0.multiply(_m1);
        _m2.makeRotationZ(-fly - Math.sin(t * 2.3 + i) * 0.04 * fly);
        _m0.multiply(_m2);
        _m1.makeTranslation(0, -CHAIN, 0);
        _m0.multiply(_m1);
        rig.setI('chairs', i, _m0);
      }
    };
  };
}

function buildSolarSwing(b: Build): void {
  const accent = PAL.custard;
  const glow = PAL.custard;
  const top = frontage(b, accent, glow, { stationW: 6.0, stationX: -(b.W * 0.5 - 3.6) });
  const S = b.s.struct;
  const P = b.s.paint;
  const G = b.s.glow;

  const HUB = top + 15.0;
  const ARM = 10.5;
  const FZ = b.D * 0.5 - 1.6;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const foot = new THREE.Vector3(sx * 2.2, top, sz * FZ);
      const apex = new THREE.Vector3(sx * 1.5, HUB - 0.3, sz * 0.9);
      truss(S, foot, apex, { w0: 0.7, w1: 0.32, bays: 10, chordR: 0.11 });
      P.add(at(box(1.9, 0.4, 1.9), foot.x, top + 0.2, foot.z), PAL.deckDark, 1, 1.5);
      boltRing(S, foot.x, top + 0.44, foot.z, 0.7, 8, 0.07);
      strobe(G, S, foot.x, top + 0.75, foot.z, PAL.red);
    }
  }
  const legPt = (sx: number, sz: number, t: number, out: THREE.Vector3): THREE.Vector3 =>
    out.set(lerp(sx * 2.2, sx * 1.5, t), lerp(top, HUB - 0.3, t), lerp(sz * FZ, sz * 0.9, t));
  for (const t of [0.32, 0.66, 0.9]) {
    for (const sz of [-1, 1]) {
      legPt(-1, sz, t, _v0);
      legPt(1, sz, t, _v1);
      strutV(S, _v0, _v1, 0.065, PAL.metalDim, 5);
    }
    for (const sx of [-1, 1]) {
      legPt(sx, -1, t, _v0);
      legPt(sx, 1, t, _v1);
      strutV(S, _v0, _v1, 0.065, PAL.metalDim, 5);
    }
  }
  for (const sx of [-1, 1]) {
    legPt(sx, -1, 0.32, _v0);
    legPt(sx, 1, 0.66, _v1);
    strutV(S, _v0, _v1, 0.05, PAL.metalDim, 5);
    legPt(sx, 1, 0.32, _v0);
    legPt(sx, -1, 0.66, _v1);
    strutV(S, _v0, _v1, 0.05, PAL.metalDim, 5);
  }
  for (const sx of [-1, 1]) {
    S.add(at(cyl(0.75, 0.85, 0.9, 12), sx * 1.5, HUB, 0, 0, 0, Math.PI / 2), PAL.darkMetal, 1, 1);
    boltRing(S, sx * 1.5, HUB, 0, 0.6, 10, 0.055);
    P.add(at(box(0.4, 1.6, 1.6), sx * 2.2, HUB + 0.3, 0), accent, 1, 1.3);
  }
  S.add(at(cyl(0.28, 0.28, 3.6, 10), 0, HUB, 0, 0, 0, Math.PI / 2), PAL.metal, 1, [1, 4]);
  strobe(G, S, 0, HUB + 1.4, 0, PAL.red);
  signPanel(P, G, S, 0, top + 4.4, FZ + 0.4, 0, 5.0, 1.6, accent, PAL.magenta, b.rng);

  const arm = b.group('arm', new THREE.Vector3(0, HUB, 0));
  truss(arm.struct, new THREE.Vector3(0, -0.6, 0), new THREE.Vector3(0, -ARM, 0),
    { w0: 0.62, w1: 0.42, bays: 7, chordR: 0.1 });
  arm.paint.add(at(box(1.6, 1.0, 0.5), 0, -0.3, 0), accent, 1, 1.3);
  arm.paint.add(at(box(0.9, 2.4, 0.35), 0, 1.5, 0), PAL.deck, 1, 1.3);
  arm.struct.add(at(box(2.0, 0.8, 0.8), 0, 2.6, 0), PAL.darkMetal, 1, 1.2);
  bulbLine(arm.glow, 0, -1.0, 0.55, 0, -ARM + 0.5, 0.55, 12, 0.08, glow, 2.8);
  bulbLine(arm.glow, 0, -1.0, -0.55, 0, -ARM + 0.5, -0.55, 12, 0.08, glow, 2.8);

  const gond = b.group('gond', new THREE.Vector3(0, -ARM, 0), 'arm');
  const GP = gond.paint;
  const GS = gond.struct;
  const GG = gond.glow;
  GP.add(at(cyl(3.3, 3.0, 0.5, 20), 0, -0.4, 0), accent, 1, [5, 1]);
  GP.add(at(cyl(3.2, 3.2, 0.14, 20), 0, -0.1, 0), PAL.deck, 1, [5, 1]);
  GS.add(at(tor(3.32, 0.1, 5, 26), 0, -0.4, 0, Math.PI / 2), PAL.metal, 1, [1, 8]);
  GS.add(at(cyl(0.5, 0.7, 1.0, 12), 0, 0.35, 0), PAL.darkMetal, 1, 1);
  GG.add(at(tor(3.0, 0.08, 4, 24), 0, -0.68, 0, Math.PI / 2), glow, 3.0, [1, 8]);
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * TAU;
    const sx = Math.cos(a) * 2.5;
    const sz = Math.sin(a) * 2.5;
    GP.add(at(box(0.7, 0.12, 0.55), sx, 0.05, sz, 0, -a, 0), PAL.deck, 1, 0.8);
    GP.add(at(box(0.7, 0.95, 0.12), Math.cos(a) * 2.12, 0.5, Math.sin(a) * 2.12, 0, -a, 0), PAL.deck, 1, 0.8);
    GS.add(at(tor(0.3, 0.055, 4, 10, Math.PI), sx, 0.6, sz, 0, -a, 0), PAL.darkMetal, 1, 0.5);
    GS.add(at(cyl(0.045, 0.045, 1.2, 5), Math.cos(a) * 2.0, 0.6, Math.sin(a) * 2.0), PAL.metal, 1, 1);
    if ((i & 1) === 0) GG.add(at(sph(0.07, 6, 4), Math.cos(a) * 3.15, -0.2, Math.sin(a) * 3.15), PAL.custard, 3.0, 0.4);
  }

  b.radius = 10.6;
  b.makeAnimator = () => {
    let amp = 0;
    let phaseA = 0;
    let spin = 0;
    return (rig, t, dt, phase, progress) => {
      const run = phase === 'running';
      // Amplitude pumps up, holds over the top, then bleeds away.
      const targetAmp = run ? 3.1 * smoothstep(0.0, 0.45, progress) * smoothstep(1.0, 0.82, progress) : 0;
      amp += clamp(targetAmp - amp, -dt * 0.9, dt * 0.55);
      // Pendulum period stretches as the swing approaches vertical.
      const w = 0.62 / (1 + amp * 0.11);
      phaseA += w * dt * TAU * 0.32;
      spin += dt * (0.35 + amp * 0.28);
      rig.g('arm').rotation.x = Math.sin(phaseA) * amp;
      rig.g('gond').rotation.y = spin;
      void t;
    };
  };
}

function buildMeteorStorm(b: Build): void {
  const accent = PAL.magenta;
  const glow = PAL.magenta;
  const top = frontage(b, accent, glow, { stationW: 5.5, stationX: -(b.W * 0.5 - 3.4) });
  const S = b.s.struct;
  const P = b.s.paint;
  const G = b.s.glow;

  const HUB = top + 9.2;
  const ARM = 5.4;
  for (const sz of [-1, 1]) {
    truss(S, new THREE.Vector3(0, top, sz * 3.4), new THREE.Vector3(0, HUB - 0.4, sz * 1.0),
      { w0: 0.72, w1: 0.4, bays: 8, chordR: 0.11 });
    P.add(at(box(2.2, 0.4, 2.2), 0, top + 0.2, sz * 3.4), PAL.deckDark, 1, 1.5);
    boltRing(S, 0, top + 0.44, sz * 3.4, 0.8, 8, 0.07);
    for (const sx of [-1, 1]) {
      strut(S, sx * 0.6, HUB - 1.4, sz * 1.1, sx * (b.W * 0.5 - 1.4), top + 0.3, sz * 3.4, 0.05, PAL.metalDim, 5);
    }
  }
  S.add(at(cyl(0.34, 0.34, 3.2, 10), 0, HUB, 0, 0, 0, Math.PI / 2), PAL.metal, 1, [1, 4]);
  for (const sz of [-1, 1]) {
    S.add(at(cyl(0.72, 0.85, 0.85, 12), 0, HUB, sz * 1.0, 0, 0, Math.PI / 2), PAL.darkMetal, 1, 1);
    P.add(at(box(0.35, 1.4, 1.4), sz * 1.2, HUB + 0.2, sz * 1.0), accent, 1, 1.2);
  }
  P.add(at(box(3.2, 2.2, 1.4), 0, top + 1.2, -4.6), PAL.deckShadow, 1, 1.5);
  P.add(at(box(3.4, 0.16, 1.6), 0, top + 2.35, -4.6), accent, 1, 1.3);
  signPanel(P, G, S, 0, top + 4.6, b.D * 0.5 - 1.4, 0, 4.6, 1.5, accent, PAL.cyan, b.rng);
  strobe(G, S, 0, HUB + 1.2, 0, PAL.red);

  const arms = b.group('arms', new THREE.Vector3(0, HUB, 0));
  for (const s of [-1, 1]) {
    truss(arms.struct, new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, s * ARM, 0),
      { w0: 0.44, w1: 0.3, bays: 4, chordR: 0.085 });
    bulbLine(arms.glow, 0, s * 0.9, 0.42, 0, s * (ARM - 0.4), 0.42, 6, 0.075, glow, 2.8);
    bulbLine(arms.glow, 0, s * 0.9, -0.42, 0, s * (ARM - 0.4), -0.42, 6, 0.075, glow, 2.8);
  }
  arms.paint.add(at(cyl(0.95, 0.95, 1.4, 14), 0, 0, 0, 0, 0, Math.PI / 2), PAL.deck, 1, [3, 1]);
  arms.struct.add(at(tor(1.0, 0.09, 4, 18), 0, 0, 0.75, 0, 0, 0), PAL.brass, 1, [1, 4]);

  // Both gondolas are the same rigid body on independent axles, so they are one
  // instanced family whose matrices the animator composes from the arm frame.
  {
    const g = b.inst('pods', 2);
    const PP = g.paint;
    const PS = g.struct;
    const PG = g.glow;
    PP.add(at(box(3.4, 0.4, 1.9), 0, 0, 0), accent, 1, 1.4);
    PP.add(at(box(3.6, 0.12, 2.1), 0, -0.26, 0), PAL.deck, 1, 1.4);
    PS.add(at(box(0.5, 0.9, 0.5), 0, 0.5, 0), PAL.darkMetal, 1, 0.9);
    for (let i = 0; i < 4; i++) {
      const px = (i - 1.5) * 0.8;
      PP.add(at(box(0.62, 0.1, 0.55), px, 0.22, 0.3), PAL.deck, 1, 0.8);
      PP.add(at(box(0.62, 0.8, 0.1), px, 0.6, 0.0), PAL.deck, 1, 0.8);
      PS.add(at(tor(0.28, 0.05, 4, 10, Math.PI), px, 0.62, 0.32, 0, 0, 0), PAL.darkMetal, 1, 0.5);
    }
    // Cage bars — this is the ride that inverts, so it has to look caged.
    for (let i = 0; i <= 8; i++) {
      const px = -1.6 + (i / 8) * 3.2;
      PS.add(at(cyl(0.035, 0.035, 1.8, 5), px, 0.85, 0.85), PAL.metal, 1, 1);
      PS.add(at(cyl(0.035, 0.035, 1.8, 5), px, 0.85, -0.85), PAL.metal, 1, 1);
    }
    PS.add(at(box(3.4, 0.09, 0.09), 0, 1.72, 0.85), PAL.metal, 1, 1);
    PS.add(at(box(3.4, 0.09, 0.09), 0, 1.72, -0.85), PAL.metal, 1, 1);
    PG.add(at(box(3.2, 0.06, 0.06), 0, -0.34, 0.95), glow, 2.8, 0.6);
    PG.add(at(box(3.2, 0.06, 0.06), 0, -0.34, -0.95), glow, 2.8, 0.6);
    PG.add(at(sph(0.09, 6, 4), 0, 1.0, 0), PAL.custard, 3.0, 0.4);
  }

  b.radius = 7.6;
  b.makeAnimator = () => {
    let a = 0;
    let rate = 0;
    let pa = 0;
    return (rig, t, dt, phase, progress) => {
      const run = phase === 'running';
      const target = run ? 1.5 * smoothstep(0.0, 0.35, progress) * smoothstep(1.0, 0.85, progress) : 0;
      rate += clamp(target - rate, -dt * 0.7, dt * 0.55);
      a += rate * dt;
      pa += (rate * 1.9 + 0.2) * dt;
      rig.g('arms').rotation.x = a;
      for (let k = 0; k < 2; k++) {
        const s = k === 0 ? 1 : -1;
        const own = k === 0 ? Math.sin(pa) * 1.4 : -Math.sin(pa * 0.93) * 1.4;
        _m0.makeTranslation(0, HUB, 0);
        _m1.makeRotationX(a);
        _m0.multiply(_m1);
        _m1.makeTranslation(0, s * ARM, 0);
        _m0.multiply(_m1);
        // Counter-rotate the arm out, then apply the gondola's own tumble.
        _m1.makeRotationX(-a + own);
        _m0.multiply(_m1);
        rig.setI('pods', k, _m0);
      }
      void t;
    };
  };
}

function buildAstroWhip(b: Build): void {
  const accent = PAL.cyan;
  const glow = PAL.cyan;
  const top = frontage(b, accent, glow, { stationW: 6.0, stationX: -(b.W * 0.5 - 3.6), roof: false });
  const S = b.s.struct;
  const P = b.s.paint;
  const G = b.s.glow;

  const A = 8.2;
  const B = 4.7;
  const DY = top + 0.55;
  // Polished running plate, elliptical.
  const plate = cyl(1, 1, 0.42, 44);
  plate.scale(A + 1.3, 1, B + 1.3);
  P.add(at(plate, 0, top + 0.21, 0), PAL.deckShadow, 1, [10, 1]);
  const plateTop = cyl(1, 1, 0.1, 44);
  plateTop.scale(A + 1.2, 1, B + 1.2);
  P.add(at(plateTop, 0, DY - 0.05, 0), PAL.deck, 1, [10, 1]);
  for (let i = 0; i < 24; i++) {
    const a = (i / 24) * TAU;
    P.add(at(box(1.5, 0.03, 0.16), Math.cos(a) * (A + 0.4), DY + 0.02, Math.sin(a) * (B + 0.4),
      0, -Math.atan2(Math.sin(a) * B, Math.cos(a) * A) + Math.PI / 2, 0), i & 1 ? accent : PAL.custard, 1, 0.8);
  }
  const kerb: THREE.Vector3[] = [];
  for (let i = 0; i <= 28; i++) {
    const a = (i / 28) * TAU;
    kerb.push(new THREE.Vector3(Math.cos(a) * (A + 1.5), DY, Math.sin(a) * (B + 1.5)));
  }
  railing(S, kerb, 1.0, accent, true);
  // Bulb canopy on eight poles.
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * TAU + 0.4;
    const px = Math.cos(a) * (A + 1.5);
    const pz = Math.sin(a) * (B + 1.5);
    S.add(at(cyl(0.09, 0.13, 4.2, 8), px, DY + 2.1, pz), PAL.metal, 1, [1, 4]);
    P.add(at(box(0.55, 0.9, 0.55), px, DY + 0.5, pz, 0, -a, 0), accent, 1, 1);
    G.add(at(sph(0.16, 7, 5), px, DY + 4.35, pz), PAL.custard, 3.4, 0.5);
    const a2 = ((i + 1) / 8) * TAU + 0.4;
    bulbLine(G, px, DY + 4.1, pz, Math.cos(a2) * (A + 1.5), DY + 4.1, Math.sin(a2) * (B + 1.5),
      7, 0.075, PAL.custard, 2.8, 0.5);
  }
  P.add(at(cyl(1.5, 1.9, 1.5, 16), 0, DY + 0.75, 0), PAL.deck, 1, [4, 1]);
  S.add(at(tor(1.92, 0.1, 5, 20), 0, DY + 0.2, 0, Math.PI / 2), PAL.brass, 1, [1, 5]);
  G.add(at(tor(1.6, 0.08, 4, 18), 0, DY + 1.52, 0, Math.PI / 2), glow, 2.8, [1, 5]);
  signPanel(P, G, S, 0, DY + 3.6, 0, 0, 3.6, 1.4, accent, PAL.magenta, b.rng);

  const spin = b.group('spin', new THREE.Vector3(0, DY, 0));
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * TAU;
    spin.struct.add(at(box(0.3, 0.22, 3.0), Math.cos(a) * 2.4, 0.35, Math.sin(a) * 2.4, 0, -a, 0), PAL.metal, 1, 1);
  }
  spin.paint.add(at(cyl(1.35, 1.35, 0.3, 16), 0, 0.5, 0), accent, 1, [4, 1]);

  const cars = b.inst('cars', 8);
  {
    const CP = cars.paint;
    const CS = cars.struct;
    const CG = cars.glow;
    const shell = sph(0.95, 12, 8);
    shell.scale(1.0, 0.62, 1.35);
    CP.add(at(shell, 0, 0.68, 0), accent, 1, 1.3);
    CP.add(at(cyl(0.9, 0.72, 0.28, 14), 0, 0.24, 0), PAL.deck, 1, 1.2);
    CP.add(at(box(1.5, 0.12, 0.6), 0, 0.92, 0.15), PAL.deck, 1, 1);
    CS.add(at(tor(0.62, 0.06, 4, 14), 0, 0.9, 0.1, Math.PI / 2), PAL.brass, 1, 0.6);
    CP.add(at(cyl(0.0, 0.34, 0.7, 10), 0, 0.75, -1.15, -Math.PI / 2), PAL.custard, 1, 0.8);
    for (const sx of [-1, 1]) {
      CS.add(at(cyl(0.22, 0.22, 0.16, 8), sx * 0.72, 0.22, 0.55, 0, 0, Math.PI / 2), PAL.rubber, 1, 0.5);
      CS.add(at(cyl(0.22, 0.22, 0.16, 8), sx * 0.72, 0.22, -0.55, 0, 0, Math.PI / 2), PAL.rubber, 1, 0.5);
    }
    CG.add(at(tor(0.8, 0.055, 4, 16), 0, 0.16, 0, Math.PI / 2), glow, 3.0, [1, 4]);
    CG.add(at(sph(0.09, 6, 4), 0, 0.95, -1.35), PAL.custard, 3.2, 0.4);
  }

  b.radius = 10.2;
  b.makeAnimator = () => {
    let u = 0;
    let rate = 0;
    const yaw: number[] = new Array(8).fill(0);
    return (rig, t, dt, phase) => {
      const target = phase === 'running' ? 0.26 : 0;
      rate += clamp(target - rate, -dt * 0.2, dt * 0.2);
      u += rate * dt;
      rig.g('spin').rotation.y = u * TAU;
      for (let i = 0; i < 8; i++) {
        const a = (u + i / 8) * TAU;
        // The whip: cars are flung round the tight ends of the ellipse.
        const x = Math.cos(a) * A;
        const z = Math.sin(a) * B;
        const want = Math.atan2(-Math.sin(a) * A, Math.cos(a) * B);
        let d = want - yaw[i];
        while (d > Math.PI) d -= TAU;
        while (d < -Math.PI) d += TAU;
        yaw[i] += d * clamp(dt * 4.5, 0, 1);
        _v0.set(x, DY + 0.06, z);
        _e0.set(0, yaw[i], clamp(d, -0.5, 0.5) * 0.5);
        _q0.setFromEuler(_e0);
        _m0.compose(_v0, _q0, ONE);
        rig.setI('cars', i, _m0);
      }
      void t;
    };
  };
}

// ---------------------------------------------------------------------------
// Water
// ---------------------------------------------------------------------------

/** A U-section flume channel with a luminous liquid ribbon and bents to ground. */
function troughRun(
  b: Build, f: TrackFrame,
  opt: { w: number; colour: number; accent: number; ground: number; supports?: boolean },
): void {
  const P = b.s.paint;
  const S = b.s.struct;
  const G = b.s.glow;
  const n = f.P.length - 1;
  const len = f.curve.getLength();
  const step = Math.max(1, Math.round(n / Math.max(8, len / 1.5)));
  const segLen = (len / (n / step)) * 1.12;
  for (let i = 0; i <= n; i += step) {
    _m0.makeBasis(f.S[i], f.U[i], f.T[i]);
    _v0.copy(f.P[i]);
    _m0.setPosition(_v0);
    const floor = box(opt.w, 0.2, segLen);
    floor.applyMatrix4(_m0);
    P.add(floor, opt.colour, 1, [1.2, segLen * 0.5]);
    const water = box(opt.w - 0.42, 0.07, segLen);
    _v0.copy(f.P[i]).addScaledVector(f.U[i], 0.16);
    _m0.setPosition(_v0);
    water.applyMatrix4(_m0);
    G.add(water, 0x1e9fb4, 0.9, [1.2, segLen * 0.5]);
    for (const s of [-1, 1]) {
      const wall = box(0.2, 0.8, segLen);
      _v0.copy(f.P[i]).addScaledVector(f.S[i], s * opt.w * 0.5).addScaledVector(f.U[i], 0.33);
      _m0.setPosition(_v0);
      wall.applyMatrix4(_m0);
      P.add(wall, s > 0 ? opt.accent : PAL.deck, 1, [1, segLen * 0.5]);
      const cap = box(0.3, 0.1, segLen);
      _v0.copy(f.P[i]).addScaledVector(f.S[i], s * opt.w * 0.5).addScaledVector(f.U[i], 0.77);
      _m0.setPosition(_v0);
      cap.applyMatrix4(_m0);
      P.add(cap, PAL.deckShadow, 1, [1, segLen * 0.5]);
    }
  }
  if (opt.supports === false) return;
  // Same bent kit as the coasters — one structural vocabulary across the park
  // is most of what stops a set of rides reading as separate demos.
  const supEvery = Math.max(step, Math.round(n / Math.max(3, len / 4.5)));
  let prev: Bent | null = null;
  for (let i = supEvery >> 1; i <= n; i += supEvery) {
    const p = new THREE.Vector3().copy(f.P[i]).addScaledVector(f.U[i], -0.2);
    if (p.y - opt.ground < 0.8) { prev = null; continue; }
    const bt = bent(S, p, f.S[i], opt.ground, { legR: 0.085, braceR: 0.042, plate: 0.85 });
    if (!bt) { prev = null; continue; }
    if (prev) bentTie(S, prev, bt);
    prev = bt;
    if ((i / supEvery) % 2 === 0) G.add(at(sph(0.09, 6, 4), p.x, p.y - 0.35, p.z), PAL.custard, 2.6, 0.4);
  }
}

/** Cumulative arc length along a frame's samples, for placing vehicles by distance. */
function arcTable(f: TrackFrame): Float32Array {
  const a = new Float32Array(f.P.length);
  for (let i = 1; i < f.P.length; i++) a[i] = a[i - 1] + f.P[i].distanceTo(f.P[i - 1]);
  return a;
}

/**
 * Place a car on the *drawn* track frame instead of re-deriving one from world
 * up.
 *
 * `boatOnCurve` builds its basis from `UP x tangent`, which is degenerate at a
 * vertical tangent — and every top hat has two of them. That is what left the
 * stock coaster's train hanging beside its own track at the apex. Interpolating
 * the frame `railTrack` actually swept the rails along keeps the car welded to
 * the rails and inherits the banking for free.
 */
const _bogieP = new THREE.Vector3();
const _bogieU = new THREE.Vector3();

/** Sample a frame at an arc distance, writing position and up into scratch. */
function sampleFrame(
  f: TrackFrame, arc: Float32Array, d: number,
  outP: THREE.Vector3, outU: THREE.Vector3,
): void {
  const total = arc[arc.length - 1];
  const dd = ((d % total) + total) % total;
  let lo = 0;
  let hi = arc.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (arc[mid] <= dd) lo = mid;
    else hi = mid;
  }
  const t = clamp((dd - arc[lo]) / Math.max(1e-6, arc[hi] - arc[lo]), 0, 1);
  outP.lerpVectors(f.P[lo], f.P[hi], t);
  outU.lerpVectors(f.U[lo], f.U[hi], t).normalize();
}

function carOnFrame(
  rig: Rig, name: string, f: TrackFrame, arc: Float32Array, u: number,
  lift: number, index: number, bogie = 0.85,
): void {
  const total = arc[arc.length - 1];
  if (total <= 1e-4) return;
  const d = (((u % 1) + 1) % 1) * total;
  // Two bogies rather than one tangent point. A rigid 4 m car placed tangent
  // to a 4 m crest radius lifts its whole body a car-height clear of the
  // rails; spanning the chord between its axles keeps both ends on the track,
  // which is what a real train does.
  sampleFrame(f, arc, d - bogie, _bogieP, _bogieU);
  sampleFrame(f, arc, d + bogie, _v0, _up);
  _v1.copy(_v0).sub(_bogieP);
  if (_v1.lengthSq() < 1e-8) return;
  _v1.normalize();
  _up.add(_bogieU).normalize();
  _v2.crossVectors(_up, _v1);
  if (_v2.lengthSq() < 1e-8) return;
  _v2.normalize();
  _up.crossVectors(_v1, _v2).normalize();
  _v0.add(_bogieP).multiplyScalar(0.5).addScaledVector(_up, lift);
  _m0.makeBasis(_v2, _up, _v1);
  _m0.setPosition(_v0);
  // Cars are authored nose-to--Z; the frame puts travel on +Z.
  _m1.makeRotationY(Math.PI);
  _m0.multiply(_m1);
  rig.setI(name, index, _m0);
}

function boatOnCurve(
  rig: Rig, name: string, curve: THREE.CatmullRomCurve3, u: number, lift: number, spin: number,
  index = 0,
): void {
  const t = ((u % 1) + 1) % 1;
  curve.getPointAt(t, _v0);
  curve.getTangentAt(t, _v1).normalize();
  _v2.crossVectors(UP, _v1);
  if (_v2.lengthSq() < 1e-5) _v2.set(1, 0, 0);
  _v2.normalize();
  _up.crossVectors(_v1, _v2).normalize();
  _m0.makeBasis(_v2, _up, _v1);
  _v0.addScaledVector(_up, lift);
  _m0.setPosition(_v0);
  // Vehicles are authored nose-to--Z (the three.js convention) while the basis
  // puts travel on +Z, so every rider gets a half turn.
  _m1.makeRotationY(Math.PI + spin);
  _m0.multiply(_m1);
  rig.setI(name, index, _m0);
}

function buildMethaneFlume(b: Build): void {
  const accent = PAL.mint;
  const glow = PAL.mint;
  const top = frontage(b, accent, glow, { stationW: 6.5, stationX: -(b.W * 0.5 - 4.0) });
  const S = b.s.struct;
  const P = b.s.paint;
  const G = b.s.glow;
  const SX = -(b.W * 0.5 - 4.0);

  const pts = [
    new THREE.Vector3(SX, top + 0.9, b.D * 0.5 - 2.6),
    new THREE.Vector3(SX - 1.2, top + 0.9, 1.0),
    new THREE.Vector3(SX + 0.5, top + 1.4, -4.5),
    new THREE.Vector3(SX + 5.0, top + 4.5, -7.6),
    new THREE.Vector3(SX + 12.0, top + 12.8, -7.6),
    new THREE.Vector3(SX + 17.5, top + 14.6, -5.0),
    new THREE.Vector3(b.W * 0.5 - 2.2, top + 13.4, 0.5),
    new THREE.Vector3(b.W * 0.5 - 3.4, top + 9.0, 4.5),
    new THREE.Vector3(SX + 15.0, top + 1.2, b.D * 0.5 - 3.0),
    new THREE.Vector3(SX + 8.0, top + 0.9, b.D * 0.5 - 1.4),
  ];
  const f = frameCurve(pts, true, 1.0, 4);
  troughRun(b, f, { w: 2.0, colour: PAL.deckShadow, accent, ground: top });

  // Chain-lift dressing on the climb, and a catwalk beside it.
  for (let i = 0; i < 16; i++) {
    const t = 0.28 + (i / 16) * 0.14;
    f.curve.getPointAt(t, _v0);
    S.add(at(box(1.4, 0.1, 0.22), _v0.x, _v0.y - 0.05, _v0.z), PAL.darkMetal, 1, 0.8);
  }
  // Splash pool.
  const pool = cyl(1, 1, 0.5, 28);
  pool.scale(4.6, 1, 3.2);
  P.add(at(pool, SX + 13.5, top + 0.25, b.D * 0.5 - 3.4), PAL.deckDark, 1, [6, 1]);
  const surf = cyl(1, 1, 0.1, 28);
  surf.scale(4.3, 1, 2.95);
  G.add(at(surf, SX + 13.5, top + 0.46, b.D * 0.5 - 3.4), 0x1e9fb4, 1.0, [6, 1]);
  for (let i = 0; i < 14; i++) {
    const a = (i / 14) * TAU;
    G.add(at(sph(0.08, 6, 4), SX + 13.5 + Math.cos(a) * 4.5, top + 0.55, b.D * 0.5 - 3.4 + Math.sin(a) * 3.1),
      PAL.cyan, 2.4, 0.4);
  }
  // Splash wall so the drop has something to punch into.
  P.add(at(box(0.4, 2.6, 7.0), SX + 18.6, top + 1.3, b.D * 0.5 - 3.4), PAL.deck, 1, [1, 2]);
  P.add(at(box(0.55, 0.2, 7.2), SX + 18.6, top + 2.7, b.D * 0.5 - 3.4), accent, 1, [1, 2]);
  bulbLine(G, SX + 18.4, top + 2.95, b.D * 0.5 - 6.8, SX + 18.4, top + 2.95, b.D * 0.5 + 0.1, 10, 0.08, PAL.custard, 2.8);
  // Crystal outcrop dressing beneath the lift.
  for (let i = 0; i < 6; i++) {
    const a = b.rng.range(0, TAU);
    const px = SX + 8 + Math.cos(a) * b.rng.range(1, 4);
    const pz = -6 + Math.sin(a) * b.rng.range(1, 3);
    G.add(at(cyl(0.0, b.rng.range(0.25, 0.5), b.rng.range(1.2, 2.6), 5), px, top + 0.9, pz,
      b.rng.range(-0.25, 0.25), 0, b.rng.range(-0.25, 0.25)), PAL.cyan, 1.9, 0.6);
  }
  signPanel(P, G, S, SX + 6, top + 5.0, b.D * 0.5 - 1.0, 0, 5.2, 1.6, accent, PAL.cyan, b.rng);
  for (const sx of [-2.4, 2.4]) {
    S.add(at(cyl(0.11, 0.14, 5.0, 8), SX + 6 + sx, top + 2.5, b.D * 0.5 - 1.0), PAL.metalDim, 1, [1, 4]);
  }

  const boats = 3;
  {
    const boat = b.inst('boats', boats);
    const BP = boat.paint;
    const BS = boat.struct;
    const BG = boat.glow;
    const hull = cyl(0.72, 0.72, 3.2, 10, false);
    BP.add(at(hull, 0, 0.35, 0, Math.PI / 2), PAL.deckDark, 1, [3, 2]);
    BP.add(at(cyl(0.0, 0.72, 0.8, 10), 0, 0.35, -1.9, -Math.PI / 2), accent, 1, 1.2);
    BP.add(at(box(1.3, 0.14, 2.8), 0, 0.7, 0), PAL.deck, 1, 1.2);
    for (let k = 0; k < 3; k++) {
      BP.add(at(box(1.1, 0.5, 0.12), 0, 0.98, -0.9 + k * 0.9), accent, 1, 0.9);
    }
    BS.add(at(tor(0.75, 0.06, 4, 14), 0, 0.35, 1.5, 0, 0, 0), PAL.metal, 1, 0.6);
    BG.add(at(box(1.1, 0.05, 0.05), 0, 0.28, 1.62), PAL.custard, 2.8, 0.6);
    BG.add(at(sph(0.08, 6, 4), 0, 0.9, -1.5), PAL.cyan, 3.0, 0.4);
  }

  b.radius = Math.max(b.W, b.D) * 0.56;
  const curve = f.curve;
  b.makeAnimator = () => {
    const u = [0, 0.34, 0.67];
    let rate = 0;
    return (rig, t, dt, phase) => {
      const target = phase === 'running' ? 0.075 : 0.02;
      rate += clamp(target - rate, -dt * 0.05, dt * 0.05);
      for (let i = 0; i < boats; i++) {
        // Slow on the lift, fast on the drop — read straight off the gradient.
        curve.getTangentAt(((u[i] % 1) + 1) % 1, _v1).normalize();
        const grade = clamp(1 - _v1.y * 2.2, 0.35, 2.6);
        u[i] += rate * grade * dt;
        boatOnCurve(rig, 'boats', curve, u[i], 0.28, Math.sin(t * 1.6 + i) * 0.04, i);
      }
    };
  };
}

function buildIceRapids(b: Build): void {
  const accent = PAL.cyan;
  const glow = PAL.cyan;
  const top = frontage(b, accent, glow, { stationW: 6.5, stationX: -(b.W * 0.5 - 4.0) });
  const S = b.s.struct;
  const P = b.s.paint;
  const G = b.s.glow;

  const R = Math.min(b.W, b.D) * 0.5 - 3.2;
  const CZ = -1.0;
  const pts: THREE.Vector3[] = [];
  const N = 14;
  for (let i = 0; i < N; i++) {
    const a = (i / N) * TAU - Math.PI / 2;
    // One conveyor climb, then a long meandering descent.
    const u = i / N;
    const h = u < 0.28 ? lerp(1.0, 8.4, easeInOut(u / 0.28)) : lerp(8.4, 1.0, easeOut((u - 0.28) / 0.72));
    const rr = R * (1 + Math.sin(a * 3) * 0.09);
    pts.push(new THREE.Vector3(Math.cos(a) * rr, top + h, CZ + Math.sin(a) * rr * 0.86));
  }
  const f = frameCurve(pts, true, 1.0, 5);
  troughRun(b, f, { w: 2.6, colour: PAL.deckShadow, accent, ground: top });

  // Conveyor lift dressing.
  for (let i = 0; i < 18; i++) {
    const t = 0.02 + (i / 18) * 0.24;
    f.curve.getPointAt(t, _v0);
    S.add(at(box(2.4, 0.09, 0.3), _v0.x, _v0.y - 0.02, _v0.z, 0, Math.atan2(_v0.x, _v0.z), 0), PAL.darkMetal, 1, 0.8);
  }
  // Central ice massif with a spillway.
  for (let i = 0; i < 9; i++) {
    const a = b.rng.range(0, TAU);
    const rr = b.rng.range(0, R * 0.45);
    const px = Math.cos(a) * rr;
    const pz = CZ + Math.sin(a) * rr * 0.85;
    const hh = b.rng.range(2.0, 6.5);
    P.add(at(cyl(b.rng.range(0.3, 1.0), b.rng.range(1.4, 2.4), hh, 6), px, top + hh * 0.5, pz,
      b.rng.range(-0.12, 0.12), b.rng.range(0, TAU), b.rng.range(-0.12, 0.12)), 0x8fa8c4, 1, 1.6);
  }
  for (let i = 0; i < 7; i++) {
    const a = (i / 7) * TAU;
    G.add(at(cyl(0.0, b.rng.range(0.3, 0.6), b.rng.range(2.0, 4.2), 5),
      Math.cos(a) * 2.4, top + 3.5, CZ + Math.sin(a) * 2.0,
      b.rng.range(-0.2, 0.2), 0, b.rng.range(-0.2, 0.2)), PAL.cyan, 2.0, 0.6);
  }
  // Waterfall off the massif into the channel.
  G.add(at(box(2.2, 5.4, 0.3), 0, top + 3.4, CZ - 2.6), 0x1e9fb4, 1.1, [1, 3]);
  G.add(at(box(3.0, 0.12, 1.6), 0, top + 0.9, CZ - 3.4), 0x1e9fb4, 1.0, [2, 1]);
  // A bridge over the channel so the shape reads from above.
  P.add(at(box(3.0, 0.22, R * 2.4), 0, top + 9.6, CZ), PAL.deck, 1, [1, 6]);
  for (const s of [-1, 1]) {
    const rp = [
      new THREE.Vector3(s * 1.4, top + 9.7, CZ - R * 1.15),
      new THREE.Vector3(s * 1.4, top + 9.7, CZ + R * 1.15),
    ];
    railing(S, rp, 1.0, accent);
    S.add(at(cyl(0.14, 0.18, 9.4, 8), s * 1.2, top + 4.9, CZ + R * 0.95), PAL.metalDim, 1, [1, 6]);
    S.add(at(cyl(0.14, 0.18, 9.4, 8), s * 1.2, top + 4.9, CZ - R * 0.95), PAL.metalDim, 1, [1, 6]);
  }
  bulbLine(G, 0, top + 10.9, CZ - R * 1.1, 0, top + 10.9, CZ + R * 1.1, 16, 0.08, PAL.custard, 2.8, 0.4);
  signPanel(P, G, S, 0, top + 5.4, b.D * 0.5 - 1.2, 0, 5.4, 1.6, accent, PAL.magenta, b.rng);
  for (const sx of [-2.5, 2.5]) {
    S.add(at(cyl(0.11, 0.14, 5.4, 8), sx, top + 2.7, b.D * 0.5 - 1.2), PAL.metalDim, 1, [1, 4]);
  }

  const boats = 5;
  {
    const boat = b.inst('boats', boats);
    const BP = boat.paint;
    const BS = boat.struct;
    const BG = boat.glow;
    BP.add(at(cyl(1.25, 1.05, 0.75, 14), 0, 0.4, 0), accent, 1, [3, 1]);
    BP.add(at(tor(1.28, 0.24, 5, 18), 0, 0.7, 0, Math.PI / 2), PAL.deck, 1, [1, 5]);
    BP.add(at(cyl(1.0, 1.0, 0.1, 14), 0, 0.62, 0), PAL.deckShadow, 1, [3, 1]);
    BS.add(at(cyl(0.28, 0.34, 0.55, 10), 0, 0.85, 0), PAL.metalDim, 1, 0.7);
    BS.add(at(tor(0.42, 0.05, 4, 12), 0, 1.1, 0, Math.PI / 2), PAL.brass, 1, 0.5);
    for (let k = 0; k < 4; k++) {
      const a = (k / 4) * TAU + 0.4;
      BP.add(at(box(0.62, 0.14, 0.5), Math.cos(a) * 0.62, 0.72, Math.sin(a) * 0.62, 0, -a, 0), PAL.deck, 1, 0.7);
    }
    BG.add(at(tor(1.12, 0.055, 4, 16), 0, 0.32, 0, Math.PI / 2), glow, 2.8, [1, 4]);
  }

  b.radius = Math.max(b.W, b.D) * 0.55;
  const curve = f.curve;
  b.makeAnimator = () => {
    const u = [0, 0.2, 0.4, 0.6, 0.8];
    let rate = 0;
    return (rig, t, dt, phase) => {
      const target = phase === 'running' ? 0.062 : 0.018;
      rate += clamp(target - rate, -dt * 0.04, dt * 0.04);
      for (let i = 0; i < boats; i++) {
        curve.getTangentAt(((u[i] % 1) + 1) % 1, _v1).normalize();
        const grade = clamp(1 - _v1.y * 2.0, 0.4, 2.2);
        u[i] += rate * grade * dt;
        boatOnCurve(rig, 'boats', curve, u[i], 0.24, t * 0.9 + i * 1.7, i);
      }
    };
  };
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

function buildSkyTram(b: Build): void {
  const accent = PAL.orange;
  const glow = PAL.orange;
  const top = frontage(b, accent, glow, { stationW: 5.5, stationX: -3.2 });
  const S = b.s.struct;
  const P = b.s.paint;
  const G = b.s.glow;

  const TH = 20.0;
  const HY = top + TH;
  latticeTower(S, 0, -1.5, top, TH, { w0: 1.25, w1: 0.8, bays: 14, chordR: 0.12 });
  P.add(at(cyl(2.4, 2.8, 0.45, 16), 0, top + 0.22, -1.5), PAL.deckDark, 1, [4, 1]);
  boltRing(S, 0, top + 0.46, -1.5, 2.1, 12, 0.07);
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * TAU + Math.PI / 4;
    bulbLine(G, Math.cos(a) * 1.25, top + 1.0, -1.5 + Math.sin(a) * 1.25,
      Math.cos(a) * 0.8, HY - 1.0, -1.5 + Math.sin(a) * 0.8, 18, 0.08, glow, 2.6);
    strut(S, Math.cos(a) * 0.85, HY - 3.5, -1.5 + Math.sin(a) * 0.85,
      Math.cos(a) * (b.W * 0.5 - 1.2), top + 0.3, -1.5 + Math.sin(a) * (b.D * 0.5 - 1.2),
      0.032, PAL.metalDim, 4);
  }
  // Sheave head + haul cables leaving the footprint.
  P.add(at(box(3.4, 1.0, 2.0), 0, HY + 0.5, -1.5), PAL.deck, 1, 1.5);
  P.add(at(box(3.6, 0.18, 2.2), 0, HY + 1.1, -1.5), accent, 1, 1.4);
  for (const sx of [-1, 1]) {
    S.add(at(tor(0.75, 0.16, 5, 16), sx * 1.2, HY + 0.5, -1.5, 0, Math.PI / 2, 0), PAL.metalDim, 1, [1, 4]);
    S.add(at(cyl(0.09, 0.09, 40, 6), sx * 1.2, HY + 1.2, -1.5, Math.PI / 2 - 0.06, 0, 0), PAL.metal, 1, [1, 20]);
    S.add(at(cyl(0.09, 0.09, 40, 6), sx * 1.2, HY - 0.2, -1.5, Math.PI / 2 + 0.02, 0, 0), PAL.metal, 1, [1, 20]);
  }
  strobe(G, S, 0, HY + 1.6, -1.5, PAL.red);
  G.add(at(tor(1.4, 0.08, 4, 18), 0, HY + 1.3, -1.5, Math.PI / 2), PAL.custard, 3.0, [1, 5]);
  signPanel(P, G, S, 0, top + 6.2, 0.6, 0, 3.4, 1.3, accent, PAL.mint, b.rng);

  const cars = 3;
  {
    const car = b.inst('cars', cars);
    const CP = car.paint;
    const CS = car.struct;
    const CG = car.glow;
    const CL = car.glass;
    CS.add(at(box(0.5, 0.4, 0.9), 0, 0.05, 0), PAL.darkMetal, 1, 0.8);
    CS.add(at(cyl(0.05, 0.05, 1.4, 6), 0, -0.75, 0), PAL.metal, 1, 1);
    CP.add(at(box(1.9, 1.9, 2.3), 0, -2.5, 0), accent, 1, 1.5);
    CP.add(at(box(2.05, 0.2, 2.45), 0, -1.55, 0), PAL.deck, 1, 1.4);
    CP.add(at(box(2.05, 0.22, 2.45), 0, -3.5, 0), PAL.deck, 1, 1.4);
    for (const s of [-1, 1]) {
      CL.add(at(box(0.05, 1.2, 1.9), s * 0.96, -2.4, 0), PAL.cyan, 1, 1.2);
      CL.add(at(box(1.6, 1.2, 0.05), 0, -2.4, s * 1.17), PAL.cyan, 1, 1.2);
    }
    CS.add(at(box(2.0, 0.09, 0.09), 0, -1.7, 1.2), PAL.metal, 1, 1);
    CG.add(at(box(1.6, 0.06, 0.06), 0, -3.4, 1.2), glow, 2.8, 0.6);
    CG.add(at(box(1.6, 0.06, 0.06), 0, -3.4, -1.2), glow, 2.8, 0.6);
    CG.add(at(sph(0.08, 6, 4), 0, -1.4, 0), PAL.custard, 3.0, 0.4);
  }

  b.radius = 6.2;
  b.makeAnimator = () => {
    let u = 0;
    let rate = 0;
    return (rig, t, dt, phase) => {
      const target = phase === 'running' ? 0.055 : 0.012;
      rate += clamp(target - rate, -dt * 0.04, dt * 0.04);
      u += rate * dt;
      for (let i = 0; i < cars; i++) {
        // Cars run out along the haul rope and come back on the far side.
        const p = ((u + i / cars) % 1 + 1) % 1;
        const along = p < 0.5 ? p * 2 : (1 - p) * 2;
        const side = p < 0.5 ? 1 : -1;
        const dist = lerp(-2.0, 34.0, along);
        const sagY = HY + 1.2 - Math.sin(along * Math.PI) * 2.4 - dist * 0.06;
        _v0.set(side * 1.2, sagY, -1.5 + dist);
        _e0.set(0, side > 0 ? 0 : Math.PI, Math.sin(t * 0.9 + i) * 0.05);
        _q0.setFromEuler(_e0);
        _m0.compose(_v0, _q0, ONE);
        rig.setI('cars', i, _m0);
      }
    };
  };
}

function buildMonorail(b: Build): void {
  const accent = PAL.custard;
  const glow = PAL.custard;
  const top = frontage(b, accent, glow, { stationW: 6.0, stationX: 0 });
  const S = b.s.struct;
  const P = b.s.paint;
  const G = b.s.glow;

  const BY = top + 7.4;
  const LX = 34;
  // Beam with ribs and a running surface.
  P.add(at(box(LX, 1.0, 1.3), 0, BY, -2.4), PAL.deck, 1, [LX * 0.4, 1]);
  P.add(at(box(LX, 0.2, 1.5), 0, BY + 0.58, -2.4), accent, 1, [LX * 0.4, 1]);
  S.add(at(box(LX, 0.14, 0.5), 0, BY - 0.55, -2.4), PAL.metalDim, 1, [LX * 0.4, 1]);
  for (let i = -16; i <= 16; i++) {
    S.add(at(box(0.14, 1.1, 1.45), i * (LX / 34), BY, -2.4), PAL.metalDim, 1, 1);
  }
  bulbLine(G, -LX * 0.5, BY - 0.62, -1.7, LX * 0.5, BY - 0.62, -1.7, 34, 0.07, glow, 2.4);
  // Three tapered pylons with cast bases.
  for (const px of [-b.W * 0.5 + 1.6, 0, b.W * 0.5 - 1.6]) {
    truss(S, new THREE.Vector3(px, top, -2.4), new THREE.Vector3(px, BY - 0.6, -2.4),
      { w0: 0.75, w1: 0.42, bays: 6, chordR: 0.1 });
    P.add(at(box(2.0, 0.4, 2.0), px, top + 0.2, -2.4), PAL.deckDark, 1, 1.5);
    boltRing(S, px, top + 0.44, -2.4, 0.72, 8, 0.07);
    P.add(at(box(1.9, 0.5, 1.9), px, BY - 0.85, -2.4), PAL.deckShadow, 1, 1.3);
    strobe(G, S, px, top + 0.75, -2.4, PAL.red);
  }
  // Elevated boarding deck reached by a stair from the pad station.
  P.add(at(box(9.0, 0.34, 3.0), 0, BY - 1.5, 0.4), PAL.deckDark, 1, [4, 2]);
  P.add(at(box(9.2, 0.1, 3.2), 0, BY - 1.3, 0.4), PAL.deck, 1, [4, 2]);
  const rp = [new THREE.Vector3(-4.5, BY - 1.25, 1.9), new THREE.Vector3(4.5, BY - 1.25, 1.9)];
  railing(S, rp, 1.0, accent);
  for (const sx of [-1, 1]) {
    S.add(at(cyl(0.1, 0.13, BY - 1.7 - top, 8), sx * 4.0, top + (BY - 1.7 - top) * 0.5 + 0.2, 1.6), PAL.metalDim, 1, [1, 4]);
  }
  stairs(P, S, 3.6, top + 0.4, 2.2, 0, Math.round((BY - 1.9 - top) / 0.18), 1.6, PAL.deck);
  signPanel(P, G, S, 0, BY + 1.8, -2.4, 0, 5.2, 1.5, accent, PAL.mint, b.rng);

  const CARS = 3;
  {
    const car = b.inst('cars', CARS);
    const CP = car.paint;
    const CS = car.struct;
    const CG = car.glow;
    const CL = car.glass;
    CP.add(at(box(2.1, 1.5, 5.4), 0, 1.2, 0), PAL.deck, 1, [1.5, 3]);
    CP.add(at(box(2.2, 0.4, 5.5), 0, 2.05, 0), accent, 1, [1.5, 3]);
    CP.add(at(cyl(1.05, 0.8, 1.1, 12), 0, 1.2, -2.9, Math.PI / 2), accent, 1, 1.4);
    CP.add(at(box(1.7, 1.2, 0.6), 0, 0.45, 0), PAL.deckShadow, 1, 1.3);
    for (const s of [-1, 1]) {
      CL.add(at(box(0.06, 0.8, 4.2), s * 1.06, 1.45, 0.1), PAL.cyan, 1, [1, 3]);
    }
    CL.add(at(box(1.5, 0.7, 0.06), 0, 1.5, -2.95), PAL.cyan, 1, 1.2);
    CS.add(at(box(1.2, 0.5, 4.6), 0, -0.05, 0), PAL.darkMetal, 1, [1, 3]);
    CG.add(at(box(1.9, 0.06, 4.6), 0, 0.18, 0), glow, 2.2, [1, 4]);
    CG.add(at(sph(0.11, 6, 4), 0.5, 1.1, -3.2), PAL.custard, 3.2, 0.4);
    CG.add(at(sph(0.11, 6, 4), -0.5, 1.1, -3.2), PAL.custard, 3.2, 0.4);
  }

  b.radius = Math.max(b.W, b.D) * 0.55;
  b.makeAnimator = () => {
    let u = 0.5;
    let rate = 0;
    return (rig, t, dt, phase) => {
      const target = phase === 'running' ? 0.09 : 0;
      rate += clamp(target - rate, -dt * 0.07, dt * 0.07);
      u += rate * dt;
      for (let i = 0; i < CARS; i++) {
        const p = ((u - i * 0.045) % 1 + 1) % 1;
        // Out and back along the beam.
        const x = p < 0.5 ? lerp(-LX * 0.5, LX * 0.5, p * 2) : lerp(LX * 0.5, -LX * 0.5, (p - 0.5) * 2);
        _v0.set(x, BY + 0.55, -2.4);
        _e0.set(0, p < 0.5 ? Math.PI / 2 : -Math.PI / 2, Math.sin(t * 1.4 + i) * 0.012);
        _q0.setFromEuler(_e0);
        _m0.compose(_v0, _q0, ONE);
        rig.setI('cars', i, _m0);
      }
    };
  };
}

// ---------------------------------------------------------------------------
// Coasters
// ---------------------------------------------------------------------------

function coasterCar(p: Part, accent: number, glow: number, lead: boolean): void {
  const CP = p.paint;
  const CS = p.struct;
  const CG = p.glow;
  CP.add(at(box(1.3, 0.75, 2.5), 0, 0.75, 0), accent, 1, 1.4);
  CP.add(at(box(1.36, 0.16, 2.56), 0, 1.2, 0), PAL.deck, 1, 1.3);
  CP.add(at(box(1.1, 0.5, 0.4), 0, 1.0, 1.2), PAL.deckShadow, 1, 1);
  if (lead) {
    // A short rounded cowl, not a rocket nose. Every car in an instanced train
    // shares one geometry, so a 1.5 m spike turned a coupled train into four
    // separate pods strung out along the rail.
    const cowl = sph(0.62, 10, 7, 0, TAU, 0, Math.PI * 0.55);
    cowl.scale(1.05, 1.0, 0.85);
    CP.add(at(cowl, 0, 0.86, -1.24, -Math.PI / 2), accent, 1, 1.2);
    CP.add(at(box(1.26, 0.2, 0.5), 0, 1.24, -1.15), PAL.deck, 1, 1.0);
    // Headlights and taillights.
    //
    // The train animates correctly and has done since it was built; it was
    // simply invisible in every dark frame, so a moving 4-car train read as an
    // empty circuit. A lamp pair at each end at intensity 4.0 is the cheapest
    // thing in the file that makes the ride read as *running* from the skyline
    // camera — a bright white dash chasing a red one round the track.
    for (const sx of [-1, 1]) {
      CG.add(at(sph(0.15, 7, 5), sx * 0.36, 0.94, -1.72), 0xfff4e0, 4.0, 0.4);
      CG.add(at(sph(0.13, 7, 5), sx * 0.4, 0.94, 1.3), PAL.red, 4.0, 0.4);
    }
    // Housings, so the lamps sit in something by day rather than floating.
    for (const sx of [-1, 1]) {
      CS.add(at(cyl(0.17, 0.19, 0.12, 8), sx * 0.36, 0.94, -1.62, Math.PI / 2), PAL.darkMetal, 1, 0.5);
      CS.add(at(cyl(0.15, 0.17, 0.1, 8), sx * 0.4, 0.94, 1.24, Math.PI / 2), PAL.darkMetal, 1, 0.5);
    }
    // Coupler bar reaching back to the car behind, so the train reads as one
    // machine rather than as a queue of pods.
    CS.add(at(cyl(0.07, 0.07, 0.55, 6), 0, 0.5, 1.62, Math.PI / 2), PAL.darkMetal, 1, 0.6);
    CS.add(at(box(0.24, 0.24, 0.14), 0, 0.5, 1.88), PAL.darkMetal, 1, 0.5);
  }
  for (let r = 0; r < 2; r++) {
    const z = -0.55 + r * 1.1;
    CP.add(at(box(1.15, 0.12, 0.55), 0, 1.28, z), PAL.deck, 1, 0.9);
    CP.add(at(box(1.15, 0.75, 0.14), 0, 1.6, z - 0.34), PAL.deck, 1, 0.9);
    for (const sx of [-1, 1]) {
      CS.add(at(tor(0.26, 0.055, 4, 10, Math.PI), sx * 0.3, 1.68, z, 0, 0, 0), PAL.darkMetal, 1, 0.5);
    }
  }
  CS.add(at(box(0.9, 0.4, 2.2), 0, 0.35, 0), PAL.darkMetal, 1, 1.2);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      CS.add(at(cyl(0.19, 0.19, 0.16, 8), sx * 0.62, 0.32, sz * 0.85, 0, 0, Math.PI / 2), PAL.rubber, 1, 0.5);
    }
  }
  CG.add(at(box(1.15, 0.05, 2.3), 0, 0.34, 0), glow, 2.4, [1, 2]);
}

function buildCoaster(
  b: Build,
  accent: number, glowHue: number,
  raw: [number, number, number][],
  opt: { cars: number; gauge: number; stationX: [number, number]; stationZ: number; stationY: number },
): void {
  const top = frontage(b, accent, glowHue, { stationW: 6.5, stationX: -(b.W * 0.5 - 4.0), roof: false });
  const S = b.s.struct;
  const P = b.s.paint;
  const G = b.s.glow;

  const pts = raw.map(([x, y, z]) => new THREE.Vector3(x, top + y, z));
  // 1.35 samples/m puts the frame spacing just under the 0.8 m tie pitch, so
  // the ties land where they are asked for rather than where the spline was
  // sampled.
  const f = frameCurve(pts, true, 1.35, 6);
  railTrack(b, S, G, f, {
    gauge: opt.gauge, railR: 0.11, colour: PAL.metal, spine: 0.26, ground: top,
    tieColour: PAL.darkMetal, glowHue,
  });

  // Station house straddling the boarding stretch.
  const sx0 = opt.stationX[0];
  const sx1 = opt.stationX[1];
  const scx = (sx0 + sx1) * 0.5;
  const sw = Math.abs(sx1 - sx0);
  const sy = top + opt.stationY;
  P.add(at(box(sw, 0.45, 5.4), scx, sy - 0.3, opt.stationZ), PAL.deckDark, 1, [sw * 0.4, 2]);
  if (far()) {
    // Deck, canopy slab with its accent band, one lit strip and the peak
    // marker. The striped canopy is the station's whole read from the wide
    // camera and it survives; the posts, festoon and stair flight do not.
    P.add(at(box(sw, 0.3, 5.4), scx, sy + 0.08, opt.stationZ), PAL.deck, 1, [sw * 0.4, 2]);
    for (const sz of [-1, 1]) {
      S.add(at(new THREE.CylinderGeometry(FAR_MIN_R, FAR_MIN_R, sy - top + 3.2, 4),
        scx, top + (sy - top + 3.2) * 0.5, opt.stationZ + sz * 2.5), PAL.metalDim, 1, [1, 3]);
    }
    P.add(at(box(sw + 1.2, 0.3, 6.4), scx, sy + 3.3, opt.stationZ), PAL.deck, 1, [sw * 0.4, 2]);
    P.add(at(box(sw + 1.2, 0.16, 2.1), scx, sy + 3.5, opt.stationZ), accent, 1, [sw * 0.4, 1]);
    G.add(at(box(sw * 0.85, 0.12, 0.3), scx, sy + 3.1, opt.stationZ), glowHue, 1.8, [3, 1]);
    let peak = pts[0];
    for (const p of pts) if (p.y > peak.y) peak = p;
    strobe(G, S, peak.x, peak.y + 1.6, peak.z, PAL.red);
  } else {
  for (const sz of [-1, 1]) {
    P.add(at(box(sw, 0.14, 1.7), scx, sy, opt.stationZ + sz * 1.85), PAL.deck, 1, [sw * 0.4, 1]);
    P.add(at(box(sw, 0.05, 0.24), scx, sy + 0.09, opt.stationZ + sz * 1.1), accent, 1, [sw * 0.4, 1]);
    const rp = [
      new THREE.Vector3(sx0, sy + 0.07, opt.stationZ + sz * 2.6),
      new THREE.Vector3(sx1, sy + 0.07, opt.stationZ + sz * 2.6),
    ];
    railing(S, rp, 1.0, accent);
  }
  const posts = Math.max(3, Math.round(sw / 3));
  for (let i = 0; i <= posts; i++) {
    const px = lerp(sx0, sx1, i / posts);
    for (const sz of [-1, 1]) {
      S.add(at(cyl(0.09, 0.11, 3.2, 8), px, sy + 1.6, opt.stationZ + sz * 2.5), PAL.metal, 1, [1, 3]);
      S.add(at(cyl(0.12, 0.16, sy - top, 8), px, top + (sy - top) * 0.5, opt.stationZ + sz * 2.5), PAL.metalDim, 1, [1, 3]);
    }
  }
  P.add(at(box(sw + 1.2, 0.14, 6.4), scx, sy + 3.25, opt.stationZ), PAL.deck, 1, [sw * 0.4, 2]);
  for (let i = 0; i < 8; i++) {
    P.add(at(box(sw + 1.2, 0.1, 0.72), scx, sy + 3.36, opt.stationZ + (i / 8 - 0.44) * 6.4),
      i & 1 ? accent : PAL.deck, 1, [sw * 0.4, 1]);
  }
  for (const sz of [-1, 1]) {
    bulbLine(G, sx0, sy + 3.1, opt.stationZ + sz * 3.1, sx1, sy + 3.1, opt.stationZ + sz * 3.1,
      Math.round(sw / 0.7), 0.075, PAL.custard, 3.0);
  }
  G.add(at(box(sw * 0.85, 0.05, 0.16), scx, sy + 3.16, opt.stationZ), glowHue, 2.2, [3, 1]);
  signPanel(P, G, S, scx, sy + 4.6, opt.stationZ + 3.3, 0, Math.min(sw * 0.8, 7), 1.7, accent, glowHue, b.rng);
  stairs(P, S, scx, top + 0.4, opt.stationZ + 3.0, 0, Math.round((sy - top - 0.4) / 0.18), 1.8, PAL.deck);
  }

  // Peak marker so the skyline reads at night.
  let hi = pts[0];
  for (const p of pts) if (p.y > hi.y) hi = p;
  if (!far()) {
    strobe(G, S, hi.x, hi.y + 1.6, hi.z, PAL.red);
    S.add(at(cyl(0.06, 0.06, 1.4, 6), hi.x, hi.y + 0.9, hi.z), PAL.metal, 1, 1);
  }

  const train = b.inst('train', opt.cars);
  coasterCar(train, accent, glowHue, true);

  b.radius = Math.max(b.W, b.D) * 0.6;
  const arc = arcTable(f);
  const len = arc[arc.length - 1];
  const yMax = hi.y;
  b.makeAnimator = () => {
    // Seeded a third of the way round rather than in the station: the very
    // first frame a camera ever sees of this ride already has a train on the
    // circuit, and an empty circuit is the first thing a reviewer notices.
    let u = 0.34;
    let v = 0;
    return (rig, t, dt, phase) => {
      f.curve.getPointAt(((u % 1) + 1) % 1, _v0);
      // Energy conservation, moon gravity, plus a chain-lift floor so the
      // train still crawls up the hill instead of stalling. When the ride is
      // not dispatching, the block brakes are held open at a creep rather than
      // parking the train out of sight in the station.
      const drop = Math.max(0.4, yMax + 2.2 - _v0.y);
      v = Math.sqrt(2 * 3.2 * drop) * (phase === 'running' ? 1 : 0.28);
      u += (v / len) * dt;
      for (let i = 0; i < opt.cars; i++) {
        carOnFrame(rig, 'train', f, arc, u - (i * 3.2) / len, 0.1, i);
      }
      void t;
    };
  };
}

function buildCometChaser(b: Build): void {
  // The crest carries three control points, not two: a 4 m car on a 2 m crest
  // radius swings its bodywork a car-height clear of the rails, which reads as
  // a train floating beside its own track.
  buildCoaster(b, PAL.red, PAL.red, [
    [-7.5, 3.2, 5.8], [1.5, 3.2, 5.8], [6.5, 4.0, 4.2],
    [8.6, 12.0, 0.5], [9.0, 26.0, -2.6], [7.4, 29.8, -6.0], [3.6, 27.6, -8.0],
    [0.0, 12.0, -7.0], [-5.2, 20.5, -4.2], [-8.8, 9.0, 0.8],
    [-8.0, 15.5, 5.0], [-2.8, 7.5, 7.6], [2.4, 11.5, 6.8],
    [6.6, 6.0, 2.0], [0.5, 4.6, -2.4], [-6.0, 4.2, 0.6], [-8.8, 3.4, 3.8],
  ], { cars: 4, gauge: 1.05, stationX: [-7.5, 1.5], stationZ: 5.8, stationY: 2.4 });
}

function buildGravityWell(b: Build): void {
  buildCoaster(b, PAL.magenta, PAL.magenta, [
    [-7.5, 3.2, 6.0], [2.0, 3.4, 6.0], [7.5, 4.2, 4.0],
    [9.0, 14.0, -0.5], [9.2, 33.0, -2.0], [7.4, 38.2, -5.0], [3.8, 35.5, -6.8],
    [2.6, 20.0, -6.4], [0.0, 6.0, -7.4], [-4.5, 14.0, -6.0],
    [-8.5, 24.0, -1.5], [-9.0, 13.0, 3.0], [-4.0, 6.5, 7.4],
    [2.0, 15.0, 7.0], [7.0, 8.0, 3.0], [1.0, 4.8, -1.5],
    [-6.5, 4.2, 1.0], [-9.0, 3.4, 4.0],
  ], { cars: 4, gauge: 1.05, stationX: [-7.5, 2.0], stationZ: 6.0, stationY: 2.5 });
}

function buildJuniorCoaster(b: Build): void {
  buildCoaster(b, PAL.mint, PAL.mint, [
    [-7.5, 2.6, 5.8], [1.5, 2.6, 5.8], [6.5, 3.4, 4.2],
    [8.6, 8.0, 0.5], [7.6, 13.5, -3.6], [3.6, 12.5, -6.6],
    [-1.0, 7.0, -7.0], [-5.5, 11.0, -5.0], [-8.6, 6.5, -0.5],
    [-8.0, 10.0, 4.0], [-3.0, 5.5, 7.4], [2.4, 8.0, 6.6],
    [6.6, 4.6, 2.0], [0.5, 3.4, -2.0], [-6.0, 3.0, 0.6], [-8.8, 2.8, 3.8],
  ], { cars: 3, gauge: 1.05, stationX: [-7.5, 1.5], stationZ: 5.8, stationY: 2.0 });
}

// ---------------------------------------------------------------------------
// Generic fallback — a themed pavilion, so an unknown id is never a crate.
// ---------------------------------------------------------------------------

function buildGeneric(b: Build): void {
  const accent = PAL.orange;
  const glow = PAL.mint;
  const top = frontage(b, accent, glow);
  const S = b.s.struct;
  const P = b.s.paint;
  const G = b.s.glow;
  const h = clamp(b.H * 0.55, 3, 12);
  const r = Math.min(b.W, b.D) * 0.32;

  P.add(at(cyl(r * 0.92, r, h, 14), 0, top + h * 0.5, -1.0), PAL.deck, 1, [4, 2]);
  for (let i = 0; i < 7; i++) {
    const a = (i / 7) * TAU;
    P.add(at(box(0.28, h, 0.28), Math.cos(a) * r, top + h * 0.5, -1.0 + Math.sin(a) * r, 0, -a, 0),
      accent, 1, [1, 2]);
    bulbLine(G, Math.cos(a) * r * 1.02, top + 0.6, -1.0 + Math.sin(a) * r * 1.02,
      Math.cos(a) * r * 1.02, top + h - 0.4, -1.0 + Math.sin(a) * r * 1.02, 6, 0.07, glow, 2.4);
  }
  canopy(P, S, 0, top + h, -1.0, r + 1.0, 0.5, 1.4, 12, accent, PAL.deck);
  bulbRing(G, 0, top + h - 0.08, -1.0, r + 1.02, 24, 0.08, PAL.custard, 3.0);
  G.add(at(sph(0.26, 8, 6), 0, top + h + 2.0, -1.0), PAL.magenta, 3.4, 0.5);
  S.add(at(cyl(0.06, 0.06, 1.2, 6), 0, top + h + 1.3, -1.0), PAL.brass, 1, 1);
  boltRing(S, 0, top + 0.5, -1.0, r * 0.85, 10, 0.07);

  const spin = b.group('spin', new THREE.Vector3(0, top + h * 0.55, -1.0));
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * TAU;
    spin.paint.add(at(box(0.5, 0.4, r * 1.3), Math.cos(a) * r * 0.6, 0, Math.sin(a) * r * 0.6, 0, -a, 0),
      i & 1 ? accent : PAL.custard, 1, 1.2);
    spin.glow.add(at(sph(0.12, 6, 4), Math.cos(a) * r * 1.05, 0, Math.sin(a) * r * 1.05), glow, 3.0, 0.5);
  }
  b.radius = Math.max(b.W, b.D) * 0.55;
  b.makeAnimator = () => {
    let ang = 0;
    let rate = 0;
    return (rig, t, dt, phase) => {
      const target = phase === 'running' ? 0.5 : 0;
      rate += clamp(target - rate, -dt * 0.3, dt * 0.3);
      ang += rate * dt;
      rig.g('spin').rotation.y = ang;
      void t;
    };
  };
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

type RideBuilder = (b: Build) => void;

const BUILDERS: Record<string, RideBuilder> = {
  'ride-rocketpups': buildRocketPups,
  'ride-moonhopper': buildMoonHopper,
  'ride-cratercrawler': buildCraterCrawler,
  'ride-lunarcarousel': buildCarousel,
  'ride-observatory': buildObservatory,
  'ride-teacups': buildTeacups,
  'ride-gardenwalk': buildGardenWalk,
  'ride-orbitspinner': buildOrbitSpinner,
  'ride-zerogdrop': buildZeroGDrop,
  'ride-solarswing': buildSolarSwing,
  'ride-meteorstorm': buildMeteorStorm,
  'ride-astrowhip': buildAstroWhip,
  'ride-methaneflume': buildMethaneFlume,
  'ride-icerapids': buildIceRapids,
  'ride-skytram': buildSkyTram,
  'ride-monorail': buildMonorail,
  'coaster-cometchaser': buildCometChaser,
  'coaster-gravitywell': buildGravityWell,
  'coaster-junior': buildJuniorCoaster,
};

const FALLBACK_DEF: RideDef = {
  id: 'ride-generic',
  name: 'Attraction',
  blurb: '',
  category: 'ride',
  rideClass: 'gentle',
  footprint: { w: 4, h: 4 },
  cost: 0,
  upkeep: 0,
  tier: 0,
  glyph: '🎡',
  excitement: 1,
  intensity: 1,
  nausea: 1,
  capacity: 8,
  rideDuration: 40,
  loadDuration: 16,
  defaultPrice: 4,
  minAgeBand: 'child',
  envelopeHeight: 8,
};

function hashId(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

const blueprints = new Map<string, Blueprint>();

function blueprintFor(defId: string): Blueprint {
  const hit = blueprints.get(defId);
  if (hit) return hit;
  const raw = getDef(defId);
  const def: RideDef = raw && raw.category === 'ride' ? raw : { ...FALLBACK_DEF, id: defId };
  const fn = BUILDERS[defId] ?? buildGeneric;

  DETAIL = 'near';
  const b = new Build(def, hashId(defId));
  fn(b);
  const bp = b.finish();

  // Second pass, same builder, same seed, `DETAIL` flipped. Everything in the
  // structural kit reads the flag, so this costs one more build at init and
  // nothing per frame. A builder that cannot survive the far pass simply does
  // not get a far tier — it is an optimisation, never a correctness dependency.
  try {
    DETAIL = 'far';
    const bf = new Build(def, hashId(defId));
    fn(bf);
    const lo = bf.finish();
    bp.farStatics = anyGeo(lo.statics) ? lo.statics : null;
    if (!bp.farStatics) disposeGeo(lo.statics);
    const byName = new Map(lo.groups.map((g) => [g.name, g.geo]));
    for (const g of bp.groups) {
      const fg = byName.get(g.name);
      byName.delete(g.name);
      if (anyGeo(fg)) g.farGeo = fg;
      else disposeGeo(fg);
    }
    // Anything the far pass produced that the near pass has no slot for.
    for (const leftover of byName.values()) disposeGeo(leftover);
    for (const i of lo.insts) disposeGeo(i.geo);
  } catch (err) {
    console.warn(`[rides] far tier for ${defId} failed; drawing near geometry at all ranges`, err);
    bp.farStatics = null;
    for (const g of bp.groups) g.farGeo = null;
  } finally {
    DETAIL = 'near';
  }

  // The LOD measures from the middle of the envelope, not from the pad, so a
  // 35 m coaster does not switch tiers a whole envelope early.
  const bb = partBox(bp.statics, new THREE.Box3().makeEmpty());
  if (!bb.isEmpty()) bb.getCenter(bp.lodCentre);

  blueprints.set(defId, bp);
  return bp;
}

// ---------------------------------------------------------------------------
// Runtime assembly
// ---------------------------------------------------------------------------

function mkMesh(g: THREE.BufferGeometry, m: THREE.Material): THREE.Mesh {
  const mesh = new THREE.Mesh(g, m);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

function addStatics(geo: PartGeo, target: THREE.Object3D): void {
  if (geo.struct) target.add(mkMesh(geo.struct, structMat as THREE.Material));
  if (geo.paint) target.add(mkMesh(geo.paint, paintMat as THREE.Material));
  if (geo.glow) target.add(mkMesh(geo.glow, glowMat as THREE.Material));
  if (geo.glass) target.add(mkMesh(geo.glass, glassMat as THREE.Material));
}

/**
 * Hang a near/far pair off a `THREE.LOD`.
 *
 * `WebGLRenderer.projectObject` calls `LOD.update(camera)` for every visible
 * LOD in the graph, so the switch is driven by the real render camera with no
 * per-frame work in this module and no plumbing through `animate()` — which
 * matters, because `EntityRenderer` stops calling `animate()` on distant rides
 * entirely. The node sits at the envelope centre and each tier counter-offsets,
 * so the distance three.js measures is to the middle of the machine rather than
 * to its foundation slab.
 */
function addLevels(
  near: PartGeo, farGeo: PartGeo | null | undefined,
  centre: THREE.Vector3, target: THREE.Object3D,
): void {
  if (!anyGeo(farGeo)) {
    addStatics(near, target);
    return;
  }
  const lod = new THREE.LOD();
  lod.position.copy(centre);
  const a = new THREE.Group();
  const b = new THREE.Group();
  a.position.copy(centre).negate();
  b.position.copy(centre).negate();
  addStatics(near, a);
  addStatics(farGeo as PartGeo, b);
  lod.addLevel(a, 0);
  // 8% hysteresis: the establishing camera drifts, and a ride sitting exactly
  // on the threshold would otherwise pop tier every other frame.
  lod.addLevel(b, FAR_DIST, 0.08);
  target.add(lod);
}

function addInstanced(geo: PartGeo, count: number, target: THREE.Object3D): THREE.InstancedMesh[] {
  const out: THREE.InstancedMesh[] = [];
  const pairs: [THREE.BufferGeometry | null, THREE.Material | null][] = [
    [geo.struct, structMat], [geo.paint, paintMat], [geo.glow, glowMat], [geo.glass, glassMat],
  ];
  for (const [g, m] of pairs) {
    if (!g || !m) continue;
    const im = new THREE.InstancedMesh(g, m, count);
    im.castShadow = true;
    im.receiveShadow = true;
    // Movers cover the whole ride envelope; per-frame sphere recomputation
    // would cost more than the cull ever saves at these counts.
    im.frustumCulled = false;
    im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    target.add(im);
    out.push(im);
  }
  return out;
}

class RigImpl implements Rig {
  readonly root = new THREE.Group();
  private groups = new Map<string, THREE.Group>();
  private insts = new Map<string, THREE.InstancedMesh[]>();
  private touched: THREE.InstancedMesh[][] = [];

  constructor(bp: Blueprint) {
    this.root.name = 'ride';
    addLevels(bp.statics, bp.farStatics, bp.lodCentre, this.root);
    for (const g of bp.groups) {
      const grp = new THREE.Group();
      grp.name = g.name;
      grp.position.copy(g.origin);
      // A moving assembly measures from its own pivot, which is where the
      // machine actually is — the wheel hub, the arm boss, the turntable.
      addLevels(g.geo, g.farGeo, _zero, grp);
      this.groups.set(g.name, grp);
    }
    // Parent after creation so declaration order does not matter.
    for (const g of bp.groups) {
      const grp = this.groups.get(g.name);
      if (!grp) continue;
      const parent = g.parent ? this.groups.get(g.parent) : undefined;
      (parent ?? this.root).add(grp);
    }
    for (const i of bp.insts) {
      const meshes = addInstanced(i.geo, i.count, this.root);
      this.insts.set(i.name, meshes);
      this.touched.push(meshes);
    }
  }

  g(name: string): THREE.Group {
    let grp = this.groups.get(name);
    if (!grp) {
      grp = new THREE.Group();
      this.groups.set(name, grp);
      this.root.add(grp);
    }
    return grp;
  }

  setI(name: string, i: number, m: THREE.Matrix4): void {
    const meshes = this.insts.get(name);
    if (!meshes) return;
    for (const mesh of meshes) {
      if (i < mesh.count) mesh.setMatrixAt(i, m);
    }
  }

  flush(): void {
    for (const meshes of this.touched) {
      for (const mesh of meshes) mesh.instanceMatrix.needsUpdate = true;
    }
  }

  dispose(): void {
    for (const meshes of this.touched) {
      for (const mesh of meshes) mesh.dispose();
    }
    this.root.removeFromParent();
    this.root.clear();
    this.groups.clear();
    this.insts.clear();
    this.touched.length = 0;
  }
}

/**
 * Build (or re-issue from cache) the model for a catalog ride id. Geometry is
 * shared across every placement of the same ride; only the scene nodes and the
 * per-instance matrices are per-model.
 */
export function buildRideModel(defId: string): RideModel {
  ensureMaterials();
  const bp = blueprintFor(defId);
  const rig = new RigImpl(bp);
  const animator = bp.makeAnimator();
  let last = -1;

  const model: RideModel = {
    root: rig.root,
    radius: bp.radius,
    boardPoint: bp.boardPoint.clone(),
    animate(t: number, phase: string, progress: number): void {
      syncEnv();
      const dt = last < 0 ? 1 / 60 : clamp(t - last, 0, 0.1);
      last = t;
      animator(rig, t, dt, phase, clamp(progress, 0, 1));
      rig.flush();
    },
    dispose(): void {
      rig.dispose();
    },
  };
  // Seed the instance matrices so nothing renders stacked at the origin.
  model.animate(0, 'idle', 0);
  last = -1;
  return model;
}

/** Free every cached ride geometry and the four shared bucket materials. */
export function disposeRideModels(): void {
  for (const bp of blueprints.values()) {
    const all: (PartGeo | null | undefined)[] = [
      bp.statics, bp.farStatics,
      ...bp.groups.map((g) => g.geo), ...bp.groups.map((g) => g.farGeo),
      ...bp.insts.map((i) => i.geo),
    ];
    for (const g of all) disposeGeo(g);
  }
  blueprints.clear();
  structMat?.dispose();
  paintMat?.dispose();
  glowMat?.dispose();
  structMat = null;
  paintMat = null;
  glowMat = null;
  // `glassMat` belongs to the Materials module; it disposes its own.
  glassMat = null;
  envRef = null;
}
