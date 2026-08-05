/**
 * Cosmic Theme Park — sky GLSL.
 *
 * Everything the skydome draws lives here as GLSL source strings so that
 * `Sky.ts` stays readable TypeScript. Three shader programs total:
 *
 *   NEBULA_BAKE_*  one-off pass that renders the twice-domain-warped fBm nebula
 *                  into a cube render target. Nine fBm evaluations per pixel is
 *                  far too expensive to pay every frame at 1600x900, but it is
 *                  nothing at all when it is paid once across six frames into a
 *                  512^2 cube. The dome then costs a single `textureCube`.
 *   SKY_*          the dome itself: gradient, nebula lookup, sun disc, gas
 *                  giant with banded atmosphere + storm + terminator, ring
 *                  system with planet shadow, and two moons. One draw call.
 *   STAR_*         7k instanced points with magnitude-correct brightness,
 *                  temperature tint and per-star twinkle.
 *   AURORA_*       additive curtain ribbons driven by the weather system.
 *
 * Colour discipline: every colour arriving here as a uniform is already in the
 * renderer's *linear* working space (three converts sRGB hex on `Color.setHex`),
 * so the shaders only ever do linear-space maths. The dome closes with three's
 * tonemapping / colour-space / dithering chunks so it matches the rest of the
 * scene exactly and never bands across the huge, very dark gradients.
 */

// ---------------------------------------------------------------------------
// Shared noise
// ---------------------------------------------------------------------------

/** Hash + value noise, 2D and 3D. Cheap enough for a bake, tight enough to mip. */
const NOISE = /* glsl */ `
float hash13(vec3 p3) {
  p3 = fract(p3 * 0.1031);
  p3 += dot(p3, p3.zyx + 31.32);
  return fract((p3.x + p3.y) * p3.z);
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float vnoise3(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  float n000 = hash13(i);
  float n100 = hash13(i + vec3(1.0, 0.0, 0.0));
  float n010 = hash13(i + vec3(0.0, 1.0, 0.0));
  float n110 = hash13(i + vec3(1.0, 1.0, 0.0));
  float n001 = hash13(i + vec3(0.0, 0.0, 1.0));
  float n101 = hash13(i + vec3(1.0, 0.0, 1.0));
  float n011 = hash13(i + vec3(0.0, 1.0, 1.0));
  float n111 = hash13(i + vec3(1.0, 1.0, 1.0));
  return mix(
    mix(mix(n000, n100, f.x), mix(n010, n110, f.x), f.y),
    mix(mix(n001, n101, f.x), mix(n011, n111, f.x), f.y),
    f.z);
}

float vnoise2(vec2 x) {
  vec2 i = floor(x);
  vec2 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash12(i);
  float b = hash12(i + vec2(1.0, 0.0));
  float c = hash12(i + vec2(0.0, 1.0));
  float d = hash12(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

/** 4-octave 2D fBm — gas-giant band turbulence. */
float fbm2(vec2 p) {
  float s = 0.0, a = 0.5, n = 0.0;
  for (int i = 0; i < 4; i++) {
    s += a * vnoise2(p);
    n += a;
    p = p * 2.03 + vec2(3.11, 7.73);
    a *= 0.5;
  }
  return s / n;
}
`;

/** 3D fBm at two octave counts — warp field (3) and density field (5). */
const FBM3 = /* glsl */ `
float fbm3lo(vec3 p) {
  float s = 0.0, a = 0.5, n = 0.0;
  for (int i = 0; i < 3; i++) {
    s += a * vnoise3(p);
    n += a;
    p = p * 2.07 + vec3(11.3, 7.7, 5.1);
    a *= 0.5;
  }
  return s / n;
}

float fbm3hi(vec3 p) {
  float s = 0.0, a = 0.5, n = 0.0;
  for (int i = 0; i < 5; i++) {
    s += a * vnoise3(p);
    n += a;
    p = p * 2.02 + vec3(5.7, 13.1, 9.3);
    a *= 0.5;
  }
  return s / n;
}
`;

