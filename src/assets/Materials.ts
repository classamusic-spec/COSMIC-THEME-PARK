/**
 * Cosmic Theme Park — procedural material + texture library.
 *
 * Everything here is generated at runtime: there are no image files anywhere in
 * the project. Each surface family gets a real PBR set —
 *
 *   <family>.albedo   RGBA, sRGB          base colour with grime / wear / dust
 *   <family>.normal   RGBA, linear        sobel-derived from a height field
 *   <family>.orm      RGBA, linear        R = AO, G = roughness, B = metalness
 *
 * The ORM packing is the glTF convention, so one texture object feeds
 * `aoMap`, `roughnessMap` and `metalnessMap` at once — three fewer texture
 * binds per material and one less upload.
 *
 * Noise is deterministic (built on `hash2` from `@/core/rng`) and *periodic*,
 * so every map tiles seamlessly under `RepeatWrapping`. Textures are left at
 * `repeat = (1,1)`: they are shared objects, so tiling density belongs in the
 * consumer's UVs. Clone a texture if you genuinely need your own repeat.
 *
 * Budget: the whole build is ~600 ms of main-thread work, done once in
 * `init()` — inside the "heavy generation never touches a frame" rule.
 */
import * as THREE from 'three';

import { Rng, hash2 } from '@/core/rng';
import { state } from '@/core/store';
import type { GameContext, System } from '@/core/system';

// ---------------------------------------------------------------------------
// Public keys
// ---------------------------------------------------------------------------

export type MaterialKey =
  | 'regolith' | 'basalt' | 'crystal' | 'ice' | 'plaza' | 'methane'
  | 'paintedMetal' | 'structuralMetal' | 'darkMetal' | 'glass' | 'holo'
  | 'canopy' | 'rubber' | 'neon' | 'lightBulb' | 'trackRail' | 'trackTie'
  | 'guestSuit' | 'guestVisor' | 'signage' | 'concrete' | 'gantry';

// ---------------------------------------------------------------------------
// Palette (sRGB hex, straight from the art bible)
// ---------------------------------------------------------------------------

const C = {
  regolith: 0x3a3752,
  regolithHi: 0x6d6a8c,
  basalt: 0x1f1e2c,
  crystal: 0x4fd6ff,
  crystalDeep: 0x1a5f88,
  ice: 0xcfe9ff,
  methane: 0x0d4f5c,
  custard: 0xffd166,
  mint: 0x4ff0c1,
  magenta: 0xff4fd8,
  deck: 0xe8e6f2,
  deckShadow: 0xa9a5bd,
  bareMetal: 0xc8ccd8,
} as const;

/** Split an sRGB hex into 0..255 byte components. */
function rgb(hex: number): [number, number, number] {
  return [(hex >> 16) & 255, (hex >> 8) & 255, hex & 255];
}

// ---------------------------------------------------------------------------
// Small math helpers (hot loops — keep them allocation-free)
// ---------------------------------------------------------------------------

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}
/** Push a 0..1 value away from 0.5 — the cheapest "make it read" knob. */
function contrast(v: number, k: number): number {
  return clamp01((v - 0.5) * k + 0.5);
}

// ---------------------------------------------------------------------------
// Periodic value noise / fBm.
//
// `valueNoise2`/`fbm2` in @/core/rng are non-periodic, which would show a seam
// on every tiled surface. These are the same construction (smoothstep-
// interpolated `hash2` lattice) with the lattice wrapped, so the result tiles
// exactly and stays deterministic.
// ---------------------------------------------------------------------------

function pnoise2(x: number, y: number, px: number, py: number, seed: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  // Single modulo + conditional fixup; double-modulo wrapping showed up as a
  // measurable slice of the whole texture build.
  let x0 = xi % px; if (x0 < 0) x0 += px;
  let y0 = yi % py; if (y0 < 0) y0 += py;
  let x1 = x0 + 1; if (x1 >= px) x1 -= px;
  let y1 = y0 + 1; if (y1 >= py) y1 -= py;
  const a = hash2(x0, y0, seed);
  const b = hash2(x1, y0, seed);
  const c = hash2(x0, y1, seed);
  const d = hash2(x1, y1, seed);
  return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
}

function pnoise(x: number, y: number, period: number, seed: number): number {
  return pnoise2(x, y, period, period, seed);
}

function pfbm(x: number, y: number, period: number, octaves: number, gain: number, seed: number): number {
  let amp = 1;
  let f = 1;
  let sum = 0;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += amp * pnoise(x * f, y * f, period * f, seed + i * 91);
    norm += amp;
    amp *= gain;
    f *= 2;
  }
  return sum / norm;
}

/** Periodic Worley/cellular. Results land in the module scalars below. */
let wF1 = 0;
let wF2 = 0;
let wId = 0;
function worley(px: number, py: number, period: number, seed: number): void {
  const xi = Math.floor(px);
  const yi = Math.floor(py);
  let f1 = 9;
  let f2 = 9;
  let id = 0;
  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const cx = xi + i;
      const cy = yi + j;
      let wx = cx % period; if (wx < 0) wx += period;
      let wy = cy % period; if (wy < 0) wy += period;
      const jx = hash2(wx, wy, seed);
      const jy = hash2(wx, wy, seed + 7919);
      const dx = cx + jx - px;
      const dy = cy + jy - py;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d < f1) {
        f2 = f1;
        f1 = d;
        id = wy * period + wx;
      } else if (d < f2) {
        f2 = d;
      }
    }
  }
  wF1 = f1;
  wF2 = f2;
  wId = id;
}

// ---------------------------------------------------------------------------
// Shared scalar fields
//
// Recomputing multi-octave fBm for every family would blow the time budget, so
// three fields are computed once per resolution and each family samples them
// through its own integer offset/swizzle. Different remaps, colour ramps and
// stamped features (craters, rivets, panel lines, weave) are what make the
// families read as different surfaces.
// ---------------------------------------------------------------------------

interface SharedFields {
  /** 4-octave mid-frequency grunge. */
  base: Float32Array;
  /** 2-octave high-frequency micro detail. */
  fine: Float32Array;
  /** 3-octave very low-frequency mottling — kills visible tiling. */
  blotch: Float32Array;
}

const sharedBySize = new Map<number, SharedFields>();

/** Wrapped bilinear 2x upsample. */
function upsample2x(src: Float32Array, m: number): Float32Array {
  const n = m * 2;
  const dst = new Float32Array(n * n);
  const mask = m - 1;
  for (let y = 0; y < n; y++) {
    const fy = (y + 0.5) * 0.5 - 0.5;
    const iy = Math.floor(fy);
    const ty = fy - iy;
    const r0 = (iy & mask) * m;
    const r1 = ((iy + 1) & mask) * m;
    for (let x = 0; x < n; x++) {
      const fx = (x + 0.5) * 0.5 - 0.5;
      const ix = Math.floor(fx);
      const tx = fx - ix;
      const c0 = ix & mask;
      const c1 = (ix + 1) & mask;
      const a = src[r0 + c0] + (src[r0 + c1] - src[r0 + c0]) * tx;
      const b = src[r1 + c0] + (src[r1 + c1] - src[r1 + c0]) * tx;
      dst[y * n + x] = a + (b - a) * ty;
    }
  }
  return dst;
}

function sharedFor(n: number): SharedFields {
  const hit = sharedBySize.get(n);
  if (hit) return hit;

  let s: SharedFields;
  if (n > 256) {
    // Every octave in these fields is well below Nyquist at 256, so building
    // them once and upsampling costs ~12 ms instead of ~100 ms and loses
    // nothing the mip chain would not have thrown away anyway. Family-specific
    // structure (craters, facets, panels, rivets) is still authored at full
    // resolution.
    const half = sharedFor(n >> 1);
    s = {
      base: upsample2x(half.base, n >> 1),
      fine: upsample2x(half.fine, n >> 1),
      blotch: upsample2x(half.blotch, n >> 1),
    };
  } else {
    const base = new Float32Array(n * n);
    const fine = new Float32Array(n * n);
    const blotch = new Float32Array(n * n);
    const P1 = 8;
    const P2 = 32;
    const P3 = 3;
    for (let y = 0; y < n; y++) {
      const v = y / n;
      for (let x = 0; x < n; x++) {
        const u = x / n;
        const i = y * n + x;
        base[i] = pfbm(u * P1, v * P1, P1, 4, 0.5, 101);
        fine[i] = pfbm(u * P2, v * P2, P2, 2, 0.55, 211);
        blotch[i] = pfbm(u * P3, v * P3, P3, 3, 0.5, 307);
      }
    }
    s = { base, fine, blotch };
  }
  sharedBySize.set(n, s);
  return s;
}

