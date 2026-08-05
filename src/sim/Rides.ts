/**
 * Rides — the operating logic behind every placed attraction.
 *
 * One ride is a small, very legible state machine:
 *
 *   construction ──▶ testing ──▶ operating ──▶ (closed by the player)
 *                                    │
 *                                    └──▶ broken ──(mechanic)──▶ operating
 *
 * and while it is `operating` it runs a cycle:
 *
 *   idle ──queue─▶ loading ──dispatch─▶ running ──▶ unloading ──▶ idle
 *
 * `entity.cycleTimer` is always "seconds remaining in the current phase", which
 * is exactly what `EntityRenderer` reads to drive the ride animators, so the
 * machinery on screen is a direct read-out of the simulation rather than a
 * decorative loop running next to it.
 *
 * Ownership boundaries worth knowing before you edit this file:
 *
 *  - **Wallets belong to the guest system.** `GuestSystem.board()` takes the
 *    ticket price out of the guest, books `entity.stats.revenue` and emits the
 *    `economy:transaction` that the economy system posts to the ledger, and
 *    `GuestSystem.finishRide()` books `stats.totalRiders` and the satisfaction
 *    half of `stats.popularity`. Charging here as well would bill every guest
 *    twice and double every revenue graph in the game, so this system owns the
 *    *machine* — queue → riders → exit, ratings, reliability — and lets the
 *    guest own the transaction. What is added here is the demand-side half of
 *    popularity (load factor, breakdowns, going stale) that no guest can see.
 *  - **Repairs belong to the staff system.** A breakdown parks a countdown in
 *    `entity.breakdownTimer`; a mechanic who reaches the ride shortens it (or
 *    drops it to zero). This system only counts it down and reopens, so a park
 *    with no mechanics still limps along instead of dead-locking.
 *
 * Nobody is ever hurt: a breakdown mid-cycle evacuates its riders to the exit
 * and files a cheerful apology.
 */
import { bus, toast } from '@/core/events';
import { Rng } from '@/core/rng';
import { state } from '@/core/store';
import type { GameContext, System } from '@/core/system';
import {
  GRID_H,
  GRID_W,
  isRide,
  type PlacedEntity,
  type RideDef,
} from '@/core/types';

import { getDef } from '@/build/Catalog';

// ---------------------------------------------------------------------------
// Tuning — every duration is in *in-game* seconds
// ---------------------------------------------------------------------------

/** Build time = this + cost-derived slice, clamped. Placement should feel real
 *  but never make the player sit and wait. */
const BUILD_BASE = 4;
const BUILD_PER_CREDIT = 1 / 7000;
const BUILD_MIN = 4;
const BUILD_MAX = 15;

/** The empty shakedown run between construction and opening. */
const TEST_MIN = 5;
const TEST_MAX = 11;

/** Once dispatched full, a ride waits at most this long before leaving. */
const FULL_DISPATCH_GRACE = 1.4;
/** Unloading is brisker than loading — everyone wants out. */
const UNLOAD_FRACTION = 0.55;

/**
 * Reliability lost per cycle at zero intensity, plus the intensity slope.
 * Tuned so a gentle ride is good for a couple of park weeks while a heavily
 * used thrill machine wants a mechanic within two or three days — that is the
 * whole reason the staff roster exists.
 */
const WEAR_PER_CYCLE = 0.0072;
const WEAR_INTENSITY = 0.0011;
/** Reliability lost per in-game second of age (a ride rots even when idle). */
const WEAR_PER_SECOND = 0.0000075;
/**
 * Breakdown chance per dispatch, as a curve on how worn the ride is:
 * ~2% at 0.7 reliability, ~9% at 0.4, ~20% at 0.1. Rides above the floor are
 * simply safe, so a freshly built attraction never embarrasses the player.
 */
const FAILURE_CAP = 0.25;
const FAILURE_CURVE = 1.6;
const FAILURE_FLOOR_RELIABILITY = 0.86;

/** How long the ride sits broken if no mechanic ever turns up. */
const REPAIR_UNATTENDED = [95, 190] as const;

/** Ratings are recomputed on this cadence, jittered per ride. */
const RATING_INTERVAL = 13;
/** Tiles beyond the footprint that count toward the scenery bonus. */
const BEAUTY_RADIUS = 3;

