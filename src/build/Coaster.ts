/**
 * Cosmic Theme Park — custom coaster track.
 *
 * A track is a list of *segments* (station, lift, drop, turn, helix, loop,
 * corkscrew, brake run…). Each segment walks a turtle — a position plus an
 * orthonormal frame — forward, dropping control points every couple of metres
 * and carrying the frame's roll with it, so an inversion is simply a segment
 * that rotates `up` through 180°. The control points are then fitted with a
 * closed centripetal Catmull-Rom spline and swept into geometry:
 *
 *   two running rails      `trackRail`         one merged mesh
 *   cross ties + webs      `trackTie`          one merged mesh
 *   spine box beam         painted accent      shared with the station skin
 *   bents / A-frames       `structuralMetal`   one merged mesh
 *   platform + canopy      painted deck        one merged mesh
 *   practicals             neon accent         one merged mesh
 *   train cars             3 instanced meshes
 *
 * Nine draw calls for a whole coaster, rebuilt only when the layout changes.
 *
 * Frames and banking
 * ------------------
 * A Frenet frame tumbles through vertical tangents, which every top hat has,
 * so the frame is *authored* instead: the turtle's `up` is stored per control
 * point and slerped between them at sample time. That survives loops (where
 * `up` genuinely points at the ground) which no world-up-derived frame can.
 *
 * Banking is then added per sample from the rider's actual felt acceleration,
 * `v²·κ + g·ŷ`, where the speed comes from an energy-conservation pass run
 * around the circuit first. The track rolls until most of that vector points
 * down through the seat, so a fast sweeping turn banks harder than a slow one
 * and a pure hill does not bank at all — exactly as a real layout behaves.
 *
 * Layouts
 * -------
 * The shipped prefabs are wound as rectangles of right-hand turns, with the
 * horizontal run of the elements on opposite legs matched so the circuit lands
 * back on its own station; whole-turn pieces (helices, loops) leave the heading
 * budget alone and are therefore free to drop anywhere. Anything left over is
 * bridged by a Hermite join. They are also deliberately *shallow and wide*:
 * Luna Prime's basin floor is flat only out to the crater rim, and a coaster
 * that walks into the rim reads as a bug however good the track looks.
 *
 * Trains
 * ------
 * Trains integrate `dv/dt = -g·sin(pitch) - drag` along the spline in `tick()`
 * (deterministic, in-game seconds, so the capture harness's `warmSim` fills the
 * circuit) and are drawn with sub-tick extrapolation in `update()`. Lift chains
 * impose a floor speed, launches accelerate, brake runs clamp, and block
 * sections keep two trains from ever occupying the same stretch. The station
 * block holds a train until the ride system says `phase === 'running'`, so what
 * is on screen is a direct read-out of the simulation.
 *
 * Ratings
 * -------
 * `trackStats()` measures the real geometry — biggest drop, total fall, top
 * speed, airtime crests, inversions, peak lateral/vertical G, and the scenery
 * beauty field under the track — and turns it into excitement / intensity /
 * nausea on the catalog's 0..10 scale. The ride system owns `entity.ratings`
 * and recomputes them from the *def* every 13 s with its own scenery, queue and
 * wear modifiers; this system multiplies its geometry-derived design factor
 * back in afterwards, so both halves survive.
 *
 * Relationship to `@/assets/RideModels`
 * -------------------------------------
 * `buildRideModel()` draws a compact stock coaster — station, a knot of track
 * and a train — inside the 5x4 footprint. A designed track is a different,
 * much larger machine, and two of them in the same place reads as a bug, so
 * this system hides the stock model's `ride` node for any coaster it owns and
 * rebuilds the station itself against the real station segment. That is the
 * only thing it touches outside its own files, it is a visibility flag rather
 * than an edit, and it is re-applied whenever the entity renderer resyncs.
 */
import * as THREE from 'three';

import { getMaterial, neonMaterial, paintedMetal } from '@/assets/Materials';
import { getDef } from '@/build/Catalog';
import { bus } from '@/core/events';
import { state } from '@/core/store';
import type { GameContext, System } from '@/core/system';
import {
  GRID_H, GRID_W, isRide, tileKey, tileToWorld, worldToTile,
  type PlacedEntity, type RideDef,
} from '@/core/types';
import { terrainHeightAt } from '@/world/Terrain';

// ---------------------------------------------------------------------------
// Public contract
// ---------------------------------------------------------------------------

/**
 * Every piece the track editor can lay. Climbs and drops are pitch *changes*,
 * turns are yaw changes at one of two radii, and the compound pieces (lift,
 * airtime, helix, loop, corkscrew) bundle the transitions a real layout needs
 * either side of them.
 */
export type SegmentKind =
  | 'station'
  | 'brake'
  | 'straight'
  | 'lift'
  | 'launch'
  | 'climb-gentle'
  | 'climb-steep'
  | 'drop-gentle'
  | 'drop-steep'
  | 'airtime'
  | 'turn-left'
  | 'turn-right'
  | 'turn-left-wide'
  | 'turn-right-wide'
  | 'helix-left'
  | 'helix-right'
  | 'loop'
  | 'corkscrew-left'
  | 'corkscrew-right';

/** Optional per-piece overrides. Every field has a sensible default. */
export interface SegmentOptions {
  /** Metres of track, for the pieces that take a length. */
  length?: number;
  /** Target height above the track's base plane, for `lift`. */
  height?: number;
  /** Turn / transition radius in metres. */
  radius?: number;
  /** Angle in degrees, for turns and pitch changes. */
  angle?: number;
}

export interface TrackStats {
  /** Circuit length in metres. */
  length: number;
  /** Highest point above the track's base plane, in metres. */
  maxHeight: number;
  /** Top speed a train reaches, in m/s. */
  maxSpeed: number;
  excitement: number;
  intensity: number;
  nausea: number;
  /** True once the circuit closes cleanly and has a station. */
  complete: boolean;
}

export interface TrackPoint {
  pos: THREE.Vector3;
  tangent: THREE.Vector3;
  up: THREE.Vector3;
}

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

/**
 * Effective gravity the trains ride under, m/s².
 *
 * Luna Prime's actual surface gravity is a fraction of this. Coaster trains on
 * the moon run with magnetic downforce for exactly the reason a real park would
 * fit it: at true lunar gravity a 30 m drop tops out around 10 m/s and the whole
 * ride is a slow-motion float, which reads as *broken* rather than as alien.
 * Under downforce a 25 m drop gives ~21 m/s, which is what a coaster is
 * supposed to look like.
 *
 * Note that the G-loads themselves barely care: a pull-out pulls 2h/R g whatever
 * gravity is, since the speed came from the same gravity that is now being
 * fought. What this constant really sets is how much a *launch* is worth
 * relative to a hill, and therefore whether an inversion after a launch is
 * survivable geometry or a 12 g spike.
 */
const G = 8.5;

/** Chain-lift crawl, launch profile and brake-run clamps, all m/s. */
const LIFT_SPEED = 4.2;
const LAUNCH_SPEED = 27;
const LAUNCH_ACCEL = 20;
const BRAKE_SPEED = 4.0;
const BRAKE_ACCEL = 9.0;
/** Station approach: where a returning train parks. */
const STATION_CREEP = 1.6;

/**
 * Rolling resistance (m/s²) and a v² term standing in for wheel, bearing and
 * (on an airless moon, purely mechanical) losses. Tuned so a full circuit
 * bleeds roughly a quarter of the energy the lift hill put in — which is what
 * a real steel coaster does, and is the difference between a train that coasts
 * home and one that stalls in the last helix.
 */
const DRAG_C0 = 0.03;
const DRAG_C1 = 0.00035;

/** Maximum authored bank, radians. Real steel coasters live inside ±80°. */
const MAX_BANK = 1.15;
/** How much of the ideal (fully-compensated) bank the track actually takes. */
const BANK_FRACTION = 0.82;

/** Track cross-section, metres. */
const GAUGE = 1.06;
const RAIL_R = 0.085;
const SPINE_DROP = 0.44;

/** Control-point flags. */
const F_STATION = 1;
const F_LIFT = 2;
const F_BRAKE = 4;
const F_LAUNCH = 8;
/** Set on authored inversions, where auto-banking must not fight the roll. */
const F_NOBANK = 16;

/** Support bents are dropped this far apart along the track. */
const SUPPORT_SPACING = 6.5;
/** Below this height above terrain the track is on footings, not columns. */
const SUPPORT_MIN_H = 1.1;

// ---------------------------------------------------------------------------
// Scratch + small maths. The hot paths allocate nothing.
// ---------------------------------------------------------------------------

const UP = new THREE.Vector3(0, 1, 0);
const _v0 = new THREE.Vector3();
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q0 = new THREE.Quaternion();
const _m0 = new THREE.Matrix4();
const _m1 = new THREE.Matrix4();
const _sc = new THREE.Vector3(1, 1, 1);

function clamp(v: number, a: number, b: number): number {
  return v < a ? a : v > b ? b : v;
}
function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}
const DEG = Math.PI / 180;

/** Shortest-arc interpolation between two unit vectors. */
function slerpVec(a: THREE.Vector3, b: THREE.Vector3, t: number, out: THREE.Vector3): THREE.Vector3 {
  const d = clamp(a.dot(b), -1, 1);
  const ang = Math.acos(d);
  if (ang < 1e-3) return out.copy(a).lerp(b, t).normalize();
  const s = Math.sin(ang);
  return out
    .copy(a)
    .multiplyScalar(Math.sin((1 - t) * ang) / s)
    .addScaledVector(b, Math.sin(t * ang) / s)
    .normalize();
}

// ---------------------------------------------------------------------------
// Geometry accumulation
//
// Everything static funnels into one bucket per material and merges into a
// single BufferGeometry, so a track with sixty support bents still costs one
// draw call for all of them.
// ---------------------------------------------------------------------------

class Bucket {
  private pos: number[] = [];
  private nrm: number[] = [];
  private uv: number[] = [];
  private idx: number[] = [];
  private base = 0;

  get empty(): boolean {
    return this.idx.length === 0;
  }

  /** Consume a geometry (transformed by `m`, if given). The source is freed. */
  push(g: THREE.BufferGeometry, m?: THREE.Matrix4): void {
    if (m) g.applyMatrix4(m);
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    const p = g.getAttribute('position');
    const n = g.getAttribute('normal');
    const u = g.getAttribute('uv');
    const count = p.count;
    for (let i = 0; i < count; i++) {
      this.pos.push(p.getX(i), p.getY(i), p.getZ(i));
      this.nrm.push(n.getX(i), n.getY(i), n.getZ(i));
      this.uv.push(u ? u.getX(i) : 0, u ? u.getY(i) : 0);
    }
    const index = g.getIndex();
    if (index) {
      for (let i = 0; i < index.count; i++) this.idx.push(this.base + index.getX(i));
    } else {
      for (let i = 0; i < count; i++) this.idx.push(this.base + i);
    }
    this.base += count;
    g.dispose();
  }

  build(): THREE.BufferGeometry | null {
    if (this.idx.length === 0) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setIndex(this.idx);
    g.computeBoundingSphere();
    this.pos.length = 0;
    this.nrm.length = 0;
    this.uv.length = 0;
    this.idx.length = 0;
    this.base = 0;
    return g;
  }
}

// --- primitive helpers -----------------------------------------------------

function box(w: number, h: number, d: number): THREE.BufferGeometry {
  return new THREE.BoxGeometry(w, h, d);
}
function cyl(rt: number, rb: number, h: number, seg = 8): THREE.BufferGeometry {
  return new THREE.CylinderGeometry(rt, rb, h, seg, 1);
}
function sph(r: number, w = 7, h = 5): THREE.BufferGeometry {
  return new THREE.SphereGeometry(r, w, h);
}

