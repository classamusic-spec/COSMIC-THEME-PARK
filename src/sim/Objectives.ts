/**
 * Objectives — the Luna Prime campaign, and the friendly first-hour tutorial.
 *
 * Two chains share one list:
 *
 *  - **Tutorial.** Five short steps, revealed strictly one at a time and gated
 *    on the player actually doing the thing: lay a path, place a ride, open a
 *    shop, hire a janitor, welcome a crowd. Nothing advances on a timer, so a
 *    seven-year-old who wanders off to look at the gas giant for ten minutes
 *    comes back to exactly the step they left.
 *  - **Campaign.** A long ladder of real targets — guest counts, park rating,
 *    ride variety, a ₡50,000 month, a spotless week — revealed a few at a time
 *    so the list is a horizon rather than a wall.
 *
 * The one design rule that overrides everything else: **there is no failure
 * state.** Objectives have no time limit, never expire, never go red, and a
 * broken streak silently starts counting again. The worst thing that can
 * happen is that a bar stops moving.
 *
 * Progress is measured once per in-game hour from a single snapshot of the
 * world, which keeps every objective cheap and keeps them all consistent with
 * each other.
 */
import { DAY_SECONDS } from '@/core/clock';
import { bus, toast } from '@/core/events';
import { state } from '@/core/store';
import type { GameContext, System } from '@/core/system';
import { isRide, isScenery, isShop, type Objective, type RideClass } from '@/core/types';

import { getDef, STARTER_UNLOCKS } from '@/build/Catalog';
import { bestMonthGross, monthGross, parkValue } from '@/sim/Economy';

const HOUR_SECONDS = DAY_SECONDS / 24;

/** How many unfinished campaign objectives are on screen at once. */
const CAMPAIGN_WINDOW = 3;

/** Hours of unbroken smiles that count as "a whole day". */
const HAPPY_DAY_HOURS = 16;
/** Days of a spotless promenade that count as "a week". */
const TIDY_WEEK_DAYS = 5;

// ---------------------------------------------------------------------------
// World snapshot
// ---------------------------------------------------------------------------

/** Everything the objectives measure, gathered once per hour. */
export interface ParkSnapshot {
  pathTiles: number;
  rides: number;
  rideClasses: number;
  coasters: number;
  shops: number;
  facilities: number;
  scenery: number;
  staff: number;
  janitors: number;
  mechanics: number;
  entertainers: number;
  guestCount: number;
  guestsEver: number;
  rating: number;
  avgHappiness: number;
  bestMonth: number;
  researched: number;
  awards: number;
  parkValue: number;
  happyHours: number;
  tidyHours: number;
}

function snapshot(happyHours: number, tidyHours: number): ParkSnapshot {
  const s = state;

  let pathTiles = 0;
  for (let i = 0; i < s.pathMask.length; i++) if (s.pathMask[i] !== 0) pathTiles += 1;

  let rides = 0;
  let coasters = 0;
  let shops = 0;
  let facilities = 0;
  let scenery = 0;
  const classes = new Set<RideClass>();

  for (const e of s.entities.values()) {
    const def = getDef(e.defId);
    if (!def) continue;
    if (isRide(def)) {
      rides += 1;
      classes.add(def.rideClass);
      if (def.rideClass === 'coaster' && (e.status === 'operating' || e.status === 'testing')) {
        coasters += 1;
      }
    } else if (isShop(def)) {
      if (def.category === 'facility') facilities += 1;
      else shops += 1;
    } else if (isScenery(def)) {
      scenery += 1;
    }
  }

  let janitors = 0;
  let mechanics = 0;
  let entertainers = 0;
  for (const st of s.staff.values()) {
    if (st.role === 'janitor') janitors += 1;
    else if (st.role === 'mechanic') mechanics += 1;
    else if (st.role === 'entertainer') entertainers += 1;
  }

  return {
    pathTiles,
    rides,
    rideClasses: classes.size,
    coasters,
    shops,
    facilities,
    scenery,
    staff: s.staff.size,
    janitors,
    mechanics,
    entertainers,
    guestCount: s.park.guestCount,
    guestsEver: s.park.guestsEver,
    rating: s.park.rating,
    avgHappiness: s.park.avgHappiness,
    bestMonth: Math.max(bestMonthGross(), monthGross(s.economy.current)),
    researched: Math.max(0, s.unlocked.size - STARTER_UNLOCKS.length),
    awards: s.park.awards.length,
    parkValue: parkValue(),
    happyHours,
    tidyHours,
  };
}

