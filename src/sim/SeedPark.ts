/**
 * Luna Prime — the opening park.
 *
 * This is the layout a player sees in the first frame of a new game, and the
 * only piece of authored *level design* in the project: everything else in
 * `src/sim` is systems. It is kept in its own file precisely because it is
 * content — it changes for aesthetic reasons, on a different clock from the
 * placement rules in `@/build/BuildController`, which it merely calls.
 *
 * Design intent
 * -------------
 * A theme park is read from the gate, in three moves:
 *
 *  1. **The causeway.** The southern rim of the crater is cut by a single
 *     narrow corridor — about twenty metres of flat ground and nothing else —
 *     so the approach is a three-wide lit causeway between rock walls, dressed
 *     with lamps, banner poles and benches and pointed straight at the Comet
 *     Chaser's lift hill. You cannot see the park until you are in it.
 *  2. **The plaza.** The causeway opens into a funnel, then into Founders
 *     Plaza: a genuine square, nineteen by thirteen tiles, with the coolant
 *     fountain at its heart, crystal and glass trees standing *in* the deck
 *     rather than around its edge, and the Lunar Carousel and Moon Hopper
 *     facing each other across it. This is the destination, not a wide bit of
 *     corridor.
 *  3. **The loop.** North of the plaza the network is a ring, never a tree:
 *     a spine up the middle, a cross avenue, two spurs and a north avenue,
 *     closed by a south link. A guest can always walk on rather than turn
 *     around, which is what stops the crowd sim from pooling in cul-de-sacs.
 *
 * Skyline
 * -------
 * Eleven attractions in three deliberate height tiers, so the silhouette has
 * a foreground, a midground and a back:
 *
 *   tier 3  Zero-G Drop 42 m · Comet Chaser 38 m · Observatory Wheel 30 m ·
 *           Solar Swing 26 m          — the far (north) skyline, plus the
 *                                       wheel standing on the crossroads
 *   tier 2  Sky Tram 24 m · Methane Flume 20 m · Orbit Spinner 18 m
 *   tier 1  Lunar Carousel 9 m · Moon Hopper 8 m · Rocket Pups 5 m ·
 *           Crater Crawler 4 m
 *
 * The headline coaster sits dead on the promenade axis at the north end, so
 * from the gate the lift hill *is* the skyline.
 *
 * Cost model
 * ----------
 * Measured at the `street` framing with a full crowd, on the `high` preset —
 * every number below is a *rendered* draw call, so it counts the shadow map and
 * the GTAO normal buffer as well as the beauty pass, which is why one mesh is
 * worth about three:
 *
 *   ride          ~10 calls each — per placement
 *   shop/facility  ~8 calls each — per placement
 *   scenery       ~10 calls per **definition**, whatever the count
 *   walkway         4 calls for the entire network
 *
 * That shape is what the layout is tuned around. Scenery is nearly free by the
 * hundred and expensive by the *kind*, so this file spends lavishly on the
 * count — lamps every few tiles down every corridor, planters and crystal at
 * every junction, arches at every gateway, 180-odd props in all — out of a
 * deliberately short list of nine definitions. Rides and stalls are charged per
 * placement, so there are eleven of each rather than twenty, and every one has
 * to earn its slot with a height tier, a ride class or a need nothing else in
 * the park covers.
 *
 * Placement failures are *expected*: the lists below are dense on purpose and
 * `BuildController` is the authority on what actually fits. Anything that lands
 * on another prop, on a walkway or on ground the terrain generator left too
 * bumpy is simply skipped, and the park is designed to still read with those
 * gaps in it.
 */
import { placeEntity, placePath } from '@/build/BuildController';
import { state } from '@/core/store';
import { hireStaff } from '@/sim/Staff';
import type { StaffRole } from '@/core/types';

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/** One authored placement. `r` is a quarter-turn count, default 0. */
interface SeedProp {
  id: string;
  x: number;
  z: number;
  r?: number;
}

/** Path styles used by the layout. */
const GLOW = 'path-glowstone';
const PLAS = 'path-plasteel';

/** The starting crew, hired the moment the gates open. */
/**
 * A crew sized for the park we actually seed — 11 rides, 11 shops and a midway
 * that fills with ~900 guests. Four hands left staffing at 21% and the coverage
 * bar in the red before the player had done anything wrong, which reads as the
 * park being broken rather than as a decision they get to make.
 */
const STARTING_CREW: readonly StaffRole[] = [
  'janitor', 'janitor', 'janitor', 'janitor',
  'mechanic', 'mechanic',
  'entertainer', 'entertainer',
  'security',
];

/**
 * Landmark tiles the whole layout is measured from. The promenade axis is
 * x 46–48 because that is the only column that survives the rim cut; the gate
 * itself is `state.entranceTile`, which sits on it.
 */
