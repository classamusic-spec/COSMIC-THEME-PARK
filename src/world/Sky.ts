/**
 * Cosmic Theme Park — Luna Prime sky.
 *
 * The sky is the single largest image-maker in the game, and on an airless moon
 * it is also the *only* source of ambient light, so this system owns two jobs:
 *
 *   1. draw the sky — gradient, nebula, 7.2k stars, the gas giant with its ring
 *      system and moons, and aurora curtains;
 *   2. publish a PMREM environment map built from that same sky, which is what
 *      gives every shadowed surface in the park its cold violet fill.
 *
 * Cost at runtime is two draw calls (dome + stars), three when the weather
 * system asks for aurora. The expensive part — nine fBm evaluations per pixel
 * of twice-domain-warped nebula — is baked once into a 512^2 cube render
 * target, one face per frame across the first six frames, so no single frame
 * ever stalls. 512 is ~5.7 px/degree and the field is smooth at every octave
 * it carries, so nothing bands at that resolution; the dome then costs a single
 * `textureCube`.
 *
 * Draw order: the dome and the stars are depth-test-off, depth-write-off and
 * carry a large negative `renderOrder`, so they are laid down before any opaque
 * geometry and are never touched by fog. The aurora is genuine transparent
 * geometry standing 1 km out, so it *is* depth-tested and the horizon occludes
 * its feet correctly.
 */
import * as THREE from 'three';

import { setEnvironment } from '@/assets/Materials';
import { Rng } from '@/core/rng';
import type { GameContext, System } from '@/core/system';

import {
  AURORA_FRAG,
  AURORA_VERT,
  NEBULA_BAKE_FRAG,
  NEBULA_BAKE_VERT,
  SKY_FRAG,
  SKY_VERT,
  STAR_FRAG,
  STAR_VERT,
} from './SkyShaders';

// ---------------------------------------------------------------------------
// Sun — the contract shared with the lighting system
// ---------------------------------------------------------------------------

/**
 * Fixed compass bearing of the sun's arc.
 *
 * This is a *composition* constant, not an astronomical one, and it is the
 * single number that decides whether the park has visible cast shadows.
 *
 * At the old 0.35pi the sun's afternoon/golden bearing was 243 degrees against
 * a canonical camera heading of 44 degrees (`HERO_YAW` in @/engine/CameraRig) —
 * i.e. the key sat almost directly *behind* the viewer, so every shadow in the
 * park lay along the view axis and hid behind its own caster. Three independent
 * reviewers reported "a 40 m ferris wheel casts nothing at noon" while the
 * shadow map was in fact rendering it.
 *
 * 0.72pi puts the golden-hour bearing at 310 degrees, 94 degrees off the camera
 * heading: the key now rakes across the frame and long shadows lay left-to-
 * right instead of pointing at the lens. The gas giant (bearing 66 degrees,
 * below) stays 116 degrees from the golden-hour sun, so it reads ~72% lit with
 * its terminator on show rather than as a flat full disc.
 */
const SUN_AZIMUTH = Math.PI * 0.72;

/**
 * Unit vector pointing at the sun for a given `state.clock.dayFraction`.
 *
 * This is the canonical definition: the lighting system's key light, the gas
 * giant's terminator and the ring shadow all derive from this one function, so
 * they can never disagree.
 */
export function sunDirection(dayFraction: number): THREE.Vector3 {
  const t = dayFraction;
  const theta = (t - 0.25) * Math.PI * 2; // 0.25 = sunrise
  const elevation = Math.sin(theta); // -1..1
  const azimuth = SUN_AZIMUTH;
  return new THREE.Vector3(
    Math.cos(azimuth) * Math.cos(theta),
    elevation,
    Math.sin(azimuth) * Math.cos(theta),
  ).normalize();
}

/** 0 when the sun is safely below the horizon, 1 when it is clear of it. */
export function sunAboveHorizon(dayFraction: number): number {
  const elevation = Math.sin((dayFraction - 0.25) * Math.PI * 2);
  return THREE.MathUtils.smoothstep(elevation, -0.10, 0.20);
}

// ---------------------------------------------------------------------------
// Fixed celestial geometry
// ---------------------------------------------------------------------------

const DEG = Math.PI / 180;

