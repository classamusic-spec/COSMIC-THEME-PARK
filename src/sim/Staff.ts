/**
 * Staff — the four people who keep a park standing up.
 *
 * A theme park sim lives or dies on whether hiring somebody *changes what you
 * see out of the window*. So none of these four share a job:
 *
 *  - **Janitor.** Walks to the dirtiest tile they can reach inside their patrol
 *    zone and sweeps it — and its neighbours — clean. Empties recycler bins when
 *    they fill up. Litter is a real field (`state.litter`) fed by guests eating,
 *    by sheer footfall on a busy midway, and by vandalism; the janitor is the
 *    only thing in the game that takes it away again.
 *  - **Mechanic.** Runs to `broken` attractions and repairs them, collapsing
 *    `entity.breakdownTimer` so the ride reopens in seconds instead of the two
 *    or three unattended minutes it would otherwise sulk for. With nothing
 *    broken they walk the park inspecting the most worn ride, which leaves a
 *    servicing buff that measurably slows reliability decay.
 *  - **Entertainer.** Finds the longest queue in the park, stands next to it in
 *    a costume and performs. Everyone nearby cheers up; people stuck in the line
 *    cheer up about three times as fast, which turns a queue that was bleeding
 *    guests into one they will actually stand in.
 *  - **Security.** Patrols, and their mere presence suppresses vandalism inside
 *    a radius. Vandalism is what turns a neglected corner of the park into a
 *    litter trap with a knocked-over lamp in it, so a guard is a *preventative*
 *    hire — the effect is the bad thing that stops happening. They also talk
 *    unhappy guests round while they walk.
 *
 * Ownership boundaries
 * --------------------
 *  - **Wages belong to the economy.** `EconomySystem.closeMonth()` already walks
 *    `state.staff` and books `st.wage` to the `wages` ledger line every month.
 *    This file therefore *sets* `wage` and never bills it — emitting a monthly
 *    wage transaction here as well would double every payroll in the game. The
 *    one-off signing fee on `hireStaff()` does go through the bus, and the
 *    economy's classifier routes "Hiring fee" to the wages line.
 *  - **Repairs are a handshake with the ride system.** `RideSystem` counts
 *    `breakdownTimer` down and owns the reopen (status, reliability roll,
 *    toast). A mechanic just shortens the clock. Scenery has no such owner, so
 *    broken scenery is repaired outright here.
 *  - **Guests belong to the guest system.** The only guest fields written here
 *    are `needs.happiness` (the entire point of two of the four roles) and, very
 *    occasionally, a thought bubble.
 *
 * Performance
 * -----------
 * The park grid is swept in slices — one eighth of the 9 216 tiles per tick —
 * which rebuilds the litter hotspot shortlist, the bin register and the path
 * tile count once per 0.4 s of sim time for about a thousand integer reads a
 * tick. Everything else is O(staff) or a single pass over the crowd guarded by
 * "are there any influences at all". No allocation in the per-tick path beyond
 * the path arrays A* hands back.
 */
import { bus, toast } from '@/core/events';
import { Rng } from '@/core/rng';
import { state } from '@/core/store';
import type { GameContext, System } from '@/core/system';
import {
  GRID_H,
  GRID_W,
  TILE_SIZE,
  type PlacedEntity,
  type Staff,
  type StaffRole,
} from '@/core/types';

import { getDef } from '@/build/Catalog';
import { staffName, thought } from '@/sim/Flavour';
import {
  densityAt,
  isPathWalkable,
  isReachableTile,
  nearestPathTile,
  pathTopologyVersion,
  randomReachableTile,
  requestPath,
} from '@/sim/Pathfinding';
import { pathVisualHeightWorld } from '@/world/Paths';
import { terrainHeightAt } from '@/world/Terrain';

// ---------------------------------------------------------------------------
// Roles — wages, walking speed, and the copy the hire panel shows
// ---------------------------------------------------------------------------

/**
 * Monthly wage per role. These deliberately match `DEFAULT_WAGE` in the economy
 * so a staff record that predates this system (an old save) costs the same as
 * one hired today.
 */
export const STAFF_WAGES: Readonly<Record<StaffRole, number>> = Object.freeze({
  janitor: 240,
  mechanic: 340,
  entertainer: 260,
  security: 300,
});

/** Walking speed in metres per in-game second. */
const STAFF_SPEED: Readonly<Record<StaffRole, number>> = Object.freeze({
  janitor: 1.2,
  mechanic: 1.55,
  entertainer: 1.15,
  security: 1.35,
});

export interface StaffRoleInfo {
  role: StaffRole;
  name: string;
  blurb: string;
  glyph: string;
  wage: number;
}

/** Everything the UI needs to draw a hire button, in display order. */
export const STAFF_ROLES: readonly StaffRoleInfo[] = Object.freeze([
  {
    role: 'janitor',
    name: 'Janitor',
    blurb: 'Sweeps litter, empties the recycler bins, and keeps the midway looking loved.',
    glyph: '🧹',
    wage: STAFF_WAGES.janitor,
  },
  {
    role: 'mechanic',
    name: 'Mechanic',
    blurb: 'Runs to anything that has stopped, and services rides before they can break.',
    glyph: '🔧',
    wage: STAFF_WAGES.mechanic,
  },
  {
    role: 'entertainer',
    name: 'Entertainer',
    blurb: 'Works the longest queue in the park. Makes waiting almost fun.',
    glyph: '🎈',
    wage: STAFF_WAGES.entertainer,
  },
  {
    role: 'security',
    name: 'Security',
    blurb: 'Patrols, deters vandalism, and has a kind word for anyone having a bad day.',
    glyph: '🛡️',
    wage: STAFF_WAGES.security,
  },
]);

/** A one-off signing fee, charged through the bus. Half a month's wage. */
const HIRE_FEE_FRACTION = 0.5;

// ---------------------------------------------------------------------------
// Tuning — every rate is per *in-game* second
// ---------------------------------------------------------------------------

const TILE_COUNT = GRID_W * GRID_H;

/** Ticks the rolling grid sweep takes to cover the whole park. */
const SCAN_SLICES = 8;
/**
 * Size of the dirtiest-tiles shortlist janitors draw their work from. Wide
 * enough that a crew spread across a large park each finds something inside
 * their own walking radius rather than all converging on one corner.
 */
const HOT_K = 32;
/** Below this a tile is not worth walking to. */
const DIRTY_THRESHOLD = 0.12;

/**
 * Litter laid down by sheer footfall, per unit of crowd density per second.
 * A permanently busy midway tile gathers roughly two thirds of a full litter
 * unit over a park day, which one janitor can comfortably stay ahead of and
 * zero janitors visibly cannot.
 */
const FOOTFALL_LITTER = 1.2e-4;
/** Crowd density is clamped before it becomes litter, so a crush is not a bomb. */
const FOOTFALL_DENSITY_CAP = 12;

/** Sweeping: the tile under the brush, and the ring around it. */
const SWEEP_RATE = 0.6;
const SWEEP_NEIGHBOUR_RATE = 0.2;
const SWEEP_TIME = 4.5;

/** Litter units a recycler bin swallows before it needs emptying. */
const BIN_CAPACITY = 4;
/** Litter drained per second from the bin's own tile and its four neighbours. */
const BIN_ABSORB = 0.12;
/** Fill fraction at which a janitor is called over. */
const BIN_FULL = 0.72;
const BIN_EMPTY_TIME = 4;

/** Repair time floor, plus how much a completely dead machine adds. */
const REPAIR_BASE = 5;
const REPAIR_PER_WEAR = 9;
/** Reliability a mechanic hands back after a repair. */
const REPAIR_RELIABILITY = 0.95;

/** Inspections: only worth doing below this reliability. */
const INSPECT_THRESHOLD = 0.9;
const INSPECT_TIME = 10;
/** Reliability handed back by an inspection, and how long the servicing lasts. */
const INSPECT_GAIN = 0.07;
const INSPECT_BUFF_SECONDS = 900;
/**
 * Reliability added back per second while a ride is freshly serviced. The ride
 * system rots every machine at 7.5e-6/s whether or not anyone rides it; this
 * cancels about three quarters of that, which is what "slows decay" means in
 * numbers rather than in flavour text.
 */
const INSPECT_DECAY_OFFSET = 5.6e-6;

/** How long an entertainer works one spot before moving on. */
const PERFORM_TIME = 26;
/** Metres over which a performance is felt, and how fast it lifts a mood. */
const CHEER_RADIUS = 10;
const CHEER_RATE = 0.017;
/** Queueing guests get this multiple — the whole reason the role exists. */
const CHEER_QUEUE_MULTIPLIER = 3.1;
/** Chance per in-game second that a guest right by a performer says so. */
const CHEER_THOUGHT_CHANCE = 0.035;