// ---------------------------------------------------------------------------
// Per-ride runtime
//
// `PlacedEntity` is a frozen contract and already carries everything another
// system needs to read (phase, cycleTimer, ratings, reliability). Bookkeeping
// that is nobody else's business lives here, keyed by entity id, and is rebuilt
// lazily — so a save/load that reconstructs bare entities simply gets fresh
// bookkeeping rather than a crash.
// ---------------------------------------------------------------------------

interface RideRuntime {
  /** Seconds left of the construction countdown. */
  buildTimer: number;
  /** Seconds left of the empty test cycle that follows construction. */
  testTimer: number;
  /** Countdown to the next (lazy) ratings recompute. */
  ratingTimer: number;
  /** Fractional guests boarded this load phase. */
  boardAccum: number;
  /** Seconds into the running phase at which this cycle will fail, or -1. */
  failAt: number;
  /** Smoothed estimate of how long a guest joining the line would wait. */
  waitEma: number;
  /** Smoothed 0..1 fill rate of recent dispatches. */
  loadEma: number;
  /** Seconds since the last dispatch — drives "nobody wants this any more". */
  sinceDispatch: number;
  /** Lifetime cycles run, for the info panel and for wear. */
  cycles: number;
  /** In-game seconds this ride has existed. */
  age: number;
}

const runtimes = new Map<number, RideRuntime>();

