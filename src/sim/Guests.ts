/**
 * Guests — the heart of the park.
 *
 * A guest is a plain `Guest` record in `state.guests`; the renderers only ever
 * read it. Everything that makes them feel alive lives here:
 *
 *  - **Arrivals** driven by park rating, perceived value against the admission
 *    price, marketing spend and a bell curve over the opening hours.
 *  - **Needs** that decay in in-game seconds (hunger, thirst, bathroom, energy)
 *    plus nausea that washes out after a rough ride.
 *  - **Decisions** by scoring every reachable candidate — ride, shop, restroom,
 *    bench, or go home — against who this particular guest is. A nine-year-old
 *    with 40 credits and no stomach for intensity wants a very different park
 *    than a teenager with a full wallet.
 *  - **Queueing** with real lines: guests shuffle along toward the ride
 *    entrance, balk at a wall of people, and give up if patience runs out.
 *  - **Steering** with smooth turning and neighbour separation over a
 *    zero-allocation spatial hash, so 600 of them can share a midway without
 *    standing inside each other.
 *
 * Performance contract: no allocation in the per-tick path (dense scratch
 * arrays, a linked-list spatial hash), and expensive decisions are staggered
 * across a rolling slice of ticks so only a fraction of the crowd re-evaluates
 * on any one step.
 */
import { CLOSE_FRACTION, OPEN_FRACTION, isParkOpen } from '@/core/clock';
import { bus } from '@/core/events';
import { Rng } from '@/core/rng';
import { state } from '@/core/store';
import type { GameContext, System } from '@/core/system';
import {
  GRID_H,
  GRID_W,
  TILE_SIZE,
  isRide,
  isShop,
  type AgeBand,
  type Guest,
  type PlacedEntity,
  type RideDef,
  type ShopDef,
  type ShopGood,
} from '@/core/types';

import { getDef } from '@/build/Catalog';
import { pathVisualHeightWorld } from '@/world/Paths';
import { terrainHeightAt } from '@/world/Terrain';

import {
  GUEST_SUIT_COLORS,
  GUEST_VISOR_COLORS,
  guestName,
  pickArchetype,
  thought,
  type ThoughtKey,
} from '@/sim/Flavour';

import {
  addDensity,
  componentOfTile,
  findPath,
  isPathWalkable,
  isReachableTile,
  nearestPathTile,
  pathTopologyVersion,
  randomReachableTile,
} from '@/sim/Pathfinding';

// ---------------------------------------------------------------------------
// Tuning — all rates are per in-game second
// ---------------------------------------------------------------------------

const TILE_COUNT = GRID_W * GRID_H;
/** Comfortably above the `ultra` preset's 1400 guest cap. */
const MAX_TRACKED = 2048;

/**
 * Tuned against a 600-second park day and a ~7-minute visit: a guest should
 * want roughly one meal, one or two drinks and one restroom trip per visit,
 * leaving the bulk of their time free to actually ride things. Faster decay
 * than this and the whole crowd degenerates into a queue for the drinks stand.
 */
const HUNGER_RATE = 0.0022;
const THIRST_RATE = 0.0032;
const BATHROOM_RATE = 0.0024;
const ENERGY_RATE = 0.0020;
const NAUSEA_DECAY = 0.020;

/** Peak arrivals per in-game second for a perfect park. */
const BASE_ARRIVAL_RATE = 4.2;

/** How close (metres) counts as reaching a waypoint. */
const WAYPOINT_RADIUS = 1.35;
const GOAL_RADIUS = 1.05;
/** Personal space radius, metres. */
const SEPARATION_RADIUS = 0.92;
const SEPARATION_FORCE = 2.6;
/** Velocity smoothing — higher turns faster. */
const STEER_RESPONSE = 7.5;

/** Guests re-evaluate their plan roughly this often, jittered. */
const DECIDE_INTERVAL = 3.2;
/**
 * Decision slice: guest.id % SLICES === tick % SLICES gets to think. Spreads
 * the scoring + A* burst over 1.4 s of sim time so no single tick spikes.
 */
const DECIDE_SLICES = 28;

const AGE_ORDER: Record<AgeBand, number> = { child: 0, teen: 1, adult: 2, senior: 3 };

// ---------------------------------------------------------------------------
// Per-guest runtime state
//
// The `Guest` contract in core/types is frozen, and everything below is
// bookkeeping no other system needs to see, so it hangs off the guest object
// under `rt` and is created lazily — which also means a save/load that
// reconstructs bare `Guest` records simply gets fresh brains.
// ---------------------------------------------------------------------------

interface GuestRuntime {
  decideTimer: number;
  /** Seconds of no forward progress; triggers a re-path. */
  stuckTimer: number;
  /**
   * Seconds left on the current plan. A guest who re-scores the whole park
   * every few seconds never actually gets anywhere — the nearest shop keeps
   * changing as they walk — so once they commit to a destination they stick
   * with it until they arrive, it becomes invalid, or this runs out.
   */
  commitTimer: number;
  /** Cheap validity poll for the committed target. */
  checkTimer: number;
  lastX: number;
  lastZ: number;
  /** Dwell countdown for shopping / sitting. */
  actionTimer: number;
  arrived: boolean;
  /** Seconds spent in the current queue, and how many they'll tolerate. */
  queueTime: number;
  patience: number;
  /** Total in-game seconds this guest intends to stay. */
  visitLength: number;
  /** Constant per-guest offset from the tile centre line, so lines aren't files. */
  laneX: number;
  laneZ: number;
  /** Final destination tile of the current plan. */
  destTile: number;
  spent: number;
  thoughtCooldown: number;
  vx: number;
  vz: number;
  /** Entity id of the last shop used, to avoid buying twice in a row. */
  lastShop: number;
  /** Rolling count of failed path queries; too many and they wander instead. */
  pathFails: number;
}

type GuestWithBrain = Guest & { rt?: GuestRuntime };