/** Security presence radius, and how fast a guard talks somebody round. */
const GUARD_RADIUS = 15;
const GUARD_REASSURE_RATE = 0.011;
/** Only guests below this are worth reassuring. */
const GUARD_REASSURE_CEILING = 0.5;
/** Seconds a guard stands and watches at each patrol waypoint. */
const PATROL_DWELL = 5;

/** How often the vandalism die is rolled, in in-game seconds. */
const VANDAL_INTERVAL = 14;
/** A guest below this happiness is a candidate; the further below, the likelier. */
const VANDAL_HAPPINESS = 0.5;
/** Chance an unwatched candidate actually does something, per roll. */
const VANDAL_CHANCE = 0.45;
/** Litter dropped by one act of vandalism. */
const VANDAL_LITTER = 0.42;
/** Chance the act damages a piece of scenery rather than just making a mess. */
const VANDAL_SCENERY_CHANCE = 0.22;
const VANDAL_SCENERY_DAMAGE = 0.32;
/** Scenery below this reliability stops working and needs a mechanic. */
const SCENERY_BROKEN_AT = 0.34;
const SCENERY_REPAIR_UNATTENDED = [140, 260] as const;

/** Movement. */
const WAYPOINT_RADIUS = 1.4;
const GOAL_RADIUS = 1.1;
const STEER_RESPONSE = 7;
/** Seconds of no progress before a staff member gives up and re-plans. */
const STUCK_LIMIT = 3.5;
/** Seconds between job re-evaluations while idle. */
const IDLE_RETHINK = 1.6;

/**
 * Distance, in tiles, beyond which a job is somebody else's problem.
 *
 * A janitor's radius is deliberately tight. Litter is everywhere and sweeping
 * is quick, so a janitor who crosses the whole park for a marginally dirtier
 * tile spends their entire shift walking; a mechanic answering the only
 * breakdown in the park should absolutely cross it.
 */
const MAX_JOB_DISTANCE: Readonly<Record<StaffRole, number>> = Object.freeze({
  janitor: 26,
  mechanic: 70,
  entertainer: 42,
  security: 42,
});

/** How hard walking distance discounts a litter tile's score. */
const JANITOR_DISTANCE_COST = 0.035;

/** Seconds a staff member will wait for a deferred path before giving up. */
const PATH_WAIT_LIMIT = 8;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function tileOfWorld(wx: number, wz: number): number {
  const x = Math.floor(wx / TILE_SIZE + GRID_W / 2);
  const z = Math.floor(wz / TILE_SIZE + GRID_H / 2);
  if (x < 0 || z < 0 || x >= GRID_W || z >= GRID_H) return -1;
  return z * GRID_W + x;
}

function tileWorldX(tile: number): number {
  return ((tile % GRID_W) - GRID_W / 2 + 0.5) * TILE_SIZE;
}

function tileWorldZ(tile: number): number {
  return (((tile / GRID_W) | 0) - GRID_H / 2 + 0.5) * TILE_SIZE;
}

function manhattanTiles(a: number, b: number): number {
  return (
    Math.abs((a % GRID_W) - (b % GRID_W)) + Math.abs(((a / GRID_W) | 0) - ((b / GRID_W) | 0))
  );
}

/** Walking-surface height under a world position — path deck, else terrain. */
function groundAt(wx: number, wz: number): number {
  const x = Math.floor(wx / TILE_SIZE + GRID_W / 2);
  const z = Math.floor(wz / TILE_SIZE + GRID_H / 2);
  if (isPathWalkable(x, z)) return pathVisualHeightWorld(wx, wz);
  return terrainHeightAt(wx, wz);
}

/**
 * The walkway tile a staff member has to stand on to work on an entity: its
 * authored entrance if that is walkway, otherwise the nearest path tile to the
 * footprint. -1 when the thing cannot be reached on foot at all.
 *
 * Cached against the pathfinder's topology version — a job hunt scores every
 * entity in the park, and the fallback ring search is far too expensive to run
 * a few hundred times per hunt when the answer only changes when somebody lays
 * a new walkway.
 */
const accessCache = new Map<number, { tile: number; version: number }>();

function accessTileOf(e: PlacedEntity): number {
  const version = pathTopologyVersion();
  const cached = accessCache.get(e.id);
  if (cached && cached.version === version) return cached.tile;

  let tile = -1;
  const ent = e.entrance;
  if (ent && isPathWalkable(ent.x, ent.z)) {
    tile = ent.z * GRID_W + ent.x;
  } else {
    const def = getDef(e.defId);
    const w = def ? def.footprint.w : 1;
    const h = def ? def.footprint.h : 1;
    const cx = e.origin.x + (e.rotation % 2 === 1 ? h : w) * 0.5;
    const cz = e.origin.z + (e.rotation % 2 === 1 ? w : h) * 0.5;
    const near = nearestPathTile(cx - 0.5, cz - 0.5, 7);
    if (near) tile = near.z * GRID_W + near.x;
  }

  if (cached) {
    cached.tile = tile;
    cached.version = version;
  } else {
    accessCache.set(e.id, { tile, version });
  }
  return tile;
}

// ---------------------------------------------------------------------------
// Patrol zones
//
// The zone is stored *on the staff record* rather than in the runtime map on
// purpose: `SaveSystem` serialises staff by spreading the record, so a zone the
// player drew survives a save/load, while the volatile brain below does not
// (and does not need to).
// ---------------------------------------------------------------------------

type ZonedStaff = Staff & { zone?: number[] };

/** Tile keys of an inclusive rectangle — a convenience for the zone editor UI. */
export function zoneFromRect(x0: number, z0: number, x1: number, z1: number): number[] {
  const ax = clamp(Math.min(x0, x1) | 0, 0, GRID_W - 1);
  const bx = clamp(Math.max(x0, x1) | 0, 0, GRID_W - 1);
  const az = clamp(Math.min(z0, z1) | 0, 0, GRID_H - 1);
  const bz = clamp(Math.max(z0, z1) | 0, 0, GRID_H - 1);
  const out: number[] = [];
  for (let z = az; z <= bz; z++) {
    for (let x = ax; x <= bx; x++) out.push(z * GRID_W + x);
  }
  return out;
}

/**
 * Restrict a staff member to a set of tiles (tile keys, `z * GRID_W + x`).
 * An empty list means "the whole park", which is the default.
 */
export function setPatrolZone(id: number, tiles: readonly number[]): void {
  const st = state.staff.get(id) as ZonedStaff | undefined;
  if (!st) return;
  const clean: number[] = [];
  for (const t of tiles) {
    if (t >= 0 && t < TILE_COUNT && clean.indexOf(t) < 0) clean.push(t | 0);
  }
  st.zone = clean;
  const rt = runtimeOf(st);
  rt.zoneRef = null;      // force the membership set to rebuild
  rt.abandonJob = true;   // whatever they were doing may be out of bounds now
}

/** The tiles a staff member is restricted to; empty means the whole park. */
export function patrolZone(id: number): readonly number[] {
  const st = state.staff.get(id) as ZonedStaff | undefined;
  return st?.zone ?? EMPTY_ZONE;
}

const EMPTY_ZONE: readonly number[] = Object.freeze([]);

// ---------------------------------------------------------------------------
// Per-staff runtime
//
// `Staff` in core/types is a frozen contract and already carries everything the
// crowd renderer reads. The brain lives here, keyed by id, and is rebuilt lazily
// so a loaded save simply gets a fresh one.
// ---------------------------------------------------------------------------

type Activity = 'idle' | 'travel' | 'work';

interface StaffRuntime {
  activity: Activity;
  /** Seconds left of the current work action. */
  workTimer: number;
  /** Total length of the current work action, for the progress read-out. */
  workTotal: number;
  /** Countdown to the next job hunt while idle. */
  thinkTimer: number;
  /** Destination tile of the current plan, or -1. */
  destTile: number;
  /** Tile the janitor is sweeping / the guard is standing on. */
  workTile: number;
  /** Where they were hired, used as a patrol anchor when there is no zone. */
  homeTile: number;
  vx: number;
  vz: number;
  lastX: number;
  lastZ: number;
  stuckTimer: number;
  /** Constant per-staff offset from the tile centre line. */
  laneX: number;
  laneZ: number;
  /** Membership set for the patrol zone, rebuilt when the array changes. */
  zoneRef: number[] | null;
  zoneSet: Set<number>;
  /** Set when a job has been invalidated out from under them. */
  abandonJob: boolean;
  /** True while the current trip is aimless — it may be interrupted by a job. */
  onPatrol: boolean;
  /**
   * Incremented on every new plan, so a deferred path query that lands after
   * the plan changed is recognised as stale and dropped.
   */
  pathToken: number;
  /** True between asking for a route and being handed one. */
  awaitingPath: boolean;
  waitTimer: number;
  /** Human-readable line for the inspector panel. */
  label: string;
  /** Lifetime counters, surfaced by the staff panel. */
  jobsDone: number;
}