const AXIS_W = 46;
const AXIS_E = 48;
/** Columns immediately outside the promenade — where its dressing stands. */
const VERGE_W = AXIS_W - 1;
const VERGE_E = AXIS_E + 1;

// ---------------------------------------------------------------------------
// Placement helpers
// ---------------------------------------------------------------------------

let placedCount = 0;
let skippedCount = 0;

function unlock(id: string): void {
  state.unlocked.add(id);
}

/** Place one authored prop, free of charge and ignoring the research lock. */
function put(id: string, x: number, z: number, r = 0): void {
  unlock(id);
  if (placeEntity(id, x, z, r, { free: true }).ok) placedCount += 1;
  else skippedCount += 1;
}

function putAll(id: string, cells: ReadonlyArray<readonly [number, number]>): void {
  for (const [x, z] of cells) put(id, x, z);
}

/** Lay a solid rectangle of walkway. Tiles already claimed are left alone. */
function deck(defId: string, x0: number, z0: number, x1: number, z1: number): void {
  unlock(defId);
  for (let z = z0; z <= z1; z++) {
    for (let x = x0; x <= x1; x++) placePath(defId, x, z, { free: true });
  }
}

/**
 * Dress one corridor: lamps down both verges at `step`, with a bench on one
 * side and a recycler bin on the other at twice that spacing so the rhythm
 * never reads as a stencil.
 *
 * `axis` is the direction the corridor *runs*: 'z' for a north–south walkway
 * (whose verges are two columns) and 'x' for an east–west one.
 */
function verges(
  axis: 'x' | 'z',
  from: number,
  to: number,
  near: number,
  far: number,
  step: number,
  offset: number,
): void {
  for (let t = from; t <= to; t += step) {
    if (axis === 'z') {
      put('sce-lamp', near, t);
      put('sce-lamp', far, t);
    } else {
      put('sce-lamp', t, near);
      put('sce-lamp', t, far);
    }
  }
  for (let t = from + offset; t <= to; t += step * 2) {
    if (axis === 'z') {
      put('sce-bench', near, t);
      put('sce-bin', far, t);
    } else {
      put('sce-bench', t, near);
      put('sce-bin', t, far);
    }
  }
}

// ---------------------------------------------------------------------------
// 1 — plaza furniture
// ---------------------------------------------------------------------------

/**
 * Everything that stands *inside* Founders Plaza goes down before the deck
 * does, because `placePath` refuses an occupied tile: laying the square
 * afterwards makes the glowstone flow around the fountain, the crystal and the
 * glass trees automatically, with no hand-authored hole list to keep in step.
 *
 * The density here is the whole point. A square this size with a fountain in
 * the middle and nothing else photographs as a car park — the first version of
 * this layout did exactly that — so the deck carries four glass trees, two
 * crystal clusters, a ring of planters, eight benches, bins and a dozen lamps,
 * arranged in concentric rings around the fountain so the eye is walked into
 * the centre instead of across an empty plane.
 */
function dressPlaza(): void {
  put('sce-fountain', 46, 63);

  // Inner ring: seating and planters facing the water.
  putAll('sce-planter', [[45, 61], [49, 61], [45, 67], [49, 67]]);
  putAll('sce-bench', [[44, 62], [50, 62], [44, 66], [50, 66], [45, 60], [49, 60], [45, 68], [49, 68]]);
  putAll('sce-bin', [[44, 64], [50, 64], [44, 60], [50, 68]]);

  // Middle ring: the trees the square is named for, one at each diagonal.
  putAll('sce-glasstree', [[42, 61], [53, 61], [42, 66], [53, 66]]);

  // Outer ring: crystal against the waist edges, lamps all the way round.
  putAll('sce-crystal', [[39, 62], [56, 62], [39, 65], [56, 65]]);
  putAll('sce-lamp', [
    [41, 60], [54, 60], [41, 64], [54, 64], [41, 67], [54, 67],
    [43, 58], [53, 58], [43, 70], [53, 70], [46, 59], [48, 69],
  ]);
}

// ---------------------------------------------------------------------------
// 2 — the walkway network
// ---------------------------------------------------------------------------

