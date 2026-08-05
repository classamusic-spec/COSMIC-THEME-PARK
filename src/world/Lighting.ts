import * as THREE from 'three';

import { bus } from '@/core/events';
import type { GameContext, System } from '@/core/system';
import { getEnvironment } from '@/assets/Materials';
import { planetDirection, sunAboveHorizon, sunDirection } from '@/world/Sky';

/**
 * Luna Prime lighting rig.
 *
 * Three lights, no more:
 *   1. `sun`      — the single shadow caster. Colour + intensity ramp across
 *                   the day; the ortho shadow frustum is refitted around the
 *                   camera's ground focus every frame and snapped to shadow
 *                   texels so edges never crawl.
 *   2. `hemi`     — a deliberately WEAK hemisphere fill. AIRLESS-MOON RULE:
 *                   there is no atmosphere to scatter the key, so the "sky"
 *                   term is *cold* at every hour — violet-blue, never warm.
 *                   The only warm light in the world is the sun itself. That
 *                   is what keeps the regolith reading violet `#3a3752`
 *                   instead of drifting sepia under a warm fill.
 *   3. `planet`   — non-shadowing "gas-giant shine" from the planet's horizon,
 *                   tinted a dusty rose-grey #d9a898 rather than amber.
 *                   Present at night, near-zero at noon and deliberately small
 *                   at golden hour so it cannot compete with the key. It is
 *                   the *only* other directional source in the world, so if it
 *                   is warm and strong it becomes the dominant light after
 *                   sunset and the moon goes sepia — which is exactly what it
 *                   used to do.
 *
 * Plus a very subtle violet `FogExp2` (this is a vacuum, not a forest) that
 * only becomes a real element during `dust` weather, and a smoothly eased
 * tone-mapping exposure that lifts the neon after dark.
 *
 * This rig also owns the *shadow policy* for the whole scene (see
 * `applyShadowPolicy`). The art bible names hard, very dark cast shadows as
 * "the single strongest 'we are on a moon' cue"; that cue is a property of the
 * light, so the light decides who casts into it.
 */

// ---------------------------------------------------------------------------
// Small maths helpers
// ---------------------------------------------------------------------------

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const d = e1 - e0;
  const t = clamp(d === 0 ? 0 : (x - e0) / d, 0, 1);
  return t * t * (3 - 2 * t);
}

/** Frame-rate independent exponential approach. */
function damp(cur: number, target: number, lambda: number, dt: number): number {
  return target + (cur - target) * Math.exp(-lambda * dt);
}

/** Smooth maximum — keeps C1 continuity where a hard `Math.max` would kink. */
function softMax(a: number, b: number, k: number): number {
  const d = a - b;
  return 0.5 * (a + b + Math.sqrt(d * d + k * k));
}

/** Smooth minimum, the mirror of softMax. */
function softMin(a: number, b: number, k: number): number {
  return -softMax(-a, -b, k);
}

/** Rec.709 luminance of a colour already in the linear working space. */
function luminance(c: THREE.Color): number {
  return c.r * 0.2126 + c.g * 0.7152 + c.b * 0.0722;
}

// ---------------------------------------------------------------------------
// Wrapping keyframe ramps — every day/night curve in this file goes through
// these, so nothing can pop at a phase boundary.
// ---------------------------------------------------------------------------

interface ScalarKey {
  readonly t: number;
  readonly v: number;
}

interface ColourKey {
  readonly t: number;
  readonly c: THREE.Color;
}

function keySpan(aT: number, bT: number, t: number): number {
  // Handles the wrap segment (last key -> first key) as well as normal spans.
  const span = bT > aT ? bT - aT : bT + 1 - aT;
  const rel = t >= aT ? t - aT : t + 1 - aT;
  return smoothstep(0, 1, span <= 0 ? 0 : rel / span);
}

function rampScalar(keys: readonly ScalarKey[], t: number): number {
  const n = keys.length;
  const first = keys[0];
  const last = keys[n - 1];
  if (t < first.t || t >= last.t) {
    return last.v + (first.v - last.v) * keySpan(last.t, first.t, t);
  }
  for (let i = 0; i < n - 1; i++) {
    const a = keys[i];
    const b = keys[i + 1];
    if (t >= a.t && t < b.t) return a.v + (b.v - a.v) * keySpan(a.t, b.t, t);
  }
  return last.v;
}

function rampColour(keys: readonly ColourKey[], t: number, out: THREE.Color): THREE.Color {
  const n = keys.length;
  const first = keys[0];
  const last = keys[n - 1];
  if (t < first.t || t >= last.t) {
    return out.copy(last.c).lerp(first.c, keySpan(last.t, first.t, t));
  }
  for (let i = 0; i < n - 1; i++) {
    const a = keys[i];
    const b = keys[i + 1];
    if (t >= a.t && t < b.t) return out.copy(a.c).lerp(b.c, keySpan(a.t, b.t, t));
  }
  return out.copy(last.c);
}

const ck = (t: number, hex: number): ColourKey => ({ t, c: new THREE.Color(hex) });