/** Wrapped lookup with a per-family offset (n is always a power of two). */
function shift(f: Float32Array, n: number, x: number, y: number, ox: number, oy: number): number {
  return f[(((y + oy) & (n - 1)) * n) + ((x + ox) & (n - 1))];
}

/**
 * A *macro* field: low-frequency periodic fBm at full texture resolution.
 *
 * The shared fields above all sit at period 3 or higher, which is fine for
 * grain but gives a surface macro *noise* and no macro *variation* — every
 * square metre of it photographs at the same value. This builds the missing
 * bottom octaves at 64² (where a period-2 fBm is already far above Nyquist)
 * and bilinearly upsamples, so a whole extra field costs well under a
 * millisecond and still tiles exactly.
 */
function lowField(n: number, period: number, octaves: number, seed: number): Float32Array {
  let m = Math.min(64, n);
  const seed0 = new Float32Array(m * m);
  for (let y = 0; y < m; y++) {
    for (let x = 0; x < m; x++) {
      seed0[y * m + x] = pfbm((x / m) * period, (y / m) * period, period, octaves, 0.5, seed);
    }
  }
  let cur: Float32Array = seed0;
  while (m < n) {
    cur = upsample2x(cur, m);
    m *= 2;
  }
  return cur;
}

// ---------------------------------------------------------------------------
// Texture assembly
// ---------------------------------------------------------------------------

interface Buffers {
  n: number;
  /** Height field, roughly 0..1, used for the normal map and for AO. */
  h: Float32Array;
  /**
   * RGBA albedo, sRGB bytes. Clamped arrays, not plain Uint8Array — a plain
   * Uint8Array wraps modulo 256, so a value of 258 would come out as 2 and
   * punch black pixels through the brightest part of the texture.
   */
  alb: Uint8ClampedArray;
  /** RGBA: R = AO, G = roughness, B = metalness. */
  orm: Uint8ClampedArray;
}

function makeBuffers(n: number): Buffers {
  return {
    n,
    h: new Float32Array(n * n),
    alb: new Uint8ClampedArray(n * n * 4),
    orm: new Uint8ClampedArray(n * n * 4),
  };
}

/** Zero-copy view so three sees the Uint8Array it expects for UnsignedByteType. */
function bytes(a: Uint8ClampedArray): Uint8Array {
  return new Uint8Array(a.buffer, a.byteOffset, a.length);
}

const textures = new Map<string, THREE.Texture>();
const owned: THREE.Texture[] = [];

function register(name: string, tex: THREE.Texture): THREE.Texture {
  tex.name = name;
  textures.set(name, tex);
  owned.push(tex);
  return tex;
}

function dataTexture(
  data: Uint8ClampedArray,
  n: number,
  colorSpace: THREE.ColorSpace,
  anisotropic: boolean,
): THREE.DataTexture {
  const t = new THREE.DataTexture(bytes(data), n, n, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.colorSpace = colorSpace;
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = anisotropic ? anisotropyCap : 1;
  t.needsUpdate = true;
  return t;
}

/**
 * Sobel over the wrapped height field -> tangent-space normal map.
 * Green is +Y (OpenGL convention), which is what three expects.
 *
 * `strength` is resolution-independent: the caller passes a value in roughly
 * 0.5..4 and it is scaled by n/256, because per-pixel gradients halve every
 * time the texture resolution doubles for the same feature size.
 */
function normalFromHeight(h: Float32Array, n: number, strength: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(n * n * 4);
  const s = strength * (n / 256);
  const m = n - 1;
  for (let y = 0; y < n; y++) {
    const yn = ((y - 1) & m) * n;
    const y0 = y * n;
    const yp = ((y + 1) & m) * n;
    for (let x = 0; x < n; x++) {
      const xn = (x - 1) & m;
      const xp = (x + 1) & m;
      const h00 = h[yn + xn], h10 = h[yn + x], h20 = h[yn + xp];
      const h01 = h[y0 + xn], h21 = h[y0 + xp];
      const h02 = h[yp + xn], h12 = h[yp + x], h22 = h[yp + xp];
      const dx = (h20 + 2 * h21 + h22) - (h00 + 2 * h01 + h02);
      const dy = (h02 + 2 * h12 + h22) - (h00 + 2 * h10 + h20);
      let nx = -dx * s;
      let ny = -dy * s;
      const nz = 1;
      const inv = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz);
      nx *= inv;
      ny *= inv;
      const i = (y0 + x) * 4;
      out[i] = (nx * 0.5 + 0.5) * 255;
      out[i + 1] = (ny * 0.5 + 0.5) * 255;
      out[i + 2] = nz * inv * 255;
      out[i + 3] = 255;
    }
  }
  return out;
}

/** Turn a filled Buffers into the three registered textures of a family. */
function commit(family: string, b: Buffers, normalStrength: number): void {
  register(`${family}.albedo`, dataTexture(b.alb, b.n, THREE.SRGBColorSpace, true));
  register(`${family}.normal`, dataTexture(normalFromHeight(b.h, b.n, normalStrength), b.n, THREE.NoColorSpace, true));
  register(`${family}.orm`, dataTexture(b.orm, b.n, THREE.NoColorSpace, false));
}

// ---------------------------------------------------------------------------
// Family generators
// ---------------------------------------------------------------------------

/**
 * Regolith — the default moon floor, and the single most-photographed surface
 * in the game. Full 512, the crater pass, and a real three-tier albedo model.
 *
 * The albedo model, not a colour ramp
 * ----------------------------------
 * The old pack lerped straight from the palette base `#3a3752` to the
 * *sun-facing highlight* `#6d6a8c` on a height ramp, which put its mean at
 * `#4e4b68` — 31 % brighter than the base and sitting halfway up the ramp with
 * no chroma left to spare. A near-neutral surface has no hue of its own, so it
 * photographs as whatever the key light hands it: brown under an amber sun,
 * pale lilac under a white one. That is the "hue-unstable sepia basin" bug, and
 * it lives here, in the pack, not in the lighting.
 *
 * So the surface is now built from three tiers that mean something:
 *
 *   rock  — a 3-octave low-frequency field lerps `#3a3752` toward basalt
 *           `#1f1e2c`. Dust does not lie evenly; it collects, and where it has
 *           not collected the plate underneath shows through. ~30 % of texels.
 *   dust  — the *upper tail only* brightens toward `#6d6a8c`. The highlight is
 *           a crest, not the average: ~5 % of texels, on drift tops away from
 *           exposed rock. Sun-facing brightening beyond that is the key
 *           light's job, not the albedo's.
 *   macro — a period-2 field, ±12 % value, so the ground has basin-scale
 *           patchiness instead of nothing below the grain frequency.
 *
 * Measured over the generated 512² pack, the linear-space mean lands on
 * `#3b3951` — 2.1 % off the bible's `#3a3752`, hue 245° — with a p05/p50/p99
 * luminance spread of 0.015 / 0.040 / 0.158, i.e. real dust-versus-rock
 * separation rather than noise around a single value.
 */
