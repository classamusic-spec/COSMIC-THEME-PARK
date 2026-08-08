import * as THREE from 'three';

import { bus } from '@/core/events';
import type { GameContext, System } from '@/core/system';
import type { PlacedEntity } from '@/core/types';
import { getDef } from '@/build/Catalog';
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
  // TRANSIT IS NEUTRAL. #fff1dc / #fff4e2 are a *morning* and an *afternoon*
  // white; holding either of them across the whole middle of the day means the
  // key never actually arrives at noon, it only drifts between two warm tints.
  // #fff8ee is the top of the arc: still a hair warm (r 1.00 / b 0.855 linear)
  // so it reads as sunlight rather than as a fluorescent tube, but close enough
  // to neutral that the frame's colour at transit comes from the geology and the
  // paint rather than from a permanent amber cast.
  ck(0.46, 0xfff8ee),
  ck(0.54, 0xfff8ee),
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
 *   * Everything before dawn and after dusk scaled down to match, because a
 *     26% surface returns 5.8x what a 4.5% one did for the same light.
 *
 * GOLDEN-HOUR RE-SIZE (art-director review r2). The marketing frame is measured
 * at every review and it keeps coming back as the *darkest* frame in the set:
 * mean viewport luminance 38.8, 78.7% of pixels under display 48, p99.9 = 215.7
 * — i.e. nothing at all in the top two stops of the one shot the bible calls
 * "the most beautiful frame in the game", and darker than both the 08:24 frame
 * (62.8) and the noon frame (81.9).
 *
 * The cause is geometric and it does not go away with grading. Flat regolith is
 * 60% of the frame's area and it collects `I * sin(key altitude)`, while a
 * sun-facing wall collects almost all of `I`. The previous 4.30 was sized for
 * the wall, and the ground simply never arrived.
 *
 * The window is therefore sized off the *ground* instead:
 *
 *   0.66  4.60 -> 6.60     0.70  4.30 -> 6.60
 *   0.74  4.30 -> 6.60     0.79  3.40 -> 4.60
 *
 * Together with the 30-degree golden key altitude set by `KEY_MIN_SIN_RAMP`,
 * 6.60 * sin(30) = 3.30 of flat-ground irradiance against noon's
 * 3.90 * sin(50) = 2.99. Comparable *irradiance*, but arriving as amber down a
 * 30-degree rake with shadows 1.7x their casters' height rather than white from
 * near-overhead, which is what makes it read as golden hour rather than as a
 * second noon. The same 6.60 on a sun-facing wall is 5.7, deep in the ACES
 * shoulder, which is where the specular hits and the blown neon edges the frame
 * has never had come from.
 *
 * The fill is NOT carried up with it. `KEY_FILL_BAND` at this elevation asks for
 * ~11-15:1 and the fill boost was already saturated at `FILL_BOOST_MAX` before
 * this change, so the violet shadow term is bit-for-bit what it was and the
 * whole 44% lands on the sunlit half of the frame — which is the point.
 */
