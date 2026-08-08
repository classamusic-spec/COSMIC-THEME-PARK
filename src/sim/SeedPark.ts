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
 *     corridor. The planting that stands in the deck is authored as **beds** —
 *     rectangles at least two tiles across, filled edge to edge — because a
 *     lone prop on a lone tile leaves a 4 m pit in the paving rather than a
 *     planter. See `PLAZA_BEDS`, and `closeWalkwayHoles` for the pass that
 *     enforces it.
 *  3. **The loop.** North of the plaza the network is a ring, never a tree:
 *     a spine up the middle, a cross avenue, two spurs and a north avenue,
 *     closed by a south link. A guest can always walk on rather than turn
 *     around, which is what stops the crowd sim from pooling in cul-de-sacs.
 *  4. **The queues.** Every attraction is fed by an authored switchback of
 *     `path-queue`, which is the one piece of walkway the path renderer fits
 *     with posts and a rail. Without them the crowd has nowhere to *be* except
 *     the midway, and eleven rides surrounded by shapeless puddles of guests is
 *     the single clearest tell that a park sim has no throughput model behind
 *     it. See `QUEUE_RUNS` for how each one is drawn.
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
 *   walkway         4 calls for the entire network — queue railings included,
 *                   because they are merged into the same three family meshes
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
import { getDef } from '@/build/Catalog';
import { placeEntity, placePath } from '@/build/BuildController';
import { state } from '@/core/store';
import { Rng } from '@/core/rng';
import { hireStaff } from '@/sim/Staff';
import { GRID_W, inBounds, tileKey } from '@/core/types';
import type { StaffRole, TileCoord } from '@/core/types';
import { PATH_STYLE_IDS } from '@/world/Paths';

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
/** Queue railing. The only style the path renderer fits with posts and a rail. */
const QUEUE = 'path-queue';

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
let queueCount = 0;

function unlock(id: string): void {
  state.unlocked.add(id);
}

/**
 * Place one authored prop, free of charge and ignoring the research lock.
 * Returns the new entity id, or -1 if the spot was already taken.
 */
function put(id: string, x: number, z: number, r = 0): number {
  unlock(id);
  const res = placeEntity(id, x, z, r, { free: true });
  if (res.ok) placedCount += 1;
  else skippedCount += 1;
  return res.ok ? res.entityId : -1;
}

function putAll(id: string, cells: ReadonlyArray<readonly [number, number]>): void {
  for (const [x, z] of cells) put(id, x, z);
}

/**
 * One rectangle of walkway this file painted, inclusive, in tile coordinates.
 *
 * `deck()` records every rectangle it lays, so the two passes that reason about
 * the *shape* of the finished network — `closeWalkwayHoles` and `auditDecks` —
 * work from the authored regions themselves rather than from a hand-maintained
 * second copy of the coordinates that drifts the moment one rectangle moves.
 */
interface DeckRegion {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  /**
   * True for plazas and other *open areas*: places whose whole job is to be a
   * continuous paved surface. The audit is strict about these, because an
   * unpathed tile in the middle of one is not a gap in a corridor, it is a pit
   * cut through the paving with the deck's own kerb running round it.
   */
  open: boolean;
}

const deckRegions: DeckRegion[] = [];

/** Lay a solid rectangle of walkway. Tiles already claimed are left alone. */
function deck(
  defId: string,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  open = false,
): void {
  unlock(defId);
  for (let z = z0; z <= z1; z++) {
    for (let x = x0; x <= x1; x++) placePath(defId, x, z, { free: true });
  }
  deckRegions.push({ x0, z0, x1, z1, open });
}

// ---------------------------------------------------------------------------
// Morphological close — the pass that guarantees paving is *paving*
// ---------------------------------------------------------------------------

/** N, E, S, W — the same order `pathMask` bits are packed in. */
const NB_DX = [0, 1, 0, -1];
const NB_DZ = [-1, 0, 1, 0];

/** Hard cap on close passes. Six is far more than any authored notch needs. */
const CLOSE_PASSES = 6;