// ---------------------------------------------------------------------------
// Objective definitions
// ---------------------------------------------------------------------------

interface ObjectiveDef {
  id: string;
  /** Shown in the list. Warm, plain language, but with the real number in it. */
  text: string;
  /** The celebration line when it lands. */
  done: string;
  /** 0..1. Never decreases visibly once complete. */
  measure(s: ParkSnapshot): number;
}

const frac = (have: number, want: number): number => (want <= 0 ? 1 : Math.min(1, have / want));

/** Step-by-step first hour. Revealed one at a time, gated on real actions. */
const TUTORIAL: readonly ObjectiveDef[] = Object.freeze([
  {
    id: 'tut-path',
    text: 'Lay eight tiles of walkway — guests need somewhere to stroll.',
    done: 'Your first promenade! Guests can find their way now.',
    measure: (s) => frac(s.pathTiles, 8),
  },
  {
    id: 'tut-ride',
    text: 'Place your very first ride, and connect it to the path.',
    done: 'A ride of your own. Listen to that queue!',
    measure: (s) => frac(s.rides, 1),
  },
  {
    id: 'tut-shop',
    text: 'Open a snack stall. Hungry guests get grumpy, and grumpy guests go home.',
    done: 'Something to eat at last — happiness is already climbing.',
    measure: (s) => frac(s.shops, 1),
  },
  {
    id: 'tut-janitor',
    text: 'Hire a janitor. Moondust and dropped noodle cups wait for nobody.',
    done: 'Your first crew member is on shift. The park sparkles.',
    measure: (s) => frac(s.janitors, 1),
  },
  {
    id: 'tut-guests',
    text: 'Welcome twenty-five guests through the airlock.',
    done: 'Twenty-five visitors — Luna Prime is officially open for business.',
    measure: (s) => frac(s.guestsEver, 25),
  },
]);

/** The long game. Revealed a few at a time, in roughly this order. */
const CAMPAIGN: readonly ObjectiveDef[] = Object.freeze([
  {
    id: 'obj-guests-250',
    text: 'Welcome 250 guests to Luna Prime.',
    done: '250 guests have walked your midway. Word is getting around!',
    measure: (s) => frac(s.guestsEver, 250),
  },
  {
    id: 'obj-variety-3',
    text: 'Build three rides of different classes — kiddie, gentle, thrill, your choice.',
    done: 'Three different kinds of ride. There is something here for everybody.',
    measure: (s) => frac(s.rideClasses, 3),
  },
  {
    id: 'obj-scenery-20',
    text: 'Decorate: place 20 pieces of scenery around the park.',
    done: 'Twenty pieces of scenery — the place finally looks loved.',
    measure: (s) => frac(s.scenery, 20),
  },
  {
    id: 'obj-rating-700',
    text: 'Reach a park rating of 700.',
    done: 'Park rating 700. This is a genuinely good park now.',
    measure: (s) => frac(s.rating, 700),
  },
  {
    id: 'obj-crew',
    text: 'Build a real crew: at least one janitor, one mechanic and one entertainer.',
    done: 'A full crew on shift — clean paths, quick repairs and a mascot waving.',
    measure: (s) =>
      (Math.min(1, s.janitors) + Math.min(1, s.mechanics) + Math.min(1, s.entertainers)) / 3,
  },
  {
    id: 'obj-month-50k',
    text: 'Take ₡50,000 of revenue in a single month.',
    done: 'A fifty-thousand-credit month. The accountants are dancing.',
    measure: (s) => frac(s.bestMonth, 50_000),
  },
  {
    id: 'obj-research-3',
    text: 'Research three brand-new attractions in the lab.',
    done: 'Three new attractions researched. The catalog keeps growing.',
    measure: (s) => frac(s.researched, 3),
  },
  {
    id: 'obj-coaster',
    text: 'Design and open a roller coaster.',
    done: 'The coaster is open — you can hear it from the entrance!',
    measure: (s) => frac(s.coasters, 1),
  },
  {
    id: 'obj-happy-day',
    text: 'Keep every guest smiling for a whole day.',
    done: 'A whole day without a single frown. That is very hard to do.',
    measure: (s) => frac(s.happyHours, HAPPY_DAY_HOURS),
  },
  {
    id: 'obj-guests-live',
    text: 'Have 400 guests in the park at the same time.',
    done: '400 guests at once. The midway is packed shoulder to shoulder.',
    measure: (s) => frac(s.guestCount, 400),
  },
  {
    id: 'obj-tidy-week',
    text: 'Keep the promenade spotless for five days straight.',
    done: 'Five spotless days. You could eat your noodles off the walkway.',
    measure: (s) => frac(s.tidyHours, TIDY_WEEK_DAYS * 24),
  },
  {
    id: 'obj-awards-3',
    text: 'Win three awards for the park.',
    done: 'Three awards on the wall. Luna Prime is famous.',
    measure: (s) => frac(s.awards, 3),
  },
  {
    id: 'obj-value-500k',
    text: 'Grow the park until it is worth ₡500,000.',
    done: 'Half a million credits of park. From one crater to this.',
    measure: (s) => frac(s.parkValue, 500_000),
  },
]);