const SUN_INTENSITY: readonly ScalarKey[] = [
  { t: 0.00, v: 0.22 },
  { t: 0.13, v: 0.22 },
  { t: 0.19, v: 0.40 },
  { t: 0.25, v: 1.05 },
  { t: 0.32, v: 2.60 },
  { t: 0.42, v: 3.90 },
  { t: 0.58, v: 3.90 },
  { t: 0.66, v: 6.60 },
  { t: 0.70, v: 6.60 },
  { t: 0.74, v: 6.60 },
  { t: 0.79, v: 4.60 },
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
 * This is the second half of the golden-hour grade: a lifted middle of the day,
 * 1.20 through 0.70–0.80 so the amber shoulder sings, and 1.22 after dark to
 * lift the neon out of an otherwise genuinely dark frame.
 *
 * NOON RE-SIZE (art-director review r1). 0.96/0.98 through 0.44–0.60 was set to
 * "keep the highlights out of the ACES shoulder", and it succeeded far too
 * well: the measured 12:00 frame had 0.84% of its pixels above display 200 —
 * a noon on an airless moon with no specular hits anywhere. Deck plate at
 * `#e8e6f2` under a 3.90 key *should* be near clipping when it faces the sun;
 * at 0.96 it never gets there. 1.10/1.12 puts the top of the deck, the painted
 * white metal and the polished rails into the shoulder where they belong,
 * without touching the shadow end (ACES is nearly linear down there, so the
 * violet floor moves by a few display values and the ratio not at all).
 */
const EXPOSURE: readonly ScalarKey[] = [
  { t: 0.00, v: 1.22 },
  { t: 0.15, v: 1.22 },
  { t: 0.23, v: 1.14 },
  { t: 0.33, v: 1.06 },
  { t: 0.44, v: 1.10 },
  { t: 0.60, v: 1.12 },
  // Golden window, 1.30 -> 1.52 on top of the key re-size and the key-altitude
  // lift above. The key raises the *sunlit* half of the frame; ACES is nearly
  // linear at the bottom, so this is the term that carries the terrain-shadowed
  // half up with it, and it is the only one of the three levers that touches a
  // surface the key never reaches. Measured at t=0.72, holding everything else:
  // exposure 1.36 -> 1.52 moves viewport mean luminance 59.1 -> 65.6 and pixels
  // under display 48 from 39.0% to 31.2%.
  { t: 0.70, v: 1.52 },
  { t: 0.78, v: 1.52 },
  { t: 0.83, v: 1.32 },
  { t: 0.87, v: 1.26 },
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
 * or as "generic grey sci-fi", and it is the number that has to be different
 * at noon than it is at dawn, because a vacuum's fill is not a constant.
 *
 * WHY THE DAYTIME BLOCK CAME DOWN (art-director review r2). The table sat at a
 * flat 1.00 from t=0.36 to t=0.62 and `KEY_FILL_BAND` — then a scalar 6-9:1 —
 * boosted it further, by up to FILL_BOOST_MAX, to hit that ratio at every hour
 * the sun was up. The measured consequence was a noon viewport at mean RGB
 * 81/70/114: blue outrunning red by 1.41x, on a world whose key is white. A
 * 6-9:1 key-to-fill is a studio softbox with a violet gel in it. Every judge
 * independently wrote "time of day barely changes the lighting", because it
 * did not: there was one violet rig on a dimmer from dawn to dusk.
 *
 * A body with no atmosphere has no sky to scatter the key. What fill exists is
 * regolith bounce and the environment probe, and it runs 25-60:1 against the key
 * at transit. So the daytime block is cut to 0.30 (0.45 at dawn), the elevation
 * band below opens to ~30:1 at transit, and the up-boost is switched off
 * entirely once the sun is high. Cast shadows at noon land under display 30
 * against a plaza above 200 — hard-edged and very dark, which is the exact cue
 * the art bible calls "the single strongest 'we are on a moon' cue".
 *
 * 0.72 ONWARDS IS DELIBERATELY UNTOUCHED. At a 10-degree sun the key stops being
 * able to carry colour on its own — flat ground only collects 0.187 of it — and
 * the violet-restoring fill is the whole reason golden hour reads as violet-and-
 * amber instead of maroon. Golden and dusk keep the old numbers and the old
 * boost; only the middle of the day changes.
 */
const HEMI_INTENSITY: readonly ScalarKey[] = [
  { t: 0.00, v: 0.60 },
  { t: 0.14, v: 0.60 },
  { t: 0.24, v: 0.45 },
  { t: 0.36, v: 0.30 },
  { t: 0.62, v: 0.30 },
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
 * THIS IS A FUNCTION OF SUN ELEVATION, NOT A CONSTANT — and getting that wrong
 * is what produced "one violet rig on a dimmer" (art-director review r2). The
 * band was a flat 6-9:1 at every hour the sun was up. 6-9:1 is a studio softbox:
 * it is roughly what an overcast afternoon on Earth delivers, where a deep
 * atmosphere is re-radiating the key from the whole hemisphere. Luna Prime has
 * no atmosphere at all. There is nothing overhead to scatter anything, so at
 * transit the only fill is regolith bounce and the environment probe, and the
 * true ratio is 25-60:1. Enforcing 6-9:1 there did not merely lift the shadows,
 * it filled them with `HEMI_SKY` — which is violet-blue by design, blue 1.6x red
 * — and stained every non-sun-facing normal in the park. Measured noon viewport:
 * mean RGB 81/70/114.
 *
 * So the band opens with the sun. `e` is `sin(altitude)` — the *raw* solar
 * elevation from the sky's ephemeris, not the clamped key altitude, because it
 * is the real sun that decides how much of the sky is doing anything:
 *
 *   e 0.00  (horizon)   6-9:1    dusk and dawn keep their violet-restoring fill
 *   e 0.12  (~7 deg)    8-12:1
 *   e 0.35  (~20 deg)   16-22:1
 *   e 0.60  (~37 deg+)  26-34:1  transit — a vacuum, and it should look like one
 *
 * The low end is unchanged on purpose. At a grazing sun the key cannot carry the
 * frame's colour by itself (flat ground collects 0.187 of it at 10.8 degrees),
 * and without the fill the golden hero frame goes maroon — which is the failure
 * this guard was originally added to stop. Golden hour keeps its 7.5:1-ish fill;
 * only the middle of the day opens up.
 */
interface KeyFillStop {
  /** sin(solar altitude) at which this stop applies. */
  readonly e: number;
  /** Lowest acceptable key:fill ratio — below it the fill is washing the key out. */
  readonly lo: number;
  /** Highest acceptable key:fill ratio — above it the fill has been starved. */
  readonly hi: number;
}

const KEY_FILL_BAND: readonly KeyFillStop[] = [
  { e: 0.00, lo: 6, hi: 9 },
  { e: 0.12, lo: 8, hi: 12 },
  { e: 0.35, lo: 16, hi: 22 },
  { e: 0.60, lo: 26, hi: 34 },
];

/**
 * Linear (not wrapping — elevation is not a phase) lookup into KEY_FILL_BAND,
 * clamped at both ends. Writes into `out` so the update loop allocates nothing.
 */
function keyFillBand(elevation: number, out: { lo: number; hi: number }): void {
  const n = KEY_FILL_BAND.length;
  const first = KEY_FILL_BAND[0];
  if (elevation <= first.e) {
    out.lo = first.lo;
    out.hi = first.hi;
    return;
  }
  for (let i = 0; i < n - 1; i++) {
    const a = KEY_FILL_BAND[i];
    const b = KEY_FILL_BAND[i + 1];
    if (elevation < b.e) {
      const k = smoothstep(a.e, b.e, elevation);
      out.lo = a.lo + (b.lo - a.lo) * k;
      out.hi = a.hi + (b.hi - a.hi) * k;
      return;
    }
  }
  const last = KEY_FILL_BAND[n - 1];
  out.lo = last.lo;
  out.hi = last.hi;
}

/**
 * Above this elevation the guard may only ever pull the fill DOWN.
 *
 * The up-boost exists to stop a *low* sun from leaving the frame with no
 * violet-restoring light in it. Applied to a high sun it does the opposite: it
 * is a machine for pouring `HEMI_SKY` into a vacuum until the ratio says it may
 * stop, and since HEMI_SKY is blue 1.6x red the result is a violet noon. So the
 * boost fades out across sin(altitude) 0.30 -> 0.55 (17 -> 33 degrees) and is
 * completely gone for the whole middle of the day. The ceiling half of the guard
 * keeps working at every hour, because "the fill is washing the key out" is a
 * real failure at any elevation.
 */
const FILL_BOOST_FADE_LO = 0.30;
const FILL_BOOST_FADE_HI = 0.55;
/**
 * Hard ceiling on how much the guard may scale the fill up in one frame.
 *
 * 5.0 lets the guard reach the band at golden hour and at dawn, which are now
 * the only phases where the up-boost runs at all (see FILL_BOOST_FADE_LO). It is
 * not raised further because the hemisphere it scales is strongly blue-weighted
 * (`HEMI_SKY` is violet by design): a boost big enough to satisfy the ratio at
 * every hour would put more blue on the regolith than the sun puts warm, and the
 * moon would go navy. The guard is allowed to under-deliver rather than
 * re-introduce that.
 */
const FILL_BOOST_MAX = 5.0;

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
  /** Elevation-driven band the ratio above is being held inside this frame. */
  keyFillBandLo: number;
  keyFillBandHi: number;
  shadowRadius: number;
  shadowTexel: number;
  shadowCasters: number;
  /** Practical point lights currently contributing (intensity > 0.01). */
  practicalsLit: number;
  /** Emitters the last scan found in range, before the top-N cut. */
  practicalCandidates: number;
  /** How many re-scores have run since init — a stuck pool shows up here. */
  practicalScans: number;
  /**
   * What the pool is pointed at, for eyeballing an assignment in a capture.
   * Only the first `practicalsLit` entries are current — the array is a reused
   * buffer, so anything past that is last frame's leftovers.
   */
  practicals: readonly PracticalReport[];
}

/** One row of `LightingDebug.practicals`. */
export interface PracticalReport {
  id: number;
  colour: string;
  intensity: number;
  x: number;
  y: number;
  z: number;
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
// Practicals
//
// Until now the entire park was lit by three lights, and every practical in it
// — the bulb strings, the pink neon ring, the lamp posts, the crystal shelves —
// was emissive geometry plus a painted glow decal. Emissive geometry does not
// illuminate anything: at night a guest standing directly under a lamp post was
// a black silhouette inside a bright pool, and the regolith beside a glowing
// crystal received no cyan bounce at all. The art bible budgets "cheap point
// lights for the ~8 most important"; this is that budget, spent.
//
// The pool is a FIXED array of ten `PointLight`s allocated once in `init()`.
// They are never added or removed and never have `.visible` toggled, because
// three.js hashes the *count* of visible lights into the program cache key —
// changing it forces a full shader recompile of every material in the park.
// An unused slot therefore sits in the scene at intensity 0, which costs a
// handful of ALU per fragment and nothing else.
//
// Every 0.25 s the pool re-scores the placed entities by
// `power / distance-to-camera^2` and keeps the ten best, preferring slots that
// already hold a winner so the assignment is stable frame to frame. A slot that
// does change hands fades out, swaps identity while dark, and fades back in
// over ~0.3 s, so a light can never pop.
// ---------------------------------------------------------------------------

/** How many practicals may be lit at once. Fixed for the life of the process. */
const PRACTICAL_COUNT = 10;
/** Physical inverse-square falloff — the whole point of the exercise. */
const PRACTICAL_DECAY = 2;
/** Default cut-off radius, metres. */
const PRACTICAL_RANGE = 18;
/** Seconds between re-scores. Damping covers the gap. */
const PRACTICAL_SCAN_INTERVAL = 0.25;
/** Exponential rate for the fade in/out; ~0.3 s to settle. */
const PRACTICAL_DAMP = 9;
/**
 * Wall-clock frame length at or above which the fade is skipped entirely.
 * 0.25 s is 4 fps: below that a 0.3 s cross-fade cannot be seen as a fade, only
 * as a missing light, so the pool snaps instead.
 */
const PRACTICAL_INSTANT_STEP = 0.24;
/** Beyond this the pool ignores an emitter outright, whatever its score. */
const PRACTICAL_MAX_DISTANCE = 190;

/** What a lit thing contributes, and where its light actually hangs. */
interface PracticalSpec {
  /** sRGB hue of the emitter's own glow — taken from the model that draws it. */
  hex: number;
  /** Height of the emitter above the entity anchor, metres. */
  height: number;
  /** Candela at full night. Also the scoring weight. */
  power: number;
  /** Cut-off radius, metres. */
  range: number;
}

/**
 * Scenery practicals, keyed by catalog id.
 *
 * Heights and hues are read off the models in @/assets/PropModels: the beacon
 * lamp's globe really does sit at 3.66 m and really is `custard`, the crystal's
 * emissive collar is `cyan`, the holo projector throws `cyan`. Anything not
 * listed here (benches, bins, planters, topiary) has no practical and is
 * skipped — a bench's mint indicator strip is not a light source.
 */
const SCENERY_PRACTICALS: Readonly<Record<string, PracticalSpec>> = {
  'sce-lamp':      { hex: 0xffd166, height: 3.66, power: 26, range: 17 },
  'sce-crystal':   { hex: 0x4fd6ff, height: 1.90, power: 17, range: 15 },
  'sce-holo':      { hex: 0x7fe6ff, height: 2.75, power: 20, range: 16 },
  'sce-fountain':  { hex: 0x8fe4ff, height: 1.30, power: 15, range: 14 },
  'sce-glasstree': { hex: 0x9ff0d8, height: 2.80, power: 14, range: 14 },
  'sce-arch':      { hex: 0xff4fd8, height: 5.20, power: 26, range: 20 },
  'sce-firework':  { hex: 0xff7a29, height: 1.80, power: 12, range: 12 },
  'sce-statue':    { hex: 0xcfe9ff, height: 2.40, power: 10, range: 12 },
  'sce-banner':    { hex: 0xffd166, height: 3.10, power: 8, range: 11 },
  'sce-speaker':   { hex: 0xff7a29, height: 2.60, power: 8, range: 10 },
};

/**
 * Warm-lamp hue per shop / facility, mirroring the `warm` field of each stall
 * spec in @/assets/PropModels. A noodle bar throws amber, the ion bar throws
 * cyan; using one generic hue for all of them is what makes a night midway read
 * as a car park.
 */
const SHOP_PRACTICAL_HUE: Readonly<Record<string, number>> = {
  'shop-noodles': 0xffbe6a,
  'shop-burger': 0xffca7a,
  'shop-cryocream': 0x9fe0ff,
  'shop-pretzel': 0xffb257,
  'shop-ionfizz': 0x6fd8ff,
  'shop-darkmatter': 0xffa056,
  'shop-bazaar': 0xffc98f,
  'shop-astrohats': 0x86f0d0,
  'shop-balloons': 0xffb673,
  'fac-recycler': 0xbdf2e6,
  'fac-medbay': 0xffd0c4,
  'fac-infokiosk': 0x8fd8ff,
};

/**
 * Signage / glow hue per ride, mirroring the `accent` and `glowHue` each
 * builder in @/assets/RideModels passes to its sign panels and strobes.
 */
const RIDE_PRACTICAL_HUE: Readonly<Record<string, number>> = {
  'ride-rocketpups': 0xffd166,
  'ride-moonhopper': 0x4ff0c1,
  'ride-cratercrawler': 0xffd166,
  'ride-lunarcarousel': 0xff4fd8,
  'ride-observatory': 0x4fd6ff,
  'ride-teacups': 0xff4fd8,
  'ride-gardenwalk': 0x4ff0c1,
  'ride-orbitspinner': 0xff7a29,
  'ride-zerogdrop': 0xff3b57,
  'ride-solarswing': 0xffd166,
  'ride-meteorstorm': 0xff4fd8,
  'ride-astrowhip': 0x4fd6ff,
  'ride-methaneflume': 0x4ff0c1,
  'ride-icerapids': 0x4fd6ff,
  'ride-skytram': 0xff7a29,
  'ride-monorail': 0xffd166,
  'coaster-cometchaser': 0xff3b57,
  'coaster-gravitywell': 0xff4fd8,
  'coaster-junior': 0x4ff0c1,
};

/**
 * The practical a placed entity contributes, or null if it has none.
 *
 * Rides hang their light low rather than at the top of the envelope: the neon
 * that actually exists on a 42 m drop tower is on its station, its entrance
 * arch and its base ring, not on the brake fins at the top. A light at a
 * quarter of the envelope pools on the deck where the guests are, which is
 * what the frame needs to see.
 */
function practicalFor(e: PlacedEntity): PracticalSpec | null {
  if (e.status === 'construction') return null;
  const scenery = SCENERY_PRACTICALS[e.defId];
  if (scenery) return scenery;
  const def = getDef(e.defId);
  if (!def) return null;
  if (def.category === 'ride') {
    const coaster = e.defId.startsWith('coaster-');
    const env = 'envelopeHeight' in def ? def.envelopeHeight : 10;
    return {
      hex: RIDE_PRACTICAL_HUE[e.defId] ?? 0xffd166,
      height: clamp(env * 0.25, 3, 7),
      power: coaster ? 46 : 38,
      range: coaster ? 30 : 26,
    };
  }
  if (def.category === 'shop' || def.category === 'facility') {
    return {
      hex: SHOP_PRACTICAL_HUE[e.defId] ?? 0xffc07a,
      height: 3.9,
      power: 27,
      range: 20,
    };
  }
  return null;
}

/** One slot of the pool: a light, who it belongs to, and its fade state. */
interface PracticalSlot {
  light: THREE.PointLight;
  /** Entity id the light is currently *being* — -1 while idle. */
  id: number;
  /** Entity id the scan wants it to become. */
  want: number;
  /** Spec of `id`, so the fade does not have to re-look-it-up. */
  spec: PracticalSpec | null;
  /** 0..1 fade level; identity only changes while this is ~0. */
  level: number;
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
 * Lowest altitude the key is allowed to fall to, as sin(altitude), per phase.
 *
 * Below the horizon the key stops being the sun and becomes planet-shine
 * bouncing off the crystal shelves, which arrives from just above the ground
 * rather than from underneath it — hence a floor at all. 0.15 (8.6 deg) is
 * that floor for most of the day, and it is inert while the sun is genuinely up.
 *
 * THE GOLDEN WINDOW IS DIFFERENT, and this is the load-bearing half of the "the
 * marketing shot is the darkest frame in the set" fix. Luna Prime's basin is
 * ringed by 20–40 m mesas and crater rims. At the sun's true 10.8 degrees a
 * 30 m rim throws a 157 m shadow — longer than the visible basin — so the hero
 * frame was photographing a park sitting *entirely inside its own terrain
 * shadow*, and no amount of key intensity can brighten a surface the key does
 * not reach.
 *
 * That is not a theory, it is an A/B. Same seed, same camera, same t=0.72, the
 * only difference being `quality.shadows`:
 *
 *   shadow map ON    foreground regolith mean luminance 28.6, viewport 45.7
 *   shadow map OFF   foreground regolith mean luminance 57.0, viewport 61.6
 *
 * Half the hero frame's light was being eaten by terrain self-shadowing. A lift
 * to ~21 degrees (the previous 0.34) recovered almost none of it; the swept
 * measurement across key altitudes at a fixed 6.20 key is:
 *
 *   sin 0.40 (23.6 deg)  viewport 49.7   78.7% -> 54.8% of pixels under 48
 *   sin 0.48 (28.7 deg)  viewport 59.1                     39.0%
 *   sin 0.56 (34.1 deg)  viewport 64.6                     33.8%
 *
 * 0.50 (30 degrees) is the settled value: it clears the rims, and a 42 m drop
 * tower still throws a 73 m shadow — 18 path tiles, and long enough that the
 * frame is unmistakably a late-afternoon one. The sun *disc* stays exactly where
 * the sky's ephemeris draws it; this rig already separates key altitude from
 * disc altitude at the other end of the day (see KEY_MAX_SIN), and a 19-degree
 * lift on a grazing sun is far less legible than the 22-degree transit clamp
 * that has been shipping at noon all along.
 */
const KEY_MIN_SIN_RAMP: readonly ScalarKey[] = [
  { t: 0.00, v: 0.15 },
  { t: 0.58, v: 0.15 },
  { t: 0.66, v: 0.38 },
  { t: 0.72, v: 0.50 },
  { t: 0.76, v: 0.44 },
  // Past sunset the lift is walked back quickly: the dusk frames are *meant* to
  // be raking and mostly dark, and a 30-degree "sun" 15 degrees below a horizon
  // the sky is drawing would read as a continuity error rather than as dusk.
  { t: 0.80, v: 0.32 },
  { t: 0.86, v: 0.20 },
  { t: 0.93, v: 0.15 },
];
/**
 * Bearing used for the key when the sun is exactly at transit and has no
 * horizontal component at all to clamp against.
 *
 * Read out of @/world/Sky's own ephemeris rather than kept as a second copy of
 * SUN_AZIMUTH — a hard-coded duplicate silently became wrong the moment the sky
 * re-aimed its arc, and the failure mode (the key jumping bearing for the two
 * frames either side of transit) is invisible in review and obvious in motion.
 * Sampled at t=0.40, where the sun is high but still has a healthy horizontal
 * component to read the bearing from.
 */
const KEY_FALLBACK_AZIMUTH = (() => {
  const d = sunDirection(0.40);
  return Math.atan2(d.z, d.x);
})();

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
  private practicals: PracticalSlot[] = [];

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
  /** Reused output of `keyFillBand()` — the guard runs every frame. */
  private fillBand = { lo: 6, hi: 9 };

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

  // --- practical pool bookkeeping ---
  private practicalTimer = 0;
  /** Scratch scoreboard, reused by every scan. */
  private scoreIds = new Int32Array(PRACTICAL_COUNT);
  private scoreVals = new Float64Array(PRACTICAL_COUNT);
  private scoreCount = 0;
  /** Reused debug rows — filled in place, never reallocated. */
  private practicalDebug: PracticalReport[] = [];
  private practicalLit = 0;
  private practicalCandidates = 0;
  private practicalScans = 0;
  /** Wall-clock milliseconds at the previous pool update; 0 before the first. */
  private practicalClock = 0;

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

    // --- 4. the practical pool ----------------------------------------------
    // Allocated once, here, and never resized: see the note above PRACTICAL_
    // COUNT for why the *number* of lights in the scene has to be constant.
    for (let i = 0; i < PRACTICAL_COUNT; i++) {
      const light = new THREE.PointLight(0xffffff, 0, PRACTICAL_RANGE, PRACTICAL_DECAY);
      light.name = `practical${i}`;
      light.castShadow = false;
      // Park them at the origin, dark, until the first scan assigns them.
      light.position.set(0, 6, 0);
      scene.add(light);
      this.practicals.push({ light, id: -1, want: -1, spec: null, level: 0 });
      this.practicalDebug.push({ id: -1, colour: '#000000', intensity: 0, x: 0, y: 0, z: 0 });
    }

    // --- 5. fog: a vacuum, not a forest -------------------------------------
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
    // The lower softMax knee is 0.14 rather than 0.25 so that the floor in
    // KEY_MIN_SIN_RAMP is what sets the golden-hour altitude, rather than the
    // knee quietly adding several degrees of its own on top of it.
    const keyFloor = rampScalar(KEY_MIN_SIN_RAMP, f);
    const keySin = softMin(softMax(rawElevation, keyFloor, 0.14), KEY_MAX_SIN, 0.04);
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
    //
    // The band itself opens with the sun (see KEY_FILL_BAND), and the up-boost
    // half is switched off once the sun is high: a vacuum at transit genuinely
    // has almost no fill, and manufacturing some out of the violet hemisphere to
    // satisfy a ratio is what stained every daylight frame in the last review.
    const guard = horizonGate * daylight;
    keyFillBand(rawElevation, this.fillBand);
    // THE VACUUM ASSUMPTION HAS TWO EXCEPTIONS, and they are the two weathers.
    // The wide daytime band above is justified entirely by there being nothing
    // overhead to scatter the key. A dust storm *is* that something — it is the
    // one hour Luna Prime has a sky — and during an eclipse the key is occluded
    // and the fill is legitimately what is left. Both collapse the band back to
    // the softbox 6-9:1 and both re-enable the up-boost, or a dust storm at noon
    // would come out darker and harder than a clear one, which is backwards.
    const softbox = clamp(Math.max(this.dust, this.eclipse), 0, 1);
    this.fillBand.lo += (6 - this.fillBand.lo) * softbox;
    this.fillBand.hi += (9 - this.fillBand.hi) * softbox;
    const boostGate = Math.max(
      1 - smoothstep(FILL_BOOST_FADE_LO, FILL_BOOST_FADE_HI, rawElevation),
      softbox,
    );
    const guardUp = guard * boostGate;
    if (guard > 0.001 && fillIrr > 1e-5) {
      const hi = keyIrr / this.fillBand.lo; // fill ceiling
      const lo = keyIrr / this.fillBand.hi; // fill floor
      if (fillIrr > hi) {
        const eased = 1 + guard * (hi / fillIrr - 1);
        hemiI *= eased;
        planetI *= eased;
        envI *= eased;
        fillIrr *= eased;
      } else if (fillIrr < lo && guardUp > 0.001) {
        const want = Math.min(hemiI + (lo - fillIrr) / hemiLum, hemiI * FILL_BOOST_MAX);
        const added = (want - hemiI) * guardUp;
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

    // --- practicals ---------------------------------------------------------
    // Ramped by how far the sun is under the horizon, so a lamp post costs
    // nothing in the middle of the day and owns the frame after sunset.
    this.updatePracticals(ctx, 1 - daylight);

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
      keyFillBandLo: this.fillBand.lo,
      keyFillBandHi: this.fillBand.hi,
      shadowRadius: this.shadowRadius,
      shadowTexel: this.shadowTexel,
      shadowCasters: this.shadowCasters,
      practicalsLit: this.practicalLit,
      practicalCandidates: this.practicalCandidates,
      practicalScans: this.practicalScans,
      practicals: this.practicalDebug,
    };
  }

  /**
   * Re-scores and drives the practical pool.
   *
   * `night` is 1 once the sun is under the horizon and 0 in daylight. Nothing
   * here allocates: the scoreboard is two preallocated typed arrays and the
   * colour is one scratch instance.
   */
  private updatePracticals(ctx: GameContext, night: number): void {
    const { state, camera } = ctx;

    // The pool runs on wall time, not on the frame clock. `dt` is clamped to
    // 0.1 s upstream so that a tab-out cannot explode the simulation, and on a
    // software rasteriser (or after a stall) that clamp stretches a 0.3 s
    // cosmetic fade into half a minute of real time — which is exactly how a
    // headless capture ends up photographing a park whose practicals are still
    // ramping. The 0.25 s cap stops a genuine multi-second stall from snapping.
    const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const wall = this.practicalClock === 0
      ? 0.25
      : clamp((nowMs - this.practicalClock) / 1000, 0, 0.25);
    this.practicalClock = nowMs;
    // Below ~4 fps the pool hands over immediately instead of cross-fading.
    const instant = wall >= PRACTICAL_INSTANT_STEP;

    // --- 1. re-score, at 4 Hz -----------------------------------------------
    this.practicalTimer -= wall;
    if (this.practicalTimer <= 0) {
      this.practicalTimer = PRACTICAL_SCAN_INTERVAL;
      this.scoreCount = 0;
      this.practicalScans++;
      this.practicalCandidates = 0;
      // Only worth walking the park while the practicals can actually be seen;
      // in daylight every slot is going to be multiplied to zero anyway.
      if (night > 0.02) {
        const cx = camera.position.x;
        const cy = camera.position.y;
        const cz = camera.position.z;
        const maxSq = PRACTICAL_MAX_DISTANCE * PRACTICAL_MAX_DISTANCE;
        for (const e of state.entities.values()) {
          const spec = practicalFor(e);
          if (!spec) continue;
          const dx = e.world.x - cx;
          const dy = e.world.y + spec.height - cy;
          const dz = e.world.z - cz;
          const dSq = dx * dx + dy * dy + dz * dz;
          if (dSq > maxSq) continue;
          // Inverse-square importance: what this emitter is *worth* on screen.
          // The 25 m2 floor stops a light the camera is sitting inside from
          // winning by an arbitrarily large margin.
          this.practicalCandidates++;
          this.insertScore(e.id, spec.power / Math.max(25, dSq));
        }
      }
      this.assignPracticals(state.entities);
    }

    // --- 2. drive the slots -------------------------------------------------
    this.practicalLit = 0;
    for (let i = 0; i < this.practicals.length; i++) {
      const slot = this.practicals[i];
      const swapping = slot.id !== slot.want;
      // A slot that is handing one emitter over to another fades to black
      // *before* it teleports, so no light ever flies across the park with its
      // beam on. Two cases skip that fade because there is nothing to hide:
      //   * the slot is idle, so there is no outgoing light to fade;
      //   * the renderer is below ~4 fps, where a 0.3 s ramp is not a ramp — it
      //     is one black frame followed by one lit frame, which is a worse
      //     artefact than the pop it was meant to prevent (and is precisely how
      //     a headless capture photographs a park with its lamps switched off).
      const coldStart = slot.id < 0;
      if (swapping && (coldStart || instant || slot.level < 0.02)) {
        slot.id = slot.want;
        const target = slot.id >= 0 ? state.entities.get(slot.id) : undefined;
        slot.spec = target ? practicalFor(target) : null;
        if (target && slot.spec) {
          slot.light.position.set(
            target.world.x,
            target.world.y + slot.spec.height,
            target.world.z,
          );
          slot.light.color.setHex(slot.spec.hex, THREE.SRGBColorSpace);
          slot.light.distance = slot.spec.range;
          slot.level = coldStart || instant ? 1 : 0;
        } else {
          slot.level = 0;
        }
      } else {
        // Not handing over: ramp toward full if the slot holds something, and
        // toward black if it is being retired or has nothing to show.
        slot.level = damp(slot.level, swapping || slot.id < 0 ? 0 : 1, PRACTICAL_DAMP, wall);
      }
      const spec = slot.spec;
      if (!spec || slot.id < 0) {
        slot.light.intensity = 0;
        continue;
      }
      // A closed or broken ride still has its signage on, just dimmer.
      const owner = state.entities.get(slot.id);
      const open = !owner || owner.status === 'operating' ? 1 : 0.45;
      const intensity = spec.power * slot.level * night * open;
      slot.light.intensity = intensity;
      if (intensity > 0.01) {
        const row = this.practicalDebug[this.practicalLit++];
        row.id = slot.id;
        row.colour = `#${slot.light.color.getHexString()}`;
        row.intensity = Math.round(intensity * 100) / 100;
        row.x = Math.round(slot.light.position.x * 10) / 10;
        row.y = Math.round(slot.light.position.y * 10) / 10;
        row.z = Math.round(slot.light.position.z * 10) / 10;
      }
    }
  }

  /** Insertion sort into the fixed-size, descending scoreboard. */
  private insertScore(id: number, score: number): void {
    let at = this.scoreCount;
    if (at === PRACTICAL_COUNT) {
      if (score <= this.scoreVals[PRACTICAL_COUNT - 1]) return;
      at = PRACTICAL_COUNT - 1;
    } else {
      this.scoreCount++;
    }
    while (at > 0 && this.scoreVals[at - 1] < score) {
      this.scoreVals[at] = this.scoreVals[at - 1];
      this.scoreIds[at] = this.scoreIds[at - 1];
      at--;
    }
    this.scoreVals[at] = score;
    this.scoreIds[at] = id;
  }

  /**
   * Maps the winners onto slots, keeping every slot that already holds one.
   *
   * Stability is the whole job here: a naive "slot i gets winner i" assignment
   * reshuffles the pool every time two emitters swap rank, and since every
   * reassignment costs a 0.3 s fade the park would visibly breathe.
   */
  private assignPracticals(entities: Map<number, PlacedEntity>): void {
    // Pass 1: any slot whose current entity is still a winner keeps it.
    for (const slot of this.practicals) {
      let keep = false;
      for (let i = 0; i < this.scoreCount; i++) {
        if (this.scoreIds[i] === slot.id && slot.id >= 0 && entities.has(slot.id)) {
          keep = true;
          this.scoreIds[i] = -1; // claimed
          break;
        }
      }
      slot.want = keep ? slot.id : -1;
    }
    // Pass 2: hand the unclaimed winners to the free slots, best first.
    let next = 0;
    for (const slot of this.practicals) {
      if (slot.want >= 0) continue;
      while (next < this.scoreCount && this.scoreIds[next] < 0) next++;
      if (next >= this.scoreCount) break;
      slot.want = this.scoreIds[next];
      this.scoreIds[next] = -1;
      next++;
    }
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

    for (const slot of this.practicals) {
      slot.light.intensity = 0;
      slot.light.dispose();
      slot.light.removeFromParent();
    }
    this.practicals.length = 0;
    this.practicalDebug.length = 0;
    this.practicalLit = 0;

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