const runtimes = new Map<number, StaffRuntime>();

function runtimeOf(st: Staff): StaffRuntime {
  let rt = runtimes.get(st.id);
  if (!rt) {
    rt = {
      activity: 'idle',
      workTimer: 0,
      workTotal: 0,
      thinkTimer: 0,
      destTile: -1,
      workTile: -1,
      homeTile: tileOfWorld(st.pos.x, st.pos.z),
      vx: 0,
      vz: 0,
      lastX: st.pos.x,
      lastZ: st.pos.z,
      stuckTimer: 0,
      laneX: 0,
      laneZ: 0,
      zoneRef: null,
      zoneSet: new Set<number>(),
      abandonJob: false,
      onPatrol: false,
      pathToken: 0,
      awaitingPath: false,
      waitTimer: 0,
      label: 'Reporting for duty',
      jobsDone: 0,
    };
    runtimes.set(st.id, rt);
  }
  return rt;
}

/** True if `tile` is inside this staff member's patrol zone (or there is none). */
function zoneAllows(st: Staff, rt: StaffRuntime, tile: number): boolean {
  const zone = (st as ZonedStaff).zone;
  if (!zone || zone.length === 0) return true;
  if (rt.zoneRef !== zone) {
    rt.zoneRef = zone;
    rt.zoneSet.clear();
    for (const t of zone) rt.zoneSet.add(t);
  }
  return rt.zoneSet.has(tile);
}

// ---------------------------------------------------------------------------
// Shared park survey — rebuilt one slice per tick
// ---------------------------------------------------------------------------

/** Dirtiest reachable tiles, worst first. Janitors take work from this list. */
const hotTiles = new Int32Array(HOT_K);
const hotAmount = new Float32Array(HOT_K);
let hotCount = 0;

/** The list being assembled by the sweep currently in flight. */
const buildTiles = new Int32Array(HOT_K);
const buildAmount = new Float32Array(HOT_K);
let buildCount = 0;

let scanCursor = 0;
/** Path tiles counted by the last completed sweep — drives staffing need. */
let surveyPathTiles = 0;
let buildPathTiles = 0;
/** Busiest path tile of the last completed sweep. */
let busiestTile = -1;
let busiestDensity = 0;
let buildBusiestTile = -1;
let buildBusiestDensity = 0;

/** Recycler bins, and how full each one is (0..1). Rebuilt on each sweep. */
const bins: number[] = [];
const binFill = new Map<number, number>();

/** Entities a mechanic has serviced recently -> seconds of buff remaining. */
const serviced = new Map<number, number>();

/**
 * Job claims, so two staff never converge on the same job.
 *
 * Service and performance are tracked separately: an entertainer working the
 * queue outside a ride must not stop a mechanic servicing the machine inside
 * it — they are standing in the same place doing unrelated jobs.
 */
const tileClaims = new Map<number, number>();
const entityClaims = new Map<number, number>();
const showClaims = new Map<number, number>();

/** True if somebody else who still works here has already taken this job. */
function isClaimedByOther(map: Map<number, number>, key: number, id: number): boolean {
  const owner = map.get(key);
  return owner !== undefined && owner !== id && state.staff.has(owner);
}

function claimTile(tile: number, id: number): boolean {
  const owner = tileClaims.get(tile);
  if (owner !== undefined && owner !== id && state.staff.has(owner)) return false;
  tileClaims.set(tile, id);
  return true;
}

function claimEntity(map: Map<number, number>, entityId: number, id: number): boolean {
  if (isClaimedByOther(map, entityId, id)) return false;
  map.set(entityId, id);
  return true;
}

function releaseClaims(id: number): void {
  for (const [tile, owner] of tileClaims) if (owner === id) tileClaims.delete(tile);
  for (const [ent, owner] of entityClaims) if (owner === id) entityClaims.delete(ent);
  for (const [ent, owner] of showClaims) if (owner === id) showClaims.delete(ent);
}

/** Insert into the descending shortlist being built by the current sweep. */
function offerHot(tile: number, amount: number): void {
  if (buildCount < HOT_K) {
    let i = buildCount++;
    while (i > 0 && buildAmount[i - 1] < amount) {
      buildAmount[i] = buildAmount[i - 1];
      buildTiles[i] = buildTiles[i - 1];
      i -= 1;
    }
    buildAmount[i] = amount;
    buildTiles[i] = tile;
    return;
  }
  if (amount <= buildAmount[HOT_K - 1]) return;
  let i = HOT_K - 1;
  while (i > 0 && buildAmount[i - 1] < amount) {
    buildAmount[i] = buildAmount[i - 1];
    buildTiles[i] = buildTiles[i - 1];
    i -= 1;
  }
  buildAmount[i] = amount;
  buildTiles[i] = tile;
}

// ---------------------------------------------------------------------------
// Influence points — what performers and guards project onto the crowd
// ---------------------------------------------------------------------------

const MAX_INFLUENCE = 48;
const infX = new Float32Array(MAX_INFLUENCE);
const infZ = new Float32Array(MAX_INFLUENCE);
/** Squared radius, so the crowd pass never takes a square root it can avoid. */
const infR2 = new Float32Array(MAX_INFLUENCE);
/** 0 = entertainer cheering, 1 = security presence. */
const infKind = new Uint8Array(MAX_INFLUENCE);
let infCount = 0;

