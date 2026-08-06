/**
 * Cosmic Theme Park — post-processing chain.
 *
 * This system owns the *only* call to `renderer.render` that draws to the
 * screen. Everything the player sees passes through here.
 *
 * Chain (high/ultra):
 *
 *   RenderPass   -> scene into an HDR half-float buffer (+ a depth texture),
 *                   rendered *supersampled* (see RENDER_SCALE).
 *   GodrayPass   -> half-res, depth-masked bright-pass radially blurred toward
 *                   the sun. Writes to its own target, never swaps.
 *   GTAOPass     -> contact AO with a camera-distance-adaptive world radius,
 *                   over its own half-res normal+depth g-buffer.
 *   SoftKneeBloom-> UnrealBloomPass with a real soft-knee, excess-only,
 *                   source-limited bright-pass in place of three's luminosity
 *                   gate. threshold 1.15 / strength 0.38 / radius 0.72.
 *   Composite    -> one fragment shader: godray application, radial chromatic
 *                   aberration, camera-rotation motion blur, film grain,
 *                   vignette, S-curve contrast and a violet/amber split-tone.
 *   OutputPass   -> ACES tonemap + sRGB.
 *   SMAAPass     -> spatial antialiasing, *after* the tonemap (the renderer
 *                   itself is created with `antialias: false`).
 *   TAAPass      -> two-frame temporal accumulation over a Halton(2,3)
 *                   sub-pixel jitter, with a neighbourhood clip in place of
 *                   motion vectors. This is what reconstructs thin geometry.
 *   ResolvePass  -> tent downsample of the supersampled buffer to the back
 *                   buffer + contrast-adaptive sharpening. Last, to screen.
 *
 * Colour-space note: three disables in-material tone mapping whenever the
 * render target is not the default framebuffer, so the scene arrives here as
 * linear HDR and `OutputPass` is the single place ACES is applied. Nothing is
 * tonemapped twice. The *grade* therefore happens in linear, unbounded space,
 * which is why it is written as luminance-ratio maths rather than the usual
 * 0..1 curve — but AA and sharpening happen after OutputPass, on 0..1 display
 * values, because that is the only space they are correct in. See the comment
 * on `build()`.
 *
 * Buffer discipline: the composer's read/write buffers are pinned every frame
 * (`readBuffer = renderTarget2`) so the pass that owns the scene depth texture
 * is deterministic regardless of which passes are enabled by the quality
 * preset. Nothing ever samples a depth texture attached to the framebuffer it
 * is drawing into.
 */
import * as THREE from 'three';

