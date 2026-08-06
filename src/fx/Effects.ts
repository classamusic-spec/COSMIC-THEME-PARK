/**
 * Cosmic Theme Park — particle FX.
 *
 * One pooled emitter system. Everything the park throws into the air — ride
 * vapour, walkway dust, the nightly firework show, crystal glints and meteor
 * streaks — lives in a single fixed 3000-particle pool drawn as one
 * `THREE.Points` with one additive `ShaderMaterial`. That is **one draw call
 * for every effect in the game**, which is the only way this fits inside the
 * 400-call budget alongside the park itself.
 *
 * Design rules this file obeys:
 *
 * * **Zero per-frame allocation.** The pool is a set of parallel typed arrays
 *   allocated once in `init()`. Emission goes through a single reusable
 *   descriptor (`sp`) rather than object literals, dead particles are removed
 *   by swap-with-last, and the GPU attributes are sub-range uploads over the
 *   live prefix only. Nothing in `update()` news anything up.
 * * **Real seconds, not sim seconds.** Particles are integrated in `update()`
 *   so they keep moving while the game is paused, exactly like the camera.
 *   Only the *schedule* of the firework show is in-game time, in `tick()`.
 * * **Vacuum physics.** Luna Prime has no air, so nothing billows and nothing
 *   drifts on wind. Vapour expands ballistically and thins out fast; dust
 *   follows a clean parabola at 1.6 m/s^2 and settles; firework stars fall in
 *   low gravity so bursts hang, wide and slow, which is the whole reason to
 *   set a park on a moon.
 *
 * Colour: authored as sRGB hex, converted once, kept **linear** at emission
 * with an HDR intensity multiplier. The post chain owns ACES + sRGB, and the
 * bloom bright-pass thresholds at 1.15, so an intensity above that is the dial
 * that decides whether a particle merely glows or actually blooms.
 */
import * as THREE from 'three';

import { CLOSE_FRACTION, OPEN_FRACTION } from '@/core/clock';
import { bus } from '@/core/events';
import { Rng } from '@/core/rng';
import { sampleHeightWorld, type GameState } from '@/core/store';
import type { GameContext, System } from '@/core/system';
import { TILE_SIZE, type PlacedEntity } from '@/core/types';
import { getDef } from '@/build/Catalog';
import { sunAboveHorizon } from '@/world/Sky';

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

/** Hard pool ceiling. Sized so a full firework volley plus a busy midway fits. */
const POOL = 3000;

/** Surface gravity on Luna Prime, m/s^2. Low — this is a moon. */
const GRAVITY = 1.6;

/** Particle families. Drives the size/alpha curve only; physics is per-particle. */
const K_VAPOUR = 0;
const K_DUST = 1;
const K_TRAIL = 2;
const K_SPARK = 3;
const K_SPARKLE = 4;
const K_FLASH = 5;

/** Reference framebuffer height the fixed-pixel sizes (sparkles) are authored at. */
const REF_HEIGHT = 900;

/** Ride vapour: crystalline, near-white, blooms a little. */
const VAPOUR_HEX = 0xdff2ff;
const VAPOUR_INTENSITY = 1.8;
/** Particles in the burst fired when a ride starts its run. */
const VAPOUR_BURST = 14;
/** Seconds between the low sustained vent puffs of a running ride. */
const VAPOUR_JET_PERIOD = 0.5;

/** Walkway dust: regolith highlight, deliberately *under* the bloom threshold. */
const DUST_HEX = 0x8b83ad;
const DUST_ALPHA = 0.3;
const DUST_RADIUS = 0.18;
/**
 * Dust hangs longer here than it would on Earth — 1.6 m/s^2 means a puff
 * thrown up at 0.6 m/s takes about half a second to come back down. That is
 * also long enough to comfortably outlive the 4 Hz sample interval, so the
 * midway is never caught between batches with nothing under anyone's boots.
 */
const DUST_LIFE = 0.5;
/** Sampler rate over the guest list, Hz. */
const DUST_HZ = 4;
/** One puff per this many moving guests per sample, out in the park. */
const DUST_PER_GUESTS = 30;
/** Denser near the lens, where a puff is actually more than four pixels. */
const DUST_PER_NEAR_GUESTS = 4;
/** Metres from the camera that counts as "near". */
const DUST_NEAR_RANGE = 55;
/** Never spawn more than this in a single sample, however big the crowd is. */
const DUST_MAX_PER_SAMPLE = 48;

/** Firework show. */
const FIREWORK_PERIOD = 90; // in-game seconds between shells
const FIREWORK_BURST = 60;
const FIREWORK_ALTITUDE = 40; // metres above the plaza
const FIREWORK_LIFE = 2.2;
const MAX_SHELLS = 4;
const FIREWORK_HEXES = [0xff7a29, 0xff3b57, 0xffd166, 0x4ff0c1, 0xff4fd8, 0x4fd6ff];

/** Crystal glints. */
const SPARKLE_HEX = 0xbdf3ff;
const SPARKLE_PIXELS = 4.5;
const SPARKLE_LIFE = 0.28;
/** Glints per second per visible crystal cluster. */
const SPARKLE_HZ = 6;
/** Sun elevation term below which crystals do not catch the light at all. */
const SPARKLE_SUN_MIN = 0.3;
/** Ceiling on glints spawned in one frame, so a crystal grove cannot spike. */
const SPARKLE_MAX_PER_FRAME = 40;

/** Meteor shower (only during `meteor` weather). */
const METEOR_HEX = 0xffe7c4;
const METEOR_SEGMENTS = 12;

/** Ids treated as sparkling native crystal. */
const CRYSTAL_IDS = new Set(['sce-crystal', 'sce-glasstree']);

// ---------------------------------------------------------------------------
// Shaders
// ---------------------------------------------------------------------------

/**
 * `aSize > 0` is a world-space radius in metres and attenuates with distance.
 * `aSize < 0` is a fixed on-screen size in reference pixels — used by the
 * crystal glints, which are specular highlights and must stay a crisp few
 * pixels whether the camera is on the plaza or 165 m out.
 *
 * The viewport height arrives through `onBeforeRender`, because the post chain
 * renders supersampled into its own target and the drawing-buffer size is
 * therefore not the size we are actually rasterising into.
 */