/**
 * Gas giant sits low on one horizon, 28 degrees across.
 *
 * The bearing is chosen deliberately: the sun's daytime arc runs along bearing
 * 63/243, so a planet at 66 rises new beside the dawn sun and is very nearly
 * *opposite* the setting sun — near-full and warmly lit at golden hour (0.72),
 * the marketing shot. Its phase is driven entirely by `planetSunDirection()`,
 * which is `sunDirection()` itself whenever the star is above the horizon, so
 * the terminator can never disagree with the key light in any frame that has
 * one.
 */
const PLANET_BEARING = 66 * DEG;
const PLANET_ELEVATION = 15 * DEG;
const PLANET_ANGULAR_RADIUS = 14 * DEG;

/** Cached; `planetDirection()` hands out copies so callers cannot mutate it. */
const PLANET_DIR = bearingElevation(PLANET_BEARING, PLANET_ELEVATION);

/**
 * Unit vector pointing at the gas giant, in world space.
 *
 * Part of the same shared contract as `sunDirection()`: the lighting rig's
 * "gas-giant shine" fill has to arrive from wherever this file actually draws
 * the planet, so it reads the bearing from here rather than keeping a second
 * copy of it.
 */
export function planetDirection(): THREE.Vector3 {
  return PLANET_DIR.clone();
}

/** Rotation axis, tilted just enough that the rings read near edge-on (~11 deg). */
const PLANET_AXIS = new THREE.Vector3(0.16, 0.955, -0.25).normalize();

// --- the night-time illumination basis -------------------------------------

/** Unit vector inside the ring plane, perpendicular to the planet direction. */
const RING_PERP = new THREE.Vector3().crossVectors(PLANET_AXIS, PLANET_DIR).normalize();

/** The ring-plane normal, orthogonalised against the planet direction. */
const RING_UP = PLANET_AXIS.clone()
  .addScaledVector(PLANET_DIR, -PLANET_AXIS.dot(PLANET_DIR))
  .normalize();

/**
 * How far out of the ring plane the night-time star sits.
 *
 * 20 degrees, and it is worth being precise about why. The planet's shadow is a
 * cylinder one planet radius across; where it crosses the ring plane it reaches
 * `1 / sin(tilt)` planet radii anti-sunward. The rings run 1.24 to 1.95 radii,
 * so 30 degrees only just reaches the outer edge and the shadow fades out over
 * most of the ring width, while below ~14 degrees the reciprocal shadow — the
 * rings' own, falling on the cloud tops — collapses into a razor line at the
 * equator. 20 gives a reach of 2.9 radii, which is a solidly dark wedge bitten
 * out of the whole ring width, and still lays the ringlets in a broad band
 * across the planet's winter hemisphere. It also matches the inclination the
 * true star happens to have at golden hour (19 degrees), so the night look and
 * the hero look are lit the same way.
 */
const NIGHT_TILT = 20 * DEG;

const scratchFold = new THREE.Vector3();
const scratchPerp = new THREE.Vector3();

/**
 * Direction of the star *as it lights the gas giant, its rings and its moons*.
 *
 * While the star is above the local horizon this is exactly `sunDirection()`,
 * so the planet's terminator and the key light can never disagree in any frame
 * where a sunlit surface exists to compare them against. Once the star sets,
 * `w` ramps 0 -> 1 over the first 14 degrees of depression and two things
 * happen, neither of which can ever apply in daylight:
 *
 *  1. **Phase.** The star's vertical component folds back over the horizon and
 *     leans 18% of the way toward the planet. That is a deliberate, contained
 *     departure from rigid two-body geometry: on a tidally-locked moon with the
 *     planet nailed to one bearing the phase is completely determined, and it
 *     determines the *opposite* of what the art bible asks for — full at local
 *     midnight, new at local noon. The bible wants "deep night: gas giant is a
 *     thin lit crescent" and it wants golden hour to be the marketing shot. The
 *     fold buys both, at the only moment when nothing in the frame can
 *     contradict it, because the star is below the horizon and no surface in
 *     the park carries a sun highlight to compare the terminator against.
 *  2. **Inclination.** That phase angle is then re-seated onto a cone around
 *     the planet direction so the light arrives `NIGHT_TILT` out of the ring
 *     plane rather than down the ring axis. The phase — the thing the eye
 *     reads — is preserved exactly, because the rebuilt vector keeps the same
 *     dot product with the planet direction; what changes is that the ring
 *     system is now lit near edge-on and therefore actually casts and receives
 *     shadow instead of sitting in flat face-on light.
 *
 * The resulting cycle, all of it continuous:
 *
 *   0.02 crescent (~22% lit) — 0.10 thin crescent (7%) — 0.18-0.35 new, a dark
 *   disc under backlit rings — 0.45 crescent (22%) — 0.72 near-full (94%, the
 *   marketing shot) — 0.86 gibbous (69%, terminator on show) — 0.95 half.
 *
 * `out` is written in place so this can be called every frame without
 * allocating.
 */