/** 0..1 how well watched a world position is by security right now. */
function guardCoverAt(wx: number, wz: number): number {
  let best = 0;
  for (let i = 0; i < infCount; i++) {
    if (infKind[i] !== 1) continue;
    const dx = wx - infX[i];
    const dz = wz - infZ[i];
    const d2 = dx * dx + dz * dz;
    if (d2 >= infR2[i]) continue;
    const cover = 1 - Math.sqrt(d2 / infR2[i]) * 0.55;
    if (cover > best) best = cover;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Deterministic stream for hiring (cosmetic — names, spawn jitter, looks). */
let hireRng = new Rng(0x57aff1);

/**
 * Hire one member of staff. They appear at the park gate (or the nearest
 * walkway to it) and start looking for work on the next tick.
 *
 * Returns the new staff id. A signing fee of half a month's wage is charged
 * through the bus; the recurring wage is booked by the economy every month from
 * the `wage` field set here.
 */
export function hireStaff(role: StaffRole): number {
  const s = state;
  const id = s.nextStaffId++;
  const r = hireRng;

  // Start at the gate if it is connected, otherwise as close to it as possible.
  const gate = s.entranceTile;
  const near = isPathWalkable(gate.x, gate.z) ? gate : nearestPathTile(gate.x, gate.z, 12) ?? gate;
  const tile = near.z * GRID_W + near.x;
  const wx = tileWorldX(tile) + r.range(-1, 1);
  const wz = tileWorldZ(tile) + r.range(-1, 1);

  const st: Staff = {
    id,
    role,
    name: staffName(r),
    pos: { x: wx, y: groundAt(wx, wz), z: wz },
    heading: r.range(-Math.PI, Math.PI),
    path: [],
    pathIndex: 0,
    wage: STAFF_WAGES[role],
    look: { suit: r.int(0, 3), accent: r.int(0, 3) },
  };

  s.staff.set(id, st);

  const rt = runtimeOf(st);
  rt.homeTile = tile;
  rt.laneX = r.range(-1, 1);
  rt.laneZ = r.range(-1, 1);
  rt.thinkTimer = r.range(0, 1.2);

  const fee = Math.round(STAFF_WAGES[role] * HIRE_FEE_FRACTION);
  if (fee > 0) bus.emit('economy:transaction', { label: 'Hiring fee', amount: -fee });

  const info = STAFF_ROLES.find((i) => i.role === role);
  toast(`${st.name} joins the crew as a ${info ? info.name.toLowerCase() : role}.`, 'good', st.pos);
  return id;
}

/** Let a member of staff go. Never charges severance — this park is kind. */
export function fireStaff(id: number): void {
  const st = state.staff.get(id);
  if (!st) return;
  releaseClaims(id);
  runtimes.delete(id);
  state.staff.delete(id);
  toast(`${st.name} has left the crew.`, 'info');
}

/** How many of each role are currently on the books. */
export function staffRoster(): Record<StaffRole, number> {
  const out: Record<StaffRole, number> = { janitor: 0, mechanic: 0, entertainer: 0, security: 0 };
  for (const st of state.staff.values()) out[st.role] += 1;
  return out;
}

/**
 * How many of a role the park currently wants. Fractional on purpose: the hire
 * panel can show "1.6 janitors' worth of walkway" rather than a step function.
 */
export function staffRoleNeed(role: StaffRole): number {
  const paths = surveyPathTiles;
  let rides = 0;
  let shops = 0;
  for (const e of state.entities.values()) {
    if (e.category === 'ride') rides += 1;
    else if (e.category === 'shop' || e.category === 'facility') shops += 1;
  }
  switch (role) {
    case 'janitor':
      return paths / 85 + shops * 0.12;
    case 'mechanic':
      return rides / 5;
    case 'entertainer':
      return rides / 7 + state.park.guestCount / 260;
    case 'security':
      return paths / 150 + rides / 12;
    default:
      return 0;
  }
}

/**
 * Overall staffing health, 0..1. Role-aware rather than a headcount: eight
 * janitors and no mechanic is a badly run park, and this says so.
 */
export function staffCoverage(): number {
  const have = staffRoster();
  let sum = 0;
  let weight = 0;
  for (const info of STAFF_ROLES) {
    const need = staffRoleNeed(info.role);
    // A park too small to need the role is fully covered for that role.
    const w = need <= 0.35 ? 0.25 : 1;
    const cover = need <= 0.35 ? 1 : clamp01(have[info.role] / need);
    sum += cover * w;
    weight += w;
  }
  return weight > 0 ? clamp01(sum / weight) : 1;
}

/** One-line description of what this staff member is doing, for the inspector. */
export function staffActivity(id: number): string {
  const rt = runtimes.get(id);
  return rt ? rt.label : 'Idle';
}

/** Jobs completed since the park loaded — sweeps, repairs, shows, patrols. */
export function staffJobsDone(id: number): number {
  return runtimes.get(id)?.jobsDone ?? 0;
}

/** 0..1 progress through the current work action, or 0 while walking. */
export function staffWorkProgress(id: number): number {
  const rt = runtimes.get(id);
  if (!rt || rt.activity !== 'work' || rt.workTotal <= 0) return 0;
  return clamp01(1 - rt.workTimer / rt.workTotal);
}

/** How full a recycler bin is, 0..1. Unknown bins read as empty. */
export function binFullness(entityId: number): number {
  return binFill.get(entityId) ?? 0;
}

/** True while a ride is inside its post-inspection servicing window. */
export function isServiced(entityId: number): boolean {
  return (serviced.get(entityId) ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export class StaffSystem implements System {
  readonly name = 'staff';

  private rng = new Rng(0xb0554);
  private unsub: Array<() => void> = [];
  private vandalTimer = VANDAL_INTERVAL;

  init(_ctx: GameContext): void {
    this.rng = new Rng(0xb0554);
    hireRng = new Rng(0x57aff1);
    this.vandalTimer = VANDAL_INTERVAL;
    runtimes.clear();
    this.resetSurvey();

    this.unsub.push(
      bus.on('build:removed', ({ entityId }) => {
        accessCache.delete(entityId);
        entityClaims.delete(entityId);
        showClaims.delete(entityId);
        binFill.delete(entityId);
        serviced.delete(entityId);
        const i = bins.indexOf(entityId);
        if (i >= 0) bins.splice(i, 1);
        // Anybody on their way to it needs a new plan.
        for (const st of state.staff.values()) {
          if (st.target === entityId) {
            st.target = undefined;
            runtimeOf(st).abandonJob = true;
          }
        }
      }),
    );

    this.unsub.push(
      bus.on('state:reloaded', () => {
        runtimes.clear();
        this.resetSurvey();
      }),
    );

    this.exposeDebugHandle();
  }

  dispose(): void {
    for (const off of this.unsub) off();
    this.unsub.length = 0;
    runtimes.clear();
    this.resetSurvey();
    if (typeof window !== 'undefined') {
      delete (window as unknown as Record<string, unknown>).__COSMIC_STAFF;
    }
  }

  private resetSurvey(): void {
    hotCount = 0;
    buildCount = 0;
    scanCursor = 0;
    surveyPathTiles = 0;
    buildPathTiles = 0;
    busiestTile = -1;
    busiestDensity = 0;
    buildBusiestTile = -1;
    buildBusiestDensity = 0;
    bins.length = 0;
    binFill.clear();
    serviced.clear();
    tileClaims.clear();
    entityClaims.clear();
    showClaims.clear();
    accessCache.clear();
    infCount = 0;
  }

  // -------------------------------------------------------------------------
  // Tick
  // -------------------------------------------------------------------------

  tick(dt: number, _ctx: GameContext): void {
    this.sweepGrid(dt);
    this.updateBins(dt);
    this.updateServicing(dt);
    this.repairUnattendedScenery(dt);

    infCount = 0;
    for (const st of state.staff.values()) {
      this.stepStaff(st, runtimeOf(st), dt);
    }

    // Performers and guards only touch the crowd once, together, and only when
    // somebody is actually projecting something.
    if (infCount > 0) this.applyInfluence(dt);

    this.updateVandalism(dt);
  }

  // -------------------------------------------------------------------------
  // Park survey — one slice of the grid per tick
  // -------------------------------------------------------------------------

  private sweepGrid(dt: number): void {
    const slice = Math.ceil(TILE_COUNT / SCAN_SLICES);
    const end = Math.min(TILE_COUNT, scanCursor + slice);
    const occ = state.occupancy;
    const litter = state.litter;
    // Each tile is visited once per full sweep, so the accumulated time for a
    // tile is the whole sweep, not one tick.
    const sliceDt = dt * SCAN_SLICES;

    for (let t = scanCursor; t < end; t++) {
      const o = occ[t];
      if (o.kind !== 'path') continue;
      buildPathTiles += 1;

      // Footfall grime, capped so a crush does not carpet the tile instantly.
      const d = densityAt(t);
      if (d > 0.05) {
        const amount = Math.min(d, FOOTFALL_DENSITY_CAP) * FOOTFALL_LITTER * sliceDt;
        if (amount > 0) litter[t] = clamp01(litter[t] + amount);
        if (d > buildBusiestDensity) {
          buildBusiestDensity = d;
          buildBusiestTile = t;
        }
      }

      const amount = litter[t];
      if (amount >= DIRTY_THRESHOLD) offerHot(t, amount);
    }

    scanCursor = end;
    if (scanCursor >= TILE_COUNT) {
      scanCursor = 0;
      // Publish the finished sweep and start the next one.
      hotCount = buildCount;
      for (let i = 0; i < buildCount; i++) {
        hotTiles[i] = buildTiles[i];
        hotAmount[i] = buildAmount[i];
      }
      buildCount = 0;
      surveyPathTiles = buildPathTiles;
      buildPathTiles = 0;
      busiestTile = buildBusiestTile;
      busiestDensity = buildBusiestDensity;
      buildBusiestTile = -1;
      buildBusiestDensity = 0;
      this.refreshBins();
    }
  }

  /** Rebuild the recycler-bin register. Runs once per full grid sweep. */
  private refreshBins(): void {
    bins.length = 0;
    for (const e of state.entities.values()) {
      if (e.defId === 'sce-bin') bins.push(e.id);
    }
    // Forget fill levels for bins that no longer exist.
    for (const id of binFill.keys()) {
      if (bins.indexOf(id) < 0) binFill.delete(id);
    }
  }

  /**
   * Bins quietly eat litter around themselves until they are full, which is
   * exactly the deal the catalog blurb promises — and is what gives the janitor
   * a second kind of job.
   */
  private updateBins(dt: number): void {
    if (bins.length === 0) return;
    const litter = state.litter;
    for (const id of bins) {
      const e = state.entities.get(id);
      if (!e) continue;
      const fill = binFill.get(id) ?? 0;
      if (fill >= 1) continue;
      const room = 1 - fill;
      const centre = tileOfWorld(e.world.x, e.world.z);
      if (centre < 0) continue;

      let taken = 0;
      const cx = centre % GRID_W;
      const cz = (centre / GRID_W) | 0;
      for (let d = 0; d < 5; d++) {
        const nx = cx + (d === 1 ? 1 : d === 3 ? -1 : 0);
        const nz = cz + (d === 2 ? 1 : d === 4 ? -1 : 0);
        if (nx < 0 || nz < 0 || nx >= GRID_W || nz >= GRID_H) continue;
        const t = nz * GRID_W + nx;
        const have = litter[t];
        if (have <= 0.001) continue;
        const drain = Math.min(have, BIN_ABSORB * room * dt);
        litter[t] = have - drain;
        taken += drain;
      }
      if (taken > 0) binFill.set(id, clamp01(fill + taken / BIN_CAPACITY));
    }
  }

  /** Post-inspection servicing: cancels most of a ride's idle reliability rot. */
  private updateServicing(dt: number): void {
    if (serviced.size === 0) return;
    for (const [id, left] of serviced) {
      const remaining = left - dt;
      if (remaining <= 0) {
        serviced.delete(id);
        continue;
      }
      serviced.set(id, remaining);
      const e = state.entities.get(id);
      if (!e || e.reliability === undefined) continue;
      if (e.status === 'operating' || e.status === 'closed') {
        e.reliability = clamp01(e.reliability + INSPECT_DECAY_OFFSET * dt);
      }
    }
  }

  /**
   * Scenery has no owning system to count its breakdown clock down, so a park
   * with no mechanics still recovers from vandalism eventually — slowly, and
   * visibly more slowly than one that employs somebody.
   */
  private repairUnattendedScenery(dt: number): void {
    for (const e of state.entities.values()) {
      if (e.category === 'ride' || e.status !== 'broken') continue;
      const left = (e.breakdownTimer ?? 0) - dt;
      if (left > 0) {
        e.breakdownTimer = left;
        continue;
      }
      this.finishSceneryRepair(e);
    }
  }

  private finishSceneryRepair(e: PlacedEntity): void {
    e.breakdownTimer = 0;
    e.reliability = 1;
    e.status = 'operating';
    bus.emit('ride:status', { entityId: e.id, status: 'operating' });
  }

  // -------------------------------------------------------------------------
  // One staff member
  // -------------------------------------------------------------------------

  private stepStaff(st: Staff, rt: StaffRuntime, dt: number): void {
    if (rt.abandonJob) {
      rt.abandonJob = false;
      this.goIdle(st, rt);
    }

    switch (rt.activity) {
      case 'work':
        this.stepWork(st, rt, dt);
        break;
      case 'travel':
        // An aimless walk is always interruptible. Without this a mechanic who
        // set off on a patrol thirty seconds before a ride failed would finish
        // the whole loop before noticing, which reads as a mechanic ignoring a
        // broken ride they are standing next to.
        if (rt.onPatrol) {
          rt.thinkTimer -= dt;
          if (rt.thinkTimer <= 0) {
            rt.thinkTimer = IDLE_RETHINK;
            this.findJob(st, rt, false);
          }
        }
        this.stepTravel(st, rt, dt);
        break;
      default:
        rt.thinkTimer -= dt;
        if (rt.thinkTimer <= 0) {
          rt.thinkTimer = IDLE_RETHINK + this.rng.range(0, 1.4);
          this.findJob(st, rt, true);
        }
        // Idle staff drift to a stop rather than freezing mid-stride.
        this.integrate(st, rt, dt, st.pos.x, st.pos.z, true);
        break;
    }

    // Guards are a deterrent whether they are walking, standing or working.
    if (st.role === 'security') this.addInfluence(st.pos.x, st.pos.z, GUARD_RADIUS, 1);
  }

  private goIdle(st: Staff, rt: StaffRuntime): void {
    releaseClaims(st.id);
    st.target = undefined;
    st.path.length = 0;
    st.pathIndex = 0;
    rt.awaitingPath = false;
    rt.pathToken += 1;
    rt.onPatrol = false;
    rt.activity = 'idle';
    rt.destTile = -1;
    rt.workTile = -1;
    rt.workTimer = 0;
    rt.workTotal = 0;
    rt.thinkTimer = Math.min(rt.thinkTimer, 0.4);
  }

  /** Walk the current path; hand over to the work phase on arrival. */
  private stepTravel(st: Staff, rt: StaffRuntime, dt: number): void {
    // Waiting on the deferred pathfinder. Stand still rather than declaring
    // arrival at a destination we have not been given a route to yet.
    if (rt.awaitingPath) {
      rt.waitTimer += dt;
      this.integrate(st, rt, dt, st.pos.x, st.pos.z, true);
      if (rt.waitTimer > PATH_WAIT_LIMIT) {
        rt.awaitingPath = false;
        rt.pathToken += 1;
        this.goIdle(st, rt);
      }
      return;
    }

    const path = st.path;
    if (path.length === 0 || st.pathIndex >= path.length) {
      this.integrate(st, rt, dt, st.pos.x, st.pos.z, true);
      this.beginWork(st, rt);
      return;
    }

    for (;;) {
      if (st.pathIndex >= path.length) break;
      const t = path[st.pathIndex];
      const last = st.pathIndex === path.length - 1;
      const tx = tileWorldX(t) + (last ? rt.laneX * 0.35 : rt.laneX);
      const tz = tileWorldZ(t) + (last ? rt.laneZ * 0.35 : rt.laneZ);
      const dx = tx - st.pos.x;
      const dz = tz - st.pos.z;
      const rad = last ? GOAL_RADIUS : WAYPOINT_RADIUS;
      if (dx * dx + dz * dz <= rad * rad) {
        st.pathIndex += 1;
        continue;
      }
      this.integrate(st, rt, dt, tx, tz, false);
      return;
    }

    this.integrate(st, rt, dt, st.pos.x, st.pos.z, true);
    this.beginWork(st, rt);
  }

  /** Arrival handler — start the role's work action, or give up gracefully. */
  private beginWork(st: Staff, rt: StaffRuntime): void {
    rt.activity = 'work';
    rt.workTimer = 1;
    rt.workTotal = 1;

    switch (st.role) {
      case 'janitor': {
        if (st.target !== undefined) {
          rt.workTimer = BIN_EMPTY_TIME;
          rt.label = 'Emptying a recycler bin';
        } else {
          rt.workTimer = SWEEP_TIME;
          rt.label = 'Sweeping the walkway';
        }
        break;
      }
      case 'mechanic': {
        const e = st.target !== undefined ? state.entities.get(st.target) : undefined;
        if (!e) {
          this.goIdle(st, rt);
          return;
        }
        const wear = 1 - clamp01(e.reliability ?? 1);
        if (e.status === 'broken') {
          rt.workTimer = REPAIR_BASE + wear * REPAIR_PER_WEAR;
          rt.label = 'Repairing a breakdown';
          // Collapse the ride's own clock so the two agree while work is in
          // progress; the ride system reopens the moment it hits zero.
          if (e.breakdownTimer !== undefined) {
            e.breakdownTimer = Math.min(e.breakdownTimer, rt.workTimer);
          }
        } else {
          rt.workTimer = INSPECT_TIME;
          rt.label = 'Running an inspection';
        }
        break;
      }
      case 'entertainer': {
        rt.workTimer = PERFORM_TIME;
        rt.label = 'Performing for the crowd';
        break;
      }
      case 'security': {
        rt.workTimer = PATROL_DWELL;
        rt.label = 'Watching the midway';
        break;
      }
      default:
        break;
    }

    rt.workTotal = rt.workTimer;
    // The tile they *meant* to reach, not the one they happened to stop on — a
    // janitor who halts a metre short must still sweep the mess, not the clean
    // tile behind it.
    rt.workTile = rt.destTile >= 0 ? rt.destTile : tileOfWorld(st.pos.x, st.pos.z);
  }

  private stepWork(st: Staff, rt: StaffRuntime, dt: number): void {
    // Stand still, but keep pushing gently toward the work spot so a passing
    // crowd cannot shove somebody off their own job.
    const wt = rt.workTile;
    if (wt >= 0) {
      const tx = tileWorldX(wt);
      const tz = tileWorldZ(wt);
      const dx = tx - st.pos.x;
      const dz = tz - st.pos.z;
      if (dx * dx + dz * dz > 1.6 * 1.6) this.integrate(st, rt, dt, tx, tz, false);
      else this.integrate(st, rt, dt, st.pos.x, st.pos.z, true);
    } else {
      this.integrate(st, rt, dt, st.pos.x, st.pos.z, true);
    }

    switch (st.role) {
      case 'janitor':
        this.workJanitor(st, rt, dt);
        break;
      case 'mechanic':
        this.workMechanic(st, rt, dt);
        break;
      case 'entertainer':
        this.workEntertainer(st, rt, dt);
        break;
      case 'security':
        this.workSecurity(st, rt, dt);
        break;
      default:
        break;
    }

    rt.workTimer -= dt;
    if (rt.workTimer <= 0) {
      rt.jobsDone += 1;
      this.finishWork(st, rt);
    }
  }

  private finishWork(st: Staff, rt: StaffRuntime): void {
    if (st.role === 'janitor' && st.target !== undefined) {
      binFill.set(st.target, 0);
    }
    if (st.role === 'mechanic' && st.target !== undefined) {
      const e = state.entities.get(st.target);
      if (e) {
        if (e.status === 'broken') {
          // Hand the machine back. For a ride, `RideSystem` owns the reopen and
          // will take it from a zero breakdown timer on its next tick; scenery
          // has no such owner, so finish the job here.
          e.breakdownTimer = 0;
          e.reliability = Math.max(e.reliability ?? 0, REPAIR_RELIABILITY);
          if (e.category !== 'ride') this.finishSceneryRepair(e);
          const def = getDef(e.defId);
          toast(`${st.name} has fixed ${def ? def.name : 'the attraction'}.`, 'good', e.world);
        } else {
          e.reliability = clamp01((e.reliability ?? 1) + INSPECT_GAIN);
          serviced.set(e.id, INSPECT_BUFF_SECONDS);
        }
      }
    }
    this.goIdle(st, rt);
  }

  // -------------------------------------------------------------------------
  // Role work
  // -------------------------------------------------------------------------

  private workJanitor(st: Staff, rt: StaffRuntime, dt: number): void {
    if (st.target !== undefined) {
      // Emptying a bin: the fill drains steadily so the progress is legible.
      const fill = binFill.get(st.target) ?? 0;
      binFill.set(st.target, Math.max(0, fill - dt / BIN_EMPTY_TIME));
      if (fill <= 0.001) rt.workTimer = Math.min(rt.workTimer, 0.4);
      return;
    }

    const t = rt.workTile;
    if (t < 0) return;
    const litter = state.litter;
    litter[t] = Math.max(0, litter[t] - SWEEP_RATE * dt);

    // The brush reaches the neighbours too — a janitor who cleans one tile out
    // of nine and walks away reads as broken, however correct it is.
    const x = t % GRID_W;
    const z = (t / GRID_W) | 0;
    let residue = litter[t];
    for (let d = 0; d < 4; d++) {
      const nx = x + (d === 1 ? 1 : d === 3 ? -1 : 0);
      const nz = z + (d === 0 ? -1 : d === 2 ? 1 : 0);
      if (nx < 0 || nz < 0 || nx >= GRID_W || nz >= GRID_H) continue;
      const n = nz * GRID_W + nx;
      if (litter[n] <= 0) continue;
      litter[n] = Math.max(0, litter[n] - SWEEP_NEIGHBOUR_RATE * dt);
      residue += litter[n];
    }

    // Done early if the patch is spotless.
    if (residue < 0.02) rt.workTimer = Math.min(rt.workTimer, 0.3);
  }

  private workMechanic(st: Staff, rt: StaffRuntime, dt: number): void {
    const id = st.target;
    if (id === undefined) return;
    const e = state.entities.get(id);
    if (!e) {
      this.goIdle(st, rt);
      return;
    }
    if (e.status === 'broken' && e.breakdownTimer !== undefined) {
      // Keep the ride's public countdown pinned to the work actually left.
      e.breakdownTimer = Math.min(e.breakdownTimer, Math.max(0.05, rt.workTimer));
    }
  }

  private workEntertainer(st: Staff, rt: StaffRuntime, dt: number): void {
    // A slow spin so the costume reads as a performance rather than a person
    // standing very still in a hat.
    st.heading += 1.9 * dt;
    if (st.heading > Math.PI) st.heading -= Math.PI * 2;
    this.addInfluence(st.pos.x, st.pos.z, CHEER_RADIUS, 0);
  }

  private workSecurity(_st: Staff, _rt: StaffRuntime, _dt: number): void {
    // The guard influence is added every tick in `stepStaff`, walking or not.
  }

  // -------------------------------------------------------------------------
  // Job hunting
  // -------------------------------------------------------------------------

  /**
   * Look for something worth doing. `allowPatrol` is false when this is an
   * interrupt of a walk that is already in progress — finding nothing should
   * leave the current stroll alone rather than restart it every couple of
   * seconds and pin the staff member to the spot.
   */
  private findJob(st: Staff, rt: StaffRuntime, allowPatrol: boolean): void {
    const here = tileOfWorld(st.pos.x, st.pos.z);
    if (here < 0) {
      // Shoved off the grid somehow — walk back toward the gate.
      this.snapToWalkway(st, rt);
      return;
    }

    switch (st.role) {
      case 'janitor':
        if (this.findJanitorJob(st, rt, here)) return;
        break;
      case 'mechanic':
        if (this.findMechanicJob(st, rt, here)) return;
        break;
      case 'entertainer':
        if (this.findEntertainerJob(st, rt, here)) return;
        break;
      case 'security':
        if (this.findSecurityJob(st, rt, here)) return;
        break;
      default:
        break;
    }

    if (allowPatrol) this.patrol(st, rt, here);
  }

  private findJanitorJob(st: Staff, rt: StaffRuntime, here: number): boolean {
    const reach = MAX_JOB_DISTANCE.janitor;
    // Full bins first: they are the reason the litter around them stopped
    // disappearing, so leaving one full undoes the player's own scenery spend.
    let bestBin = -1;
    let bestBinAccess = -1;
    let bestBinFill = BIN_FULL;
    for (const id of bins) {
      const fill = binFill.get(id) ?? 0;
      if (fill < bestBinFill) continue;
      const e = state.entities.get(id);
      if (!e) continue;
      const access = accessTileOf(e);
      if (access < 0 || !zoneAllows(st, rt, access)) continue;
      if (!isReachableTile(here, access)) continue;
      if (manhattanTiles(here, access) > reach) continue;
      if (isClaimedByOther(entityClaims, id, st.id)) continue;
      bestBin = id;
      bestBinAccess = access;
      bestBinFill = fill;
    }
    if (bestBin >= 0 && claimEntity(entityClaims, bestBin, st.id)) {
      if (this.travelTo(st, rt, here, bestBinAccess)) {
        st.target = bestBin;
        rt.label = 'Off to empty a bin';
        return true;
      }
      entityClaims.delete(bestBin);
    }

    // Otherwise: the dirtiest reachable tile in the zone, discounted by walk.
    let bestTile = -1;
    let bestScore = 0;
    for (let i = 0; i < hotCount; i++) {
      const t = hotTiles[i];
      const amount = state.litter[t];
      if (amount < DIRTY_THRESHOLD) continue;
      if (!zoneAllows(st, rt, t)) continue;
      if (isClaimedByOther(tileClaims, t, st.id)) continue;
      if (!isReachableTile(here, t)) continue;
      const dist = manhattanTiles(here, t);
      if (dist > reach) continue;
      const score = amount - dist * JANITOR_DISTANCE_COST;
      if (score <= bestScore) continue;
      bestScore = score;
      bestTile = t;
    }

    if (bestTile < 0) return false;
    if (!claimTile(bestTile, st.id)) return false;
    if (!this.travelTo(st, rt, here, bestTile)) {
      tileClaims.delete(bestTile);
      return false;
    }
    st.target = undefined;
    rt.label = 'Heading for a mess';
    return true;
  }

  private findMechanicJob(st: Staff, rt: StaffRuntime, here: number): boolean {
    const reach = MAX_JOB_DISTANCE.mechanic;
    // 1. Anything that has actually stopped, worst first — rides before scenery,
    //    popular rides before quiet ones, near before far.
    let bestBroken: PlacedEntity | undefined;
    let bestBrokenScore = -Infinity;
    let bestWorn: PlacedEntity | undefined;
    let bestWornScore = -Infinity;

    for (const e of state.entities.values()) {
      const access = accessTileOf(e);
      if (access < 0 || !zoneAllows(st, rt, access)) continue;
      if (!isReachableTile(here, access)) continue;
      const dist = manhattanTiles(here, access);
      if (dist > reach) continue;
      if (isClaimedByOther(entityClaims, e.id, st.id)) continue;

      if (e.status === 'broken') {
        const isAttraction = e.category === 'ride' ? 1 : 0;
        const score = 6 * isAttraction + 2.5 * e.stats.popularity - dist * 0.05;
        if (score > bestBrokenScore) {
          bestBrokenScore = score;
          bestBroken = e;
        }
        continue;
      }

      // 2. Preventative servicing on the most worn operating ride.
      if (e.category !== 'ride' || e.status !== 'operating') continue;
      const rel = e.reliability ?? 1;
      if (rel >= INSPECT_THRESHOLD) continue;
      if (isServiced(e.id)) continue;
      const score = (INSPECT_THRESHOLD - rel) * 6 + e.stats.popularity - dist * 0.03;
      if (score > bestWornScore) {
        bestWornScore = score;
        bestWorn = e;
      }
    }

    const target = bestBroken ?? bestWorn;
    if (!target) return false;
    const access = accessTileOf(target);
    if (!claimEntity(entityClaims, target.id, st.id)) return false;
    if (!this.travelTo(st, rt, here, access)) {
      entityClaims.delete(target.id);
      return false;
    }
    st.target = target.id;
    rt.label = bestBroken ? 'Called to a breakdown' : 'Off to service a ride';
    return true;
  }

  private findEntertainerJob(st: Staff, rt: StaffRuntime, here: number): boolean {
    const reach = MAX_JOB_DISTANCE.entertainer;
    // The longest queue in the park is where a performer earns their wage.
    let bestRide: PlacedEntity | undefined;
    let bestScore = 2; // fewer than three people is not a queue
    for (const e of state.entities.values()) {
      if (e.category !== 'ride' || e.status !== 'operating') continue;
      const queued = e.queue ? e.queue.length : 0;
      if (queued < 3) continue;
      const access = accessTileOf(e);
      if (access < 0 || !zoneAllows(st, rt, access)) continue;
      if (!isReachableTile(here, access)) continue;
      const dist = manhattanTiles(here, access);
      if (dist > reach) continue;
      if (isClaimedByOther(showClaims, e.id, st.id)) continue;
      const score = queued - dist * 0.08;
      if (score > bestScore) {
        bestScore = score;
        bestRide = e;
      }
    }

    if (bestRide) {
      const access = accessTileOf(bestRide);
      if (claimEntity(showClaims, bestRide.id, st.id)) {
        if (this.travelTo(st, rt, here, access)) {
          st.target = bestRide.id;
          rt.label = 'Working the queue';
          return true;
        }
        showClaims.delete(bestRide.id);
      }
    }

    // No queues: go where the people are.
    if (busiestTile >= 0 && busiestDensity > 1.5 && zoneAllows(st, rt, busiestTile)) {
      if (isReachableTile(here, busiestTile) && claimTile(busiestTile, st.id)) {
        if (this.travelTo(st, rt, here, busiestTile)) {
          st.target = undefined;
          rt.label = 'Finding a crowd';
          return true;
        }
        tileClaims.delete(busiestTile);
      }
    }
    return false;
  }

  private findSecurityJob(st: Staff, rt: StaffRuntime, here: number): boolean {
    // Guards go where the park is least watched: the busiest tile that is not
    // already inside somebody's patrol bubble.
    if (busiestTile >= 0 && busiestDensity > 1.2 && zoneAllows(st, rt, busiestTile)) {
      const wx = tileWorldX(busiestTile);
      const wz = tileWorldZ(busiestTile);
      if (guardCoverAt(wx, wz) < 0.35 && isReachableTile(here, busiestTile)) {
        if (claimTile(busiestTile, st.id) && this.travelTo(st, rt, here, busiestTile)) {
          st.target = undefined;
          rt.label = 'Moving to a busy area';
          return true;
        }
        tileClaims.delete(busiestTile);
      }
    }
    return false;
  }

  /** Fallback for every role: walk somewhere else in the zone and look around. */
  private patrol(st: Staff, rt: StaffRuntime, here: number): void {
    st.target = undefined;

    // Stranded off the network — usually because the walkway they were standing
    // on was demolished under their feet. Step back onto the nearest path.
    if (!isPathWalkable(here % GRID_W, (here / GRID_W) | 0)) {
      this.snapToWalkway(st, rt);
      return;
    }

    let dest = -1;
    const zone = (st as ZonedStaff).zone;
    if (zone && zone.length > 0) {
      // Try a handful of zone tiles rather than filtering the whole list.
      for (let attempt = 0; attempt < 8; attempt++) {
        const t = zone[Math.min(zone.length - 1, Math.floor(this.rng.next() * zone.length))];
        if (!isPathWalkable(t % GRID_W, (t / GRID_W) | 0)) continue;
        if (!isReachableTile(here, t)) continue;
        dest = t;
        break;
      }
    } else {
      dest = randomReachableTile(this.rng, here, 6);
    }

    if (dest < 0 || dest === here) {
      rt.label = st.role === 'security' ? 'On patrol' : 'Looking for work';
      return;
    }
    if (this.travelTo(st, rt, here, dest, true)) {
      rt.label = st.role === 'security' ? 'On patrol' : 'Looking for work';
    }
  }

  /**
   * Ask for a route to `dest` and commit to travelling there.
   *
   * The query goes through the pathfinder's *deferred* queue rather than
   * `findPath`. That is not a nicety: the guest system runs first and, with a
   * few hundred people re-planning, routinely spends the whole per-tick
   * expansion budget before the staff system is called at all — so a direct
   * query from here fails for the rest of the tick and a mechanic can stand
   * next to a broken ride indefinitely. Deferred requests are served at the top
   * of the *next* tick, against a freshly reset budget, before any guest gets
   * a look in.
   *
   * Returns false only when the request could not even be posted; a route that
   * turns out not to exist arrives as a null callback and drops the staff
   * member back to idle (releasing their claim on the job).
   */
  private travelTo(st: Staff, rt: StaffRuntime, here: number, dest: number, patrolTrip = false): boolean {
    if (here < 0 || dest < 0) return false;

    rt.onPatrol = patrolTrip;
    rt.destTile = dest;
    rt.activity = 'travel';
    rt.stuckTimer = 0;
    st.path.length = 0;
    st.pathIndex = 0;

    if (here === dest) {
      rt.awaitingPath = false;
      return true;
    }

    const token = ++rt.pathToken;
    rt.awaitingPath = true;
    rt.waitTimer = 0;
    const id = st.id;
    requestPath(
      here % GRID_W,
      (here / GRID_W) | 0,
      dest % GRID_W,
      (dest / GRID_W) | 0,
      (path) => {
        // Stale in every direction: fired, re-planned, or reloaded under us.
        if (runtimes.get(id) !== rt || rt.pathToken !== token) return;
        const cur = state.staff.get(id);
        if (!cur) return;
        rt.awaitingPath = false;
        if (!path) {
          this.goIdle(cur, rt);
          return;
        }
        cur.path = path;
        cur.pathIndex = path.length > 1 ? 1 : 0;
        rt.stuckTimer = 0;
      },
    );
    return true;
  }

  /** Nudge somebody who has ended up off the walkway back onto it. */
  private snapToWalkway(st: Staff, rt: StaffRuntime): void {
    const near = nearestPathTileOfWorld(st.pos.x, st.pos.z);
    if (near < 0) return;
    st.pos.x = tileWorldX(near);
    st.pos.z = tileWorldZ(near);
    st.pos.y = groundAt(st.pos.x, st.pos.z);
    rt.vx = 0;
    rt.vz = 0;
    this.goIdle(st, rt);
  }

  // -------------------------------------------------------------------------
  // Crowd effects
  // -------------------------------------------------------------------------

  private addInfluence(x: number, z: number, radius: number, kind: number): void {
    if (infCount >= MAX_INFLUENCE) return;
    const i = infCount++;
    infX[i] = x;
    infZ[i] = z;
    infR2[i] = radius * radius;
    infKind[i] = kind;
  }

  /**
   * One pass over the crowd, applying every performer and guard at once. Guests
   * strapped into a ride are skipped — a performer cannot cheer up somebody who
   * is upside down inside a machine.
   */
  private applyInfluence(dt: number): void {
    for (const g of state.guests.values()) {
      if (g.goal.kind === 'onRide') continue;
      const gx = g.pos.x;
      const gz = g.pos.z;
      const queueing = g.goal.kind === 'queue';

      let cheer = 0;
      let reassure = 0;
      for (let i = 0; i < infCount; i++) {
        const dx = gx - infX[i];
        const dz = gz - infZ[i];
        const d2 = dx * dx + dz * dz;
        const r2 = infR2[i];
        if (d2 >= r2) continue;
        const falloff = 1 - Math.sqrt(d2 / r2);
        if (infKind[i] === 0) {
          const amount = falloff * (queueing ? CHEER_QUEUE_MULTIPLIER : 1);
          if (amount > cheer) cheer = amount;
        } else if (falloff > reassure) {
          reassure = falloff;
        }
      }

      if (cheer > 0) {
        g.needs.happiness = clamp01(g.needs.happiness + CHEER_RATE * cheer * dt);
        // Only the people right at the front say anything, and rarely — the
        // bubble atlas holds twelve panels and a chorus would fill it instantly.
        if (cheer > 0.6 && g.thoughtTimer <= 0 && this.rng.bool(CHEER_THOUGHT_CHANCE * dt)) {
          const text = thought(this.rng, 'happy');
          g.thought = text;
          g.thoughtTimer = 5;
          bus.emit('guest:thought', { guestId: g.id, text });
        }
      }
      if (reassure > 0 && g.needs.happiness < GUARD_REASSURE_CEILING) {
        g.needs.happiness = clamp01(g.needs.happiness + GUARD_REASSURE_RATE * reassure * dt);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Vandalism — the thing security exists to prevent
  // -------------------------------------------------------------------------

  private updateVandalism(dt: number): void {
    this.vandalTimer -= dt;
    if (this.vandalTimer > 0) return;
    this.vandalTimer = VANDAL_INTERVAL;
    if (state.guests.size === 0) return;

    // Reservoir-sample one unhappy guest standing on the walkway. One pass over
    // the crowd every fourteen in-game seconds is nothing.
    let candidate: { x: number; z: number; happiness: number } | null = null;
    let seen = 0;
    for (const g of state.guests.values()) {
      if (g.goal.kind === 'onRide') continue;
      if (g.needs.happiness >= VANDAL_HAPPINESS) continue;
      const t = tileOfWorld(g.pos.x, g.pos.z);
      if (t < 0 || !isPathWalkable(t % GRID_W, (t / GRID_W) | 0)) continue;
      seen += 1;
      if (this.rng.next() < 1 / seen) {
        candidate = { x: g.pos.x, z: g.pos.z, happiness: g.needs.happiness };
      }
    }
    if (!candidate) return;

    const cover = guardCoverAt(candidate.x, candidate.z);
    const mood = clamp01((VANDAL_HAPPINESS - candidate.happiness) / VANDAL_HAPPINESS);
    const p = VANDAL_CHANCE * mood * (1 - cover);
    if (!this.rng.bool(p)) return;

    const tile = tileOfWorld(candidate.x, candidate.z);
    if (tile < 0) return;
    state.litter[tile] = clamp01(state.litter[tile] + VANDAL_LITTER);

    if (!this.rng.bool(VANDAL_SCENERY_CHANCE)) return;
    this.damageSceneryNear(candidate.x, candidate.z);
  }

  /** Knock something over. Nothing dangerous ever happens — it just stops working. */
  private damageSceneryNear(wx: number, wz: number): void {
    let best: PlacedEntity | undefined;
    // Within about six tiles — arm's reach for somebody having a bad day.
    let bestD = (6 * TILE_SIZE) * (6 * TILE_SIZE);
    for (const e of state.entities.values()) {
      if (e.category !== 'scenery' || e.status === 'broken') continue;
      const dx = e.world.x - wx;
      const dz = e.world.z - wz;
      const d = dx * dx + dz * dz;
      if (d < bestD) {
        bestD = d;
        best = e;
      }
    }
    if (!best) return;

    const rel = clamp01((best.reliability ?? 1) - VANDAL_SCENERY_DAMAGE);
    best.reliability = rel;
    if (rel > SCENERY_BROKEN_AT) return;

    best.status = 'broken';
    best.breakdownTimer = this.rng.range(
      SCENERY_REPAIR_UNATTENDED[0],
      SCENERY_REPAIR_UNATTENDED[1],
    );
    bus.emit('ride:status', { entityId: best.id, status: 'broken' });
    const def = getDef(best.defId);
    toast(
      `Somebody has knocked over the ${def ? def.name : 'scenery'} — a mechanic can put it right.`,
      'warn',
      best.world,
    );
  }

  // -------------------------------------------------------------------------
  // Movement
  // -------------------------------------------------------------------------

  /**
   * Steer toward (tx,tz), integrate, and stay on the walkway. `hold` means
   * "stand where you are" — velocity bleeds off instead of snapping to zero, so
   * nobody stops dead mid-stride.
   */
  private integrate(
    st: Staff,
    rt: StaffRuntime,
    dt: number,
    tx: number,
    tz: number,
    hold: boolean,
  ): void {
    const px = st.pos.x;
    const pz = st.pos.z;
    const speed = STAFF_SPEED[st.role];

    let dvx = 0;
    let dvz = 0;
    if (!hold) {
      const dx = tx - px;
      const dz = tz - pz;
      const len = Math.hypot(dx, dz);
      if (len > 0.0001) {
        const throttle = len < 1.2 ? Math.max(0.25, len / 1.2) : 1;
        dvx = (dx / len) * speed * throttle;
        dvz = (dz / len) * speed * throttle;
      }
    }

    const k = 1 - Math.exp(-STEER_RESPONSE * dt);
    rt.vx += (dvx - rt.vx) * k;
    rt.vz += (dvz - rt.vz) * k;

    let nx = px + rt.vx * dt;
    let nz = pz + rt.vz * dt;

    if (!walkableAtWorld(nx, nz)) {
      if (walkableAtWorld(nx, pz)) {
        nz = pz;
        rt.vz *= 0.2;
      } else if (walkableAtWorld(px, nz)) {
        nx = px;
        rt.vx *= 0.2;
      } else {
        nx = px;
        nz = pz;
        rt.vx *= 0.3;
        rt.vz *= 0.3;
      }
    }

    st.pos.x = nx;
    st.pos.z = nz;
    st.pos.y = groundAt(nx, nz);

    // Performers set their own heading while working; everyone else faces the
    // way they are going.
    const moving = rt.vx * rt.vx + rt.vz * rt.vz;
    if (moving > 0.03 && !(st.role === 'entertainer' && rt.activity === 'work')) {
      const want = Math.atan2(rt.vx, rt.vz);
      let diff = want - st.heading;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      st.heading += diff * (1 - Math.exp(-9 * dt));
    }

    // --- stuck detection -----------------------------------------------------
    if (!hold) {
      const moved = Math.hypot(nx - rt.lastX, nz - rt.lastZ);
      if (moved < speed * dt * 0.25) {
        rt.stuckTimer += dt;
        if (rt.stuckTimer > STUCK_LIMIT) {
          rt.stuckTimer = 0;
          const here = tileOfWorld(nx, nz);
          if (here < 0) this.snapToWalkway(st, rt);
          else if (rt.destTile < 0 || !this.travelTo(st, rt, here, rt.destTile)) {
            this.goIdle(st, rt);
          }
        }
      } else {
        rt.stuckTimer = 0;
      }
    } else {
      rt.stuckTimer = 0;
    }
    rt.lastX = nx;
    rt.lastZ = nz;
  }

  // -------------------------------------------------------------------------
  // Debug handle
  //
  // There is no import path from the screenshot harness into a module, so the
  // roster API is mirrored onto `window` for automation and for hand testing in
  // the dev console. The UI imports the exported functions directly.
  // -------------------------------------------------------------------------

  private exposeDebugHandle(): void {
    if (typeof window === 'undefined') return;
    (window as unknown as Record<string, unknown>).__COSMIC_STAFF = {
      hire: hireStaff,
      fire: fireStaff,
      setPatrolZone,
      patrolZone,
      zoneFromRect,
      coverage: staffCoverage,
      roster: staffRoster,
      activity: staffActivity,
      jobsDone: staffJobsDone,
      workProgress: staffWorkProgress,
      binFullness,
      isServiced,
      need: staffRoleNeed,
      roles: STAFF_ROLES,
    };
  }
}

// ---------------------------------------------------------------------------
// Free helpers used by the system
// ---------------------------------------------------------------------------

function walkableAtWorld(wx: number, wz: number): boolean {
  const x = Math.floor(wx / TILE_SIZE + GRID_W / 2);
  const z = Math.floor(wz / TILE_SIZE + GRID_H / 2);
  return isPathWalkable(x, z);
}

function nearestPathTileOfWorld(wx: number, wz: number): number {
  const near = nearestPathTile(
    Math.floor(wx / TILE_SIZE + GRID_W / 2),
    Math.floor(wz / TILE_SIZE + GRID_H / 2),
    10,
  );
  return near ? near.z * GRID_W + near.x : -1;
}