const PARTICLE_VERT = /* glsl */ `
attribute vec3 aColor;
attribute float aSize;
attribute float aAlpha;

uniform float uViewportH;
uniform float uRefH;

varying vec3 vColor;
varying float vAlpha;

void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;

  float px;
  if (aSize > 0.0) {
    px = aSize * projectionMatrix[1][1] * uViewportH / max(0.35, -mv.z);
  } else {
    px = -aSize * (uViewportH / uRefH);
  }
  gl_PointSize = clamp(px, 1.0, 320.0);

  vColor = aColor;
  vAlpha = aAlpha;
}
`;

const PARTICLE_FRAG = /* glsl */ `
precision highp float;

varying vec3 vColor;
varying float vAlpha;

void main() {
  vec2 uv = gl_PointCoord - 0.5;
  float r2 = dot(uv, uv);
  if (r2 > 0.25) discard;
  // Tight core plus a wide, weak halo: the halo is what survives the bloom
  // downsample chain and gives a particle presence at 100 m.
  float core = exp(-r2 * 26.0);
  float halo = exp(-r2 * 5.5) * 0.34;
  gl_FragColor = vec4(vColor * (core + halo) * vAlpha, 1.0);

  // Authored linear. These resolve to no-ops when the frame is composited
  // (the post chain owns ACES + sRGB) and apply on the low-preset forward path,
  // which draws straight to the back buffer.
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A firework shell in flight. Fixed-size array, never allocated per launch. */
interface Shell {
  active: boolean;
  x: number;
  y: number;
  z: number;
  vy: number;
  fuse: number;
  /** Seconds until the next rising-trail puff. */
  trailTimer: number;
  colour: number;
}

/** Scratch colour, module-level so no emitter allocates one. */
const scratchColour = new THREE.Color();

function toLinear(hex: number, out: THREE.Color): THREE.Color {
  return out.setHex(hex, THREE.SRGBColorSpace);
}

/** After close, before open — the window the show runs in. */
function isNight(dayFraction: number): boolean {
  return dayFraction >= CLOSE_FRACTION || dayFraction < OPEN_FRACTION;
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export class FXSystem implements System {
  readonly name = 'fx';

  // --- GPU side ------------------------------------------------------------
  private geom!: THREE.BufferGeometry;
  private mat!: THREE.ShaderMaterial;
  private points!: THREE.Points;
  private posA!: Float32Array;
  private colA!: Float32Array;
  private sizeA!: Float32Array;
  private alphaA!: Float32Array;
  private posAttr!: THREE.BufferAttribute;
  private colAttr!: THREE.BufferAttribute;
  private sizeAttr!: THREE.BufferAttribute;
  private alphaAttr!: THREE.BufferAttribute;

  // --- CPU pool ------------------------------------------------------------
  private px!: Float32Array;
  private py!: Float32Array;
  private pz!: Float32Array;
  private vx!: Float32Array;
  private vy!: Float32Array;
  private vz!: Float32Array;
  private age!: Float32Array;
  private life!: Float32Array;
  private delay!: Float32Array;
  private size0!: Float32Array;
  private size1!: Float32Array;
  private cr!: Float32Array;
  private cg!: Float32Array;
  private cb!: Float32Array;
  private grav!: Float32Array;
  private drag!: Float32Array;
  private floorY!: Float32Array;
  private alpha0!: Float32Array;
  private phase!: Float32Array;
  private kind!: Uint8Array;
  private alive = 0;

  /** Reusable emission descriptor — set fields, call `commit()`. Never cloned. */
  private readonly sp = {
    kind: 0,
    x: 0, y: 0, z: 0,
    vx: 0, vy: 0, vz: 0,
    life: 1,
    delay: 0,
    age: 0,
    size0: 0.3,
    size1: 0.3,
    /** > 0 overrides size0/size1 with a fixed on-screen size in reference px. */
    px: 0,
    r: 1, g: 1, b: 1,
    grav: 0,
    drag: 0,
    floorY: -1e9,
    alpha: 1,
    phase: 0,
  };

  private rng = new Rng(0x5f3a91c7);

  // --- emitter bookkeeping -------------------------------------------------
  /** Ring of ride ids whose dispatch has not been turned into vapour yet. */
  private readonly burstQueue = new Int32Array(8);
  private burstHead = 0;
  private burstCount = 0;

  /** Per-ride sustained vent timer, keyed by entity id. */
  private readonly jetTimers = new Map<number, number>();
  /** Last seen ride phase, so a transition into `running` can fire a burst. */
  private readonly lastPhase = new Map<number, string>();
  private rideScanTimer = 0;

  private dustTimer = 0;
  private dustCursor = 0;

  private sparkleTimer = 0;
  private sparkleCursor = 0;
  /** Crystal cluster anchors, rebuilt only when the park changes. */
  private readonly crystalX: number[] = [];
  private readonly crystalY: number[] = [];
  private readonly crystalZ: number[] = [];
  private readonly crystalR: number[] = [];
  private crystalDirty = true;
  private crystalRefresh = 0;

  private readonly shells: Shell[] = [];
  private shellTimerGame = 0;
  private pendingShells = 0;
  private launchCooldown = 0;
  private wasNight = false;
  private lastDay = -1;

  /** Plaza anchor the show launches from; cached with the crystal rebuild. */
  private plazaX = 0;
  private plazaZ = 0;

  private meteorTimer = 0;

  // --- scratch -------------------------------------------------------------
  private readonly frustum = new THREE.Frustum();
  private readonly viewProj = new THREE.Matrix4();
  private readonly sphere = new THREE.Sphere();
  private readonly viewport = new THREE.Vector4();
  private readonly colour = new THREE.Color();

  private offBus: Array<() => void> = [];

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  init(ctx: GameContext): void {
    this.allocPool();
    this.buildPoints(ctx);

    for (let i = 0; i < MAX_SHELLS; i++) {
      this.shells.push({
        active: false, x: 0, y: 0, z: 0, vy: 0, fuse: 0, trailTimer: 0, colour: FIREWORK_HEXES[0],
      });
    }

    // A dispatch is the visible moment a ride commits to a run, so it is what
    // the vapour burst is keyed to. Handling is *deferred* into `update()`:
    // `tick()` can run thousands of times without a frame in between (the
    // capture harness fast-forwards the sim this way), and particles spawned
    // then would never age. The ring keeps only the most recent few.
    this.offBus.push(
      bus.on('ride:dispatch', (p) => this.queueBurst(p.entityId)),
      bus.on('build:placed', () => { this.crystalDirty = true; }),
      bus.on('build:removed', (p) => {
        this.crystalDirty = true;
        this.jetTimers.delete(p.entityId);
        this.lastPhase.delete(p.entityId);
      }),
      bus.on('state:reloaded', () => {
        this.crystalDirty = true;
        this.lastPhase.clear();
        this.jetTimers.clear();
        this.lastDay = -1;
      }),
    );
  }

  private allocPool(): void {
    this.px = new Float32Array(POOL);
    this.py = new Float32Array(POOL);
    this.pz = new Float32Array(POOL);
    this.vx = new Float32Array(POOL);
    this.vy = new Float32Array(POOL);
    this.vz = new Float32Array(POOL);
    this.age = new Float32Array(POOL);
    this.life = new Float32Array(POOL).fill(1);
    this.delay = new Float32Array(POOL);
    this.size0 = new Float32Array(POOL);
    this.size1 = new Float32Array(POOL);
    this.cr = new Float32Array(POOL);
    this.cg = new Float32Array(POOL);
    this.cb = new Float32Array(POOL);
    this.grav = new Float32Array(POOL);
    this.drag = new Float32Array(POOL);
    this.floorY = new Float32Array(POOL);
    this.alpha0 = new Float32Array(POOL);
    this.phase = new Float32Array(POOL);
    this.kind = new Uint8Array(POOL);
  }

  private buildPoints(ctx: GameContext): void {
    this.posA = new Float32Array(POOL * 3);
    this.colA = new Float32Array(POOL * 3);
    this.sizeA = new Float32Array(POOL);
    this.alphaA = new Float32Array(POOL);

    this.posAttr = new THREE.BufferAttribute(this.posA, 3);
    this.colAttr = new THREE.BufferAttribute(this.colA, 3);
    this.sizeAttr = new THREE.BufferAttribute(this.sizeA, 1);
    this.alphaAttr = new THREE.BufferAttribute(this.alphaA, 1);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    this.colAttr.setUsage(THREE.DynamicDrawUsage);
    this.sizeAttr.setUsage(THREE.DynamicDrawUsage);
    this.alphaAttr.setUsage(THREE.DynamicDrawUsage);

    this.geom = new THREE.BufferGeometry();
    this.geom.setAttribute('position', this.posAttr);
    this.geom.setAttribute('aColor', this.colAttr);
    this.geom.setAttribute('aSize', this.sizeAttr);
    this.geom.setAttribute('aAlpha', this.alphaAttr);
    this.geom.setDrawRange(0, 0);
    // Particles move every frame; a recomputed bounding sphere would be a
    // per-frame O(n) pass for nothing. Fix it wide and skip culling instead.
    this.geom.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 3000);

    this.mat = new THREE.ShaderMaterial({
      vertexShader: PARTICLE_VERT,
      fragmentShader: PARTICLE_FRAG,
      uniforms: {
        uViewportH: { value: REF_HEIGHT },
        uRefH: { value: REF_HEIGHT },
      },
      // Additive, depth-tested against the world so particles hide behind
      // rides and terrain, but never writing depth — order-independent.
      transparent: false,
      blending: THREE.AdditiveBlending,
      depthTest: true,
      depthWrite: false,
      fog: false,
    });

    this.points = new THREE.Points(this.geom, this.mat);
    this.points.name = 'fx.particles';
    this.points.frustumCulled = false;
    this.points.renderOrder = 12;
    this.points.onBeforeRender = (renderer) => {
      renderer.getCurrentViewport(this.viewport);
      this.mat.uniforms.uViewportH.value = Math.max(2, this.viewport.w);
    };
    this.points.visible = false;
    ctx.fx.add(this.points);
  }

  dispose(): void {
    for (const off of this.offBus) off();
    this.offBus = [];
    if (this.points) {
      this.points.parent?.remove(this.points);
      this.points.onBeforeRender = () => {};
    }
    this.geom?.dispose();
    this.mat?.dispose();
    this.jetTimers.clear();
    this.lastPhase.clear();
    this.alive = 0;
  }

  // -------------------------------------------------------------------------
  // Simulation step — schedule only
  // -------------------------------------------------------------------------

  /**
   * The only thing on in-game time is the firework schedule: "a shell every 90
   * park-seconds after closing" has to mean park-seconds, or the show would
   * fire four times as often at 4x speed.
   */
  tick(dt: number, ctx: GameContext): void {
    const day = ctx.state.clock.dayFraction;
    if (isNight(day)) {
      this.shellTimerGame += dt;
      while (this.shellTimerGame >= FIREWORK_PERIOD) {
        this.shellTimerGame -= FIREWORK_PERIOD;
        if (this.pendingShells < MAX_SHELLS) this.pendingShells += 1;
      }
    } else {
      this.shellTimerGame = 0;
    }
  }

  // -------------------------------------------------------------------------
  // Frame update
  // -------------------------------------------------------------------------

  update(dt: number, ctx: GameContext): void {
    // Real seconds, clamped: a long stall must not teleport a firework burst
    // through its whole life in one step.
    const d = Math.min(dt, 0.1);
    const st = ctx.state;
    const day = st.clock.dayFraction;

    // A discontinuous jump in the clock (a loaded save, or the capture harness
    // scrubbing to a vantage point) means the FX state describes a time that no
    // longer exists. Resync instead of easing in over the next park minute.
    if (this.lastDay < 0 || Math.abs(day - this.lastDay) > 0.004) {
      this.onTimeJump(st);
    }
    this.lastDay = day;

    this.crystalRefresh -= d;
    if (this.crystalDirty || this.crystalRefresh <= 0) this.rebuildAnchors(st);

    this.emitRideVapour(d, st);
    this.emitGuestDust(d, st, ctx.camera);
    this.updateFireworks(d, st);
    this.emitCrystalSparkles(d, ctx);
    this.emitMeteors(d, ctx);

    this.integrate(d);
    this.upload();
  }

  private onTimeJump(st: GameState): void {
    this.rebuildAnchors(st);
    this.lastPhase.clear();
    this.jetTimers.clear();
    this.dustTimer = 0;
    this.sparkleTimer = 0;
    this.meteorTimer = 0;
    this.wasNight = isNight(st.clock.dayFraction);

    if (this.wasNight) {
      // Land mid-show rather than in the silence before the first shell: three
      // bursts already blooming at different ages and heights, spread across
      // the plaza, plus a shell on the way up. Spread matters — a single shell
      // at one altitude is a coin flip on whether it is even in frame.
      const ground = sampleHeightWorld(st, this.plazaX, this.plazaZ);
      const ages = [0.25, 0.7, 1.15];
      for (let i = 0; i < 3; i++) {
        const ang = this.rng.range(0, Math.PI * 2);
        const rad = this.rng.range(14, 52);
        this.burstFirework(
          this.plazaX + Math.cos(ang) * rad,
          ground + this.rng.range(FIREWORK_ALTITUDE * 0.65, FIREWORK_ALTITUDE * 1.15),
          this.plazaZ + Math.sin(ang) * rad,
          FIREWORK_HEXES[(i * 2 + this.rng.int(0, 1)) % FIREWORK_HEXES.length],
          ages[i],
        );
      }
      this.shellTimerGame = FIREWORK_PERIOD * 0.4;
      this.launchShell(st, 0.55);
    } else {
      this.pendingShells = 0;
      for (const s of this.shells) s.active = false;
    }
  }

  // --- (a) ride vapour jets -----------------------------------------------

  private queueBurst(entityId: number): void {
    if (this.burstCount >= this.burstQueue.length) {
      // Ring is full: drop the oldest so the freshest dispatches survive.
      this.burstHead = (this.burstHead + 1) % this.burstQueue.length;
      this.burstCount -= 1;
    }
    this.burstQueue[(this.burstHead + this.burstCount) % this.burstQueue.length] = entityId;
    this.burstCount += 1;
  }

  private emitRideVapour(dt: number, st: GameState): void {
    // Drain the deferred dispatch bursts — at most two a frame, so a
    // fast-forwarded sim cannot dump the whole ring into one image.
    let drained = 0;
    while (this.burstCount > 0 && drained < 2) {
      const id = this.burstQueue[this.burstHead];
      this.burstHead = (this.burstHead + 1) % this.burstQueue.length;
      this.burstCount -= 1;
      drained += 1;
      const e = st.entities.get(id);
      if (e) this.vapourBurst(e, VAPOUR_BURST, 0.9);
    }

    // Sustained vents on anything mid-run, plus a burst on the transition into
    // `running` for rides that never emit a dispatch (coasters, transport).
    this.rideScanTimer += dt;
    if (this.rideScanTimer < 0.1) return;
    // Charge the per-ride timers with the time that actually elapsed, not the
    // nominal step — under a slow frame the scan can be much further apart.
    const scanStep = this.rideScanTimer;
    this.rideScanTimer = 0;

    st.entities.forEach((e) => {
      if (e.category !== 'ride') return;
      const phase = e.phase ?? 'idle';
      const prev = this.lastPhase.get(e.id);
      if (prev !== undefined && prev !== 'running' && phase === 'running') {
        this.vapourBurst(e, VAPOUR_BURST, 0.9);
      }
      this.lastPhase.set(e.id, phase);

      if (phase !== 'running' || e.status !== 'operating') {
        this.jetTimers.delete(e.id);
        return;
      }
      const t = (this.jetTimers.get(e.id) ?? this.rng.range(0, VAPOUR_JET_PERIOD)) - scanStep;
      if (t <= 0) {
        this.jetTimers.set(e.id, VAPOUR_JET_PERIOD);
        this.vapourBurst(e, 7, 0.7);
      } else {
        this.jetTimers.set(e.id, t);
      }
    });
  }

  /**
   * A crystalline vapour jet: a tight column off one machinery vent, straight
   * up at ~3 m/s, expanding as it climbs and going transparent faster than it
   * expands. In vacuum a vented gas has nothing to push against and nothing to
   * scatter off, so this must read as a thin *dissipating* wisp — a fat opaque
   * puff would be a steam plume, which is exactly the wrong planet.
   *
   * The particles are staggered with `delay` so one call reads as a half-second
   * hiss rather than a ball of cotton appearing all at once.
   */
  private vapourBurst(e: PlacedEntity, count: number, life: number): void {
    const def = getDef(e.defId);
    const fw = def ? Math.max(def.footprint.w, def.footprint.h) : 2;
    // Vents sit at the edge of the machinery, not scattered over the footprint.
    const ventR = Math.max(1.0, fw * TILE_SIZE * 0.3);
    const ventA = this.rng.range(0, Math.PI * 2);
    const vx0 = e.world.x + Math.cos(ventA) * ventR;
    const vz0 = e.world.z + Math.sin(ventA) * ventR;
    const sp = this.sp;
    toLinear(VAPOUR_HEX, this.colour);

    for (let i = 0; i < count; i++) {
      const a = this.rng.range(0, Math.PI * 2);
      const rr = 0.28 * Math.sqrt(this.rng.next());
      // Pre-age the particles up a column: the oldest are already 2 m up and
      // nearly gone, the youngest are still tight at the nozzle. One call
      // therefore *is* a jet in a single frame, which matters because a frame
      // here can be a tenth of a second apart from the last one.
      const lead = (i / count) * life * 0.6;
      sp.kind = K_VAPOUR;
      sp.x = vx0 + Math.cos(a) * rr;
      sp.y = e.world.y + 0.75 + lead * 2.4;
      sp.z = vz0 + Math.sin(a) * rr;
      sp.vx = Math.cos(a) * this.rng.range(0.15, 0.6) + Math.cos(ventA) * 0.3;
      sp.vy = this.rng.range(2.4, 3.6);
      sp.vz = Math.sin(a) * this.rng.range(0.15, 0.6) + Math.sin(ventA) * 0.3;
      sp.delay = 0;
      sp.life = life * this.rng.range(0.85, 1.15);
      sp.age = Math.min(lead, sp.life * 0.9);
      sp.size0 = this.rng.range(0.1, 0.17);
      sp.size1 = sp.size0 * this.rng.range(2.2, 3.0);
      sp.px = 0;
      const inten = VAPOUR_INTENSITY * this.rng.range(0.7, 1.15);
      sp.r = this.colour.r * inten;
      sp.g = this.colour.g * inten;
      sp.b = this.colour.b * inten;
      sp.grav = 0.25;
      sp.drag = 1.5;
      sp.floorY = e.world.y + 0.1;
      sp.alpha = 0.45;
      sp.phase = this.rng.range(0, 6.28);
      this.commit();
    }
  }

  // --- (b) walkway dust ----------------------------------------------------

  /**
   * A 4 Hz sampler over the crowd. Guests that are actually walking kick a low
   * puff off the deck under their boots. Sampling rather than emitting per
   * guest is what keeps this at a fixed cost with 900 guests, and the rolling
   * cursor makes sure it is a different slice of the crowd each time.
   *
   * The sample rate is distance-weighted. One-in-thirty is the right *global*
   * density, but at 100 m a 0.2 m puff is four pixels and a thirtieth of a
   * distant crowd is invisible, so the same budget is spent where it reads:
   * near the camera one in six walkers kicks dust, far away one in thirty.
   */
  private emitGuestDust(dt: number, st: GameState, cam: THREE.PerspectiveCamera): void {
    if (st.clock.speed === 0) return; // nobody is walking while paused
    this.dustTimer -= dt;
    if (this.dustTimer > 0) return;
    this.dustTimer = 1 / DUST_HZ;

    const sun = sunAboveHorizon(st.clock.dayFraction);
    toLinear(DUST_HEX, this.colour);
    // Vacuum dust is lit by the key alone — bright in sun, dim after dark when
    // only the midway's practicals catch it.
    const inten = 1.3 + 1.7 * sun;
    const sp = this.sp;
    const camX = cam.position.x;
    const camZ = cam.position.z;

    let nearIdx = this.dustCursor;
    let farIdx = this.dustCursor;
    let spawned = 0;
    st.guests.forEach((g) => {
      if (spawned >= DUST_MAX_PER_SAMPLE) return;
      const goal = g.goal.kind;
      if (goal === 'onRide' || goal === 'sit') return;
      if (!g.inPark) return;
      if (g.pathIndex >= g.path.length) return; // standing still, queueing, idle

      const dx = g.pos.x - camX;
      const dz = g.pos.z - camZ;
      if (dx * dx + dz * dz < DUST_NEAR_RANGE * DUST_NEAR_RANGE) {
        nearIdx += 1;
        if (nearIdx % DUST_PER_NEAR_GUESTS !== 0) return;
      } else {
        farIdx += 1;
        if (farIdx % DUST_PER_GUESTS !== 0) return;
      }
      spawned += 1;

      const back = g.heading + Math.PI;
      for (let i = 0; i < 3; i++) {
        const a = back + this.rng.range(-0.9, 0.9);
        sp.kind = K_DUST;
        sp.x = g.pos.x + Math.sin(a) * 0.22;
        // Shin height, not shoe height: a sprite centred 5 cm off the deck has
        // its lower half depth-clipped by the deck itself and all but vanishes
        // at a grazing camera angle.
        sp.y = g.pos.y + 0.24;
        sp.z = g.pos.z + Math.cos(a) * 0.22;
        sp.vx = Math.sin(a) * this.rng.range(0.25, 0.75);
        sp.vy = this.rng.range(0.35, 0.85);
        sp.vz = Math.cos(a) * this.rng.range(0.25, 0.75);
        sp.life = DUST_LIFE * this.rng.range(0.85, 1.25);
        sp.delay = 0;
        sp.age = 0;
        sp.size0 = DUST_RADIUS * this.rng.range(0.85, 1.2);
        sp.size1 = sp.size0 * this.rng.range(2.2, 3.0);
        sp.px = 0;
        sp.r = this.colour.r * inten;
        sp.g = this.colour.g * inten;
        sp.b = this.colour.b * inten;
        sp.grav = GRAVITY;
        sp.drag = 2.2;
        sp.floorY = g.pos.y + 0.14;
        sp.alpha = DUST_ALPHA;
        sp.phase = 0;
        this.commit();
      }
    });
    // Offset the phase so the next sample lands on a different slice.
    this.dustCursor = (this.dustCursor + 7) % DUST_PER_GUESTS;
  }

  // --- (c) the firework show ----------------------------------------------

  private updateFireworks(dt: number, st: GameState): void {
    const night = isNight(st.clock.dayFraction);
    if (night && !this.wasNight) {
      // Curtain up: open the show as the park closes rather than making the
      // player wait a full 90 s for the first shell.
      this.pendingShells = Math.max(this.pendingShells, 1);
      this.shellTimerGame = 0;
    }
    this.wasNight = night;

    if (!night) {
      this.pendingShells = 0;
    } else {
      this.launchCooldown -= dt;
      if (this.pendingShells > 0 && this.launchCooldown <= 0 && this.launchShell(st, 0)) {
        this.pendingShells -= 1;
        this.launchCooldown = 0.7;
      }
    }

    for (const s of this.shells) {
      if (!s.active) continue;
      s.vy -= GRAVITY * dt;
      s.y += s.vy * dt;
      s.fuse -= dt;
      s.trailTimer -= dt;
      if (s.trailTimer <= 0) {
        s.trailTimer = 0.035;
        this.emitTrail(s);
      }
      if (s.fuse <= 0) {
        s.active = false;
        this.burstFirework(s.x, s.y, s.z, s.colour, 0);
      }
    }
  }

  /** Rise from the launcher to `FIREWORK_ALTITUDE` in 1.6 s under low gravity. */
  private launchShell(st: GameState, ageOffset: number): boolean {
    let slot: Shell | null = null;
    for (const s of this.shells) {
      if (!s.active) { slot = s; break; }
    }
    if (!slot) return false;

    const fuse = 1.6;
    const spread = 18;
    const x = this.plazaX + this.rng.range(-spread, spread);
    const z = this.plazaZ + this.rng.range(-spread, spread);
    const ground = sampleHeightWorld(st, x, z);
    // v0 chosen so the shell is exactly at the burst altitude when the fuse ends.
    const v0 = (FIREWORK_ALTITUDE + 0.5 * GRAVITY * fuse * fuse) / fuse;

    slot.active = true;
    slot.x = x;
    slot.z = z;
    slot.y = ground + 1.4 + v0 * ageOffset;
    slot.vy = v0 - GRAVITY * ageOffset;
    slot.fuse = fuse - ageOffset;
    slot.trailTimer = 0;
    slot.colour = this.rng.pick(FIREWORK_HEXES);
    return true;
  }

  private emitTrail(s: Shell): void {
    const sp = this.sp;
    toLinear(0xffd9a0, this.colour);
    const inten = 2.0;
    sp.kind = K_TRAIL;
    sp.x = s.x + this.rng.range(-0.15, 0.15);
    sp.y = s.y;
    sp.z = s.z + this.rng.range(-0.15, 0.15);
    sp.vx = this.rng.range(-0.4, 0.4);
    sp.vy = this.rng.range(-0.6, 0.6);
    sp.vz = this.rng.range(-0.4, 0.4);
    sp.life = this.rng.range(0.35, 0.6);
    sp.delay = 0;
    sp.age = 0;
    sp.size0 = this.rng.range(0.22, 0.34);
    sp.size1 = 0.05;
    sp.px = 0;
    sp.r = this.colour.r * inten;
    sp.g = this.colour.g * inten;
    sp.b = this.colour.b * inten;
    sp.grav = GRAVITY * 0.4;
    sp.drag = 1.0;
    sp.floorY = -1e9;
    sp.alpha = 0.9;
    sp.phase = 0;
    this.commit();
  }

  /**
   * 60 stars on a slightly flattened shell, falling at 1.6 m/s^2. The low
   * gravity is the point: the burst hangs and drifts down instead of snapping
   * shut, which is what sells "this is a moon" in a night frame.
   */
  private burstFirework(x: number, y: number, z: number, hex: number, age0: number): void {
    const sp = this.sp;
    toLinear(hex, this.colour);
    // Just clear of the bloom threshold. Higher and every star clips to white,
    // which throws away the one thing a firework is for — its colour.
    const inten = 2.4;
    const r = this.colour.r * inten;
    const g = this.colour.g * inten;
    const b = this.colour.b * inten;

    // Flash at the detonation point — one big soft particle, gone in a blink.
    toLinear(0xfff4e0, scratchColour);
    sp.kind = K_FLASH;
    sp.x = x; sp.y = y; sp.z = z;
    sp.vx = 0; sp.vy = 0; sp.vz = 0;
    sp.life = 0.45;
    sp.delay = 0;
    sp.age = Math.min(age0, 0.4);
    sp.size0 = 1.6;
    sp.size1 = 6.5;
    sp.px = 0;
    sp.r = scratchColour.r * 5.0;
    sp.g = scratchColour.g * 5.0;
    sp.b = scratchColour.b * 5.0;
    sp.grav = 0;
    sp.drag = 0;
    sp.floorY = -1e9;
    sp.alpha = 1;
    sp.phase = 0;
    this.commit();

    for (let i = 0; i < FIREWORK_BURST; i++) {
      // Uniform on the unit sphere, squashed 15% vertically so the burst reads
      // as a disc-ish chrysanthemum rather than a perfect ball.
      const u = this.rng.range(-1, 1);
      const th = this.rng.range(0, Math.PI * 2);
      const s = Math.sqrt(Math.max(0, 1 - u * u));
      const speed = this.rng.range(8, 13.5);
      sp.kind = K_SPARK;
      sp.x = x;
      sp.y = y;
      sp.z = z;
      sp.vx = s * Math.cos(th) * speed;
      sp.vy = u * speed * 0.85;
      sp.vz = s * Math.sin(th) * speed;
      sp.life = FIREWORK_LIFE * this.rng.range(0.8, 1.15);
      sp.delay = 0;
      sp.age = Math.min(age0, sp.life * 0.85);
      sp.size0 = this.rng.range(0.7, 1.0);
      sp.size1 = 0.18;
      sp.px = 0;
      const j = this.rng.range(0.8, 1.25);
      sp.r = r * j;
      sp.g = g * j;
      sp.b = b * j;
      sp.grav = GRAVITY;
      sp.drag = 0.42;
      sp.floorY = -1e9;
      sp.alpha = 1;
      sp.phase = this.rng.range(0, 6.28);
      this.commit();

      // Every third star drags a short streak: two dimmer particles on the
      // same trajectory, launched a beat later and shorter-lived, so the burst
      // has radial lines in it instead of reading as loose confetti.
      if (i % 3 === 0) {
        const svx = sp.vx;
        const svy = sp.vy;
        const svz = sp.vz;
        const slife = sp.life;
        for (let k = 1; k <= 2; k++) {
          sp.kind = K_SPARK;
          sp.vx = svx * (1 - k * 0.16);
          sp.vy = svy * (1 - k * 0.16);
          sp.vz = svz * (1 - k * 0.16);
          sp.life = slife * (0.72 - k * 0.14);
          sp.age = Math.min(age0, sp.life * 0.85);
          sp.size0 = 0.5 - k * 0.12;
          sp.size1 = 0.08;
          const f = 0.55 - k * 0.15;
          sp.r = r * f;
          sp.g = g * f;
          sp.b = b * f;
          this.commit();
        }
        sp.vx = svx;
        sp.vy = svy;
        sp.vz = svz;
      }
    }
  }

  // --- (d) crystal sparkles ------------------------------------------------

  /**
   * Specular glints off native crystal. Only when the sun is high enough to
   * actually strike the facets, only on clusters inside the frustum, and
   * round-robin across those clusters so a whole grove costs what one rock does.
   */
  private emitCrystalSparkles(dt: number, ctx: GameContext): void {
    const sun = sunAboveHorizon(ctx.state.clock.dayFraction);
    if (sun <= SPARKLE_SUN_MIN) return;
    const n = this.crystalX.length;
    if (n === 0) return;

    this.sparkleTimer += dt;
    // Budget in whole particles; the fractional remainder rides in the timer.
    const rate = SPARKLE_HZ * n;
    let budget = Math.floor(this.sparkleTimer * rate);
    if (budget <= 0) return;
    if (budget > SPARKLE_MAX_PER_FRAME) budget = SPARKLE_MAX_PER_FRAME;
    this.sparkleTimer = Math.max(0, this.sparkleTimer - budget / rate);

    const cam = ctx.camera;
    this.viewProj.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.viewProj);

    toLinear(SPARKLE_HEX, this.colour);
    const inten = 2.4 + 2.2 * sun;
    const sp = this.sp;

    // Walk the cluster list from wherever we stopped, skipping off-screen ones,
    // so the spend always lands on something the player can actually see.
    let tried = 0;
    const limit = n * 2;
    while (budget > 0 && tried < limit) {
      const i = this.sparkleCursor % n;
      this.sparkleCursor = (this.sparkleCursor + 1) % n;
      tried += 1;

      this.sphere.center.set(this.crystalX[i], this.crystalY[i], this.crystalZ[i]);
      this.sphere.radius = this.crystalR[i];
      if (!this.frustum.intersectsSphere(this.sphere)) continue;
      budget -= 1;

      // Hug the facets: a narrow horizontal spread biased to the upper half of
      // the cluster, where the sun actually strikes, not a cloud around it.
      const a = this.rng.range(0, Math.PI * 2);
      const rr = this.crystalR[i] * this.rng.range(0.1, 0.45);
      sp.kind = K_SPARKLE;
      sp.x = this.crystalX[i] + Math.cos(a) * rr;
      sp.y = this.crystalY[i] + this.rng.range(-0.15, 0.6) * this.crystalR[i];
      sp.z = this.crystalZ[i] + Math.sin(a) * rr;
      sp.vx = 0; sp.vy = 0; sp.vz = 0;
      sp.life = SPARKLE_LIFE * this.rng.range(0.7, 1.3);
      sp.delay = 0;
      sp.age = 0;
      sp.size0 = 0;
      sp.size1 = 0;
      sp.px = SPARKLE_PIXELS * this.rng.range(0.75, 1.5);
      const j = this.rng.range(0.7, 1.35);
      sp.r = this.colour.r * inten * j;
      sp.g = this.colour.g * inten * j;
      sp.b = this.colour.b * inten * j;
      sp.grav = 0;
      sp.drag = 0;
      sp.floorY = -1e9;
      sp.alpha = 1;
      sp.phase = 0;
      this.commit();
    }
  }

  // --- meteor showers ------------------------------------------------------

  /** Streaks during `meteor` weather, drawn as a staggered line of particles. */
  private emitMeteors(dt: number, ctx: GameContext): void {
    const w = ctx.state.weather;
    if (w.kind !== 'meteor' || w.intensity <= 0.02) return;
    this.meteorTimer -= dt;
    if (this.meteorTimer > 0) return;
    this.meteorTimer = this.rng.range(0.5, 1.6) / Math.max(0.15, w.intensity);

    const cx = ctx.camera.position.x;
    const cz = ctx.camera.position.z;
    const x = cx + this.rng.range(-260, 260);
    const z = cz + this.rng.range(-260, 260);
    const y = this.rng.range(210, 330);
    const dirA = this.rng.range(0, Math.PI * 2);
    const speed = this.rng.range(58, 86);
    const vx = Math.cos(dirA) * speed * 0.35;
    const vz = Math.sin(dirA) * speed * 0.35;
    const vy = -speed;

    const fall = y / speed;
    const sp = this.sp;
    toLinear(METEOR_HEX, this.colour);

    for (let i = 0; i < METEOR_SEGMENTS; i++) {
      const back = i * 0.028;
      const taper = 1 - i / METEOR_SEGMENTS;
      sp.kind = K_TRAIL;
      sp.x = x - vx * back;
      sp.y = y - vy * back;
      sp.z = z - vz * back;
      sp.vx = vx; sp.vy = vy; sp.vz = vz;
      sp.life = fall;
      sp.delay = 0;
      sp.age = 0;
      sp.size0 = 0.55 * taper + 0.08;
      sp.size1 = sp.size0 * 0.4;
      sp.px = 0;
      const inten = 3.4 * taper + 0.4;
      sp.r = this.colour.r * inten;
      sp.g = this.colour.g * inten;
      sp.b = this.colour.b * inten;
      sp.grav = 0;
      sp.drag = 0;
      sp.floorY = -1e9;
      sp.alpha = 1;
      sp.phase = 0;
      this.commit();
    }

    // Ground flash where it lands, delayed by the fall time.
    const gx = x + vx * fall;
    const gz = z + vz * fall;
    toLinear(0xfff0d0, scratchColour);
    sp.kind = K_FLASH;
    sp.x = gx;
    sp.y = sampleHeightWorld(ctx.state, gx, gz) + 0.6;
    sp.z = gz;
    sp.vx = 0; sp.vy = 0; sp.vz = 0;
    sp.delay = fall;
    sp.life = fall + 0.5;
    sp.age = 0;
    sp.size0 = 1.0;
    sp.size1 = 7.0;
    sp.px = 0;
    sp.r = scratchColour.r * 4.0;
    sp.g = scratchColour.g * 4.0;
    sp.b = scratchColour.b * 4.0;
    sp.grav = 0;
    sp.drag = 0;
    sp.floorY = -1e9;
    sp.alpha = 1;
    sp.phase = 0;
    this.commit();
  }

  // -------------------------------------------------------------------------
  // Pool mechanics
  // -------------------------------------------------------------------------

  /**
   * Copy the descriptor into a pool slot. When the pool is full it recycles the
   * most spent particle out of four random probes — enough to avoid evicting
   * something that was just born, and O(1).
   */
  private commit(): void {
    let i: number;
    if (this.alive < POOL) {
      i = this.alive;
      this.alive += 1;
    } else {
      i = (this.rng.next() * POOL) | 0;
      let best = this.age[i] / this.life[i];
      for (let k = 0; k < 3; k++) {
        const j = (this.rng.next() * POOL) | 0;
        const t = this.age[j] / this.life[j];
        if (t > best) {
          best = t;
          i = j;
        }
      }
    }

    const sp = this.sp;
    this.px[i] = sp.x; this.py[i] = sp.y; this.pz[i] = sp.z;
    this.vx[i] = sp.vx; this.vy[i] = sp.vy; this.vz[i] = sp.vz;
    this.age[i] = sp.age;
    this.life[i] = Math.max(0.02, sp.life);
    this.delay[i] = sp.delay;
    if (sp.px > 0) {
      this.size0[i] = -sp.px;
      this.size1[i] = -sp.px;
    } else {
      this.size0[i] = sp.size0;
      this.size1[i] = sp.size1;
    }
    this.cr[i] = sp.r; this.cg[i] = sp.g; this.cb[i] = sp.b;
    this.grav[i] = sp.grav;
    this.drag[i] = sp.drag;
    this.floorY[i] = sp.floorY;
    this.alpha0[i] = sp.alpha;
    this.phase[i] = sp.phase;
    this.kind[i] = sp.kind;
  }

  /** Swap-with-last removal — keeps the live set packed in [0, alive). */
  private kill(i: number): void {
    const last = this.alive - 1;
    if (i !== last) {
      this.px[i] = this.px[last]; this.py[i] = this.py[last]; this.pz[i] = this.pz[last];
      this.vx[i] = this.vx[last]; this.vy[i] = this.vy[last]; this.vz[i] = this.vz[last];
      this.age[i] = this.age[last];
      this.life[i] = this.life[last];
      this.delay[i] = this.delay[last];
      this.size0[i] = this.size0[last]; this.size1[i] = this.size1[last];
      this.cr[i] = this.cr[last]; this.cg[i] = this.cg[last]; this.cb[i] = this.cb[last];
      this.grav[i] = this.grav[last];
      this.drag[i] = this.drag[last];
      this.floorY[i] = this.floorY[last];
      this.alpha0[i] = this.alpha0[last];
      this.phase[i] = this.phase[last];
      this.kind[i] = this.kind[last];
    }
    this.alive = last;
  }

  /** Integrate the live set and fill the draw buffers. O(alive), no allocation. */
  private integrate(dt: number): void {
    let i = 0;
    while (i < this.alive) {
      const age = this.age[i] + dt;
      const life = this.life[i];
      if (age >= life) {
        this.kill(i);
        continue; // a different particle now lives at i
      }
      this.age[i] = age;

      const wait = this.delay[i];
      if (age < wait) {
        // Scheduled but not visible yet (the meteor ground flash).
        this.posA[i * 3] = this.px[i];
        this.posA[i * 3 + 1] = this.py[i];
        this.posA[i * 3 + 2] = this.pz[i];
        this.colA[i * 3] = 0; this.colA[i * 3 + 1] = 0; this.colA[i * 3 + 2] = 0;
        this.sizeA[i] = 0.01;
        this.alphaA[i] = 0;
        i += 1;
        continue;
      }

      const t = (age - wait) / Math.max(0.001, life - wait);

      // --- physics ---------------------------------------------------------
      let vx = this.vx[i];
      let vy = this.vy[i] - this.grav[i] * dt;
      let vz = this.vz[i];
      const damp = 1 / (1 + this.drag[i] * dt);
      vx *= damp; vy *= damp; vz *= damp;

      const x = this.px[i] + vx * dt;
      let y = this.py[i] + vy * dt;
      const z = this.pz[i] + vz * dt;

      const fy = this.floorY[i];
      if (y < fy) {
        y = fy;
        vy = 0;
        vx *= 0.55;
        vz *= 0.55;
      }

      this.vx[i] = vx; this.vy[i] = vy; this.vz[i] = vz;
      this.px[i] = x; this.py[i] = y; this.pz[i] = z;

      // --- size + alpha curves ---------------------------------------------
      const s0 = this.size0[i];
      const s1 = this.size1[i];
      let size: number;
      let alpha = this.alpha0[i];

      switch (this.kind[i]) {
        case K_VAPOUR: {
          // Expand on a square-root curve — a ballistic puff spreads fastest
          // the instant it leaves the vent — then fall off steeply.
          size = s0 + (s1 - s0) * Math.sqrt(t);
          alpha *= Math.min(1, t * 9) * Math.pow(1 - t, 2.6);
          break;
        }
        case K_DUST: {
          size = s0 + (s1 - s0) * t;
          alpha *= Math.sin(Math.PI * t) * 1.05;
          break;
        }
        case K_TRAIL: {
          size = s0 + (s1 - s0) * t;
          alpha *= Math.pow(1 - t, 1.8);
          break;
        }
        case K_SPARK: {
          size = s0 + (s1 - s0) * t;
          // Twinkle: stars in a real shell flicker as they tumble.
          const tw = 0.72 + 0.28 * Math.sin(this.phase[i] + t * 34);
          alpha *= Math.pow(1 - t, 1.15) * tw;
          break;
        }
        case K_SPARKLE: {
          size = s0; // negative => fixed on-screen size
          alpha *= Math.sin(Math.PI * t);
          break;
        }
        default: { // K_FLASH
          size = s0 + (s1 - s0) * Math.sqrt(t);
          alpha *= Math.pow(1 - t, 3.0);
          break;
        }
      }

      this.posA[i * 3] = x;
      this.posA[i * 3 + 1] = y;
      this.posA[i * 3 + 2] = z;
      this.colA[i * 3] = this.cr[i];
      this.colA[i * 3 + 1] = this.cg[i];
      this.colA[i * 3 + 2] = this.cb[i];
      this.sizeA[i] = size;
      this.alphaA[i] = alpha;

      i += 1;
    }
  }

  private upload(): void {
    const n = this.alive;
    this.geom.setDrawRange(0, n);
    this.points.visible = n > 0;
    if (n === 0) return;

    this.posAttr.clearUpdateRanges();
    this.posAttr.addUpdateRange(0, n * 3);
    this.posAttr.needsUpdate = true;
    this.colAttr.clearUpdateRanges();
    this.colAttr.addUpdateRange(0, n * 3);
    this.colAttr.needsUpdate = true;
    this.sizeAttr.clearUpdateRanges();
    this.sizeAttr.addUpdateRange(0, n);
    this.sizeAttr.needsUpdate = true;
    this.alphaAttr.clearUpdateRanges();
    this.alphaAttr.addUpdateRange(0, n);
    this.alphaAttr.needsUpdate = true;
  }

  // -------------------------------------------------------------------------
  // Anchors (crystal clusters + the plaza the show launches from)
  // -------------------------------------------------------------------------

  private rebuildAnchors(st: GameState): void {
    this.crystalDirty = false;
    this.crystalRefresh = 4;
    this.crystalX.length = 0;
    this.crystalY.length = 0;
    this.crystalZ.length = 0;
    this.crystalR.length = 0;

    let launcherX = 0;
    let launcherZ = 0;
    let launchers = 0;
    let rideX = 0;
    let rideZ = 0;
    let rides = 0;

    st.entities.forEach((e) => {
      if (CRYSTAL_IDS.has(e.defId)) {
        const def = getDef(e.defId);
        const h = def && 'height' in def ? def.height : 5.5;
        this.crystalX.push(e.world.x);
        this.crystalY.push(e.world.y + h * 0.55);
        this.crystalZ.push(e.world.z);
        this.crystalR.push(Math.max(1.5, h * 0.5));
      } else if (e.defId === 'sce-firework') {
        launcherX += e.world.x;
        launcherZ += e.world.z;
        launchers += 1;
      }
      if (e.category === 'ride') {
        rideX += e.world.x;
        rideZ += e.world.z;
        rides += 1;
      }
    });

    // Prefer real launchers, then the centre of mass of the rides, then origin.
    if (launchers > 0) {
      this.plazaX = launcherX / launchers;
      this.plazaZ = launcherZ / launchers;
    } else if (rides > 0) {
      this.plazaX = rideX / rides;
      this.plazaZ = rideZ / rides;
    } else {
      this.plazaX = 0;
      this.plazaZ = 0;
    }
  }
}