import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { Pass, FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

import type { QualitySettings } from '@/core/types';
import type { GameContext, System } from '@/core/system';
import { sunAboveHorizon, sunDirection } from '@/world/Sky';

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

/**
 * Internal supersampling factor, per preset.
 *
 * The scene is geometrically cheap — far under the draw-call and triangle
 * budget — and the thing that betrayed it in review was *edge quality*: ridge
 * silhouettes against the sky stair-stepping into visible facets, and
 * high-frequency terrain detail crawling. Rendering the whole chain above the
 * output resolution and resolving down with a tent filter is the cheapest way
 * to convert that unused headroom into image quality, and unlike MSAA it also
 * antialiases shading, specular and the emissive/bloom transitions the park
 * lives on.
 *
 * `high` is 1.5, not 1.3: at 1600x900 that is 2400x1350 = 3.24 M internal
 * pixels, 2.25 source samples per output pixel. 1.3 gave 1.69, which is under
 * two — not enough for the ferris-wheel spokes and coaster support lattices
 * that were breaking into dotted lines, because a spoke that covers 30 % of an
 * output pixel still covers well under half of every source pixel it touches.
 * Supersampling alone cannot fix that; it is the *floor* the temporal pass
 * (see JITTER below) builds on, and the two together give ~4 effective samples
 * per output pixel on a still camera.
 */
const RENDER_SCALE: Record<QualitySettings['preset'], number> = {
  low: 1,
  medium: 1,
  high: 1.5,
  ultra: 1.7,
};

/**
 * Hard ceiling on internal pixels — the scale above is reduced until the
 * internal buffer fits under it, so a high-DPR display costs the supersample
 * rather than the frame.
 *
 * 4.2 M admits `high` at 1.5x on a 1600x900 1x window (3.24 M) and `ultra` at
 * its full 1.7x (4.16 M), while a 1.5x-DPR 1600x900 window — 3.24 M *device*
 * pixels before any supersampling — is clamped back to about 1.14x.
 */
const MAX_RENDER_PIXELS = 4_200_000;

// --- temporal antialiasing ------------------------------------------------

/**
 * Sub-pixel jitter offsets, in internal pixels, applied to the projection
 * matrix. Halton(2,3) — a low-discrepancy sequence, so eight consecutive
 * offsets cover the pixel footprint far more evenly than eight random ones
 * and the accumulated result converges without clumping.
 */
const JITTER: ReadonlyArray<readonly [number, number]> = buildJitter(8);

/**
 * History weight on the first frame the camera is still — an even blend of the
 * current frame and the previous one, i.e. the two-frame accumulation.
 */
const TAA_FEEDBACK_MIN = 0.5;
/** Added per additional still frame, so a parked camera keeps converging. */
const TAA_FEEDBACK_RAMP = 0.1;
/** Ceiling on the history weight. Above ~0.85 the clip starts losing to lag. */
const TAA_FEEDBACK_MAX = 0.82;
/** Per-frame camera motion, in internal pixels, below which nothing has moved. */
const TAA_STILL_PX = 0.2;
/** Motion at which the history is dropped entirely (no velocity buffer). */
const TAA_MOVE_PX = 3.0;

/** Radical-inverse Halton sequence, mapped to [-0.5, 0.5] pixel offsets. */
function buildJitter(count: number): ReadonlyArray<readonly [number, number]> {
  const halton = (index: number, base: number): number => {
    let f = 1;
    let r = 0;
    let i = index;
    while (i > 0) {
      f /= base;
      r += f * (i % base);
      i = Math.floor(i / base);
    }
    return r;
  };
  const out: Array<readonly [number, number]> = [];
  for (let i = 1; i <= count; i++) out.push([halton(i, 2) - 0.5, halton(i, 3) - 0.5]);
  return out;
}

/** Contrast-adaptive sharpen strength (0 = off), per preset. */
const SHARPEN_STRENGTH: Record<QualitySettings['preset'], number> = {
  low: 0,
  medium: 0.5,
  high: 0.75,
  ultra: 0.75,
};

/**
 * Bloom.
 *
 * Three's `UnrealBloomPass` bright-pass is a *gate*, not a highpass: once a
 * pixel's luminance clears the threshold the shader forwards the **whole**
 * texel into the blur chain. On a park whose practicals are authored at
 * emissive 1–6 that is catastrophic — a carousel canopy carrying two hundred
 * bulbs handed the mip chain two hundred texels of linear radiance 15–30, the
 * five mips stacked them, and the ride came back from the composite as a solid
 * white disc with no canopy, no horses and no stripes left in it.
 *
 * `SoftKneeBloomPass` below replaces that gate with the bright-pass every
 * modern engine actually uses:
 *
 *   1. only the luminance **above** the threshold blooms, so a lamp glows
 *      *around* itself instead of dumping its entire radiance into the halo;
 *   2. a quadratic knee under the threshold, so a surface drifting past it
 *      fades in instead of popping and ringing;
 *   3. an asymptotic per-pixel limiter, so no single source — and no cluster of
 *      them — can saturate the chain however hot it is authored.
 *
 * With the excess-only extraction in place the threshold can sit above 1.0
 * (nothing that is merely *lit* blooms any more, only things that emit) and the
 * strength can come down, while the radius goes up: that trade is what turns a
 * clipped core into a halo.
 */
const BLOOM_THRESHOLD = 1.15;
const BLOOM_STRENGTH = 0.38;
const BLOOM_RADIUS = 0.72;
/** Width of the quadratic knee below the threshold, as a fraction of it. */
const BLOOM_KNEE = 0.6;
/**
 * Asymptotic ceiling, in linear luminance, on what one pixel may contribute to
 * the blur chain. A bulb at 20 hands over ~3, not 20.
 */
const BLOOM_SOURCE_CLAMP = 3.5;

/**
 * AO radius, in world metres, as a fraction of the distance from the camera to
 * the ground it is looking at.
 *
 * A fixed 1.5 m radius is right for the `crowd` shot and invisible everywhere
 * else: at the 165 m hero framing it covers about three pixels, so the whole
 * pass returned a white buffer and every boulder, mesa and ride footing floated
 * with no contact darkening at all. Scaling the radius with view distance keeps
 * the *screen-space* size of the effect roughly constant, so AO reads as crevice
 * dirt up close and as basin-scale form shading from the air.
 */
const AO_RADIUS_PER_METRE = 0.06;
const AO_RADIUS_MIN = 1.5;
const AO_RADIUS_MAX = 12;
/**
 * Depth tolerance for "is this sample an occluder or just something further
 * away", as a multiple of the radius. It has to scale with the radius: leave it
 * at the three.js default of 1.0 and nearly every sample is rejected, which
 * turns the AO buffer uniformly white.
 */
const AO_THICKNESS_FACTOR = 2.0;
/** Exponent applied to the AO term. > 1 deepens contact darkening. */
const AO_SCALE = 1.25;
const AO_BLEND = 0.9;

/** Chromatic aberration at the extreme corner, in *output* pixels. */
const CA_PIXELS = 1.3;

const GRAIN_STRENGTH = 0.02;
/**
 * Corner darkening.
 *
 * Measured on the golden-hour hero frame the grade was handed, 85.5 % of
 * pixels sat below display value 48 and 0.12 % above 200 — a frame with no
 * highlights left to lose. A quarter-stop vignette on top of that is not
 * shaping the eye toward a focal point, it is just removing the corners, so
 * this is backed off to a value that still reads as a lens and not as fog.
 */
const VIGNETTE_STRENGTH = 0.15;
/** Exponent of the pivoted contrast curve. 1.0 = untouched. */
const CONTRAST_AMOUNT = 1.07;
/**
 * Tone value the contrast curve rotates around (compressed domain).
 *
 * The curve darkens everything below the pivot and lifts everything above it,
 * so the pivot has to sit at the scene's actual midpoint or it stops being a
 * contrast curve and becomes an exposure cut. At 0.36 it sat far above where
 * this game's frames live — three quarters of the hero shot was below 0.19 —
 * and the whole park was pushed further into the floor. 0.26 puts the rotation
 * point inside the distribution: shadows still deepen, but the midtones the
 * park is built out of hold their exposure instead of being crushed.
 */
const CONTRAST_PIVOT = 0.26;

/** Shutter fraction for the rotational motion blur. */
const MOTION_SHUTTER = 0.45;

/** Grade: shadows toward violet, highlights toward amber (art bible). */
const SHADOW_TINT_HEX = 0x2a2340;
const HIGHLIGHT_TINT_HEX = 0xffc27a;
const SHADOW_TINT_AMOUNT = 0.09;
const HIGHLIGHT_TINT_AMOUNT = 0.15;

/** Shaft colour, lerped from horizon amber to high-sun cream. */
const GODRAY_LOW_HEX = 0xffb478;
const GODRAY_HIGH_HEX = 0xfff2dc;
const GODRAY_STRENGTH = 0.5;

// ---------------------------------------------------------------------------
// Shared GLSL
// ---------------------------------------------------------------------------

const FULLSCREEN_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

/**
 * Screen-space light shafts.
 *
 * The march accumulates *sky visibility* rather than scene colour. The sun
 * disc on an airless moon is only ~0.3 degrees across — five pixels at
 * 1600x900 — so a colour march would miss it entirely between samples and the
 * shafts would never appear. Instead every step asks the depth buffer "is
 * there open sky here?" (the dome writes no depth, so sky is exactly the far
 * plane, and every ride, tower and crystal shelf therefore occludes the sun
 * correctly), and that visibility is multiplied by a radial glare profile
 * around the projected sun. Occlusion is real; the falloff is art.
 */
const GODRAY_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D tDepth;
uniform vec2 uSunUv;
uniform float uVisible;
uniform float uAspect;

varying vec2 vUv;

const int SAMPLES = 24;
const float DECAY = 0.94;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  if (uVisible <= 0.0) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  vec2 toSun = uSunUv - vUv;
  float dist = length(toSun * vec2(uAspect, 1.0));
  vec2 marchStep = toSun / float(SAMPLES);

  // Per-pixel jitter, otherwise 24 steps band into visible rings.
  vec2 uv = vUv + marchStep * hash12(vUv * 1024.0);
  float illum = 1.0;
  float weight = 0.0;
  float vis = 0.0;

  for (int i = 0; i < SAMPLES; i++) {
    uv += marchStep;
    vec2 c = clamp(uv, vec2(0.0), vec2(1.0));
    vis += step(0.99995, texture2D(tDepth, c).x) * illum;
    weight += illum;
    illum *= DECAY;
  }
  vis /= max(weight, 1e-4);

  // Glare profile: a tight core the sun sits in plus a wide, weak skirt.
  float glow = exp(-dist * 6.5) * 0.9 + exp(-dist * 1.6) * 0.35;

  gl_FragColor = vec4(vec3(vis * glow * uVisible), 1.0);
}
`;

/**
 * Soft-knee bloom bright-pass. Replaces three's luminosity *gate*.
 *
 * `excess` is the luminance above the threshold, with a quadratic knee across
 * the `2 * knee` band centred on it. The colour is scaled by the fraction of
 * its own luminance that blooms, which keeps hue and saturation exactly as
 * authored — a magenta sign glows magenta, not pink-toward-white.
 *
 * The final term is a Reinhard-shaped limiter: output luminance tends to
 * `uClamp` as the input grows without bound. That is what stops a canopy of
 * bulbs from stacking into a featureless disc while still letting one lamp read
 * as brighter than one window.
 */
const BLOOM_HIGHPASS_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D tDiffuse;
uniform float luminosityThreshold;
uniform float uKnee;
uniform float uClamp;

varying vec2 vUv;

void main() {
  vec3 c = max(texture2D(tDiffuse, vUv).rgb, vec3(0.0));
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));

  float knee = max(luminosityThreshold * uKnee, 1e-4);
  float soft = clamp(l - luminosityThreshold + knee, 0.0, 2.0 * knee);
  soft = soft * soft / (4.0 * knee);
  float excess = max(soft, l - luminosityThreshold);

  vec3 outC = c * (excess / max(l, 1e-4));
  outC *= uClamp / (uClamp + excess);

  gl_FragColor = vec4(outC, 1.0);
}
`;

/**
 * The grade. Everything below happens on linear, unbounded values, so the
 * curve work is done on a normalised tone estimate `t = L / (1 + L)` and fed
 * back as a *ratio* — that keeps hue stable and never clips highlights before
 * ACES gets to them.
 */
const COMPOSITE_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D tDiffuse;
uniform sampler2D tGodray;
uniform vec2 uTexel;
uniform float uAspect;
uniform float uTime;

uniform float uCA;
uniform float uGrain;
uniform float uNoiseScale;
uniform float uVignette;
uniform float uContrast;
uniform float uPivot;
uniform float uCornerDist;
uniform vec3 uShadowTint;
uniform vec3 uHighlightTint;

uniform float uGodray;
uniform vec3 uGodrayTint;

uniform float uMotionAmount;
uniform mat4 uProj;
uniform mat4 uProjInv;
uniform mat3 uRotRel;

varying vec2 vUv;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

/** Scene fetch with radial chromatic aberration that grows toward the edge. */
vec3 sampleScene(vec2 uv) {
  vec2 d = uv - 0.5;
  float r2 = clamp(dot(d, d) * 3.6, 0.0, 1.4);
  vec2 dir = d * inversesqrt(max(dot(d, d), 1e-8));
  vec2 off = dir * (uCA * r2) * uTexel;
  float r = texture2D(tDiffuse, uv + off).r;
  vec3 g = texture2D(tDiffuse, uv).rgb;
  float b = texture2D(tDiffuse, uv - off).b;
  return vec3(r, g.g, b);
}