// ---------------------------------------------------------------------------
// Nebula bake
// ---------------------------------------------------------------------------

export const NEBULA_BAKE_VERT = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

/**
 * Three named masses — a purple lobe, a cyan lobe and a small warm core buried
 * inside the purple — each with its own distance-falloff mask and its own
 * threshold, over a *twice*-warped density field.
 *
 * The warp is the whole trick: `fbm(p + k * (fbm(p) - 0.5))` turns concentric
 * fBm blobs into the sheared, curdled structure that reads as gas. One warp is
 * not enough, though: a single warp field shears the whole sky the same way and
 * the result streaks along one axis (which is exactly what the first pass of
 * this sky did — two vertical smears that read as a lens flare). The second
 * warp here is evaluated in a basis rotated 60 degrees against the first and
 * folded back in, so no direction is preferred and the masses curdle instead of
 * combing.
 *
 * Filaments come from a ridged evaluation of the same warped field, so the
 * wisps sit *inside* the clouds instead of floating over them.
 */
export const NEBULA_BAKE_FRAG = /* glsl */ `
precision highp float;

uniform vec3 uNebA;     // purple  #7b2ff7
uniform vec3 uNebB;     // cyan    #00d4ff
uniform vec3 uNebC;     // warm    #ff5f6d

varying vec3 vDir;

${NOISE}
${FBM3}

// Lobe centres. Purple and cyan overlap along their facing edges (26 degrees
// apart against sigmas of 31 and 25) so the sky reads as one structure with two
// temperatures rather than as two separate blobs, and the warm core sits 7
// degrees off the purple centre, deep inside it.
//
// Elevations matter as much as bearings here. A management-sim camera looks
// *down*: the sky band that survives into a real frame runs from the horizon to
// roughly 30 degrees up, on bearings 7 to 81. Lobes parked at 40+ degrees are
// invisible in every shot the game actually takes — which is exactly why the
// first pass read as two faint streaks. These three sit in frame.
const vec3 LOBE_P = vec3( 0.81380, 0.50000, 0.29620);  // purple, bearing 20, elev 30
const vec3 LOBE_B = vec3( 0.69148, 0.27564, 0.66774);  // cyan,   bearing 44, elev 16
const vec3 LOBE_W = vec3( 0.80782, 0.43837, 0.39400);  // warm core, inside LOBE_P

/** Pole of the faint unresolved band, shared with the star field's galaxy. */
const vec3 GAL_POLE = vec3(0.28, 0.62, -0.73);

/** 60 degrees about a tilted axis — the second warp's basis. */
const mat3 ROT60 = mat3(
   0.58808, -0.20434, -0.78254,
   0.53990,  0.81960,  0.19168,
   0.60220, -0.53524,  0.59232);

float lobe(vec3 d, vec3 axis, float sigma) {
  float a = acos(clamp(dot(d, normalize(axis)), -1.0, 1.0));
  return exp(-(a * a) / (2.0 * sigma * sigma));
}

void main() {
  vec3 d = normalize(vDir);

  // --- twice-warped density ---------------------------------------------
  vec3 p = d * 1.85;
  vec3 q1 = vec3(
    fbm3lo(p),
    fbm3lo(p + vec3(4.2, 1.3, 2.8)),
    fbm3lo(p + vec3(1.7, 9.2, 3.4)));
  vec3 r = ROT60 * (p * 1.63) + vec3(21.7, 5.4, 13.9);
  vec3 q2 = vec3(
    fbm3lo(r),
    fbm3lo(r + vec3(2.9, 6.1, 0.7)),
    fbm3lo(r + vec3(8.3, 3.7, 5.2)));
  vec3 pw = p * 1.22 + 2.35 * (q1 - 0.5) + ROT60 * (1.55 * (q2 - 0.5));

  // Two independent density fields so the purple and cyan gas are different
  // clouds rather than a complement of each other.
  float dP = fbm3hi(pw);
  float dB = fbm3hi(pw * 1.31 + vec3(19.7, 4.3, 11.1));
  float ridged = 1.0 - abs(fbm3hi(pw * 2.15 + vec3(7.7, 2.1, 4.4)) * 2.0 - 1.0);
  float wisp = pow(clamp(ridged, 0.0, 1.0), 3.2);

  // --- per-lobe distance masks -------------------------------------------
  // Generous sigmas: the masses have to occupy a meaningful slice of the sky,
  // but the thresholds below still leave large genuinely dark regions so the
  // nebula reads as an object and not as coloured fog.
  float mP = lobe(d, LOBE_P, 0.55);
  float mB = lobe(d, LOBE_B, 0.44);
  float mW = lobe(d, LOBE_W, 0.185);

  // Threshold + power curve is what turns fBm into gas: everything below the
  // cut is empty space, the curve keeps the falloff soft above it, and each
  // mass gets its own cut so each has its own coastline. The cuts are high on
  // purpose — a nebula that covers the whole sky is fog, not an object, and
  // the star field has to win over most of the dome.
  float cP = pow(clamp(dP * (0.12 + 0.98 * mP) - 0.215, 0.0, 1.0), 1.80);
  float cB = pow(clamp(dB * (0.10 + 1.00 * mB) - 0.215, 0.0, 1.0), 1.90);
  float cW = pow(clamp((dP * 0.55 + wisp * 0.45) * (0.06 + 1.05 * mW) - 0.195, 0.0, 1.0), 1.90);

  // The three authored hexes have wildly different linear luminance — cyan
  // #00d4ff is 4.2x the luminance of purple #7b2ff7 — so the per-lobe gains
  // equalise them. Without this the sky is simply a cyan sky, whatever the
  // palette says.
  vec3 col = vec3(0.0);
  col += uNebA * cP * 3.60;
  col += uNebB * cB * 0.62;
  col += uNebC * cW * 7.20;
  // A little of the warm hex bled through the whole purple mass. #7b2ff7 is
  // 78% blue in linear and on its own it renders as plain navy; this is the
  // emission line that pulls it back to the violet the palette actually names.
  col += uNebC * cP * 0.70;

  // Filaments ride on top of whatever lobe owns the pixel. Kept mostly purple:
  // letting these drift to cyan is the other way this sky turns blue.
  float lobeSum = clamp(mP + mB * 0.90 + mW * 0.80, 0.0, 1.3);
  col += mix(uNebA, uNebB, clamp(dB * 1.6 - 0.55, 0.0, 1.0) * 0.55) * wisp * lobeSum * 0.55;

  // Faint unresolved band along the same great circle the stars crowd, so no
  // quadrant of the sky is dead flat when the camera pans off the lobes.
  float band = pow(clamp(1.0 - abs(dot(d, normalize(GAL_POLE))) * 1.30, 0.0, 1.0), 2.4);
  col += uNebA * band * (0.20 + 0.60 * dB) * 0.55;

  // Fade out below the horizon line — the ground owns that half of the sphere.
  col *= smoothstep(-0.10, 0.10, d.y);

  // Master level. The nebula must sit *behind* the park, not compete with it,
  // but it does have to be an object: the brightest purple lobe lands near
  // 0.030 linear luminance against a 0.008 night horizon band — a ~38/255
  // display value where the bare sky is ~9 — clearly a structure, still an
  // order of magnitude below the park's practicals.
  col *= 0.16;

  gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);
}
`;

