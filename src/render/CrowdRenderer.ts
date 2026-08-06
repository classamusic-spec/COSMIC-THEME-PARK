/**
 * Cosmic Theme Park — crowd renderer.
 *
 * Draws every guest in `state.guests` and every member of `state.staff` as a
 * chunky little astronaut. The simulation owns the records; this file owns the
 * pixels, and it never writes to a guest.
 *
 * Why it is built this way
 * ------------------------
 * A park with six hundred guests cannot afford a `Group` per character, so the
 * whole crowd is a fixed set of `InstancedMesh` parts and the per-frame work is
 * pure matrix maths:
 *
 *   near  (< 60 m)   body · helmet · visor · leg×2 · arm×2   — 5 draw calls
 *   mid   (60–140 m) one merged, un-animated astronaut       — 1 draw call
 *   far   (> 140 m)  one 84-triangle silhouette lathe        — 1 draw call
 *
 * plus one quad batch for thought bubbles and four tiny prop batches for staff
 * tools, which stay hidden while there are no staff. Offscreen characters are
 * frustum-culled before any matrix is written, and characters sitting inside a
 * ride vehicle are skipped entirely (the ride owns them for the duration).
 *
 * Colour without a material per guest
 * -----------------------------------
 * `instanceColor` alone would give one tint per character, which is not enough:
 * a readable astronaut needs a *suit* colour, an *accent* colour and neutral
 * white boots/gloves/helmet, and the backpack LED needs to be emissive on its
 * own schedule. So the geometry carries a four-channel mask —
 *
 *   `aMask.r` weight of the per-instance suit colour
 *   `aMask.g` weight of the per-instance accent colour
 *   `aMask.b` flat grey level (boots, gloves, helmet shell, visor at range)
 *   `aMask.a` emissive amount; > 0.5 means "blink", < 0.5 means "steady"
 *
 * — and three instanced attributes (`aSuit`, `aAccent`, `aPhase`) feed it. One
 * material, one program, an arbitrarily varied crowd, and the status LED blinks
 * on the GPU with zero CPU cost.
 *
 * Animation
 * ---------
 * No skinning. Every part is positioned from a hip matrix each frame:
 *
 *  * The walk cycle is driven by *measured* speed (position delta, smoothed),
 *    not by `guest.speed`, so it is right for a guest shuffling along in a
 *    queue as well as one striding down the midway.
 *  * The pelvis bobs twice per stride and each leg is stretched along its own
 *    axis so the sole lands exactly on the ground — the classic "rigid legs
 *    hover at mid-stride" tell never appears.
 *  * Idle characters shift their weight, breathe and look around on their own
 *    timer; queueing characters fidget faster and check the time on their wrist.
 *
 * Shadows are opted in by name: `LightingSystem` owns the shadow policy and
 * force-sets `castShadow` on a 2 Hz traverse, and its `NEVER_CAST` list matches
 * the `billboard.`, `decal.` and `bubble.` prefixes.
 *
 * Every tier of the character casts. The mid and far tiers used to be named
 * `billboard.crowd.*`, which opted the entire crowd past 62 m *out* of the
 * shadow map — and since the game is framed from 95–165 m, that meant the whole
 * visible crowd was shadowless while the drop tower beside it threw a crisp
 * one. They are welded solid geometry, not billboards, and they are one
 * instanced draw each in the shadow pass, so they are named `crowd.mid` /
 * `crowd.far` and they cast like everything else.
 *
 * A cast shadow alone still does not *ground* a character: the sun's shadow map
 * is fitted to a 320 m radius, at which texel size a 1.7 m figure produces no
 * resolvable contact under its own boots. So every visible character, at every
 * LOD, also writes one instance of `decal.crowd.contact` — a 12-segment disc
 * with a radial-falloff alpha, black at 0.42, lying 15 mm off the deck. That is
 * the ambient-occlusion contact patch, and it is what stops the crowd reading as
 * decals stuck on the path.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { getEnvironment, getMaterial } from '@/assets/Materials';
import { hash2 } from '@/core/rng';
import { state } from '@/core/store';
import type { GameContext, System } from '@/core/system';
import { GRID_W, GRID_H, TILE_SIZE, type Guest, type Staff, type StaffRole } from '@/core/types';
import { GUEST_SUIT_COLORS, GUEST_VISOR_COLORS, STAFF_COLORS } from '@/sim/Flavour';
import { isPathTile, pathVisualHeightWorld } from '@/world/Paths';
import { terrainHeightAt } from '@/world/Terrain';

// ---------------------------------------------------------------------------
// Proportions — authored in metres for a 1.7 m adult, scaled by `look.scale`
//
// Head-to-height is deliberately ~0.30: big friendly helmet, short chunky legs,
// soft belly. A seven-year-old should read it as a person instantly.
// ---------------------------------------------------------------------------

const HIP_Y = 0.62;          // pelvis pivot; everything hangs off this
const LEG_LEN = 0.62;        // hip -> sole at rest
/**
 * Half the stance width. This and `SHOULDER_X` are the two numbers that decide
 * whether the character reads as a person or as a pill, and both were too small:
 * at a 0.108 hip the two 0.09-radius legs left a 30 mm slot between them, which
 * closes to nothing under any anti-aliasing and photographs as one column. The
 * silhouette has to carry the limbs — nothing else in the shading model will.
 */
const HIP_X = 0.128;
const SHOULDER_Y = 1.045;
/**
 * Arms hang from here. It must exceed the torso radius at shoulder height
 * (~0.19 after the chest taper below) or the whole arm sits *inside* the body
 * and the character loses its arms entirely at every distance.
 */
const SHOULDER_X = 0.238;
const NECK_Y = 1.30;         // helmet pivot
const HELMET_R = 0.255;

/** Local offsets, relative to the hip matrix. */
const SHOULDER_LOCAL_Y = SHOULDER_Y - HIP_Y;
const NECK_LOCAL_Y = NECK_Y - HIP_Y;

/**
 * Head-to-body scale exponent.
 *
 * A guest's `look.scale` comes from the archetype table in `Flavour.ts` — 0.68
 * to 0.78 for a child, ~1.02 for an adult. Applying it as one uniform scalar to
 * the whole character produces a *miniature adult*: identical proportions,
 * identical head-to-height ratio, a tiny helmet. Real children are big-headed,
 * and that ratio is the entire silhouette read at any distance where you cannot
 * see a face.
 *
 * So the body and legs keep `scale` and the head is driven by `scale ^ 0.45`:
 *
 *   scale 0.72 (child)  -> head 0.86   — 1.20x the body's share
 *   scale 0.95 (teen)   -> head 0.98
 *   scale 1.02 (adult)  -> head 1.01   — essentially unchanged
 *
 * which is exactly the caricature a seven-year-old draws, and it makes a child
 * unmistakable in a crowd photographed from 120 m.
 */
const HEAD_EXP = 0.45;

/**
 * Pivot the mid/far vertex shader grows the head around, in geometry-local
 * space (those geometries are authored around the hip and then shifted by
 * -HIP_Y). It is the neck, so the same growth the near tier gets from its head
 * matrix falls out of the merged form.
 */
const HEAD_PIVOT_LOCAL_Y = NECK_Y - HIP_Y;
/** Below this the merged form is body; above it, head. */
const HEAD_BLEND_LO = 0.42;
const HEAD_BLEND_HI = 0.56;

// ---------------------------------------------------------------------------
// LOD + budget
// ---------------------------------------------------------------------------

/**
 * Tier ranges, in metres from the camera.
 *
 * These are set against how the game is actually framed, not against a guess.
 * The rig's default gameplay distance puts the camera 90-160 m from the crowd
 * and its scripted hero framing further still, so a 140 m mid/far boundary
 * dropped essentially the whole park into the cheapest tier at the distances a
 * player spends all their time at. 210 m keeps the limbed mid form running
 * across normal play; the far tier now only takes over past the point where a
 * guest is a couple of pixels tall.
 */
const LOD_NEAR = 62;
const LOD_MID = 210;
/** Hysteresis so a character on a boundary does not strobe between tiers. */
const LOD_HYST = 7;
/**
 * Characters within this many metres of the camera keep their thought bubble.
 * Past roughly this range the text stops being readable and the panel is just
 * a grey smear sitting on top of the park, which is the opposite of the point.
 */
const BUBBLE_RANGE = 54;
const MAX_BUBBLES = 12;
/** Near tier is the expensive one; anything past this is demoted to mid. */
const NEAR_CAP = 420;
const STAFF_CAP = 96;
/**
 * Roughly a fifth of the crowd is carrying something. Enough that a wide shot
 * always has several in it; few enough that it reads as "some people bought a
 * balloon", not as a uniform issue.
 */
const GUEST_PROP_RATE = 0.18;
/** Guest props only exist on the near tier, which is itself capped. */
const GUEST_PROP_CAP = 200;
/** Radius of the contact patch at scale 1, in metres. */
const CONTACT_R = 0.42;
/** Lift off the deck. Small enough to read as contact, large enough not to z-fight. */
const CONTACT_LIFT = 0.015;
/** Sized for the `ultra` preset plus staff, so a quality change never truncates. */
const CROWD_CAP = 1600;

const TAU = Math.PI * 2;

// ---------------------------------------------------------------------------
// Scratch — the per-frame path allocates nothing
// ---------------------------------------------------------------------------

const _hip = new THREE.Matrix4();
const _local = new THREE.Matrix4();
const _out = new THREE.Matrix4();
const _body = new THREE.Matrix4();
const _head = new THREE.Matrix4();
const _arm = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
/** Identity — the contact patch is a disc, so it never needs to be oriented. */
const _idQ = new THREE.Quaternion();
const _e = new THREE.Euler();
const _s = new THREE.Vector3();
const _one = new THREE.Vector3(1, 1, 1);
const _proj = new THREE.Matrix4();
const _frustum = new THREE.Frustum();
const _sphere = new THREE.Sphere();
const _col = new THREE.Color();

function clamp(v: number, a: number, b: number): number {
  return v < a ? a : v > b ? b : v;
}

/** Shortest signed angular difference, a -> b. */
function angleDelta(a: number, b: number): number {
  let d = b - a;
  while (d > Math.PI) d -= TAU;
  while (d < -Math.PI) d += TAU;
  return d;
}

/**
 * Height of the surface the character is actually standing on.
 *
 * The simulation writes `pos.y` from the same rule, but only at the moments it
 * moves a character. A guest who is standing still — queueing, browsing a shop,
 * waiting out a thought — keeps whatever height they had when they stopped, so
 * anything that changes the ground underneath them (a path laid, a walkway
 * restyled to a different deck lift, terrain edited) leaves them floating or
 * shin-deep until they next take a step. Resampling here costs one bilinear
 * lookup per visible character and makes that entire class of bug impossible.
 *
 * `pathVisualHeightWorld` is the bilinear form of `pathVisualHeight`: sampling
 * the tile centre would step the feet at every tile boundary, which is very
 * visible on a guest walking a sloped deck.
 */
function groundHeightAt(wx: number, wz: number): number {
  const tx = Math.floor(wx / TILE_SIZE + GRID_W / 2);
  const tz = Math.floor(wz / TILE_SIZE + GRID_H / 2);
  if (tx < 0 || tz < 0 || tx >= GRID_W || tz >= GRID_H) return terrainHeightAt(wx, wz);
  return isPathTile(tx, tz) ? pathVisualHeightWorld(wx, wz) : terrainHeightAt(wx, wz);
}

/**
 * How far the render height may disagree with the simulation's before we defer
 * to the simulation. A guest riding a coaster car or standing on a raised ride
 * platform is legitimately metres off the ground, and yanking them down to the
 * regolith would be a far worse bug than the float this fixes.
 */
const GROUND_SNAP_LIMIT = 1.2;