/**
 * Screen velocity from camera *rotation* only. For a pure rotation the
 * reprojection of a view ray is depth-independent, which is what makes this
 * affordable: no velocity buffer, no depth fetch, no extra scene pass.
 */
vec2 rotationVelocity(vec2 uv) {
  vec2 ndc = uv * 2.0 - 1.0;
  vec4 v = uProjInv * vec4(ndc, 1.0, 1.0);
  vec3 dCur = v.xyz / v.w;
  vec3 dPrev = uRotRel * dCur;
  vec4 cp = uProj * vec4(dPrev, 0.0);
  if (cp.w <= 1e-4) return vec2(0.0);
  vec2 vel = (ndc - cp.xy / cp.w) * 0.5 * uMotionAmount;
  float l = length(vel);
  if (l > 0.02) vel *= 0.02 / l;
  return vel;
}

void main() {
  vec3 col;

  if (uMotionAmount > 0.0) {
    vec2 vel = rotationVelocity(vUv);
    col = vec3(0.0);
    for (int i = 0; i < 5; i++) {
      float f = float(i) * 0.25 - 0.5;
      col += sampleScene(vUv + vel * f);
    }
    col *= 0.2;
  } else {
    col = sampleScene(vUv);
  }

  // --- light shafts ------------------------------------------------------
  if (uGodray > 0.0) {
    col += texture2D(tGodray, vUv).rgb * uGodrayTint * uGodray;
  }

  // --- S-curve + split tone ---------------------------------------------
  // Contrast is applied around a pivot in the compressed tone domain and fed
  // back as a ratio, so midtones hold their exposure, shadows deepen and
  // highlights lift instead of the whole frame simply going darker.
  float L = max(dot(col, vec3(0.2126, 0.7152, 0.0722)), 0.0);
  float t = L / (1.0 + L);
  // Toe: back the curve off in the deepest values so a night frame keeps its
  // shadow detail instead of collapsing to black.
  float k = mix(1.0, uContrast, smoothstep(0.015, 0.10, t));
  float s = uPivot * pow(max(t / uPivot, 1e-4), k);
  col *= (t > 1e-4) ? (s / t) : 1.0;

  float split = smoothstep(0.08, 0.72, t);
  col *= mix(uShadowTint, uHighlightTint, split);

  // --- vignette ----------------------------------------------------------
  // Normalised against the corner so the falloff starts outside the safe
  // action area and never reaches into the middle of the frame.
  vec2 vd = (vUv - 0.5) * vec2(uAspect, 1.0);
  float vig = 1.0 - uVignette * smoothstep(0.52, 1.06, length(vd) / uCornerDist);
  col *= vig;

  // --- grain -------------------------------------------------------------
  // Multiplicative so it holds a constant *display* amplitude through ACES,
  // and rolled off in the highlights so it never crawls on lit metal. The
  // cell is quantised to output pixels (uNoiseScale = 1 / supersample) so the
  // resolve does not average the grain away when the chain is supersampled.
  vec2 gp = floor(gl_FragCoord.xy * uNoiseScale);
  float n = hash12(gp + vec2(uTime * 61.7, uTime * 37.3)) - 0.5;
  col *= 1.0 + n * uGrain * (1.0 - 0.7 * t);

  gl_FragColor = vec4(max(col, 0.0), 1.0);
}
`;

/**
 * Temporal accumulation.
 *
 * SMAA is a morphological filter: it finds an edge in the *finished* image and
 * re-blends across it. It has no way to recover a ferris-wheel spoke that only
 * ever covered 30 % of a pixel, because that pixel was never an edge — it was a
 * single wrong-coloured sample, and on the next frame it was a differently
 * wrong one. That is what "shimmers into a dotted line" is. The only fix is
 * more samples, and the cheapest place to get them is time: the projection
 * matrix is offset by a fraction of a pixel each frame (`JITTER`), so
 * consecutive frames sample the spoke at different points inside the pixel and
 * averaging them reconstructs its true coverage.
 *
 * There is no velocity buffer. Instead the history is *clipped* to the range of
 * the current frame's 3x3 neighbourhood before it is blended, which is what
 * removes the ghost when the content under a pixel changes — a rejected pixel
 * falls back to the current frame rather than smearing. The CPU side drops the
 * history weight to zero outright once the camera moves more than a few pixels
 * a frame, which for this rig only happens during a scripted flight.
 *
 * Runs after `OutputPass`/SMAA, on 0..1 display-referred values: the
 * neighbourhood clip is a perceptual decision and it is meaningless on
 * unbounded linear radiance, where one bloomed lamp texel would open the box
 * wide enough to admit any history at all.
 */
const TAA_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D tDiffuse;
uniform sampler2D tHistory;
uniform vec2 uTexel;
uniform float uFeedback;

varying vec2 vUv;

vec3 fetch(vec2 o) {
  return texture2D(tDiffuse, vUv + o * uTexel).rgb;
}

void main() {
  vec3 c = fetch(vec2(0.0));

  if (uFeedback <= 0.001) {
    gl_FragColor = vec4(c, 1.0);
    return;
  }

  vec3 n = fetch(vec2(0.0, -1.0));
  vec3 s = fetch(vec2(0.0, 1.0));
  vec3 w = fetch(vec2(-1.0, 0.0));
  vec3 e = fetch(vec2(1.0, 0.0));
  vec3 nw = fetch(vec2(-1.0, -1.0));
  vec3 ne = fetch(vec2(1.0, -1.0));
  vec3 sw = fetch(vec2(-1.0, 1.0));
  vec3 se = fetch(vec2(1.0, 1.0));

  // The plus-shaped box and the full 3x3 box, averaged. The 3x3 alone is loose
  // enough to leave blocky ghosts behind a moving guest; the plus alone is
  // tight enough to clip away the very sub-pixel detail this pass exists to
  // reconstruct, because a one-pixel-wide spoke lies on the diagonal as often
  // as on the axes.
  vec3 mnC = min(min(min(min(c, n), s), w), e);
  vec3 mxC = max(max(max(max(c, n), s), w), e);
  vec3 mn3 = min(min(min(min(mnC, nw), ne), sw), se);
  vec3 mx3 = max(max(max(max(mxC, nw), ne), sw), se);
  vec3 mn = 0.5 * (mnC + mn3);
  vec3 mx = 0.5 * (mxC + mx3);

  vec3 hist = texture2D(tHistory, vUv).rgb;

  // Clip along the ray from the box centre rather than clamping per channel.
  // A per-channel clamp moves each channel a different distance, so a rejected
  // pixel comes back a different hue — which on the distant crowd is exactly
  // the coloured speckle the review called out. Clipping keeps the chroma of
  // whichever colour survives.
  vec3 centre = 0.5 * (mx + mn);
  vec3 extent = max(0.5 * (mx - mn), vec3(1.0 / 255.0));
  vec3 v = hist - centre;
  vec3 a = abs(v / extent);
  float m = max(max(a.x, a.y), a.z);
  if (m > 1.0) hist = centre + v / m;

  gl_FragColor = vec4(mix(c, hist, uFeedback), 1.0);
}
`;

/**
 * Resolve: supersample downsample + contrast-adaptive sharpening.
 *
 * Runs on 0..1 display-referred values, after OutputPass and SMAA. Two jobs:
 *
 * 1. Tent-filter the supersampled buffer down to the back buffer. Taps sit at
 *    +/- half an *output* pixel, so each of the four bilinear fetches already
 *    averages the source texels underneath it and the four together integrate
 *    the whole output-pixel footprint whatever the scale ratio is.
 * 2. AMD-CAS-style sharpening. Any downsample is a low-pass, and the terrain's
 *    near-field texel density runs out a few metres from the camera, so the
 *    foreground reads as mip mush without this. CAS is used rather than a plain
 *    unsharp mask because its amplitude term collapses near clipping, which is
 *    what stops it ringing around the neon signage and the sun disc.
 */