function runtimeOf(id: number): RideRuntime {
  let rt = runtimes.get(id);
  if (!rt) {
    rt = {
      buildTimer: 0,
      testTimer: 0,
      ratingTimer: 0,
      boardAccum: 0,
      failAt: -1,
      waitEma: 0,
      loadEma: 0,
      sinceDispatch: 0,
      cycles: 0,
      age: 0,
    };
    runtimes.set(id, rt);
  }
  return rt;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Exponential smoothing that is stable at any dt. */
function approach(current: number, target: number, dt: number, halfLife: number): number {
  const k = 1 - Math.exp(-dt / Math.max(0.0001, halfLife));
  return current + (target - current) * k;
}

function rideDefOf(e: PlacedEntity): RideDef | undefined {
  if (e.category !== 'ride') return undefined;
  const def = getDef(e.defId);
  return def && isRide(def) ? def : undefined;
}

/** Seconds for one complete load → ride → unload cycle. */
function cycleSeconds(def: RideDef): number {
  return def.loadDuration * (1 + UNLOAD_FRACTION) + def.rideDuration;
}

/** Footprint rect in tiles, after rotation. */
function footprintOf(e: PlacedEntity, def: RideDef): { x0: number; z0: number; w: number; h: number } {
  const swap = e.rotation % 2 === 1;
  return {
    x0: e.origin.x,
    z0: e.origin.z,
    w: swap ? def.footprint.h : def.footprint.w,
    h: swap ? def.footprint.w : def.footprint.h,
  };
}

/**
 * Average scenery beauty over the footprint plus a ring around it. Sampled on
 * the ratings cadence (~13 s per ride, staggered), never per tick — at 3 tiles
 * of margin the worst case is a 13×12 box for the biggest ride in the catalog.
 */
function beautyAround(e: PlacedEntity, def: RideDef): number {
  const f = footprintOf(e, def);
  const x0 = Math.max(0, f.x0 - BEAUTY_RADIUS);
  const z0 = Math.max(0, f.z0 - BEAUTY_RADIUS);
  const x1 = Math.min(GRID_W - 1, f.x0 + f.w - 1 + BEAUTY_RADIUS);
  const z1 = Math.min(GRID_H - 1, f.z0 + f.h - 1 + BEAUTY_RADIUS);
  if (x1 < x0 || z1 < z0) return 0;

  let sum = 0;
  let n = 0;
  for (let z = z0; z <= z1; z++) {
    const row = z * GRID_W;
    for (let x = x0; x <= x1; x++) {
      sum += state.beauty[row + x];
      n += 1;
    }
  }
  return n > 0 ? sum / n : 0;
}

// ---------------------------------------------------------------------------
// Public helpers for the rest of the sim / UI
// ---------------------------------------------------------------------------

/**
 * How much a guest with this thrill appetite would enjoy the ride, ~0..1.2.
 *
 * This is the single source of truth for "is that ride worth walking to" so
 * the guest brain, the info panel and the objective tracker all agree. It
 * deliberately knows nothing about wallets or walking distance — those are the
 * caller's business.
 */
export function rideValueFor(entityId: number, thrillTolerance: number): number {
  const e = state.entities.get(entityId);
  if (!e) return 0;
  const def = rideDefOf(e);
  if (!def) return 0;
  if (e.status !== 'operating' && e.status !== 'testing') return 0;

  const r = e.ratings;
  const excitement = r ? r.excitement : def.excitement;
  const intensity = r ? r.intensity : def.intensity;

  // How close the ride's intensity sits to what this guest actually wants.
  // Overshooting (too intense) hurts more than undershooting (too tame).
  const delta = intensity / 10 - clamp01(thrillTolerance);
  const fit = 1 - (delta > 0 ? delta * 1.15 : -delta * 0.85);

  let value = (excitement / 10) * clamp(0.3 + 0.7 * fit, 0, 1.1);

  // Reputation and reliability both colour the pitch.
  value *= 0.78 + 0.32 * clamp01(e.stats.popularity);
  if (e.reliability !== undefined && e.reliability < 0.4) value *= 0.82;

  // A wall of people is the most visible deterrent there is.
  const queueLen = e.queue ? e.queue.length : 0;
  value -= (queueLen / Math.max(4, def.capacity)) * 0.28;

  return value > 0 ? value : 0;
}

/** Smoothed estimate, in in-game seconds, of the wait for a guest joining now. */
export function rideWaitSeconds(entityId: number): number {
  const rt = runtimes.get(entityId);
  return rt ? rt.waitEma : 0;
}

/** Lifetime cycles completed — surfaced by the ride info panel. */
export function rideCycles(entityId: number): number {
  const rt = runtimes.get(entityId);
  return rt ? rt.cycles : 0;
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export class RideSystem implements System {
  readonly name = 'rides';

  private rng = new Rng(0x51de5);
  private unsub: Array<() => void> = [];

  init(_ctx: GameContext): void {
    this.rng = new Rng(0x51de5);
    runtimes.clear();

    this.unsub.push(
      bus.on('build:placed', ({ entityId }) => {
        const e = state.entities.get(entityId);
        if (!e) return;
        const def = rideDefOf(e);
        if (!def) return;
        this.adopt(e, def, true);
      }),
    );
    this.unsub.push(bus.on('build:removed', ({ entityId }) => runtimes.delete(entityId)));
    this.unsub.push(
      bus.on('state:reloaded', () => {
        runtimes.clear();
        for (const e of state.entities.values()) {
          const def = rideDefOf(e);
          if (def) this.adopt(e, def, false);
        }
      }),
    );

    // Anything already standing when we boot (a seeded park, a loaded save).
    for (const e of state.entities.values()) {
      const def = rideDefOf(e);
      if (def) this.adopt(e, def, false);
    }
  }

  tick(dt: number, _ctx: GameContext): void {
    for (const e of state.entities.values()) {
      if (e.category !== 'ride') continue;
      const def = rideDefOf(e);
      if (!def) continue;

      const rt = runtimes.get(e.id) ?? this.adopt(e, def, false);
      rt.age += dt;
      rt.sinceDispatch += dt;

      this.updateRatings(e, def, rt, dt);
      this.updatePopularity(e, rt, dt);

      switch (e.status) {
        case 'construction':
          this.stepConstruction(e, def, rt, dt);
          break;
        case 'testing':
          this.stepTesting(e, def, rt, dt);
          break;
        case 'broken':
          this.stepBroken(e, def, rt, dt);
          break;
        case 'closed':
          this.stepClosed(e, def, dt);
          break;
        case 'operating':
          this.stepOperating(e, def, rt, dt);
          break;
        default:
          break;
      }

      // Wear happens whether or not anyone is riding: vacuum, dust, cold.
      if (e.status !== 'construction' && e.reliability !== undefined) {
        e.reliability = clamp01(e.reliability - WEAR_PER_SECOND * dt);
      }
    }
  }

  dispose(): void {
    for (const off of this.unsub) off();
    this.unsub.length = 0;
    runtimes.clear();
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Give a ride its runtime fields. `fresh` marks a placement the player just
   * made, which is the only case that gets a construction countdown — a park
   * seeded before the first tick (demo park, loaded save) opens immediately so
   * the world is alive the moment it is looked at.
   */
  private adopt(e: PlacedEntity, def: RideDef, fresh: boolean): RideRuntime {
    const rt = runtimeOf(e.id);

    if (e.queue === undefined) e.queue = [];
    if (e.riders === undefined) e.riders = [];
    if (e.phase === undefined) e.phase = 'idle';
    if (e.cycleTimer === undefined) e.cycleTimer = 0;
    if (e.reliability === undefined) e.reliability = this.rng.range(0.92, 1);
    if (!Number.isFinite(e.price)) e.price = def.defaultPrice;

    rt.ratingTimer = this.rng.range(0, RATING_INTERVAL);
    rt.waitEma = 0;
    rt.loadEma = 0;
    this.recomputeRatings(e, def, rt);

    const brandNew = fresh && state.clock.elapsed > 0.5;
    if (brandNew) {
      rt.buildTimer = clamp(
        BUILD_BASE + def.cost * BUILD_PER_CREDIT,
        BUILD_MIN,
        BUILD_MAX,
      );
      this.setStatus(e, 'construction');
      e.phase = 'idle';
      e.cycleTimer = 0;
      toast(`${def.name} — construction started`, 'info', e.world);
    } else if (e.status === 'construction' || e.status === 'testing') {
      // Adopted mid-build (a save written during construction, say): finish it.
      rt.buildTimer = 0;
      rt.testTimer = 0;
      this.setStatus(e, 'operating');
      e.phase = 'idle';
      e.cycleTimer = 0;
    }

    return rt;
  }

  private setStatus(e: PlacedEntity, status: PlacedEntity['status']): void {
    if (e.status === status) return;
    e.status = status;
    bus.emit('ride:status', { entityId: e.id, status });
  }

  private stepConstruction(e: PlacedEntity, def: RideDef, rt: RideRuntime, dt: number): void {
    rt.buildTimer -= dt;
    if (rt.buildTimer > 0) return;
    rt.buildTimer = 0;
    // Every ride gets an empty shakedown run before a guest is allowed near
    // it — it also gives the player something to watch the moment it is built.
    // Kept short: placement to first rider should be a beat, not a wait.
    rt.testTimer = clamp(def.rideDuration * 0.4, TEST_MIN, TEST_MAX);
    this.setStatus(e, 'testing');
    e.phase = 'running';
    e.cycleTimer = def.rideDuration;
    this.releaseRiders(e);
  }

  private stepTesting(e: PlacedEntity, def: RideDef, rt: RideRuntime, dt: number): void {
    rt.testTimer -= dt;
    e.cycleTimer = Math.max(0, (e.cycleTimer ?? 0) - dt);
    if (e.cycleTimer <= 0) {
      // Loop the test cycle rather than dropping to idle mid-shakedown.
      e.phase = 'running';
      e.cycleTimer = def.rideDuration;
    }
    if (rt.testTimer > 0) return;

    e.phase = 'idle';
    e.cycleTimer = 0;
    e.reliability = this.rng.range(0.94, 1);
    this.setStatus(e, 'operating');
    toast(`${def.name} is open!`, 'good', e.world);
  }

  private stepBroken(e: PlacedEntity, def: RideDef, rt: RideRuntime, dt: number): void {
    // The staff system shortens this when a mechanic arrives; counting it down
    // here means a park with no mechanics recovers slowly instead of never.
    const left = (e.breakdownTimer ?? 0) - dt;
    e.breakdownTimer = left > 0 ? left : 0;
    if (left > 0) return;

    e.breakdownTimer = 0;
    e.reliability = this.rng.range(0.84, 0.98);
    e.phase = 'idle';
    e.cycleTimer = 0;
    rt.failAt = -1;
    this.setStatus(e, 'operating');
    toast(`${def.name} is running again`, 'good', e.world);
  }

  /** A closed ride finishes whatever is in flight, then parks itself. */
  private stepClosed(e: PlacedEntity, def: RideDef, dt: number): void {
    const riders = e.riders;
    if (riders && riders.length > 0) {
      // Anyone still boarding simply steps back off; anyone already out on the
      // track finishes their circuit properly.
      if (e.phase === 'loading' || e.phase === 'idle') {
        this.releaseRiders(e);
        e.phase = 'idle';
        e.cycleTimer = 0;
        return;
      }
      e.cycleTimer = Math.max(0, (e.cycleTimer ?? 0) - dt);
      if (e.cycleTimer <= 0) {
        if (e.phase === 'running') {
          e.phase = 'unloading';
          e.cycleTimer = def.loadDuration * UNLOAD_FRACTION;
        } else {
          this.releaseRiders(e);
          e.phase = 'idle';
          e.cycleTimer = 0;
        }
      }
      return;
    }
    e.phase = 'idle';
    e.cycleTimer = 0;
    // Whoever is still in the line is told to move along by the guest system,
    // which watches `status`; we just stop pulling from it.
  }

  // -------------------------------------------------------------------------
  // The operating cycle
  // -------------------------------------------------------------------------

  private stepOperating(e: PlacedEntity, def: RideDef, rt: RideRuntime, dt: number): void {
    const queue = e.queue ?? (e.queue = []);
    const riders = e.riders ?? (e.riders = []);
    const phase = e.phase ?? 'idle';
    let timer = e.cycleTimer ?? 0;

    switch (phase) {
      case 'idle': {
        // Belt and braces: nobody is ever left strapped into a parked ride,
        // however odd the route that got us back to idle.
        if (riders.length > 0) this.releaseRiders(e);
        if (queue.length === 0) {
          e.cycleTimer = 0;
          return;
        }
        e.phase = 'loading';
        e.cycleTimer = def.loadDuration;
        rt.boardAccum = 0;
        return;
      }

      case 'loading': {
        this.boardGuests(e, def, rt, dt);
        timer -= dt;
        // Full train, empty station: go early rather than idle with the doors
        // open while a line watches.
        if (riders.length >= def.capacity && timer > FULL_DISPATCH_GRACE) {
          timer = FULL_DISPATCH_GRACE;
        }
        if (timer > 0) {
          e.cycleTimer = timer;
          return;
        }
        if (riders.length === 0) {
          // Everyone in the line balked while the doors were open.
          e.phase = 'idle';
          e.cycleTimer = 0;
          return;
        }
        this.dispatch(e, def, rt);
        return;
      }

      case 'running': {
        timer -= dt;
        if (rt.failAt >= 0 && def.rideDuration - timer >= rt.failAt) {
          this.breakDown(e, def, rt);
          return;
        }
        if (timer > 0) {
          e.cycleTimer = timer;
          return;
        }
        e.phase = 'unloading';
        e.cycleTimer = def.loadDuration * UNLOAD_FRACTION;
        return;
      }

      case 'unloading': {
        timer -= dt;
        if (timer > 0) {
          e.cycleTimer = timer;
          return;
        }
        this.releaseRiders(e);
        rt.cycles += 1;
        e.phase = 'idle';
        e.cycleTimer = 0;
        return;
      }

      default: {
        e.phase = 'idle';
        e.cycleTimer = 0;
        return;
      }
    }
  }

  /**
   * Trickle guests from the line into the vehicles across the load phase, so a
   * queue visibly drains instead of teleporting away in one frame. Boarding is
   * the hand-off: the guest system sees its id appear in `riders`, takes the
   * fare and tucks the guest into the ride envelope on the same tick.
   */
  private boardGuests(e: PlacedEntity, def: RideDef, rt: RideRuntime, dt: number): void {
    const queue = e.queue!;
    const riders = e.riders!;
    if (queue.length === 0 || riders.length >= def.capacity) return;

    const rate = def.capacity / Math.max(1, def.loadDuration * 0.85);
    rt.boardAccum += rate * dt;
    let slots = Math.floor(rt.boardAccum);
    if (slots <= 0) return;
    rt.boardAccum -= slots;

    while (slots > 0 && queue.length > 0 && riders.length < def.capacity) {
      const id = queue.shift()!;
      slots -= 1;
      // Guests who left the park (or the queue) while shuffling forward.
      if (!state.guests.has(id)) continue;
      riders.push(id);
    }
  }

  private dispatch(e: PlacedEntity, def: RideDef, rt: RideRuntime): void {
    const riders = e.riders!;
    e.phase = 'running';
    e.cycleTimer = def.rideDuration;
    rt.sinceDispatch = 0;

    const load = clamp01(riders.length / Math.max(1, def.capacity));
    rt.loadEma = rt.loadEma * 0.82 + load * 0.18;

    // Wear scales with how violent the ride is and how loaded it was.
    const wear = (WEAR_PER_CYCLE + def.intensity * WEAR_INTENSITY) * (0.6 + 0.7 * load);
    e.reliability = clamp01((e.reliability ?? 1) - wear);

    // Roll for this cycle's fate now, and if it is unlucky pick a moment part
    // way round for the ride to sigh and stop.
    rt.failAt = -1;
    const rel = e.reliability;
    if (rel < FAILURE_FLOOR_RELIABILITY) {
      const worn = (FAILURE_FLOOR_RELIABILITY - rel) / FAILURE_FLOOR_RELIABILITY;
      const p = FAILURE_CAP * Math.pow(worn, FAILURE_CURVE);
      if (this.rng.bool(p)) rt.failAt = def.rideDuration * this.rng.range(0.18, 0.82);
    }

    bus.emit('ride:dispatch', { entityId: e.id, riders: riders.length });
  }

  /**
   * Hand the riders back. Clearing `riders` is the signal the guest system
   * waits for: it steps each of them out at the ride's exit tile, applies the
   * ride's ratings to their mood and books the visit.
   */
  private releaseRiders(e: PlacedEntity): void {
    const riders = e.riders;
    if (!riders || riders.length === 0) return;
    riders.length = 0;
  }

  private breakDown(e: PlacedEntity, def: RideDef, rt: RideRuntime): void {
    // Riders first, always. The vehicle coasts to the station and everyone
    // steps off — this park does not hurt anybody.
    this.releaseRiders(e);

    e.phase = 'idle';
    e.cycleTimer = 0;
    rt.failAt = -1;
    e.breakdownTimer = this.rng.range(REPAIR_UNATTENDED[0], REPAIR_UNATTENDED[1]);
    e.stats.popularity = clamp01(e.stats.popularity * 0.88);
    this.setStatus(e, 'broken');
    toast(`${def.name} has stopped — everyone is safely off`, 'warn', e.world);
  }

  // -------------------------------------------------------------------------
  // Ratings + popularity
  // -------------------------------------------------------------------------

  private updateRatings(e: PlacedEntity, def: RideDef, rt: RideRuntime, dt: number): void {
    // Estimated wait for someone joining the back of the line right now.
    const queueLen = e.queue ? e.queue.length : 0;
    const wait = (queueLen / Math.max(1, def.capacity)) * cycleSeconds(def);
    rt.waitEma = approach(rt.waitEma, wait, dt, 20);

    rt.ratingTimer -= dt;
    if (rt.ratingTimer > 0) return;
    rt.ratingTimer = RATING_INTERVAL + this.rng.range(0, 5);
    this.recomputeRatings(e, def, rt);
  }

  /**
   * Ratings are the def's design numbers seen through the ride's surroundings
   * and its operation: a beautifully dressed ride with a short line reads far
   * better than the same machine standing alone on bare regolith behind an
   * hour of queue.
   */
  private recomputeRatings(e: PlacedEntity, def: RideDef, rt: RideRuntime): void {
    const beauty = clamp01(beautyAround(e, def));

    // Scenery is worth up to about a third of a rating point per point of base
    // excitement — enough that dressing a midway is visibly worth the credits.
    const sceneryGain = 1 + 0.34 * beauty;
    // Queue fatigue: half an hour of shuffling takes the shine off anything.
    const waitPenalty = clamp(rt.waitEma / 210, 0, 1) * 1.15;
    // Rides go stale over months, but never below a respectable floor.
    const novelty = clamp(1 - rt.age / 26_000, 0.84, 1);
    // A worn machine rattles: slightly less exciting, slightly more sickening.
    const wear = 1 - clamp01(1 - (e.reliability ?? 1)) * 0.12;

    const excitement = clamp(def.excitement * sceneryGain * novelty * wear - waitPenalty, 0.4, 10);
    const intensity = clamp(def.intensity * (1 + 0.04 * (1 - wear) * 10), 0, 10);
    const nausea = clamp(def.nausea * (1 - 0.08 * beauty) + (1 - wear) * 1.4, 0, 10);

    if (e.ratings) {
      e.ratings.excitement = excitement;
      e.ratings.intensity = intensity;
      e.ratings.nausea = nausea;
    } else {
      e.ratings = { excitement, intensity, nausea };
    }
  }

  /**
   * The demand half of popularity. The guest system already folds each rider's
   * satisfaction in as they step off; what it cannot see is a ride nobody is
   * choosing at all, so that is measured here: sustained full trains raise the
   * ceiling, an empty station for minutes on end lets it sag, and being shut
   * or broken drags it down faster.
   */
  private updatePopularity(e: PlacedEntity, rt: RideRuntime, dt: number): void {
    const s = e.stats;
    let target: number;
    let halfLife: number;

    if (e.status === 'broken') {
      target = 0.12;
      halfLife = 240;
    } else if (e.status === 'closed' || e.status === 'construction') {
      target = 0.2;
      halfLife = 420;
    } else if (rt.sinceDispatch > 90) {
      // Nothing has left the station in a minute and a half.
      target = 0.18;
      halfLife = 300;
    } else {
      target = clamp01(0.25 + 0.7 * rt.loadEma);
      halfLife = 150;
    }

    s.popularity = clamp01(approach(s.popularity, target, dt, halfLife));
  }
}