// ---------------------------------------------------------------------------
// Geometry authoring helpers
// ---------------------------------------------------------------------------

/** suit weight, accent weight, flat grey, emissive (>0.5 = blinking). */
type Mask = readonly [number, number, number, number];

const M_SUIT: Mask = [1, 0, 0, 0];
const M_ACCENT: Mask = [0, 1, 0, 0];
const M_WHITE: Mask = [0, 0, 0.92, 0];
const M_GLOVE: Mask = [0, 0, 0.86, 0];
const M_BOOT: Mask = [0, 0, 0.30, 0];
const M_DARK: Mask = [0, 0, 0.13, 0];
const M_PACK: Mask = [0, 0, 0.52, 0];
const M_LED: Mask = [0, 0, 0.05, 0.86];
const M_RIM: Mask = [0, 0, 0.24, 0.30];

/**
 * Stamp a mask onto a primitive and retile its UVs.
 *
 * The shared fabric/paint packs sit at `repeat = (1,1)`, so tiling density has
 * to live in the consumer's UVs — a lathe's 0..1 wrap would stretch one weave
 * cell across the whole torso. `uvScale` around 5–7 puts the thread pitch at a
 * couple of millimetres at guest scale, which is what the normal map wants.
 */
function stamp(
  geo: THREE.BufferGeometry,
  mask: Mask | ((x: number, y: number, z: number) => Mask),
  uvScale = 6,
): THREE.BufferGeometry {
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const n = pos.count;
  const data = new Float32Array(n * 4);
  if (typeof mask === 'function') {
    for (let i = 0; i < n; i++) {
      const m = mask(pos.getX(i), pos.getY(i), pos.getZ(i));
      data[i * 4] = m[0];
      data[i * 4 + 1] = m[1];
      data[i * 4 + 2] = m[2];
      data[i * 4 + 3] = m[3];
    }
  } else {
    for (let i = 0; i < n; i++) {
      data[i * 4] = mask[0];
      data[i * 4 + 1] = mask[1];
      data[i * 4 + 2] = mask[2];
      data[i * 4 + 3] = mask[3];
    }
  }
  geo.setAttribute('aMask', new THREE.BufferAttribute(data, 4));

  const uv = geo.attributes.uv as THREE.BufferAttribute | undefined;
  if (uv && uvScale !== 1) {
    for (let i = 0; i < uv.count; i++) {
      uv.setXY(i, uv.getX(i) * uvScale, uv.getY(i) * uvScale);
    }
    uv.needsUpdate = true;
  } else if (!uv) {
    geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
  }
  return geo;
}

/** Merge, dispose the parts, and fail loudly rather than returning null. */
function weld(parts: THREE.BufferGeometry[], name: string): THREE.BufferGeometry {
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  if (!merged) throw new Error(`[crowd] failed to merge ${name}`);
  merged.name = name;
  merged.computeBoundingSphere();
  return merged;
}

function sphere(r: number, w: number, h: number): THREE.SphereGeometry {
  return new THREE.SphereGeometry(r, w, h);
}

/**
 * Tag every vertex of a geometry with a variant index.
 *
 * The three guest-carried props are merged into *one* geometry and selected in
 * the vertex shader, so the whole "some guests carry something" feature costs a
 * single draw call instead of three. `mergeGeometries` requires matching
 * attribute sets, so this runs on all of them.
 */
function tagVariant(geo: THREE.BufferGeometry, v: number): THREE.BufferGeometry {
  const n = (geo.attributes.position as THREE.BufferAttribute).count;
  const data = new Float32Array(n).fill(v);
  geo.setAttribute('aVariant', new THREE.BufferAttribute(data, 1));
  return geo;
}

// ---------------------------------------------------------------------------
// The astronaut
// ---------------------------------------------------------------------------

/**
 * Torso: a lathe with a soft belly at the bottom third and a slight taper into
 * the collar, plus backpack, belt, shoulder pads, chest console and status LED.
 * Authored around the hip pivot, so the whole character hangs off one matrix.
 */
function buildBody(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  // The underside is a dome, not a flat disc: the suit has to end above the hip
  // joint with a rounded hem, or the legs read as sticks pushed into a barrel.
  // Pear, not barrel. The belly stays wide (that is the friendly read) but the
  // chest pulls in to ~0.19 so the arms hanging at SHOULDER_X clear the
  // silhouette with daylight between hand and hip. A torso that stays 0.22 all
  // the way to the collar swallows its own arms, which is exactly what the
  // previous profile did.
  const profile = [
    new THREE.Vector2(0.050, 0.590),
    new THREE.Vector2(0.172, 0.606),
    new THREE.Vector2(0.222, 0.652),
    new THREE.Vector2(0.240, 0.752),   // belly, widest point
    new THREE.Vector2(0.226, 0.880),
    new THREE.Vector2(0.196, 1.010),   // chest, pulled in for the arms
    new THREE.Vector2(0.180, 1.090),
    new THREE.Vector2(0.140, 1.152),
    new THREE.Vector2(0.040, 1.192),
  ];
  parts.push(stamp(new THREE.LatheGeometry(profile, 13), M_SUIT, 5));

  // Belt — a strong horizontal accent band right where the eye reads the waist.
  // It has to hug the torso: a torus standing proud of the lathe reads as a
  // hoop the character is holding, not as clothing.
  // Sat at 0.712 it was down on the hips, which on a pear-shaped body reads as
  // underwear rather than a waistband. On the belly's widest ring it reads as
  // a belt.
  const belt = new THREE.TorusGeometry(0.238, 0.021, 3, 14);
  belt.rotateX(Math.PI / 2);
  belt.translate(0, 0.775, 0);
  parts.push(stamp(belt, M_ACCENT, 3));

  // Shoulder pads. They sit *over* the arm pivot so the joint never shows a
  // gap between a swinging limb and the torso it hangs from — and now that the
  // shoulder is outboard of the chest, the pad is what bridges the two.
  for (const sx of [-1, 1]) {
    const pad = sphere(1, 7, 5);
    pad.scale(0.112, 0.092, 0.108);
    pad.translate(sx * SHOULDER_X, SHOULDER_Y + 0.014, 0);
    parts.push(stamp(pad, M_ACCENT, 3));
  }

  // Neck ring. Dark on purpose: helmet, collar and suit were all pale, so the
  // dome fused into the shoulders and the character read as a snowman. One
  // dark band at the neck is the cheapest way to buy a head. It sits below
  // y = NECK_Y + 0.12 - HELMET_R = 1.165 so it never intersects the dome.
  // It has to stand *proud* of the lathe to be a ring at all: the torso is
  // ~0.157 wide here, so a 0.132 collar was simply buried inside the suit.
  const collar = new THREE.CylinderGeometry(0.150, 0.180, 0.078, 12, 1, true);
  collar.translate(0, 1.122, 0);
  parts.push(stamp(collar, M_DARK, 3));

  // Life-support pack, rounded so it never reads as a glued-on box. Pushed
  // further proud of the back than before — at street level the pack is most of
  // what tells you which way a guest is facing.
  const pack = sphere(1, 8, 6);
  pack.scale(0.175, 0.222, 0.126);
  pack.translate(0, 0.935, -0.245);
  parts.push(stamp(pack, M_PACK, 4));

  // Pack trim + blinking status LED. An open cylinder rather than a torus:
  // same read at a third of the triangles, and the crowd budget is tight.
  const trim = new THREE.CylinderGeometry(0.112, 0.112, 0.030, 12, 1, true);
  trim.rotateX(Math.PI / 2);
  trim.translate(0, 1.005, -0.330);
  parts.push(stamp(trim, M_ACCENT, 2));
  const led = sphere(0.030, 4, 3);
  led.translate(0.078, 0.858, -0.330);
  parts.push(stamp(led, M_LED, 1));

  // Chest console. The two indicator pips that used to flank it cost 48
  // triangles a guest and were sub-pixel past about four metres; the panel
  // alone carries the read.
  const panel = new THREE.BoxGeometry(0.135, 0.095, 0.035);
  panel.translate(0, 1.005, 0.180);
  parts.push(stamp(panel, M_DARK, 2));

  const geo = weld(parts, 'crowd.body');
  geo.translate(0, -HIP_Y, 0);
  return geo;
}

/** One leg: tapered limb plus a rounded boot. Origin at the hip, extends -Y. */
function buildLeg(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  // Slimmer than the old 0.092. Paired with the wider HIP_X this opens a ~90 mm
  // slot between the legs, which is the difference between reading two limbs
  // and reading one tapered column.
  const limb = new THREE.CylinderGeometry(0.082, 0.064, 0.50, 7);
  limb.translate(0, -0.25, 0);
  parts.push(stamp(limb, M_SUIT, 4));

  // Boot. Dark, and deliberately oversized front-to-back — chunky boots are
  // most of what sells the Pixar proportion, and they anchor the character to
  // the walkway instead of letting it taper away into the deck.
  const boot = sphere(1, 7, 4);
  boot.scale(0.100, 0.084, 0.148);
  boot.translate(0, -0.540, 0.034);
  parts.push(stamp(boot, M_BOOT, 3));

  // Sole flash — a slim accent stripe so the feet read when they lift.
  const sole = new THREE.BoxGeometry(0.182, 0.026, 0.255);
  sole.translate(0, -0.606, 0.034);
  parts.push(stamp(sole, M_ACCENT, 2));

  return weld(parts, 'crowd.leg');
}

/** One arm: tapered sleeve plus a mitten glove. Origin at the shoulder, -Y. */
function buildArm(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const limb = new THREE.CylinderGeometry(0.080, 0.062, 0.330, 6);
  limb.translate(0, -0.168, 0);
  parts.push(stamp(limb, M_SUIT, 4));

  // Deltoid cap. Two jobs, and it has to live on the *arm* to do either.
  //
  // First, the joint: the limb is a cylinder whose flat top face sits right at
  // the shoulder, and once the arm swings or splays that face turns into view
  // as a bare elliptical disc — a visibly detached arm. Capping it from the
  // torso side cannot work, because the body's shoulder pad does not follow the
  // swing; capping it here does, at every pose.
  //
  // Second, the read: arm and torso share the suit colour, so wherever the limb
  // crosses the body there is no edge for the eye to find. An accent shoulder
  // is the one mark that separates them.
  const cap = sphere(1, 7, 4);
  cap.scale(0.090, 0.082, 0.090);
  parts.push(stamp(cap, M_ACCENT, 2));

  // Wrist cuff — an open cylinder rather than a torus: the same silhouette for
  // 14 triangles instead of 48, and there are up to 840 arms on screen.
  const cuff = new THREE.CylinderGeometry(0.070, 0.070, 0.036, 8, 1, true);
  cuff.translate(0, -0.328, 0);
  parts.push(stamp(cuff, M_ACCENT, 2));

  // Mitten, not a ping-pong ball: wider than it is deep, and tucked up against
  // the cuff so there is no gap for the eye to read as a floating sphere.
  const glove = sphere(1, 6, 4);
  glove.scale(0.088, 0.082, 0.076);
  glove.translate(0, -0.378, 0.008);
  parts.push(stamp(glove, M_GLOVE, 3));

  return weld(parts, 'crowd.arm');
}

/**
 * Helmet: white shell with a suit-coloured cap, an emissive rim light around
 * the visor aperture and a stubby antenna. Origin at the neck pivot.
 */