const RESOLVE_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D tDiffuse;
uniform vec2 uDstTexel;
uniform float uSharpen;
uniform float uResolve;

varying vec2 vUv;

/** Between CAS's soft (8.0) and maximum (5.0) ends. */
const float CAS_PEAK = -1.0 / 6.2;

vec3 fetch(vec2 uv) {
  return texture2D(tDiffuse, uv).rgb;
}

void main() {
  vec3 c;
  if (uResolve > 0.5) {
    vec2 o = uDstTexel * 0.5;
    c = 0.25 * (
      fetch(vUv + vec2(-o.x, -o.y)) + fetch(vUv + vec2(o.x, -o.y)) +
      fetch(vUv + vec2(-o.x, o.y)) + fetch(vUv + vec2(o.x, o.y)));
  } else {
    c = fetch(vUv);
  }

  if (uSharpen > 0.0) {
    vec3 n = fetch(vUv + vec2(0.0, -uDstTexel.y));
    vec3 s = fetch(vUv + vec2(0.0, uDstTexel.y));
    vec3 w = fetch(vUv + vec2(-uDstTexel.x, 0.0));
    vec3 e = fetch(vUv + vec2(uDstTexel.x, 0.0));

    vec3 mn = min(min(min(n, s), min(w, e)), c);
    vec3 mx = max(max(max(n, s), max(w, e)), c);
    // Headroom either side of the local window: near 0 when the neighbourhood
    // is already at black or at white, which is where ringing would show.
    vec3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, 1e-4), 0.0, 1.0));
    vec3 k = amp * CAS_PEAK;
    vec3 sharp = (c + (n + s + w + e) * k) / (1.0 + 4.0 * k);
    // CAS is adaptive to *clipping*, not to variance, so on its own it gives a
    // near-flat region the strongest boost it has — which on this game's sky
    // means amplifying the dither and the film grain into a visible weave.
    // Gate it on local range so it only works where there is real detail.
    float range = dot(mx - mn, vec3(0.2126, 0.7152, 0.0722));
    float gate = smoothstep(0.004, 0.022, range);
    c = mix(c, clamp(sharp, mn, mx), uSharpen * gate);
  }

  gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}