// ---------------------------------------------------------------------------
// The curves. Phase boundaries follow docs/ART_DIRECTION.md "Time of day".
//   deep night 0.00–0.18 | dawn 0.18–0.30 | day 0.30–0.68
//   golden 0.68–0.85 (the hero look) | dusk 0.85–1.00
//
// SUN GEOMETRY.
//
// The ephemeris itself belongs to @/world/Sky — `sunDirection(t)` runs the sun
// up a great circle with sunrise at 0.25, transit at 0.50 and sunset at 0.75:
//
//   raw elevation = asin(sin((t - 0.25) * 2pi))
//   t=0.45 -> +72.0 deg   t=0.50 -> +90 deg (zenith)
//   t=0.72 -> +10.8 deg   t=0.78 -> -10.8 deg   t=0.86 -> -39.6 deg
//
// A transit anywhere near the zenith is unusable for a management sim, and
// this rig is where that is fixed, because the *key direction* is a lighting
// decision and not an astronomical one:
//
//   * At +72 deg a 20 m mesa throws a 6.5 m shadow that hides behind its own
//     caster from a 40-degree-down camera. The frame reads as "no shadows at
//     the one phase the bible calls 'hard black shadows'".
//   * +72 deg is also the flattest possible angle for reading form: every
//     horizontal surface is near peak irradiance and every vertical face gets
//     almost nothing, which inverts the read (bright floor, black walls).
//   * At exactly t=0.50 the direction is (0,1,0), which makes the shadow
//     camera's basis degenerate.
//
// So `KEY_MAX_ALTITUDE` clamps the key's *altitude angle* — not its y
// component; scaling y and renormalising barely moves the angle once the
// horizontal term is small, and does nothing at all at the zenith. Transit is
// held at 50 deg, which makes a noon shadow 0.84x the caster's height instead
// of 0.32x: long enough to compose with, short enough to still read as noon.
// Sunrise/sunset and every phase boundary in ART_DIRECTION.md are untouched,
// because the clamp is inactive below 50 deg — i.e. for all of dawn, golden
// and dusk. It is idempotent: if the sky's own arc is ever flattened to 50 deg
// or less, this becomes a no-op rather than a second, compounding squash.
//
// Flat-ground irradiance at transit is therefore sin(50) = 0.766 of the old
// sin(72) = 0.951 — 19% down — and the midday keys below are lifted 3.30 ->
// 3.90 to hold the brightness the bible states.
//
// Golden hour is the other end of the same cosine: at t=0.72 the sun is 10.8
// degrees up, so flat regolith receives only 0.187 of the key while a
// sun-facing wall receives 0.98 of it. That split is the whole golden-hour
// look — hot amber verticals, deep violet floor — and it is why the golden
// shoulder is sized separately from noon rather than falling out of it.
// ---------------------------------------------------------------------------

/**
 * Key light colour. Cold planet-shine at night -> dawn -> daylight -> golden
 * -> violet dusk.
 *
 * THE KEY IS NOT WHERE THE AMBER LIVES. A key at #ffb066 is, in the linear
 * working space, r=1.00 / g=0.434 / b=0.133 — a 7.5:1 red-to-blue ratio. Put
 * that on regolith whose own albedo is only mildly blue-dominant and multiply
 * by a low golden-hour cosine, and the moon turns maroon: measured #221121 at
 * the hero frame, r 2x g, which is precisely the "generic sci-fi collapse" the
 * art bible forbids.
 *
 * So the golden window is carried at #ffd2a8 (linear b 0.133 -> 0.392, a 2.6:1
 * red-to-blue key), and the amber that the marketing shot needs comes from the
 * three places that can supply it without staining the geology: the sky dome
 * and its PMREM, the horizon fog band, and the split-tone grade in PostFX.
 * Same rule at dawn — #ff9d5c became #ffb98a for the same reason.
 */
const SUN_COLOUR: readonly ColourKey[] = [
  ck(0.00, 0x7f93cc), // deep night — cold moonlight fed by gas-giant shine
  ck(0.13, 0x8299d4),
  ck(0.18, 0xa98cc8), // first violet touch on the crystal shelves
  ck(0.23, 0xffb98a), // dawn — warm, but never red-dominant
  ck(0.30, 0xffd7b4),
  ck(0.38, 0xfff1dc), // day
  ck(0.62, 0xfff4e2),
  ck(0.68, 0xffe2c4), // golden shoulder opens...
  ck(0.72, 0xffd2a8), // ...and holds #ffd2a8 across the marketing window
  ck(0.78, 0xffd2a8),
  ck(0.82, 0xffc79a),
  ck(0.87, 0xb07ad0), // dusk violet, terminator sweeping the ground
  ck(0.93, 0x8c7ccc),
];

/**
 * Key light intensity.
 *
 * THE CALIBRATION THAT MATTERS. An albedo map is a *reflectance* input, not a
 * final-look swatch: the bible's `#3a3752` is what lit regolith must read as
 * on screen, and the surface itself is authored around 26% reflectance so the
 * lighting can bring it down to that read. The previous ramp was sized for a
 * 4.5%-reflectance ground (darker than fresh asphalt) and compensated with a
 * 5.2 key; that stacked two errors into a hero frame with 93.5% of its pixels
 * below display value 48 and a sky three times brighter than its own subject.
 *
 * With the reflectance corrected the shoulder comes down by roughly the same
 * factor it was propping up:
 *
 *   * 3.90 through the middle of the day. The bible says 3.2 at noon; the
 *     extra 19% exactly repays the 50-degree transit clamp above
 *     (sin 50 / sin 72 = 0.81), so flat-ground irradiance at noon is the
 *     bible's number.
 *   * A golden shoulder that peaks at 3.05 rather than 5.20. At t=0.72 flat
 *     regolith still only collects `I * sin(10.8 deg)`, so the shoulder is
 *     what stops the basin falling off a cliff as the sun sets — but it is now
 *     sized so that a sun-facing wall sits just under the ACES shoulder
 *     instead of being driven straight through it.
 *   * Everything before dawn and after dusk scaled down to match, because a
 *     26% surface returns 5.8x what a 4.5% one did for the same light.
 */
const SUN_INTENSITY: readonly ScalarKey[] = [
  { t: 0.00, v: 0.22 },
  { t: 0.13, v: 0.22 },
  { t: 0.19, v: 0.40 },
  { t: 0.25, v: 1.05 },
  { t: 0.32, v: 2.60 },
  { t: 0.42, v: 3.90 },
  { t: 0.58, v: 3.90 },
  { t: 0.66, v: 3.40 },
  { t: 0.70, v: 3.05 },
  { t: 0.74, v: 3.05 },
  { t: 0.79, v: 2.55 },
  { t: 0.83, v: 1.60 },
  { t: 0.88, v: 0.62 },
  { t: 0.94, v: 0.28 },
];