// ---------------------------------------------------------------------------
// Sky dome
// ---------------------------------------------------------------------------

export const SKY_VERT = /* glsl */ `
varying vec3 vDir;
void main() {
  // Object space, so the dome's world transform (it rides the camera) has no
  // effect on the image and the same material can be reused for the PMREM bake.
  vDir = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

export const SKY_FRAG = /* glsl */ `
precision highp float;

uniform samplerCube uNebula;
uniform float uNebulaGain;

uniform vec3 uZenith;
uniform vec3 uHorizonNight;
uniform vec3 uHorizonDay;
uniform vec3 uGround;

uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunUp;

/**
 * Direction of the star *as it lights the gas giant and its satellites*.
 * Identical to uSunDir whenever the star is above the local horizon; see
 * planetSunDirection() in Sky.ts for what happens once it sets.
 */
uniform vec3 uPlanetSun;

uniform vec3 uPlanetDir;
uniform vec3 uPlanetAxis;
uniform vec3 uPlanetE1;
uniform vec3 uPlanetE2;
uniform float uPlanetR;      // tan(angular radius)
uniform float uPlanetAng;    // angular radius, radians
uniform float uPlanetSpin;   // radians
uniform vec3 uBandMid;
uniform vec3 uBandDark;
uniform vec3 uBandLight;
uniform vec3 uStorm;
uniform vec3 uRingColor;