function genRegolith(n: number): void {
  const s = sharedFor(n);
  const b = makeBuffers(n);
  const { h, alb, orm } = b;

  // Macro fields. Period 2 is a half-tile wavelength (~4 m at the near UV
  // scale, ~14 m at the far one); period 5 is the dust/plate patch size.
  const macroF = lowField(n, 2, 3, 0x3b19);
  const rockF = lowField(n, 5, 3, 0x77a1);

  // Base dust height: broad dunes + micro grain.
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const i = y * n + x;
      const dune = shift(s.base, n, x, y, 0, 0);
      const grain = shift(s.fine, n, x, y, 37, 91);
      const swell = shift(s.blotch, n, x, y, 11, 200);
      // Weighted toward the low frequencies: high-frequency height turns into
      // sparkling normal-map static once the mip chain gets hold of it.
      h[i] = dune * 0.56 + grain * 0.26 + swell * 0.18;
    }
  }

  // Micro-craters. Bowl + raised rim, wrapped so they cross the tile edge.
  const r = new Rng(0x10bea7);
  // Sparse: at typical park tiling one texture tile covers ~8 m, so this is a
  // handful of pocks per few metres. Denser than this reads as bubble wrap.
  const craters = Math.round(n * 0.13);
  for (let c = 0; c < craters; c++) {
    const cx = r.int(0, n - 1);
    const cy = r.int(0, n - 1);
    // Power-law sizes — many small pocks, a few larger ones. A uniform radius
    // draw gives every crater the same apparent size and the surface reads as
    // hammered metal instead of a cratered plain. The ceiling matters as much
    // as the shape: a crater big enough to recognise individually is a crater
    // you will recognise again in the next tile, and then it is wallpaper.
    const rad = n * (0.006 + 0.024 * Math.pow(r.next(), 2.0));
    const depth = r.range(0.09, 0.26) * (0.4 + 0.6 * (rad / (n * 0.030)));
    const reach = Math.ceil(rad * 1.45);
    for (let dy = -reach; dy <= reach; dy++) {
      for (let dx = -reach; dx <= reach; dx++) {
        const d = Math.sqrt(dx * dx + dy * dy) / rad;
        if (d > 1.45) continue;
        let dh: number;
        if (d < 0.84) {
          const t = d / 0.84;
          dh = -depth * (1 - t * t);
        } else {
          dh = depth * 0.5 * Math.sin(((1.45 - d) / (1.45 - 0.84)) * Math.PI);
        }
        h[(((cy + dy) & (n - 1)) * n) + ((cx + dx) & (n - 1))] += dh;
      }
    }
  }

  const [br, bg, bb] = rgb(C.regolith);
  const [kr, kg, kb] = rgb(C.basalt);
  const [hr, hg, hb] = rgb(C.regolithHi);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const i = y * n + x;
      const hv = h[i];
      const mottle = shift(s.blotch, n, x, y, 11, 200);
      const grain = shift(s.fine, n, x, y, 37, 91);

      // --- tier 1: exposed plate vs settled dust --------------------------
      const rock = smoothstep(0.42, 0.72, rockF[i] * 0.64 + mottle * 0.36);
      let rr = lerp(br, kr, rock);
      let gg = lerp(bg, kg, rock);
      let bbc = lerp(bb, kb, rock);

      // --- tier 2: sun-bleached dust on the drift crests -------------------
      // Suppressed over rock: dust that has blown clear of a plate is not
      // sitting on top of it.
      const dust = smoothstep(0.54, 0.68, hv * 0.52 + (1 - rockF[i]) * 0.30 + grain * 0.18)
        * (1 - rock * 0.88);
      rr = lerp(rr, hr, dust);
      gg = lerp(gg, hg, dust);
      bbc = lerp(bbc, hb, dust);

      // --- tier 3: macro value swing, ±12 % --------------------------------
      const mv = 1 + (macroF[i] - 0.5) * 0.24 + (grain - 0.5) * 0.12;
      rr *= mv; gg *= mv; bbc *= mv;

      // Crater floors hold shadowed, slightly bluer dust.
      const pit = smoothstep(0.34, 0.12, hv);
      rr = lerp(rr, rr * 0.60, pit);
      gg = lerp(gg, gg * 0.62, pit);
      bbc = lerp(bbc, bbc * 0.82, pit);

      // Roughness and AO get their breakup from the *high-frequency* fields
      // only, and the macro tiers barely touch them.
      //
      // This is the hard-won rule of the pack: albedo may carry macro
      // structure, ORM may not. The surface shader hides an albedo repeat by
      // blending two UV scales (8 m and 29 m) and a vertex-colour macro field
      // on top; roughness and AO get one sample at one scale. Driving them off
      // the period-5 rock field put a ±0.12 roughness swing at a 1.6 m
      // wavelength, and under a grazing key that came back as a perfectly
      // regular lattice of lit mounds across the whole basin — the pack
      // advertising its own tile. Grain-scale variance is free; tile-scale
      // variance is wallpaper.
      let rough = 0.97 - pit * 0.06 + (grain - 0.5) * 0.12 + (mottle - 0.5) * 0.05 - rock * 0.05;
      let ao = 255 * clamp01(0.55 + smoothstep(0.18, 0.72, hv) * 0.42 - pit * 0.18);
      let metal = 0.0;

      // Sparkle flecks: tiny specular chips of exposed glass. Deliberately
      // duller than a true mirror — at 0.13 roughness these land on sub-pixel
      // scatter geometry and bloom turns every one into a coloured firefly.
      const fleck = hash2(x, y, 0x5eed);
      if (fleck > 0.9990) {
        rr = 196; gg = 214; bbc = 245;
        rough = 0.30;
        metal = 0.40;
        ao = 255;
      } else if (fleck > 0.9972) {
        rr = lerp(rr, 168, 0.45); gg = lerp(gg, 178, 0.45); bbc = lerp(bbc, 208, 0.45);
        rough = 0.55;
      }

      // Note: the rock tier is deliberately *albedo only*. Lifting the plates
      // in the height field as well seemed obvious and was badly wrong — it is
      // a large, low-frequency bump, and the surface shader tiles this pack at
      // 1.6 m for its detail normal, so one bump per tile came out as a regular
      // lattice of lit crescents across the whole basin. Anything the normal
      // map carries has to stay high-frequency enough to read as grain at the
      // tightest repeat any consumer uses.

      const q = i * 4;
      alb[q] = rr; alb[q + 1] = gg; alb[q + 2] = bbc; alb[q + 3] = 255;
      orm[q] = ao; orm[q + 1] = clamp01(rough) * 255; orm[q + 2] = metal * 255; orm[q + 3] = 255;
    }
  }
  commit('regolith', b, 1.7);
}

/** Basalt — fractured near-black rock with violet dust settled in the cracks. */
function genBasalt(n: number): void {
  const s = sharedFor(n);
  const b = makeBuffers(n);
  const { h, alb, orm } = b;
  const [br, bg, bb] = rgb(C.basalt);
  const [dr, dg, db] = rgb(C.regolith);

  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const i = y * n + x;
      const v = shift(s.base, n, x, y, 128, 64);
      // Ridged noise reads as fractured, plated rock. The contrast was 1.7,
      // which clamped roughly half the field flat against 1.0 — a plateau in
      // the height field is a plateau in the normal map *and* in every ramp
      // driven off it, and it is why the rock had one value and no form.
      const ridge = contrast(1 - Math.abs(v * 2 - 1), 1.15);
      const grain = shift(s.fine, n, x, y, 5, 250);
      h[i] = ridge * 0.72 + grain * 0.28;
    }
  }
  // Basalt is the basin's *second value tier* — the thing the dust reads
  // against. It only does that job if it stays below the regolith base:
  // a lit plate tops out at #302d44, darker than the dust around it, and the
  // fissures go near-black. The pack used to run a plate face up to (92,88,120)
  // and dust in the cracks up to regolith×1.35, which put its mean at #54516e —
  // *brighter* than the ground. That is why the scatter boulders looked pasted
  // on and the distant ridge read as a separate, lighter landmass. It also
  // pinned the terrain shader's basalt ramp at its ceiling (p90 == p99), so
  // every rock face in the world shaded to one flat value.
  const FACE_R = 69, FACE_G = 65, FACE_B = 96;   // #454160 swept plate face
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const i = y * n + x;
      const hv = h[i];
      const mottle = shift(s.blotch, n, x, y, 90, 30);
      // Dust settles in the low cracks: crevices are *lighter* here, not darker.
      const dust = clamp01(smoothstep(0.60, 0.16, hv) * (0.5 + mottle * 0.5));
      // Plate faces have to be well clear of the shadowed fissures or the whole
      // rock collapses into one flat value. One *normalised* driver, not a
      // clamped sum: the old `smoothstep(...)*0.85 + mottle*0.25` piled >10 % of
      // the pack onto the clamp ceiling, which is a flat spot no lighting can
      // recover — and it landed right where the terrain shader's basalt ramp
      // saturates, so every rock face in the world shaded identically.
      const face = smoothstep(0.24, 0.90, hv * 0.80 + mottle * 0.20);
      // Dust in the cracks is regolith, so it is the regolith hex — not a
      // brightened version of it.
      const rr = lerp(lerp(br * 0.38, FACE_R, face), dr, dust * 0.62);
      const gg = lerp(lerp(bg * 0.38, FACE_G, face), dg, dust * 0.62);
      const bbc = lerp(lerp(bb * 0.42, FACE_B, face), db, dust * 0.62);
      const ao = 255 * clamp01(0.32 + smoothstep(0.1, 0.8, hv) * 0.68);
      // Swept plate faces are smoother than the dust packed around them — but
      // only a little. `dust` is a ~1.2 m wavelength at the consumer's tiling,
      // so a wide roughness swing on it is a specular pattern that repeats with
      // the tile. Same rule as the regolith pack: ORM stays close to flat.
      const rough = lerp(0.66, 0.95, dust) + mottle * 0.04 - face * 0.04;
      const q = i * 4;
      alb[q] = rr; alb[q + 1] = gg; alb[q + 2] = bbc; alb[q + 3] = 255;
      orm[q] = ao; orm[q + 1] = clamp01(rough) * 255; orm[q + 2] = 8; orm[q + 3] = 255;
    }
  }
  commit('basalt', b, 3.0);
}