/**
 * Where the key light lands once the sun is genuinely under the horizon: a
 * cold planet-shine bounce off the crystal shelves, not darkness. The blend
 * between this and SUN_INTENSITY is driven by the sun's real elevation, so
 * the key can never out-shine a sun the sky is not drawing.
 *
 * These used to sit at 0.53–0.62, which — together with a 2.1 planet fill —
 * made the *night* basin brighter than golden hour. They are now a genuine
 * floor: enough to keep silhouettes readable, not enough to be a second day.
 * Scaled down again alongside SUN_INTENSITY for the corrected 26% reflectance
 * ground, so night stays night once the surface returns 5.8x more light.
 */
const SUN_NIGHT_FLOOR: readonly ScalarKey[] = [
  { t: 0.00, v: 0.085 },
  { t: 0.16, v: 0.085 },
  { t: 0.26, v: 0.11 },
  { t: 0.70, v: 0.12 },
  // Dusk keeps a real raking key so the 0.86 frame is a *twilight*, not a
  // second copy of deep night: violet light skimming the basin from where the
  // sun just went down, which is the "terminator sweeps the ground" beat.
  { t: 0.84, v: 0.38 },
  { t: 0.90, v: 0.26 },
  { t: 0.96, v: 0.13 },
];

/**
 * Tone-mapping exposure.
 *
 * This is the second half of the golden-hour grade: 0.96 at high noon (let the
 * key do the work and keep the highlights out of the ACES shoulder), 1.20
 * through 0.70–0.80 so the amber shoulder sings, and 1.22 after dark to lift
 * the neon out of an otherwise genuinely dark frame.
 */
const EXPOSURE: readonly ScalarKey[] = [
  { t: 0.00, v: 1.22 },
  { t: 0.15, v: 1.22 },
  { t: 0.23, v: 1.14 },
  { t: 0.33, v: 1.04 },
  { t: 0.44, v: 0.96 },
  { t: 0.60, v: 0.98 },
  { t: 0.70, v: 1.20 },
  { t: 0.80, v: 1.20 },
  { t: 0.87, v: 1.20 },
  { t: 0.94, v: 1.22 },
];

/**
 * Hemisphere "sky" tint.
 *
 * AIRLESS-MOON RULE, restated as a colour: there is no atmosphere overhead to
 * turn warm, so this is violet-blue at every hour of the day. The previous
 * table ran `#ffdcb0` through the entire daytime, which poured warm light onto
 * cold violet regolith from above and is the direct cause of the "brown-sepia
 * at four of five times of day" note. The warm light in this world comes from
 * exactly one place: the sun.
 */
const HEMI_SKY: readonly ColourKey[] = [
  ck(0.00, 0x2f2d6a),
  ck(0.16, 0x333072),
  ck(0.24, 0x4a3d86),
  ck(0.34, 0x6459ac),
  ck(0.45, 0x6f66b4), // day — cold violet-blue, never amber
  ck(0.62, 0x6f66b4),
  ck(0.72, 0x5a4fb0), // golden — the fill goes *cooler* as the key goes amber
  ck(0.82, 0x4d40a0),
  ck(0.92, 0x3a3580),
];

/**
 * Hemisphere intensity — the *cold* half of the two-source world.
 *
 * This is the number that decides whether shadowed sides read as "on a moon"
 * or as "generic grey sci-fi". The old table sat at 0.24-0.40 and, once the
 * 0.62 environment hand-off was applied, delivered a measured key-to-fill
 * ratio of 34:1 on a sun-facing normal at golden hour. At 34:1 there is
 * effectively no violet-restoring light in the frame at all: whatever the key
 * says the colour is, the colour is. That is how an airless *violet* moon ends
 * up maroon under an amber key, and it is also why the shadow half of the
 * frame collapsed to display value 2-8.
 *
 * The whole table is therefore multiplied by 2.5, and `KEY_FILL_BAND` below
 * clamps the resulting ratio from *both* sides so it lands near 8:1 — the
 * fill can no longer be crushed to nothing, and it still cannot wash the key
 * out. 8:1 keeps a cast shadow at ~42% of the lit value in display terms:
 * unmistakably a shadow, but a violet one with readable form inside it.
 */
const HEMI_INTENSITY: readonly ScalarKey[] = [
  { t: 0.00, v: 0.60 },
  { t: 0.14, v: 0.60 },
  { t: 0.24, v: 0.75 },
  { t: 0.36, v: 1.00 },
  { t: 0.62, v: 1.00 },
  { t: 0.72, v: 0.85 },
  { t: 0.76, v: 0.80 },
  { t: 0.86, v: 0.75 },
  { t: 0.95, v: 0.65 },
];

/**
 * Gas-giant bounce. Barely there at noon, the dominant fill at 03:00 — but
 * "dominant fill" must never mean "dominant *warm* fill". At 0.80 (night) and
 * 1.05 (dusk) against a 0.149 effective hemi, the brightest light on an
 * airless violet moon after sunset was an amber directional at five times the
 * cold fill, and the measured result was regolith at #13080f: red 2.4x green.
 *
 * Halved at both ends, and re-tinted (see PLANET_TINT). The planet is a
 * *rim* light — it exists to separate silhouettes from the sky and to put a
 * warm edge on cold rock — not a second sun.
 */
const PLANET_INTENSITY: readonly ScalarKey[] = [
  { t: 0.00, v: 0.40 },
  { t: 0.12, v: 0.39 },
  { t: 0.20, v: 0.30 },
  { t: 0.30, v: 0.16 },
  { t: 0.44, v: 0.06 },
  { t: 0.60, v: 0.06 },
  { t: 0.70, v: 0.10 }, // golden: kept small so it cannot warm the shadow side
  { t: 0.80, v: 0.30 },
  { t: 0.86, v: 0.55 }, // dusk: the planet becomes the frame's warm *accent*
  { t: 0.92, v: 0.48 },
];