function buildHelmet(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  // The cap split is horizontal, so it stays clean across every radial segment.
  const shell = sphere(HELMET_R, 12, 8);
  parts.push(
    stamp(shell, (_x, y) => {
      const t = clamp((y - 0.085) / 0.05, 0, 1);
      return [t, 0, (1 - t) * 0.94, 0];
    }, 4),
  );

  // Rim light around the visor aperture — the single strongest read at night.
  // Rim light around the visor aperture, moved down with it. A torus at radius
  // 0.155 sitting at z = 0.185 lies almost exactly on the 0.255 sphere, so it
  // hugs the aperture edge instead of hovering off the brow.
  // Rim light around the visor aperture. Both this and the visor are authored
  // on an origin-centred sphere (the whole helmet is shifted onto its neck
  // pivot at the end of this function), so the ellipse is sized from the
  // aperture's own angles: half-width  R*sin(theta)*sin(phiLen/2) = 0.177,
  // half-height  R*sin(thetaLen/2) = 0.128, centred at R*cos(theta) = 0.032.
  const rim = new THREE.TorusGeometry(0.155, 0.019, 3, 14);
  rim.scale(1.14, 0.83, 1);
  rim.translate(0, 0.032, 0.185);
  parts.push(stamp(rim, M_RIM, 2));

  // Antenna.
  const stalk = new THREE.CylinderGeometry(0.0075, 0.0055, 0.145, 4);
  stalk.rotateZ(-0.22);
  stalk.translate(0.150, 0.212, -0.055);
  parts.push(stamp(stalk, M_DARK, 2));
  const tip = sphere(0.024, 4, 3);
  tip.translate(0.182, 0.278, -0.055);
  parts.push(stamp(tip, [0, 0, 0.05, 0.42], 1));

  const geo = weld(parts, 'crowd.helmet');
  // Lift the dome off the neck pivot it rotates around, so a look-around turns
  // the head rather than swinging it.
  geo.translate(0, 0.12, 0.008);
  return geo;
}

/**
 * Visor aperture: a spherical window facing +Z, a hair proud of the shell.
 *
 * Kept narrow on purpose. A wide zone wraps past the temples and stops reading
 * as a faceplate — it becomes a black band around the head, which is the single
 * fastest way to make a friendly character look sinister.
 */
function buildVisor(): THREE.BufferGeometry {
  // The polar range is the whole ballgame and the old one was simply wrong.
  // `theta` is measured from the top of the sphere, so 0.78 -> 1.58 put the
  // aperture between 45 deg and the equator: the *upper* half of the dome. That
  // is a headband worn across the brow, not a face, and it is why every capture
  // came back with guests in sleep masks.
  //
  // A face sits astride the equator. 0.94 -> 1.96 centres the patch at ~83 deg,
  // just below the widest point of the helmet, which is where a head's eyes
  // actually are. `phiLen` stays under 90 deg so the aperture stops short of
  // the temples — wrap it any further and it becomes a band around the head,
  // which is the fastest way to make a friendly character look sinister.
  const phiLen = 1.50;
  const geo = new THREE.SphereGeometry(
    HELMET_R + 0.007, 11, 7,
    Math.PI / 2 - phiLen / 2, phiLen,
    0.94, 1.02,
  );
  geo.translate(0, 0.12, 0.008);
  stamp(geo, M_SUIT, 1);
  geo.name = 'crowd.visor';
  geo.computeBoundingSphere();
  return geo;
}

/**
 * Mid tier: the whole astronaut welded into one geometry at rest pose, with the
 * visor faked as a dark patch so it still costs one draw call.
 */
function buildMid(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  // Same pear as the near tier, so crossing LOD_NEAR does not visibly inflate
  // the guest's chest and swallow their arms.
  const profile = [
    new THREE.Vector2(0.05, 0.596),
    new THREE.Vector2(0.222, 0.656),
    new THREE.Vector2(0.240, 0.780),
    new THREE.Vector2(0.196, 1.040),
    new THREE.Vector2(0.120, 1.165),
    new THREE.Vector2(0.040, 1.195),
  ];
  parts.push(stamp(new THREE.LatheGeometry(profile, 9), M_SUIT, 4));

  // An open cylinder, not a torus: 20 triangles against 60 for a band that is
  // two pixels tall at this range. Every triangle saved here buys range on
  // LOD_MID, and range on LOD_MID is what keeps guests from turning into the
  // far tier while they are still large enough to look at.
  const belt = new THREE.CylinderGeometry(0.240, 0.240, 0.052, 10, 1, true);
  belt.translate(0, 0.760, 0);
  parts.push(stamp(belt, M_ACCENT, 2));

  const pack = sphere(1, 6, 4);
  pack.scale(0.17, 0.21, 0.12);
  pack.translate(0, 0.935, -0.242);
  parts.push(stamp(pack, M_PACK, 3));

  const helm = sphere(HELMET_R, 8, 5);
  helm.translate(0, NECK_Y + 0.12, 0.008);
  parts.push(
    stamp(helm, (_x, y) => {
      const t = clamp((y - NECK_Y - 0.085) / 0.05, 0, 1);
      return [t, 0, (1 - t) * 0.94, 0];
    }, 3),
  );

  // Same aperture angles as the near tier (see `buildVisor`), so a guest does
  // not grow a headband when they cross LOD_NEAR. Faked as a flat grey level
  // rather than the physical faceplate material so the tier stays one call —
  // but lifted well off black, because a dark patch at this range is the only
  // thing on the head and it reads as a hole.
  const visor = new THREE.SphereGeometry(HELMET_R + 0.007, 8, 5, Math.PI / 2 - 0.75, 1.50, 0.94, 1.02);
  visor.translate(0, NECK_Y + 0.12, 0.008);
  parts.push(stamp(visor, [0, 0, 0.42, 0], 1));

  for (const sx of [-1, 1]) {
    const leg = new THREE.CylinderGeometry(0.082, 0.064, 0.50, 5);
    leg.translate(sx * HIP_X, HIP_Y - 0.25, 0);
    parts.push(stamp(leg, M_SUIT, 3));
    const boot = sphere(1, 5, 3);
    boot.scale(0.10, 0.082, 0.145);
    boot.translate(sx * HIP_X, HIP_Y - 0.540, 0.034);
    parts.push(stamp(boot, M_BOOT, 2));

    // Baked at the same 0.20 splay the near tier rests at, so the arms stand
    // clear of the body at this distance too — a mid-tier guest with its arms
    // tucked inside the lathe is exactly the "coloured pill" read.
    const arm = new THREE.CylinderGeometry(0.072, 0.056, 0.36, 5);
    arm.rotateZ(sx * -0.20);
    arm.translate(sx * (SHOULDER_X + 0.026), SHOULDER_Y - 0.18, 0);
    parts.push(stamp(arm, M_SUIT, 3));
    const glove = sphere(1, 5, 3);
    glove.scale(0.080, 0.088, 0.080);
    glove.translate(sx * (SHOULDER_X + 0.098), SHOULDER_Y - 0.372, 0.006);
    parts.push(stamp(glove, M_GLOVE, 2));
  }

  const geo = weld(parts, 'crowd.mid');
  geo.translate(0, -HIP_Y, 0);
  return geo;
}

/**
 * Far tier: one lathe of the whole silhouette. At 140 m a 1.7 m guest is a
 * handful of pixels, so all that has to survive is "coloured body, pale head".
 */
function buildFar(): THREE.BufferGeometry {
  // A single lathe of the whole silhouette is the cheapest thing that can be
  // drawn here, and it was the wrong thing. A body of revolution cannot have a
  // gap between its legs, so it necessarily comes out as a chess pawn: pinched
  // neck, bulbous head, skirt to the floor. That pawn is what the park reads as
  // at any wide framing, and it is the "featureless capsule" complaint.
  //
  // Splitting the same triangle budget across a torso, a head and four box
  // limbs buys the two things that make a shape read as a person from far away
  // — daylight between the legs, and a shoulder line wider than the neck. It is
  // 108 triangles against the lathe's 98, and infinitely more legible.
  const parts: THREE.BufferGeometry[] = [];

  const torso = new THREE.LatheGeometry([
    new THREE.Vector2(0.06, 0.60),
    new THREE.Vector2(0.225, 0.70),
    new THREE.Vector2(0.235, 0.95),
    new THREE.Vector2(0.07, 1.20),
  ], 6);
  parts.push(stamp(torso, M_SUIT, 2));

  const head = sphere(0.235, 6, 3);
  head.translate(0, 1.40, 0);
  parts.push(stamp(head, M_WHITE, 2));

  for (const sx of [-1, 1]) {
    // Boxes, not cylinders: at this range a limb is one or two pixels wide and
    // the only thing that survives is whether it is there at all.
    const leg = new THREE.BoxGeometry(0.15, 0.62, 0.17);
    leg.translate(sx * HIP_X, 0.31, 0.01);
    parts.push(stamp(leg, M_SUIT, 2));

    const arm = new THREE.BoxGeometry(0.12, 0.38, 0.13);
    arm.translate(sx * 0.285, 0.86, 0);
    parts.push(stamp(arm, M_SUIT, 2));
  }

  const geo = weld(parts, 'crowd.far');
  geo.translate(0, -HIP_Y, 0);
  return geo;
}

// ---------------------------------------------------------------------------
// Staff role props
// ---------------------------------------------------------------------------

/** Held props are authored around the glove, pointing down the -Y hand axis. */
function buildProp(role: StaffRole): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  switch (role) {
    case 'janitor': {
      // The glove sits ~0.65 m off the ground, so the shaft is sized to put the
      // brush head *on* the regolith rather than through it.
      const handle = new THREE.CylinderGeometry(0.018, 0.016, 0.78, 5);
      handle.rotateX(0.30);
      handle.translate(0, -0.10, 0.10);
      parts.push(stamp(handle, M_WHITE, 3));
      const head = new THREE.BoxGeometry(0.32, 0.07, 0.11);
      head.rotateX(0.30);
      head.translate(0, -0.47, 0.28);
      parts.push(stamp(head, M_ACCENT, 2));
      const bristles = new THREE.BoxGeometry(0.31, 0.10, 0.08);
      bristles.rotateX(0.30);
      bristles.translate(0, -0.53, 0.30);
      parts.push(stamp(bristles, M_DARK, 2));
      break;
    }
    case 'mechanic': {
      const shaft = new THREE.CylinderGeometry(0.022, 0.020, 0.34, 5);
      shaft.translate(0, -0.16, 0.02);
      parts.push(stamp(shaft, M_WHITE, 3));
      const jaw = new THREE.BoxGeometry(0.10, 0.09, 0.045);
      jaw.translate(0, -0.345, 0.02);
      parts.push(stamp(jaw, M_WHITE, 2));
      const grip = new THREE.TorusGeometry(0.030, 0.012, 3, 8);
      grip.rotateY(Math.PI / 2);
      grip.translate(0, -0.055, 0.02);
      parts.push(stamp(grip, M_ACCENT, 2));
      break;
    }
    case 'entertainer': {
      const wand = new THREE.CylinderGeometry(0.014, 0.012, 0.60, 5);
      wand.rotateX(-0.25);
      wand.translate(0, 0.16, -0.04);
      parts.push(stamp(wand, M_WHITE, 3));
      for (let i = 0; i < 3; i++) {
        const a = (i / 3) * TAU;
        const balloon = sphere(1, 6, 4);
        balloon.scale(0.115, 0.135, 0.115);
        balloon.translate(Math.cos(a) * 0.14, 0.56 + Math.sin(a) * 0.07, -0.12 + Math.sin(a) * 0.10);
        parts.push(stamp(balloon, i === 1 ? M_ACCENT : [0, 0, 0.85, 0.18], 2));
      }
      break;
    }
    case 'security': {
      // Worn, not held — a peaked cap that rides on the helmet.
      const crown = new THREE.CylinderGeometry(0.235, 0.255, 0.10, 12, 1, true);
      crown.translate(0, 0.215, 0.006);
      parts.push(stamp(crown, M_ACCENT, 3));
      const top = new THREE.CylinderGeometry(0.235, 0.235, 0.018, 12);
      top.translate(0, 0.268, 0.006);
      parts.push(stamp(top, M_ACCENT, 3));
      const peak = new THREE.BoxGeometry(0.30, 0.022, 0.20);
      peak.rotateX(-0.16);
      peak.translate(0, 0.182, 0.235);
      parts.push(stamp(peak, M_DARK, 2));
      break;
    }
  }
  return weld(parts, `crowd.prop.${role}`);
}