function rtOf(g: Guest): GuestRuntime {
  const gg = g as GuestWithBrain;
  let rt = gg.rt;
  if (!rt) {
    rt = {
      decideTimer: 0,
      stuckTimer: 0,
      commitTimer: 0,
      checkTimer: 0,
      lastX: g.pos.x,
      lastZ: g.pos.z,
      actionTimer: 0,
      arrived: false,
      queueTime: 0,
      patience: 90,
      visitLength: 320,
      laneX: 0,
      laneZ: 0,
      destTile: -1,
      spent: 0,
      thoughtCooldown: 0,
      vx: 0,
      vz: 0,
      lastShop: -1,
      pathFails: 0,
    };
    gg.rt = rt;
  }
  return rt;
}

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
  const t = tileOfWorld(wx, wz);
  if (t >= 0 && isPathWalkable(t % GRID_W, (t / GRID_W) | 0)) return pathVisualHeightWorld(wx, wz);
  return terrainHeightAt(wx, wz);
}

/** What a guest is willing to pay for a single item, given wallet and mood. */
function willingToPay(g: Guest, base: number): number {
  return (base + g.cash * 0.06) * (0.55 + 0.9 * g.generosity);
}

// ---------------------------------------------------------------------------
// Entity access tiles — cached, invalidated when the walkway changes
// ---------------------------------------------------------------------------

interface AccessInfo {
  tile: number;
  version: number;
  /**
   * Tiles the queue occupies, starting at the entrance and trailing away from
   * the ride along whatever walkway exists. Built by greedy walk rather than
   * projected along a straight vector, so a line never runs off the path and
   * into the regolith.
   */
  lane: number[];
}

const accessCache = new Map<number, AccessInfo>();

/** Longest queue line we lay out; beyond this guests stack at the tail. */
const MAX_LANE = 22;

function buildQueueLane(access: number, cx: number, cz: number, out: number[]): void {
  out.length = 0;
  if (access < 0) return;
  out.push(access);
  let cur = access;
  for (let step = 0; step < MAX_LANE; step++) {
    const x = cur % GRID_W;
    const z = (cur / GRID_W) | 0;
    let best = -1;
    let bestScore = -Infinity;
    for (let d = 0; d < 4; d++) {
      const nx = x + (d === 1 ? 1 : d === 3 ? -1 : 0);
      const nz = z + (d === 0 ? -1 : d === 2 ? 1 : 0);
      if (!isPathWalkable(nx, nz)) continue;
      const n = nz * GRID_W + nx;
      if (out.indexOf(n) >= 0) continue;
      // Prefer whichever neighbour takes the line further from the ride.
      const dx = nx - cx;
      const dz = nz - cz;
      const score = dx * dx + dz * dz;
      if (score > bestScore) {
        bestScore = score;
        best = n;
      }
    }
    if (best < 0) break;
    out.push(best);
    cur = best;
  }
}

/**
 * The path tile a guest walks to in order to use an entity: its authored
 * entrance if that is walkway, otherwise the nearest walkway tile to its
 * footprint. -1 when the thing simply cannot be reached on foot.
 */
function accessInfoOf(e: PlacedEntity): AccessInfo {
  const version = pathTopologyVersion();
  const cached = accessCache.get(e.id);
  if (cached && cached.version === version) return cached;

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
    const near = nearestPathTile(cx - 0.5, cz - 0.5, 6);
    if (near) tile = near.z * GRID_W + near.x;
  }

  const info: AccessInfo = cached ?? { tile, version, lane: [] };
  info.tile = tile;
  info.version = version;
  buildQueueLane(
    tile,
    e.world.x / TILE_SIZE + GRID_W / 2 - 0.5,
    e.world.z / TILE_SIZE + GRID_H / 2 - 0.5,
    info.lane,
  );
  accessCache.set(e.id, info);
  return info;
}

function accessTileOf(e: PlacedEntity): number {
  return accessInfoOf(e).tile;
}

// ---------------------------------------------------------------------------
// Guest system
// ---------------------------------------------------------------------------

/** Dense per-tick index of the crowd. Rebuilt each tick, never reallocated. */
const idxGuest: Array<Guest | undefined> = new Array<Guest | undefined>(MAX_TRACKED);
const idxX = new Float32Array(MAX_TRACKED);
const idxZ = new Float32Array(MAX_TRACKED);
const idxTile = new Int32Array(MAX_TRACKED);
const bucketNext = new Int32Array(MAX_TRACKED);
const bucketHead = new Int32Array(TILE_COUNT);

export class GuestSystem implements System {
  readonly name = 'guests';

  private rng = new Rng(0x9c05e1);
  private spawnAccum = 0;
  private tickId = 0;
  private count = 0;
  private happinessAccum = 0;
  private unsub: Array<() => void> = [];

  init(_ctx: GameContext): void {
    this.rng = new Rng(0x9c05e1);
    this.spawnAccum = 0;
    accessCache.clear();

    const drop = (p: { entityId: number }): void => {
      accessCache.delete(p.entityId);
      this.evictFromEntity(p.entityId);
    };
    this.unsub.push(bus.on('build:removed', drop));
    this.unsub.push(
      bus.on('state:reloaded', () => {
        accessCache.clear();
        this.spawnAccum = 0;
      }),
    );
  }

  tick(dt: number, _ctx: GameContext): void {
    this.tickId += 1;
    this.buildIndex();
    this.updateSpawning(dt);

    const slice = this.tickId % DECIDE_SLICES;
    let happinessSum = 0;

    for (let i = 0; i < this.count; i++) {
      const g = idxGuest[i];
      if (!g) continue;
      const rt = rtOf(g);

      g.age += dt;
      if (g.thoughtTimer > 0) {
        g.thoughtTimer -= dt;
        if (g.thoughtTimer <= 0) g.thought = '';
      }
      if (rt.thoughtCooldown > 0) rt.thoughtCooldown -= dt;

      this.decayNeeds(g, dt);
      this.stepGoal(g, rt, i, dt, slice);
      this.updateHappiness(g, rt, dt);

      happinessSum += g.needs.happiness;

      const t = idxTile[i];
      if (t >= 0) addDensity(t, 1);
    }

    // --- park aggregates -----------------------------------------------------
    const n = state.guests.size;
    state.park.guestCount = n;
    if (n > 0 && this.count > 0) {
      const avg = happinessSum / this.count;
      this.happinessAccum = this.happinessAccum * 0.9 + avg * 0.1;
      state.park.avgHappiness = this.happinessAccum;
    }
  }

  dispose(): void {
    for (const off of this.unsub) off();
    this.unsub.length = 0;
    accessCache.clear();
    idxGuest.fill(undefined);
    this.count = 0;
  }

  // -------------------------------------------------------------------------
  // Indexing + spatial hash
  // -------------------------------------------------------------------------