uniform vec4 uMoonA;         // xyz = direction, w = tan(angular radius)
uniform vec4 uMoonB;
uniform vec2 uMoonBehind;    // 1 = on the far side of the planet

varying vec3 vDir;

${NOISE}

const float RING_IN  = 1.24;
const float RING_OUT = 1.95;

/** Radial optical density of the ring system, in planet radii. */
float ringDensity(float r) {
  if (r < RING_IN || r > RING_OUT) return 0.0;
  float t = (r - RING_IN) / (RING_OUT - RING_IN);
  float d = smoothstep(0.0, 0.05, t) * (1.0 - smoothstep(0.90, 1.0, t));
  float g1 = (t - 0.55) / 0.045;                 // Cassini-like division
  float g2 = (t - 0.29) / 0.030;
  d *= 1.0 - 0.94 * exp(-g1 * g1);
  d *= 1.0 - 0.60 * exp(-g2 * g2);
  d *= 0.58 + 0.42 * sin(t * 44.0);              // ringlets
  d *= 0.62 + 0.38 * vnoise2(vec2(r * 22.0, 0.5));
  return clamp(d, 0.0, 1.0);
}

/**
 * How much of the planet's shadow cylinder covers a point w (measured from
 * the planet centre). Soft-edged: a hard boolean here reads as a flat wedge
 * painted across the rings, which is the single ugliest thing this shader can
 * do. rp is the planet radius in the same units as w.
 */
float planetShadow(vec3 w, float rp) {
  float s = -dot(w, uPlanetSun);
  if (s <= 0.0) return 1.0;              // sunward side, never shadowed
  float dist = length(w + uPlanetSun * s);
  // Penumbra widens with distance behind the planet, as it does for real.
  float pen = rp * (0.10 + 0.16 * clamp(s / max(rp, 1e-5), 0.0, 3.0));
  return smoothstep(rp - pen, rp + pen, dist);
}

/** Lit disc of a small body at unit distance. Returns rgb + analytic coverage. */
vec4 smallBody(vec3 d, vec4 body, float behind, vec3 albedo) {
  float ang = acos(clamp(dot(d, body.xyz), -1.0, 1.0));
  float R = atan(body.w);
  float aa = max(fwidth(ang), 1e-5);
  float cov = 1.0 - smoothstep(R - aa, R + aa, ang);
  if (cov <= 0.0) return vec4(0.0);
  if (behind > 0.5) {
    // Hidden when it passes behind the gas giant.
    float pang = acos(clamp(dot(d, uPlanetDir), -1.0, 1.0));
    if (pang < uPlanetAng) return vec4(0.0);
  }
  float b = dot(d, body.xyz);
  float t = b - sqrt(max(b * b - (1.0 - body.w * body.w), 0.0));
  vec3 n = normalize(t * d - body.xyz);
  float lam = dot(n, uPlanetSun);
  float lit = smoothstep(-0.05, 0.12, lam);
  vec3 c = albedo * uSunColor * lit * (0.35 + 0.65 * clamp(lam, 0.0, 1.0));
  // Planet-shine on the night side, so a new-phase moon reads as a sphere
  // rather than a hole punched in the sky.
  c += albedo * vec3(0.055, 0.045, 0.038) * (1.0 - lit * 0.7);
  return vec4(c, cov);
}