// ---------------------------------------------------------------------------
// Guest-carried props
//
// `buildProp` above is keyed on `StaffRole`, so before this every single guest
// in the park walked around empty-handed and the crowd had exactly one
// silhouette. These three are authored in *hip-local* space (origin at the hip
// pivot, +Y up) rather than around a glove, so they ride the body matrix
// directly: they keep the walk bob and the character's facing without inheriting
// the arm swing, which is what a balloon on a string and a shoulder flag
// actually do. One matrix write, no extra maths in the hot loop.
// ---------------------------------------------------------------------------

/** 0 balloon, 1 food tray, 2 backpack flag. Order matters — it is the shader's selector. */
const GUEST_PROP_COUNT = 3;

function buildGuestProps(): THREE.BufferGeometry {
  const all: THREE.BufferGeometry[] = [];

  // --- 0. balloon on a string --------------------------------------------
  // The one prop that changes the *skyline* of a crowd, and only if it clears
  // the helmet: the dome tops out at NECK_Y + 0.12 + HELMET_R = 1.68 m, so the
  // balloon sits at 2.05 m with its underside at 1.79 m. Anything lower is
  // swallowed by the head from three quarters of the compass, which is exactly
  // what the first pass got wrong.
  {
    const parts: THREE.BufferGeometry[] = [];
    // Base at the glove (0.645 m), top at the knot. Tilted so the balloon rides
    // outboard of the shoulder rather than directly over the helmet.
    const string = new THREE.CylinderGeometry(0.013, 0.013, 1.19, 4);
    string.rotateZ(-0.084);
    string.translate(0.350, 1.255, -0.010);
    parts.push(stamp(string, M_WHITE, 2));
    const balloon = sphere(1, 9, 7);
    balloon.scale(0.235, 0.265, 0.235);
    balloon.translate(0.400, 2.050, -0.010);
    parts.push(stamp(balloon, M_ACCENT, 2));
    // The knot: without it the string reads as a wire spot-welded to a ball.
    const knot = new THREE.ConeGeometry(0.050, 0.080, 6);
    knot.rotateX(Math.PI);
    knot.translate(0.400, 1.815, -0.010);
    parts.push(stamp(knot, M_ACCENT, 1));
    all.push(tagVariant(weld(parts, 'crowd.guestProp.balloon'), 0));
  }

  // --- 1. food tray -------------------------------------------------------
  // Carried two-handed at waist height, in front. Reads as "this park sells
  // things and people are buying them", which no other prop in the park says.
  {
    const parts: THREE.BufferGeometry[] = [];
    // Carried at the glove line (0.645 m) and pushed out in front of the belly,
    // which at its widest is 0.24 m — so 0.34 m of Z clears it with daylight.
    const tray = new THREE.BoxGeometry(0.420, 0.030, 0.300);
    tray.translate(0, 0.700, 0.340);
    parts.push(stamp(tray, M_WHITE, 3));
    const lip = new THREE.BoxGeometry(0.420, 0.052, 0.032);
    lip.translate(0, 0.724, 0.478);
    parts.push(stamp(lip, M_ACCENT, 2));
    const cup = new THREE.CylinderGeometry(0.060, 0.048, 0.160, 7);
    cup.translate(-0.120, 0.795, 0.325);
    parts.push(stamp(cup, M_ACCENT, 2));
    const lid = new THREE.CylinderGeometry(0.066, 0.066, 0.026, 7);
    lid.translate(-0.120, 0.886, 0.325);
    parts.push(stamp(lid, M_WHITE, 2));
    const food = sphere(1, 6, 5);
    food.scale(0.102, 0.076, 0.088);
    food.translate(0.100, 0.762, 0.340);
    parts.push(stamp(food, [0, 0, 0.62, 0.16], 2));
    all.push(tagVariant(weld(parts, 'crowd.guestProp.tray'), 1));
  }

  // --- 2. backpack-mounted pennant ---------------------------------------
  // A souvenir flag clipped to the life-support pack. Tall, thin and warm —
  // it breaks the helmet line upward the way bunting breaks a roofline, and it
  // is the cheapest motion cue in a still frame because it leans with the bob.
  {
    const parts: THREE.BufferGeometry[] = [];
    // Clipped to the pack and raked back, so the pennant flies above and behind
    // the helmet line rather than hiding behind the shoulders.
    const pole = new THREE.CylinderGeometry(0.016, 0.013, 1.50, 4);
    pole.rotateX(-0.14);
    pole.translate(-0.150, 1.120, -0.330);
    parts.push(stamp(pole, M_DARK, 2));
    // A shallow wedge rather than a plane: a zero-thickness flag disappears
    // whenever the guest turns side-on, which is most of the time.
    const cloth = new THREE.BoxGeometry(0.340, 0.210, 0.020);
    cloth.rotateY(0.22);
    cloth.translate(-0.335, 1.620, -0.400);
    parts.push(stamp(cloth, M_ACCENT, 2));
    const cloth2 = new THREE.BoxGeometry(0.220, 0.100, 0.018);
    cloth2.rotateY(0.22);
    cloth2.translate(-0.278, 1.468, -0.379);
    parts.push(stamp(cloth2, M_SUIT, 2));
    const finial = sphere(0.034, 5, 4);
    finial.translate(-0.150, 1.900, -0.442);
    parts.push(stamp(finial, [0, 0, 0.05, 0.34], 1));
    all.push(tagVariant(weld(parts, 'crowd.guestProp.flag'), 2));
  }

  const geo = weld(all, 'crowd.guestProps');
  geo.translate(0, -HIP_Y, 0);
  return geo;
}

// ---------------------------------------------------------------------------
// Contact patch
// ---------------------------------------------------------------------------

/**
 * Radial-falloff alpha for the grounding decal.
 *
 * Not a hard disc and not a linear ramp: an occlusion patch under a pair of
 * boots is dense in the middle and dies quickly, so the profile is biased dark
 * in the core (`pow 1.6` on the falloff) and taken to zero well before the rim
 * so there is never a visible circular edge on the deck.
 */
function makeContactTexture(): THREE.DataTexture {
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = ((x + 0.5) / size) * 2 - 1;
      const dy = ((y + 0.5) / size) * 2 - 1;
      const r = Math.sqrt(dx * dx + dy * dy);
      const f = Math.pow(clamp(1 - r, 0, 1), 1.6);
      const i = (y * size + x) * 4;
      data[i] = 0;
      data[i + 1] = 0;
      data[i + 2] = 0;
      data[i + 3] = Math.round(255 * f);
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

// ---------------------------------------------------------------------------
// Materials
// ---------------------------------------------------------------------------

/** Shared render clock for the LED blink; driven from `update()`. */
const uTime = { value: 0 };

const VERT_HEAD = `
attribute vec4 aMask;
attribute vec3 aSuit;
attribute vec3 aAccent;
attribute float aPhase;
varying vec4 vMask;
varying vec3 vSuitC;
varying vec3 vAccentC;
varying float vPhase;
`;

const FRAG_HEAD = `
uniform float uCrowdTime;
varying vec4 vMask;
varying vec3 vSuitC;
varying vec3 vAccentC;
varying float vPhase;
`;

/**
 * Wire the mask/instance-colour model into a standard material.
 *
 * `aMask.b` is a flat grey *level*, not a weight, so a value of 0.05 gives a
 * near-black visor and 0.92 a white boot without needing a fourth colour.
 */
function injectMask(
  m: THREE.MeshStandardMaterial,
  cacheKey: string,
  /** Extra attribute declarations, prepended to the vertex shader. */
  extraDecl = '',
  /** Extra object-space vertex code, run after `transformed` is initialised. */
  extraVert = '',
): void {
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uCrowdTime = uTime;
    shader.vertexShader = VERT_HEAD + extraDecl + shader.vertexShader.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
  vMask = aMask;
  vSuitC = aSuit;
  vAccentC = aAccent;
  vPhase = aPhase;
${extraVert}`,
    );
    shader.fragmentShader = FRAG_HEAD + shader.fragmentShader
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
  diffuseColor.rgb *= (vSuitC * vMask.r + vAccentC * vMask.g + vec3( vMask.b ));`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
  if ( vMask.a > 0.001 ) {
    float blink = 0.10 + 0.90 * step( 0.52, fract( uCrowdTime * 0.8 + vPhase ) );
    float amt = vMask.a > 0.5 ? ( vMask.a - 0.5 ) * 2.0 * blink : vMask.a * 2.0;
    totalEmissiveRadiance += vAccentC * amt * 2.6;
  }`,
      );
  };
  m.customProgramCacheKey = () => cacheKey;
}

function makeSuitMaterial(): THREE.MeshStandardMaterial {
  const m = (getMaterial('guestSuit') as THREE.MeshStandardMaterial).clone();
  m.name = 'crowd.suit';
  m.roughness = 0.68;
  m.envMapIntensity = 0.95;
  injectMask(m, 'cosmic-crowd-suit');
  return m;
}

/**
 * Suit material for the mid and far tiers.
 *
 * Those two tiers are single welded forms, so the head cannot be given its own
 * matrix the way the near tier's is — and the near tier only covers the first
 * 62 m, while the game is framed from 95–165 m. Without this the big-headed
 * child read would exist only in close-ups and every wide shot would go back to
 * a field of identical proportions. So the same `scale ^ 0.45` head growth is
 * applied on the GPU, about the neck, blended in over the collar so there is no
 * step at the seam. One extra float per instance; no extra draw call.
 */
function makeLodMaterial(): THREE.MeshStandardMaterial {
  const m = (getMaterial('guestSuit') as THREE.MeshStandardMaterial).clone();
  m.name = 'crowd.suitLod';
  m.roughness = 0.68;
  m.envMapIntensity = 0.95;
  injectMask(
    m,
    'cosmic-crowd-lod',
    LOD_HEAD_DECL,
    LOD_HEAD_VERT,
  );
  return m;
}

/**
 * Guest-carried props: one geometry holding all three variants, with everything
 * that is not the instance's variant collapsed to a degenerate point. Costs one
 * draw call for the whole feature.
 */
function makeGuestPropMaterial(): THREE.MeshStandardMaterial {
  const m = (getMaterial('guestSuit') as THREE.MeshStandardMaterial).clone();
  m.name = 'crowd.guestProp';
  m.roughness = 0.62;
  m.envMapIntensity = 0.95;
  injectMask(
    m,
    'cosmic-crowd-guestprop',
    PROP_PICK_DECL,
    PROP_PICK_VERT,
  );
  return m;
}

/**
 * Depth material twin for a tier whose vertex shader moves geometry.
 *
 * The shadow pass does not use the object's own material, so any vertex-stage
 * transform has to be repeated here or the shadow disagrees with the thing
 * casting it. For the guest props that is not cosmetic: without it every guest
 * would cast the shadow of all three props at once.
 */
function makeDepthTwin(decl: string, body: string, cacheKey: string): THREE.MeshDepthMaterial {
  const m = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  m.onBeforeCompile = (shader) => {
    shader.vertexShader = decl + shader.vertexShader.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>\n${body}`,
    );
  };
  m.customProgramCacheKey = () => cacheKey;
  return m;
}

const LOD_HEAD_DECL = 'attribute float aHeadK;\n';
const PROP_PICK_DECL = 'attribute float aVariant;\nattribute float aPick;\n';

