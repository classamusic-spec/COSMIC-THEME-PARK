/**
 * Cosmic Theme Park — RTS camera rig.
 *
 * An orbit/pan/zoom rig over a ground target, tuned for a management sim:
 * you spend hours in it, so it has to feel like it has weight but no lag.
 *
 * Feel rules, in order of importance:
 *  1. Every smoothed value uses `1 - exp(-k * dt)` — critically damped and
 *     frame-rate independent. A raw `* 0.1` lerp changes feel with framerate
 *     and is the single most common reason a camera feels cheap.
 *  2. Zoom is exponential (multiply the distance), never additive, so one
 *     notch covers the same visual step at 15 m as at 300 m.
 *  3. The wheel zooms toward the ground point *under the cursor*. Zooming to
 *     screen centre makes you fight the camera constantly; this makes the
 *     mouse feel magnetic.
 *  4. Pitch drifts flat as you come down to street level and rises to a
 *     planning view as you pull out, on top of whatever tilt the player set.
 *  5. The target rides the terrain, and the camera never gets buried in it.
 *
 * Coordinate convention:
 *   offset = (sin(yaw), 0, cos(yaw)) * cos(pitch) + (0, sin(pitch), 0)
 *   camera = target + offset * distance,  looking back down -offset.
 *   yaw = 0 puts the camera on +Z looking toward -Z.
 */
import * as THREE from 'three';

import { bus } from '@/core/events';
import { state } from '@/core/store';
import type { GameContext, System } from '@/core/system';
import { GRID_W, GRID_H, TILE_SIZE, type Vec3Like } from '@/core/types';
import { terrainHeightAt } from '@/world/Terrain';

import {
  gesture,
  isPointerInside,
  isPointerOverUI,
  keyHeld,
  pointerDelta,
  pointerDown,
  pointerPixels,
  wheelDelta,
} from '@/engine/Input';

// ---------------------------------------------------------------------------
// Limits and tunables
// ---------------------------------------------------------------------------

const DEG = Math.PI / 180;

const MIN_DIST = 12;
const MAX_DIST = 320;
const MIN_PITCH = 12 * DEG;
const MAX_PITCH = 82 * DEG;

/** How far outside the playable grid the target may wander. */
const BOUND_MARGIN = 24;
const BOUND_X = (GRID_W * TILE_SIZE) / 2 + BOUND_MARGIN;
const BOUND_Z = (GRID_H * TILE_SIZE) / 2 + BOUND_MARGIN;

/** Critical-damping rates (1/s). Higher = snappier. */
const K_TARGET = 11;
const K_DIST = 9;
const K_YAW = 13;
const K_PITCH = 11;
/** The ground-follow is deliberately the softest thing in the rig. */
const K_GROUND = 4.5;

/** One wheel notch scales the distance by e^ZOOM_STEP. */
const ZOOM_STEP = 0.16;
const ORBIT_YAW_SPEED = 0.0062;
const ORBIT_PITCH_SPEED = 0.0042;
const KEY_ROTATE_SPEED = 1.5; // rad/s
/** Keyboard pan speed as a fraction of the current distance, per second. */
const KEY_PAN_RATE = 0.85;
const EDGE_BAND = 8; // px
const EDGE_PAN_RATE = 0.62;

/** Player tilt authority on top of the automatic distance-driven pitch. */
const PITCH_BIAS_MIN = -26 * DEG;
const PITCH_BIAS_MAX = 30 * DEG;

/** How close the camera may get to the ground before it is pushed up. */
const GROUND_CLEARANCE = 2.4;

const FLIGHT_TIME = 0.9;
const INTRO_TIME = 4.0;

/**
 * Canonical framing yaw. Chosen so the gas giant (bearing 66 deg) sits high and
 * left of centre with the sun behind the park — the backlit golden-hour read
 * the art bible calls the marketing shot.
 */
const HERO_YAW = 3.95;
const INTRO_START_YAW = HERO_YAW - 0.85;

// ---------------------------------------------------------------------------
// Small maths helpers
// ---------------------------------------------------------------------------

/** Monotonic wall-clock milliseconds. */
function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0 || 1e-6), 0, 1);
  return t * t * (3 - 2 * t);
}