  private buildIndex(): void {
    bucketHead.fill(-1);
    let n = 0;
    for (const g of state.guests.values()) {
      if (n >= MAX_TRACKED) break;
      idxGuest[n] = g;
      idxX[n] = g.pos.x;
      idxZ[n] = g.pos.z;
      const t = tileOfWorld(g.pos.x, g.pos.z);
      idxTile[n] = t;
      if (t >= 0) {
        bucketNext[n] = bucketHead[t];
        bucketHead[t] = n;
      } else {
        bucketNext[n] = -1;
      }
      n += 1;
    }
    for (let i = n; i < this.count; i++) idxGuest[i] = undefined;
    this.count = n;
  }

  // -------------------------------------------------------------------------
  // Arrivals
  // -------------------------------------------------------------------------

  private updateSpawning(dt: number): void {
    const s = state;
    if (!isParkOpen(s)) {
      this.spawnAccum = 0;
      return;
    }
    if (s.guests.size >= s.quality.maxGuests) return;

    const et = s.entranceTile;
    if (!isPathWalkable(et.x, et.z)) return; // nothing built yet — nowhere to go

    // What the park is worth to a stranger looking at the gate price.
    let attraction = 0;
    let openRides = 0;
    for (const e of s.entities.values()) {
      if (e.category !== 'ride' || e.status !== 'operating') continue;
      const def = getDef(e.defId);
      if (!def || !isRide(def)) continue;
      const exc = e.ratings ? e.ratings.excitement : def.excitement;
      attraction += exc * (0.6 + 0.4 * e.stats.popularity);
      openRides += 1;
    }

    const parkValue = 6 + attraction * 1.35;
    const price = s.economy.admissionPrice;
    const valueRatio = (parkValue - price) / Math.max(10, parkValue);
    const priceFactor = clamp(0.1 + 1.15 * (valueRatio + 0.32), 0, 1.6);
    const ratingFactor = clamp(s.park.rating / 700, 0.06, 1.55);
    const marketing = clamp(s.economy.current.marketing / 4000, 0, 0.6);
    const contentFactor = 0.3 + 0.7 * Math.min(1, openRides / 6);

    const span = CLOSE_FRACTION - OPEN_FRACTION;
    const u = clamp01((s.clock.dayFraction - OPEN_FRACTION) / span);
    // Front-loaded bell: the park fills fast in the morning and drains at dusk.
    const timeCurve = Math.pow(Math.sin(Math.PI * u), 0.65);

    const rate =
      BASE_ARRIVAL_RATE * ratingFactor * priceFactor * contentFactor * timeCurve * (1 + marketing);

    this.spawnAccum += rate * dt;
    if (this.spawnAccum > 5) this.spawnAccum = 5;
    while (this.spawnAccum >= 1 && s.guests.size < s.quality.maxGuests) {
      this.spawnAccum -= 1;
      this.spawnGuest();
    }
  }

  private spawnGuest(): void {
    const r = this.rng;
    const arch = pickArchetype(r);
    const et = state.entranceTile;

    const id = state.nextGuestId++;
    const wx = tileWorldX(et.z * GRID_W + et.x) + r.range(-1.2, 1.2);
    const wz = tileWorldZ(et.z * GRID_W + et.x) + r.range(-1.2, 1.2);

    const g: Guest = {
      id,
      name: guestName(r),
      ageBand: arch.ageBand,
      pos: { x: wx, y: groundAt(wx, wz), z: wz },
      heading: r.range(-Math.PI, Math.PI),
      speed: r.range(arch.speed[0], arch.speed[1]),
      needs: {
        hunger: r.range(0.72, 1),
        thirst: r.range(0.68, 1),
        bathroom: r.range(0.75, 1),
        energy: r.range(0.82, 1),
        happiness: r.range(0.62, 0.86),
        nausea: 0,
      },
      cash: r.range(arch.cash[0], arch.cash[1]),
      generosity: r.range(arch.generosity[0], arch.generosity[1]),
      thrillTolerance: r.range(arch.thrill[0], arch.thrill[1]),
      goal: { kind: 'wander' },
      path: [],
      pathIndex: 0,
      thought: '',
      thoughtTimer: 0,
      age: 0,
      look: {
        suit: r.int(0, GUEST_SUIT_COLORS.length - 1),
        visor: r.int(0, GUEST_VISOR_COLORS.length - 1),
        accent: r.int(0, GUEST_SUIT_COLORS.length - 1),
        scale: r.range(arch.scale[0], arch.scale[1]),
      },
      ridden: [],
      inPark: false,
    };

    const rt = rtOf(g);
    rt.laneX = r.range(-1.15, 1.15);
    rt.laneZ = r.range(-1.15, 1.15);
    rt.visitLength = r.range(340, 660);
    rt.patience = r.range(80, 200);
    rt.decideTimer = r.range(0, 1.5);
    rt.lastX = wx;
    rt.lastZ = wz;

    // Admission is taken at the gate; the economy system books the credit.
    const admission = state.economy.admissionPrice;
    if (admission > 0) {
      g.cash -= admission;
      rt.spent += admission;
      bus.emit('economy:transaction', { label: 'Admission', amount: admission });
    }

    state.guests.set(id, g);
    state.park.guestsEver += 1;
    bus.emit('guest:spawned', { guestId: id });

    if (r.bool(0.35)) this.say(g, 'arrive', 6);
  }

  // -------------------------------------------------------------------------
  // Needs + mood
  // -------------------------------------------------------------------------

  private decayNeeds(g: Guest, dt: number): void {
    const n = g.needs;
    const moving = g.goal.kind !== 'sit' && g.goal.kind !== 'onRide';
    n.hunger = clamp01(n.hunger - HUNGER_RATE * dt);
    n.thirst = clamp01(n.thirst - THIRST_RATE * dt);
    n.bathroom = clamp01(n.bathroom - BATHROOM_RATE * dt);
    n.energy = clamp01(n.energy - (moving ? ENERGY_RATE : -ENERGY_RATE * 1.6) * dt);
    n.nausea = clamp01(n.nausea - NAUSEA_DECAY * dt);
  }