`;

// ---------------------------------------------------------------------------
// Godray pass
// ---------------------------------------------------------------------------

/**
 * Renders the shaft mask into its own half-resolution target. `needsSwap` is
 * false and it never touches the ping-pong buffers, so toggling it cannot
 * change which composer buffer any later pass reads.
 */
class GodrayPass extends Pass {
  readonly target: THREE.WebGLRenderTarget;
  readonly material: THREE.ShaderMaterial;
  private readonly quad: FullScreenQuad;
  /**
   * Fraction of the composer's (possibly supersampled) size to run at. The
   * system sets this to `0.5 / supersample` so the shaft march stays at half
   * of the *output* resolution however far the scene is supersampled.
   */
  scale = 0.5;

  constructor(width: number, height: number, scale: number) {
    super();
    this.needsSwap = false;
    this.scale = scale;

    this.target = new THREE.WebGLRenderTarget(
      Math.max(2, Math.floor(width * scale)),
      Math.max(2, Math.floor(height * scale)),
      {
        type: THREE.HalfFloatType,
        format: THREE.RGBAFormat,
        depthBuffer: false,
        stencilBuffer: false,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
      },
    );
    this.target.texture.name = 'postfx.godray';

    this.material = new THREE.ShaderMaterial({
      name: 'CosmicGodray',
      uniforms: {
        tDepth: { value: null },
        uSunUv: { value: new THREE.Vector2(0.5, 0.5) },
        uVisible: { value: 0 },
        uAspect: { value: width / Math.max(1, height) },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: GODRAY_FRAG,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });

    this.quad = new FullScreenQuad(this.material);
  }

  setSize(width: number, height: number): void {
    this.target.setSize(
      Math.max(2, Math.floor(width * this.scale)),
      Math.max(2, Math.floor(height * this.scale)),
    );
    this.material.uniforms.uAspect.value = width / Math.max(1, height);
  }

  render(renderer: THREE.WebGLRenderer, _writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget): void {
    this.material.uniforms.tDepth.value = readBuffer.depthTexture;
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(this.target);
    // No clear: the quad writes every texel, and clearing here would inherit
    // whatever clear colour the rest of the frame happened to leave set.
    this.quad.render(renderer);
    renderer.setRenderTarget(prev);
  }

  dispose(): void {
    this.target.dispose();
    this.material.dispose();
    this.quad.dispose();
  }
}

/**
 * GTAO at half resolution. AO is a low-frequency signal and the blend pass
 * upsamples it bilinearly, so this is four times cheaper for no visible loss.
 * The depth it reads is still the full-resolution scene depth.
 *
 * `scale` is set by the system to `0.5 / supersample`, so supersampling the
 * scene does not silently make the AO pass more expensive too.
 */
class ScaledGTAOPass extends GTAOPass {
  scale = 0.5;

  setSize(width: number, height: number): void {
    super.setSize(
      Math.max(2, Math.round(width * this.scale)),
      Math.max(2, Math.round(height * this.scale)),
    );
  }

  render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
    deltaTime: number,
    maskActive: boolean,
  ): void {
    // The g-buffer step calls renderer.render again, and three re-renders every
    // shadow map on each such call. The sun's map was drawn for this frame by
    // RenderPass moments ago and is still valid, so hold it: otherwise a 3072
    // shadow map is rasterised twice a frame to produce a normal buffer that
    // does not read shadows at all.
    const autoUpdate = renderer.shadowMap.autoUpdate;
    renderer.shadowMap.autoUpdate = false;
    try {
      super.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
    } finally {
      renderer.shadowMap.autoUpdate = autoUpdate;
    }
  }
}

/**
 * `UnrealBloomPass` with the bright-pass swapped for `BLOOM_HIGHPASS_FRAG`.
 *
 * The base class writes `tDiffuse` and `luminosityThreshold` into
 * `highPassUniforms` every frame and then renders whatever material is in
 * `materialHighPassFilter`, so sharing that same uniform object keeps the
 * replacement in step with `this.threshold` for free. The base `dispose()` does
 * not free the bright-pass material (it never had a reason to — it owns it and
 * leaks it), so this class frees both.
 */
class SoftKneeBloomPass extends UnrealBloomPass {
  private readonly softHighPass: THREE.ShaderMaterial;

  constructor(resolution: THREE.Vector2, strength: number, radius: number, threshold: number) {
    super(resolution, strength, radius, threshold);

    const uniforms = this.highPassUniforms as Record<string, THREE.IUniform>;
    uniforms.uKnee = { value: BLOOM_KNEE };
    uniforms.uClamp = { value: BLOOM_SOURCE_CLAMP };

    const material = new THREE.ShaderMaterial({
      name: 'CosmicBloomHighPass',
      uniforms,
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: BLOOM_HIGHPASS_FRAG,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });

    const replaced = this.materialHighPassFilter;
    this.materialHighPassFilter = material;
    this.softHighPass = material;
    replaced.dispose();
  }

  dispose(): void {
    super.dispose();
    this.softHighPass.dispose();
  }
}

/**
 * Temporal accumulation pass.
 *
 * Owns two history targets and ping-pongs between them, so the blend never
 * reads the texture it is writing. `needsSwap` is false and neither composer
 * buffer is touched: the result is published as `output` and picked up by
 * `ResolvePass`, which avoids the extra full-screen copy that writing back
 * into the ping-pong would cost.
 *
 * The targets are 8-bit. Everything downstream of `OutputPass` is already
 * sRGB-encoded 0..1 — the same values, in the same encoding, that reach the
 * back buffer — so a half-float history would spend 26 MB a buffer storing
 * precision the display cannot show, and the 1/255 floor on the clip extent
 * below is written against exactly this quantisation.
 */
class TAAPass extends Pass {
  readonly material: THREE.ShaderMaterial;
  private readonly targets: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  private readonly quad: FullScreenQuad;
  /** Index of the target holding the most recent result. */
  private index = 0;
  /** False until a first frame has been written, and after any resize. */
  private valid = false;

  constructor(width: number, height: number) {
    super();
    this.needsSwap = false;

    const make = (i: number): THREE.WebGLRenderTarget => {
      const rt = new THREE.WebGLRenderTarget(width, height, {
        type: THREE.UnsignedByteType,
        format: THREE.RGBAFormat,
        depthBuffer: false,
        stencilBuffer: false,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
      });
      rt.texture.name = `postfx.taa${i}`;
      return rt;
    };
    this.targets = [make(0), make(1)];

    this.material = new THREE.ShaderMaterial({
      name: 'CosmicTAA',
      uniforms: {
        tDiffuse: { value: null },
        tHistory: { value: null },
        uTexel: { value: new THREE.Vector2(1 / width, 1 / height) },
        uFeedback: { value: 0 },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: TAA_FRAG,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    this.quad = new FullScreenQuad(this.material);
  }

  /** Texture carrying the accumulated frame. Valid after `render`. */
  get output(): THREE.Texture {
    return this.targets[this.index].texture;
  }

  /** History weight for the next frame; 0 discards it. */
  set feedback(v: number) {
    this.material.uniforms.uFeedback.value = this.valid ? v : 0;
  }

  /** Notified with the accumulated texture each time a frame is written. */
  onOutput: ((texture: THREE.Texture) => void) | null = null;

  /** Throws the history away — after a resize, or a camera teleport. */
  invalidate(): void {
    this.valid = false;
    this.material.uniforms.uFeedback.value = 0;
  }

  setSize(width: number, height: number): void {
    this.targets[0].setSize(width, height);
    this.targets[1].setSize(width, height);
    (this.material.uniforms.uTexel.value as THREE.Vector2).set(1 / width, 1 / height);
    this.invalidate();
  }

  render(
    renderer: THREE.WebGLRenderer,
    _writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ): void {
    const next = 1 - this.index;
    this.material.uniforms.tDiffuse.value = readBuffer.texture;
    this.material.uniforms.tHistory.value = this.targets[this.index].texture;

    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(this.targets[next]);
    this.quad.render(renderer);
    renderer.setRenderTarget(prev);

    this.index = next;
    this.valid = true;
    this.onOutput?.(this.targets[next].texture);
  }

  dispose(): void {
    this.targets[0].dispose();
    this.targets[1].dispose();
    this.material.dispose();
    this.quad.dispose();
  }
}

/**
 * Final resolve. Owns the only draw that touches the default framebuffer.
 */
class ResolvePass extends Pass {
  readonly material: THREE.ShaderMaterial;
  private readonly quad: FullScreenQuad;
  /**
   * When set, this is sampled instead of the composer's read buffer. TAA
   * publishes its accumulation target through it, since that pass deliberately
   * stays outside the ping-pong.
   */
  source: THREE.Texture | null = null;

  constructor(outWidth: number, outHeight: number) {
    super();
    this.material = new THREE.ShaderMaterial({
      name: 'CosmicResolve',
      uniforms: {
        tDiffuse: { value: null },
        uDstTexel: { value: new THREE.Vector2(1 / outWidth, 1 / outHeight) },
        uSharpen: { value: 0 },
        uResolve: { value: 0 },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: RESOLVE_FRAG,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    this.quad = new FullScreenQuad(this.material);
  }

  /** Output (back-buffer) size, which is *not* the composer's size. */
  setOutputSize(width: number, height: number): void {
    (this.material.uniforms.uDstTexel.value as THREE.Vector2).set(1 / width, 1 / height);
  }

  render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ): void {
    this.material.uniforms.tDiffuse.value = this.source ?? readBuffer.texture;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.quad.render(renderer);
  }

  dispose(): void {
    this.material.dispose();
    this.quad.dispose();
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Turns an sRGB hex into a *neutral-preserving* tint multiplier: the hue of
 * the colour with its luminance divided out, blended `amount` of the way from
 * white. Multiplying by it shifts hue without changing exposure.
 */
function tintMultiplier(hex: number, amount: number): THREE.Color {
  const c = new THREE.Color().setHex(hex, THREE.SRGBColorSpace);
  const l = Math.max(1e-4, c.r * 0.2126 + c.g * 0.7152 + c.b * 0.0722);
  c.multiplyScalar(1 / l);
  return new THREE.Color(
    THREE.MathUtils.lerp(1, c.r, amount),
    THREE.MathUtils.lerp(1, c.g, amount),
    THREE.MathUtils.lerp(1, c.b, amount),
  );
}

let warned = new Set<string>();
function warnOnce(key: string, err: unknown): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[postfx] ${key} unavailable — continuing without it`, err);
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export class PostFXSystem implements System {
  readonly name = 'postfx';

  private ctx!: GameContext;

  private composer: EffectComposer | null = null;
  private renderPass: RenderPass | null = null;
  private godrayPass: GodrayPass | null = null;
  private gtaoPass: GTAOPass | null = null;
  private bloomPass: UnrealBloomPass | null = null;
  private compositePass: ShaderPass | null = null;
  private smaaPass: SMAAPass | null = null;
  private taaPass: TAAPass | null = null;
  private outputPass: OutputPass | null = null;
  private resolvePass: ResolvePass | null = null;

  private sceneDepth: THREE.DepthTexture | null = null;

  /** Output (device-pixel) size — what actually reaches the back buffer. */
  private width = 0;
  private height = 0;
  private pixelRatio = 1;

  /** Internal, supersampled size everything before ResolvePass runs at. */
  private renderWidth = 0;
  private renderHeight = 0;
  private supersample = 1;

  // scratch — never allocate per frame
  private readonly tmpSize = new THREE.Vector2();
  private readonly sunWorld = new THREE.Vector3();
  private readonly sunNdc = new THREE.Vector3();
  private readonly camForward = new THREE.Vector3();
  private readonly prevRot = new THREE.Matrix4();
  private readonly curRot = new THREE.Matrix4();
  private readonly relRot4 = new THREE.Matrix4();
  private readonly relRot3 = new THREE.Matrix3();
  private prevRotValid = false;
  private readonly godrayLow = new THREE.Color().setHex(GODRAY_LOW_HEX, THREE.SRGBColorSpace);
  private readonly godrayHigh = new THREE.Color().setHex(GODRAY_HIGH_HEX, THREE.SRGBColorSpace);

  // TAA scratch / state — also never allocated per frame.
  private readonly baseProj = new THREE.Matrix4();
  private readonly baseProjInv = new THREE.Matrix4();
  private readonly prevCamPos = new THREE.Vector3();
  private readonly prevForward = new THREE.Vector3();
  private readonly tmpVec = new THREE.Vector3();
  private jitterIndex = 0;
  private jitterActive = false;
  private prevCamValid = false;
  private stillFrames = 0;
  /** Distance from the camera to the ground it is framing, this frame. */
  private frameViewDist = 60;

  // -------------------------------------------------------------------------

  init(ctx: GameContext): void {
    this.ctx = ctx;
    // With a composer in play, auto-reset would clear the counters on every
    // internal pass and leave `renderer.info` reporting a single fullscreen
    // quad. We own the frame, so we own the reset: it happens once, just
    // before the scene render, and the totals then cover the whole frame.
    ctx.renderer.info.autoReset = false;
    this.readSize();
    this.build();
  }

  /** Distance from frame centre to a corner in the vignette's aspect space. */
  private cornerDist(): number {
    const a = this.width / Math.max(1, this.height);
    return 0.5 * Math.sqrt(a * a + 1);
  }

  /**
   * Supersample factor for the current preset, reduced until the internal
   * buffer fits under MAX_RENDER_PIXELS.
   */
  private scaleFor(preset: QualitySettings['preset'], w: number, h: number): number {
    const want = RENDER_SCALE[preset] ?? 1;
    if (want <= 1) return 1;
    const fit = Math.sqrt(MAX_RENDER_PIXELS / Math.max(1, w * h));
    return Math.max(1, Math.min(want, fit));
  }

  private readSize(): void {
    const r = this.ctx.renderer;
    r.getSize(this.tmpSize);
    this.pixelRatio = r.getPixelRatio();
    this.width = Math.max(2, Math.floor(this.tmpSize.x * this.pixelRatio));
    this.height = Math.max(2, Math.floor(this.tmpSize.y * this.pixelRatio));

    const preset = this.ctx.state.quality.preset;
    this.supersample = this.scaleFor(preset, this.width, this.height);
    this.renderWidth = Math.max(2, Math.round(this.width * this.supersample));
    this.renderHeight = Math.max(2, Math.round(this.height * this.supersample));
  }

  /** Fraction of composer size the half-res passes should run at. */
  private auxScale(): number {
    return 0.5 / this.supersample;
  }

  // --- construction --------------------------------------------------------

  private build(): void {
    const { renderer, scene, camera } = this.ctx;
    const rw = this.renderWidth;
    const rh = this.renderHeight;

    let composer: EffectComposer;
    try {
      // HalfFloat everywhere so bloom, godrays and the grade all have real
      // headroom above 1.0 before OutputPass tonemaps.
      const rt = new THREE.WebGLRenderTarget(rw, rh, {
        type: THREE.HalfFloatType,
        format: THREE.RGBAFormat,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        depthBuffer: true,
        stencilBuffer: false,
      });
      rt.texture.name = 'postfx.rt1';
      composer = new EffectComposer(renderer, rt);
      composer.renderToScreen = true;

      // The scene is always rendered into renderTarget2 (see `update`, which
      // pins the buffers), so that is the one that carries the depth texture.
      const depth = new THREE.DepthTexture(rw, rh);
      depth.format = THREE.DepthFormat;
      depth.type = THREE.UnsignedIntType;
      depth.minFilter = THREE.NearestFilter;
      depth.magFilter = THREE.NearestFilter;
      depth.name = 'postfx.depth';
      composer.renderTarget2.depthTexture = depth;
      this.sceneDepth = depth;
    } catch (err) {
      warnOnce('EffectComposer', err);
      this.composer = null;
      return;
    }

    this.composer = composer;

    // 1 — scene
    this.renderPass = new RenderPass(scene, camera);
    composer.addPass(this.renderPass);

    // 2 — godrays (own target, no swap)
    try {
      this.godrayPass = new GodrayPass(rw, rh, this.auxScale());
      composer.addPass(this.godrayPass);
    } catch (err) {
      warnOnce('GodrayPass', err);
      this.godrayPass = null;
    }

    // 3 — ambient occlusion
    try {
      const aux = this.auxScale();
      const gtao = new ScaledGTAOPass(scene, camera, Math.round(rw * aux), Math.round(rh * aux));
      gtao.scale = aux;
      // GTAO renders its own half-res normal+depth g-buffer rather than being
      // handed the scene depth texture.
      //
      // Sharing the depth looks like the free option — it is one fullscreen
      // pass instead of a second scene traversal — but it forces the shader
      // down its reconstruct-normals-from-depth path, and this camera has a
      // 0.5 m near plane against a 6000 m far plane. At the ~130 m the ground
      // actually sits at, one step of a 24-bit depth buffer is about 7 mm,
      // while the second-difference the reconstruction takes across adjacent
      // texels is smaller than that. The normals it recovers are quantisation
      // noise, every horizon search fails, and the AO buffer comes back
      // uniformly white — which is exactly what it was doing: rides, boulders
      // and mesa feet had no contact darkening under them at all. Packed
      // view-space normals from a MeshNormalMaterial pass do not care about
      // depth precision. The extra pass is ~25 draw calls against a 400 budget
      // the scene is nowhere near spending.
      gtao.updateGtaoMaterial({
        radius: AO_RADIUS_MIN,
        distanceExponent: 1.0,
        thickness: AO_RADIUS_MIN * AO_THICKNESS_FACTOR,
        distanceFallOff: 1.0,
        scale: AO_SCALE,
        samples: 16,
        screenSpaceRadius: false,
      });
      gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 4, samples: 16 });
      gtao.blendIntensity = AO_BLEND;
      gtao.output = GTAOPass.OUTPUT.Default;
      this.gtaoPass = gtao;
      composer.addPass(gtao);
    } catch (err) {
      warnOnce('GTAOPass', err);
      this.gtaoPass = null;
    }

    // 4 — bloom
    try {
      const bloom = new SoftKneeBloomPass(
        new THREE.Vector2(rw, rh),
        BLOOM_STRENGTH,
        BLOOM_RADIUS,
        BLOOM_THRESHOLD,
      );
      this.bloomPass = bloom;
      composer.addPass(bloom);
    } catch (err) {
      warnOnce('UnrealBloomPass', err);
      this.bloomPass = null;
    }

    // 5 — the grade
    const composite = new ShaderPass({
      name: 'CosmicComposite',
      uniforms: {
        tDiffuse: { value: null },
        tGodray: { value: null },
        uTexel: { value: new THREE.Vector2(1 / rw, 1 / rh) },
        uAspect: { value: rw / rh },
        uTime: { value: 0 },
        // uTexel is a *render* texel, so the aberration has to be counted in
        // render texels to keep a constant magnitude on screen.
        uCA: { value: CA_PIXELS * this.supersample },
        uGrain: { value: GRAIN_STRENGTH },
        uNoiseScale: { value: 1 / this.supersample },
        uVignette: { value: VIGNETTE_STRENGTH },
        uContrast: { value: CONTRAST_AMOUNT },
        uPivot: { value: CONTRAST_PIVOT },
        uCornerDist: { value: this.cornerDist() },
        uShadowTint: { value: tintMultiplier(SHADOW_TINT_HEX, SHADOW_TINT_AMOUNT) },
        uHighlightTint: { value: tintMultiplier(HIGHLIGHT_TINT_HEX, HIGHLIGHT_TINT_AMOUNT) },
        uGodray: { value: 0 },
        uGodrayTint: { value: new THREE.Color(1, 1, 1) },
        uMotionAmount: { value: 0 },
        uProj: { value: new THREE.Matrix4() },
        uProjInv: { value: new THREE.Matrix4() },
        uRotRel: { value: new THREE.Matrix3() },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: COMPOSITE_FRAG,
    });
    composite.material.toneMapped = false;
    this.compositePass = composite;
    if (this.godrayPass) composite.uniforms.tGodray.value = this.godrayPass.target.texture;
    composer.addPass(composite);

    // 6 — ACES + sRGB.
    this.outputPass = new OutputPass();
    composer.addPass(this.outputPass);

    // 7 — SMAA, *after* the tonemap.
    //
    // This ordering is not cosmetic. SMAA's edge detector thresholds a raw
    // colour delta at 0.1 and its blend averages the values it is handed. Fed
    // linear HDR that is wrong twice over: a ridge sitting at 0.03 against a
    // basin at 0.02 is nine tenths of a stop apart on screen but only 0.01
    // apart in the buffer, so no edge is detected at all and the silhouette
    // stays as a bare polygonal staircase; and where an edge *is* found — the
    // horizon, against a sky an order of magnitude brighter — averaging in
    // linear then tonemapping pulls the blended pixel almost all the way to
    // the sky value, which moves the edge instead of softening it. Running
    // after OutputPass puts SMAA on the 0..1 perceptual values it was
    // designed for, which is where its thresholds mean what they say.
    try {
      this.smaaPass = new SMAAPass(rw, rh);
      composer.addPass(this.smaaPass);
    } catch (err) {
      warnOnce('SMAAPass', err);
      this.smaaPass = null;
    }

    // 8 — temporal accumulation, on the antialiased display-referred image.
    //
    // After SMAA rather than before it: the two are complementary — SMAA
    // reshapes the edges it can find in one frame, TAA supplies the extra
    // samples for the sub-pixel geometry it cannot — and running the temporal
    // stage second means it also stabilises SMAA's own blend weights, which
    // otherwise flip frame to frame on a shimmering spoke.
    try {
      const taa = new TAAPass(rw, rh);
      // The accumulation ping-pongs, so which texture carries the frame is only
      // known once it has been written. Handing it straight to the resolve as
      // it lands keeps that detail inside the pass. Allocated once, here.
      taa.onOutput = (tex) => {
        if (this.resolvePass) this.resolvePass.source = tex;
      };
      this.taaPass = taa;
      composer.addPass(taa);
    } catch (err) {
      warnOnce('TAAPass', err);
      this.taaPass = null;
    }

    // 9 — resolve to the back buffer, last and only.
    const resolve = new ResolvePass(this.width, this.height);
    resolve.material.uniforms.uResolve.value = this.supersample > 1.001 ? 1 : 0;
    resolve.material.uniforms.uSharpen.value = SHARPEN_STRENGTH[this.ctx.state.quality.preset] ?? 0;
    this.resolvePass = resolve;
    composer.addPass(resolve);

    // EffectComposer takes a size and multiplies by its own pixel ratio.
    // Constructing it from an explicit target leaves it believing the device
    // size is that size, which double-counts the ratio for every pass added
    // above. Restate it once, now that the chain is complete — in already-
    // resolved integer pixels, with the ratio pinned to 1, so a fractional
    // supersample can never produce a fractional render-target extent.
    composer.setPixelRatio(1);
    composer.setSize(rw, rh);
  }

  // --- per-frame -----------------------------------------------------------

  update(dt: number, ctx: GameContext): void {
    const { renderer, scene, camera, state } = ctx;

    this.syncSize();
    renderer.info.reset();

    // `low` falls back to a plain forward render: no composer, no extra
    // targets touched. Tone mapping is then applied by the materials, which is
    // the same ACES curve OutputPass would have applied.
    if (!this.composer || state.quality.preset === 'low') {
      renderer.setRenderTarget(null);
      renderer.render(scene, camera);
      this.prevRotValid = false;
      this.prevCamValid = false;
      this.taaPass?.invalidate();
      return;
    }

    const q = state.quality;
    if (this.gtaoPass) this.gtaoPass.enabled = q.ssao;
    if (this.bloomPass) this.bloomPass.enabled = q.bloom;
    if (this.resolvePass) {
      this.resolvePass.material.uniforms.uSharpen.value = SHARPEN_STRENGTH[q.preset] ?? 0;
    }

    this.frameViewDist = this.viewDistance(ctx);

    this.updateSun(ctx);
    this.updateAO(ctx);
    this.updateComposite(dt, ctx);
    this.updateTAA(ctx);

    // Pin the ping-pong so the scene always lands in renderTarget2 — the one
    // carrying the depth texture — whatever combination of passes is enabled.
    this.composer.readBuffer = this.composer.renderTarget2;
    this.composer.writeBuffer = this.composer.renderTarget1;
    // Nothing published this frame yet; the TAA pass fills it back in as it
    // writes, so a frame where that pass is missing falls back to the buffer.
    if (this.resolvePass) this.resolvePass.source = null;

    this.applyJitter(camera);
    try {
      this.composer.render(dt);
    } finally {
      // Restore before anything else can read it: `CameraRig` only rebuilds the
      // projection when near/far/aspect change, so a jitter left behind would
      // accumulate frame on frame into a real, growing frustum offset.
      this.clearJitter(camera);
    }
  }

  /**
   * Distance from the camera to the ground it is framing — where its forward
   * ray meets y = 0, clamped. For a tycoon rig that is where most of the frame
   * actually sits, and both the AO radius and the TAA motion estimate are
   * scaled by it.
   */
  private viewDistance(ctx: GameContext): number {
    const cam = ctx.camera;
    cam.getWorldDirection(this.camForward);
    let dist = 60;
    if (this.camForward.y < -0.05 && cam.position.y > 0) {
      dist = -cam.position.y / this.camForward.y;
    }
    return THREE.MathUtils.clamp(dist, 4, 600);
  }

  /**
   * Chooses the history weight, and advances the jitter.
   *
   * With no velocity buffer the only defence against smear on a moving camera
   * is to stop trusting the history, so the weight is driven by an estimate of
   * how far the frame moved in *pixels* — rotation times the focal length in
   * pixels, plus translation over the framing distance. A parked camera then
   * keeps converging past the two-frame blend, because every extra still frame
   * is another Halton sample of the same image and there is nothing for the
   * clip to reject.
   */
  private updateTAA(ctx: GameContext): void {
    const taa = this.taaPass;
    if (!taa) return;

    const cam = ctx.camera;
    // camForward is this frame's, set by viewDistance() just above.
    const focalPx = this.renderHeight / (2 * Math.tan((cam.fov * Math.PI) / 360));

    let motionPx = Number.POSITIVE_INFINITY;
    if (this.prevCamValid) {
      const cos = THREE.MathUtils.clamp(this.camForward.dot(this.prevForward), -1, 1);
      const swing = Math.acos(cos);
      const move = this.tmpVec.copy(cam.position).sub(this.prevCamPos).length();
      motionPx = (swing + move / Math.max(this.frameViewDist, 1)) * focalPx;
    }
    this.prevForward.copy(this.camForward);
    this.prevCamPos.copy(cam.position);
    this.prevCamValid = true;

    if (motionPx > TAA_STILL_PX) this.stillFrames = 0;
    else this.stillFrames = Math.min(this.stillFrames + 1, 16);

    const steady = Math.min(
      TAA_FEEDBACK_MIN + this.stillFrames * TAA_FEEDBACK_RAMP,
      TAA_FEEDBACK_MAX,
    );
    const moving = THREE.MathUtils.smoothstep(motionPx, TAA_STILL_PX, TAA_MOVE_PX);
    taa.feedback = steady * (1 - moving);
  }

  /**
   * Offsets the projection by a sub-pixel amount, in *internal* pixels.
   *
   * Adding to elements 8 and 9 shears the frustum, which for a perspective
   * matrix is a pure NDC translation of the projected result — the near/far
   * planes, the FOV and the depth distribution are all untouched, so nothing
   * downstream (GTAO's g-buffer, the shadow map, culling) sees anything but a
   * camera that moved a third of a pixel.
   */
  private applyJitter(camera: THREE.PerspectiveCamera): void {
    if (!this.taaPass) return;
    const [jx, jy] = JITTER[this.jitterIndex];
    this.jitterIndex = (this.jitterIndex + 1) % JITTER.length;

    this.baseProj.copy(camera.projectionMatrix);
    this.baseProjInv.copy(camera.projectionMatrixInverse);

    const e = camera.projectionMatrix.elements;
    e[8] += (2 * jx) / this.renderWidth;
    e[9] += (2 * jy) / this.renderHeight;
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    this.jitterActive = true;
  }

  private clearJitter(camera: THREE.PerspectiveCamera): void {
    if (!this.jitterActive) return;
    camera.projectionMatrix.copy(this.baseProj);
    camera.projectionMatrixInverse.copy(this.baseProjInv);
    this.jitterActive = false;
  }

  /** Projects the sun and decides how much shaft energy the frame gets. */
  private updateSun(ctx: GameContext): void {
    const composite = this.compositePass;
    if (!composite) return;

    const day = ctx.state.clock.dayFraction;
    const dir = sunDirection(day);
    ctx.camera.getWorldDirection(this.camForward);

    const facing = this.camForward.dot(dir);
    const above = sunAboveHorizon(day);

    let visible = 0;
    let uvx = 0.5;
    let uvy = 0.5;

    if (facing > 0.0 && above > 0.001) {
      this.sunWorld.copy(ctx.camera.position).addScaledVector(dir, 3000);
      this.sunNdc.copy(this.sunWorld).project(ctx.camera);
      uvx = this.sunNdc.x * 0.5 + 0.5;
      uvy = this.sunNdc.y * 0.5 + 0.5;
      const edge = Math.max(Math.abs(this.sunNdc.x), Math.abs(this.sunNdc.y));
      // A sun just outside the frame still throws shafts in from the edge —
      // which matters here, because the tycoon camera spends most of its life
      // pitched down with the sun above the top of the screen. Fades to
      // nothing about one screen out.
      const onScreen = 1 - THREE.MathUtils.smoothstep(edge, 1.0, 2.4);
      visible = onScreen * above * THREE.MathUtils.smoothstep(facing, 0.05, 0.45);
    }

    const weather = ctx.state.weather;
    if (weather.kind === 'dust') visible *= 1 + 0.5 * weather.intensity;
    else if (weather.kind === 'eclipse') visible *= 1 - 0.85 * weather.intensity;

    const godray = this.godrayPass;
    if (godray) {
      godray.enabled = visible > 0.002;
      const u = godray.material.uniforms;
      (u.uSunUv.value as THREE.Vector2).set(uvx, uvy);
      u.uVisible.value = Math.min(visible, 1.5);
    }
    composite.uniforms.uGodray.value = godray && godray.enabled ? GODRAY_STRENGTH : 0;

    // Shafts inherit the sun's own colour: amber on the horizon, cream high up.
    const warm = 1 - THREE.MathUtils.smoothstep(Math.max(0, dir.y), 0.05, 0.55);
    const tint = composite.uniforms.uGodrayTint.value as THREE.Color;
    tint.copy(this.godrayHigh).lerp(this.godrayLow, warm);
  }

  /**
   * Retunes the AO radius to the camera's working distance.
   *
   * The distance used is where the camera's forward ray meets the ground
   * plane, clamped — that is the depth most of the frame actually sits at for
   * a tycoon camera, which spends its whole life pitched down at terrain. A
   * radius proportional to it keeps the AO the same size *on screen* from a
   * 16 m crowd shot to a 165 m establishing shot, instead of vanishing into
   * sub-pixel noise the moment the camera pulls back.
   */
  private updateAO(ctx: GameContext): void {
    const gtao = this.gtaoPass;
    if (!gtao || !gtao.enabled) return;

    const radius = THREE.MathUtils.clamp(
      this.frameViewDist * AO_RADIUS_PER_METRE,
      AO_RADIUS_MIN,
      AO_RADIUS_MAX,
    );
    const u = gtao.gtaoMaterial.uniforms;
    // Plain uniform writes — no shader recompile, unlike updateGtaoMaterial.
    u.radius.value = radius;
    u.thickness.value = radius * AO_THICKNESS_FACTOR;
  }

  private updateComposite(dt: number, ctx: GameContext): void {
    const composite = this.compositePass;
    if (!composite) return;
    const u = composite.uniforms;

    u.uTime.value = ctx.state.renderTime;

    // --- rotational motion blur -------------------------------------------
    const camera = ctx.camera;
    this.curRot.extractRotation(camera.matrixWorld);
    let amount = 0;
    if (ctx.state.quality.motionBlur && this.prevRotValid && dt > 1e-5) {
      // relative = prevRot^-1 * curRot, mapping a current view ray to where it
      // sat in the previous frame's view space.
      this.relRot4.copy(this.prevRot).transpose().multiply(this.curRot);
      this.relRot3.setFromMatrix4(this.relRot4);
      // Normalise to a 60 Hz shutter so the smear does not grow when the
      // frame rate drops.
      const norm = THREE.MathUtils.clamp(1 / 60 / dt, 0, 1.5);
      amount = MOTION_SHUTTER * norm;
      // Skip the 5-tap path entirely when the camera is effectively still.
      const swing = Math.abs(this.relRot3.elements[2]) + Math.abs(this.relRot3.elements[5]);
      if (swing * amount < 0.0008) amount = 0;
    }
    u.uMotionAmount.value = amount;
    if (amount > 0) {
      (u.uProj.value as THREE.Matrix4).copy(camera.projectionMatrix);
      (u.uProjInv.value as THREE.Matrix4).copy(camera.projectionMatrixInverse);
      (u.uRotRel.value as THREE.Matrix3).copy(this.relRot3);
    }
    this.prevRot.copy(this.curRot);
    this.prevRotValid = true;
  }

  // --- resize --------------------------------------------------------------

  private syncSize(): void {
    const r = this.ctx.renderer;
    r.getSize(this.tmpSize);
    const pr = r.getPixelRatio();
    const w = Math.max(2, Math.floor(this.tmpSize.x * pr));
    const h = Math.max(2, Math.floor(this.tmpSize.y * pr));

    const preset = this.ctx.state.quality.preset;
    const ss = this.scaleFor(preset, w, h);
    const rw = Math.max(2, Math.round(w * ss));
    const rh = Math.max(2, Math.round(h * ss));

    if (w === this.width && h === this.height && rw === this.renderWidth && rh === this.renderHeight) {
      return;
    }

    this.width = w;
    this.height = h;
    this.pixelRatio = pr;
    this.supersample = ss;
    this.renderWidth = rw;
    this.renderHeight = rh;
    // Every pixel moved; the accumulated history is meaningless and the motion
    // estimate below would read the reframing as a still camera.
    this.stillFrames = 0;
    this.prevCamValid = false;

    const composer = this.composer;
    if (!composer) return;

    // The half-res passes are sized as a fraction of the composer's size, so
    // their fraction has to move with the supersample before the resize runs.
    const aux = this.auxScale();
    if (this.godrayPass) this.godrayPass.scale = aux;
    if (this.gtaoPass instanceof ScaledGTAOPass) this.gtaoPass.scale = aux;

    // Ratio stays pinned at 1 and the size is handed over already resolved, so
    // every registered pass and both HDR targets land on integer extents. The
    // old GPU allocations are released by RenderTarget.setSize -> dispose.
    composer.setPixelRatio(1);
    composer.setSize(rw, rh);

    if (this.sceneDepth) {
      // WebGLTextures re-uploads the depth attachment from the target's size,
      // but keep the CPU-side image in step so nothing reads a stale extent.
      this.sceneDepth.image.width = rw;
      this.sceneDepth.image.height = rh;
      this.sceneDepth.needsUpdate = true;
    }

    if (this.compositePass) {
      (this.compositePass.uniforms.uTexel.value as THREE.Vector2).set(1 / rw, 1 / rh);
      this.compositePass.uniforms.uAspect.value = rw / rh;
      this.compositePass.uniforms.uCornerDist.value = this.cornerDist();
      this.compositePass.uniforms.uCA.value = CA_PIXELS * ss;
      this.compositePass.uniforms.uNoiseScale.value = 1 / ss;
    }

    if (this.resolvePass) {
      this.resolvePass.setOutputSize(w, h);
      this.resolvePass.material.uniforms.uResolve.value = ss > 1.001 ? 1 : 0;
    }
  }

  // -------------------------------------------------------------------------

  dispose(): void {
    this.godrayPass?.dispose();
    this.gtaoPass?.dispose();
    this.bloomPass?.dispose();
    this.compositePass?.dispose();
    this.smaaPass?.dispose();
    if (this.taaPass) {
      this.taaPass.onOutput = null;
      this.taaPass.dispose();
    }
    this.outputPass?.dispose();
    if (this.resolvePass) {
      this.resolvePass.source = null;
      this.resolvePass.dispose();
    }

    if (this.composer) {
      this.composer.renderTarget1.dispose();
      this.composer.renderTarget2.dispose();
      this.composer.copyPass.dispose();
      this.composer.passes.length = 0;
    }

    this.sceneDepth?.dispose();
    this.sceneDepth = null;

    this.composer = null;
    this.renderPass = null;
    this.godrayPass = null;
    this.gtaoPass = null;
    this.bloomPass = null;
    this.compositePass = null;
    this.smaaPass = null;
    this.taaPass = null;
    this.outputPass = null;
    this.resolvePass = null;
    this.prevCamValid = false;
    this.stillFrames = 0;
    warned = new Set<string>();
  }
}