export function planetSunDirection(
  dayFraction: number,
  out: THREE.Vector3 = new THREE.Vector3(),
): THREE.Vector3 {
  const s = sunDirection(dayFraction);
  // 0 while the star is up, 1 once it is well below the horizon.
  const w = THREE.MathUtils.smoothstep(-s.y, 0.0, 0.25);
  if (w <= 0) return out.copy(s);

  // --- 1. phase --------------------------------------------------------
  const lean = 0.18 * w;
  scratchFold
    .set(s.x, s.y * (1 - 2 * w), s.z)
    .normalize()
    .multiplyScalar(1 - lean)
    .addScaledVector(PLANET_DIR, lean)
    .normalize();
  const cosPhase = THREE.MathUtils.clamp(scratchFold.dot(PLANET_DIR), -1, 1);

  // --- 2. inclination --------------------------------------------------
  // Both signs are taken from the true star and ramped rather than switched,
  // so nothing pops as they cross zero; and at the crossings the phase is at
  // new or full anyway, where the perpendicular term is scaled to nothing.
  const side = THREE.MathUtils.clamp(scratchFold.dot(RING_PERP) / 0.2, -1, 1);
  const up = THREE.MathUtils.clamp(scratchFold.dot(RING_UP) / 0.3, -1, 1);
  scratchPerp
    .copy(RING_PERP)
    .multiplyScalar(side * Math.cos(NIGHT_TILT))
    .addScaledVector(RING_UP, up * Math.sin(NIGHT_TILT));
  if (scratchPerp.lengthSq() < 1e-8) scratchPerp.copy(RING_PERP);
  scratchPerp.normalize();

  out
    .copy(PLANET_DIR)
    .multiplyScalar(cosPhase)
    .addScaledVector(scratchPerp, Math.sqrt(Math.max(0, 1 - cosPhase * cosPhase)))
    .normalize();

  // Ramp the whole construction in behind the true star, so sunset is smooth.
  return out.multiplyScalar(w).addScaledVector(scratchFold, 1 - w).normalize();
}

/** In-game seconds per full rotation / orbit. A park day is 600 s. */
const PLANET_SPIN_PERIOD = 2400;
const MOON_A_PERIOD = 780;
const MOON_B_PERIOD = 1900;

/** Moon orbital radii, in planet radii (the rings end at 1.95). */
const MOON_A_ORBIT = 2.18;
const MOON_B_ORBIT = 2.95;
const MOON_A_ANG = 0.9 * DEG;
const MOON_B_ANG = 0.65 * DEG;

const DOME_RADIUS = 3800;
const STAR_RADIUS = 3400;
const STAR_COUNT = 7200;

// ---------------------------------------------------------------------------
// Palette (art bible, sRGB hex — THREE.Color converts these to linear working
// space on construction, which is the space every shader here expects)
// ---------------------------------------------------------------------------

const COL = {
  zenith: 0x05060f,
  horizonNight: 0x141033,
  horizonDay: 0x3b2d63,
  ground: 0x2a2340,
  sun: 0xfff4e0,
  nebulaA: 0x7b2ff7,
  nebulaB: 0x00d4ff,
  nebulaC: 0xff5f6d,
  bandMid: 0xe8a15c,
  bandDark: 0xb06840,
  bandLight: 0xf2d6b3,
  storm: 0xc2553a,
  ring: 0xf0e2c8,
  auroraLow: 0x33ffd8,
  auroraHigh: 0xff4fd8,
} as const;

/** Star temperature ramp: blue-white through solar white to orange dwarf. */
const STAR_TINTS: readonly [number, number][] = [
  [0x9db4ff, 0.06],
  [0xc3d2ff, 0.12],
  [0xf4f6ff, 0.22],
  [0xfff4e8, 0.28],
  [0xffe0b0, 0.18],
  [0xffc182, 0.10],
  [0xff9d5c, 0.04],
];