  private updateHappiness(g: Guest, rt: GuestRuntime, dt: number): void {
    const n = g.needs;
    const tile = tileOfWorld(g.pos.x, g.pos.z);
    const litter = tile >= 0 ? state.litter[tile] : 0;
    const beauty = tile >= 0 ? state.beauty[tile] : 0;

    const needAvg = (n.hunger + n.thirst + n.bathroom + n.energy) * 0.25;
    let target =
      0.3 +
      0.55 * needAvg +
      0.22 * clamp01(beauty) -
      0.3 * clamp01(litter) -
      0.34 * n.nausea;

    // A long line sours the mood while you are standing in it.
    if (g.goal.kind === 'queue') target -= clamp01(rt.queueTime / Math.max(20, rt.patience)) * 0.3;
    // Value for money: a guest who has spent most of their wallet and had a
    // thin time of it is not happy about it.
    if (g.cash < 4) target -= 0.12;

    target = clamp01(target);
    // Slow drift, so the lift from a great ride lingers instead of evaporating
    // before the guest has walked to the next one.
    const k = 1 - Math.exp(-0.055 * dt);
    n.happiness += (target - n.happiness) * k;
  }

  private say(g: Guest, key: ThoughtKey, ttl = 5): void {
    const rt = rtOf(g);
    if (rt.thoughtCooldown > 0) return;
    const text = thought(this.rng, key);
    g.thought = text;
    g.thoughtTimer = ttl;
    rt.thoughtCooldown = 11;
    bus.emit('guest:thought', { guestId: g.id, text });
  }

  // -------------------------------------------------------------------------
  // Goal state machine
  // -------------------------------------------------------------------------

  private stepGoal(g: Guest, rt: GuestRuntime, index: number, dt: number, slice: number): void {
    switch (g.goal.kind) {
      case 'onRide':
        this.stepOnRide(g, rt, dt);
        return;
      case 'queue':
        this.stepQueue(g, rt, index, dt);
        return;
      default:
        break;
    }

    // Dwelling: standing in a shop, or sat on a bench.
    if (rt.actionTimer > 0) {
      rt.actionTimer -= dt;
      if (g.goal.kind === 'sit') g.needs.energy = clamp01(g.needs.energy + 0.022 * dt);
      if (rt.actionTimer <= 0) this.completeAction(g, rt);
      this.integrate(g, rt, index, dt, g.pos.x, g.pos.z, true);
      return;
    }

    if (rt.commitTimer > 0) rt.commitTimer -= dt;
    if (rt.checkTimer > 0) rt.checkTimer -= dt;
    else {
      rt.checkTimer = 3;
      if (!this.targetStillValid(g)) {
        rt.commitTimer = 0;
        rt.decideTimer = 0;
      }
      // Urgent needs override a committed plan — nobody rides a coaster while
      // desperate for a restroom.
      const n = g.needs;
      if (
        rt.commitTimer > 0 &&
        (g.goal.kind === 'ride' || g.goal.kind === 'sit') &&
        Math.min(n.hunger, n.thirst, n.bathroom) < 0.08
      ) {
        rt.commitTimer = 0;
        rt.decideTimer = 0;
      }
    }

    rt.decideTimer -= dt;
    if (rt.commitTimer <= 0 && rt.decideTimer <= 0 && g.id % DECIDE_SLICES === slice) {
      rt.decideTimer = DECIDE_INTERVAL + this.rng.range(0, 2.4);
      this.decide(g, rt);
    }

    this.walk(g, rt, index, dt);
  }

  /**
   * Drop back to "no plan". Clearing the commitment is the important part —
   * a guest who balks at a queue must be free to choose again immediately
   * rather than drift for the rest of a stale commitment timer.
   */
  private idle(g: Guest, rt: GuestRuntime): void {
    g.goal = { kind: 'wander' };
    rt.commitTimer = 0;
    rt.decideTimer = 0;
    rt.actionTimer = 0;
  }

  /** True if the entity a walking guest is committed to is still usable. */
  private targetStillValid(g: Guest): boolean {
    const goal = g.goal;
    if (goal.kind !== 'ride' && goal.kind !== 'shop' && goal.kind !== 'sit') return true;
    const e = state.entities.get(goal.entityId);
    if (!e) return false;
    if (goal.kind === 'sit') return true;
    return e.status === 'operating';
  }

  /** Advance along the current path; returns true once the goal tile is reached. */
  private walk(g: Guest, rt: GuestRuntime, index: number, dt: number): void {
    const path = g.path;
    if (path.length === 0 || g.pathIndex >= path.length) {
      this.integrate(g, rt, index, dt, g.pos.x, g.pos.z, true);
      // `arrived` latches so a guest with nowhere to go idles quietly instead
      // of re-running the arrival handler every tick.
      if (!rt.arrived) this.onArrive(g, rt);
      return;
    }

    // Consume waypoints we are already on top of.
    for (;;) {
      if (g.pathIndex >= path.length) break;
      const t = path[g.pathIndex];
      const last = g.pathIndex === path.length - 1;
      const tx = tileWorldX(t) + (last ? rt.laneX * 0.4 : rt.laneX);
      const tz = tileWorldZ(t) + (last ? rt.laneZ * 0.4 : rt.laneZ);
      const dx = tx - g.pos.x;
      const dz = tz - g.pos.z;
      const rad = last ? GOAL_RADIUS : WAYPOINT_RADIUS;
      if (dx * dx + dz * dz <= rad * rad) {
        g.pathIndex += 1;
        continue;
      }
      this.integrate(g, rt, index, dt, tx, tz, false);
      return;
    }

    this.integrate(g, rt, index, dt, g.pos.x, g.pos.z, true);
    if (!rt.arrived) this.onArrive(g, rt);
  }

  private onArrive(g: Guest, rt: GuestRuntime): void {
    rt.arrived = true;
    const goal = g.goal;

    switch (goal.kind) {
      case 'leave': {
        this.despawn(g, g.needs.happiness > 0.5);
        return;
      }
      case 'ride': {
        const e = state.entities.get(goal.entityId);
        if (!e || e.status !== 'operating') {
          if (e && e.status === 'broken') this.say(g, 'broken', 5);
          this.idle(g, rt);
          return;
        }
        const def = getDef(e.defId);
        const cap = def && isRide(def) ? def.capacity : 12;
        if (!e.queue) e.queue = [];
        const maxQueue = Math.max(8, Math.round(cap * 2.2));
        if (e.queue.length >= maxQueue) {
          this.say(g, 'queueLong', 5);
          this.idle(g, rt);
          return;
        }
        e.queue.push(g.id);
        g.goal = { kind: 'queue', entityId: e.id };
        rt.queueTime = 0;
        rt.arrived = false;
        return;
      }
      case 'shop': {
        const e = state.entities.get(goal.entityId);
        if (!e || e.status !== 'operating') {
          this.idle(g, rt);
          return;
        }
        rt.actionTimer = this.rng.range(2.5, 5.5);
        return;
      }
      case 'sit': {
        rt.actionTimer = this.rng.range(14, 32);
        return;
      }
      default: {
        // Wander target reached — loiter briefly, then think again.
        rt.decideTimer = Math.min(rt.decideTimer, this.rng.range(0.4, 1.8));
        return;
      }
    }
  }