/**
 * Close the walkway network over every rectangle `deck()` painted.
 *
 * The rule is the classic binary morphological close, run to a fixpoint: any
 * *empty* tile with three or more walkway tiles in its four-neighbourhood is
 * itself paved, in the style the majority of those neighbours use. Three of
 * four is the threshold that matters — it swallows single-tile pinholes and
 * one-tile-wide notches, which is every shape that reads as damage, and leaves
 * anything two tiles across in both axes alone, which is every shape a level
 * designer authored on purpose (see `PLAZA_BEDS`).
 *
 * It runs *before* the attractions and their queues go in, for two reasons.
 * A queue switchback is deliberately one tile wide with one-tile returns, and a
 * close run over that would weld the serpentine into a slab; and a ride
 * footprint dropped into a bay leaves concave corners that are not holes in a
 * plaza, they are the edge of a building.
 *
 * Returns the tile keys it reclaimed, for `decorateClosures` to dress.
 */
function closeWalkwayHoles(): number[] {
  const reclaimed: number[] = [];
  const votes = new Map<number, number>();
  const seen = new Set<number>();

  for (let pass = 0; pass < CLOSE_PASSES; pass += 1) {
    const batch: Array<{ x: number; z: number; defId: string }> = [];
    seen.clear();

    for (const region of deckRegions) {
      // One tile of slack round each rectangle: a notch between two abutting
      // rectangles sits on the shared edge, not inside either of them.
      for (let z = region.z0 - 1; z <= region.z1 + 1; z += 1) {
        for (let x = region.x0 - 1; x <= region.x1 + 1; x += 1) {
          if (!inBounds(x, z)) continue;
          const t = tileKey(x, z);
          if (seen.has(t)) continue;
          seen.add(t);
          if (state.occupancy[t].kind !== 'empty') continue;

          votes.clear();
          let neighbours = 0;
          for (let d = 0; d < 4; d += 1) {
            const nx = x + NB_DX[d];
            const nz = z + NB_DZ[d];
            if (!inBounds(nx, nz)) continue;
            const o = state.occupancy[tileKey(nx, nz)];
            if (o.kind !== 'path') continue;
            neighbours += 1;
            votes.set(o.pathId, (votes.get(o.pathId) ?? 0) + 1);
          }
          if (neighbours < 3) continue;

          // Majority style, ties broken by the lower style index so the result
          // is the same on every machine and in every save.
          let bestId = -1;
          let bestCount = 0;
          for (const [id, count] of votes) {
            if (count > bestCount || (count === bestCount && id < bestId)) {
              bestCount = count;
              bestId = id;
            }
          }
          const defId = PATH_STYLE_IDS[bestId];
          if (defId) batch.push({ x, z, defId });
        }
      }
    }

    if (batch.length === 0) break;
    for (const b of batch) {
      if (placePath(b.defId, b.x, b.z, { free: true })) reclaimed.push(tileKey(b.x, b.z));
    }
  }
  return reclaimed;
}

/** What the closure pass is allowed to stand on ground it reclaimed. */
const CLOSURE_DECOR: readonly string[] = [
  'sce-bench',
  'sce-bin',
  'sce-planter',
  'sce-lamp',
  'sce-crystal',
];
/** Fraction of reclaimed tiles that get one, so paving does not read as slab. */
const CLOSURE_DECOR_RATE = 0.4;
/** Chebyshev gap between two closure props — the rhythm `verges` already uses. */
const CLOSURE_DECOR_SPACING = 2;

/**
 * Nearest still-empty tile to (x, z), searched as expanding Chebyshev rings and
 * respecting the spacing already claimed by this pass.
 *
 * A reclaimed tile is *walkway* by the time we get here, and this engine will
 * not stand scenery on walkway (`BuildController.evaluatePlacement` rejects it
 * outright, and it is right to: a prop on a deck tile severs the route through
 * it). So the decoration lands on the nearest ground beside the tile it came
 * from, which is the verge — exactly where the rest of this file's dressing
 * stands, and where it costs the walkway nothing.
 */