const LOD_HEAD_VERT = `  {
    float hw = smoothstep( ${HEAD_BLEND_LO.toFixed(3)}, ${HEAD_BLEND_HI.toFixed(3)}, transformed.y );
    float hk = mix( 1.0, aHeadK, hw );
    transformed.x *= hk;
    transformed.z *= hk;
    transformed.y = ${HEAD_PIVOT_LOCAL_Y.toFixed(4)} + ( transformed.y - ${HEAD_PIVOT_LOCAL_Y.toFixed(4)} ) * hk;
  }`;

const PROP_PICK_VERT = '  if ( abs( aVariant - aPick ) > 0.5 ) transformed = vec3( 0.0 );';

function makeHelmetMaterial(): THREE.MeshStandardMaterial {
  const m = (getMaterial('paintedMetal') as THREE.MeshStandardMaterial).clone();
  m.name = 'crowd.helmet';
  m.color = new THREE.Color(0xffffff);
  m.roughness = 0.28;
  m.metalness = 0.04;
  m.envMapIntensity = 1.25;
  injectMask(m, 'cosmic-crowd-helmet');
  return m;
}

/**
 * Visor. `guestVisor` is metalness 1 with iridescence, so `diffuseColor` *is*
 * the specular F0 — tinting it tints the reflection, which is exactly how a
 * coated faceplate behaves. The base colour goes white so the per-instance
 * tint owns the whole value; the palette hexes alone would land F0 near 0.03
 * and every visor would photograph as a black hole.
 */