  /** Finish whatever dwell action just elapsed. */
  private completeAction(g: Guest, rt: GuestRuntime): void {
    const goal = g.goal;
    if (goal.kind === 'sit') {
      this.idle(g, rt);
      return;
    }
    if (goal.kind !== 'shop') {
      this.idle(g, rt);
      return;
    }

    const e = state.entities.get(goal.entityId);
    const def = e ? getDef(e.defId) : undefined;
    if (!e || !def || !isShop(def)) {
      this.idle(g, rt);
      return;
    }

    const price = Math.max(0, e.price);
    const budget = willingToPay(g, def.good === 'souvenir' ? 3 : 2);
    if (price > g.cash) {
      this.say(g, 'expensive', 5);
    } else {
      if (price > 0) {
        g.cash -= price;
        rt.spent += price;
        e.stats.revenue += price;
        bus.emit('economy:transaction', { label: def.name, amount: price });
      }
      e.stats.totalRiders += 1;
      e.stats.popularity = clamp01(e.stats.popularity * 0.98 + 0.02);
      this.applyPurchase(g, def);
      if (price > 0) {
        if (price > budget * 1.15) this.say(g, 'expensive', 5);
        else if (price < budget * 0.55) this.say(g, 'bargain', 5);
      }
      rt.lastShop = e.id;

      // Wrappers and cups: guests are only mostly tidy.
      if ((def.good === 'food' || def.good === 'drink') && this.rng.bool(0.3)) {
        const t = tileOfWorld(g.pos.x, g.pos.z);
        if (t >= 0) state.litter[t] = clamp01(state.litter[t] + this.rng.range(0.2, 0.5));
      }
    }

    this.idle(g, rt);
  }

  private applyPurchase(g: Guest, def: ShopDef): void {
    const n = g.needs;
    switch (def.good) {
      case 'food':
        n.hunger = clamp01(n.hunger + def.satisfies);
        n.bathroom = clamp01(n.bathroom - 0.08);
        n.happiness = clamp01(n.happiness + 0.05);
        break;
      case 'drink':
        n.thirst = clamp01(n.thirst + def.satisfies);
        n.bathroom = clamp01(n.bathroom - 0.14);
        n.happiness = clamp01(n.happiness + 0.04);
        break;
      case 'restroom':
        n.bathroom = 1;
        n.happiness = clamp01(n.happiness + 0.06);
        break;
      case 'souvenir':
        n.happiness = clamp01(n.happiness + 0.13 * def.satisfies + 0.05);
        break;
      case 'firstaid':
        n.nausea = 0;
        n.happiness = clamp01(n.happiness + 0.08);
        break;
      case 'info':
        n.happiness = clamp01(n.happiness + 0.03);
        break;
      default:
        break;
    }
  }

  // -------------------------------------------------------------------------
  // Queueing + riding
  // -------------------------------------------------------------------------

  private stepQueue(g: Guest, rt: GuestRuntime, index: number, dt: number): void {
    const goal = g.goal;
    if (goal.kind !== 'queue') return;
    const e = state.entities.get(goal.entityId);
    if (!e) {
      this.idle(g, rt);
      this.integrate(g, rt, index, dt, g.pos.x, g.pos.z, true);
      return;
    }

    const queue = e.queue;
    const slot = queue ? queue.indexOf(g.id) : -1;

    if (slot < 0) {
      // Either the ride system boarded us, or we were flushed out.
      if (e.riders && e.riders.indexOf(g.id) >= 0) {
        this.board(g, rt, e);
        return;
      }
      this.idle(g, rt);
      this.integrate(g, rt, index, dt, g.pos.x, g.pos.z, true);
      return;
    }

    rt.queueTime += dt;

    if (e.status === 'broken') {
      if (rt.queueTime > 22) {
        this.say(g, 'broken', 6);
        this.leaveQueue(g, e);
        return;
      }
    } else if (e.status !== 'operating' || rt.queueTime > rt.patience) {
      this.say(g, 'queueLong', 6);
      this.leaveQueue(g, e);
      return;
    }

    // Shuffle toward our slot. The lane is a chain of real walkway tiles
    // trailing away from the entrance, so the line bends around corners and
    // never leaves the path — two guests per tile, staggered left and right.
    const info = accessInfoOf(e);
    const lane = info.lane;
    let tx: number;
    let tz: number;
    if (lane.length > 0) {
      const laneIdx = Math.min(lane.length - 1, slot >> 1);
      const t = lane[laneIdx];
      const side = ((slot & 1) - 0.5) * 1.6;
      // Offset perpendicular to the lane's local direction.
      const nextT = lane[Math.min(lane.length - 1, laneIdx + 1)];
      let dx = (nextT % GRID_W) - (t % GRID_W);
      let dz = ((nextT / GRID_W) | 0) - ((t / GRID_W) | 0);
      if (dx === 0 && dz === 0) {
        dx = 0;
        dz = 1;
      }
      tx = tileWorldX(t) - dz * side;
      tz = tileWorldZ(t) + dx * side;
      // Guests past the end of the lane bunch up at the tail.
      if (slot >> 1 >= lane.length) {
        tx += (rt.laneX - 0.5) * 1.6;
        tz += (rt.laneZ - 0.5) * 1.6;
      }
    } else {
      tx = e.world.x;
      tz = e.world.z;
    }
    this.integrate(g, rt, index, dt, tx, tz, false);
  }