function layNetwork(): void {
  // Gate causeway: three wide, the full length of the rim cut. Glowstone, so
  // the approach is a lit ribbon after dark.
  deck(GLOW, AXIS_W, 78, AXIS_E, 95);
  // Two-stage widening as the corridor opens out into the basin.
  deck(GLOW, 45, 74, 51, 77);
  deck(GLOW, 42, 71, 54, 73);

  // Founders Plaza. Not a rectangle: a wide waist with both ends drawn in,
  // which reads as a *shaped* square rather than a slab of decking, and hands
  // the four chamfered corners back to the layout — two of them take the
  // gateway arches, all four take a service building and a tree.
  deck(GLOW, 39, 60, 57, 67);   // the waist
  deck(GLOW, 42, 57, 54, 59);   // north end, drawn in
  deck(GLOW, 42, 68, 54, 70);   // south end, drawn in

  // The spine, running from the plaza to the foot of the headline coaster.
  deck(GLOW, AXIS_W, 34, AXIS_E, 57);

  // The working avenues. Plasteel: cheaper, flatter, and the value break
  // between the two styles is what makes the glowstone read as the *main*
  // route rather than as the only one.
  //
  // The ring is deliberately *tight* — 96 m by 88 m, four bays of eight by
  // eleven tiles. An earlier cut ran it out to the edges of the build pad and
  // the establishing shot came back as a lattice of empty decking with the
  // rides parked around the rim: a walkway is only interesting when there is
  // something on both sides of it, and at this size every stretch has an
  // attraction or a crystal stand within twenty metres.
  deck(PLAS, 34, 47, 62, 48);   // cross avenue
  deck(PLAS, 36, 34, 60, 35);   // north avenue
  deck(PLAS, 36, 36, 37, 55);   // west spur
  deck(PLAS, 58, 36, 59, 55);   // east spur
  deck(PLAS, 36, 55, 59, 56);   // south link — closes the ring
}

// ---------------------------------------------------------------------------
// 3 — attractions
// ---------------------------------------------------------------------------

/**
 * Every ride below butts at least one footprint edge onto walkway, which is
 * what lets `pickAccess` hand it a real queue tile instead of stranding it a
 * few metres off the network.
 */
const ATTRACTIONS: readonly SeedProp[] = [
  // --- Comet Ridge: the thrill quarter, north, all of it tall -------------
  { id: 'coaster-cometchaser', x: 45, z: 30 },  // 38 m, dead on the gate axis
  { id: 'ride-zerogdrop', x: 40, z: 31 },       // 42 m
  { id: 'ride-solarswing', x: 52, z: 30 },      // 26 m
  { id: 'ride-orbitspinner', x: 38, z: 36 },    // 18 m
  { id: 'ride-skytram', x: 55, z: 36 },         // 24 m

  // --- the heart: the one attraction that stands on the crossroads -------
  //
  // The Observatory Wheel is here rather than out on a flank because the
  // establishing camera frames the junction of the spine and the cross avenue,
  // and a crossroads with nothing on it is what made the first cut of this
  // layout photograph as a car park with rides parked around the edge. Thirty
  // metres of lit gondolas at the exact centre of the frame is the fix.
  { id: 'ride-observatory', x: 49, z: 42 },     // 30 m

  // --- Crystal Gardens: the family quarter, west -------------------------
  { id: 'ride-rocketpups', x: 38, z: 43 },

  // --- Methane Shore: water and family, east -----------------------------
  { id: 'ride-methaneflume', x: 60, z: 40 },
  { id: 'ride-cratercrawler', x: 60, z: 50 },

  // --- Founders Plaza: the two that face each other across the square ----
  { id: 'ride-lunarcarousel', x: 35, z: 61 },
  { id: 'ride-moonhopper', x: 58, z: 61 },
];

// ---------------------------------------------------------------------------
// 4 — shops & facilities
// ---------------------------------------------------------------------------

/**
 * Food where guests come off a ride hungry, drink at the junctions where they
 * stop to decide, souvenirs and information inside the first thirty metres of
 * the gate, and a recycler station in each half of the park.
 */
const SERVICES: readonly SeedProp[] = [
  // --- entrance cluster ---------------------------------------------------
  { id: 'shop-bazaar', x: 52, z: 74 },
  { id: 'shop-balloons', x: 43, z: 74 },
  { id: 'fac-infokiosk', x: 40, z: 71 },
  { id: 'shop-ionfizz', x: 43, z: 76 },

  // --- the plaza's four chamfered corners ---------------------------------
  { id: 'shop-darkmatter', x: 39, z: 58 },
  { id: 'fac-medbay', x: 55, z: 58 },
  { id: 'shop-noodles', x: 39, z: 68 },
  { id: 'fac-recycler', x: 55, z: 68 },

  // --- cross-avenue junctions, beside the ride exits ---------------------
  { id: 'shop-burger', x: 42, z: 49 },
  { id: 'shop-pretzel', x: 52, z: 49 },

  // --- north avenue, serving the thrill quarter ---------------------------
  { id: 'fac-recycler', x: 50, z: 36 },
];

// ---------------------------------------------------------------------------
// 5 — dressing the rest of the park
// ---------------------------------------------------------------------------