void main() {
  vec3 d = normalize(vDir);
  float up = d.y;

  // -----------------------------------------------------------------------
  // Deep-space gradient
  // -----------------------------------------------------------------------
  vec3 horizon = mix(uHorizonNight, uHorizonDay, uSunUp);
  vec3 col = mix(horizon, uZenith, pow(clamp(up, 0.0, 1.0), 0.62));

  // A whisper of scatter toward the sun's bearing. This is an airless moon, so
  // it is nearly nothing — just enough to seat the sun in the horizon band.
  vec2 dh = normalize(vec2(d.x, d.z) + 1e-5);
  vec2 sh = normalize(vec2(uSunDir.x, uSunDir.z) + 1e-5);
  float toward = max(0.0, dot(dh, sh));
  col += horizon * 0.32 * pow(toward, 12.0) * (1.0 - smoothstep(0.0, 0.13, up)) * uSunUp;

  // Below the horizon the dome carries the violet ground bounce. The terrain
  // covers this in game; the PMREM does not, which is exactly the point — it is
  // what gives shadowed faces their cold violet fill.
  col = mix(col, uGround, smoothstep(0.01, -0.18, up));

  // -----------------------------------------------------------------------
  // Nebula (pre-baked into a cube; free at runtime)
  // -----------------------------------------------------------------------
  col += textureCube(uNebula, d).rgb * uNebulaGain;

  // -----------------------------------------------------------------------
  // Sun disc — small and hard, no atmospheric bloom of its own.
  // -----------------------------------------------------------------------
  float sd = dot(d, uSunDir);
  float disc = smoothstep(0.9999725, 0.9999895, sd);   // ~0.30 deg across
  col += uSunColor * (disc * 14.0 + pow(max(sd, 0.0), 26000.0) * 2.0);
  col += vec3(1.0, 0.72, 0.42) * pow(max(sd, 0.0), 1500.0) * 0.30;

  // -----------------------------------------------------------------------
  // Gas giant + rings
  // -----------------------------------------------------------------------
  if (dot(d, uPlanetDir) > 0.78) {
    vec3 P = uPlanetDir;                  // centre, at unit distance
    float rp = uPlanetR;

    float b = dot(d, P);
    float det = b * b - (1.0 - rp * rp);
    float tS = b - sqrt(max(det, 0.0));

    float ang = acos(clamp(b, -1.0, 1.0));
    float aa = max(fwidth(ang), 1e-5);
    float cov = 1.0 - smoothstep(uPlanetAng - aa, uPlanetAng + aa, ang);

    // --- rings ----------------------------------------------------------
    vec4 ring = vec4(0.0);
    float tR = -1.0;
    float dn = dot(d, uPlanetAxis);
    if (abs(dn) > 1e-5) {
      tR = dot(P, uPlanetAxis) / dn;
      if (tR > 0.0) {
        vec3 Q = d * tR;
        vec3 w = Q - P;
        float rr = length(w) / rp;
        float dens = ringDensity(rr);
        if (dens > 0.0) {
          // The planet's shadow cylinder falls across the far arc of the ring.
          // This is the detail that sells a ringed body, so it goes deep:
          // 4% of the lit value, lifted only by the planet's own reflected
          // light. planetShadow() keeps the edge soft, with a penumbra that
          // widens with distance behind the planet.
          float shadow = mix(0.04, 1.0, planetShadow(w, rp));
          // Foreshortening: near edge-on we look through more ring.
          float od = dens / max(0.11, abs(dn));
          float alpha = 1.0 - exp(-od * 1.7);
          float face = 0.62 + 0.38 * abs(dot(uPlanetAxis, uPlanetSun));
          float fwd = 0.85 + 0.50 * pow(max(0.0, dot(d, uPlanetSun)), 4.0);
          // Icy blue-white inner ringlets grading to a warmer dusty cream
          // outside, with per-radius variation so it is not one flat band.
          vec3 tint = mix(vec3(0.90, 0.95, 1.04), vec3(1.03, 0.98, 0.90),
                          smoothstep(RING_IN, RING_OUT, rr));
          tint *= 0.88 + 0.24 * vnoise2(vec2(rr * 9.0, 3.0));
          ring = vec4(uRingColor * tint * uSunColor * shadow * face * fwd * 1.30,
                      clamp(alpha, 0.0, 1.0));
        }
      }
    }

    // --- banded atmosphere ----------------------------------------------
    vec4 planet = vec4(0.0);
    if (cov > 0.0) {
      vec3 S = d * tS;
      vec3 n = normalize(S - P);
      float lat = clamp(dot(n, uPlanetAxis), -1.0, 1.0);
      float lon = atan(dot(n, uPlanetE2), dot(n, uPlanetE1)) + uPlanetSpin;

      float turb = fbm2(vec2(lon * 1.9 + uPlanetSpin * 0.7, lat * 6.0));
      float fine = fbm2(vec2(lon * 5.1 - uPlanetSpin * 1.6, lat * 15.0));
      float y = lat * 9.5 + (turb - 0.5) * 2.7 + (fine - 0.5) * 0.9;
      float band = 0.5 + 0.5 * sin(y * 3.14159265);
      float zone = 0.5 + 0.5 * sin(lat * 6.5 + 1.1);

      vec3 pc = mix(uBandDark, uBandMid, smoothstep(0.06, 0.72, band));
      pc = mix(pc, uBandLight, smoothstep(0.62, 1.00, band * (0.45 + 0.70 * zone)));
      pc = mix(pc, uBandLight, smoothstep(0.76, 1.0, abs(lat)) * 0.40);  // pale poles
      // Darken the belt cores so the palette keeps its #b06840 anchor instead
      // of washing to a uniform cream...
      pc *= 0.78 + 0.36 * smoothstep(0.05, 0.65, band);
      // ...but never below 40% of that hex's luminance. Belts that go to mud
      // are what turned this planet into a brown smudge; the whole band set is
      // authored as warm tan and it has to stay warm tan.
      const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);
      float darkFloor = 0.40 * dot(uBandDark, LUMA);
      pc *= max(1.0, darkFloor / max(dot(pc, LUMA), 1e-4));

      // --- great storm ---------------------------------------------------
      float dlon = mod(lon - 1.10 + 3.14159265, 6.28318531) - 3.14159265;
      float cl = sqrt(max(0.05, 1.0 - lat * lat));
      vec2 sv = vec2(dlon * cl / 0.42, (lat + 0.30) / 0.135);
      float sr = length(sv);
      float swirl = fbm2(vec2(atan(sv.y, sv.x) * 2.4 + sr * 3.0 - uPlanetSpin * 2.2, sr * 2.6));
      float storm = 1.0 - smoothstep(0.55, 1.05, sr + (swirl - 0.5) * 0.30);
      pc = mix(pc, uStorm, storm * 0.90);
      pc = mix(pc, uBandLight, smoothstep(0.80, 1.0, 1.0 - abs(sr - 0.85) * 4.0) * 0.35);

      // --- lighting ------------------------------------------------------
      // Phase. This is the whole point of a gas giant in the sky: at deep
      // night it must be a thin lit crescent and at golden hour a warm near-
      // full disc, and the terminator has to be a *line* you can see, not a
      // 30-degree gradient that leaves the disc looking uniformly lit from
      // every direction. A gas giant's terminator is genuinely soft — haze
      // thickens toward the limb — but 20 degrees of penumbra is the whole of
      // that softness, not 90.
      float lam = dot(n, uPlanetSun);
      float term = smoothstep(-0.08, 0.12, lam);
      // Real cosine falloff on top of the terminator, so the disc brightens
      // toward the sub-solar point instead of reading as a flat sticker.
      float lit = term * (0.26 + 0.74 * pow(clamp(lam, 0.0, 1.0), 0.55));
      float ndv = clamp(dot(n, -d), 0.0, 1.0);
      float limb = pow(ndv, 0.34) * (1.0 - 0.35 * pow(1.0 - ndv, 3.0));

      // Ring shadow falling on the cloud tops: march from the surface point
      // toward the star, and see whether that line crosses the ring annulus.
      // ringDensity() carries the Cassini gap and the ringlets, so the shadow
      // arrives on the planet as banded stripes rather than one grey smear.
      float rs = 1.0;
      float den = dot(uPlanetSun, uPlanetAxis);
      if (abs(den) > 1e-3) {
        float sh = dot(P - S, uPlanetAxis) / den;
        if (sh > 0.0) {
          float rr = length((S + uPlanetSun * sh) - P) / rp;
          rs = 1.0 - ringDensity(rr) * 0.88 * smoothstep(0.0, rp * 0.22, sh);
        }
      }

      vec3 lc = pc * uSunColor * (lit * limb * rs) * 1.55;
      // Night-side floor: ring-shine and moonlight, and nothing else. It has
      // to be *small* — 4% of albedo, all in — or the dark hemisphere reads as
      // a lit one and the phase is thrown away. That is precisely what went
      // wrong before: two separate 4-6% terms stacked into a 9% glow that made
      // a crescent look like a full disc.
      // The band structure also all but vanishes on the night side — there is
      // no light there to reveal it — so the albedo flattens toward its own
      // luminance. Full-contrast belts glowing in the dark are the other half
      // of why a crescent can still read as a full disc.
      vec3 nightAlbedo = mix(vec3(dot(pc, LUMA)), pc, 0.35);
      lc += nightAlbedo * mix(vec3(1.0), uRingColor, 0.6)
          * 0.040 * (0.45 + 0.55 * ndv) * (1.0 - 0.62 * term);
      // Warm rim right on the terminator — sells the scale of the thing.
      lc += uBandLight * uSunColor * 0.10
          * smoothstep(0.30, 0.0, abs(lam)) * pow(1.0 - ndv, 1.5);
      planet = vec4(lc, cov);
    }

    // Ring passes in front of the lower limb when its intersection is nearer.
    bool ringFront = tR > 0.0 && (det <= 0.0 || tR < tS);
    if (ringFront) {
      col = mix(col, planet.rgb, planet.a);
      col = mix(col, ring.rgb, ring.a);
    } else {
      col = mix(col, ring.rgb, ring.a);
      col = mix(col, planet.rgb, planet.a);
    }
  }

  // -----------------------------------------------------------------------
  // Moons
  // -----------------------------------------------------------------------
  vec4 mA = smallBody(d, uMoonA, uMoonBehind.x, vec3(0.62, 0.60, 0.68));
  col = mix(col, mA.rgb, mA.a);
  vec4 mB = smallBody(d, uMoonB, uMoonBehind.y, vec3(0.55, 0.50, 0.62));
  col = mix(col, mB.rgb, mB.a);

  gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);

  #include <tonemapping_fragment>
  #include <colorspace_fragment>

  // Triangular-PDF dither in *output* space. The sky is one enormous, very dark
  // gradient; without this it bands into visible onion rings at 8 bits.
  float d1 = hash12(gl_FragCoord.xy);
  float d2 = hash12(gl_FragCoord.yx + 17.31);
  gl_FragColor.rgb += (d1 + d2 - 1.0) * (1.4 / 255.0);
}
`;

// ---------------------------------------------------------------------------
// Stars
// ---------------------------------------------------------------------------

export const STAR_VERT = /* glsl */ `
attribute float aMag;       // 0..1 apparent magnitude ramp
attribute float aTwinkle;   // rate
attribute float aPhase;
attribute vec3 aTint;