  /** Called the tick after the ride system pulls this guest out of the queue. */
  private board(g: Guest, rt: GuestRuntime, e: PlacedEntity): void {
    const price = Math.max(0, e.price);
    if (price > 0) {
      const paid = Math.min(price, Math.max(0, g.cash));
      g.cash -= paid;
      rt.spent += paid;
      e.stats.revenue += paid;
      bus.emit('economy:transaction', { label: 'Ride ticket', amount: paid });
      const budget = willingToPay(g, 3);
      if (price > budget * 1.2) this.say(g, 'expensive', 5);
    }
    g.goal = { kind: 'onRide', entityId: e.id };
    rt.queueTime = 0;
    rt.actionTimer = 0;
    // Tuck them into the ride envelope; the ride/crowd renderers take it from
    // here, and they pop back out at the exit when the cycle ends.
    g.pos.x = e.world.x;
    g.pos.z = e.world.z;
    g.pos.y = e.world.y - 1.8;
    rt.vx = 0;
    rt.vz = 0;
  }

  private stepOnRide(g: Guest, rt: GuestRuntime, dt: number): void {
    const goal = g.goal;
    if (goal.kind !== 'onRide') return;
    const e = state.entities.get(goal.entityId);
    if (e && e.riders && e.riders.indexOf(g.id) >= 0) {
      // Still strapped in. Riding is restful, in its way.
      g.needs.energy = clamp01(g.needs.energy + 0.006 * dt);
      return;
    }
    this.finishRide(g, rt, e);
  }

  private finishRide(g: Guest, rt: GuestRuntime, e: PlacedEntity | undefined): void {
    if (e) {
      const def = getDef(e.defId);
      const ratings = e.ratings;
      const excitement = ratings ? ratings.excitement : def && isRide(def) ? def.excitement : 5;
      const intensity = ratings ? ratings.intensity : def && isRide(def) ? def.intensity : 4;
      const nausea = ratings ? ratings.nausea : def && isRide(def) ? def.nausea : 2;

      const fit = 1 - Math.abs(intensity / 10 - g.thrillTolerance);
      const joy = clamp01(excitement / 10) * clamp(0.35 + 0.65 * fit, 0, 1);

      g.needs.happiness = clamp01(g.needs.happiness + 0.06 + joy * 0.22);
      g.needs.nausea = clamp01(
        g.needs.nausea + (nausea / 10) * (1.25 - g.thrillTolerance * 0.55) * 0.5,
      );
      g.needs.energy = clamp01(g.needs.energy - 0.02);

      e.stats.totalRiders += 1;
      e.stats.popularity = clamp01(e.stats.popularity * 0.97 + joy * 0.03);

      g.ridden.push(e.id);
      if (g.ridden.length > 14) g.ridden.shift();

      if (g.needs.nausea > 0.72) this.say(g, 'nauseous', 6);
      else if (intensity / 10 > g.thrillTolerance + 0.28) this.say(g, 'rideScary', 6);
      else if (joy > 0.6) this.say(g, 'rideGreat', 6);
      else if (joy < 0.28) this.say(g, 'rideBoring', 6);

      // Step out at the exit if the ride has one, otherwise the entrance.
      const exit = e.exit && isPathWalkable(e.exit.x, e.exit.z) ? e.exit.z * GRID_W + e.exit.x : accessTileOf(e);
      if (exit >= 0) {
        g.pos.x = tileWorldX(exit) + this.rng.range(-1, 1);
        g.pos.z = tileWorldZ(exit) + this.rng.range(-1, 1);
      }
      g.pos.y = groundAt(g.pos.x, g.pos.z);
    }

    this.idle(g, rt);
    g.path.length = 0;
    g.pathIndex = 0;
    rt.arrived = true;
    rt.vx = 0;
    rt.vz = 0;
  }

  private leaveQueue(g: Guest, e: PlacedEntity): void {
    const rt = rtOf(g);
    if (e.queue) {
      const i = e.queue.indexOf(g.id);
      if (i >= 0) e.queue.splice(i, 1);
    }
    g.needs.happiness = clamp01(g.needs.happiness - 0.1);
    this.idle(g, rt);
    g.path.length = 0;
    g.pathIndex = 0;
    rt.queueTime = 0;
    rt.arrived = true;
  }