function makeVisorMaterial(): THREE.MeshPhysicalMaterial {
  const m = (getMaterial('guestVisor') as THREE.MeshPhysicalMaterial).clone();
  m.name = 'crowd.visorFace';
  m.color = new THREE.Color(0xffffff);
  m.roughness = 0.13;
  // Not a mirror. At metalness 1 the faceplate has no diffuse term at all, so
  // it can only show what the sky PMREM happens to hold in the reflected
  // direction — and looking down a midway that is the unlit lower hemisphere,
  // which photographs as a hole cut in the character's head. 0.66 was still far
  // too high: the captures came back with a black slot across every face. At
  // 0.26 the majority of the response is a diffuse tint the key light can
  // actually reach, and the coating survives as a sharp highlight on top.
  m.metalness = 0.26;
  m.envMapIntensity = 1.5;
  m.onBeforeCompile = (shader) => {
    shader.vertexShader = `
attribute vec3 aSuit;
varying vec3 vTintC;
` + shader.vertexShader.replace(
      '#include <begin_vertex>',
      '#include <begin_vertex>\n  vTintC = aSuit;',
    );
    // Two terms, and both are needed. The grazing-angle lift is what stops the
    // faceplate photographing as a hole punched in the head — a real coated
    // visor throws a bright edge wherever it turns away from the eye. But
    // fresnel alone goes to zero exactly where the guest is looking at you, so
    // a fresnel-only visor is bright at the edges and dead black in the middle,
    // which is the sleep-mask look the captures showed. The constant floor
    // keeps the tint alive head-on; it is kept low so the faceplate glows
    // rather than blooming out.
    shader.fragmentShader = `
varying vec3 vTintC;
` + shader.fragmentShader
      .replace(
        '#include <color_fragment>',
        '#include <color_fragment>\n  diffuseColor.rgb *= vTintC;',
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
  {
    float fres = pow( 1.0 - abs( dot( normalize( vNormal ), normalize( vViewPosition ) ) ), 2.4 );
    totalEmissiveRadiance += vTintC * ( 0.34 + fres * 0.95 );
  }`,
      );
  };
  m.customProgramCacheKey = () => 'cosmic-crowd-visor';
  return m;
}

// ---------------------------------------------------------------------------
// Instanced part wrapper
// ---------------------------------------------------------------------------

/**
 * One `InstancedMesh` plus the three per-instance colour attributes.
 *
 * Colours only change when a slot changes occupant, so the attribute buffers
 * are re-uploaded on churn rather than every frame.
 */
class Part {
  readonly mesh: THREE.InstancedMesh;
  private readonly suit: THREE.InstancedBufferAttribute;
  private readonly accent: THREE.InstancedBufferAttribute;
  private readonly phase: THREE.InstancedBufferAttribute;
  /**
   * Optional fourth per-instance float. `headK` feeds the mid/far head-growth
   * shader; `pick` selects which of the merged guest props is drawn.
   */
  private readonly extra: THREE.InstancedBufferAttribute | null = null;
  private readonly owner: Int32Array;
  private n = 0;
  private dirty = false;

  constructor(
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
    capacity: number,
    name: string,
    /** The visor reads its tint from the faceplate colour, not the suit. */
    private readonly tint: 'suit' | 'visor' = 'suit',
    private readonly extraKind: 'headK' | 'pick' | null = null,
  ) {
    this.mesh = new THREE.InstancedMesh(geo, mat, capacity);
    this.mesh.name = name;
    this.mesh.frustumCulled = false;         // we cull per character ourselves
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.count = 0;
    this.mesh.receiveShadow = true;
    this.suit = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    this.accent = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    this.phase = new THREE.InstancedBufferAttribute(new Float32Array(capacity), 1);
    geo.setAttribute('aSuit', this.suit);
    geo.setAttribute('aAccent', this.accent);
    geo.setAttribute('aPhase', this.phase);
    if (extraKind) {
      this.extra = new THREE.InstancedBufferAttribute(new Float32Array(capacity), 1);
      geo.setAttribute(extraKind === 'headK' ? 'aHeadK' : 'aPick', this.extra);
    }
    this.owner = new Int32Array(capacity).fill(-1);
  }

  get capacity(): number {
    return this.owner.length;
  }

  begin(): void {
    this.n = 0;
  }

  /** Returns false when the tier is full, so the caller can demote. */
  add(m: THREE.Matrix4, a: Actor): boolean {
    const i = this.n;
    if (i >= this.owner.length) return false;
    this.mesh.setMatrixAt(i, m);
    if (this.owner[i] !== a.key) {
      this.owner[i] = a.key;
      if (this.tint === 'visor') this.suit.setXYZ(i, a.visR, a.visG, a.visB);
      else this.suit.setXYZ(i, a.suitR, a.suitG, a.suitB);
      this.accent.setXYZ(i, a.accR, a.accG, a.accB);
      this.phase.setX(i, a.seed);
      if (this.extra) {
        this.extra.setX(i, this.extraKind === 'headK' ? a.headK : a.prop);
      }
      this.dirty = true;
    }
    this.n = i + 1;
    return true;
  }

  end(): void {
    this.mesh.count = this.n;
    this.mesh.visible = this.n > 0;
    if (this.n > 0) this.mesh.instanceMatrix.needsUpdate = true;
    if (this.dirty) {
      this.suit.needsUpdate = true;
      this.accent.needsUpdate = true;
      this.phase.needsUpdate = true;
      if (this.extra) this.extra.needsUpdate = true;
      this.dirty = false;
    }
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.dispose();
  }
}

/**
 * The contact patch batch.
 *
 * Deliberately not a `Part`: it carries no per-instance colour, it is one
 * unlit disc, and it has to stay the cheapest thing in the file because every
 * visible character in the park writes one every frame regardless of tier.
 */
class ContactPart {
  readonly mesh: THREE.InstancedMesh;
  private n = 0;
  private readonly cap: number;

  constructor(mat: THREE.Material, capacity: number) {
    this.cap = capacity;
    // 12 segments: 12 triangles. At the sizes this is ever drawn (0.84 m across,
    // seen from 40 m up) the polygon edge is well under a pixel.
    const geo = new THREE.CircleGeometry(1, 12);
    geo.rotateX(-Math.PI / 2);
    geo.name = 'crowd.contact';
    this.mesh = new THREE.InstancedMesh(geo, mat, capacity);
    // `decal.` is in the lighting system's NEVER_CAST list, which is what we
    // want: the patch *is* the shadow, it must not throw one of its own.
    this.mesh.name = 'decal.crowd.contact';
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    // Under the crowd, over the deck, below the thought bubbles.
    this.mesh.renderOrder = 2;
    this.mesh.count = 0;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  }

  begin(): void {
    this.n = 0;
  }

  add(x: number, y: number, z: number, r: number): void {
    if (this.n >= this.cap) return;
    _v.set(x, y + CONTACT_LIFT, z);
    _s.set(r, 1, r);
    _local.compose(_v, _idQ, _s);
    this.mesh.setMatrixAt(this.n, _local);
    this.n += 1;
  }

  end(): void {
    this.mesh.count = this.n;
    this.mesh.visible = this.n > 0;
    if (this.n > 0) this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.dispose();
  }
}

// ---------------------------------------------------------------------------
// Per-character render state
// ---------------------------------------------------------------------------

interface Actor {
  /** Guests use their id; staff are offset so the two never collide. */
  key: number;
  seed: number;
  scale: number;
  /**
   * Head scale *relative to the body*, i.e. `scale ^ HEAD_EXP / scale`. The near
   * tier multiplies it into the head matrix; the mid/far tiers hand it to the
   * shader. A child lands near 1.2, an adult near 1.0.
   */
  headK: number;
  /** Which guest prop this character carries: 0..2, or -1 for none. */
  prop: number;
  suitR: number; suitG: number; suitB: number;
  accR: number; accG: number; accB: number;
  visR: number; visG: number; visB: number;
  /** Walk-cycle phase, radians. */
  phase: number;
  /** Smoothed ground speed, m/s. */
  speed: number;
  /** Distance/time accumulators behind the speed measurement. */
  acc: number;
  accT: number;
  measured: number;
  /** Smoothed render heading. */
  yaw: number;
  /**
   * Constant render-only scatter, in metres, and a resting heading bias in
   * radians. Together they stop a queue reading as a lattice of identical
   * markers. Never written back to the simulation.
   */
  offX: number;
  offZ: number;
  yawBias: number;
  lastX: number;
  lastZ: number;
  /** Head look-around. */
  lookYaw: number;
  lookTarget: number;
  lookTimer: number;
  /** 0 near, 1 mid, 2 far — sticky across the hysteresis band. */
  lod: number;
  stamp: number;
  role: StaffRole | null;
}

const STAFF_KEY_BASE = 1 << 22;

/** Bright, high-contrast trims for staff so a uniform reads at a glance. */
const STAFF_ACCENTS = [0xffd166, 0xe8e6f2, 0xff7a29, 0x4fd6ff];

function toLinear(hex: number, out: THREE.Color): THREE.Color {
  return out.setHex(hex, THREE.SRGBColorSpace);
}

// ---------------------------------------------------------------------------
// Thought bubbles
// ---------------------------------------------------------------------------

const BUBBLE_COLS = 2;
const BUBBLE_ROWS = 6;
const CELL_W = 512;
const CELL_H = 160;
const BUBBLE_WORLD_W = 2.4;
/** Closer than this and the panel would fill the frame; the guest is readable
 *  enough on its own at that range. */
const BUBBLE_MIN_RANGE = 5.5;
const BUBBLE_WORLD_H = BUBBLE_WORLD_W * (CELL_H / CELL_W);

interface BubbleSlot {
  key: number;
  text: string;
  alpha: number;
  /** Live while the owner still wants a bubble; otherwise it fades and frees. */
  active: boolean;
  x: number;
  y: number;
  z: number;
  dist: number;
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export class CrowdRenderSystem implements System {
  readonly name = 'crowd';

  private ctx!: GameContext;
  private group = new THREE.Group();

  private suitMat!: THREE.MeshStandardMaterial;
  private lodMat!: THREE.MeshStandardMaterial;
  private helmetMat!: THREE.MeshStandardMaterial;
  private visorMat!: THREE.MeshPhysicalMaterial;
  private guestPropMat!: THREE.MeshStandardMaterial;
  private contactMat!: THREE.MeshBasicMaterial;
  private contactTex!: THREE.DataTexture;
  private depthTwins: THREE.MeshDepthMaterial[] = [];

  private pBody!: Part;
  private pHelmet!: Part;
  private pVisor!: Part;
  private pLeg!: Part;
  private pArm!: Part;
  private pMid!: Part;
  private pFar!: Part;
  private pGuestProp!: Part;
  private pContact!: ContactPart;
  private props = new Map<StaffRole, Part>();

  private actors = new Map<number, Actor>();
  private frame = 0;
  private env: THREE.Texture | null = null;

  // --- bubbles ---
  private bubbleCanvas: HTMLCanvasElement | null = null;
  private bubbleCtx: CanvasRenderingContext2D | null = null;
  private bubbleTex: THREE.CanvasTexture | null = null;
  private bubbleMat: THREE.MeshBasicMaterial | null = null;
  private bubbleMesh: THREE.InstancedMesh | null = null;
  private bubbleCell!: THREE.InstancedBufferAttribute;
  private bubbleAlpha!: THREE.InstancedBufferAttribute;
  private slots: BubbleSlot[] = [];
  private redraw: number[] = [];
  private texDirty = false;
  /** Reusable shortlist for the nearest talkers; never reallocated. */
  private candDist = new Float32Array(MAX_BUBBLES);
  private candGuest: Array<Guest | null> = new Array<Guest | null>(MAX_BUBBLES).fill(null);

  // ---------------------------------------------------------------------
  // Init
  // ---------------------------------------------------------------------

  init(ctx: GameContext): void {
    this.ctx = ctx;
    this.group.name = 'crowd';
    ctx.world.add(this.group);

    this.suitMat = makeSuitMaterial();
    this.lodMat = makeLodMaterial();
    this.helmetMat = makeHelmetMaterial();
    this.visorMat = makeVisorMaterial();
    this.guestPropMat = makeGuestPropMaterial();

    const cap = CROWD_CAP;
    const near = Math.min(cap, NEAR_CAP);

    this.pBody = new Part(buildBody(), this.suitMat, near, 'crowd.body');
    this.pHelmet = new Part(buildHelmet(), this.helmetMat, near, 'crowd.helmet');
    this.pVisor = new Part(buildVisor(), this.visorMat, near, 'crowd.visor', 'visor');
    this.pLeg = new Part(buildLeg(), this.suitMat, near * 2, 'crowd.leg');
    this.pArm = new Part(buildArm(), this.suitMat, near * 2, 'crowd.arm');
    // NOT prefixed `billboard.`. These are welded solid geometry and one
    // instanced draw each in the shadow pass, and naming them as billboards was
    // opting the entire crowd past 62 m out of the shadow map — see the header.
    this.pMid = new Part(buildMid(), this.lodMat, cap, 'crowd.mid', 'suit', 'headK');
    this.pFar = new Part(buildFar(), this.lodMat, cap, 'crowd.far', 'suit', 'headK');
    this.pGuestProp = new Part(
      buildGuestProps(), this.guestPropMat, GUEST_PROP_CAP, 'crowd.guestProps', 'suit', 'pick',
    );

    // The shadow pass runs its own depth material, so the two tiers whose vertex
    // shader moves geometry need a matching twin or their shadows disagree with
    // them. For the props that is the difference between one balloon and three.
    const lodDepth = makeDepthTwin(LOD_HEAD_DECL, LOD_HEAD_VERT, 'cosmic-crowd-lod-depth');
    const propDepth = makeDepthTwin(PROP_PICK_DECL, PROP_PICK_VERT, 'cosmic-crowd-guestprop-depth');
    this.pMid.mesh.customDepthMaterial = lodDepth;
    this.pFar.mesh.customDepthMaterial = lodDepth;
    this.pGuestProp.mesh.customDepthMaterial = propDepth;
    this.depthTwins.push(lodDepth, propDepth);

    this.contactTex = makeContactTexture();
    this.contactMat = new THREE.MeshBasicMaterial({
      map: this.contactTex,
      color: 0x000000,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
      depthTest: true,
      blending: THREE.NormalBlending,
      side: THREE.FrontSide,
      toneMapped: false,
    });
    this.contactMat.name = 'decal.crowd.contact';
    this.pContact = new ContactPart(this.contactMat, cap);

    for (const p of [
      this.pBody, this.pHelmet, this.pVisor, this.pLeg, this.pArm,
      this.pMid, this.pFar, this.pGuestProp,
    ]) {
      this.group.add(p.mesh);
    }
    this.group.add(this.pContact.mesh);

    for (const role of ['janitor', 'mechanic', 'entertainer', 'security'] as StaffRole[]) {
      const part = new Part(buildProp(role), this.suitMat, STAFF_CAP, `crowd.prop.${role}`);
      this.props.set(role, part);
      this.group.add(part.mesh);
    }

    this.buildBubbles();
  }

  // ---------------------------------------------------------------------
  // Bubbles
  // ---------------------------------------------------------------------

  private buildBubbles(): void {
    const canvas = document.createElement('canvas');
    canvas.width = CELL_W * BUBBLE_COLS;
    canvas.height = CELL_H * BUBBLE_ROWS;
    const c2d = canvas.getContext('2d');
    if (!c2d) return;
    c2d.clearRect(0, 0, canvas.width, canvas.height);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;

    const mat = new THREE.MeshBasicMaterial({
      map: tex,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      toneMapped: true,
    });
    mat.name = 'bubble.thought';

    const cellScale = new THREE.Vector2(1 / BUBBLE_COLS, 1 / BUBBLE_ROWS);
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uCellScale = { value: cellScale };
      shader.vertexShader = `
attribute vec2 aCell;
attribute float aAlpha;
uniform vec2 uCellScale;
varying float vAlpha;
` + shader.vertexShader.replace(
        '#include <uv_vertex>',
        `#include <uv_vertex>
  vMapUv = uv * uCellScale + aCell;
  vAlpha = aAlpha;`,
      );
      shader.fragmentShader = `
varying float vAlpha;
` + shader.fragmentShader.replace(
        '#include <map_fragment>',
        `#include <map_fragment>
  diffuseColor.a *= vAlpha;
  if ( diffuseColor.a < 0.004 ) discard;`,
      );
    };
    mat.customProgramCacheKey = () => 'cosmic-crowd-bubble';

    // Anchored at the bottom edge so the tail sits over the guest's head.
    const quad = new THREE.PlaneGeometry(1, 1);
    quad.translate(0, 0.5, 0);

    const cells = new THREE.InstancedBufferAttribute(new Float32Array(MAX_BUBBLES * 2), 2);
    const alphas = new THREE.InstancedBufferAttribute(new Float32Array(MAX_BUBBLES), 1);
    quad.setAttribute('aCell', cells);
    quad.setAttribute('aAlpha', alphas);

    const mesh = new THREE.InstancedMesh(quad, mat, MAX_BUBBLES);
    mesh.name = 'bubble.thoughts';
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.renderOrder = 6;
    mesh.count = 0;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

    for (let i = 0; i < MAX_BUBBLES; i++) {
      this.slots.push({ key: -1, text: '', alpha: 0, active: false, x: 0, y: 0, z: 0, dist: 0 });
      cells.setXY(i, (i % BUBBLE_COLS) / BUBBLE_COLS, Math.floor(i / BUBBLE_COLS) / BUBBLE_ROWS);
    }
    cells.needsUpdate = true;

    this.bubbleCanvas = canvas;
    this.bubbleCtx = c2d;
    this.bubbleTex = tex;
    this.bubbleMat = mat;
    this.bubbleMesh = mesh;
    this.bubbleCell = cells;
    this.bubbleAlpha = alphas;
    this.group.add(mesh);
  }

  /** Render one bubble cell. Cheap enough to do a couple per frame, no more. */
  private paintCell(slot: number, text: string): void {
    const c = this.bubbleCtx;
    if (!c) return;
    const col = slot % BUBBLE_COLS;
    const row = Math.floor(slot / BUBBLE_COLS);
    const ox = col * CELL_W;
    const oy = row * CELL_H;

    c.clearRect(ox, oy, CELL_W, CELL_H);
    if (!text) return;

    const pad = 10;
    const x = ox + pad;
    const y = oy + pad;
    const w = CELL_W - pad * 2;
    const h = CELL_H - pad * 2 - 26;   // leave room for the tail
    const r = 26;

    c.save();
    c.beginPath();
    c.moveTo(x + r, y);
    c.lineTo(x + w - r, y);
    c.quadraticCurveTo(x + w, y, x + w, y + r);
    c.lineTo(x + w, y + h - r);
    c.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    // Tail, pointing down at the guest.
    c.lineTo(ox + CELL_W * 0.54, y + h);
    c.lineTo(ox + CELL_W * 0.46, y + h + 24);
    c.lineTo(ox + CELL_W * 0.42, y + h);
    c.lineTo(x + r, y + h);
    c.quadraticCurveTo(x, y + h, x, y + h - r);
    c.lineTo(x, y + r);
    c.quadraticCurveTo(x, y, x + r, y);
    c.closePath();

    c.fillStyle = 'rgba(11, 13, 26, 0.88)';
    c.fill();
    c.lineWidth = 4;
    c.strokeStyle = 'rgba(79, 214, 255, 0.85)';
    c.stroke();

    // Soft inner highlight along the top edge — reads as glass, not a sticker.
    c.beginPath();
    c.moveTo(x + r, y + 5);
    c.lineTo(x + w - r, y + 5);
    c.lineWidth = 3;
    c.strokeStyle = 'rgba(180, 235, 255, 0.18)';
    c.stroke();

    // --- text -------------------------------------------------------------
    c.fillStyle = '#eef3ff';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.font = '600 40px ui-sans-serif, system-ui, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

    const maxW = w - 44;
    const words = text.split(' ');
    const lines: string[] = [];
    let line = '';
    for (const word of words) {
      const test = line ? `${line} ${word}` : word;
      if (c.measureText(test).width > maxW && line) {
        lines.push(line);
        line = word;
        if (lines.length === 2) break;
      } else {
        line = test;
      }
    }
    if (lines.length < 2 && line) lines.push(line);
    if (lines.length === 2 && c.measureText(lines[1]).width > maxW) {
      let t = lines[1];
      while (t.length > 1 && c.measureText(`${t}…`).width > maxW) t = t.slice(0, -1);
      lines[1] = `${t}…`;
    }

    const cx = ox + CELL_W / 2;
    const cy = y + h / 2;
    if (lines.length === 1) {
      c.fillText(lines[0], cx, cy);
    } else {
      c.fillText(lines[0], cx, cy - 24);
      c.fillText(lines[1], cx, cy + 24);
    }
    c.restore();
    this.texDirty = true;
  }

  // ---------------------------------------------------------------------
  // Per-frame
  // ---------------------------------------------------------------------

  update(dt: number, ctx: GameContext): void {
    uTime.value = ctx.timeUniform.value;
    this.frame += 1;
    this.syncEnvironment();

    const camera = ctx.camera;
    const cx = camera.position.x;
    const cy = camera.position.y;
    const cz = camera.position.z;

    camera.updateMatrixWorld();
    _proj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_proj);

    this.pBody.begin();
    this.pHelmet.begin();
    this.pVisor.begin();
    this.pLeg.begin();
    this.pArm.begin();
    this.pMid.begin();
    this.pFar.begin();
    this.pGuestProp.begin();
    this.pContact.begin();
    for (const p of this.props.values()) p.begin();

    // A real frame can be long (tab restore, a heavy build step); clamp so the
    // walk cycle never teleports several strides forward in one update.
    const step = Math.min(dt, 0.1);
    const t = ctx.timeUniform.value;

    for (const g of state.guests.values()) {
      if (g.goal.kind === 'onRide') continue;   // strapped in; the ride owns them
      this.drawCharacter(
        g.id, g, g.pos.x, g.pos.y, g.pos.z, g.heading, g.look.scale, null,
        g.goal.kind === 'queue', step, t, cx, cy, cz,
      );
    }
    for (const s of state.staff.values()) {
      this.drawCharacter(
        STAFF_KEY_BASE + s.id, s, s.pos.x, s.pos.y, s.pos.z, s.heading, 1.02, s.role,
        false, step, t, cx, cy, cz,
      );
    }

    this.pBody.end();
    this.pHelmet.end();
    this.pVisor.end();
    this.pLeg.end();
    this.pArm.end();
    this.pMid.end();
    this.pFar.end();
    this.pGuestProp.end();
    this.pContact.end();
    for (const p of this.props.values()) p.end();

    this.updateBubbles(step, camera, cx, cy, cz);

    if (this.frame % 120 === 0) this.sweepActors();
  }

  /** Keep the cloned materials on the sky's PMREM env map. */
  private syncEnvironment(): void {
    const env = getEnvironment();
    if (env === this.env) return;
    this.env = env;
    for (const m of [this.suitMat, this.lodMat, this.helmetMat, this.visorMat, this.guestPropMat]) {
      m.envMap = env;
      m.needsUpdate = true;
    }
  }

  // ---------------------------------------------------------------------
  // One character
  // ---------------------------------------------------------------------

  private drawCharacter(
    key: number,
    src: Guest | Staff,
    px: number,
    py: number,
    pz: number,
    heading: number,
    scale: number,
    role: StaffRole | null,
    queueing: boolean,
    dt: number,
    time: number,
    camX: number,
    camY: number,
    camZ: number,
  ): void {
    const a = this.actorFor(key, src, scale, role);
    a.stamp = this.frame;

    // --- break the lattice --------------------------------------------------
    // The simulation parks queueing and idle guests on tile centres, so a busy
    // queue photographs as a perfectly regular grid of characters — the single
    // strongest "these are markers, not people" cue in the whole frame. A fixed
    // per-guest offset of a few centimetres, applied here and never written
    // back, scatters the grid without touching pathfinding, collision or
    // spacing. It is constant per guest, so nobody drifts or jitters.
    px += a.offX;
    pz += a.offZ;

    // --- feet on the deck ---------------------------------------------------
    const ground = groundHeightAt(px, pz);
    if (Math.abs(ground - py) < GROUND_SNAP_LIMIT) py = ground;

    // --- kinematics (cheap; runs even for culled characters so nobody pops
    //     back into view mid-stride with a frozen pose) ---------------------
    // Speed is *measured*, not read from `guest.speed`: a guest shuffling up a
    // queue and a guest striding down the midway share a `speed` field but need
    // very different cadences.
    //
    // It has to be measured over a window rather than per frame. The simulation
    // steps at 20 Hz while this runs at 60, so a naive `moved / dt` reads three
    // times the true speed on tick frames and zero on the two frames between —
    // which comes out as a visible three-frame limp. Accumulating distance over
    // a fifth of a second spans at least four sim steps at any clock speed.
    a.acc += Math.hypot(px - a.lastX, pz - a.lastZ);
    a.accT += dt;
    a.lastX = px;
    a.lastZ = pz;
    if (a.accT >= 0.2) {
      a.measured = Math.min(a.acc / a.accT, 5);
      a.acc = 0;
      a.accT = 0;
    }
    a.speed += (a.measured - a.speed) * (1 - Math.exp(-9 * dt));

    const stride = clamp(a.speed / 1.55, 0, 1.25);
    const walking = a.speed > 0.16;

    // A walking guest faces where they are going; a stopped one keeps a fixed
    // personal offset, so a queue is people loosely facing forward rather than
    // a rank of identically-oriented markers.
    a.yaw += angleDelta(a.yaw, walking ? heading : heading + a.yawBias)
      * (1 - Math.exp(-8 * dt));

    if (walking) {
      // Low gravity: a slightly lazier cadence than an earthbound walk.
      a.phase += TAU * (0.35 + a.speed * 0.42) * dt;
      if (a.phase > TAU) a.phase -= TAU;
    } else {
      // Idle characters keep the cycle drifting so nobody freezes mid-step.
      a.phase += TAU * 0.06 * dt;
      if (a.phase > TAU) a.phase -= TAU;
    }

    // Look-around: a new target every few seconds, eased.
    a.lookTimer -= dt;
    if (a.lookTimer <= 0) {
      const r = hash2(a.key, this.frame & 1023, 0x10c);
      a.lookTimer = 1.8 + r * 3.4;
      a.lookTarget = walking ? (r - 0.5) * 0.35 : (r - 0.5) * 1.5;
    }
    a.lookYaw += (a.lookTarget - a.lookYaw) * (1 - Math.exp(-3.2 * dt));

    // --- cull + LOD --------------------------------------------------------
    const dx = px - camX;
    const dy = py - camY;
    const dz = pz - camZ;
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);

    // The band widens for whichever tier the character is already in, so a
    // guest loitering on a boundary does not strobe between forms.
    const nearEdge = LOD_NEAR + (a.lod === 0 ? LOD_HYST : 0);
    const midEdge = LOD_MID + (a.lod <= 1 ? LOD_HYST : 0);
    a.lod = dist < nearEdge ? 0 : dist < midEdge ? 1 : 2;

    _sphere.center.set(px, py + 0.9 * a.scale, pz);
    _sphere.radius = 1.25 * a.scale;
    if (!_frustum.intersectsSphere(_sphere)) return;

    // --- pose --------------------------------------------------------------
    const seedT = time + a.seed * 37;
    const phase = a.phase;
    const sinP = Math.sin(phase);
    const cosP = Math.cos(phase);

    // Pelvis rises at mid-stance (legs together) and dips at full stride.
    let bob = walking ? 0.024 * stride * Math.cos(2 * phase) : 0;
    // Idle: breathing plus a slow weight shift.
    const sway = Math.sin(seedT * 0.8);
    const fidget = queueing ? Math.sin(seedT * 2.3) : 0;
    if (!walking) bob += Math.sin(seedT * 0.9) * 0.007;

    const roll = walking
      ? sinP * 0.05 * stride
      : sway * 0.026 + fidget * 0.02;
    const pitch = walking ? -0.075 * stride : (queueing ? 0.012 * fidget : 0.01 * sway);
    const yawSway = walking ? sinP * 0.045 * stride : sway * 0.03;

    _v.set(px, py, pz);
    _e.set(0, a.yaw, 0, 'YXZ');
    _q.setFromEuler(_e);
    _s.setScalar(a.scale);
    _hip.compose(_v, _q, _s);

    // Hip-local: bob + lean, in the character's own frame.
    _v2.set(!walking ? sway * 0.012 : 0, HIP_Y + bob, 0);
    _e.set(pitch, yawSway, roll, 'YXZ');
    _q.setFromEuler(_e);
    _local.compose(_v2, _q, _one);
    // Every other part hangs off this one matrix, so it must not be scratch
    // that the limb loops below reuse.
    _body.multiplyMatrices(_hip, _local);

    // --- contact patch ------------------------------------------------------
    // Every visible character at every tier, written from the same place as the
    // body matrix so the two can never disagree. The sun's cast shadow says
    // "there is a figure here and the light is over there"; this says "and its
    // boots are touching the deck", which the shadow map physically cannot at a
    // 320 m fit. Without it the crowd floats no matter how good the lighting is.
    this.pContact.add(px, py, pz, CONTACT_R * a.scale);

    if (a.lod === 2) {
      this.pFar.add(_body, a);
      return;
    }
    if (a.lod === 1) {
      if (this.pMid.add(_body, a)) return;
      this.pFar.add(_body, a);
      return;
    }

    if (!this.pBody.add(_body, a)) {
      // Near tier is full — this character is further away than the ones that
      // got in, so the merged form is the right place for it.
      if (!this.pMid.add(_body, a)) this.pFar.add(_body, a);
      return;
    }

    // --- carried prop -------------------------------------------------------
    // Authored in hip-local space, so it rides the body matrix straight: no
    // extra multiply, and the balloon stays upright instead of swinging with an
    // arm. Near tier only — past 62 m the string is sub-pixel and the balloon
    // itself is already carried by the mid form's silhouette variety.
    if (a.prop >= 0) this.pGuestProp.add(_body, a);

    // --- head --------------------------------------------------------------
    const headYaw = a.lookYaw + (walking ? -sinP * 0.04 : 0);
    const headPitch = walking ? -0.03 * stride : Math.sin(seedT * 0.55) * 0.05;
    _v2.set(0, NECK_LOCAL_Y, 0);
    _e.set(headPitch, headYaw, walking ? -sinP * 0.02 : 0, 'YXZ');
    _q.setFromEuler(_e);
    // The head is the one part that does NOT inherit the body's uniform scale.
    // `compose` is T·R·S, so scaling here grows the helmet and visor about the
    // neck without moving the neck — which is exactly the caricature that makes
    // a 0.72-scale guest read as a child rather than as a shrunken adult.
    _s.setScalar(a.headK);
    _local.compose(_v2, _q, _s);
    _head.multiplyMatrices(_body, _local);
    this.pHelmet.add(_head, a);
    this.pVisor.add(_head, a);

    // --- legs --------------------------------------------------------------
    // Each leg is stretched along its own axis so the sole lands exactly on the
    // ground: rigid legs rotating about a bobbing hip is the classic "guests
    // hover" tell, and it is very visible at street level.
    const swingAmp = walking ? 0.30 + 0.32 * stride : 0;
    for (let s = 0; s < 2; s++) {
      const side = s === 0 ? -1 : 1;
      const lp = s === 0 ? phase : phase + Math.PI;
      const swing = walking ? Math.sin(lp) * swingAmp : side * 0.035 + (queueing ? fidget * 0.05 * side : 0);
      // Airborne while the leg travels forward; peak clearance at mid-swing.
      const lift = walking ? Math.max(0, Math.cos(lp)) * 0.075 * stride : 0;
      const cosS = Math.max(0.35, Math.cos(swing));
      const stretch = clamp((HIP_Y + bob - lift) / (LEG_LEN * cosS), 0.86, 1.14);

      _v2.set(side * HIP_X, 0, 0);
      // A touch of outward splay: dead-vertical legs read as a pair of pipes,
      // and the slight A-frame is what makes the stance look planted.
      _e.set(swing, 0, side * 0.045, 'XYZ');
      _q.setFromEuler(_e);
      _s.set(1, stretch, 1);
      _local.compose(_v2, _q, _s);
      _out.multiplyMatrices(_body, _local);
      this.pLeg.add(_out, a);
    }

    // --- arms --------------------------------------------------------------
    // Checking the time in a long queue: a short, telegraphed gesture on a
    // per-character clock, so a line of guests never does it in unison.
    const watch = queueing && ((seedT * 0.12) % 1) < 0.14;
    for (let s = 0; s < 2; s++) {
      const side = s === 0 ? -1 : 1;
      let swing = walking ? -Math.sin(s === 0 ? phase : phase + Math.PI) * swingAmp * 0.72 : 0;
      // Splay has to be large enough to put visible background between the hand
      // and the hip. At 0.20 rad the glove clears the belly by ~100 mm; the old
      // 0.11-0.14 tucked it against the torso, where an arm and a body of the
      // same suit colour merge into one shape at any distance.
      let splay = 0.21;
      if (!walking) {
        swing = Math.sin(seedT * 0.7 + s) * 0.06 + (queueing ? fidget * 0.09 : 0);
        splay = 0.20 + (queueing ? Math.abs(fidget) * 0.05 : 0);
      }
      if (watch && s === 1) {
        swing = -1.15;
        splay = 0.55;
      }
      _v2.set(side * SHOULDER_X, SHOULDER_LOCAL_Y, 0);
      _e.set(swing, 0, side * splay, 'XYZ');
      _q.setFromEuler(_e);
      _local.compose(_v2, _q, _one);
      _arm.multiplyMatrices(_body, _local);
      this.pArm.add(_arm, a);

      // Staff carry their tool in the right hand; the security cap rides the
      // helmet instead, so it is anchored off the head matrix.
      if (role && s === 1) {
        const part = this.props.get(role);
        if (part) {
          if (role === 'security') {
            part.add(_head, a);
          } else {
            _v2.set(0, -0.40, 0.02);
            _e.set(0.15, 0, 0, 'XYZ');
            _q.setFromEuler(_e);
            _local.compose(_v2, _q, _one);
            _out.multiplyMatrices(_arm, _local);
            part.add(_out, a);
          }
        }
      }
    }
  }

  // ---------------------------------------------------------------------
  // Actors
  // ---------------------------------------------------------------------

  private actorFor(key: number, src: Guest | Staff, scale: number, role: StaffRole | null): Actor {
    let a = this.actors.get(key);
    if (a) return a;

    const seed = hash2(key, 7, 0xc0ffee);
    let suitHex: number;
    let accentHex: number;
    let visorHex: number;

    if (role) {
      suitHex = STAFF_COLORS[role] ?? 0xe8e6f2;
      accentHex = STAFF_ACCENTS[(src as Staff).look.accent % STAFF_ACCENTS.length];
      visorHex = GUEST_VISOR_COLORS[(key * 3) % GUEST_VISOR_COLORS.length];
    } else {
      const look = (src as Guest).look;
      suitHex = GUEST_SUIT_COLORS[look.suit % GUEST_SUIT_COLORS.length];
      // Never let the accent land on the suit colour — a monochrome astronaut
      // loses all of its shape reads.
      let ai = look.accent % GUEST_SUIT_COLORS.length;
      if (ai === look.suit % GUEST_SUIT_COLORS.length) {
        ai = (ai + 5) % GUEST_SUIT_COLORS.length;
      }
      accentHex = GUEST_SUIT_COLORS[ai];
      visorHex = GUEST_VISOR_COLORS[look.visor % GUEST_VISOR_COLORS.length];
    }

    toLinear(suitHex, _col);
    const sr = _col.r, sg = _col.g, sb = _col.b;
    toLinear(accentHex, _col);
    const ar = _col.r, ag = _col.g, ab = _col.b;
    // Lifted well off black: the visor is metal, so this value *is* its
    // reflection tint and a dark one would swallow the sky it should mirror.
    toLinear(visorHex, _col);
    // The floor matters more than the palette here. The visor faces the camera
    // on a head that is a third of the character, so whatever value it settles
    // at is what the guest's *face* is worth — and a floor of 0.26 landed it in
    // the dark under a low sun, which is the black-rectangle look. Starting the
    // tint near mid-grey keeps the faceplate coloured and lit at every hour,
    // and the palette hue still comes through in the top term.
    const vr = clamp(0.44 + _col.r * 3.0, 0, 0.95);
    const vg = clamp(0.52 + _col.g * 3.0, 0, 0.96);
    const vb = clamp(0.62 + _col.b * 3.0, 0, 1.0);

    // Head-to-body ratio, resolved once per character. See HEAD_EXP.
    const headK = Math.pow(scale, HEAD_EXP) / scale;

    // Who is carrying something. Staff already carry their tool, so this is
    // guests only; the hash is stable per guest so nobody's balloon flickers.
    const prop = role !== null || hash2(key, 61, 0x9a11ee) >= GUEST_PROP_RATE
      ? -1
      : Math.min(GUEST_PROP_COUNT - 1, Math.floor(hash2(key, 67, 0x9a12ee) * GUEST_PROP_COUNT));

    a = {
      key,
      seed,
      scale,
      headK,
      prop,
      suitR: sr, suitG: sg, suitB: sb,
      accR: ar, accG: ag, accB: ab,
      visR: vr, visG: vg, visB: vb,
      phase: seed * TAU,
      speed: 0,
      acc: 0,
      accT: 0,
      measured: 0,
      yaw: src.heading,
      // Three independent hashes: a shared one would put the scatter on a
      // diagonal and simply rotate the lattice rather than dissolve it.
      offX: (hash2(key, 11, 0x5eed1) - 0.5) * 0.30,
      offZ: (hash2(key, 23, 0x5eed2) - 0.5) * 0.30,
      yawBias: (hash2(key, 41, 0x5eed3) - 0.5) * 0.7,
      lastX: src.pos.x,
      lastZ: src.pos.z,
      lookYaw: 0,
      lookTarget: 0,
      lookTimer: seed * 3,
      lod: 1,
      stamp: this.frame,
      role,
    };
    this.actors.set(key, a);
    return a;
  }

  private sweepActors(): void {
    const cutoff = this.frame - 240;
    for (const [key, a] of this.actors) {
      if (a.stamp < cutoff) this.actors.delete(key);
    }
  }

  // ---------------------------------------------------------------------
  // Thought bubbles
  // ---------------------------------------------------------------------

  private updateBubbles(
    dt: number,
    camera: THREE.PerspectiveCamera,
    camX: number,
    camY: number,
    camZ: number,
  ): void {
    const mesh = this.bubbleMesh;
    if (!mesh) return;

    // 1. Keep the slots whose owner still has something to say.
    for (const slot of this.slots) {
      if (!slot.active) continue;
      const g = state.guests.get(slot.key);
      if (!g || g.thoughtTimer <= 0 || g.thought !== slot.text || g.goal.kind === 'onRide') {
        slot.active = false;
        continue;
      }
      const dx = g.pos.x - camX;
      const dy = g.pos.y - camY;
      const dz = g.pos.z - camZ;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d > BUBBLE_RANGE + 10 || d < BUBBLE_MIN_RANGE * 0.6) {
        slot.active = false;
        continue;
      }
      const a = this.actors.get(g.id);
      slot.x = g.pos.x;
      slot.y = g.pos.y + (a ? a.scale : 1) * 1.82;
      slot.z = g.pos.z;
      slot.dist = d;
    }

    // 2. Fill free slots with the nearest unclaimed talkers. One scan of the
    //    crowd, keeping a tiny insertion-sorted shortlist — a pass per free
    //    slot would be twelve full walks of a six-hundred-guest map per frame.
    let free = 0;
    for (const s of this.slots) if (!s.active && s.alpha <= 0.02) free += 1;
    if (free > 0) {
      const want = Math.min(free, MAX_BUBBLES);
      let found = 0;
      for (const g of state.guests.values()) {
        if (g.thoughtTimer <= 0 || !g.thought || g.goal.kind === 'onRide') continue;
        let taken = false;
        for (const s of this.slots) {
          if (s.key === g.id && (s.active || s.alpha > 0)) { taken = true; break; }
        }
        if (taken) continue;
        const dx = g.pos.x - camX;
        const dy = g.pos.y - camY;
        const dz = g.pos.z - camZ;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (d >= BUBBLE_RANGE || d < BUBBLE_MIN_RANGE) continue;
        if (found === want && d >= this.candDist[found - 1]) continue;
        _sphere.center.set(g.pos.x, g.pos.y + 1.6, g.pos.z);
        _sphere.radius = 2;
        if (!_frustum.intersectsSphere(_sphere)) continue;

        let at = found < want ? found : want - 1;
        while (at > 0 && this.candDist[at - 1] > d) {
          this.candDist[at] = this.candDist[at - 1];
          this.candGuest[at] = this.candGuest[at - 1];
          at -= 1;
        }
        this.candDist[at] = d;
        this.candGuest[at] = g;
        if (found < want) found += 1;
      }

      for (let i = 0; i < found; i++) {
        const g = this.candGuest[i];
        if (!g) continue;
        let idx = -1;
        for (let s = 0; s < this.slots.length; s++) {
          if (!this.slots[s].active && this.slots[s].alpha <= 0.02) { idx = s; break; }
        }
        if (idx < 0) break;
        const slot = this.slots[idx];
        const a = this.actors.get(g.id);
        slot.key = g.id;
        slot.text = g.thought;
        slot.active = true;
        slot.alpha = 0;
        slot.x = g.pos.x;
        slot.y = g.pos.y + (a ? a.scale : 1) * 1.82;
        slot.z = g.pos.z;
        slot.dist = this.candDist[i];
        if (this.redraw.indexOf(idx) < 0) this.redraw.push(idx);
      }
      this.candGuest.fill(null);
    }

    // 3. Repaint at most two cells per frame — a full atlas re-upload is the
    //    only expensive thing bubbles do, and it never needs to be urgent.
    for (let i = 0; i < 2 && this.redraw.length > 0; i++) {
      const idx = this.redraw.shift();
      if (idx === undefined) break;
      this.paintCell(idx, this.slots[idx].text);
    }
    if (this.texDirty && this.bubbleTex) {
      this.bubbleTex.needsUpdate = true;
      this.texDirty = false;
    }

    // 4. Fade and place.
    let n = 0;
    const camQ = camera.quaternion;
    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];
      const target = s.active ? 1 : 0;
      s.alpha += (target - s.alpha) * (1 - Math.exp(-6 * dt));
      if (s.alpha <= 0.01) {
        s.alpha = 0;
        this.bubbleAlpha.setX(i, 0);
        continue;
      }
      // Sized by distance so the bubble holds a roughly constant *screen* size.
      // A fixed world size is worse in both directions: unreadable across the
      // park, and a wall of panel across the frame when a guest walks past the
      // lens. Clamped at both ends so it never shrinks below the text's
      // legibility floor or grows past the head it belongs to.
      const grow = clamp(s.dist / 15, 0.42, 3.3);
      const pop = 0.86 + 0.14 * s.alpha;
      _v.set(s.x, s.y + (0.10 + 0.22 * grow) * s.alpha, s.z);
      _s.set(BUBBLE_WORLD_W * grow * pop, BUBBLE_WORLD_H * grow * pop, 1);
      _local.compose(_v, camQ, _s);
      mesh.setMatrixAt(n, _local);
      // Instances are drawn in slot order, so the cell attribute has to follow
      // the compaction rather than staying pinned to the slot index.
      this.bubbleCell.setXY(n, (i % BUBBLE_COLS) / BUBBLE_COLS, Math.floor(i / BUBBLE_COLS) / BUBBLE_ROWS);
      this.bubbleAlpha.setX(n, s.alpha);
      n += 1;
    }
    mesh.count = n;
    mesh.visible = n > 0;
    if (n > 0) {
      mesh.instanceMatrix.needsUpdate = true;
      this.bubbleCell.needsUpdate = true;
      this.bubbleAlpha.needsUpdate = true;
    }
  }

  // ---------------------------------------------------------------------
  // Teardown
  // ---------------------------------------------------------------------

  dispose(): void {
    for (const p of [
      this.pBody, this.pHelmet, this.pVisor, this.pLeg, this.pArm,
      this.pMid, this.pFar, this.pGuestProp,
    ]) {
      if (p) p.dispose();
    }
    this.pContact?.dispose();
    for (const p of this.props.values()) p.dispose();
    this.props.clear();

    this.suitMat?.dispose();
    this.lodMat?.dispose();
    this.helmetMat?.dispose();
    this.visorMat?.dispose();
    this.guestPropMat?.dispose();
    this.contactMat?.dispose();
    this.contactTex?.dispose();
    for (const m of this.depthTwins) m.dispose();
    this.depthTwins.length = 0;

    if (this.bubbleMesh) {
      this.bubbleMesh.geometry.dispose();
      this.bubbleMesh.dispose();
      this.bubbleMesh = null;
    }
    this.bubbleMat?.dispose();
    this.bubbleTex?.dispose();
    this.bubbleMat = null;
    this.bubbleTex = null;
    this.bubbleCtx = null;
    this.bubbleCanvas = null;
    this.slots.length = 0;
    this.redraw.length = 0;

    this.group.removeFromParent();
    this.group.clear();
    this.actors.clear();
  }
}