uniform float uTime;
uniform float uPixelRatio;
uniform float uDim;         // daylight dimming, never reaches 0

varying vec3 vColor;
varying float vCore;

void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;

  // Scintillation: dim stars shimmer hardest, bright ones barely move.
  float tw = 1.0 + (0.34 - 0.28 * aMag) * sin(uTime * aTwinkle + aPhase)
                 + (0.16 - 0.13 * aMag) * sin(uTime * aTwinkle * 2.37 + aPhase * 1.7);

  float m = aMag * aMag;
  gl_PointSize = uPixelRatio * (1.25 + m * 5.0);
  vCore = m;
  vColor = aTint * (0.055 + m * 2.6) * tw * uDim;
}
`;

export const STAR_FRAG = /* glsl */ `
precision highp float;
varying vec3 vColor;
varying float vCore;

void main() {
  vec2 uv = gl_PointCoord - 0.5;
  float r = length(uv);
  if (r > 0.5) discard;
  float core = exp(-r * r * 34.0);
  float halo = exp(-r * r * 7.0) * 0.30 * vCore;
  // Faint diffraction cross on the handful of genuinely bright stars.
  float cross = max(0.0, 1.0 - abs(uv.x) * 22.0) + max(0.0, 1.0 - abs(uv.y) * 22.0);
  cross *= smoothstep(0.55, 1.0, vCore) * (1.0 - smoothstep(0.1, 0.5, r)) * 0.5;
  gl_FragColor = vec4(vColor * (core + halo + cross), 1.0);

  // Authored in linear like everything else, then converted here so the
  // additive blend lands in the same display space the dome wrote.
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// ---------------------------------------------------------------------------
// Aurora curtains
// ---------------------------------------------------------------------------

export const AURORA_VERT = /* glsl */ `
attribute vec2 aParam;   // x = along the curtain 0..1, y = height 0..1
attribute float aSeed;

uniform float uTime;

varying vec2 vParam;
varying float vSeed;

void main() {
  vec3 p = position;
  vec3 radial = normalize(vec3(p.x, 0.0, p.z));
  float u = aParam.x;

  // Two out-of-phase travelling waves make the curtain fold rather than swing.
  float sway = sin(u * 7.3 + uTime * 0.29 + aSeed * 6.0) * 34.0
             + sin(u * 19.7 - uTime * 0.21 + aSeed * 11.0) * 13.0;
  p += radial * sway * (0.25 + 0.95 * aParam.y);
  p.y += sin(u * 4.1 + uTime * 0.17 + aSeed * 3.0) * 26.0 * aParam.y;

  vParam = aParam;
  vSeed = aSeed;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
}
`;

export const AURORA_FRAG = /* glsl */ `
precision highp float;

uniform float uTime;
uniform float uIntensity;
uniform vec3 uLow;    // cyan, bottom of the curtain
uniform vec3 uHigh;   // magenta, top

varying vec2 vParam;
varying float vSeed;

${NOISE}

void main() {
  float u = vParam.x;
  float v = vParam.y;

  // Two scales of vertical striation. Aurora rays are ragged bundles, not a
  // barcode, so the coarse layer gates the fine one.
  float fine = vnoise2(vec2(u * 240.0 + vSeed * 40.0, uTime * 0.05));
  float mid = vnoise2(vec2(u * 62.0 - vSeed * 17.0, uTime * 0.035 + 4.0));
  float rays = 0.22 + 0.55 * pow(mid, 1.3) + 0.34 * pow(fine, 2.2) * mid;

  // Each column gets its own top, so the curtain has a torn upper edge.
  float top = 0.42 + 0.58 * vnoise2(vec2(u * 11.0 + vSeed * 5.0, uTime * 0.02));
  float body = smoothstep(0.0, 0.05, v) * pow(clamp(1.0 - v / top, 0.0, 1.0), 1.7);
  // Fade the ends so curtains do not terminate in a hard edge.
  body *= smoothstep(0.0, 0.22, u) * (1.0 - smoothstep(0.78, 1.0, u));

  // Cyan foot climbing to magenta, the way an oxygen/nitrogen curtain reads.
  vec3 c = mix(uLow, uHigh, clamp(pow(v / max(top, 0.05), 0.55) * 1.35 - 0.16, 0.0, 1.0));
  float a = body * rays * uIntensity * 0.55;
  gl_FragColor = vec4(c * a, 1.0);

  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;