function easeInOut(t: number): number {
  return t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2;
}

/** Frame-rate independent critical damping. */
function damp(current: number, goal: number, k: number, dt: number): number {
  return current + (goal - current) * (1 - Math.exp(-k * dt));
}

/** Shortest signed difference between two angles. */
function angleDelta(to: number, from: number): number {
  let d = to - from;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

/**
 * The automatic pitch curve. Deliberately shallow: Luna Prime's whole pitch is
 * a gas giant filling a third of the sky, so even the wide framing keeps the
 * horizon inside a 52 deg frame instead of staring at the dust. The player adds
 * up to 30 deg of top-down tilt on top of this with a right-drag.
 */
function autoPitch(distance: number): number {
  return (12.5 + 9 * smoothstep(MIN_DIST, 340, distance)) * DEG;
}

// ---------------------------------------------------------------------------
// Interpolation state for scripted moves
// ---------------------------------------------------------------------------

interface Flight {
  /** Wall-clock start, so a flight lasts 0.9 s of *real* time even at 3 fps. */
  startMs: number;
  dur: number;
  fromTarget: THREE.Vector3;
  toTarget: THREE.Vector3;
  fromDist: number;
  toDist: number;
  fromYaw: number;
  yawDelta: number;
  fromPitch: number;
  toPitch: number;
  fromHeight: number;
  toHeight: number;
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export class CameraRigSystem implements System {
  readonly name = 'camera';

  // -- smoothed state (what the camera actually uses) -----------------------
  private target = new THREE.Vector3(0, 0, 0);
  private distance = 190;
  private yaw = INTRO_START_YAW;
  private pitch = 46 * DEG;

  // -- goals (what input drives) --------------------------------------------
  private goalTarget = new THREE.Vector3(0, 0, 0);
  private goalDistance = 190;
  private goalYaw = INTRO_START_YAW;
  private pitchBias = 0;

  /**
   * Height of the look-at point above the terrain. `camera:focus` sets it from
   * the requested Y so a shot framed at 14 m stays framed at 14 m instead of
   * being sucked down onto the dust.
   */
  private heightOffset = 0;
  private goalHeightOffset = 0;

  private flight: Flight | null = null;
  private introRunning = false;
  private introStartMs = 0;
  /** Once the player orbits manually, scripted moves stop overriding yaw. */
  private userOrbited = false;

  private lastNear = -1;
  private lastFar = -1;
  private lastAspect = -1;

  private offFocus: (() => void) | null = null;

  // scratch — the rig allocates nothing per frame
  private readonly vOffset = new THREE.Vector3();
  private readonly vForward = new THREE.Vector3();
  private readonly vRight = new THREE.Vector3();
  private readonly vHit = new THREE.Vector3();
  private readonly vProbe = new THREE.Vector3();
  private readonly vCam = new THREE.Vector3();
  private readonly ray = new THREE.Ray();
  private readonly tmpDir = new THREE.Vector3();

  // -------------------------------------------------------------------------

  init(ctx: GameContext): void {
    const g = ctx.state.entranceTile;
    // Frame the park centre, biased a little toward the entrance so the first
    // thing the player sees is the way in.
    const cz = (g.z - GRID_H / 2 + 0.5) * TILE_SIZE * 0.28;
    this.goalTarget.set(0, 0, cz);
    this.target.copy(this.goalTarget);
    this.target.y = terrainHeightAt(this.target.x, this.target.z);
    this.goalTarget.y = this.target.y;

    this.goalDistance = 155;
    this.distance = 236;
    this.goalYaw = HERO_YAW;
    this.yaw = INTRO_START_YAW;
    this.pitch = autoPitch(this.distance);

    if (ctx.state.introDone) {
      // Resumed from a save: skip straight to playable framing.
      this.introRunning = false;
      this.distance = this.goalDistance;
      this.yaw = this.goalYaw;
      this.pitch = clamp(autoPitch(this.distance), MIN_PITCH, MAX_PITCH);
    } else {
      this.introRunning = true;
      this.introStartMs = now();
    }

    this.offFocus = bus.on('camera:focus', (p) => this.focus(p.pos, p.distance));

    this.applyToCamera(ctx, true);
  }

  // -- scripted moves -------------------------------------------------------

  /** Smoothly fly to a world point. Cancels the intro sweep immediately. */
  focus(pos: Vec3Like, distance?: number): void {
    this.endIntro();

    const tx = clamp(pos.x, -BOUND_X, BOUND_X);
    const tz = clamp(pos.z, -BOUND_Z, BOUND_Z);
    const ground = terrainHeightAt(tx, tz);
    const height = Math.max(0, pos.y - ground);

    const toDist = clamp(distance ?? this.goalDistance, MIN_DIST, MAX_DIST);
    // A framing request that has never been overridden by the player gets the
    // canonical hero yaw, so scripted shots are composed rather than arbitrary.
    const toYaw = this.userOrbited ? this.goalYaw : HERO_YAW;
    const toPitch = clamp(autoPitch(toDist) + this.pitchBias, MIN_PITCH, MAX_PITCH);

    this.goalTarget.set(tx, ground + height, tz);
    this.goalDistance = toDist;
    this.goalYaw = toYaw;
    this.goalHeightOffset = height;

    this.flight = {
      startMs: now(),
      dur: FLIGHT_TIME,
      fromTarget: this.target.clone(),
      toTarget: this.goalTarget.clone(),
      fromDist: this.distance,
      toDist,
      fromYaw: this.yaw,
      yawDelta: angleDelta(toYaw, this.yaw),
      fromPitch: this.pitch,
      toPitch,
      fromHeight: this.heightOffset,
      toHeight: height,
    };
  }

  private endIntro(): void {
    if (this.introRunning) {
      this.introRunning = false;
      this.goalYaw = this.yaw;
      this.goalDistance = this.distance;
      state.introDone = true;
    }
  }

  /**
   * Drop a scripted flight and hand the rig back to the player from wherever
   * it currently is, so grabbing the camera mid-flight never snaps.
   */
  private cancelFlight(): void {
    if (!this.flight) return;
    this.flight = null;
    this.goalTarget.copy(this.target);
    this.goalDistance = this.distance;
    this.goalYaw = this.yaw;
    this.goalHeightOffset = this.heightOffset;
  }

  // -- ground picking -------------------------------------------------------

  /**
   * March the pointer ray into the height field. Cheap (a few dozen samples,
   * once per frame at most) and far more accurate than a flat ground plane on
   * terrain with 20 m of relief.
   */
  private raycastGround(camera: THREE.PerspectiveCamera, out: THREE.Vector3): boolean {
    // Build the ray through the cursor, not the view axis — that difference is
    // the whole point of zoom-to-cursor.
    const p = pointerPixels();
    const w = window.innerWidth || 1;
    const h = window.innerHeight || 1;
    const ndcX = clamp((p.x / w) * 2 - 1, -1, 1);
    const ndcY = clamp(-((p.y / h) * 2 - 1), -1, 1);
    const tanHalf = Math.tan((camera.fov * DEG) / 2);
    this.ray.origin.copy(camera.position);
    this.tmpDir
      .set(ndcX * tanHalf * camera.aspect, ndcY * tanHalf, -1)
      .applyQuaternion(camera.quaternion)
      .normalize();
    this.ray.direction.copy(this.tmpDir);

    const o = this.ray.origin;
    const d = this.ray.direction;

    let t = 0.5;
    let prevT = 0;
    let prevDiff = o.y - terrainHeightAt(o.x, o.z);
    if (prevDiff < 0) {
      out.set(o.x, o.y, o.z);
      return true;
    }

    const MAX_T = 1400;
    for (let i = 0; i < 160 && t < MAX_T; i++) {
      this.vProbe.copy(d).multiplyScalar(t).add(o);
      const diff = this.vProbe.y - terrainHeightAt(this.vProbe.x, this.vProbe.z);
      if (diff <= 0) {
        // Linear solve between the last two samples — the height field is
        // piecewise bilinear, so this lands within a few centimetres.
        const f = prevDiff / (prevDiff - diff || 1e-6);
        const ht = prevT + (t - prevT) * clamp(f, 0, 1);
        out.copy(d).multiplyScalar(ht).add(o);
        return true;
      }
      prevT = t;
      prevDiff = diff;
      // Sphere-trace-ish: step by the height above ground, never below 1 m.
      t += Math.max(1.0, Math.min(diff * 1.6, 8 + t * 0.06));
    }

    // Missed the terrain (looking at the sky) — fall back to the target plane.
    if (d.y < -1e-4) {
      const ht = (this.target.y - o.y) / d.y;
      if (ht > 0 && ht < MAX_T) {
        out.copy(d).multiplyScalar(ht).add(o);
        return true;
      }
    }
    return false;
  }

  // -- input ----------------------------------------------------------------

  private readInput(dt: number, ctx: GameContext): void {
    const camera = ctx.camera;
    const overUI = isPointerOverUI();
    const tool = ctx.state.tool.kind;

    this.basis();

    // --- orbit: RMB or MMB drag ------------------------------------------
    const delta = pointerDelta();
    const orbiting = pointerDown(2) || pointerDown(1);
    if (orbiting && (delta.x !== 0 || delta.y !== 0)) {
      this.goalYaw -= delta.x * ORBIT_YAW_SPEED;
      this.pitchBias = clamp(
        this.pitchBias + delta.y * ORBIT_PITCH_SPEED,
        PITCH_BIAS_MIN,
        PITCH_BIAS_MAX,
      );
      this.userOrbited = true;
      this.endIntro();
      this.cancelFlight();
    }

    // --- pan: LMB drag on empty ground ------------------------------------
    // Only in inspect mode; while a build tool is armed, LMB belongs to the
    // build controller (drag-painting paths and the like).
    if (pointerDown(0) && !overUI && tool === 'inspect' && (delta.x !== 0 || delta.y !== 0)) {
      const wpp = this.worldPerPixel(camera);
      this.panBy(-delta.x * wpp, delta.y * wpp);
      this.endIntro();
      this.cancelFlight();
    }

    // --- touch: one finger pans, two fingers pinch-zoom and twist ---------
    const g = gesture();
    if (g.touches === 1 && (g.panX !== 0 || g.panY !== 0) && !overUI) {
      const wpp = this.worldPerPixel(camera);
      this.panBy(-g.panX * wpp, g.panY * wpp);
      this.endIntro();
      this.cancelFlight();
    }
    if (g.touches >= 2) {
      if (g.pinch !== 0) {
        this.goalDistance = clamp(this.goalDistance * Math.exp(-g.pinch), MIN_DIST, MAX_DIST);
        this.endIntro();
        this.flight = null;
      }
      if (g.twist !== 0) {
        this.goalYaw += g.twist;
        this.userOrbited = true;
        this.endIntro();
        this.flight = null;
      }
    }

    // --- wheel: exponential zoom toward the ground point under the cursor --
    const wheel = wheelDelta();
    if (wheel !== 0 && !overUI) {
      this.endIntro();
      this.cancelFlight();
      const before = this.goalDistance;
      const after = clamp(before * Math.exp(wheel * ZOOM_STEP), MIN_DIST, MAX_DIST);
      this.goalDistance = after;

      if (after < before && isPointerInside() && this.raycastGround(camera, this.vHit)) {
        // Keep the sampled ground point pinned under the cursor: pull the
        // target toward it by exactly the fraction the distance shrank.
        const k = 1 - after / before;
        this.goalTarget.x += (this.vHit.x - this.goalTarget.x) * k;
        this.goalTarget.z += (this.vHit.z - this.goalTarget.z) * k;
        // Coming down also settles the look-at point back onto the ground.
        this.goalHeightOffset *= after / before;
      }
      this.clampTarget();
    }

    // --- keyboard pan ------------------------------------------------------
    let kx = 0;
    let kz = 0;
    if (keyHeld('KeyW') || keyHeld('ArrowUp')) kz += 1;
    if (keyHeld('KeyS') || keyHeld('ArrowDown')) kz -= 1;
    if (keyHeld('KeyD') || keyHeld('ArrowRight')) kx += 1;
    if (keyHeld('KeyA') || keyHeld('ArrowLeft')) kx -= 1;
    if (kx !== 0 || kz !== 0) {
      const inv = 1 / Math.hypot(kx, kz);
      const rate = this.distance * KEY_PAN_RATE * dt;
      this.panBy(kx * inv * rate, kz * inv * rate);
      this.endIntro();
      this.cancelFlight();
    }

    // --- keyboard rotate ---------------------------------------------------
    let kr = 0;
    if (keyHeld('KeyQ')) kr += 1;
    if (keyHeld('KeyE')) kr -= 1;
    if (kr !== 0) {
      this.goalYaw += kr * KEY_ROTATE_SPEED * dt;
      this.userOrbited = true;
      this.endIntro();
      this.cancelFlight();
    }

    // --- edge scroll -------------------------------------------------------
    if (
      isPointerInside() &&
      !overUI &&
      !pointerDown(0) &&
      typeof document !== 'undefined' &&
      document.hasFocus()
    ) {
      const p = pointerPixels();
      const w = window.innerWidth;
      const h = window.innerHeight;
      let ex = 0;
      let ez = 0;
      if (p.x >= 0 && p.x <= EDGE_BAND) ex -= 1;
      else if (p.x >= w - EDGE_BAND - 1 && p.x < w) ex += 1;
      if (p.y >= 0 && p.y <= EDGE_BAND) ez += 1;
      else if (p.y >= h - EDGE_BAND - 1 && p.y < h) ez -= 1;
      if (ex !== 0 || ez !== 0) {
        const rate = this.distance * EDGE_PAN_RATE * dt;
        this.panBy(ex * rate, ez * rate);
        this.endIntro();
        this.flight = null;
      }
    }
  }

  /** Rebuild the ground-plane basis from the current yaw. */
  private basis(): void {
    const s = Math.sin(this.yaw);
    const c = Math.cos(this.yaw);
    this.vForward.set(-s, 0, -c);
    this.vRight.set(c, 0, -s);
  }

  /** Move the target in camera-relative ground space. */
  private panBy(right: number, forward: number): void {
    this.goalTarget.x += this.vRight.x * right + this.vForward.x * forward;
    this.goalTarget.z += this.vRight.z * right + this.vForward.z * forward;
    this.clampTarget();
  }

  private clampTarget(): void {
    this.goalTarget.x = clamp(this.goalTarget.x, -BOUND_X, BOUND_X);
    this.goalTarget.z = clamp(this.goalTarget.z, -BOUND_Z, BOUND_Z);
    this.goalHeightOffset = clamp(this.goalHeightOffset, 0, 120);
  }

  /** World metres covered by one screen pixel at the target plane. */
  private worldPerPixel(camera: THREE.PerspectiveCamera): number {
    const h = window.innerHeight || 900;
    return (2 * this.distance * Math.tan((camera.fov * DEG) / 2)) / h;
  }

  // -- scripted stepping ----------------------------------------------------

  private stepIntro(dt: number, ctx: GameContext): void {
    // Wall-clock, not accumulated dt: a machine that stutters should skip
    // through the sweep, never sit in a stalled one.
    const t = clamp((now() - this.introStartMs) / (INTRO_TIME * 1000), 0, 1);
    // Slow-in, slow-out over the whole sweep: a linear orbit reads mechanical.
    const e = easeInOut(t);

    this.yaw = INTRO_START_YAW + (HERO_YAW - INTRO_START_YAW) * e;
    this.distance = 236 + (155 - 236) * e;
    this.pitch = clamp(autoPitch(this.distance) + 7 * DEG * (1 - e), MIN_PITCH, MAX_PITCH);
    this.target.x = damp(this.target.x, this.goalTarget.x, K_TARGET, dt);
    this.target.z = damp(this.target.z, this.goalTarget.z, K_TARGET, dt);
    this.target.y = damp(
      this.target.y,
      terrainHeightAt(this.target.x, this.target.z) + this.heightOffset,
      K_GROUND,
      dt,
    );

    this.goalYaw = this.yaw;
    this.goalDistance = this.distance;

    if (t >= 1) {
      this.introRunning = false;
      ctx.state.introDone = true;
    }
  }

  private stepFlight(f: Flight): void {
    const t = clamp((now() - f.startMs) / (f.dur * 1000), 0, 1);
    const e = easeInOut(t);

    this.target.lerpVectors(f.fromTarget, f.toTarget, e);
    this.distance = f.fromDist + (f.toDist - f.fromDist) * e;
    this.yaw = f.fromYaw + f.yawDelta * e;
    this.pitch = f.fromPitch + (f.toPitch - f.fromPitch) * e;
    this.heightOffset = f.fromHeight + (f.toHeight - f.fromHeight) * e;

    if (t >= 1) {
      // Land exactly on the goal so the follow-up damping has nothing to do.
      this.target.copy(f.toTarget);
      this.distance = f.toDist;
      this.yaw = f.fromYaw + f.yawDelta;
      this.goalYaw = this.yaw;
      this.pitch = f.toPitch;
      this.heightOffset = f.toHeight;
      this.goalHeightOffset = f.toHeight;
      this.flight = null;
    }
  }

  // -- per-frame ------------------------------------------------------------

  update(dt: number, ctx: GameContext): void {
    // Guard against a first-frame or tab-restore dt spike destabilising damping.
    const step = clamp(dt, 0, 1 / 12);

    // Always read input, even mid-intro or mid-flight: touching the controls
    // must take the camera back instantly rather than queueing behind a script.
    this.readInput(step, ctx);

    if (this.introRunning) {
      this.stepIntro(step, ctx);
    } else if (this.flight) {
      this.stepFlight(this.flight);
    } else {
      const goalPitch = clamp(
        autoPitch(this.goalDistance) + this.pitchBias,
        MIN_PITCH,
        MAX_PITCH,
      );

      this.target.x = damp(this.target.x, this.goalTarget.x, K_TARGET, step);
      this.target.z = damp(this.target.z, this.goalTarget.z, K_TARGET, step);
      this.heightOffset = damp(this.heightOffset, this.goalHeightOffset, K_GROUND, step);
      // The target rides the terrain rather than snapping to it, so cresting a
      // ridge is a swell, not a jolt.
      const groundY = terrainHeightAt(this.target.x, this.target.z) + this.heightOffset;
      this.target.y = damp(this.target.y, groundY, K_GROUND, step);
      this.goalTarget.y = groundY;

      this.distance = damp(this.distance, this.goalDistance, K_DIST, step);
      this.yaw += angleDelta(this.goalYaw, this.yaw) * (1 - Math.exp(-K_YAW * step));
      this.pitch = damp(this.pitch, goalPitch, K_PITCH, step);
    }

    this.pitch = clamp(this.pitch, MIN_PITCH, MAX_PITCH);
    this.distance = clamp(this.distance, MIN_DIST, MAX_DIST);
    this.applyToCamera(ctx, false);
  }

  private applyToCamera(ctx: GameContext, force: boolean): void {
    const camera = ctx.camera;
    const cp = Math.cos(this.pitch);
    const sp = Math.sin(this.pitch);
    this.vOffset.set(Math.sin(this.yaw) * cp, sp, Math.cos(this.yaw) * cp);
    this.vCam.copy(this.target).addScaledVector(this.vOffset, this.distance);

    // Never let the eye sink into a crystal shelf or a crater wall.
    const floor = terrainHeightAt(this.vCam.x, this.vCam.z) + GROUND_CLEARANCE;
    if (this.vCam.y < floor) this.vCam.y = floor;

    camera.position.copy(this.vCam);
    camera.up.set(0, 1, 0);
    camera.lookAt(this.target);
    camera.updateMatrixWorld();

    // Near/far follow the zoom so depth precision stays where the detail is.
    // The far plane must always contain the 3800 m sky dome.
    const near = clamp(this.distance * 0.02, 0.3, 3);
    const far = Math.max(6000, this.distance * 20);
    const aspect = camera.aspect;
    if (
      force ||
      Math.abs(near - this.lastNear) > 1e-3 ||
      Math.abs(far - this.lastFar) > 1 ||
      Math.abs(aspect - this.lastAspect) > 1e-4
    ) {
      camera.near = near;
      camera.far = far;
      camera.updateProjectionMatrix();
      this.lastNear = near;
      this.lastFar = far;
      this.lastAspect = aspect;
    }
  }

  dispose(): void {
    this.offFocus?.();
    this.offFocus = null;
    this.flight = null;
  }
}