function freeSpotNear(
  x: number,
  z: number,
  used: ReadonlyArray<readonly [number, number]>,
): readonly [number, number] | null {
  for (let r = 0; r <= 3; r += 1) {
    for (let dz = -r; dz <= r; dz += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        const nx = x + dx;
        const nz = z + dz;
        if (!inBounds(nx, nz)) continue;
        if (state.occupancy[tileKey(nx, nz)].kind !== 'empty') continue;
        let clash = false;
        for (const u of used) {
          if (Math.max(Math.abs(u[0] - nx), Math.abs(u[1] - nz)) < CLOSURE_DECOR_SPACING) {
            clash = true;
            break;
          }
        }
        if (clash) continue;
        return [nx, nz] as const;
      }
    }
  }
  return null;
}

/**
 * Dress the ground the close pass reclaimed.
 *
 * Filling holes turns a checkerboard into a slab, and a slab is the other half
 * of the same complaint, so two reclaimed tiles in five put a bench, a bin, a
 * planter, a lamp or a crystal cluster beside themselves. The stream is seeded,
 * so the opening park is identical on every launch; per-instance yaw and a
 * 0.78–1.24 scale spread come free from the prop shader's variant key, on top
 * of the quarter-turn chosen here.
 */
function decorateClosures(reclaimed: readonly number[]): number {
  if (reclaimed.length === 0) return 0;
  const rand = new Rng(0x5eed_c105);
  const used: Array<readonly [number, number]> = [];
  let placed = 0;
  for (const t of reclaimed) {
    if (!rand.bool(CLOSURE_DECOR_RATE)) continue;
    const spot = freeSpotNear(t % GRID_W, (t / GRID_W) | 0, used);
    if (!spot) continue;
    if (put(rand.pick(CLOSURE_DECOR), spot[0], spot[1], rand.int(0, 3)) < 0) continue;
    used.push(spot);
    placed += 1;
  }
  return placed;
}

/**
 * Count what is left standing inside the painted rectangles.
 *
 * `holes` is the number that has to be zero: an *empty* tile inside a deck is a
 * pit. `beds` is the number of tiles deliberately held back for planting, which
 * is allowed and wanted — see `PLAZA_BEDS`.
 */