/** Pole of the "milky" band the star field clusters along. */
const GALACTIC_POLE = new THREE.Vector3(0.28, 0.62, -0.73).normalize();

function bearingElevation(bearing: number, elevation: number): THREE.Vector3 {
  return new THREE.Vector3(
    Math.cos(elevation) * Math.cos(bearing),
    Math.sin(elevation),
    Math.cos(elevation) * Math.sin(bearing),
  ).normalize();
}

// ---------------------------------------------------------------------------

type Uniforms = Record<string, THREE.IUniform>;

export class SkySystem implements System {
  readonly name = 'sky';

  private dome!: THREE.Mesh;
  private domeGeom!: THREE.SphereGeometry;
  private domeMat!: THREE.ShaderMaterial;
  private domeUniforms!: Uniforms;

  private stars!: THREE.Points;
  private starGeom!: THREE.BufferGeometry;
  private starMat!: THREE.ShaderMaterial;

  private aurora!: THREE.Mesh;
  private auroraGeom!: THREE.BufferGeometry;
  private auroraMat!: THREE.ShaderMaterial;

  // --- nebula bake ---------------------------------------------------------
  private cubeRT!: THREE.WebGLCubeRenderTarget;
  private bakeScene!: THREE.Scene;
  private bakeGeom!: THREE.BoxGeometry;
  private bakeMat!: THREE.ShaderMaterial;
  private faceCams: THREE.PerspectiveCamera[] = [];
  private bakeFace = 0;

  // --- environment ---------------------------------------------------------
  private pmrem: THREE.PMREMGenerator | null = null;
  private envScene!: THREE.Scene;
  private envMesh!: THREE.Mesh;
  private envRT: THREE.WebGLRenderTarget | null = null;
  private envDay = -1;
  private envAt = -1e9;

  // --- scratch (never allocate per frame) ----------------------------------
  private readonly planetDir = planetDirection();
  private readonly ringE1 = new THREE.Vector3();
  private readonly ringE2 = new THREE.Vector3();
  private readonly tmpSun = new THREE.Vector3();
  private readonly tmpOffset = new THREE.Vector3();
  private readonly tmpMoon = new THREE.Vector3();

  // -------------------------------------------------------------------------

  init(ctx: GameContext): void {
    this.ringE1.crossVectors(PLANET_AXIS, this.planetDir).normalize();
    this.ringE2.crossVectors(PLANET_AXIS, this.ringE1).normalize();

    this.buildNebulaBake();
    this.buildDome(ctx);
    this.buildStars(ctx);
    this.buildAurora(ctx);

    // Env scene reuses the dome material verbatim: the dome shader works purely
    // from object-space direction, so a second instance at the origin renders
    // exactly the sky the player sees.
    this.envScene = new THREE.Scene();
    this.envMesh = new THREE.Mesh(this.domeGeom, this.domeMat);
    this.envMesh.scale.setScalar(500);
    this.envMesh.frustumCulled = false;
    this.envScene.add(this.envMesh);

    this.pmrem = new THREE.PMREMGenerator(ctx.renderer);

    this.syncUniforms(ctx);
  }

  // --- construction --------------------------------------------------------

  private buildNebulaBake(): void {
    // 512 per face is ~5.7 px/degree. The nebula is a soft field, so that is
    // plenty once the dome adds the sun, planet and stars at full resolution.
    this.cubeRT = new THREE.WebGLCubeRenderTarget(512, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      generateMipmaps: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
    });
    this.cubeRT.texture.name = 'sky.nebula';

    this.bakeGeom = new THREE.BoxGeometry(2, 2, 2);
    this.bakeMat = new THREE.ShaderMaterial({
      vertexShader: NEBULA_BAKE_VERT,
      fragmentShader: NEBULA_BAKE_FRAG,
      uniforms: {
        uNebA: { value: new THREE.Color(COL.nebulaA) },
        uNebB: { value: new THREE.Color(COL.nebulaB) },
        uNebC: { value: new THREE.Color(COL.nebulaC) },
      },
      side: THREE.BackSide,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      fog: false,
    });

    this.bakeScene = new THREE.Scene();
    const bakeMesh = new THREE.Mesh(this.bakeGeom, this.bakeMat);
    bakeMesh.frustumCulled = false;
    this.bakeScene.add(bakeMesh);