/** Position + Euler a geometry in place and return it. */
function at(
  g: THREE.BufferGeometry,
  x: number, y: number, z: number,
  rx = 0, ry = 0, rz = 0,
): THREE.BufferGeometry {
  _q0.setFromEuler(new THREE.Euler(rx, ry, rz));
  _m0.compose(_v0.set(x, y, z), _q0, _sc);
  g.applyMatrix4(_m0);
  return g;
}

/** A strut between two world points, as a cylinder with its caps buried. */
function strut(
  bk: Bucket, a: THREE.Vector3, b: THREE.Vector3, r: number, seg = 6,
): void {
  _v0.subVectors(b, a);
  const len = _v0.length();
  if (len < 0.05) return;
  _v0.multiplyScalar(1 / len);
  _q0.setFromUnitVectors(UP, _v0);
  _v1.addVectors(a, b).multiplyScalar(0.5);
  _m0.compose(_v1, _q0, _sc);
  bk.push(cyl(r, r, len, seg), _m0);
}

// --- swept sections --------------------------------------------------------

/** A closed profile in (side, up) local coordinates, as a flat array. */
type Profile = readonly number[];

function circleProfile(r: number, n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    out.push(Math.cos(a) * r, Math.sin(a) * r);
  }
  return out;
}

/** A rectangle with doubled corners, so the sweep keeps hard edges. */
function boxProfile(w: number, h: number, cy = 0): number[] {
  const x = w * 0.5;
  const y = h * 0.5;
  return [
    -x, cy - y, x, cy - y,
    x, cy - y, x, cy + y,
    x, cy + y, -x, cy + y,
    -x, cy + y, -x, cy - y,
  ];
}

/**
 * Sweep a closed profile along a framed path. Profile vertices that repeat
 * (the doubled box corners) produce no quad, which is what splits the normals.
 */