const ALL_DEFS = new Map<string, ObjectiveDef>();
for (const d of TUTORIAL) ALL_DEFS.set(d.id, d);
for (const d of CAMPAIGN) ALL_DEFS.set(d.id, d);

const TUTORIAL_IDS = new Set(TUTORIAL.map((d) => d.id));

/** Definition order — tutorial first, then the campaign ladder. */
const DEF_ORDER = new Map<string, number>();
TUTORIAL.forEach((d, i) => DEF_ORDER.set(d.id, i));
CAMPAIGN.forEach((d, i) => DEF_ORDER.set(d.id, 100 + i));

/**
 * Keep the panel readable: whatever is still to do sits at the top in campaign
 * order, and finished objectives collect underneath as a record of the run.
 * The key is stable, so nothing reshuffles between frames.
 */
function sortKey(o: Objective): number {
  return (o.complete ? 1000 : 0) + (DEF_ORDER.get(o.id) ?? 500);
}

/** Look up the human text for an objective id — used by the UI. */
export function objectiveText(id: string): string {
  return ALL_DEFS.get(id)?.text ?? id;
}

/** True if this objective belongs to the hand-held opening chain. */
export function isTutorialObjective(id: string): boolean {
  return TUTORIAL_IDS.has(id);
}

/** The step the tutorial is currently asking for, or null once it is done. */
export function currentTutorialStep(): Objective | null {
  for (const o of state.objectives) {
    if (TUTORIAL_IDS.has(o.id) && !o.complete) return o;
  }
  return null;
}