function auditDecks(): { holes: number; openHoles: number; beds: number } {
  let holes = 0;
  let openHoles = 0;
  let beds = 0;
  for (const region of deckRegions) {
    for (let z = region.z0; z <= region.z1; z += 1) {
      for (let x = region.x0; x <= region.x1; x += 1) {
        const kind = state.occupancy[tileKey(x, z)].kind;
        if (kind === 'path') continue;
        if (kind !== 'empty') {
          beds += 1;
          continue;
        }
        holes += 1;
        if (region.open) openHoles += 1;
      }
    }
  }
  return { holes, openHoles, beds };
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
 * One planted bed held back from the plaza deck.
 *
 * Everything that stands *inside* Founders Plaza goes down before the deck
 * does, because `placePath` refuses an occupied tile: laying the square
 * afterwards makes the glowstone flow around the planting automatically, with
 * no hand-authored hole list to keep in step. What that ordering does *not* do
 * by itself is stop a single 1x1 prop from punching a single 1x1 hole, and a
 * 4 m square of shadowed regolith 30 cm below the deck, ringed by the deck's
 * own bright kerb, does not read as "a bench stands here". It reads as a pit,
 * and thirty of them read as a checkerboard — which is what the review panel
 * saw and called an untextured stand-in.
 *
 * So the plaza's planting is authored as *beds* rather than as loose props, and
 * there are as few of them as the composition can stand:
 *
 *  * A bed is an explicit rectangle, **never narrower than two tiles in either
 *    axis**. Two is the number that matters. Every tile of a 1-wide bed has
 *    three pathed neighbours, which is exactly the shape `closeWalkwayHoles`
 *    paves over; every tile of a 2-wide bed has at most two, so a bed survives
 *    the close pass by construction rather than by exemption.
 *  * A bed is filled edge to edge with geometry, and there is exactly **one**
 *    fully enclosed one: the fountain, five by three, basin in the middle, a
 *    lamp on each corner and a bench on each long side. One sunken feature at
 *    the centre of a square reads as a feature. Six of them read as a pattern,
 *    which is the checkerboard again with a bigger tile — the first cut of this
 *    fix put a bed under each of the four glass trees and photographed exactly
 *    that way.
 *  * The two crystal beds are cut into the waist's own west and east edge
 *    columns, so they open onto the regolith outside instead of being enclosed:
 *    the deck notches round an outcrop the park was built over, which is the
 *    story the art bible tells about this moon, and an open notch has no
 *    interior to read as a hole.
 *
 * Everything else that used to stand loose on the deck — the four glass trees,
 * the ring of lamps, the eight benches, the bins and the planters — now stands
 * on ground, on the plaza's verges and chamfered corners, in `dressPlazaEdges`.
 * A 2x2 glass tree on open regolith beside the square frames it; the same tree
 * in a 2x2 hole cut through the square perforates it.
 */
interface PlazaBed {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  /** `[defId, x, z]` — north-west corner of each prop's footprint. */
  props: ReadonlyArray<readonly [string, number, number]>;
}

/**
 * Founders Plaza, composed on the axis. The waist is x 39-57 by z 60-67, so the
 * mirror line is x = 48 and every bed below is placed symmetrically about it.
 *
 * 23 tiles of the waist's 152 are bed — 15 in the fountain, 8 in the two edge
 * notches — and every one of them carries geometry. The old layout held back 59
 * and left most of them as bare 4 m squares of shadowed regolith.
 */
const PLAZA_BEDS: readonly PlazaBed[] = [
  // The centrepiece: coolant fountain, four lamps on the corners, a bench on
  // each side facing the water. Five by three, every tile occupied.
  {
    x0: 46, z0: 62, x1: 50, z1: 64,
    props: [
      ['sce-fountain', 47, 62],
      ['sce-lamp', 46, 62], ['sce-lamp', 50, 62],
      ['sce-lamp', 46, 64], ['sce-lamp', 50, 64],
      ['sce-bench', 46, 63], ['sce-bench', 50, 63],
    ],
  },
  // Native crystal on the waist's edge columns — open to the ground outside.
  { x0: 39, z0: 63, x1: 40, z1: 64, props: [['sce-crystal', 39, 63]] },
  { x0: 56, z0: 63, x1: 57, z1: 64, props: [['sce-crystal', 56, 63]] },
];

/**
 * Plant the beds, then check the two invariants that keep them beds.
 *
 * Both checks are loud rather than silent: a bed that has gone one tile narrow,
 * or a prop that has drifted off the rectangle it was supposed to fill, is a
 * hole in the paving the moment the deck goes down over it, and finding that in
 * a screenshot six months later costs more than a console line now.
 */
function layPlazaBeds(): void {
  for (const bed of PLAZA_BEDS) {
    if (bed.x1 - bed.x0 < 1 || bed.z1 - bed.z0 < 1) {
      console.warn(`[seed] plaza bed ${bed.x0},${bed.z0} is one tile wide — it will pave over`);
      continue;
    }
    for (const [id, x, z] of bed.props) {
      const def = getDef(id);
      const w = def?.footprint.w ?? 1;
      const h = def?.footprint.h ?? 1;
      if (x < bed.x0 || z < bed.z0 || x + w - 1 > bed.x1 || z + h - 1 > bed.z1) {
        console.warn(`[seed] ${id} at ${x},${z} hangs outside its plaza bed — skipped`);
        continue;
      }
      put(id, x, z);
    }
  }
}

/**
 * The plaza's furniture, standing on the ground round the square rather than in
 * holes cut through it.
 *
 * The chamfered corners are the room this makes use of: each is a three-by-three
 * block of open regolith with a service building on two-thirds of it, which is
 * ideal for the seating and lighting the deck can no longer carry. The waist
 * flanks and the promenade verges are dressed by `verges` in `dressPark`.
 */
function dressPlazaEdges(): void {
  // The four glass trees the square is named for, standing on the regolith just
  // off each corner of it. Seven metres of lit crystal with a twelve-metre glow
  // pool at its foot is a landmark from anywhere on the deck, and out here it
  // costs the paving nothing.
  putAll('sce-glasstree', [[35, 57], [58, 57], [35, 68], [58, 68]]);

  putAll('sce-lamp', [[41, 57], [57, 57], [41, 68], [57, 70]]);
  putAll('sce-bench', [[41, 59], [57, 58], [41, 69], [56, 70]]);
  putAll('sce-planter', [[40, 57], [56, 57], [39, 70], [55, 70]]);
  putAll('sce-bin', [[57, 59], [40, 70]]);
  // Seating on the long flanks, on the mirror line, where the crowd walking the
  // waist actually stops.
  putAll('sce-bench', [[58, 63]]);
  putAll('sce-bin', [[38, 63]]);
}

// ---------------------------------------------------------------------------
// 2 — the walkway network
// ---------------------------------------------------------------------------

function layNetwork(): void {
  // Gate causeway: three wide, the full length of the rim cut. Glowstone, so
  // the approach is a lit ribbon after dark.
  deck(GLOW, AXIS_W, 78, AXIS_E, 95);
  // Two-stage widening as the corridor opens out into the basin.
  deck(GLOW, 45, 74, 51, 77, true);
  deck(GLOW, 42, 71, 54, 73, true);

  // Founders Plaza. Not a rectangle: a wide waist with both ends drawn in,
  // which reads as a *shaped* square rather than a slab of decking, and hands
  // the four chamfered corners back to the layout — two of them take the
  // gateway arches, all four take a service building and a tree.
  deck(GLOW, 39, 60, 57, 67, true);   // the waist
  deck(GLOW, 42, 57, 54, 59, true);   // north end, drawn in
  deck(GLOW, 42, 68, 54, 70, true);   // south end, drawn in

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
// 3b — queue lines
// ---------------------------------------------------------------------------

/**
 * One authored queue run.
 *
 * A run is written the way a guest walks it: it starts at the **mouth**, which
 * always butts onto the existing midway, and each leg steps `count` tiles in
 * one direction until it reaches the **head**, the tile touching the ride
 * footprint. The head becomes the ride's `entrance`, so `Guests` builds its
 * lane back down the run and the line stands in the switchback instead of
 * pooling on the promenade.
 *
 * Three rules make a run read as a queue rather than as a wide bit of path,
 * and all three are checked by eye against the tile map before a run is added:
 *
 *  * **One tile wide, one mouth.** Railings are emitted on *open* edges, so a
 *    two-wide run loses its inner rail and a second touch on the midway gives
 *    the lane somewhere to leak. Every run below has exactly one neighbour tile
 *    of ordinary walkway (the Sky Tram, boxed in by the east spur, has two).
 *  * **Rows two apart.** A serpentine whose rows are adjacent is a slab: the
 *    return leg has to leave a one-tile gap so both lanes keep their rail and
 *    the switchback is legible from the air.
 *  * **The head is a dead end.** Its only walkable neighbour is the previous
 *    queue tile, so the lane cannot start by walking out onto the midway.
 *
 * Lengths follow the crowd: `Guests` stands two abreast per tile and caps a
 * queue at ~2.2x ride capacity, so the headline rides get 15-16 tiles (30-odd
 * guests) and the gentle ones 4-7.
 */
interface QueueRun {
  /** The ride this run serves — an id from `ATTRACTIONS`. */
  ride: string;
  /** Mouth tile: where the run meets the midway. */
  from: readonly [number, number];
  /** Legs from the mouth, `[dx, dz, count]`. The last tile laid is the head. */
  legs: ReadonlyArray<readonly [number, number, number]>;
  /**
   * Gateway arches, `[x, z, rotation]`. An arch is 12 m wide with its legs on
   * the outer tiles of its footprint and it may not stand *on* walkway, so a
   * gate is planted alongside the run with a lit leg at the queue's edge —
   * the same trick the promenade gateways in `dressPark` use.
   */
  gates: ReadonlyArray<readonly [number, number, number]>;
}

const QUEUE_RUNS: readonly QueueRun[] = [
  // --- Comet Ridge -------------------------------------------------------
  //
  // The coaster and the swing are the two the establishing camera looks
  // straight down on, so both get a full switchback laid out in the open
  // regolith north of them: up the flank, across the top, and back down into
  // the station. Fifteen and sixteen tiles — the longest lines in the park,
  // which is what the headline attractions are supposed to look like.
  {
    ride: 'coaster-cometchaser',
    from: [44, 33],
    legs: [[0, -1, 6], [1, 0, 4], [0, 1, 2], [-1, 0, 2]],
    gates: [[41, 30, 0]],
  },
  {
    ride: 'ride-solarswing',
    from: [50, 33],
    legs: [[0, -1, 6], [1, 0, 5], [0, 1, 2], [-1, 0, 2]],
    gates: [[52, 26, 0]],
  },
  // The drop tower's line runs west into open ground and turns back east at
  // the far end, so the switchback is broadside to the gate camera rather than
  // foreshortened, with an arch on each side of the mouth.
  {
    ride: 'ride-zerogdrop',
    from: [36, 33],
    legs: [[-1, 0, 3], [0, -1, 2], [1, 0, 6]],
    gates: [[33, 34, 0], [34, 32, 0]],
  },
  {
    ride: 'ride-orbitspinner',
    from: [44, 36],
    legs: [[0, 1, 4], [-1, 0, 1]],
    gates: [[41, 41, 0]],
  },
  { ride: 'ride-skytram', from: [57, 40], legs: [[0, -1, 1], [-1, 0, 2]], gates: [[56, 40, 1]] },

  // --- the heart ---------------------------------------------------------
  //
  // The wheel stands on the crossroads at the centre of every wide framing, so
  // its line is the one that has to read: three legs off the promenade, out and
  // back across the wheel's north face, with the gateway arch facing the spine.
  {
    ride: 'ride-observatory',
    from: [49, 39],
    legs: [[1, 0, 4], [0, 1, 2], [-1, 0, 3]],
    gates: [[50, 38, 0]],
  },

  // --- the flanks --------------------------------------------------------
  //
  // Rocket Pups is already framed by the promenade arch at 42,45, so it takes
  // a plain four-tile run up from the cross avenue rather than a second gate
  // four metres from the first.
  { ride: 'ride-rocketpups', from: [41, 46], legs: [[0, -1, 3]], gates: [] },
  {
    ride: 'ride-methaneflume',
    from: [60, 37],
    legs: [[1, 0, 4], [0, 1, 2], [-1, 0, 3]],
    gates: [[61, 36, 0]],
  },
  {
    ride: 'ride-cratercrawler',
    from: [62, 49],
    legs: [[1, 0, 3], [0, 1, 4]],
    gates: [[63, 48, 0]],
  },

  // --- Founders Plaza ----------------------------------------------------
  //
  // Both plaza rides are entered off the square itself, so their lines wrap the
  // outer corner: short, gated, and clear of the deck so the plaza keeps its
  // shape.
  { ride: 'ride-lunarcarousel', from: [38, 60], legs: [[-1, 0, 4], [0, 1, 2]], gates: [[35, 59, 0]] },
  { ride: 'ride-moonhopper', from: [58, 60], legs: [[1, 0, 3], [0, 1, 1]], gates: [[58, 59, 0]] },
];

/**
 * Lay every queue run and hand each ride its head tile as an entrance.
 *
 * Runs go down *after* the attractions (a run has to know the footprint is
 * really there) and *before* the dressing, so a lamp that would have stood on
 * a queue tile is simply skipped rather than blocking the line.
 *
 * The entrance is assigned rather than left to `pickAccess`: that ran at
 * placement time, when the only walkway beside the ride was the midway, and it
 * scores a promenade tile higher than the empty ground a queue is later built
 * on. The tile it picked is not wasted — it becomes the exit if the ride does
 * not already have a separate one.
 */
function layQueues(rideIds: ReadonlyMap<string, number>): void {
  unlock(QUEUE);
  for (const run of QUEUE_RUNS) {
    let x = run.from[0];
    let z = run.from[1];
    let laid = placePath(QUEUE, x, z, { free: true }) ? 1 : 0;
    for (const leg of run.legs) {
      for (let i = 0; i < leg[2]; i++) {
        x += leg[0];
        z += leg[1];
        if (placePath(QUEUE, x, z, { free: true })) laid += 1;
      }
    }
    queueCount += laid;

    const id = rideIds.get(run.ride);
    const e = id === undefined ? undefined : state.entities.get(id);
    // Terrain can refuse the last tile of a run; without a head there is no
    // entrance to hand over and the ride keeps the midway tile it was given.
    if (e && state.occupancy[tileKey(x, z)].kind === 'path') {
      const head: TileCoord = { x, z };
      const midway = e.entrance;
      e.entrance = head;
      if (midway && (!e.exit || (e.exit.x === head.x && e.exit.z === head.z))) e.exit = midway;
    }

    for (const gate of run.gates) put('sce-arch', gate[0], gate[1], gate[2]);
  }
}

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
  // Arches in flanking pairs, two gateways up the promenade: the arrival mouth
  // and the mid-park crossing.
  //
  // One arch is 12 m across with its legs on the outer tiles of its footprint,
  // so a pair either side of a walkway plants a lit leg at each verge and
  // frames the view through — which is exactly what a zone gateway has to do,
  // and it does it without standing *on* the deck and severing the route.
  //
  // The thrill-quarter pair that used to sit at 42,33 and 50,33 is gone: both
  // landed on ride footprints and had never placed. The quarter is gated by the
  // coaster and swing queue arches instead, which stand where guests actually
  // enter it.
  putAll('sce-arch', [[39, 73], [55, 73], [42, 45], [50, 45]]);

  verges('z', 79, 95, VERGE_W, VERGE_E, 3, 1);   // gate causeway
  verges('z', 74, 77, 44, 52, 3, 1);             // first widening
  verges('z', 35, 57, VERGE_W, VERGE_E, 4, 2);   // spine
  verges('x', 35, 61, 46, 49, 4, 2);             // cross avenue
  verges('x', 37, 59, 33, 36, 4, 2);             // north avenue
  verges('z', 37, 54, 35, 38, 4, 2);             // west spur
  verges('z', 37, 54, 57, 60, 4, 2);             // east spur
  verges('x', 37, 58, 54, 57, 4, 2);             // south link
  verges('z', 60, 67, 38, 58, 2, 1);             // plaza waist flanks
  dressPlazaEdges();                             // plaza ends + chamfered corners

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
  //
  // Listed per definition rather than as one alternating run: the bays these
  // stand in are now threaded with queue line, and a run that alternates by
  // index re-rolls every prop after it the moment one coordinate moves.
  putAll('sce-crystal', [
    // the four bays inside the ring, packed in between the attractions
    [42, 36], [44, 41], [51, 36], [39, 50], [39, 53], [51, 53], [54, 53],
    // and a thin scatter out in the basin, enough to say the crystal field
    // carries on past the fence without paying for a forest of it
    [30, 30], [33, 41], [33, 58],
  ]);
  putAll('sce-glasstree', [
    [42, 39], [39, 41], [54, 40], [54, 43], [42, 52], [45, 51], [54, 50], [45, 53],
    [64, 30], [61, 34], [64, 66],
  ]);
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
  queueCount = 0;
  deckRegions.length = 0;

  // Planting first, decking second: the deck flows round whatever is standing.
  layPlazaBeds();
  layNetwork();

  // Then close the paving, before a single attraction or queue exists — see
  // `closeWalkwayHoles` for why the order is not negotiable.
  const reclaimed = closeWalkwayHoles();
  const reDressed = decorateClosures(reclaimed);

  const rideIds = new Map<string, number>();
  for (const p of ATTRACTIONS) {
    const id = put(p.id, p.x, p.z, p.r ?? 0);
    if (id >= 0) rideIds.set(p.id, id);
  }
  layQueues(rideIds);

  for (const p of SERVICES) put(p.id, p.x, p.z, p.r ?? 0);

  dressPark();

  for (const role of STARTING_CREW) hireStaff(role);

  const audit = auditDecks();
  console.info(
    `[seed] Luna Prime opened: ${placedCount} structures ` +
      `(${skippedCount} skipped), ${queueCount} queue tiles, ${s.staff.size} crew`,
  );
  console.info(
    `[seed] paving: ${reclaimed.length} tiles closed (${reDressed} re-dressed), ` +
      `${audit.beds} planted bed tiles, ${audit.holes} holes`,
  );
  if (audit.holes > 0) {
    console.warn(
      `[seed] ${audit.holes} unpathed empty tiles left inside a deck ` +
        `(${audit.openHoles} of them in an open area) — those photograph as pits`,
    );
  }
}