/** Environment (PMREM) intensity. The third fill, and the one that leaks most. */
const ENV_INTENSITY: readonly ScalarKey[] = [
  { t: 0.00, v: 1.05 },
  { t: 0.16, v: 1.05 },
  { t: 0.26, v: 0.94 },
  { t: 0.40, v: 0.85 },
  { t: 0.62, v: 0.85 },
  { t: 0.72, v: 0.80 },
  { t: 0.80, v: 0.90 },
  { t: 0.90, v: 1.02 },
];

/** Fog is a horizon cue, so it tracks the sky's horizon colour. */
const FOG_COLOUR: readonly ColourKey[] = [
  ck(0.00, 0x141033), // horizon (night)
  ck(0.16, 0x141033),
  ck(0.24, 0x3a2350),
  ck(0.36, 0x3b2d63), // horizon (day)
  ck(0.64, 0x3b2d63),
  ck(0.74, 0x5b3a4e), // golden — warm violet band under the sun
  ck(0.88, 0x2a1d45),
  ck(0.95, 0x18123a),
];

const GROUND_TINT = 0x2a2340; // art bible: ambient violet from below
const GROUND_TINT_NIGHT = 0x181433;
/**
 * Gas-giant shine tint. Dusty rose-grey, not amber.
 *
 * The planet's *disc* is banded #e8a15c / #b06840 — that belongs in the sky.
 * What reaches the ground 400,000 km away is a broad, low-contrast bounce off
 * a cloud deck, and the moment it is authored as saturated amber it becomes
 * the warmest thing in every frame the sun is not in. #d9a898 keeps the warm
 * *direction* of the cue (r > b) while cutting the red:blue ratio from 4.4:1
 * to 2.2:1 in linear, so a rim-lit rock reads dusty rather than sepia.
 */
const PLANET_TINT = 0xd9a898;
const DUST_FOG_TINT = 0x6b5470;

/**
 * Approximate average luminance of the published PMREM environment, used by
 * the key-to-fill guard below. The sky is a near-black starfield with one
 * bright planet and a soft nebula, so its irradiance integral is small; this
 * constant is the only unmeasured term in the ratio and is deliberately
 * pessimistic (i.e. it over-states the fill) so the guard errs toward a
 * stronger key.
 */
const ENV_AVG_LUMINANCE = 0.05;

/**
 * Allowed band for `key irradiance / combined fill irradiance` on a surface
 * facing the sun, enforced whenever the sun is above the horizon.
 *
 * This guard used to be one-sided — a ceiling on the fill and nothing else —
 * which meant every table change that made the fill weaker sailed straight
 * through it. Measured at golden hour the ratio was 34:1 (keyIrr 2.68 against
 * fillIrr 0.078): a key that is, for colour purposes, the only light in the
 * world. Shadows went to black and the violet went with them.
 *
 * It is now a band. Below MIN the fill is washing the key out and gets scaled
 * down; above MAX the fill has been starved and gets scaled *up*. The target
 * is the middle of the band, ~7.5:1, which is what the art director asked for.
 * The boost is capped because the environment term is the one estimated
 * quantity in the ratio (see ENV_AVG_LUMINANCE) and a guard should never be
 * able to run away on an estimate.
 */
const KEY_FILL_MIN = 6;
const KEY_FILL_MAX = 9;
/** Hard ceiling on how much the guard may scale the fill up in one frame. */
const FILL_BOOST_MAX = 3.2;

// ---------------------------------------------------------------------------
// Gas-giant placement.
//
// The sun's ephemeris belongs to @/world/Sky — this file must never own a
// second copy of it or the shadows would disagree with the sun disc. The
// planet's bearing/elevation come from the same place, via planetDirection(),
// so that the bounce light arrives from wherever the planet is actually drawn.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Public accessors for VFX / shaders that need the key light.
// ---------------------------------------------------------------------------

let sunLightRef: THREE.DirectionalLight | null = null;
let sunIntensityRef = 0;

/** The single shadow-casting key light, or null before the rig has initialised. */
export function getSunLight(): THREE.DirectionalLight | null {
  return sunLightRef;
}

/** Current key-light intensity after time-of-day and weather attenuation. */
export function getSunIntensity(): number {
  return sunIntensityRef;
}

/** Snapshot of the rig's current state, for the capture harness / debug HUD. */
export interface LightingDebug {
  dayFraction: number;
  sunIntensity: number;
  sunColour: string;
  /** Unit vector *towards* the key light, world space. */
  sunDirection: { x: number; y: number; z: number };
  /** True solar elevation (sin of altitude) before the horizon lift. */
  sunElevation: number;
  hemiIntensity: number;
  planetIntensity: number;
  envIntensity: number;
  exposure: number;
  /** Irradiance on a surface facing the key, split key vs. everything else. */
  keyIrradiance: number;
  fillIrradiance: number;
  keyFillRatio: number;
  shadowRadius: number;
  shadowTexel: number;
  shadowCasters: number;
}

let debugSnapshot: LightingDebug | null = null;

/** Instrumentation hook — see docs/ART_DIRECTION.md "Lighting". */
export function getLightingDebug(): LightingDebug | null {
  return debugSnapshot;
}

// ---------------------------------------------------------------------------
// Shadow policy
//
// Nothing else in the codebase opts meshes into the shadow map, so without
// this pass the `high` preset pays for a 3072 shadow map and renders an empty
// one. The rule set is deliberately conservative: opaque, lit, non-sky, non-FX
// geometry casts and receives; everything else is skipped.
// ---------------------------------------------------------------------------

/** Names (prefix match, case-insensitive) that must never cast a shadow. */
const NEVER_CAST = [
  'sky.',        // the dome, stars and aurora are at infinity
  'distantridge',// backdrop silhouette: casting from it would shadow the park
  'godray',
  'ghost',       // build preview / placement cursor
  'preview',
  'cursor',
  'grid',
  'decal',
  'lightcone',
  'halo',
  'glow',
  'trail',
  'spark',
  'dust',
  'bubble',      // guest thought bubbles
  'billboard',
];