  /** Remove a guest from every queue/rider list of an entity being demolished. */
  private evictFromEntity(entityId: number): void {
    for (const g of state.guests.values()) {
      const goal = g.goal;
      if (
        (goal.kind === 'queue' || goal.kind === 'onRide' || goal.kind === 'ride' ||
          goal.kind === 'shop' || goal.kind === 'sit') &&
        goal.entityId === entityId
      ) {
        const rt = rtOf(g);
        if (goal.kind === 'onRide') {
          g.pos.y = groundAt(g.pos.x, g.pos.z);
        }
        this.idle(g, rt);
        g.path.length = 0;
        g.pathIndex = 0;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Decision making
  // -------------------------------------------------------------------------

  private decide(g: Guest, rt: GuestRuntime): void {
    const here = tileOfWorld(g.pos.x, g.pos.z);
    const hereComp = componentOfTile(here);

    // Reasons to go home, scored against everything the park can offer.
    const closing = state.clock.dayFraction >= CLOSE_FRACTION || state.clock.dayFraction < OPEN_FRACTION;
    let leaveScore =
      (1 - g.needs.happiness) * 1.9 +
      (g.age > rt.visitLength ? 2.6 : 0) +
      (closing ? 3.4 : 0) +
      (g.cash < 3 ? 0.7 : 0) -
      0.55;

    if (g.age < 45) leaveScore -= 2.5; // nobody turns around at the gate

    let bestScore = leaveScore;
    let bestKind: 'leave' | 'ride' | 'shop' | 'sit' | 'wander' = 'leave';
    let bestEntity: PlacedEntity | undefined;
    let bestGood: ShopGood = 'food';
    let bestTile = -1;

    const n = g.needs;
    const band = AGE_ORDER[g.ageBand];

    for (const e of state.entities.values()) {
      if (e.status !== 'operating') continue;
      const def = getDef(e.defId);
      if (!def) continue;

      const access = accessTileOf(e);
      if (access < 0) continue;
      if (hereComp < 0 || !isReachableTile(here, access)) continue;
      const dist = manhattanTiles(here, access);
      const distCost = dist * 0.014;

      if (isRide(def)) {
        const score = this.scoreRide(g, e, def, band, distCost);
        if (score > bestScore) {
          bestScore = score;
          bestKind = 'ride';
          bestEntity = e;
          bestTile = access;
        }
        continue;
      }

      if (isShop(def)) {
        const score = this.scoreShop(g, e, def, distCost, rt.lastShop);
        if (score > bestScore) {
          bestScore = score;
          bestKind = 'shop';
          bestEntity = e;
          bestGood = def.good;
          bestTile = access;
        }
        continue;
      }

      if (def.id === 'sce-bench') {
        const want = 1 - n.energy;
        if (want < 0.4) continue;
        const score = 2.1 * want + (n.nausea > 0.5 ? 0.8 : 0) - distCost * 1.6;
        if (score > bestScore) {
          bestScore = score;
          bestKind = 'sit';
          bestEntity = e;
          bestTile = access;
        }
      }
    }

    if (bestKind === 'leave') {
      this.beginLeaving(g, rt, here);
      return;
    }

    if (!bestEntity || bestTile < 0) {
      this.beginWander(g, rt, here);
      return;
    }

    const path = this.pathTo(g, rt, here, bestTile);
    if (!path) {
      this.beginWander(g, rt, here);
      return;
    }

    switch (bestKind) {
      case 'ride':
        g.goal = { kind: 'ride', entityId: bestEntity.id };
        break;
      case 'shop':
        g.goal = { kind: 'shop', entityId: bestEntity.id, good: bestGood };
        break;
      case 'sit':
        g.goal = { kind: 'sit', entityId: bestEntity.id };
        break;
      default:
        g.goal = { kind: 'wander' };
        break;
    }
    rt.arrived = false;
    rt.destTile = bestTile;
    // Long enough to actually walk there at this guest's pace, with slack for
    // crowd detours — otherwise the plan expires mid-journey and they turn
    // around one tile short of the door.
    const travel = (path.length * TILE_SIZE) / Math.max(0.6, g.speed);
    rt.commitTimer = clamp(20 + travel * 1.7, 25, 260);
  }

  private scoreRide(
    g: Guest,
    e: PlacedEntity,
    def: RideDef,
    band: number,
    distCost: number,
  ): number {
    if (band < AGE_ORDER[def.minAgeBand]) return -Infinity;

    const ratings = e.ratings;
    const excitement = ratings ? ratings.excitement : def.excitement;
    const intensity = ratings ? ratings.intensity : def.intensity;
    const nausea = ratings ? ratings.nausea : def.nausea;

    const price = Math.max(0, e.price);
    if (price > g.cash) return -Infinity;

    // How well the ride's intensity matches this guest's appetite.
    const fit = 1 - Math.abs(intensity / 10 - g.thrillTolerance);
    if (fit < -0.35) return -Infinity; // way too intense for them, full stop

    let desire = (excitement / 10) * clamp(0.3 + 0.7 * fit, 0, 1.1);

    // Queasy guests give the spinny ones a wide berth.
    if (g.needs.nausea > 0.45) desire *= clamp(1 - (nausea / 10) * g.needs.nausea * 1.4, 0.05, 1);

    // Novelty: riding the same thing twice in a row is worth much less.
    const seen = g.ridden.lastIndexOf(e.id);
    if (seen >= 0) {
      const recency = g.ridden.length - seen; // 1 = most recent
      desire *= clamp(0.12 + 0.14 * recency, 0.12, 1);
    }

    const budget = willingToPay(g, 3);
    const priceMood = clamp(1 - price / Math.max(1, budget), -1.2, 0.6);

    const queueLen = e.queue ? e.queue.length : 0;
    const queuePenalty = (queueLen / Math.max(4, def.capacity)) * 0.85;

    const brokenPenalty = e.reliability !== undefined && e.reliability < 0.35 ? 0.4 : 0;

    return (
      2.5 * desire +
      0.45 * priceMood +
      0.35 * e.stats.popularity -
      queuePenalty -
      brokenPenalty -
      distCost
    );
  }

  private scoreShop(
    g: Guest,
    e: PlacedEntity,
    def: ShopDef,
    distCost: number,
    lastShop: number,
  ): number {
    const n = g.needs;
    let want = 0;
    let weight = 2.9;
    let threshold = 0.48;
    switch (def.good) {
      case 'food':
        want = 1 - n.hunger;
        break;
      case 'drink':
        want = 1 - n.thirst;
        break;
      case 'restroom':
        want = 1 - n.bathroom;
        weight = 3.8;
        threshold = 0.42;
        break;
      case 'firstaid':
        want = n.nausea;
        weight = 2.4;
        threshold = 0.6;
        break;
      case 'souvenir':
        // Impulse buy: only when they are already having a good time.
        want = clamp01((n.happiness - 0.4) * 1.5) * 0.9;
        weight = 1.7;
        threshold = 0.25;
        break;
      case 'info':
        want = 0.12;
        weight = 0.6;
        threshold = 0.1;
        break;
      default:
        want = 0;
        break;
    }
    if (want < threshold) return -Infinity;

    const price = Math.max(0, e.price);
    if (price > g.cash) return -Infinity;
    const budget = willingToPay(g, def.good === 'souvenir' ? 3 : 2);
    const priceMood = clamp(1 - price / Math.max(1, budget), -1.4, 0.6);

    const repeat = e.id === lastShop ? 0.5 : 0;

    return weight * want * (0.5 + 0.5 * def.satisfies) + 0.5 * priceMood - repeat - distCost;
  }

  private beginLeaving(g: Guest, rt: GuestRuntime, here: number): void {
    const et = state.entranceTile;
    const gate = et.z * GRID_W + et.x;
    const path = isPathWalkable(et.x, et.z) ? this.pathTo(g, rt, here, gate) : null;
    if (!path) {
      // No route home: wander and try again shortly rather than freeze.
      this.beginWander(g, rt, here);
      rt.decideTimer = 2;
      return;
    }
    g.goal = { kind: 'leave' };
    rt.arrived = false;
    rt.destTile = gate;
    rt.commitTimer = 9999; // once they head for the gate, they mean it
    this.say(g, 'leaving', 6);
  }

  private beginWander(g: Guest, rt: GuestRuntime, here: number): void {
    g.goal = { kind: 'wander' };
    rt.arrived = false;
    rt.commitTimer = 0;
    const target = randomReachableTile(this.rng, here, 5);
    if (target < 0) {
      g.path.length = 0;
      g.pathIndex = 0;
      rt.destTile = -1;
      return;
    }
    const path = this.pathTo(g, rt, here, target);
    if (!path) {
      rt.pathFails += 1;
      if (rt.pathFails > 6) {
        this.say(g, 'lost', 6);
        rt.pathFails = 0;
      }
    }
  }

  /** Run a query and install the result on the guest. Returns null on failure. */
  private pathTo(g: Guest, rt: GuestRuntime, here: number, dest: number): number[] | null {
    if (here < 0 || dest < 0) return null;
    const path = findPath(
      here % GRID_W,
      (here / GRID_W) | 0,
      dest % GRID_W,
      (dest / GRID_W) | 0,
    );
    if (!path) return null;
    g.path = path;
    g.pathIndex = path.length > 1 ? 1 : 0;
    rt.destTile = dest;
    rt.pathFails = 0;
    rt.stuckTimer = 0;
    rt.arrived = false;
    return path;
  }

  private despawn(g: Guest, happy: boolean): void {
    const goal = g.goal;
    if (goal.kind === 'queue') {
      const e = state.entities.get(goal.entityId);
      if (e?.queue) {
        const i = e.queue.indexOf(g.id);
        if (i >= 0) e.queue.splice(i, 1);
      }
    }
    state.guests.delete(g.id);
    if (state.selection.guestId === g.id) state.selection.guestId = -1;
    bus.emit('guest:left', { guestId: g.id, happy });
  }

  // -------------------------------------------------------------------------
  // Movement
  // -------------------------------------------------------------------------

  /**
   * Steer toward (tx,tz) with neighbour separation, integrate, and keep the
   * guest on the walkway. `hold` means "no destination" — they drift to a stop
   * but still push out of anyone standing on top of them.
   */
  private integrate(
    g: Guest,
    rt: GuestRuntime,
    index: number,
    dt: number,
    tx: number,
    tz: number,
    hold: boolean,
  ): void {
    const px = g.pos.x;
    const pz = g.pos.z;

    let dvx = 0;
    let dvz = 0;
    if (!hold) {
      const dx = tx - px;
      const dz = tz - pz;
      const len = Math.hypot(dx, dz);
      if (len > 0.0001) {
        // Ease off in the last metre so they settle instead of oscillating.
        const throttle = len < 1.2 ? Math.max(0.25, len / 1.2) : 1;
        const sp = g.speed * throttle;
        dvx = (dx / len) * sp;
        dvz = (dz / len) * sp;
      }
    }

    // --- separation from neighbours (3x3 tile buckets) ---------------------
    let sepX = 0;
    let sepZ = 0;
    const t = idxTile[index];
    if (t >= 0) {
      const bx = t % GRID_W;
      const bz = (t / GRID_W) | 0;
      let checks = 0;
      for (let oz = -1; oz <= 1 && checks < 14; oz++) {
        const nz = bz + oz;
        if (nz < 0 || nz >= GRID_H) continue;
        for (let ox = -1; ox <= 1 && checks < 14; ox++) {
          const nx = bx + ox;
          if (nx < 0 || nx >= GRID_W) continue;
          let j = bucketHead[nz * GRID_W + nx];
          while (j >= 0 && checks < 14) {
            if (j !== index) {
              const ddx = px - idxX[j];
              const ddz = pz - idxZ[j];
              const d2 = ddx * ddx + ddz * ddz;
              if (d2 < SEPARATION_RADIUS * SEPARATION_RADIUS && d2 > 1e-6) {
                const d = Math.sqrt(d2);
                const push = (SEPARATION_RADIUS - d) / SEPARATION_RADIUS;
                sepX += (ddx / d) * push;
                sepZ += (ddz / d) * push;
                checks += 1;
              }
            }
            j = bucketNext[j];
          }
        }
      }
    }
    dvx += sepX * SEPARATION_FORCE;
    dvz += sepZ * SEPARATION_FORCE;

    // Clamp the combined desire so a crush cannot fling anybody.
    const dlen = Math.hypot(dvx, dvz);
    const maxSpeed = g.speed * 1.35;
    if (dlen > maxSpeed) {
      dvx = (dvx / dlen) * maxSpeed;
      dvz = (dvz / dlen) * maxSpeed;
    }

    const k = 1 - Math.exp(-STEER_RESPONSE * dt);
    rt.vx += (dvx - rt.vx) * k;
    rt.vz += (dvz - rt.vz) * k;

    let nx = px + rt.vx * dt;
    let nz = pz + rt.vz * dt;

    // Stay on the walkway. If a step would leave it, slide along whichever
    // axis is still legal rather than stopping dead in a doorway.
    if (!this.walkableAt(nx, nz)) {
      if (this.walkableAt(nx, pz)) {
        nz = pz;
        rt.vz *= 0.2;
      } else if (this.walkableAt(px, nz)) {
        nx = px;
        rt.vx *= 0.2;
      } else {
        nx = px;
        nz = pz;
        rt.vx *= 0.3;
        rt.vz *= 0.3;
      }
    }

    g.pos.x = nx;
    g.pos.z = nz;
    g.pos.y = groundAt(nx, nz);

    const speed2 = rt.vx * rt.vx + rt.vz * rt.vz;
    if (speed2 > 0.04) {
      const want = Math.atan2(rt.vx, rt.vz);
      let diff = want - g.heading;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      g.heading += diff * (1 - Math.exp(-9 * dt));
    }

    if (!g.inPark && g.age > 3) g.inPark = true;

    // --- stuck detection ----------------------------------------------------
    const moved = Math.hypot(nx - rt.lastX, nz - rt.lastZ);
    if (!hold && moved < g.speed * dt * 0.25) {
      rt.stuckTimer += dt;
      if (rt.stuckTimer > 3.5) {
        rt.stuckTimer = 0;
        const here = tileOfWorld(nx, nz);
        if (rt.destTile >= 0 && here >= 0) {
          if (!this.pathTo(g, rt, here, rt.destTile)) {
            this.idle(g, rt);
          }
        } else {
          rt.decideTimer = 0;
        }
      }
    } else {
      rt.stuckTimer = 0;
    }
    rt.lastX = nx;
    rt.lastZ = nz;
  }

  private walkableAt(wx: number, wz: number): boolean {
    const x = Math.floor(wx / TILE_SIZE + GRID_W / 2);
    const z = Math.floor(wz / TILE_SIZE + GRID_H / 2);
    return isPathWalkable(x, z);
  }
}