function dressPark(): void {
  // Arches in flanking pairs, three gateways up the promenade: the arrival
  // mouth, the mid-park crossing and the thrill quarter.
  //
  // One arch is 12 m across with its legs on the outer tiles of its footprint,
  // so a pair either side of a walkway plants a lit leg at each verge and
  // frames the view through — which is exactly what a zone gateway has to do,
  // and it does it without standing *on* the deck and severing the route.
  putAll('sce-arch', [[39, 73], [55, 73], [42, 45], [50, 45], [42, 33], [50, 33]]);

  verges('z', 79, 95, VERGE_W, VERGE_E, 3, 1);   // gate causeway
  verges('z', 74, 77, 44, 52, 3, 1);             // first widening
  verges('z', 35, 57, VERGE_W, VERGE_E, 4, 2);   // spine
  verges('x', 35, 61, 46, 49, 4, 2);             // cross avenue
  verges('x', 37, 59, 33, 36, 4, 2);             // north avenue
  verges('z', 37, 54, 35, 38, 4, 2);             // west spur
  verges('z', 37, 54, 57, 60, 4, 2);             // east spur
  verges('x', 37, 58, 54, 57, 4, 2);             // south link
  verges('z', 60, 67, 38, 58, 2, 1);             // plaza waist flanks
  verges('x', 42, 54, 56, 71, 3, 1);             // plaza ends

  // Banner poles down the promenade — the tallest thing at guest height, and
  // the only one that moves. The pennant is a per-placement animated overlay
  // rather than an instance, so unlike every other prop here these *are* priced
  // by the count: eight, spaced to carry the eye up the causeway, not forty.
  for (let z = 81; z <= 93; z += 6) {
    put('sce-banner', VERGE_W, z);
    put('sce-banner', VERGE_E, z);
  }
  for (let z = 38; z <= 54; z += 16) {
    put('sce-banner', VERGE_W, z);
    put('sce-banner', VERGE_E, z);
  }

  // Junction furniture. A corner with a planter on it reads as a decision
  // point; a bare one reads as a mistake in the walkway.
  putAll('sce-planter', [
    [45, 46], [49, 46], [45, 49], [49, 49],
    [35, 46], [38, 46], [35, 49], [38, 49],
    [57, 46], [60, 46], [57, 49], [60, 49],
    [45, 32], [49, 32], [45, 36], [49, 36],
    [41, 70], [55, 70], [41, 58], [55, 58],
  ]);

  // Native crystal, left standing where the park was built around it.
  putAll('sce-crystal', [
    [43, 44], [51, 45], [43, 51], [51, 51],
    [35, 28], [59, 30], [37, 70], [37, 68], [56, 71],
  ]);
  putAll('sce-glasstree', [[35, 66], [60, 64], [34, 52], [61, 62]]);

  // The ground between the walkways is landscape, not leftover: a grown crystal
  // grove the park was laid out around, thick enough that the walk from one
  // attraction to the next is a garden rather than a gap. Both definitions are
  // already instanced for use elsewhere, so every one of these costs nothing
  // but triangles — which is why the list stops where it does.
  const grove: ReadonlyArray<readonly [number, number]> = [
    // the four bays inside the ring, packed in between the attractions
    [42, 36], [42, 39], [43, 41], [39, 41], [51, 39], [54, 40], [51, 36], [54, 43],
    [39, 50], [42, 52], [39, 53], [45, 51], [51, 53], [54, 50], [54, 53], [45, 53],
    // and a thin scatter out in the basin, enough to say the crystal field
    // carries on past the fence without paying for a forest of it
    [30, 30], [64, 30], [33, 41], [61, 34], [33, 58], [64, 66],
  ];
  for (let i = 0; i < grove.length; i++) {
    put(i % 2 === 0 ? 'sce-crystal' : 'sce-glasstree', grove[i][0], grove[i][1]);
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Build the opening park. Idempotent: a no-op the moment anything at all has
 * been placed or any walkway laid, so a loaded save is never overwritten and a
 * double call from a reload path cannot duplicate the layout.
 */
export function seedLunaPrime(): void {
  const s = state;
  if (s.entities.size > 0) return;
  for (let i = 0; i < s.occupancy.length; i++) {
    if (s.occupancy[i].kind === 'path') return;
  }

  placedCount = 0;
  skippedCount = 0;

  dressPlaza();
  layNetwork();

  for (const p of ATTRACTIONS) put(p.id, p.x, p.z, p.r ?? 0);
  for (const p of SERVICES) put(p.id, p.x, p.z, p.r ?? 0);

  dressPark();

  for (const role of STARTING_CREW) hireStaff(role);

  console.info(
    `[seed] Luna Prime opened: ${placedCount} structures ` +
      `(${skippedCount} skipped), ${s.staff.size} crew`,
  );
}