    // Face orientations copied from THREE.CubeCamera (WebGL coordinate system);
    // the negative fov is not a typo — it flips the projection so the six faces
    // assemble the right way round.
    const faces: [THREE.Vector3, THREE.Vector3][] = [
      [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0)],
      [new THREE.Vector3(-1, 0, 0), new THREE.Vector3(0, 1, 0)],
      [new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, -1)],
      [new THREE.Vector3(0, -1, 0), new THREE.Vector3(0, 0, 1)],
      [new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 1, 0)],
      [new THREE.Vector3(0, 0, -1), new THREE.Vector3(0, 1, 0)],
    ];
    for (const [look, up] of faces) {
      const cam = new THREE.PerspectiveCamera(-90, 1, 0.1, 10);
      cam.up.copy(up);
      cam.lookAt(look);
      cam.updateMatrixWorld(true);
      this.faceCams.push(cam);
    }
  }

  private buildDome(ctx: GameContext): void {
    this.domeUniforms = {
      uNebula: { value: this.cubeRT.texture },
      uNebulaGain: { value: 1 },
      uZenith: { value: new THREE.Color(COL.zenith) },
      uHorizonNight: { value: new THREE.Color(COL.horizonNight) },
      uHorizonDay: { value: new THREE.Color(COL.horizonDay) },
      uGround: { value: new THREE.Color(COL.ground).multiplyScalar(0.7) },
      uSunDir: { value: new THREE.Vector3(0, 1, 0) },
      uSunColor: { value: new THREE.Color(COL.sun) },
      uSunUp: { value: 1 },
      uPlanetSun: { value: new THREE.Vector3(0, 1, 0) },
      uPlanetDir: { value: this.planetDir.clone() },
      uPlanetAxis: { value: PLANET_AXIS.clone() },
      uPlanetE1: { value: this.ringE1.clone() },
      uPlanetE2: { value: this.ringE2.clone() },
      uPlanetR: { value: Math.tan(PLANET_ANGULAR_RADIUS) },
      uPlanetAng: { value: PLANET_ANGULAR_RADIUS },
      uPlanetSpin: { value: 0 },
      uBandMid: { value: new THREE.Color(COL.bandMid) },
      uBandDark: { value: new THREE.Color(COL.bandDark) },
      uBandLight: { value: new THREE.Color(COL.bandLight) },
      uStorm: { value: new THREE.Color(COL.storm) },
      uRingColor: { value: new THREE.Color(COL.ring) },
      uMoonA: { value: new THREE.Vector4(0, 1, 0, Math.tan(MOON_A_ANG)) },
      uMoonB: { value: new THREE.Vector4(0, 1, 0, Math.tan(MOON_B_ANG)) },
      uMoonBehind: { value: new THREE.Vector2(0, 0) },
    };

    this.domeMat = new THREE.ShaderMaterial({
      vertexShader: SKY_VERT,
      fragmentShader: SKY_FRAG,
      uniforms: this.domeUniforms,
      side: THREE.BackSide,
      depthTest: false,
      depthWrite: false,
      fog: false,
    });

    // 64x40 segments: the direction field is exact at every vertex, so this is
    // far finer than the sun disc (0.5 deg) needs and still 5k triangles.
    this.domeGeom = new THREE.SphereGeometry(1, 64, 40);
    this.dome = new THREE.Mesh(this.domeGeom, this.domeMat);
    this.dome.name = 'sky.dome';
    this.dome.scale.setScalar(DOME_RADIUS);
    this.dome.frustumCulled = false;
    this.dome.renderOrder = -1000;
    this.dome.matrixAutoUpdate = true;
    ctx.scene.add(this.dome);
  }

  private buildStars(ctx: GameContext): void {
    const rng = new Rng(0x5741a5);
    const pos = new Float32Array(STAR_COUNT * 3);
    const tint = new Float32Array(STAR_COUNT * 3);
    const mag = new Float32Array(STAR_COUNT);
    const twinkle = new Float32Array(STAR_COUNT);
    const phase = new Float32Array(STAR_COUNT);

    // Basis for the galactic band.
    const e1 = new THREE.Vector3(1, 0, 0).cross(GALACTIC_POLE).normalize();
    const e2 = new THREE.Vector3().crossVectors(GALACTIC_POLE, e1).normalize();
    const dir = new THREE.Vector3();
    const c = new THREE.Color();

    let tintTotal = 0;
    for (const [, w] of STAR_TINTS) tintTotal += w;

    for (let i = 0; i < STAR_COUNT; i++) {
      // 38 % of stars crowd a great-circle band; the rest are uniform.
      if (rng.next() < 0.38) {
        const phi = rng.range(0, Math.PI * 2);
        const off = rng.gauss() * 0.17;
        dir.copy(e1).multiplyScalar(Math.cos(phi) * Math.cos(off));
        dir.addScaledVector(e2, Math.sin(phi) * Math.cos(off));
        dir.addScaledVector(GALACTIC_POLE, Math.sin(off));
        dir.normalize();
      } else {
        const u = rng.range(-1, 1);
        const th = rng.range(0, Math.PI * 2);
        const s = Math.sqrt(Math.max(0, 1 - u * u));
        dir.set(s * Math.cos(th), u, s * Math.sin(th));
      }
      pos[i * 3] = dir.x * STAR_RADIUS;
      pos[i * 3 + 1] = dir.y * STAR_RADIUS;
      pos[i * 3 + 2] = dir.z * STAR_RADIUS;

      // Magnitude: cubed uniform gives the real thing — thousands of faint
      // pinpricks and a couple of dozen that actually read as bright.
      mag[i] = Math.pow(rng.next(), 3.0);

      // Temperature tint by weighted pick.
      let r = rng.next() * tintTotal;
      let hex = STAR_TINTS[3][0];
      for (const [h, w] of STAR_TINTS) {
        r -= w;
        if (r <= 0) {
          hex = h;
          break;
        }
      }
      c.setHex(hex, THREE.SRGBColorSpace);
      tint[i * 3] = c.r;
      tint[i * 3 + 1] = c.g;
      tint[i * 3 + 2] = c.b;

      twinkle[i] = rng.range(0.6, 3.1);
      phase[i] = rng.range(0, Math.PI * 2);
    }

    this.starGeom = new THREE.BufferGeometry();
    this.starGeom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.starGeom.setAttribute('aTint', new THREE.BufferAttribute(tint, 3));
    this.starGeom.setAttribute('aMag', new THREE.BufferAttribute(mag, 1));
    this.starGeom.setAttribute('aTwinkle', new THREE.BufferAttribute(twinkle, 1));
    this.starGeom.setAttribute('aPhase', new THREE.BufferAttribute(phase, 1));
    this.starGeom.boundingSphere = new THREE.Sphere(new THREE.Vector3(), STAR_RADIUS * 1.05);

    this.starMat = new THREE.ShaderMaterial({
      vertexShader: STAR_VERT,
      fragmentShader: STAR_FRAG,
      uniforms: {
        uTime: { value: 0 },
        uPixelRatio: { value: ctx.renderer.getPixelRatio() },
        uDim: { value: 1 },
      },
      // Opaque queue (transparent would push it behind the terrain), additive
      // blend, no depth interaction — it draws right after the dome.
      transparent: false,
      blending: THREE.AdditiveBlending,
      depthTest: false,
      depthWrite: false,
      fog: false,
    });

    this.stars = new THREE.Points(this.starGeom, this.starMat);
    this.stars.name = 'sky.stars';
    this.stars.frustumCulled = false;
    this.stars.renderOrder = -999;
    ctx.scene.add(this.stars);
  }

  private buildAurora(ctx: GameContext): void {
    const CURTAINS = 5;
    const SEG = 60;
    const rng = new Rng(0xa17b0a);

    const vertexCount = CURTAINS * (SEG + 1) * 2;
    const pos = new Float32Array(vertexCount * 3);
    const param = new Float32Array(vertexCount * 2);
    const seed = new Float32Array(vertexCount);
    const index: number[] = [];

    let v = 0;
    let base = 0;
    for (let cIdx = 0; cIdx < CURTAINS; cIdx++) {
      const bearing = rng.range(0, Math.PI * 2);
      const half = rng.range(0.45, 0.9);
      const radius = rng.range(820, 1450);
      const y0 = rng.range(25, 90);
      const height = rng.range(330, 640);
      const s = rng.next();

      for (let i = 0; i <= SEG; i++) {
        const u = i / SEG;
        const ang = bearing + (u - 0.5) * 2 * half;
        const rr = radius + Math.sin(u * 6.2 + s * 9) * 70;
        const x = Math.cos(ang) * rr;
        const z = Math.sin(ang) * rr;
        const h = height * (0.72 + 0.4 * Math.sin(u * 3.4 + s * 5));
        // The foot of a curtain undulates; a dead-flat baseline reads as a
        // neon strip light stuck to the horizon.
        const yb = y0 + Math.sin(u * 5.1 + s * 13) * 34 + Math.sin(u * 13.7 - s * 6) * 15;
        pos[v * 3] = x; pos[v * 3 + 1] = yb; pos[v * 3 + 2] = z;
        param[v * 2] = u; param[v * 2 + 1] = 0;
        seed[v] = s;
        v++;
        pos[v * 3] = x; pos[v * 3 + 1] = yb + h; pos[v * 3 + 2] = z;
        param[v * 2] = u; param[v * 2 + 1] = 1;
        seed[v] = s;
        v++;
      }
      for (let i = 0; i < SEG; i++) {
        const a = base + i * 2;
        index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
      base += (SEG + 1) * 2;
    }

    this.auroraGeom = new THREE.BufferGeometry();
    this.auroraGeom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.auroraGeom.setAttribute('aParam', new THREE.BufferAttribute(param, 2));
    this.auroraGeom.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
    this.auroraGeom.setIndex(index);
    this.auroraGeom.computeBoundingSphere();

    this.auroraMat = new THREE.ShaderMaterial({
      vertexShader: AURORA_VERT,
      fragmentShader: AURORA_FRAG,
      uniforms: {
        uTime: { value: 0 },
        uIntensity: { value: 0 },
        uLow: { value: new THREE.Color(COL.auroraLow) },
        uHigh: { value: new THREE.Color(COL.auroraHigh) },
      },
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      fog: false,
    });

    this.aurora = new THREE.Mesh(this.auroraGeom, this.auroraMat);
    this.aurora.name = 'sky.aurora';
    this.aurora.visible = false;
    ctx.scene.add(this.aurora);
  }

  // --- per-frame -----------------------------------------------------------

  update(_dt: number, ctx: GameContext): void {
    this.syncUniforms(ctx);

    // The dome and stars are pinned to the camera so they never clip out of the
    // far plane, whatever the camera rig does.
    this.dome.position.copy(ctx.camera.position);
    this.stars.position.copy(ctx.camera.position);

    if (this.bakeFace < 6) {
      this.bakeNextFace(ctx);
      return; // never a bake and a PMREM in the same frame
    }
    this.refreshEnvironment(ctx);
  }

  private syncUniforms(ctx: GameContext): void {
    const st = ctx.state;
    const day = st.clock.dayFraction;
    const u = this.domeUniforms;

    const sun = this.tmpSun.copy(sunDirection(day));
    (u.uSunDir.value as THREE.Vector3).copy(sun);
    // The gas giant, its rings and its moons all light from this one vector,
    // so the terminator, the ring shadow and the moon phases can never
    // disagree with each other.
    planetSunDirection(day, u.uPlanetSun.value as THREE.Vector3);
    const above = sunAboveHorizon(day);
    u.uSunUp.value = above;
    // Airless moon: the nebula never switches off, it just loses contrast when
    // the sun is up. Same rule as the stars.
    u.uNebulaGain.value = THREE.MathUtils.lerp(1.0, 0.6, above);

    const elapsed = st.clock.elapsed;
    u.uPlanetSpin.value = (elapsed / PLANET_SPIN_PERIOD) * Math.PI * 2;

    this.updateMoon(u.uMoonA.value as THREE.Vector4, 0,
      elapsed / MOON_A_PERIOD * Math.PI * 2 + 0.6, MOON_A_ORBIT, Math.tan(MOON_A_ANG));
    this.updateMoon(u.uMoonB.value as THREE.Vector4, 1,
      elapsed / MOON_B_PERIOD * Math.PI * 2 + 3.9, MOON_B_ORBIT, Math.tan(MOON_B_ANG));

    // Stars dim toward day but never vanish — there is no atmosphere to wash
    // them out, and that is the strongest "we are on a moon" cue in the frame.
    const sm = this.starMat.uniforms;
    sm.uTime.value = ctx.timeUniform.value;
    sm.uDim.value = THREE.MathUtils.lerp(1.0, 0.55, above);
    sm.uPixelRatio.value = ctx.renderer.getPixelRatio();

    const weather = st.weather;
    const auroraOn = weather.kind === 'aurora' ? THREE.MathUtils.clamp(weather.intensity, 0, 1) : 0;
    this.aurora.visible = auroraOn > 0.004;
    if (this.aurora.visible) {
      const am = this.auroraMat.uniforms;
      am.uTime.value = ctx.timeUniform.value;
      // Curtains wash out under a high sun; they are a night-and-dusk effect.
      am.uIntensity.value = auroraOn * THREE.MathUtils.lerp(1.0, 0.18, above);
    }
  }

  /** Moons orbit inside the ring plane, so they cross the rings believably. */
  private updateMoon(
    out: THREE.Vector4,
    slot: number,
    phase: number,
    orbit: number,
    tanRadius: number,
  ): void {
    const rp = Math.tan(PLANET_ANGULAR_RADIUS);
    this.tmpOffset
      .copy(this.ringE1)
      .multiplyScalar(Math.cos(phase))
      .addScaledVector(this.ringE2, Math.sin(phase))
      .multiplyScalar(rp * orbit);
    this.tmpMoon.copy(this.planetDir).add(this.tmpOffset).normalize();
    out.set(this.tmpMoon.x, this.tmpMoon.y, this.tmpMoon.z, tanRadius);
    const behind = this.tmpOffset.dot(this.planetDir) > 0 ? 1 : 0;
    const flags = this.domeUniforms.uMoonBehind.value as THREE.Vector2;
    if (slot === 0) flags.x = behind;
    else flags.y = behind;
  }

  // --- nebula bake ---------------------------------------------------------

  private bakeNextFace(ctx: GameContext): void {
    const r = ctx.renderer;
    const prevTarget = r.getRenderTarget();
    const prevFace = r.getActiveCubeFace();
    const prevMip = r.getActiveMipmapLevel();
    const prevAutoClear = r.autoClear;

    r.autoClear = true;
    r.setRenderTarget(this.cubeRT, this.bakeFace);
    r.render(this.bakeScene, this.faceCams[this.bakeFace]);
    r.setRenderTarget(prevTarget, prevFace, prevMip);
    r.autoClear = prevAutoClear;

    this.bakeFace += 1;
    if (this.bakeFace === 6) {
      // Force the first environment build on the next frame.
      this.envDay = -1;
      this.envAt = -1e9;
    }
  }

  // --- environment map -----------------------------------------------------

  /**
   * Rebuilds the PMREM from the sky. Throttled hard: 4 s of render time during
   * normal play, 1 s when the time of day is *teleported* (debug handle, save
   * load, fast-forward), because then the ambient is visibly stale.
   */
  private refreshEnvironment(ctx: GameContext): void {
    if (!this.pmrem) return;
    const now = ctx.state.renderTime;
    const day = ctx.state.clock.dayFraction;

    if (this.envDay >= 0) {
      let delta = Math.abs(day - this.envDay);
      if (delta > 0.5) delta = 1 - delta; // wrap at midnight
      if (delta < 0.0035) return;
      const interval = delta > 0.02 ? 1.0 : 4.0;
      if (now - this.envAt < interval) return;
    }

    const previous = this.envRT;
    const rt = this.pmrem.fromScene(this.envScene, 0, 1, 2000);
    rt.texture.name = 'sky.env';
    this.envRT = rt;
    this.envDay = day;
    this.envAt = now;

    ctx.scene.environment = rt.texture;
    setEnvironment(rt.texture);
    previous?.dispose();
  }

  // -------------------------------------------------------------------------

  dispose(): void {
    this.dome?.removeFromParent();
    this.stars?.removeFromParent();
    this.aurora?.removeFromParent();
    this.envMesh?.removeFromParent();

    this.domeGeom?.dispose();
    this.domeMat?.dispose();
    this.starGeom?.dispose();
    this.starMat?.dispose();
    this.auroraGeom?.dispose();
    this.auroraMat?.dispose();
    this.bakeGeom?.dispose();
    this.bakeMat?.dispose();
    this.cubeRT?.dispose();
    this.envRT?.dispose();
    this.envRT = null;
    this.pmrem?.dispose();
    this.pmrem = null;
    this.faceCams.length = 0;
    setEnvironment(null);
  }
}