/** Crystal — faceted cyan plates, bright veins along the cell walls. */
function genCrystal(n: number): void {
  const s = sharedFor(n);
  const b = makeBuffers(n);
  const { h, alb, orm } = b;
  const [dr, dg, db] = rgb(C.crystalDeep);
  const [cr, cg, cb] = rgb(C.crystal);
  const P = 6;

  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const i = y * n + x;
      // Domain-warp the cell lookup so facets are irregular, not blobby.
      const w = (shift(s.base, n, x, y, 64, 17) - 0.5) * 0.55;
      worley((x / n) * P + w, (y / n) * P + w, P, 0x3c1a);
      const edge = clamp01((wF2 - wF1) * 2.4);   // 0 on a facet seam
      const facet = hash2(wId & 1023, (wId >> 10) & 1023, 0x77);
      const grain = shift(s.fine, n, x, y, 200, 9);
      h[i] = edge * 0.62 + facet * 0.26 + grain * 0.12;

      const seam = 1 - edge;
      // Deep body, hot cyan along the seams -> reads as internal glow.
      const t = clamp01(0.18 + facet * 0.45 + seam * seam * 0.85);
      let rr = lerp(dr, cr, t);
      let gg = lerp(dg, cg, t);
      let bbc = lerp(db, cb, t);
      const flash = Math.pow(seam, 6);
      rr = lerp(rr, 235, flash * 0.8);
      gg = lerp(gg, 252, flash * 0.8);
      bbc = lerp(bbc, 255, flash * 0.8);

      const q = i * 4;
      alb[q] = rr; alb[q + 1] = gg; alb[q + 2] = bbc; alb[q + 3] = 255;
      orm[q] = 255 * clamp01(0.5 + edge * 0.5);
      orm[q + 1] = clamp01(0.06 + facet * 0.20 + seam * 0.22 + grain * 0.06) * 255;
      orm[q + 2] = 0;
      orm[q + 3] = 255;
    }
  }
  commit('crystal', b, 2.0);
}

/** Ice — frost patches with strong roughness variance over near-white blue. */
function genIce(n: number): void {
  const s = sharedFor(n);
  const b = makeBuffers(n);
  const { h, alb, orm } = b;
  const [ir, ig, ib] = rgb(C.ice);

  const P = 9;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const i = y * n + x;
      const warp = (shift(s.base, n, x, y, 200, 200) - 0.5) * 0.7;
      worley((x / n) * P + warp, (y / n) * P - warp, P, 0x1ce);
      // Sublimation plates: a rime ridge grows along every plate boundary.
      const plate = clamp01((wF2 - wF1) * 2.6);
      const rime = Math.pow(1 - plate, 2.5);
      const crystals = shift(s.fine, n, x, y, 77, 3);
      const glaze = smoothstep(0.34, 0.70, shift(s.blotch, n, x, y, 40, 140));
      h[i] = plate * 0.30 + rime * 0.34 + crystals * 0.16 + glaze * 0.20;

      // Glazed (refrozen) patches are darker and bluer; rime is bright white.
      const blue = lerp(0.62, 1.0, glaze);
      let rr = ir * blue;
      let gg = ig * blue;
      let bbc = ib * (blue * 0.94 + 0.06);
      rr = lerp(rr, 255, rime * 0.85 + crystals * 0.12);
      gg = lerp(gg, 255, rime * 0.85 + crystals * 0.12);
      bbc = lerp(bbc, 255, rime * 0.8 + crystals * 0.1);

      // The variance is the whole point: wet-glossy glaze next to dry rime.
      const rough = lerp(0.07, 0.90, clamp01(rime * 0.95 + crystals * 0.25 - glaze * 0.55));
      const q = i * 4;
      alb[q] = rr; alb[q + 1] = gg; alb[q + 2] = bbc; alb[q + 3] = 255;
      orm[q] = 255 * clamp01(0.45 + plate * 0.55);
      orm[q + 1] = rough * 255;
      orm[q + 2] = 0;
      orm[q + 3] = 255;
    }
  }
  commit('ice', b, 1.6);
}

/** Plaza — laid deck panels with grout grooves, scuffs and traffic wear. */
function genPlaza(n: number): void {
  const s = sharedFor(n);
  const b = makeBuffers(n);
  const { h, alb, orm } = b;
  const [pr, pg, pb] = rgb(C.deck);
  const [sr, sg, sb] = rgb(C.deckShadow);
  const CELLS = 4;                 // panels across the tile
  const cell = n / CELLS;
  const groove = Math.max(1.5, n * 0.006);

  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const i = y * n + x;
      const px = x % cell;
      const py = y % cell;
      const ex = Math.min(px, cell - 1 - px);
      const ey = Math.min(py, cell - 1 - py);
      const edge = Math.min(ex, ey);
      // Groove profile: hard slot, then a chamfered lip.
      const slot = 1 - smoothstep(groove * 0.5, groove * 1.9, edge);
      const panelId = Math.floor(x / cell) * 31 + Math.floor(y / cell) * 7;
      const tone = hash2(Math.floor(x / cell), Math.floor(y / cell), 0x9a1);
      const grime = shift(s.base, n, x, y, 300, 12);
      const speck = shift(s.fine, n, x, y, 12, 300);
      const mottle = shift(s.blotch, n, x, y, 160, 60);

      h[i] = 0.72 - slot * 0.62 + speck * 0.08 + grime * 0.05;

      // Traffic wear: panel centres are polished, edges collect dirt.
      const centre = smoothstep(0.0, cell * 0.45, edge);
      let t = 0.55 + tone * 0.3 + (grime - 0.5) * 0.35 + mottle * 0.2;
      t = clamp01(t);
      let rr = lerp(sr, pr, t);
      let gg = lerp(sg, pg, t);
      let bbc = lerp(sb, pb, t);
      // Dust drifted into the grooves.
      const dirt = clamp01(slot * 0.9 + (1 - centre) * 0.35);
      rr = lerp(rr, 94, dirt * 0.62);
      gg = lerp(gg, 90, dirt * 0.62);
      bbc = lerp(bbc, 118, dirt * 0.58);
      // Occasional scuff arcs.
      const scuff = speck > 0.72 && grime > 0.52 ? 0.18 : 0;
      rr *= 1 - scuff; gg *= 1 - scuff; bbc *= 1 - scuff * 0.8;

      const ao = 255 * clamp01(1 - slot * 0.55 - (1 - centre) * 0.12);
      const rough = clamp01(0.52 + dirt * 0.4 + (1 - centre) * 0.12 + speck * 0.1 + (panelId % 3) * 0.01);
      const q = i * 4;
      alb[q] = rr; alb[q + 1] = gg; alb[q + 2] = bbc; alb[q + 3] = 255;
      orm[q] = ao; orm[q + 1] = rough * 255; orm[q + 2] = 10; orm[q + 3] = 255;
    }
  }
  commit('plaza', b, 2.6);
}

/** Methane pool — dark teal, near-mirror, crossing capillary ripples. */
function genMethane(n: number): void {
  const s = sharedFor(n);
  const b = makeBuffers(n);
  const { h, alb, orm } = b;
  const [mr, mg, mb] = rgb(C.methane);
  const P = 4;

  for (let y = 0; y < n; y++) {
    const v = y / n;
    for (let x = 0; x < n; x++) {
      const u = x / n;
      const i = y * n + x;
      const warp = (shift(s.base, n, x, y, 20, 20) - 0.5) * 1.4;
      const w1 = Math.sin((u * 9 + warp) * Math.PI * 2) * 0.5 + 0.5;
      const w2 = Math.sin((v * 13 - warp * 0.7) * Math.PI * 2) * 0.5 + 0.5;
      const chop = pfbm(u * P * 4, v * P * 4, P * 4, 2, 0.5, 555);
      h[i] = w1 * 0.35 + w2 * 0.3 + chop * 0.35;

      const sheen = shift(s.blotch, n, x, y, 8, 88) * 0.6 + chop * 0.4;
      const rr = mr * (0.82 + sheen * 0.42);
      const gg = mg * (0.82 + sheen * 0.42);
      const bbc = mb * (0.82 + sheen * 0.42);
      const q = i * 4;
      alb[q] = rr; alb[q + 1] = gg; alb[q + 2] = bbc; alb[q + 3] = 255;
      orm[q] = 255;
      orm[q + 1] = clamp01(0.04 + chop * 0.1) * 255;
      orm[q + 2] = 26;
      orm[q + 3] = 255;
    }
  }
  commit('methane', b, 1.1);
}