/** Names that must not receive either (anything that is meant to be at infinity). */
const NEVER_RECEIVE = ['sky.', 'godray', 'halo', 'glow', 'billboard', 'bubble'];

function matches(name: string, list: readonly string[]): boolean {
  const n = name.toLowerCase();
  for (let i = 0; i < list.length; i++) if (n.startsWith(list[i])) return true;
  return false;
}

/** Materials that either are not lit or would produce a wrong-looking shadow. */
function castableMaterial(mat: THREE.Material | THREE.Material[] | undefined): boolean {
  if (!mat) return false;
  const m = Array.isArray(mat) ? mat[0] : mat;
  if (!m) return false;
  if (m.transparent) return false;
  if (m.depthWrite === false) return false;
  const t = m.type;
  return t === 'MeshStandardMaterial' || t === 'MeshPhysicalMaterial' ||
         t === 'MeshLambertMaterial' || t === 'MeshPhongMaterial' ||
         t === 'MeshToonMaterial' || t === 'MeshMatcapMaterial';
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

const WORLD_UP = new THREE.Vector3(0, 1, 0);
const ALT_UP = new THREE.Vector3(0, 0, 1);

/**
 * Highest altitude the key light is ever allowed to reach, as sin(altitude).
 * sin(50 deg) — see the SUN GEOMETRY note at the top of the curve block.
 */
const KEY_MAX_SIN = Math.sin(50 * Math.PI / 180);
/**
 * Lowest altitude the key is allowed to fall to, as sin(altitude).
 * Below the horizon the key stops being the sun and becomes planet-shine
 * bouncing off the crystal shelves, which arrives from just above the ground
 * rather than from underneath it.
 */
const KEY_MIN_SIN = 0.15;
/**
 * Bearing used for the key when the sun is exactly at transit and has no
 * horizontal component at all to clamp against. Matches @/world/Sky's
 * SUN_AZIMUTH so the key keeps travelling along the same arc.
 */
const KEY_FALLBACK_AZIMUTH = Math.PI * 0.35;

/**
 * Half-extent ladder for the shadow ortho box, in metres.
 *
 * 320 m (was 128) so the mesas and crater rims are still inside the frustum at
 * the 165 m orbit the hero shot uses — a 128 m box clipped the casters out of
 * the map entirely at that framing and the basin came back unshadowed.
 */
const SHADOW_MIN_RADIUS = 48;
const SHADOW_MAX_RADIUS = 320;
const SHADOW_RADIUS_STEP = 16;
/** Fixed ortho depth range. Constant so the projection never churns. */
const SHADOW_NEAR = 1;
const SHADOW_FAR = 1400;

export class LightingSystem implements System {
  readonly name = 'lighting';

  private scene: THREE.Scene | null = null;
  private renderer: THREE.WebGLRenderer | null = null;

  private sun!: THREE.DirectionalLight;
  private sunTarget!: THREE.Object3D;
  private hemi!: THREE.HemisphereLight;
  private planet!: THREE.DirectionalLight;
  private fog!: THREE.FogExp2;

  private offQuality: (() => void) | null = null;

  // --- scratch (never allocate per frame) ---
  private vToSun = new THREE.Vector3(0.4, 0.7, 0.55);
  private vKeyDir = new THREE.Vector3(0.4, 0.7, 0.55);
  // Low on one horizon, so the shine rakes across vertical faces and rims
  // silhouettes rather than pouring warm light onto the cold violet regolith.
  private vPlanet = planetDirection();
  private vFocus = new THREE.Vector3();
  private vDesired = new THREE.Vector3();
  private vForward = new THREE.Vector3();
  private vRight = new THREE.Vector3();
  private vUp = new THREE.Vector3();
  private cSun = new THREE.Color();
  private cHemiSky = new THREE.Color();
  private cGroundDay = new THREE.Color(GROUND_TINT);
  private cGroundNight = new THREE.Color(GROUND_TINT_NIGHT);
  private cGround = new THREE.Color();
  private cPlanet = new THREE.Color(PLANET_TINT);
  private cFog = new THREE.Color();
  private cDustFog = new THREE.Color(DUST_FOG_TINT);
  private cFill = new THREE.Color();

  // --- eased scalars ---
  private shadowRadius = 96;
  private shadowTexel = 0.0625;
  private exposure = 1.05;
  private dust = 0;
  private eclipse = 0;
  private fogDensity = 0.0006;
  private primed = false;

  // --- shadow policy bookkeeping ---
  private policyTimer = 0;
  private shadowCasters = 0;

  init(ctx: GameContext): void {
    const { scene, state } = ctx;
    this.scene = scene;
    this.renderer = ctx.renderer;

    // --- 1. the sun: the only shadow caster in the game ---------------------
    this.sun = new THREE.DirectionalLight(0xfff1dc, 3.3);
    this.sun.name = 'sun';
    this.sun.castShadow = state.quality.shadows;
    this.sunTarget = new THREE.Object3D();
    this.sunTarget.name = 'sunTarget';
    this.sun.target = this.sunTarget;

    const sh = this.sun.shadow;
    sh.mapSize.set(state.quality.shadowMapSize, state.quality.shadowMapSize);
    sh.camera.near = SHADOW_NEAR;
    sh.camera.far = SHADOW_FAR;
    sh.camera.left = -this.shadowRadius;
    sh.camera.right = this.shadowRadius;
    sh.camera.top = this.shadowRadius;
    sh.camera.bottom = -this.shadowRadius;
    sh.camera.updateProjectionMatrix();
    // Contact shadows on a 1.7 m guest: normalBias is scaled to the texel
    // footprint every frame in fitShadow(); these are the starting values.
    sh.bias = -0.00016;
    sh.normalBias = 0.045;
    sh.radius = 1; // hard-edged: PCFShadowMap, not PCFSoft (art bible)
    sh.autoUpdate = true;

    scene.add(this.sun, this.sunTarget);

    // --- 2. hemisphere fill: low and COLD, so shadows stay deep and violet --
    this.hemi = new THREE.HemisphereLight(0x6a63a8, GROUND_TINT, 0.30);
    this.hemi.name = 'hemiFill';
    scene.add(this.hemi);

    // --- 3. gas-giant shine: non-shadowing, night-dominant -------------------
    this.planet = new THREE.DirectionalLight(PLANET_TINT, 0.15);
    this.planet.name = 'gasGiantShine';
    this.planet.castShadow = false;
    this.planet.position.copy(this.vPlanet).multiplyScalar(900);
    scene.add(this.planet);

    // --- 4. fog: a vacuum, not a forest -------------------------------------
    this.fog = new THREE.FogExp2(0x2a2340, this.fogDensity);
    scene.fog = this.fog;

    sunLightRef = this.sun;
    sunIntensityRef = this.sun.intensity;

    this.offQuality = bus.on('quality:changed', () => this.applyQuality(ctx));

    // Light the very first frame correctly rather than easing in from defaults.
    this.applyQuality(ctx);
    this.update(1, ctx);
    this.primed = true;
  }

  /**
   * Re-reads shadow settings after a preset change; frees the old shadow map.
   *
   * This rig owns the renderer's shadow configuration because it owns the only
   * shadow-casting light. `PCFShadowMap` (not PCFSoft) is deliberate: the art
   * bible calls for hard-edged, very dark shadows as the airless-moon cue, and
   * a soft 5-tap kernel at a 0.1 m texel dissolves exactly that.
   */
  private applyQuality(ctx: GameContext): void {
    const q = ctx.state.quality;
    this.sun.castShadow = q.shadows;
    ctx.renderer.shadowMap.enabled = q.shadows;
    if (ctx.renderer.shadowMap.type !== THREE.PCFShadowMap) {
      ctx.renderer.shadowMap.type = THREE.PCFShadowMap;
      ctx.renderer.shadowMap.needsUpdate = true;
    }
    const sh = this.sun.shadow;
    if (sh.mapSize.width !== q.shadowMapSize) {
      sh.mapSize.set(q.shadowMapSize, q.shadowMapSize);
      sh.map?.dispose();
      sh.map = null;
      sh.needsUpdate = true;
    }
    // A preset change can add or remove meshes; re-run the policy next frame.
    this.policyTimer = 0;
  }

  update(dt: number, ctx: GameContext): void {
    const { state, camera, renderer } = ctx;
    // On the priming call dt is deliberately huge so every eased value snaps.
    const step = this.primed ? Math.min(dt, 0.1) : 10;
    const f = ((state.clock.dayFraction % 1) + 1) % 1;

    // --- sun direction, straight from the sky's ephemeris -------------------
    this.vToSun.copy(sunDirection(f)).normalize();
    const rawElevation = this.vToSun.y;
    /** 0 at astronomical night, 1 once the sun is clear of the horizon. */
    const daylight = clamp(sunAboveHorizon(f), 0, 1);

    // --- key direction: a true ALTITUDE clamp, not a y-clamp -----------------
    // Lower end: below the horizon the key becomes planet-shine reflected off
    // the crystal shelves, so it is lifted just above the horizon (smoothly,
    // via softMax) rather than lighting the park from underneath.
    // Upper end: the solar arc transits near the zenith, which is unusable —
    // no readable cast shadows and an inverted bright-floor/black-wall read —
    // so the key is held at KEY_MAX_SIN (50 degrees).
    //
    // Both ends are smooth, and the horizontal component is REBUILT from the
    // clamped altitude. Simply writing y and re-normalising is not a clamp:
    // with the sun at 72 degrees it lands back at 68, and at transit the
    // horizontal term is exactly zero so it does nothing whatsoever.
    // The lower softMax knee is 0.14 rather than 0.25: a wide knee was quietly
    // lifting the golden-hour key from its true 10.8 degrees to 17, shortening
    // the one set of long shadows the hero shot is built on.
    const keySin = softMin(softMax(rawElevation, KEY_MIN_SIN, 0.14), KEY_MAX_SIN, 0.04);
    const keyCos = Math.sqrt(Math.max(0, 1 - keySin * keySin));
    const hLen = Math.hypot(this.vToSun.x, this.vToSun.z);
    if (hLen > 1e-4) {
      const s = keyCos / hLen;
      this.vKeyDir.set(this.vToSun.x * s, keySin, this.vToSun.z * s);
    } else {
      // Exact transit: the sun has no bearing of its own, so borrow the arc's.
      this.vKeyDir.set(
        Math.cos(KEY_FALLBACK_AZIMUTH) * keyCos,
        keySin,
        Math.sin(KEY_FALLBACK_AZIMUTH) * keyCos,
      );
    }
    this.vKeyDir.normalize();

    // --- weather, eased -----------------------------------------------------
    const w = state.weather;
    const wI = clamp(w.intensity, 0, 1);
    this.dust = damp(this.dust, w.kind === 'dust' ? wI : 0, 1.6, step);
    this.eclipse = damp(this.eclipse, w.kind === 'eclipse' ? wI : 0, 1.6, step);

    // --- key light ----------------------------------------------------------
    rampColour(SUN_COLOUR, f, this.cSun);
    // Blend the daytime curve down to the planet-shine floor as the real sun
    // sinks. Pure lerp on a smoothstep — no branch, so no boundary pop.
    //
    // The lower edge is -0.55 (was -0.42): sunset is at t=0.75, so the `street`
    // shot at 0.78 sits 11 degrees *below* the horizon and the old gate had
    // already handed it to the night floor. Golden hour has to survive its own
    // second half.
    const horizonGate = smoothstep(-0.55, 0.05, rawElevation);
    let sunI =
      rampScalar(SUN_NIGHT_FLOOR, f) * (1 - horizonGate) +
      rampScalar(SUN_INTENSITY, f) * horizonGate;
    // Dust scatters the key and drags it toward the dust colour; an eclipse
    // kills it almost entirely but never to a hard zero.
    sunI *= 1 - 0.55 * this.dust;
    sunI *= 1 - 0.88 * this.eclipse;
    if (this.dust > 0.001) this.cSun.lerp(this.cDustFog, 0.35 * this.dust);
    if (this.eclipse > 0.001) this.cSun.lerp(this.cGroundDay, 0.5 * this.eclipse);

    this.sun.color.copy(this.cSun);
    this.sun.intensity = sunI;
    sunIntensityRef = sunI;

    // --- ambient ------------------------------------------------------------
    rampColour(HEMI_SKY, f, this.cHemiSky);
    this.cGround.copy(this.cGroundNight).lerp(this.cGroundDay, daylight);
    this.hemi.color.copy(this.cHemiSky);
    this.hemi.groundColor.copy(this.cGround);

    let hemiI = rampScalar(HEMI_INTENSITY, f);
    // Dust turns the sky into one big softbox; an eclipse does the opposite.
    hemiI *= 1 + 0.55 * this.dust;
    hemiI *= 1 - 0.45 * this.eclipse;
    // Once the sky has published its PMREM the environment carries most of the
    // bounce, so the analytic fill steps back rather than doubling up.
    if (getEnvironment()) hemiI *= 0.62;

    // --- gas-giant shine ----------------------------------------------------
    let planetI = rampScalar(PLANET_INTENSITY, f);
    planetI *= 1 - 0.35 * this.dust;
    // During an eclipse the planet is what you are standing in the shadow of,
    // so its shine swells as the sun goes.
    planetI *= 1 + 0.5 * this.eclipse;

    // --- environment (PMREM) fill -------------------------------------------
    let envI = rampScalar(ENV_INTENSITY, f);
    envI *= 1 + 0.25 * this.dust;

    // --- key-to-fill enforcement -------------------------------------------
    // Irradiance arriving at a surface whose normal is the key direction.
    // Hemisphere weight for that normal is 0.5 + 0.5 * n.y; the planet's
    // contribution is its own cosine against the same normal.
    const keyIrr = sunI * luminance(this.cSun);
    const hemiMix = 0.5 + 0.5 * this.vKeyDir.y;
    this.cFill.copy(this.cGround).lerp(this.cHemiSky, hemiMix);
    const hemiLum = Math.max(1e-4, luminance(this.cFill));
    const planetCos = Math.max(0, this.vPlanet.dot(this.vKeyDir));
    let fillIrr =
      hemiI * hemiLum +
      planetI * luminance(this.cPlanet) * planetCos +
      envI * ENV_AVG_LUMINANCE;
    // Only enforced while the sun is genuinely the key — at night the planet
    // *is* the key and the ratio is meaningless.
    //
    // Two-sided, and deliberately asymmetric in *what* it moves:
    //
    //   too much fill -> everything comes down together, because a washed-out
    //     key is a whole-frame problem;
    //   too little fill -> only the hemisphere comes up. The hemisphere is the
    //     cold violet term this rig owns outright, so the correction lands as
    //     "restore the violet in the shadows" rather than as a global lift.
    //     Pushing the environment instead would raise every specular in the
    //     park to pay for a diffuse problem, and the planet is warm — boosting
    //     it to fix a ratio is how the moon went sepia in the first place.
    const guard = horizonGate * daylight;
    if (guard > 0.001 && fillIrr > 1e-5) {
      const hi = keyIrr / KEY_FILL_MIN; // fill ceiling
      const lo = keyIrr / KEY_FILL_MAX; // fill floor
      if (fillIrr > hi) {
        const eased = 1 + guard * (hi / fillIrr - 1);
        hemiI *= eased;
        planetI *= eased;
        envI *= eased;
        fillIrr *= eased;
      } else if (fillIrr < lo) {
        const want = Math.min(hemiI + (lo - fillIrr) / hemiLum, hemiI * FILL_BOOST_MAX);
        const added = (want - hemiI) * guard;
        hemiI += added;
        fillIrr += added * hemiLum;
      }
    }

    this.hemi.intensity = hemiI;
    this.planet.intensity = planetI;
    ctx.scene.environmentIntensity = envI;

    // --- fog ----------------------------------------------------------------
    rampColour(FOG_COLOUR, f, this.cFog);
    if (this.dust > 0.001) this.cFog.lerp(this.cDustFog, 0.75 * this.dust);
    this.fog.color.copy(this.cFog);
    const densityTarget =
      0.00050 + 0.00035 * (1 - daylight) + 0.0038 * this.dust + 0.0006 * this.eclipse;
    this.fogDensity = damp(this.fogDensity, densityTarget, 2.2, step);
    this.fog.density = this.fogDensity;

    // --- exposure -----------------------------------------------------------
    const exposureTarget = rampScalar(EXPOSURE, f) + 0.05 * this.dust + 0.06 * this.eclipse;
    this.exposure = damp(this.exposure, exposureTarget, 4.5, step);
    renderer.toneMappingExposure = this.exposure;

    // --- shadows ------------------------------------------------------------
    if (this.sun.castShadow !== state.quality.shadows) this.applyQuality(ctx);
    if (this.sun.castShadow) this.fitShadow(camera, state.quality.shadowMapSize, step);
    this.policyTimer -= Math.min(dt, 0.5);
    if (this.policyTimer <= 0) {
      this.policyTimer = 0.5;
      this.applyShadowPolicy(ctx.scene);
    }

    debugSnapshot = {
      dayFraction: f,
      sunIntensity: sunI,
      sunColour: `#${this.cSun.getHexString()}`,
      sunDirection: { x: this.vKeyDir.x, y: this.vKeyDir.y, z: this.vKeyDir.z },
      sunElevation: rawElevation,
      hemiIntensity: hemiI,
      planetIntensity: planetI,
      envIntensity: envI,
      exposure: this.exposure,
      keyIrradiance: keyIrr,
      fillIrradiance: fillIrr,
      keyFillRatio: fillIrr > 1e-5 ? keyIrr / fillIrr : Infinity,
      shadowRadius: this.shadowRadius,
      shadowTexel: this.shadowTexel,
      shadowCasters: this.shadowCasters,
    };
  }

  /**
   * Opts the world's geometry into the shadow map.
   *
   * Runs at 2 Hz rather than every frame — it is a scene traverse, and meshes
   * appear as the player builds. It is idempotent, so re-running is free apart
   * from the walk itself (a few hundred objects; the whole park is instanced).
   */
  private applyShadowPolicy(scene: THREE.Scene): void {
    let casters = 0;
    scene.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      // Transient VFX never casts: vapour, sparks and trails are additive
      // billboards and a shadow from them reads as a black smear.
      let inFx = false;
      for (let p = obj.parent; p; p = p.parent) {
        if (p.name === 'fx') { inFx = true; break; }
      }
      const name = obj.name;
      if (matches(name, NEVER_RECEIVE)) {
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        return;
      }
      if (inFx || matches(name, NEVER_CAST) || !castableMaterial(mesh.material)) {
        mesh.castShadow = false;
        // A backdrop ridge should still darken when the near terrain shadows
        // it, so receiving stays on for anything opaque and lit.
        mesh.receiveShadow = castableMaterial(mesh.material) && !inFx;
        return;
      }
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      casters++;
    });
    this.shadowCasters = casters;
  }

  /**
   * Refits the ortho shadow frustum around whatever the camera is looking at,
   * then snaps the whole box to whole shadow texels so the edges do not crawl
   * as the camera moves. Texel snapping is mandatory, not optional.
   */
  private fitShadow(camera: THREE.PerspectiveCamera, mapSize: number, dt: number): void {
    // 1. Where is the camera actually looking? Ray-plane against the park floor.
    camera.getWorldDirection(this.vForward);
    const eye = camera.position;
    let dist = 90;
    if (this.vForward.y < -0.05) dist = clamp(-eye.y / this.vForward.y, 12, 420);
    this.vDesired.copy(eye).addScaledVector(this.vForward, dist);
    this.vDesired.y = 0;
    // Never chase the camera outside the park grid (96 tiles * 4 m = 384 m).
    this.vDesired.x = clamp(this.vDesired.x, -190, 190);
    this.vDesired.z = clamp(this.vDesired.z, -190, 190);
    this.vFocus.lerp(this.vDesired, 1 - Math.exp(-9 * dt));

    // 2. Frustum half-extent tracks the view distance, quantised to a coarse
    //    ladder so the projection is stable between camera moves.
    //    0.95 (was 0.78): at the 165 m hero orbit the old factor produced a
    //    128 m box that ended well inside the visible basin, so the mesas that
    //    should be throwing shadows across the frame were outside the map.
    const want = clamp(dist * 0.95, SHADOW_MIN_RADIUS, SHADOW_MAX_RADIUS);
    const quantised = clamp(
      Math.round(want / SHADOW_RADIUS_STEP) * SHADOW_RADIUS_STEP,
      SHADOW_MIN_RADIUS,
      SHADOW_MAX_RADIUS,
    );
    const cam = this.sun.shadow.camera;
    // Distance the light sits behind the focus point. Capped so that even at
    // the widest box the whole depth range still fits inside SHADOW_FAR.
    const back = Math.min(quantised * 2.0 + 120, 760);
    if (quantised !== this.shadowRadius) {
      this.shadowRadius = quantised;
      cam.left = -quantised;
      cam.right = quantised;
      cam.top = quantised;
      cam.bottom = -quantised;
      cam.near = SHADOW_NEAR;
      cam.far = SHADOW_FAR;
      cam.updateProjectionMatrix();
    }

    // 3. Snap the focus onto the shadow-texel grid, in the *same* basis
    //    three.js builds inside WebGLShadowMap (Object3D.lookAt with world-up).
    const texel = (2 * this.shadowRadius) / Math.max(1, mapSize);
    this.shadowTexel = texel;
    const upRef = Math.abs(this.vKeyDir.y) > 0.999 ? ALT_UP : WORLD_UP;
    this.vRight.crossVectors(upRef, this.vKeyDir).normalize();
    this.vUp.crossVectors(this.vKeyDir, this.vRight).normalize();
    const fr = this.vFocus.dot(this.vRight);
    const fu = this.vFocus.dot(this.vUp);
    const dr = Math.round(fr / texel) * texel - fr;
    const du = Math.round(fu / texel) * texel - fu;
    this.vFocus.addScaledVector(this.vRight, dr).addScaledVector(this.vUp, du);

    // 4. Place the light behind the focus along the key direction.
    this.sunTarget.position.copy(this.vFocus);
    this.sun.position.copy(this.vFocus).addScaledVector(this.vKeyDir, back);

    // 5. Bias scaled to the texel footprint: enough to kill acne at grazing
    //    sun angles, small enough that a 1.7 m guest keeps a contact shadow.
    //    Retuned for the larger box — a 0.1-0.2 m texel needs more normal
    //    offset than the old 0.03 m one did.
    const shadow = this.sun.shadow;
    shadow.normalBias = clamp(texel * 0.6, 0.02, 0.09);
    shadow.bias = -0.00012 - 0.00022 * (this.shadowRadius / SHADOW_MAX_RADIUS);
  }

  dispose(): void {
    this.offQuality?.();
    this.offQuality = null;

    this.sun?.shadow.map?.dispose();
    this.sun?.shadow.dispose();
    this.sun?.dispose();
    this.hemi?.dispose();
    this.planet?.dispose();

    this.sun?.removeFromParent();
    this.sunTarget?.removeFromParent();
    this.hemi?.removeFromParent();
    this.planet?.removeFromParent();

    if (this.scene) {
      if (this.scene.fog === this.fog) this.scene.fog = null;
      this.scene = null;
    }
    if (this.renderer) {
      this.renderer.toneMappingExposure = 1.05;
      this.renderer = null;
    }

    sunLightRef = null;
    sunIntensityRef = 0;
    debugSnapshot = null;
  }
}