/** How far through the whole campaign the player is, 0..1. */
export function campaignProgress(): number {
  let done = 0;
  for (const o of state.objectives) if (o.complete && !TUTORIAL_IDS.has(o.id)) done += 1;
  return done / CAMPAIGN.length;
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export class ObjectiveSystem implements System {
  readonly name = 'objectives';

  private unsub: Array<() => void> = [];
  private hourAccum = 0;
  private happyHours = 0;
  private tidyHours = 0;
  private nextCampaign = 0;

  init(_ctx: GameContext): void {
    this.sync();
    this.unsub.push(
      bus.on('state:reloaded', () => {
        this.hourAccum = 0;
        this.happyHours = 0;
        this.tidyHours = 0;
        this.sync();
      }),
    );
    // Evaluate once immediately so a fresh park opens with a live first step
    // rather than an empty panel for the first in-game hour.
    this.evaluate();
  }

  dispose(): void {
    for (const off of this.unsub) off();
    this.unsub = [];
  }

  tick(dt: number, _ctx: GameContext): void {
    this.hourAccum += dt;
    while (this.hourAccum >= HOUR_SECONDS) {
      this.hourAccum -= HOUR_SECONDS;
      this.tickStreaks();
      this.evaluate();
    }
  }

  // -------------------------------------------------------------------------

  /** Rebuild the reveal cursor from whatever is already in state (post-load). */
  private sync(): void {
    const present = new Set(state.objectives.map((o) => o.id));
    this.nextCampaign = 0;
    for (let i = 0; i < CAMPAIGN.length; i++) {
      if (present.has(CAMPAIGN[i].id)) this.nextCampaign = i + 1;
    }
  }

  /**
   * Long-running conditions are counted in hours here rather than measured, so
   * a streak that breaks simply restarts — it is never announced as a loss.
   */
  private tickStreaks(): void {
    const s = state;
    const busy = s.park.guestCount >= 8;
    if (busy) {
      if (s.park.avgHappiness >= 0.8) this.happyHours += 1;
      else if (s.park.avgHappiness < 0.75) this.happyHours = 0;
    }
    if (this.happyHours > HAPPY_DAY_HOURS) this.happyHours = HAPPY_DAY_HOURS;

    const tidy = s.park.litter <= 3;
    if (tidy) this.tidyHours += 1;
    else if (s.park.litter > 10) this.tidyHours = 0;
    const tidyCap = TIDY_WEEK_DAYS * 24;
    if (this.tidyHours > tidyCap) this.tidyHours = tidyCap;
  }

  private evaluate(): void {
    const snap = snapshot(this.happyHours, this.tidyHours);
    this.reveal(snap);

    for (const o of state.objectives) {
      if (o.complete) continue;
      const def = ALL_DEFS.get(o.id);
      if (!def) continue;

      const p = Math.max(0, Math.min(1, def.measure(snap)));
      const moved = Math.abs(p - o.progress) > 0.005;
      o.progress = p;

      if (p >= 1) {
        o.complete = true;
        o.progress = 1;
        bus.emit('objective:update', { id: o.id });
        toast(`✨ ${def.done}`, 'good');
      } else if (moved) {
        bus.emit('objective:update', { id: o.id });
      }
    }

    // Completing something may open the next slot straight away.
    this.reveal(snap);

    // Sorted in place — the UI holds this array by reference.
    state.objectives.sort((a, b) => sortKey(a) - sortKey(b));
  }

  /**
   * Decide what is on the list. The tutorial shows exactly one open step at a
   * time; the campaign keeps a small rolling window open so the player always
   * has a next thing without being handed a spreadsheet.
   */
  private reveal(snap: ParkSnapshot): void {
    const list = state.objectives;
    const present = new Set(list.map((o) => o.id));

    // --- tutorial: one open step ------------------------------------------
    let tutorialOpen = false;
    let tutorialDone = 0;
    for (const d of TUTORIAL) {
      const existing = list.find((o) => o.id === d.id);
      if (existing?.complete) tutorialDone += 1;
      else if (existing) tutorialOpen = true;
    }
    if (!tutorialOpen && tutorialDone < TUTORIAL.length) {
      const next = TUTORIAL[tutorialDone];
      if (next && !present.has(next.id)) {
        list.push({
          id: next.id,
          text: next.text,
          progress: Math.max(0, Math.min(1, next.measure(snap))),
          complete: false,
        });
        present.add(next.id);
      }
    }

    // --- campaign: a rolling window, opened once the park has a ride -------
    if (tutorialDone < 2) return;
    let openCampaign = 0;
    for (const o of list) if (!o.complete && !TUTORIAL_IDS.has(o.id)) openCampaign += 1;

    while (openCampaign < CAMPAIGN_WINDOW && this.nextCampaign < CAMPAIGN.length) {
      const def = CAMPAIGN[this.nextCampaign++];
      if (present.has(def.id)) continue;
      list.push({
        id: def.id,
        text: def.text,
        progress: Math.max(0, Math.min(1, def.measure(snap))),
        complete: false,
      });
      present.add(def.id);
      openCampaign += 1;
    }
  }
}