/**
 * Painted metal — near-white so consumers can tint it. Orange-peel normal,
 * chipped edges revealing bare metal, faint grime.
 */
function genPaint(n: number): void {
  const s = sharedFor(n);
  const b = makeBuffers(n);
  const { h, alb, orm } = b;

  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const i = y * n + x;
      const peel = shift(s.fine, n, x, y, 150, 220);
      const roll = shift(s.base, n, x, y, 8, 240);
      // Chips cluster where the (large-scale) wear field peaks.
      const wear = shift(s.blotch, n, x, y, 220, 100);
      const chipField = wear * 0.42 + roll * 0.33 + peel * 0.25;
      const chip = smoothstep(0.63, 0.72, chipField);
      const microChip = peel > 0.86 && wear > 0.5 ? 1 : 0;
      const c = clamp01(chip + microChip * 0.7);

      h[i] = 0.6 + (peel - 0.5) * 0.28 + (roll - 0.5) * 0.10 - c * 0.32;

      // Base paint: bright neutral, very slightly warm, with drifted grime.
      // Deliberately *not* a V-gradient — this map tiles, and a gradient would
      // put a hard seam at v=0. Directional dirt belongs in vertex colour.
      const grime = roll * 0.10 + wear * 0.06;
      let rr = 243 * (1 - grime);
      let gg = 241 * (1 - grime);
      let bbc = 246 * (1 - grime * 0.9);
      // Chip -> bare alloy underneath.
      rr = lerp(rr, 138, c); gg = lerp(gg, 143, c); bbc = lerp(bbc, 156, c);

      const rough = lerp(0.36 + peel * 0.10 + grime * 0.5, 0.55, c);
      const metal = c * 0.85;
      const ao = 255 * clamp01(1 - c * 0.35 - (1 - smoothstep(0.3, 0.7, h[i])) * 0.12);

      const q = i * 4;
      alb[q] = rr; alb[q + 1] = gg; alb[q + 2] = bbc; alb[q + 3] = 255;
      orm[q] = ao; orm[q + 1] = clamp01(rough) * 255; orm[q + 2] = metal * 255; orm[q + 3] = 255;
    }
  }
  commit('paint', b, 1.0);
}

/** Structural metal — brushed anisotropy, rivet rows and weld beads. */
function genMetal(n: number): void {
  const s = sharedFor(n);
  const b = makeBuffers(n);
  const { h, alb, orm } = b;
  const [mr, mg, mb] = rgb(C.bareMetal);
  const rivetPitch = n / 8;
  const rivetR = Math.max(2.0, n * 0.015);
  const weldY = n * 0.5;

  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const i = y * n + x;
      // Stretched noise -> brushed grain running along U. Separate X/Y periods
      // keep the anisotropy while still tiling on both axes.
      const brush = pnoise2((x / n) * 6, (y / n) * 224, 6, 224, 0x2b) * 0.68
        + shift(s.fine, n, x, y, 210, 40) * 0.32;
      const grunge = shift(s.base, n, x, y, 96, 180);
      const mottle = shift(s.blotch, n, x, y, 60, 200);

      let height = 0.55 + (brush - 0.5) * 0.10 + (grunge - 0.5) * 0.05;

      // Rivet lattice.
      const rx = (x % rivetPitch) - rivetPitch * 0.5;
      const ry = (y % rivetPitch) - rivetPitch * 0.5;
      const rd = Math.sqrt(rx * rx + ry * ry) / rivetR;
      let rivet = 0;
      if (rd < 1.35) {
        rivet = Math.cos(Math.min(1, rd) * Math.PI * 0.5);
        // A shallow countersink around the head so it does not look pasted on.
        height += rivet * 0.30 - (rd > 1 ? (1.35 - rd) / 0.35 * 0.07 : 0);
      }

      // A horizontal weld seam with bead ripples.
      const wob = (shift(s.base, n, x, y, 4, 4) - 0.5) * n * 0.02;
      const wd = Math.abs(y - weldY + wob) / (n * 0.014);
      let weld = 0;
      if (wd < 1.6) {
        weld = 1 - smoothstep(0.7, 1.6, wd);
        height += weld * (0.12 + 0.06 * Math.sin((x / n) * Math.PI * 2 * 48));
      }

      h[i] = height;

      const tint = 0.78 + brush * 0.32 + mottle * 0.12;
      let rr = mr * tint;
      let gg = mg * tint;
      let bbc = mb * tint;
      // Weld metal is duller and slightly straw-coloured from the heat.
      rr = lerp(rr, 150, weld * 0.7); gg = lerp(gg, 140, weld * 0.7); bbc = lerp(bbc, 128, weld * 0.7);
      // Grime settles unevenly.
      const dirt = smoothstep(0.55, 0.9, grunge) * 0.3;
      rr *= 1 - dirt; gg *= 1 - dirt; bbc *= 1 - dirt * 0.85;
      // Rivet heads catch a highlight.
      rr = lerp(rr, 224, rivet * 0.22); gg = lerp(gg, 228, rivet * 0.22); bbc = lerp(bbc, 238, rivet * 0.22);

      const rough = clamp01(0.18 + brush * 0.16 + dirt * 0.5 + weld * 0.35);
      const metal = clamp01(0.94 - weld * 0.25 - dirt * 0.3);
      const ao = 255 * clamp01(0.80 + rivet * 0.20 - weld * 0.08 + brush * 0.14);

      const q = i * 4;
      alb[q] = rr; alb[q + 1] = gg; alb[q + 2] = bbc; alb[q + 3] = 255;
      orm[q] = ao; orm[q + 1] = rough * 255; orm[q + 2] = metal * 255; orm[q + 3] = 255;
    }
  }
  commit('metal', b, 1.15);
}

/** Concrete — pitted, aggregate flecks, very rough. */
function genConcrete(n: number): void {
  const s = sharedFor(n);
  const b = makeBuffers(n);
  const { h, alb, orm } = b;

  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const i = y * n + x;
      const coarse = shift(s.base, n, x, y, 44, 144);
      const speck = shift(s.fine, n, x, y, 144, 44);
      const mottle = shift(s.blotch, n, x, y, 210, 10);
      const pit = speck < 0.24 ? (0.24 - speck) * 3.2 : 0;
      h[i] = 0.6 + (coarse - 0.5) * 0.35 + (speck - 0.5) * 0.25 - pit * 0.5;

      const base = 150 + coarse * 42 + (mottle - 0.5) * 30;
      let rr = base * 0.98;
      let gg = base * 0.96;
      let bbc = base * 1.06;
      const agg = speck > 0.72 ? (speck - 0.72) * 3.6 : 0;
      rr = lerp(rr, 214, agg * 0.75); gg = lerp(gg, 210, agg * 0.75); bbc = lerp(bbc, 224, agg * 0.75);
      rr *= 1 - pit * 0.35; gg *= 1 - pit * 0.35; bbc *= 1 - pit * 0.3;

      const q = i * 4;
      alb[q] = rr; alb[q + 1] = gg; alb[q + 2] = bbc; alb[q + 3] = 255;
      orm[q] = 255 * clamp01(0.7 - pit * 0.5 + coarse * 0.3);
      orm[q + 1] = clamp01(0.86 + (1 - coarse) * 0.1 + pit * 0.05) * 255;
      orm[q + 2] = 0;
      orm[q + 3] = 255;
    }
  }
  commit('concrete', b, 2.4);
}

/** Fabric — woven canopy / suit cloth. Near-white so it tints cleanly. */
function genFabric(n: number): void {
  const s = sharedFor(n);
  const b = makeBuffers(n);
  const { h, alb, orm } = b;
  // Thread pitch must divide the texture exactly or the weave will not tile.
  const tp = Math.max(4, Math.round(n / 32));

  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const i = y * n + x;
      const u = (x % tp) / tp;
      const v = (y % tp) / tp;
      const warpUp = ((Math.floor(x / tp) + Math.floor(y / tp)) & 1) === 0;
      // Over-under weave: whichever thread is on top gets the rounder profile.
      const su = Math.sin(u * Math.PI);
      const sv = Math.sin(v * Math.PI);
      const weave = warpUp ? su * 0.85 + sv * 0.25 : sv * 0.85 + su * 0.25;
      const fibre = shift(s.fine, n, x, y, 66, 166);
      const slub = shift(s.base, n, x, y, 166, 66);
      h[i] = weave * 0.7 + fibre * 0.2 + slub * 0.1;

      // Kept deliberately low-contrast: at guest scale a strong weave reads as
      // netting rather than cloth.
      const shade = clamp01(0.88 + weave * 0.12 + (fibre - 0.5) * 0.06 + (slub - 0.5) * 0.05);
      const rr = 248 * shade;
      const gg = 246 * shade;
      const bbc = 252 * shade;
      const q = i * 4;
      alb[q] = rr; alb[q + 1] = gg; alb[q + 2] = bbc; alb[q + 3] = 255;
      orm[q] = 255 * clamp01(0.88 + weave * 0.12);
      orm[q + 1] = clamp01(0.76 + (1 - weave) * 0.12 + fibre * 0.06) * 255;
      orm[q + 2] = 0;
      orm[q + 3] = 255;
    }
  }
  commit('fabric', b, 0.35);
}