function sweep(
  profile: Profile,
  P: readonly THREE.Vector3[],
  S: readonly THREE.Vector3[],
  U: readonly THREE.Vector3[],
  offsetSide: number,
  offsetUp: number,
  uvPerMetre: number,
): THREE.BufferGeometry {
  const m = profile.length >> 1;
  const n = P.length;
  const verts = n * m;
  const pos = new Float32Array(verts * 3);
  const uv = new Float32Array(verts * 2);
  const idx: number[] = [];

  let run = 0;
  for (let i = 0; i < n; i++) {
    if (i > 0) run += P[i].distanceTo(P[i - 1]);
    const p = P[i];
    const s = S[i];
    const u = U[i];
    for (let j = 0; j < m; j++) {
      const ps = profile[j * 2] + offsetSide;
      const pu = profile[j * 2 + 1] + offsetUp;
      const o = (i * m + j) * 3;
      pos[o] = p.x + s.x * ps + u.x * pu;
      pos[o + 1] = p.y + s.y * ps + u.y * pu;
      pos[o + 2] = p.z + s.z * ps + u.z * pu;
      const w = (i * m + j) * 2;
      uv[w] = run * uvPerMetre;
      uv[w + 1] = j / m;
    }
  }
  for (let i = 0; i < n - 1; i++) {
    for (let j = 0; j < m; j++) {
      const j2 = (j + 1) % m;
      // Degenerate profile edge (a doubled corner) — no face here.
      if (
        Math.abs(profile[j * 2] - profile[j2 * 2]) < 1e-6 &&
        Math.abs(profile[j * 2 + 1] - profile[j2 * 2 + 1]) < 1e-6
      ) continue;
      const a = i * m + j;
      const b = i * m + j2;
      const c = (i + 1) * m + j2;
      const d = (i + 1) * m + j;
      idx.push(a, b, c, a, c, d);
    }
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// ---------------------------------------------------------------------------
// The turtle — segments are written as relative moves on an oriented frame
// ---------------------------------------------------------------------------

interface ControlPoint {
  p: THREE.Vector3;
  up: THREE.Vector3;
  flags: number;
}

class Turtle {
  readonly pos = new THREE.Vector3();
  readonly fwd = new THREE.Vector3(0, 0, 1);
  readonly up = new THREE.Vector3(0, 1, 0);
  cps: ControlPoint[] = [];

  private tmpSide = new THREE.Vector3();

  side(): THREE.Vector3 {
    return this.tmpSide.crossVectors(this.up, this.fwd).normalize();
  }

  emit(flags: number): void {
    this.cps.push({ p: this.pos.clone(), up: this.up.clone(), flags });
  }

  /** Re-orthonormalise; float drift over a few hundred rotations is real. */
  private fix(): void {
    this.fwd.normalize();
    this.up.addScaledVector(this.fwd, -this.up.dot(this.fwd)).normalize();
  }

  private rotate(axis: THREE.Vector3, ang: number): void {
    _q0.setFromAxisAngle(axis, ang);
    this.fwd.applyQuaternion(_q0);
    this.up.applyQuaternion(_q0);
    this.fix();
  }

  straight(len: number, flags: number, step = 3.2): void {
    const steps = Math.max(1, Math.round(len / step));
    const d = len / steps;
    for (let i = 0; i < steps; i++) {
      this.pos.addScaledVector(this.fwd, d);
      this.emit(flags);
    }
  }

  /**
   * Arc through `deg` about the frame's own `up` (yaw, +ve = left) or `side`
   * (pitch, +ve = nose up), at a radius that may vary along the piece.
   * Integrated by the midpoint rule so a 360° loop still closes on itself.
   *
   * `side` is `up × fwd`, so a *positive* rotation about it pitches the nose
   * down; the pitch axis is negated here to keep the sign convention readable
   * at the call site.
   */
  arc(
    kind: 'yaw' | 'pitch' | 'spiral',
    deg: number,
    radius: number | ((u: number) => number),
    flags: number,
  ): void {
    const total = deg * DEG * (kind === 'pitch' ? -1 : 1);
    if (Math.abs(total) < 1e-4) return;
    const rAt = typeof radius === 'function' ? radius : () => radius;
    const steps = Math.max(3, Math.round(Math.abs(total) / (6 * DEG)));
    const dA = total / steps;
    // `spiral` yaws about *world* up rather than the frame's own. Yawing about
    // a tilted up-vector precesses the pitch, so a descending helix built that
    // way oscillates back to its entry height instead of spiralling down.
    const axis = (): THREE.Vector3 =>
      kind === 'yaw' ? _v3.copy(this.up)
        : kind === 'spiral' ? _v3.copy(UP)
          : _v3.copy(this.side());
    for (let i = 0; i < steps; i++) {
      const u = (i + 0.5) / steps;
      const r = rAt(u);
      // On a pitched spiral the horizontal radius is fixed, so the distance
      // travelled along the (sloping) track is longer than the plan arc.
      const step = Math.abs(dA) * r * (kind === 'spiral' ? 1 / Math.max(0.2, Math.cos(this.pitch())) : 1);
      this.rotate(axis(), dA * 0.5);
      this.pos.addScaledVector(this.fwd, step);
      this.rotate(axis(), dA * 0.5);
      this.emit(flags);
    }
  }

  /** Barrel roll about the direction of travel while running forward. */
  roll(deg: number, len: number, flags: number): void {
    const total = deg * DEG;
    const steps = Math.max(6, Math.round(Math.abs(total) / (12 * DEG)));
    const d = len / steps;
    for (let i = 0; i < steps; i++) {
      this.rotate(_v3.copy(this.fwd), total / steps);
      this.pos.addScaledVector(this.fwd, d);
      this.emit(flags);
    }
  }

  /** Current pitch, radians above horizontal. */
  pitch(): number {
    return Math.asin(clamp(this.fwd.y, -1, 1));
  }
}

// ---------------------------------------------------------------------------
// Segment table
// ---------------------------------------------------------------------------

/**
 * Ramp to a target height and level out again: pitch into the grade, run the
 * grade, pitch back out. `angle` is signed — positive climbs. Returns without
 * a straight section if the transitions alone already cover the height, which
 * is what makes a shallow hill still read as a smooth curve.
 */
function grade(
  t: Turtle, angDeg: number, radius: number, targetY: number, flags: number,
): void {
  const a = Math.abs(angDeg) * DEG;
  const sign = Math.sign(angDeg) || 1;
  t.arc('pitch', sign * Math.abs(angDeg) - t.pitch() / DEG, radius, flags);
  // What the pull-out at the far end will cost in height.
  const pullout = radius * (1 - Math.cos(a)) * sign;
  const remain = (targetY - pullout - t.pos.y) * sign;
  if (remain > 0.4) t.straight(remain / Math.sin(a), flags, 3.4);
  t.arc('pitch', -sign * Math.abs(angDeg), radius, flags);
}

function runSegment(t: Turtle, kind: SegmentKind, o: SegmentOptions, baseY: number): void {
  switch (kind) {
    case 'station':
      t.straight(o.length ?? 21, F_STATION, 2.6);
      break;
    case 'brake':
      t.straight(o.length ?? 17, F_BRAKE, 2.8);
      break;
    case 'straight':
      t.straight(o.length ?? 12, 0);
      break;

    case 'lift':
      // Pitch up, chain to height, pitch back to level at the crest.
      grade(t, o.angle ?? 40, o.radius ?? 21, baseY + (o.height ?? 30), F_LIFT);
      break;
    case 'launch':
      t.straight(o.length ?? 30, F_LAUNCH, 3.4);
      break;

    // Climbs and drops take a target height when one is given — which levels
    // the track out at the bottom — and are a bare pitch change otherwise, so
    // they can be chained into a crest or a valley by hand.
    case 'climb-gentle':
      if (o.height !== undefined) grade(t, o.angle ?? 18, o.radius ?? 26, baseY + o.height, 0);
      else t.arc('pitch', o.angle ?? 18, o.radius ?? 26, 0);
      break;
    case 'climb-steep':
      if (o.height !== undefined) grade(t, o.angle ?? 42, o.radius ?? 18, baseY + o.height, 0);
      else t.arc('pitch', o.angle ?? 42, o.radius ?? 18, 0);
      break;
    case 'drop-gentle':
      if (o.height !== undefined) grade(t, -(o.angle ?? 18), o.radius ?? 26, baseY + o.height, 0);
      else t.arc('pitch', -(o.angle ?? 18), o.radius ?? 26, 0);
      break;
    case 'drop-steep':
      if (o.height !== undefined) grade(t, -(o.angle ?? 48), o.radius ?? 16, baseY + o.height, 0);
      else t.arc('pitch', -(o.angle ?? 48), o.radius ?? 16, 0);
      break;

    case 'airtime': {
      // A crest with a tighter radius over the top than under it — that
      // asymmetry is exactly what throws the negative G.
      const a = o.angle ?? 24;
      const r = o.radius ?? 26;
      t.arc('pitch', a - t.pitch() / DEG, r, 0);
      t.arc('pitch', -2 * a, r * 0.85, 0);
      t.arc('pitch', a, r, 0);
      break;
    }

    case 'turn-left':
      t.arc('yaw', o.angle ?? 90, o.radius ?? 11, 0);
      break;
    case 'turn-right':
      t.arc('yaw', -(o.angle ?? 90), o.radius ?? 11, 0);
      break;
    case 'turn-left-wide':
      t.arc('yaw', o.angle ?? 90, o.radius ?? 19, 0);
      break;
    case 'turn-right-wide':
      t.arc('yaw', -(o.angle ?? 90), o.radius ?? 19, 0);
      break;

    case 'helix-left':
    case 'helix-right': {
      // A descending spiral: constant plan-view yaw at a fixed shallow pitch.
      // `height` is the drop per full revolution.
      const sign = kind === 'helix-left' ? 1 : -1;
      const deg = o.angle ?? 540;
      const r = o.radius ?? 13;
      const drop = (o.height ?? 11) * (deg / 360);
      const arcLen = Math.abs(deg) * DEG * r;
      const pitchDeg = -Math.atan2(drop, arcLen) / DEG;
      t.arc('pitch', pitchDeg - t.pitch() / DEG, 24, 0);
      t.arc('spiral', sign * deg, r, 0);
      t.arc('pitch', -t.pitch() / DEG, 24, 0);
      break;
    }

    case 'loop': {
      // Clothoid teardrop. The radius falls off as cos⁴ rather than cos, which
      // puts a very wide, very brief curve at the entry and exit — that is what
      // stops the pull-in spiking to six G — while costing almost no height,
      // because the wide part is where the track is still nearly horizontal.
      // A few degrees of yaw drift keep the exit off the entry.
      const rMax = o.radius ?? 30;
      const rMin = rMax * 0.24;
      t.arc('pitch', 360, (u) => {
        const c = Math.cos(u * Math.PI);
        const c2 = c * c;
        return rMin + (rMax - rMin) * c2 * c2;
      }, F_NOBANK);
      t.arc('yaw', o.angle ?? 6, 34, F_NOBANK);
      break;
    }

    case 'corkscrew-left':
    case 'corkscrew-right': {
      const sign = kind === 'corkscrew-left' ? 1 : -1;
      const len = o.length ?? 30;
      t.arc('yaw', sign * 8, 40, F_NOBANK);
      t.roll(sign * (o.angle ?? 360), len, F_NOBANK);
      t.arc('yaw', sign * 8, 40, F_NOBANK);
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// Sampled track
// ---------------------------------------------------------------------------

interface Sample {
  p: THREE.Vector3;
  t: THREE.Vector3;
  s: THREE.Vector3;
  u: THREE.Vector3;
  flags: number;
  /** Speed a train carries here, m/s. */
  v: number;
}

interface Train {
  /** Arc position of the front coupler, metres. */
  s: number;
  v: number;
  cars: number;
  state: 'station' | 'running';
  /** Metres covered since dispatch. */
  lap: number;
  /** Rendering copy, extrapolated between ticks. */
  rs: number;
}

// ---------------------------------------------------------------------------

let nextTrackId = 1;

class Track {
  readonly id = nextTrackId++;
  readonly defId: string;
  readonly origin = new THREE.Vector3();
  readonly yaw: number;
  /** Ground plane the layout is authored against. */
  baseY: number;
  /** Entity this track belongs to, or -1 while it is being designed. */
  entityId = -1;

  segments: Array<{ kind: SegmentKind; opts: SegmentOptions }> = [];

  // --- built data ---
  samples: Sample[] = [];
  arcStep = 1;
  length = 0;
  stats: TrackStats = {
    length: 0, maxHeight: 0, maxSpeed: 0,
    excitement: 0, intensity: 0, nausea: 0, complete: false,
  };
  /** Multiplier applied on top of the catalog ratings, per axis. */
  design = { excitement: 1, intensity: 1, nausea: 1 };
  dirty = true;

  // --- scene ---
  readonly group = new THREE.Group();
  private meshes: THREE.Mesh[] = [];
  private geometries: THREE.BufferGeometry[] = [];
  private carMeshes: THREE.InstancedMesh[] = [];
  private carGeos: THREE.BufferGeometry[] = [];

  // --- trains ---
  trains: Train[] = [];
  private carsPerTrain = 5;
  private carPitch = 2.9;
  /** Arc positions of block-section boundaries. */
  private blocks: number[] = [];
  private stationS = 0;
  private stationEnd = 0;

  private accent = 0xff3b57;
  // Measured during `rebuild`, surfaced by `debug()`.
  private lastGap = 0;
  private lastInversions = 0;
  private lastAirtime = 0;
  private lastBigDrop = 0;
  /** Raw geometry measures behind the ratings, kept for tuning + the UI. */
  private raw = { totalFall: 0, maxVert: 0, maxLat: 0, turnIntegral: 0, beauty: 0 };
  private segEnds: number[] = [];
  private lastWalk: ControlPoint[] = [];

  constructor(defId: string, origin: { x: number; z: number }, yaw: number) {
    this.defId = defId;
    this.yaw = yaw;
    this.origin.set(origin.x, terrainHeightAt(origin.x, origin.z), origin.z);
    this.baseY = this.origin.y;
    this.group.name = `coaster:${this.id}`;
    const d = getDef(defId);
    if (d && isRide(d)) {
      this.accent =
        defId === 'coaster-gravitywell' ? 0xff4fd8 : defId === 'coaster-junior' ? 0x4ff0c1 : 0xff3b57;
      this.carsPerTrain = defId === 'coaster-cometchaser' ? 6 : 5;
    }
  }

  // -- authoring ------------------------------------------------------------

  add(kind: SegmentKind, opts: SegmentOptions = {}): void {
    this.segments.push({ kind, opts });
    this.dirty = true;
  }

  undo(): boolean {
    if (this.segments.length === 0) return false;
    this.segments.pop();
    this.dirty = true;
    return true;
  }

  /** Local frame: +X along the station, +Z toward the queue side. */
  private localBasis(): { lx: THREE.Vector3; lz: THREE.Vector3 } {
    const c = Math.cos(this.yaw);
    const s = Math.sin(this.yaw);
    return { lx: new THREE.Vector3(c, 0, -s), lz: new THREE.Vector3(s, 0, c) };
  }

  /** Walk every segment and produce the control-point ring. */
  private walk(): ControlPoint[] {
    const { lx, lz } = this.localBasis();
    const t = new Turtle();
    // The station sits toward the queue side of the plot; the layout runs away
    // from it, so a track never sprawls back across its own midway.
    t.pos.copy(this.origin).addScaledVector(lx, 11).addScaledVector(lz, 7);
    t.pos.y = this.baseY + STATION_Y;
    t.fwd.copy(lx).multiplyScalar(-1);
    t.up.set(0, 1, 0);
    t.emit(F_STATION);
    this.segEnds = [];
    for (const seg of this.segments) {
      runSegment(t, seg.kind, seg.opts, this.baseY);
      this.segEnds.push(t.cps.length - 1);
    }
    return t.cps;
  }

  /**
   * Close the ring. Player-built layouts rarely land exactly on the station, so
   * the gap is bridged with a Hermite join that matches both tangents — the
   * transfer track a real park would weld in.
   */
  private closeRing(cps: ControlPoint[]): { cps: ControlPoint[]; gap: number } {
    if (cps.length < 4) return { cps, gap: 1e9 };
    const a = cps[cps.length - 1];
    const aPrev = cps[cps.length - 2];
    const b = cps[0];
    const bNext = cps[1];
    const gap = a.p.distanceTo(b.p);
    if (gap < 1.2) return { cps, gap };

    // Handles are never shorter than a few metres: a 3 m gap with 2 m handles
    // welds a visible kink into the track just where the train is slowest and
    // the queue is closest.
    const handle = Math.max(gap, 7) * 0.55;
    const ta = _v0.subVectors(a.p, aPrev.p).normalize().multiplyScalar(handle).clone();
    const tb = _v1.subVectors(bNext.p, b.p).normalize().multiplyScalar(handle).clone();
    const steps = Math.max(3, Math.round(gap / 2.6));
    const out = cps.slice();
    for (let i = 1; i < steps; i++) {
      const u = i / steps;
      const u2 = u * u;
      const u3 = u2 * u;
      const h00 = 2 * u3 - 3 * u2 + 1;
      const h10 = u3 - 2 * u2 + u;
      const h01 = -2 * u3 + 3 * u2;
      const h11 = u3 - u2;
      const p = new THREE.Vector3()
        .addScaledVector(a.p, h00)
        .addScaledVector(ta, h10)
        .addScaledVector(b.p, h01)
        .addScaledVector(tb, h11);
      const up = slerpVec(a.up, b.up, smoothstep(u), new THREE.Vector3());
      out.push({ p, up, flags: F_BRAKE });
    }
    return { cps: out, gap };
  }

  // -- build ----------------------------------------------------------------

  rebuild(): void {
    this.dirty = false;
    this.teardownScene();
    const walked = this.walk();
    if (walked.length < 6) {
      this.samples = [];
      this.stats = { length: 0, maxHeight: 0, maxSpeed: 0, excitement: 0, intensity: 0, nausea: 0, complete: false };
      return;
    }
    this.lastWalk = walked;
    const { cps, gap } = this.closeRing(walked);
    const L = cps.length;

    const curve = new THREE.CatmullRomCurve3(cps.map((c) => c.p), true, 'centripetal', 0.5);
    curve.arcLengthDivisions = Math.max(600, L * 8);
    const len = curve.getLength();
    this.length = len;

    const N = Math.round(clamp(len * 0.9, 96, 900));
    this.arcStep = len / N;

    // --- pass 1: positions, tangents and authored up ------------------------
    const samples: Sample[] = new Array(N + 1);
    const upTmp = new THREE.Vector3();
    for (let i = 0; i <= N; i++) {
      const uu = (i % N) / N;
      const tt = curve.getUtoTmapping(uu, 0);
      const p = curve.getPoint(tt);
      const tan = curve.getTangent(tt).normalize();

      // Matches CatmullRomCurve3's own closed-curve indexing, so the authored
      // roll lands exactly where it was authored.
      const fp = L * tt;
      const i0 = Math.floor(fp) % L;
      const w = fp - Math.floor(fp);
      slerpVec(cps[i0].up, cps[(i0 + 1) % L].up, smoothstep(w), upTmp);
      // Zone flags are OR'd with the *next* control point so a zone's edges are
      // inclusive — but never across the wrap, or the last sample of the ring
      // would inherit the station flag from the first and the station would
      // appear to run the entire length of the circuit.
      const flags = cps[i0].flags | (i0 + 1 < L ? cps[i0 + 1].flags : 0);

      const up = upTmp.clone();
      up.addScaledVector(tan, -up.dot(tan));
      if (up.lengthSq() < 1e-6) up.copy(UP);
      up.normalize();
      const side = new THREE.Vector3().crossVectors(up, tan).normalize();
      samples[i] = { p, t: tan, s: side, u: up, flags, v: 0 };
    }

    this.indexZones(samples, N);
    this.solveSpeeds(samples, N);
    this.applyBanking(samples, N);
    this.measure(samples, N, gap, walked);

    this.samples = samples;
    this.buildGeometry(samples, N);
    this.buildTrains();
  }

  /** Find the station run and lay out block boundaries around the circuit. */
  private indexZones(samples: Sample[], N: number): void {
    // The *longest contiguous* run of station samples, not the first and last
    // of them: a layout may legally carry more than one station-flagged piece,
    // and the platform has to be built against one continuous straight.
    let first = -1;
    let last = -1;
    let runStart = -1;
    for (let i = 0; i <= N; i++) {
      const on = i < N && (samples[i].flags & F_STATION) !== 0;
      if (on && runStart < 0) runStart = i;
      if (!on && runStart >= 0) {
        if (last - first < i - 1 - runStart) {
          first = runStart;
          last = i - 1;
        }
        runStart = -1;
      }
    }
    if (first < 0) {
      first = 0;
      last = Math.min(N - 1, Math.round(6 / this.arcStep));
    }
    this.stationS = first * this.arcStep;
    this.stationEnd = last * this.arcStep;

    // Blocks: station, the lift/launch, the circuit split in two, the brakes.
    let liftEnd = this.stationEnd;
    for (let i = 0; i < N; i++) {
      if (samples[i].flags & (F_LIFT | F_LAUNCH)) liftEnd = i * this.arcStep;
    }
    let brakeStart = this.length - 4;
    for (let i = N - 1; i >= 0; i--) {
      if (samples[i].flags & F_BRAKE && i * this.arcStep > liftEnd) brakeStart = i * this.arcStep;
    }
    const mid = lerp(liftEnd, brakeStart, 0.55);
    this.blocks = [this.stationS, this.stationEnd + 1, liftEnd + 1, mid, brakeStart]
      .filter((v, i, a) => i === 0 || v > a[i - 1] + 6)
      .map((v) => clamp(v, 0, this.length - 0.001));
  }

  /**
   * Energy conservation around the circuit, iterated to a fixed point. Lifts
   * impose a floor, launches a ceiling, brakes a clamp — everything else is the
   * hill profile plus drag.
   */
  private solveSpeeds(samples: Sample[], N: number): void {
    const ds = this.arcStep;
    let v = LIFT_SPEED;
    for (let pass = 0; pass < 4; pass++) {
      for (let i = 0; i < N; i++) {
        const a = samples[i];
        const b = samples[i + 1];
        const f = a.flags;
        if (f & F_LIFT) v = Math.max(v, LIFT_SPEED);
        if (f & F_LAUNCH) v = Math.min(LAUNCH_SPEED, Math.sqrt(v * v + 2 * LAUNCH_ACCEL * ds));
        if (f & F_BRAKE) v = Math.max(BRAKE_SPEED, Math.sqrt(Math.max(0.5, v * v - 2 * BRAKE_ACCEL * ds)));
        if (f & F_STATION) v = Math.max(v, STATION_CREEP);
        const dy = b.p.y - a.p.y;
        let v2 = v * v - 2 * G * dy - 2 * (DRAG_C0 + DRAG_C1 * v * v) * ds;
        if (v2 < 0.6) v2 = 0.6;
        v = Math.sqrt(v2);
        if (pass === 3) a.v = v;
      }
      if (pass === 3) samples[N].v = samples[0].v;
    }
  }

  /**
   * Curvature vector at sample `i`, dT/ds, from a five-point stencil so the
   * spline's own tangent jitter does not shake the banking about.
   */
  private curvature(samples: Sample[], N: number, i: number, out: THREE.Vector3): THREE.Vector3 {
    const wrap = (k: number): number => ((k % N) + N) % N;
    const a = samples[wrap(i - 2)].t;
    const b = samples[wrap(i + 2)].t;
    return out.subVectors(b, a).multiplyScalar(1 / (4 * this.arcStep));
  }

  /**
   * Bank into the lateral load. The rider's felt acceleration is
   * `v²·κ + g·ŷ`; the ideal bank rotates the car until that vector runs
   * straight down through the seat. Real track takes most of it and leaves the
   * rest as the lateral G the rider actually notices.
   */
  private applyBanking(samples: Sample[], N: number): void {
    const ds = this.arcStep;
    const raw = new Float32Array(N + 1);
    const k = new THREE.Vector3();
    for (let i = 0; i <= N; i++) {
      const sm = samples[Math.min(i, N - 1)];
      this.curvature(samples, N, i, k);
      const v2 = sm.v * sm.v;
      const lat = v2 * k.dot(sm.s);
      const vert = v2 * k.dot(sm.u) + G * sm.u.y;
      raw[i] = clamp(Math.atan2(lat, Math.max(vert, G * 0.45)) * BANK_FRACTION, -MAX_BANK, MAX_BANK);
    }
    // Smooth so the transitions are eased rather than kinked.
    const bank = new Float32Array(N + 1);
    const win = Math.max(2, Math.round(4 / ds));
    for (let i = 0; i <= N; i++) {
      let sum = 0;
      let wsum = 0;
      for (let k = -win; k <= win; k++) {
        const j = ((i + k) % N + N) % N;
        const w = 1 - Math.abs(k) / (win + 1);
        sum += raw[j] * w;
        wsum += w;
      }
      bank[i] = sum / wsum;
    }
    for (let i = 0; i <= N; i++) {
      const sm = samples[i];
      if (sm.flags & (F_NOBANK | F_STATION)) continue;
      const b = bank[i];
      if (Math.abs(b) < 1e-3) continue;
      // Positive turn rate is a left turn; leaning into it drops the left side,
      // which is a negative rotation about the direction of travel.
      _q0.setFromAxisAngle(sm.t, -b);
      sm.u.applyQuaternion(_q0).normalize();
      sm.s.crossVectors(sm.u, sm.t).normalize();
    }
    samples[N].u.copy(samples[0].u);
    samples[N].s.copy(samples[0].s);
  }

  // -- measurement ----------------------------------------------------------

  private measure(samples: Sample[], N: number, gap: number, walked: ControlPoint[]): void {
    const ds = this.arcStep;
    let maxH = 0;
    let maxV = 0;
    let bigDrop = 0;
    let totalFall = 0;
    let peakY = samples[0].p.y;
    let fall = 0;
    let airtimeEvents = 0;
    let inAirtime = false;
    let inversions = 0;
    let inInversion = false;
    // G-loads are recorded per sample and read back at a high percentile, not
    // as a raw maximum: a bank transition ramps in over a few metres while the
    // curve starts at once, so the entry of every turn shows a one-sample
    // spike that says nothing about how the ride actually feels.
    const vertHist = new Float32Array(N);
    const latHist = new Float32Array(N);
    let turnIntegral = 0;
    let beautySum = 0;
    let beautyN = 0;
    const kv = new THREE.Vector3();

    for (let i = 0; i < N; i++) {
      const a = samples[i];
      const b = samples[i + 1];
      maxH = Math.max(maxH, a.p.y - this.baseY);
      maxV = Math.max(maxV, a.v);

      // Drop bookkeeping: track each descent from a local peak.
      if (b.p.y > a.p.y) {
        if (fall > 1.5) {
          totalFall += fall;
          bigDrop = Math.max(bigDrop, fall);
        }
        fall = 0;
        peakY = b.p.y;
      } else {
        fall = peakY - b.p.y;
      }

      // Felt acceleration in the car's frame, in units of g:
      //   F = (v²·κ + g·ŷ) / g,  vertical = F·up, lateral = F·side.
      // On level track at rest that is exactly 1 g into the seat, which is the
      // sanity check the whole ratings scale rests on.
      this.curvature(samples, N, i, kv);
      const v2 = a.v * a.v;
      const fx = (v2 * kv.x) / G;
      const fy = (v2 * kv.y) / G + 1;
      const fz = (v2 * kv.z) / G;
      const vertG = fx * a.u.x + fy * a.u.y + fz * a.u.z;
      const latG = fx * a.s.x + fy * a.s.y + fz * a.s.z;
      vertHist[i] = Math.abs(vertG);
      latHist[i] = Math.abs(latG);

      // Plan-view turning, for the nausea term. Guarded against the near
      // vertical tangents where a compass heading means nothing.
      const hx = a.t.x;
      const hz = a.t.z;
      const horiz = Math.hypot(hx, hz);
      if (horiz > 0.25) {
        const kh = (kv.x * -hz + kv.z * hx) / horiz;
        turnIntegral += Math.abs(kh) * ds;
      }

      if (vertG < 0.3 && !(a.flags & F_STATION)) {
        if (!inAirtime) {
          inAirtime = true;
          airtimeEvents += 1;
        }
      } else inAirtime = false;

      if (a.u.y < -0.15) {
        if (!inInversion) {
          inInversion = true;
          inversions += 1;
        }
      } else inInversion = false;

      if ((i & 7) === 0) {
        const tile = worldToTile(a.p.x, a.p.z);
        if (tile.x >= 0 && tile.z >= 0 && tile.x < GRID_W && tile.z < GRID_H) {
          beautySum += state.beauty[tileKey(tile.x, tile.z)];
          beautyN += 1;
        }
      }
    }
    if (fall > 1.5) {
      totalFall += fall;
      bigDrop = Math.max(bigDrop, fall);
    }
    const maxVert = percentile(vertHist, 0.97);
    const maxLat = percentile(latHist, 0.97);

    const beauty = beautyN > 0 ? clamp(beautySum / beautyN, 0, 1) : 0;
    const len = this.length;
    const hasStation = walked.some((c) => c.flags & F_STATION);
    const complete = hasStation && walked.length >= 12 && gap < 70;

    // Design scores on the catalog's own 0..10 scale, so they can be compared
    // directly with the def's authored numbers. The coefficients are calibrated
    // against the three shipped layouts: each prefab scores within ~10 % of its
    // catalog rating, which is what makes the design factor a *modifier* on an
    // already-balanced economy rather than a replacement for it.
    const turns = turnIntegral / (Math.PI * 2);
    const rawE =
      1.2
      + 0.055 * bigDrop
      + 0.010 * totalFall
      + 0.105 * maxV
      + 0.40 * inversions
      + 0.22 * Math.min(airtimeEvents, 6)
      + 0.0032 * len
      + 0.60 * beauty;
    // Saturating: a layout twice the size of Comet Chaser is better, but not
    // twice as exciting, and no amount of track may run away with the scale.
    const excitement = clamp(14.0 * (1 - Math.exp(-rawE / 7.2)), 0.4, 10);
    const intensity = clamp(
      0.115 * bigDrop
      + 0.075 * maxV
      + 0.65 * inversions
      + 0.70 * Math.min(maxVert, 5)
      + 0.60 * Math.min(maxLat, 3),
      0.3, 10,
    );
    const nausea = clamp(
      1.45 * turns
      + 0.80 * inversions
      + 0.18 * Math.min(maxLat, 3)
      + 0.010 * maxV
      - 0.90 * beauty,
      0.2, 10,
    );

    this.stats = {
      length: len,
      maxHeight: maxH,
      maxSpeed: maxV,
      excitement,
      intensity,
      nausea,
      complete,
    };
    this.lastGap = gap;
    this.raw = { totalFall, maxVert, maxLat, turnIntegral, beauty };
    this.lastInversions = inversions;
    this.lastAirtime = airtimeEvents;
    this.lastBigDrop = bigDrop;

    const def = getDef(this.defId);
    if (def && isRide(def)) {
      this.design = {
        excitement: clamp(excitement / Math.max(0.5, def.excitement), 0.55, 1.4),
        intensity: clamp(intensity / Math.max(0.5, def.intensity), 0.55, 1.4),
        nausea: clamp(nausea / Math.max(0.5, def.nausea), 0.55, 1.4),
      };
    }
  }

  // -- geometry -------------------------------------------------------------

  private buildGeometry(samples: Sample[], N: number): void {
    const P: THREE.Vector3[] = new Array(N + 1);
    const S: THREE.Vector3[] = new Array(N + 1);
    const U: THREE.Vector3[] = new Array(N + 1);
    for (let i = 0; i <= N; i++) {
      P[i] = samples[i].p;
      S[i] = samples[i].s;
      U[i] = samples[i].u;
    }

    const rail = new Bucket();
    const tie = new Bucket();
    const struct = new Bucket();
    const paint = new Bucket();
    const deck = new Bucket();
    const glow = new Bucket();

    // --- running rails + spine ---------------------------------------------
    const railProf = circleProfile(RAIL_R, 6);
    rail.push(sweep(railProf, P, S, U, GAUGE * 0.5, 0, 0.5));
    rail.push(sweep(railProf, P, S, U, -GAUGE * 0.5, 0, 0.5));
    // A slim upper "heartline" rib gives the section a silhouette at distance.
    paint.push(sweep(boxProfile(0.36, 0.34), P, S, U, 0, -SPINE_DROP, 0.5));

    // --- ties + webs --------------------------------------------------------
    const tieEvery = Math.max(1, Math.round(1.35 / this.arcStep));
    for (let i = 0; i < N; i += tieEvery) {
      const sm = samples[i];
      _m0.makeBasis(sm.s, sm.u, sm.t);
      _v0.copy(sm.p).addScaledVector(sm.u, -0.12);
      _m0.setPosition(_v0);
      tie.push(box(GAUGE + 0.30, 0.10, 0.26), _m0.clone());
      _m1.makeBasis(sm.s, sm.u, sm.t);
      _v0.copy(sm.p).addScaledVector(sm.u, -(SPINE_DROP - 0.14) * 0.5 - 0.12);
      _m1.setPosition(_v0);
      tie.push(box(0.16, SPINE_DROP - 0.16, 0.2), _m1.clone());
    }

    // --- support bents ------------------------------------------------------
    this.buildSupports(samples, N, struct);

    // --- station ------------------------------------------------------------
    this.buildStation(samples, N, struct, paint, deck, glow);

    // --- practicals: an emissive strip under the spine, and crest strobes ----
    const glowEvery = Math.max(1, Math.round(2.6 / this.arcStep));
    for (let i = 0; i < N; i += glowEvery) {
      const sm = samples[i];
      if (sm.flags & F_STATION) continue;
      _m0.makeBasis(sm.s, sm.u, sm.t);
      _v0.copy(sm.p).addScaledVector(sm.u, -SPINE_DROP - 0.18);
      _m0.setPosition(_v0);
      glow.push(box(0.2, 0.05, 1.5), _m0.clone());
    }

    const mats: Array<[THREE.BufferGeometry | null, THREE.Material]> = [
      [rail.build(), getMaterial('trackRail')],
      [tie.build(), getMaterial('trackTie')],
      [struct.build(), getMaterial('structuralMetal')],
      [paint.build(), paintedMetal(this.accent)],
      [deck.build(), paintedMetal(0xe8e6f2)],
      [glow.build(), neonMaterial(this.accent, 2.6)],
    ];
    for (const [g, m] of mats) {
      if (!g) continue;
      const mesh = new THREE.Mesh(g, m);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.group.add(mesh);
      this.meshes.push(mesh);
      this.geometries.push(g);
    }
  }

  private buildSupports(samples: Sample[], N: number, struct: Bucket): void {
    const every = Math.max(2, Math.round(SUPPORT_SPACING / this.arcStep));
    let prevTop: THREE.Vector3 | null = null;
    // Locals, not module scratch: `strut` clobbers the shared vectors.
    const top = new THREE.Vector3();
    const foot = new THREE.Vector3();
    const lateral = new THREE.Vector3();
    const legFoot = new THREE.Vector3();
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    for (let i = 0; i < N; i += every) {
      const sm = samples[i];
      if (sm.flags & F_STATION) {
        prevTop = null;
        continue;
      }
      top.copy(sm.p).addScaledVector(sm.u, -SPINE_DROP - 0.18);
      const ground = terrainHeightAt(top.x, top.z);
      const h = top.y - ground;
      if (h < SUPPORT_MIN_H) {
        prevTop = null;
        continue;
      }
      foot.set(top.x, ground - 0.15, top.z);
      strut(struct, foot, top, h > 14 ? 0.24 : 0.19, 8);
      struct.push(at(box(1.5, 0.4, 1.5), foot.x, ground + 0.12, foot.z));

      // Splayed A-frame legs, widening with height, plus their own pads.
      const splay = Math.min(3.2, 0.26 * h + 0.8);
      lateral.set(sm.s.x, 0, sm.s.z);
      if (lateral.lengthSq() < 1e-4) lateral.set(1, 0, 0);
      lateral.normalize();
      for (const dir of [-1, 1]) {
        legFoot.set(top.x + lateral.x * dir * splay, 0, top.z + lateral.z * dir * splay);
        legFoot.y = terrainHeightAt(legFoot.x, legFoot.z) - 0.15;
        strut(struct, legFoot, top, 0.125, 7);
        struct.push(at(box(0.95, 0.3, 0.95), legFoot.x, legFoot.y + 0.18, legFoot.z));
        // Horizontal tie between the column and the leg, halfway up.
        if (h > 6) {
          a.set(
            lerp(legFoot.x, top.x, 0.55),
            lerp(legFoot.y, top.y, 0.55),
            lerp(legFoot.z, top.z, 0.55),
          );
          b.set(top.x, a.y, top.z);
          strut(struct, a, b, 0.075, 5);
        }
      }

      // Ladder bracing back to the previous bent.
      if (prevTop && h > 3) {
        const y0 = Math.min(prevTop.y, top.y);
        const mid = lerp(ground, y0, 0.55);
        a.set(prevTop.x, mid, prevTop.z);
        b.set(top.x, mid + 1.3, top.z);
        strut(struct, a, b, 0.07, 5);
        a.set(prevTop.x, mid + 1.3, prevTop.z);
        b.set(top.x, mid, top.z);
        strut(struct, a, b, 0.07, 5);
      }
      prevTop = top.clone();
    }
  }

  /**
   * The station: a raised platform either side of the track, a canopy on posts,
   * a stair down to the midway and an entrance arch facing the queue side.
   */
  private buildStation(
    samples: Sample[], N: number,
    struct: Bucket, paint: Bucket, deck: Bucket, glow: Bucket,
  ): void {
    const i0 = Math.round(this.stationS / this.arcStep);
    const i1 = Math.round(this.stationEnd / this.arcStep);
    if (i1 <= i0 + 1) return;
    const a = samples[i0].p;
    const b = samples[i1].p;
    const dir = _v0.subVectors(b, a).setY(0).normalize().clone();
    const side = _v1.set(-dir.z, 0, dir.x).clone();
    const mid = _v2.addVectors(a, b).multiplyScalar(0.5).clone();
    const len = a.distanceTo(b);
    const y = a.y;
    const ground = terrainHeightAt(mid.x, mid.z);

    const yawTo = (d: THREE.Vector3): number => Math.atan2(d.x, d.z);
    const rotY = yawTo(dir);
    const placeBox = (
      w: number, h: number, d: number,
      alongOff: number, up: number, sideOff: number,
    ): THREE.BufferGeometry => {
      const g = box(w, h, d);
      _q0.setFromAxisAngle(UP, rotY);
      _m0.compose(
        _v3.set(
          mid.x + dir.x * alongOff + side.x * sideOff,
          y + up,
          mid.z + dir.z * alongOff + side.z * sideOff,
        ),
        _q0,
        _sc,
      );
      g.applyMatrix4(_m0);
      return g;
    };

    const HALF = GAUGE * 0.5 + 1.6;   // platform inner edge
    const EDGE = HALF + 1.45;         // platform outer edge
    const ROOF = 3.55;                // roof soffit above the rail plane
    const L = len + 3.6;              // roofed length
    const bays = Math.max(4, Math.round(len / 3.1));

    // --- platforms both sides ----------------------------------------------
    for (const s of [-1, 1]) {
      const off = s * (HALF + 1.45 * 0.5);
      // Deck, its skirt, and a chunky boarding kerb with a lit safety line.
      deck.push(placeBox(2.9, 0.24, L - 0.4, 0, -0.60, off));
      deck.push(placeBox(3.1, 0.62, L - 0.2, 0, -0.98, off));
      paint.push(placeBox(0.34, 0.20, L - 0.4, 0, -0.44, s * (HALF + 0.17)));
      glow.push(placeBox(0.09, 0.05, L - 1.6, 0, -0.33, s * (HALF + 0.02)));
      // Rear guard rail, so nobody walks off the back of the platform.
      paint.push(placeBox(0.1, 0.06, L - 0.4, 0, 0.45, s * EDGE));
      for (let k = 0; k <= bays; k++) {
        const alongOff = lerp(-(L - 1) * 0.5, (L - 1) * 0.5, k / bays);
        struct.push(placeBox(0.08, 1.05, 0.08, alongOff, -0.05, s * EDGE));
      }

      // Under-deck framing down to the ground: a proper trestle, not stilts.
      for (let k = 0; k <= bays; k++) {
        const alongOff = lerp(-(L - 1) * 0.5, (L - 1) * 0.5, k / bays);
        for (const t2 of [-1.15, 1.15]) {
          const px = mid.x + dir.x * alongOff + side.x * (off + t2);
          const pz = mid.z + dir.z * alongOff + side.z * (off + t2);
          const gy = terrainHeightAt(px, pz);
          if (y - 1.3 - gy < 0.4) continue;
          _v3.set(px, gy - 0.12, pz);
          strut(struct, _v3, _v3.clone().setY(y - 1.2), 0.13, 6);
          struct.push(at(box(0.7, 0.24, 0.7), px, gy + 0.1, pz));
        }
      }
    }

    // --- one canopy over the whole station ---------------------------------
    // Posts on the outer edge of each platform, with knee braces into the
    // roof beam — the joint is what makes a shelter read as *built*.
    for (const s of [-1, 1]) {
      for (let k = 0; k <= bays; k++) {
        const alongOff = lerp(-(L - 1.4) * 0.5, (L - 1.4) * 0.5, k / bays);
        struct.push(placeBox(0.22, ROOF + 0.5, 0.22, alongOff, ROOF * 0.5 - 0.5, s * (EDGE - 0.25)));
        struct.push(placeBox(0.1, 0.1, 1.5, alongOff, ROOF - 0.7, s * (EDGE - 0.9)));
        for (const d2 of [-1, 1]) {
          _v3.set(
            mid.x + dir.x * (alongOff + d2 * 0.85) + side.x * s * (EDGE - 0.25),
            y + ROOF - 1.0,
            mid.z + dir.z * (alongOff + d2 * 0.85) + side.z * s * (EDGE - 0.25),
          );
          strut(
            struct, _v3,
            _v3.clone().set(
              mid.x + dir.x * alongOff + side.x * s * (EDGE - 0.25),
              y + ROOF - 0.1,
              mid.z + dir.z * alongOff + side.z * s * (EDGE - 0.25),
            ),
            0.055, 5,
          );
        }
      }
      // Fascia board and a scalloped valance below it.
      paint.push(placeBox(0.26, 0.62, L + 0.6, 0, ROOF + 0.02, s * (EDGE + 0.42)));
      const scallops = Math.max(10, Math.round(L / 0.8));
      for (let k = 0; k < scallops; k++) {
        const alongOff = lerp(-(L + 0.4) * 0.5, (L + 0.4) * 0.5, (k + 0.5) / scallops);
        deck.push(placeBox(0.16, 0.3, (L + 0.4) / scallops - 0.14, alongOff, ROOF - 0.36, s * (EDGE + 0.42)));
      }
      // Bulb string under the fascia.
      const bulbs = Math.max(10, Math.round(L / 1.0));
      for (let k = 0; k < bulbs; k++) {
        const alongOff = lerp(-(L - 0.6) * 0.5, (L - 0.6) * 0.5, (k + 0.5) / bulbs);
        const bx = mid.x + dir.x * alongOff + side.x * s * (EDGE + 0.5);
        const bz = mid.z + dir.z * alongOff + side.z * s * (EDGE + 0.5);
        glow.push(at(sph(0.1, 6, 4), bx, y + ROOF - 0.42, bz));
      }
    }
    // Roof slab, ridge and alternating stripes.
    const roofW = (EDGE + 0.55) * 2;
    deck.push(placeBox(roofW, 0.22, L + 0.6, 0, ROOF + 0.44, 0));
    paint.push(placeBox(roofW * 0.16, 0.34, L + 0.6, 0, ROOF + 0.66, 0));
    const stripes = Math.max(8, Math.round((L + 0.6) / 1.15));
    for (let k = 0; k < stripes; k += 2) {
      const alongOff = lerp(-(L + 0.6) * 0.5, (L + 0.6) * 0.5, (k + 0.5) / stripes);
      paint.push(placeBox(roofW, 0.1, (L + 0.6) / stripes, alongOff, ROOF + 0.58, 0));
    }
    // Gable beams across both ends.
    for (const e of [-1, 1]) {
      struct.push(placeBox(roofW - 0.4, 0.24, 0.24, e * (L + 0.2) * 0.5, ROOF + 0.1, 0));
    }

    // --- control booth on the exit end -------------------------------------
    const bx0 = -(L * 0.5) + 1.9;
    deck.push(placeBox(2.3, 2.35, 2.5, bx0, 0.62, EDGE - 1.3));
    paint.push(placeBox(2.44, 0.22, 2.64, bx0, 1.82, EDGE - 1.3));
    glow.push(placeBox(1.7, 0.85, 0.06, bx0, 0.95, EDGE - 2.56));
    struct.push(placeBox(0.16, 1.6, 0.16, bx0 + 1.4, 2.6, EDGE - 1.3));
    glow.push(at(
      sph(0.15, 7, 5),
      mid.x + dir.x * (bx0 + 1.4) + side.x * (EDGE - 1.3),
      y + 3.45,
      mid.z + dir.z * (bx0 + 1.4) + side.z * (EDGE - 1.3),
    ));

    // --- stair down to the midway on the queue side -------------------------
    const qs = this.queueSide(side);
    const stairAlong = L * 0.5 - 2.6;
    const stairOff = qs * (EDGE + 0.5);
    const steps = Math.max(4, Math.round((y - 0.7 - ground) / 0.19));
    for (let k = 0; k < steps; k++) {
      const f = k / steps;
      const sy = lerp(ground + 0.12, y - 0.68, f);
      deck.push(placeBox(2.6, 0.16, 0.36, stairAlong, sy - y, stairOff + qs * (0.34 * k)));
      if (k % 3 === 0) {
        paint.push(placeBox(2.6, 0.05, 0.1, stairAlong, sy - y + 0.1, stairOff + qs * (0.34 * k) - qs * 0.16));
      }
    }
    for (const s2 of [-1, 1]) {
      const hx = stairAlong + s2 * 1.28;
      _v3.set(
        mid.x + dir.x * hx + side.x * stairOff,
        ground + 1.05,
        mid.z + dir.z * hx + side.z * stairOff,
      );
      strut(
        struct, _v3,
        _v3.clone().set(
          mid.x + dir.x * hx + side.x * (stairOff + qs * 0.34 * steps),
          y + 0.35,
          mid.z + dir.z * hx + side.z * (stairOff + qs * 0.34 * steps),
        ),
        0.055, 5,
      );
    }

    // --- entrance arch + sign ----------------------------------------------
    const archOff = qs * (EDGE + 7.0);
    const archW = 9.0;
    const archH = 5.4;
    for (const s2 of [-1, 1]) {
      struct.push(placeBox(0.5, archH, 0.5, s2 * archW * 0.5, ground - y + archH * 0.5, archOff));
      deck.push(placeBox(1.05, 0.34, 1.05, s2 * archW * 0.5, ground - y + 0.17, archOff));
      paint.push(placeBox(0.66, 0.24, 0.66, s2 * archW * 0.5, ground - y + archH - 0.2, archOff));
      // Angled brace from the pylon into the header.
      _v3.set(
        mid.x + dir.x * (s2 * (archW * 0.5 + 1.5)) + side.x * archOff,
        ground + archH - 1.6,
        mid.z + dir.z * (s2 * (archW * 0.5 + 1.5)) + side.z * archOff,
      );
      strut(
        struct, _v3,
        _v3.clone().set(
          mid.x + dir.x * (s2 * archW * 0.5) + side.x * archOff,
          ground + archH - 0.1,
          mid.z + dir.z * (s2 * archW * 0.5) + side.z * archOff,
        ),
        0.09, 5,
      );
    }
    // Header, sign board and a lit panel facing the queue.
    paint.push(placeBox(archW + 1.4, 1.9, 0.5, 0, ground - y + archH + 0.95, archOff));
    deck.push(placeBox(archW + 1.8, 0.28, 0.72, 0, ground - y + archH + 2.05, archOff));
    deck.push(placeBox(archW + 1.8, 0.28, 0.72, 0, ground - y + archH - 0.05, archOff));
    glow.push(placeBox(archW - 0.4, 1.15, 0.1, 0, ground - y + archH + 0.95, archOff + qs * 0.3));
    // Stepped crown over the header — the fairground silhouette.
    for (let k = 0; k < 7; k++) {
      const f = (k + 0.5) / 7;
      const w = (archW + 1.8) / 7;
      const h = 0.5 + Math.sin(f * Math.PI) * 0.85;
      paint.push(placeBox(w - 0.08, h, 0.44, lerp(-(archW + 1.8) * 0.5, (archW + 1.8) * 0.5, f),
        ground - y + archH + 2.2 + h * 0.5, archOff));
    }
    const arcBulbs = 13;
    for (let k = 0; k < arcBulbs; k++) {
      const f = (k + 0.5) / arcBulbs;
      const ax = mid.x + dir.x * lerp(-(archW + 1.4) * 0.5, (archW + 1.4) * 0.5, f) + side.x * (archOff + qs * 0.3);
      const az = mid.z + dir.z * lerp(-(archW + 1.4) * 0.5, (archW + 1.4) * 0.5, f) + side.z * (archOff + qs * 0.3);
      glow.push(at(sph(0.12, 6, 4), ax, ground + archH + 2.35, az));
    }

    // --- queue rails, switchbacking between the arch and the stair ----------
    const rail0 = new THREE.Vector3();
    const rail1 = new THREE.Vector3();
    for (const s2 of [-1, 1]) {
      for (let k = 0; k <= 8; k++) {
        const alongOff = -len * 0.5 + 0.6 + k * 1.4;
        const off2 = stairOff + qs * 0.6 + (archOff - stairOff - qs * 0.6) * 0;
        const rx = mid.x + dir.x * alongOff + side.x * (off2 + s2 * 1.9);
        const rz = mid.z + dir.z * alongOff + side.z * (off2 + s2 * 1.9);
        const gy = terrainHeightAt(rx, rz);
        rail0.set(rx, gy, rz);
        rail1.set(rx, gy + 1.0, rz);
        strut(struct, rail0, rail1, 0.045, 5);
        if (k > 0) {
          rail0.set(
            mid.x + dir.x * (alongOff - 1.4) + side.x * (off2 + s2 * 1.9),
            gy + 0.95,
            mid.z + dir.z * (alongOff - 1.4) + side.z * (off2 + s2 * 1.9),
          );
          rail1.set(rx, gy + 0.95, rz);
          strut(struct, rail0, rail1, 0.035, 5);
        }
      }
    }
  }

  /** Which side of the station the queue and arch belong on. */
  private queueSide(side: THREE.Vector3): number {
    const { lz } = this.localBasis();
    return side.dot(lz) >= 0 ? 1 : -1;
  }

  // -- trains ---------------------------------------------------------------

  private buildTrains(): void {
    const wanted = this.length > 260 ? 2 : 1;
    this.trains = [];
    for (let i = 0; i < wanted; i++) {
      this.trains.push({
        s: this.stationEnd - i * (this.length / wanted),
        v: 0,
        cars: this.carsPerTrain,
        state: 'station',
        lap: 0,
        rs: 0,
      });
    }
    // Only the first train starts parked; the rest wait on the circuit behind
    // it until the block logic lets them in.
    for (let i = 1; i < this.trains.length; i++) {
      const t = this.trains[i];
      t.s = ((t.s % this.length) + this.length) % this.length;
      t.state = 'running';
      t.lap = this.length * 0.5;
    }
    for (const t of this.trains) t.rs = t.s;

    const total = this.trains.reduce((n, t) => n + t.cars, 0);
    const { paintGeo, darkGeo, glowGeo } = buildCarGeometry(this.accent);
    this.carGeos = [paintGeo, darkGeo, glowGeo];
    const specs: Array<[THREE.BufferGeometry, THREE.Material]> = [
      [paintGeo, paintedMetal(this.accent)],
      [darkGeo, getMaterial('darkMetal')],
      [glowGeo, neonMaterial(0xffd166, 2.8)],
    ];
    for (const [g, m] of specs) {
      const im = new THREE.InstancedMesh(g, m, Math.max(1, total));
      im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      im.frustumCulled = false;
      im.castShadow = true;
      im.name = `coasterCars:${this.id}`;
      this.group.add(im);
      this.carMeshes.push(im);
    }
    this.writeCarMatrices();
  }

  /** Advance every train one simulation step. */
  step(dt: number, entity: PlacedEntity | undefined): void {
    if (this.samples.length === 0 || this.length <= 0) return;
    const running = entity ? entity.status === 'operating' : true;
    const dispatch = entity ? entity.phase === 'running' : true;

    // Sub-step: a 1/20 s tick at 25 m/s covers more than a sample spacing.
    const sub = 4;
    const h = dt / sub;
    for (let k = 0; k < sub; k++) {
      for (let ti = 0; ti < this.trains.length; ti++) {
        this.stepTrain(this.trains[ti], ti, h, running, dispatch);
      }
    }
    for (const t of this.trains) t.rs = t.s;
  }

  /** Where a parked train's front coupler sits on the platform. */
  private get platformS(): number {
    return Math.max(0.5, this.stationEnd - 1.8);
  }

  private stepTrain(t: Train, index: number, h: number, running: boolean, dispatch: boolean): void {
    const N = this.samples.length - 1;
    const i = clamp(Math.floor(t.s / this.arcStep), 0, N - 1);
    const a = this.samples[i];
    const b = this.samples[i + 1];
    const flags = a.flags;
    const sinPitch = (b.p.y - a.p.y) / this.arcStep;

    if (t.state === 'station') {
      // Held at the platform until the ride system dispatches, and until the
      // block ahead is clear.
      t.s = this.platformS;
      t.v = 0;
      if (!(running && dispatch && this.blockClear(index, 1))) return;
      t.state = 'running';
      t.lap = 0;
      t.v = STATION_CREEP;
    }

    let v = t.v;
    v += (-G * sinPitch - DRAG_C0 - DRAG_C1 * v * v) * h;
    if (flags & F_LIFT) v = Math.max(v, LIFT_SPEED);
    if (flags & F_LAUNCH) v = Math.min(LAUNCH_SPEED, v + LAUNCH_ACCEL * h);

    // Returning: the brake run holds at block speed, and stops the train dead
    // if the station block is still occupied. That is the whole point of a
    // brake run — it is the only place on the circuit a train can safely wait.
    const returning = t.lap > this.length * 0.55;
    let hold = false;
    if (flags & F_BRAKE) {
      hold = returning && !this.stationBlockClear(index);
      v = Math.max(hold ? 0 : BRAKE_SPEED, v - BRAKE_ACCEL * h);
    }

    if (returning && (flags & F_STATION) !== 0) {
      // Creep down the platform and stop on the mark.
      const left = this.platformS - t.s;
      if (left <= 0.05) {
        t.s = this.platformS;
        t.v = 0;
        t.state = 'station';
        t.lap = 0;
        return;
      }
      v = clamp(Math.min(v, left * 1.4), 0.5, LIFT_SPEED);
      t.s = Math.min(this.platformS, t.s + v * h);
      t.lap += v * h;
      t.v = v;
      return;
    }

    if (!hold && v < 0.3) v = 0.3;
    t.s += v * h;
    t.lap += v * h;
    if (t.s >= this.length) t.s -= this.length;
    t.v = v;
  }

  /**
   * Block sections. A train may only leave the station once the one ahead has
   * cleared roughly a third of the circuit, and may only roll out of the brake
   * run once the station block is empty. Two trains can therefore never share
   * a stretch of track.
   */
  private blockClear(index: number, dir: number): boolean {
    if (dir < 0) return this.stationBlockClear(index);
    const me = this.trains[index];
    const need = Math.max(me.cars * this.carPitch + 26, this.length * 0.34);
    for (let j = 0; j < this.trains.length; j++) {
      if (j === index) continue;
      const other = this.trains[j];
      if (other.state === 'station') continue;
      let gap = other.s - me.s;
      if (gap < 0) gap += this.length;
      if (gap < need) return false;
    }
    return true;
  }

  private stationBlockClear(index: number): boolean {
    for (let j = 0; j < this.trains.length; j++) {
      if (j !== index && this.trains[j].state === 'station') return false;
    }
    return true;
  }

  /** Interpolate the frame at an arc position. */
  sampleAt(s: number, out: TrackPoint): TrackPoint {
    const N = this.samples.length - 1;
    if (N < 1) {
      out.pos.set(0, 0, 0);
      out.tangent.set(0, 0, 1);
      out.up.set(0, 1, 0);
      return out;
    }
    let ss = ((s % this.length) + this.length) % this.length;
    const f = ss / this.arcStep;
    const i = clamp(Math.floor(f), 0, N - 1);
    const w = f - i;
    const a = this.samples[i];
    const b = this.samples[i + 1];
    out.pos.copy(a.p).lerp(b.p, w);
    out.tangent.copy(a.t).lerp(b.t, w).normalize();
    slerpVec(a.u, b.u, w, out.up);
    out.up.addScaledVector(out.tangent, -out.up.dot(out.tangent)).normalize();
    return out;
  }

  /** Extrapolate between ticks and write the instance matrices. */
  render(alpha: number): void {
    if (this.carMeshes.length === 0 || this.samples.length === 0) return;
    for (const t of this.trains) {
      t.rs = t.s + t.v * alpha;
    }
    this.writeCarMatrices();
  }

  private writeCarMatrices(): void {
    if (this.carMeshes.length === 0) return;
    let n = 0;
    for (const t of this.trains) {
      for (let c = 0; c < t.cars; c++) {
        const s = t.rs - c * this.carPitch;
        this.sampleAt(s, _tp);
        _v0.crossVectors(_tp.up, _tp.tangent).normalize();
        _m0.makeBasis(_v0, _tp.up, _tp.tangent);
        _m0.setPosition(_tp.pos);
        for (const im of this.carMeshes) im.setMatrixAt(n, _m0);
        n += 1;
      }
    }
    for (const im of this.carMeshes) {
      im.count = n;
      im.instanceMatrix.needsUpdate = true;
    }
  }

  // -- teardown -------------------------------------------------------------

  private teardownScene(): void {
    for (const m of this.meshes) this.group.remove(m);
    for (const g of this.geometries) g.dispose();
    for (const im of this.carMeshes) {
      this.group.remove(im);
      im.dispose();
    }
    for (const g of this.carGeos) g.dispose();
    this.meshes = [];
    this.geometries = [];
    this.carMeshes = [];
    this.carGeos = [];
  }

  /** Measured internals, for tuning and for the capture harness. */
  debug(): TrackDebug {
    const { lx, lz } = this.localBasis();
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    let minClear = Infinity;
    let lapT = 0;
    for (const sm of this.samples) {
      const d = _v0.subVectors(sm.p, this.origin);
      const px = d.dot(lx);
      const pz = d.dot(lz);
      x0 = Math.min(x0, px); x1 = Math.max(x1, px);
      z0 = Math.min(z0, pz); z1 = Math.max(z1, pz);
      y0 = Math.min(y0, d.y); y1 = Math.max(y1, d.y);
      minClear = Math.min(minClear, sm.p.y - SPINE_DROP - 1.0 - terrainHeightAt(sm.p.x, sm.p.z));
      lapT += this.arcStep / Math.max(0.5, sm.v);
    }
    return {
      segments: this.segments.length,
      samples: this.samples.length,
      extent: { x: [round1(x0), round1(x1)], z: [round1(z0), round1(z1)], y: [round1(y0), round1(y1)] },
      minClearance: round1(minClear),
      joinGap: round1(this.lastGap),
      inversions: this.lastInversions,
      airtime: this.lastAirtime,
      bigDrop: round1(this.lastBigDrop),
      totalFall: round1(this.raw.totalFall),
      maxVertG: round1(this.raw.maxVert),
      maxLatG: round1(this.raw.maxLat),
      turnTurns: round1(this.raw.turnIntegral / (Math.PI * 2)),
      beauty: round1(this.raw.beauty * 100) / 100,
      lapSeconds: round1(lapT),
      closure: (() => {
        const w = this.lastWalk;
        if (w.length < 3) return { dx: 0, dy: 0, dz: 0, headingDeg: 0 };
        const last = w[w.length - 1];
        const d = _v1.subVectors(w[0].p, last.p);
        const tan = _v2.subVectors(last.p, w[w.length - 2].p).normalize();
        const want = _v3.subVectors(w[1].p, w[0].p).normalize();
        return {
          dx: round1(d.dot(lx)),
          dy: round1(d.y),
          dz: round1(d.dot(lz)),
          headingDeg: round1((Math.atan2(tan.x, tan.z) - Math.atan2(want.x, want.z)) / DEG),
        };
      })(),
      waypoints: this.segEnds.map((idx, k) => {
        const cp = this.lastWalk[Math.min(idx, this.lastWalk.length - 1)];
        const d = _v1.subVectors(cp.p, this.origin);
        return {
          kind: this.segments[k]?.kind ?? '?',
          x: round1(d.dot(lx)),
          y: round1(d.y),
          z: round1(d.dot(lz)),
        };
      }),
    };
  }

  dispose(): void {
    this.teardownScene();
    this.group.removeFromParent();
    this.samples = [];
    this.trains = [];
  }
}

/** Value at `q` through a sorted copy of `a`. Mutates nothing the caller owns. */
function percentile(a: Float32Array, q: number): number {
  if (a.length === 0) return 0;
  const sorted = Float32Array.from(a).sort();
  return sorted[clamp(Math.round(q * (sorted.length - 1)), 0, sorted.length - 1)];
}

function round1(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 10) / 10 : 0;
}

/** Station platform height above the plot's ground plane. */
const STATION_Y = 3.4;

const _tp: TrackPoint = {
  pos: new THREE.Vector3(),
  tangent: new THREE.Vector3(),
  up: new THREE.Vector3(),
};

// ---------------------------------------------------------------------------
// Train car geometry — one merged geometry per material family, instanced.
// ---------------------------------------------------------------------------

function buildCarGeometry(accent: number): {
  paintGeo: THREE.BufferGeometry;
  darkGeo: THREE.BufferGeometry;
  glowGeo: THREE.BufferGeometry;
} {
  void accent;
  const paint = new Bucket();
  const dark = new Bucket();
  const glow = new Bucket();

  // Chassis riding the rails, with the bogies wrapped around them.
  dark.push(at(box(1.02, 0.3, 2.3), 0, 0.2, 0));
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      dark.push(at(cyl(0.17, 0.17, 0.14, 8), sx * (GAUGE * 0.5), 0.02, sz * 0.78, 0, 0, Math.PI / 2));
      dark.push(at(cyl(0.13, 0.13, 0.12, 6), sx * (GAUGE * 0.5), -0.2, sz * 0.78, 0, 0, Math.PI / 2));
    }
  }

  // Body: a tapered tub with a rolled top edge.
  paint.push(at(box(1.2, 0.62, 2.15), 0, 0.66, 0));
  paint.push(at(box(1.06, 0.3, 0.85), 0, 0.72, -1.42, 0.28, 0, 0));
  paint.push(at(cyl(0.1, 0.3, 0.72, 8), 0, 0.7, -1.62, -Math.PI / 2, 0, 0));
  paint.push(at(box(1.28, 0.1, 2.2), 0, 0.98, 0));
  for (const sx of [-1, 1]) {
    paint.push(at(box(0.08, 0.42, 2.0), sx * 0.62, 0.82, 0));
  }

  // Two rows of seats with over-shoulder restraints and a rider in each.
  for (let r = 0; r < 2; r++) {
    const z = -0.5 + r * 1.0;
    dark.push(at(box(1.02, 0.1, 0.5), 0, 1.02, z));
    paint.push(at(box(1.02, 0.55, 0.12), 0, 1.28, z + 0.32));
    for (const sx of [-1, 1]) {
      // Rider: helmet and shoulders, with a glowing visor.
      dark.push(at(sph(0.15, 7, 5), sx * 0.26, 1.32, z));
      dark.push(at(box(0.34, 0.26, 0.24), sx * 0.26, 1.12, z));
      glow.push(at(box(0.2, 0.08, 0.04), sx * 0.26, 1.33, z - 0.13));
      // Restraint bar over the shoulders.
      dark.push(at(box(0.05, 0.34, 0.05), sx * 0.26 - 0.13, 1.3, z - 0.2));
      dark.push(at(box(0.05, 0.34, 0.05), sx * 0.26 + 0.13, 1.3, z - 0.2));
      dark.push(at(box(0.34, 0.06, 0.06), sx * 0.26, 1.14, z - 0.2));
    }
  }

  // Practicals: a skirt strip and two headlamps.
  glow.push(at(box(1.08, 0.05, 1.9), 0, 0.36, 0));
  glow.push(at(sph(0.07, 6, 4), 0.28, 0.74, -1.7));
  glow.push(at(sph(0.07, 6, 4), -0.28, 0.74, -1.7));

  return {
    paintGeo: paint.build() ?? new THREE.BufferGeometry(),
    darkGeo: dark.build() ?? new THREE.BufferGeometry(),
    glowGeo: glow.build() ?? new THREE.BufferGeometry(),
  };
}

// ---------------------------------------------------------------------------
// Prefab layouts
// ---------------------------------------------------------------------------

type Prefab = Array<[SegmentKind, SegmentOptions?]>;

/**
 * The prefabs below are all wound the same way — four right-hand quarter turns
 * around a rectangle, plus whole-turn elements (helices, loops) that leave the
 * heading budget alone. That is what lets a layout close on its own station
 * without a 40 m transfer curve bolted onto the end of it: the horizontal run
 * of the elements on opposite legs is matched, so the circuit lands back where
 * it started. Anything left over is bridged by `closeRing`.
 *
 * Comet Chaser — chain lift to 34 m, a 62° first drop, airtime hills, a
 * descending helix and a brake run home. The park's skyline.
 */
const COMET_CHASER: Prefab = [
  ['station', { length: 21 }],
  ['turn-right-wide', { angle: 90, radius: 13 }],
  ['straight', { length: 6 }],
  ['turn-right', { angle: 90, radius: 13 }],
  // A steep chain lift with tight transitions. The train is doing 4 m/s on the
  // chain, so a 10 m radius over the crest costs it nothing in G and saves
  // twenty metres of plan — which is the difference between a coaster that
  // fits on the flat basin floor and one that walks into the crater rim.
  ['lift', { height: 32, angle: 80, radius: 10 }],
  // Overbanked hairpin at the top, then the drop runs straight back past the
  // station: the pair of 180s costs nothing in plan depth and stacks the two
  // best-looking pieces of track right where the queue can see them.
  ['turn-right', { angle: 180, radius: 13 }],
  ['drop-steep', { height: 9, angle: 74, radius: 16 }],
  ['turn-right', { angle: 180, radius: 13 }],
  ['airtime', { angle: 16, radius: 22 }],
  ['helix-right', { angle: 360, radius: 12, height: 5.5 }],
  ['airtime', { angle: 13, radius: 20 }],
  ['straight', { length: 7 }],
  ['turn-right', { angle: 90, radius: 13 }],
  ['straight', { length: 6 }],
  ['turn-right', { angle: 90, radius: 13 }],
  ['brake', { length: 14 }],
];

/**
 * Gravity Well — launched straight into a top hat, over the top and down, a
 * vertical loop at speed, then a corkscrew and a helix before the brakes.
 */
const GRAVITY_WELL: Prefab = [
  ['station', { length: 20 }],
  ['turn-right-wide', { angle: 90, radius: 13 }],
  ['straight', { length: 6 }],
  ['turn-right', { angle: 90, radius: 13 }],
  ['launch', { length: 12 }],
  // Top hat: 82° up the tower, over the crest, and a graded pull-out wide
  // enough that a 30 m drop lands at four G instead of seven.
  ['climb-steep', { angle: 82, radius: 13 }],
  ['straight', { length: 15 }],
  ['drop-steep', { angle: 164, radius: 10 }],
  ['drop-steep', { height: 7, angle: 82, radius: 22 }],
  ['turn-right', { angle: 180, radius: 13 }],
  ['loop', { radius: 26 }],
  ['airtime', { angle: 16, radius: 24 }],
  ['turn-right', { angle: 180, radius: 13 }],
  ['corkscrew-right', { length: 22 }],
  ['helix-right', { angle: 360, radius: 15, height: 3 }],
  ['straight', { length: 8 }],
  ['turn-right', { angle: 90, radius: 13 }],
  ['straight', { length: 6 }],
  ['turn-right', { angle: 90, radius: 13 }],
  ['brake', { length: 16 }],
];

/** Stardust Runner — a small family out-and-back, nothing above 14 m. */
const STARDUST: Prefab = [
  ['station', { length: 18 }],
  ['straight', { length: 5 }],
  ['turn-right-wide', { angle: 90, radius: 13 }],
  ['lift', { height: 14, angle: 34, radius: 14 }],
  ['straight', { length: 3 }],
  ['turn-right', { angle: 90, radius: 12 }],
  ['drop-gentle', { height: 3.6, angle: 38, radius: 15 }],
  ['turn-right-wide', { angle: 90, radius: 13 }],
  ['airtime', { angle: 16, radius: 20 }],
  ['brake', { length: 8 }],
  ['turn-right', { angle: 90, radius: 13 }],
];

const PREFABS: Record<string, Prefab> = {
  'coaster-cometchaser': COMET_CHASER,
  'coaster-gravitywell': GRAVITY_WELL,
  'coaster-junior': STARDUST,
};

// ---------------------------------------------------------------------------
// Registry + public API
// ---------------------------------------------------------------------------

const tracks = new Map<number, Track>();
let sceneRoot: THREE.Group | null = null;

function attach(track: Track): void {
  if (sceneRoot && track.group.parent !== sceneRoot) sceneRoot.add(track.group);
}

/**
 * Start a new, empty track for a coaster definition.
 *
 * `origin` is a **world-space** position in metres (x, z) — the centre of the
 * plot the coaster is built on. `yaw` is the direction the queue side faces,
 * in radians, matching three's +Z-at-zero convention.
 */
export function createTrack(defId: string, origin: { x: number; z: number }, yaw = 0): number {
  const t = new Track(defId, origin, yaw);
  tracks.set(t.id, t);
  attach(t);
  return t.id;
}

/** Append a piece. Returns false for an unknown track. */
export function addSegment(trackId: number, kind: SegmentKind, opts: SegmentOptions = {}): boolean {
  const t = tracks.get(trackId);
  if (!t) return false;
  t.add(kind, opts);
  return true;
}

/** Remove the last piece. Returns false if there was nothing to remove. */
export function undoSegment(trackId: number): boolean {
  const t = tracks.get(trackId);
  if (!t) return false;
  return t.undo();
}

/** Measured stats for a track. Rebuilds it first if the layout changed. */
export function trackStats(trackId: number): TrackStats {
  const t = tracks.get(trackId);
  if (!t) {
    return { length: 0, maxHeight: 0, maxSpeed: 0, excitement: 0, intensity: 0, nausea: 0, complete: false };
  }
  if (t.dirty) t.rebuild();
  return { ...t.stats };
}

/**
 * Frame at `t` (0..1 by arc length) around the circuit. The returned vectors
 * are freshly allocated, so this is safe to hold on to.
 */
export function trackPointAt(trackId: number, t: number): TrackPoint {
  const track = tracks.get(trackId);
  const out: TrackPoint = {
    pos: new THREE.Vector3(),
    tangent: new THREE.Vector3(0, 0, 1),
    up: new THREE.Vector3(0, 1, 0),
  };
  if (!track) return out;
  if (track.dirty) track.rebuild();
  track.sampleAt(t * track.length, out);
  return out;
}

/** Create a track pre-loaded with the shipped layout for this coaster. */
export function buildDefaultLayout(defId: string, origin: { x: number; z: number }, yaw = 0): number {
  const id = createTrack(defId, origin, yaw);
  const t = tracks.get(id);
  if (!t) return id;
  const prefab = PREFABS[defId] ?? STARDUST;
  for (const [kind, opts] of prefab) t.add(kind, opts ?? {});
  t.rebuild();
  return id;
}

/** Tear a track down and free its geometry. */
export function removeTrack(trackId: number): boolean {
  const t = tracks.get(trackId);
  if (!t) return false;
  t.dispose();
  tracks.delete(trackId);
  return true;
}

/** Every live track id, in creation order. */
export function listTracks(): number[] {
  return [...tracks.keys()];
}

export interface TrackDebug {
  segments: number;
  samples: number;
  /** Layout extent in the track's own local frame, metres. */
  extent: { x: [number, number]; z: [number, number]; y: [number, number] };
  /** Lowest point relative to the plot's ground plane — negative means buried. */
  minClearance: number;
  /** Distance the auto-join had to bridge, metres. */
  joinGap: number;
  inversions: number;
  airtime: number;
  bigDrop: number;
  totalFall: number;
  maxVertG: number;
  maxLatG: number;
  turnTurns: number;
  beauty: number;
  lapSeconds: number;
  /** Cursor state at the end of each authored segment, in the local frame. */
  waypoints: Array<{ kind: string; x: number; y: number; z: number }>;
  /** Where the last authored piece leaves off, relative to the station start. */
  closure: { dx: number; dy: number; dz: number; headingDeg: number };
}

/**
 * Measured internals, for the capture harness and for tuning layouts. Not used
 * by the game itself.
 */
export function trackDebug(trackId: number): TrackDebug | null {
  const t = tracks.get(trackId);
  if (!t) return null;
  if (t.dirty) t.rebuild();
  return t.debug();
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export class CoasterSystem implements System {
  readonly name = 'coaster';

  private ctx!: GameContext;
  private root = new THREE.Group();
  private offs: Array<() => void> = [];
  /** entityId -> trackId. */
  private byEntity = new Map<number, number>();
  /** Entities whose stock ride model still needs hiding. */
  private pendingHide = new Set<number>();
  /** Last ratings this system wrote, so the ride system's own pass is detected. */
  private lastRatings = new Map<number, { e: number; i: number; n: number }>();
  private sinceTick = 0;

  init(ctx: GameContext): void {
    this.ctx = ctx;
    this.root.name = 'coasters';
    ctx.world.add(this.root);
    sceneRoot = this.root;

    this.offs.push(
      bus.on('build:placed', ({ entityId }) => this.onPlaced(entityId)),
      bus.on('build:removed', ({ entityId }) => this.onRemoved(entityId)),
      bus.on('state:reloaded', () => this.resync()),
    );

    this.resync();
  }

  // -- lifecycle ------------------------------------------------------------

  private resync(): void {
    for (const id of [...this.byEntity.keys()]) this.onRemoved(id);
    for (const id of this.ctx.state.entities.keys()) this.onPlaced(id);
  }

  private onPlaced(entityId: number): void {
    const e = this.ctx.state.entities.get(entityId);
    if (!e || this.byEntity.has(entityId)) return;
    const def = getDef(e.defId);
    if (!def || !isRide(def) || def.rideClass !== 'coaster') return;

    const yaw = this.facing(e);
    const trackId = buildDefaultLayout(e.defId, { x: e.world.x, z: e.world.z }, yaw);
    const track = tracks.get(trackId);
    if (!track) return;
    track.entityId = entityId;
    attach(track);
    this.byEntity.set(entityId, trackId);
    e.trackId = trackId;
    this.pendingHide.add(entityId);
    this.applyDesign(e, def, true);
  }

  private onRemoved(entityId: number): void {
    const trackId = this.byEntity.get(entityId);
    if (trackId === undefined) return;
    removeTrack(trackId);
    this.byEntity.delete(entityId);
    this.pendingHide.delete(entityId);
    this.lastRatings.delete(entityId);
    const e = this.ctx.state.entities.get(entityId);
    if (e) e.trackId = undefined;
  }

  /** Yaw that points the station's queue side at the ride's entrance tile. */
  private facing(e: PlacedEntity): number {
    const ent = e.entrance;
    if (!ent) return e.rotation * (Math.PI / 2);
    const w = tileToWorld(ent.x, ent.z);
    const dx = w.x - e.world.x;
    const dz = w.z - e.world.z;
    if (Math.abs(dx) < 0.01 && Math.abs(dz) < 0.01) return e.rotation * (Math.PI / 2);
    // Snap to the cardinal the entrance sits on — a coaster station wants to
    // sit square to its plot, not skewed a few degrees off it.
    return Math.abs(dx) > Math.abs(dz)
      ? (dx > 0 ? Math.PI / 2 : -Math.PI / 2)
      : (dz > 0 ? 0 : Math.PI);
  }

  // -- simulation -----------------------------------------------------------

  tick(dt: number, ctx: GameContext): void {
    this.sinceTick = 0;
    for (const [entityId, trackId] of this.byEntity) {
      const track = tracks.get(trackId);
      if (!track) continue;
      if (track.dirty) track.rebuild();
      const e = ctx.state.entities.get(entityId);
      track.step(dt, e);
      if (e) {
        const def = getDef(e.defId);
        if (def && isRide(def)) this.applyDesign(e, def, false);
      }
    }
  }

  /**
   * Fold the track's design factor into the ride's ratings. The ride system
   * owns `entity.ratings` and rewrites it from the def every few seconds with
   * its own scenery, queue and wear terms; this multiplies the geometry factor
   * back on top whenever it sees a fresh value, so neither half is lost.
   */
  private applyDesign(e: PlacedEntity, def: RideDef, force: boolean): void {
    const trackId = this.byEntity.get(e.id);
    if (trackId === undefined) return;
    const track = tracks.get(trackId);
    if (!track) return;
    const d = track.design;

    if (!e.ratings) {
      e.ratings = {
        excitement: clamp(def.excitement * d.excitement, 0, 10),
        intensity: clamp(def.intensity * d.intensity, 0, 10),
        nausea: clamp(def.nausea * d.nausea, 0, 10),
      };
      this.lastRatings.set(e.id, { e: e.ratings.excitement, i: e.ratings.intensity, n: e.ratings.nausea });
      return;
    }

    const last = this.lastRatings.get(e.id);
    const stale =
      force ||
      !last ||
      Math.abs(last.e - e.ratings.excitement) > 1e-6 ||
      Math.abs(last.i - e.ratings.intensity) > 1e-6 ||
      Math.abs(last.n - e.ratings.nausea) > 1e-6;
    if (!stale) return;

    e.ratings.excitement = clamp(e.ratings.excitement * d.excitement, 0, 10);
    e.ratings.intensity = clamp(e.ratings.intensity * d.intensity, 0, 10);
    e.ratings.nausea = clamp(e.ratings.nausea * d.nausea, 0, 10);
    this.lastRatings.set(e.id, { e: e.ratings.excitement, i: e.ratings.intensity, n: e.ratings.nausea });
  }

  // -- per frame ------------------------------------------------------------

  update(dt: number, ctx: GameContext): void {
    // Trains are integrated on the fixed step; this interpolates between them
    // so a 60 fps camera sees smooth motion off a 20 Hz simulation.
    const speed = ctx.state.clock.speed;
    this.sinceTick = Math.min(this.sinceTick + dt * speed, 1 / 20);
    const alpha = speed > 0 ? this.sinceTick : 0;
    for (const trackId of this.byEntity.values()) {
      const track = tracks.get(trackId);
      if (!track) continue;
      if (track.dirty) track.rebuild();
      track.render(alpha);
    }
    if (this.pendingHide.size > 0) this.hideStockModels(ctx);
  }

  /**
   * Hide the stock coaster body drawn by `buildRideModel`. A designed track
   * replaces it wholesale — station, structure and train — and leaving both in
   * the scene reads as two coasters welded together.
   */
  private hideStockModels(ctx: GameContext): void {
    for (const entityId of [...this.pendingHide]) {
      const holder = ctx.world.getObjectByName(`ride:${entityId}`);
      if (!holder) continue;
      for (const child of holder.children) {
        if (child.name === 'ride') child.visible = false;
      }
      this.pendingHide.delete(entityId);
    }
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs = [];
    for (const t of tracks.values()) t.dispose();
    tracks.clear();
    this.byEntity.clear();
    this.pendingHide.clear();
    this.lastRatings.clear();
    this.root.removeFromParent();
    sceneRoot = null;
  }
}