/** Rubber — pebbled matte grain for tyres, bumpers, safety mats. */
function genRubber(n: number): void {
  const s = sharedFor(n);
  const b = makeBuffers(n);
  const { h, alb, orm } = b;
  const P = 26;

  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const i = y * n + x;
      worley((x / n) * P, (y / n) * P, P, 0x5b1a);
      const pebble = 1 - clamp01(wF1 * 1.6);
      const grain = shift(s.fine, n, x, y, 90, 190);
      h[i] = pebble * 0.6 + grain * 0.4;

      const shade = 0.5 + pebble * 0.72 + (grain - 0.5) * 0.22;
      const q = i * 4;
      alb[q] = 46 * shade; alb[q + 1] = 45 * shade; alb[q + 2] = 57 * shade; alb[q + 3] = 255;
      orm[q] = 255 * clamp01(0.55 + pebble * 0.45);
      orm[q + 1] = clamp01(0.82 + (1 - pebble) * 0.14) * 255;
      orm[q + 2] = 0;
      orm[q + 3] = 255;
    }
  }
  commit('rubber', b, 2.0);
}

/** Track tie — dark composite sleeper with fibre grain and bolt heads. */
function genTie(n: number): void {
  const s = sharedFor(n);
  const b = makeBuffers(n);
  const { h, alb, orm } = b;
  const boltPitch = n / 4;
  const boltR = Math.max(1.5, n * 0.02);

  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const i = y * n + x;
      // Grain stretched along V so it reads as an extruded composite beam.
      const grain = pnoise2((x / n) * 144, (y / n) * 6, 144, 6, 0x7c) * 0.7
        + shift(s.fine, n, x, y, 30, 30) * 0.3;
      const scuff = shift(s.base, n, x, y, 130, 210);
      let height = 0.55 + (grain - 0.5) * 0.4;

      const bx = (x % boltPitch) - boltPitch * 0.5;
      const by = (y % boltPitch) - boltPitch * 0.5;
      const bd = Math.sqrt(bx * bx + by * by) / boltR;
      let bolt = 0;
      if (bd < 1.15) {
        bolt = 1 - smoothstep(0.75, 1.15, bd);
        height += bolt * 0.35;
      }
      h[i] = height;

      const shade = 0.72 + grain * 0.4 + (scuff - 0.5) * 0.18;
      let rr = 72 * shade;
      let gg = 70 * shade;
      let bbc = 86 * shade;
      rr = lerp(rr, 190, bolt * 0.75); gg = lerp(gg, 194, bolt * 0.75); bbc = lerp(bbc, 205, bolt * 0.75);

      const q = i * 4;
      alb[q] = rr; alb[q + 1] = gg; alb[q + 2] = bbc; alb[q + 3] = 255;
      orm[q] = 255 * clamp01(0.6 + grain * 0.3 + bolt * 0.2);
      orm[q + 1] = clamp01(0.7 - bolt * 0.42 + (1 - grain) * 0.16) * 255;
      orm[q + 2] = clamp01(0.12 + bolt * 0.8) * 255;
      orm[q + 3] = 255;
    }
  }
  commit('tie', b, 1.8);
}

// ---------------------------------------------------------------------------
// Utility sprite textures (VFX / UI / billboards)
// ---------------------------------------------------------------------------

function genSprites(): void {
  // Soft radial glow — light pools, bloom kickers, lamp halos.
  {
    const n = 128;
    const d = new Uint8ClampedArray(n * n * 4);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const dx = (x + 0.5) / n * 2 - 1;
        const dy = (y + 0.5) / n * 2 - 1;
        const r = Math.sqrt(dx * dx + dy * dy);
        const a = Math.pow(clamp01(1 - r), 2.4);
        const core = Math.pow(clamp01(1 - r * 2.6), 3);
        const i = (y * n + x) * 4;
        d[i] = 255; d[i + 1] = 255; d[i + 2] = 255;
        d[i + 3] = clamp01(a * 0.85 + core * 0.6) * 255;
      }
    }
    const t = dataTexture(d, n, THREE.SRGBColorSpace, false);
    t.wrapS = THREE.ClampToEdgeWrapping;
    t.wrapT = THREE.ClampToEdgeWrapping;
    register('glow', t);
  }

  // Four-point sparkle for crystal glints and ride highlights.
  {
    const n = 64;
    const d = new Uint8ClampedArray(n * n * 4);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const dx = (x + 0.5) / n * 2 - 1;
        const dy = (y + 0.5) / n * 2 - 1;
        const r = Math.sqrt(dx * dx + dy * dy);
        const streak = Math.pow(clamp01(1 - Math.abs(dy) * 9), 2) * Math.pow(clamp01(1 - Math.abs(dx)), 2)
          + Math.pow(clamp01(1 - Math.abs(dx) * 9), 2) * Math.pow(clamp01(1 - Math.abs(dy)), 2);
        const core = Math.pow(clamp01(1 - r * 3.4), 2);
        const i = (y * n + x) * 4;
        d[i] = 255; d[i + 1] = 255; d[i + 2] = 255;
        d[i + 3] = clamp01(streak * 0.75 + core) * 255;
      }
    }
    const t = dataTexture(d, n, THREE.SRGBColorSpace, false);
    t.wrapS = THREE.ClampToEdgeWrapping;
    t.wrapT = THREE.ClampToEdgeWrapping;
    register('spark', t);
  }

  // Vapour puff — fast-dissipating crystalline vapour, not billowing smoke.
  {
    const n = 128;
    const d = new Uint8ClampedArray(n * n * 4);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const dx = (x + 0.5) / n * 2 - 1;
        const dy = (y + 0.5) / n * 2 - 1;
        const r = Math.sqrt(dx * dx + dy * dy);
        const f = pfbm((x / n) * 6, (y / n) * 6, 6, 4, 0.5, 0x9c1);
        const a = clamp01(1 - r) * clamp01(f * 1.6 - 0.25);
        const i = (y * n + x) * 4;
        const c = 220 + f * 35;
        d[i] = c; d[i + 1] = c * 0.99; d[i + 2] = 255;
        d[i + 3] = Math.pow(a, 1.3) * 255;
      }
    }
    const t = dataTexture(d, n, THREE.SRGBColorSpace, false);
    t.wrapS = THREE.ClampToEdgeWrapping;
    t.wrapT = THREE.ClampToEdgeWrapping;
    register('smoke', t);
  }

  // Generic RGBA white noise for shader dithering / jitter.
  {
    const n = 256;
    const d = new Uint8ClampedArray(n * n * 4);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const i = (y * n + x) * 4;
        d[i] = hash2(x, y, 1) * 255;
        d[i + 1] = hash2(x, y, 2) * 255;
        d[i + 2] = hash2(x, y, 3) * 255;
        d[i + 3] = hash2(x, y, 4) * 255;
      }
    }
    const t = dataTexture(d, n, THREE.NoColorSpace, false);
    t.magFilter = THREE.NearestFilter;
    t.minFilter = THREE.NearestFilter;
    t.generateMipmaps = false;
    register('noise', t);
  }

  // Holo scanlines — also useful for UI panels.
  {
    const n = 64;
    const d = new Uint8ClampedArray(n * n * 4);
    for (let y = 0; y < n; y++) {
      const line = 0.55 + 0.45 * Math.sin((y / n) * Math.PI * 2 * 8);
      for (let x = 0; x < n; x++) {
        const jitter = hash2(x, y, 0x2b1) * 0.12;
        const c = clamp01(line * 0.9 + jitter) * 255;
        const i = (y * n + x) * 4;
        d[i] = c; d[i + 1] = c; d[i + 2] = c; d[i + 3] = 255;
      }
    }
    register('scanline', dataTexture(d, n, THREE.SRGBColorSpace, false));
  }
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

let anisotropyCap = 4;
let built = false;

/** Shared clock for animated materials (holo). Driven from `update()`. */
const uTime = { value: 0 };

function buildAll(): void {
  if (built) return;
  built = true;
  const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());

  // Hero surfaces at 512, everything else at 256. Powers of two only — the
  // wrapped lookups use a bitmask.
  genRegolith(512);
  genCrystal(512);
  genPlaza(512);
  genPaint(512);
  genMetal(512);
  genBasalt(256);
  genIce(256);
  genMethane(256);
  genConcrete(256);
  genFabric(256);
  genRubber(256);
  genTie(256);
  genSprites();

  // The shared scalar fields are ~4 MB and are never needed again.
  sharedBySize.clear();

  const ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
  console.info(`[materials] generated ${textures.size} procedural textures in ${ms.toFixed(0)} ms`);
}

// ---------------------------------------------------------------------------
// Material construction
// ---------------------------------------------------------------------------

const materials = new Map<MaterialKey, THREE.Material>();
const paintCache = new Map<number, THREE.MeshStandardMaterial>();
const neonCache = new Map<string, THREE.MeshStandardMaterial>();
const ownedMaterials: THREE.Material[] = [];
let environment: THREE.Texture | null = null;

function tex(name: string): THREE.Texture | undefined {
  return textures.get(name);
}

interface MapOpts {
  normalScale?: number;
  ao?: boolean;
  emissiveFromAlbedo?: boolean;
}

/** Attach a family's albedo / normal / ORM set to a standard-ish material. */
function applyMaps(m: THREE.MeshStandardMaterial, family: string, opts: MapOpts = {}): void {
  const albedo = tex(`${family}.albedo`) ?? null;
  const normal = tex(`${family}.normal`) ?? null;
  const orm = tex(`${family}.orm`) ?? null;
  m.map = albedo;
  m.normalMap = normal;
  m.roughnessMap = orm;
  m.metalnessMap = orm;
  if (opts.ao !== false && orm) {
    m.aoMap = orm;
    orm.channel = 0;      // pack shares UV0 with everything else
    m.aoMapIntensity = 0.85;
  }
  if (opts.emissiveFromAlbedo) m.emissiveMap = albedo;
  const ns = opts.normalScale ?? 1;
  m.normalScale.set(ns, ns);
}

function track<T extends THREE.Material>(m: T): T {
  ownedMaterials.push(m);
  if (environment && 'envMap' in m) {
    (m as unknown as { envMap: THREE.Texture | null }).envMap = environment;
  }
  m.dithering = true;
  return m;
}

/** Transmission costs an extra full-scene pass; skip it on the low preset. */
function transmissionAllowed(): boolean {
  return state.quality.preset !== 'low';
}

function createMaterial(key: MaterialKey): THREE.Material {
  switch (key) {
    // The geology packs are authored *to* the bible's hexes, so the tint has to
    // be white. A grey-violet multiplier on top of them (this was 0x8f8ba8)
    // both darkens the base below the palette and drags the surface toward
    // neutral, and a neutral surface just wears whatever hue the key light is
    // handing out — which is how a violet moon photographs as brown sepia.
    case 'regolith': {
      const m = new THREE.MeshStandardMaterial({
        color: 0xffffff, roughness: 1, metalness: 0,
      });
      applyMaps(m, 'regolith', { normalScale: 1.0 });
      m.envMapIntensity = 0.55;
      return track(m);
    }
    case 'basalt': {
      const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0.02 });
      applyMaps(m, 'basalt', { normalScale: 1.25 });
      m.envMapIntensity = 0.5;
      return track(m);
    }
    case 'crystal': {
      const m = new THREE.MeshPhysicalMaterial({
        color: 0xbfefff,
        roughness: 0.12,
        metalness: 0,
        emissive: new THREE.Color(C.crystal),
        emissiveIntensity: 1.9,
        ior: 1.62,
        clearcoat: 0.5,
        clearcoatRoughness: 0.12,
      });
      applyMaps(m, 'crystal', { normalScale: 0.7, emissiveFromAlbedo: true });
      if (transmissionAllowed()) {
        m.transmission = 0.45;
        m.thickness = 2.4;
        m.attenuationDistance = 6;
        m.attenuationColor = new THREE.Color(C.crystalDeep);
      }
      m.iridescence = 0.55;
      m.iridescenceIOR = 1.45;
      m.iridescenceThicknessRange = [120, 520];
      m.envMapIntensity = 1.35;
      return track(m);
    }
    case 'ice': {
      const m = new THREE.MeshPhysicalMaterial({
        color: 0xdff0ff, roughness: 0.5, metalness: 0,
        clearcoat: 0.65, clearcoatRoughness: 0.35, ior: 1.31,
      });
      applyMaps(m, 'ice', { normalScale: 0.85 });
      if (transmissionAllowed()) {
        m.transmission = 0.18;
        m.thickness = 1.2;
      }
      m.envMapIntensity = 1.1;
      return track(m);
    }
    case 'plaza': {
      const m = new THREE.MeshStandardMaterial({ color: 0xb6b3c6, roughness: 0.7, metalness: 0.04 });
      applyMaps(m, 'plaza', { normalScale: 1.1 });
      m.envMapIntensity = 0.7;
      return track(m);
    }
    case 'methane': {
      const m = new THREE.MeshPhysicalMaterial({
        color: new THREE.Color(C.methane),
        roughness: 0.06, metalness: 0.05,
        clearcoat: 1, clearcoatRoughness: 0.05, ior: 1.28,
      });
      applyMaps(m, 'methane', { normalScale: 0.55, ao: false });
      m.envMapIntensity = 1.6;
      return track(m);
    }
    case 'paintedMetal': {
      const m = new THREE.MeshStandardMaterial({
        color: new THREE.Color(C.deck), roughness: 0.42, metalness: 0,
      });
      applyMaps(m, 'paint', { normalScale: 0.55 });
      m.envMapIntensity = 0.9;
      return track(m);
    }
    case 'structuralMetal': {
      const m = new THREE.MeshStandardMaterial({
        color: new THREE.Color(C.bareMetal), roughness: 0.25, metalness: 0.9,
      });
      applyMaps(m, 'metal', { normalScale: 0.8 });
      m.envMapIntensity = 1.15;
      return track(m);
    }
    case 'darkMetal': {
      const m = new THREE.MeshStandardMaterial({ color: 0x3c3f52, roughness: 0.42, metalness: 0.85 });
      applyMaps(m, 'metal', { normalScale: 0.75 });
      m.envMapIntensity = 1;
      return track(m);
    }
    case 'gantry': {
      const m = new THREE.MeshStandardMaterial({ color: 0xb4bbcb, roughness: 0.36, metalness: 0.75 });
      applyMaps(m, 'metal', { normalScale: 0.9 });
      m.envMapIntensity = 1.05;
      return track(m);
    }
    case 'trackRail': {
      const m = new THREE.MeshStandardMaterial({ color: 0xe2e6f0, roughness: 0.16, metalness: 0.95 });
      applyMaps(m, 'metal', { normalScale: 0.35 });
      m.envMapIntensity = 1.4;
      return track(m);
    }
    case 'trackTie': {
      const m = new THREE.MeshStandardMaterial({ color: 0x8b8ea3, roughness: 0.7, metalness: 0.25 });
      applyMaps(m, 'tie', { normalScale: 0.9 });
      m.envMapIntensity = 0.8;
      return track(m);
    }
    case 'glass': {
      const m = new THREE.MeshPhysicalMaterial({
        color: 0xdcebff,
        roughness: 0.05,
        metalness: 0,
        ior: 1.5,
        reflectivity: 0.6,
        side: THREE.DoubleSide,
      });
      if (transmissionAllowed()) {
        m.transmission = 0.94;
        m.thickness = 0.35;
      } else {
        m.transparent = true;
        m.opacity = 0.35;
      }
      m.iridescence = 0.2;
      m.iridescenceIOR = 1.3;
      m.envMapIntensity = 1.5;
      return track(m);
    }
    case 'holo':
      return track(createHolo());
    case 'canopy': {
      const m = new THREE.MeshPhysicalMaterial({
        color: 0xffffff, roughness: 0.82, metalness: 0, side: THREE.DoubleSide,
      });
      applyMaps(m, 'fabric', { normalScale: 0.7 });
      m.sheen = 0.55;
      m.sheenRoughness = 0.65;
      m.sheenColor = new THREE.Color(0xffd9b0);
      m.envMapIntensity = 0.85;
      return track(m);
    }
    case 'guestSuit': {
      const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.72, metalness: 0.02 });
      applyMaps(m, 'fabric', { normalScale: 0.45 });
      m.envMapIntensity = 0.9;
      return track(m);
    }
    case 'guestVisor': {
      const m = new THREE.MeshPhysicalMaterial({
        color: 0x1c2438, roughness: 0.07, metalness: 1,
        clearcoat: 1, clearcoatRoughness: 0.04,
      });
      m.iridescence = 1;
      m.iridescenceIOR = 1.8;
      m.iridescenceThicknessRange = [180, 560];
      m.envMapIntensity = 1.5;
      return track(m);
    }
    case 'rubber': {
      const m = new THREE.MeshStandardMaterial({ color: 0x7a7889, roughness: 0.9, metalness: 0 });
      applyMaps(m, 'rubber', { normalScale: 0.8 });
      m.envMapIntensity = 0.6;
      return track(m);
    }
    case 'concrete': {
      const m = new THREE.MeshStandardMaterial({ color: 0x8e8ba2, roughness: 0.92, metalness: 0 });
      applyMaps(m, 'concrete', { normalScale: 1.0 });
      m.envMapIntensity = 0.6;
      return track(m);
    }
    case 'signage': {
      const m = new THREE.MeshStandardMaterial({
        color: new THREE.Color(C.deck), roughness: 0.34, metalness: 0.1,
        emissive: new THREE.Color(0xffffff), emissiveIntensity: 0.35,
      });
      applyMaps(m, 'paint', { normalScale: 0.35, emissiveFromAlbedo: true });
      m.envMapIntensity = 1;
      return track(m);
    }
    case 'neon': {
      const m = new THREE.MeshStandardMaterial({
        color: 0x0a0a12, roughness: 0.3, metalness: 0,
        emissive: new THREE.Color(C.magenta), emissiveIntensity: 3,
      });
      m.envMapIntensity = 0.4;
      return track(m);
    }
    case 'lightBulb': {
      const m = new THREE.MeshStandardMaterial({
        color: 0xfff6e2, roughness: 0.22, metalness: 0,
        emissive: new THREE.Color(C.custard), emissiveIntensity: 4.2,
      });
      m.envMapIntensity = 0.5;
      return track(m);
    }
  }
}

/**
 * Holographic panel: transmissive-looking mint glass with a fresnel rim and
 * scanlines that crawl in local space. Driven by the shared `uTime` uniform.
 */
function createHolo(): THREE.MeshPhysicalMaterial {
  const m = new THREE.MeshPhysicalMaterial({
    color: 0x0a2a30,
    roughness: 0.12,
    metalness: 0,
    transparent: true,
    opacity: 0.55,
    depthWrite: false,
    side: THREE.DoubleSide,
    emissive: new THREE.Color(C.mint),
    emissiveIntensity: 2.2,
  });
  m.envMapIntensity = 1.2;
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uHoloTime = uTime;
    shader.vertexShader = `varying vec3 vHoloLocal;\n${shader.vertexShader}`.replace(
      '#include <begin_vertex>',
      '#include <begin_vertex>\n  vHoloLocal = transformed;',
    );
    shader.fragmentShader = `varying vec3 vHoloLocal;\nuniform float uHoloTime;\n${shader.fragmentShader}`.replace(
      '#include <emissivemap_fragment>',
      `#include <emissivemap_fragment>
  {
    float scan = 0.62 + 0.38 * sin((vHoloLocal.y * 26.0) - uHoloTime * 5.0);
    float sweep = smoothstep(0.72, 1.0, sin((vHoloLocal.y * 1.4) - uHoloTime * 1.3));
    float fres = pow(1.0 - abs(dot(normalize(vNormal), normalize(vViewPosition))), 2.6);
    totalEmissiveRadiance *= scan;
    totalEmissiveRadiance += vec3(0.35, 1.0, 0.85) * (fres * 1.6 + sweep * 0.9);
  }`,
    );
  };
  // Distinct cache key so three does not share a program with plain physical.
  m.customProgramCacheKey = () => 'cosmic-holo';
  return m;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Shared, cached material for a family. Never mutate the returned object —
 * clone it if you need a variant.
 */
export function getMaterial(key: MaterialKey): THREE.Material {
  buildAll();
  let m = materials.get(key);
  if (!m) {
    m = createMaterial(key);
    m.name = key;
    materials.set(key, m);
  }
  return m;
}

/**
 * Painted-metal variant tinted to an sRGB hex, cached by colour.
 * Use this for anything the player recolours.
 */
export function paintedMetal(hex: number): THREE.MeshStandardMaterial {
  buildAll();
  const key = hex >>> 0;
  let m = paintCache.get(key);
  if (!m) {
    const base = getMaterial('paintedMetal') as THREE.MeshStandardMaterial;
    m = base.clone();
    m.color = new THREE.Color(hex);
    m.name = `paint#${key.toString(16)}`;
    // clone() copies envMap/maps by reference, which is what we want.
    paintCache.set(key, m);
    ownedMaterials.push(m);
  }
  return m;
}

/** Emissive material for signage/neon at a given hex and intensity (1..6). */
export function neonMaterial(hex: number, intensity = 3): THREE.MeshStandardMaterial {
  buildAll();
  const clamped = Math.max(0.2, Math.min(6, intensity));
  const key = `${(hex >>> 0).toString(16)}@${clamped.toFixed(2)}`;
  let m = neonCache.get(key);
  if (!m) {
    const c = new THREE.Color(hex);
    m = new THREE.MeshStandardMaterial({
      // A dark base keeps the tube reading as glass in daylight; the emissive
      // does all the work once the sun goes down.
      color: c.clone().multiplyScalar(0.14),
      roughness: 0.28,
      metalness: 0,
      emissive: c,
      emissiveIntensity: clamped,
      toneMapped: true,
    });
    m.envMapIntensity = 0.4;
    m.name = `neon#${key}`;
    neonCache.set(key, m);
    track(m);
  }
  return m;
}

/**
 * Procedural textures, generated once and cached by name.
 *
 * Family sets: `<family>.albedo` | `.normal` | `.orm` for
 * regolith, basalt, crystal, ice, plaza, methane, paint, metal, concrete,
 * fabric, rubber, tie.
 * Sprites: `glow`, `spark`, `smoke`, `noise`, `scanline`.
 */
export function getTexture(name: string): THREE.Texture | undefined {
  buildAll();
  return textures.get(name);
}

/**
 * The PMREM environment map built from the sky. Set by the sky system via
 * setEnvironment(); returns null until then.
 */
export function getEnvironment(): THREE.Texture | null {
  return environment;
}

export function setEnvironment(tex_: THREE.Texture | null): void {
  environment = tex_;
  for (const m of ownedMaterials) {
    if ('envMap' in m) {
      (m as unknown as { envMap: THREE.Texture | null }).envMap = tex_;
      m.needsUpdate = true;
    }
  }
}

/** Anisotropy cap read from renderer caps; use on every albedo texture. */
export function maxAnisotropy(): number {
  return anisotropyCap;
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export class MaterialSystem implements System {
  readonly name = 'materials';

  init(ctx: GameContext): void {
    const caps = ctx.renderer.capabilities.getMaxAnisotropy();
    anisotropyCap = Math.max(1, Math.min(caps, ctx.state.quality.anisotropy));
    buildAll();
    // Textures may have been generated lazily before init (another system
    // touching getMaterial in its own module scope), so re-apply the cap.
    for (const t of owned) {
      if (t.anisotropy > 1 && t.anisotropy !== anisotropyCap) {
        t.anisotropy = anisotropyCap;
        t.needsUpdate = true;
      }
    }
    // Warm the cache so nothing pays a shader/material build cost mid-frame.
    const keys: MaterialKey[] = [
      'regolith', 'basalt', 'crystal', 'ice', 'plaza', 'methane',
      'paintedMetal', 'structuralMetal', 'darkMetal', 'glass', 'holo',
      'canopy', 'rubber', 'neon', 'lightBulb', 'trackRail', 'trackTie',
      'guestSuit', 'guestVisor', 'signage', 'concrete', 'gantry',
    ];
    for (const k of keys) getMaterial(k);
  }

  /** Keeps animated materials (holo scanlines) alive, including while paused. */
  update(_dt: number, ctx: GameContext): void {
    uTime.value = ctx.timeUniform.value;
  }

  dispose(): void {
    for (const m of ownedMaterials) m.dispose();
    for (const t of owned) t.dispose();
    ownedMaterials.length = 0;
    owned.length = 0;
    textures.clear();
    materials.clear();
    paintCache.clear();
    neonCache.clear();
    sharedBySize.clear();
    environment = null;
    built = false;
  }
}
