/**
 * Economy — the park's books, its reputation, and its research lab.
 *
 * Four jobs live here, and they are deliberately in one file because they all
 * read from the same monthly heartbeat:
 *
 *  1. **The ledger.** Every `economy:transaction` on the bus is routed to one
 *     of the eight `FinanceMonth` lines and applied to `state.economy.cash`.
 *     This system is the *only* writer of `cash` — everyone else announces a
 *     transaction and lets the books move the money. That keeps the finance
 *     graph and the wallet from ever disagreeing.
 *  2. **The month.** On `economy:month` the park pays upkeep on everything it
 *     owns, pays its staff, services its loan, files the month into a rolling
 *     24-month history, and reports the result in one friendly line.
 *  3. **Park rating.** An RCT-style 0..1000 blend of happiness, ride count and
 *     variety, queue length, litter, scenery, staff coverage, reliability and
 *     value-for-money. Recomputed every in-game hour and *eased* toward, so
 *     the number on the HUD glides instead of snapping.
 *  4. **Research & awards.** Research funding drips out across the month
 *     rather than landing in one lump, so the progress bar actually moves;
 *     awards are only granted when their condition held for a whole month.
 *
 * Tone rules from the design brief that are enforced here:
 *
 *  - **Bankruptcy is never a game over.** Going negative earns a warning and
 *    an offer of credit. If credit is exhausted and the park is drowning,
 *    Mission Control extends an emergency zero-interest line rather than
 *    ending the game. A seven-year-old should never be told they lost.
 *  - **The economy is forgiving but real.** Prices, wages, upkeep and interest
 *    are all modelled honestly; the safety nets sit underneath them.
 */
import { DAY_SECONDS, MONTH_DAYS, MONTH_NAMES, YEAR_MONTHS, formatCredits } from '@/core/clock';
import { bus, toast } from '@/core/events';
import { state } from '@/core/store';
import type { GameContext, System } from '@/core/system';
import {
  isRide,
  isScenery,
  isShop,
  type CatalogItem,
  type FinanceMonth,
  type PlacedEntity,
  type RideClass,
  type StaffRole,
} from '@/core/types';

import { CATALOG, getDef, researchCandidates, STARTER_UNLOCKS } from '@/build/Catalog';
import { rideWaitSeconds } from '@/sim/Rides';

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

/** In-game seconds in one park hour / month. */
const HOUR_SECONDS = DAY_SECONDS / 24;
const MONTH_SECONDS = DAY_SECONDS * MONTH_DAYS;

/** How fast `park.rating` chases its target. Larger = slower, in in-game s. */
const RATING_TAU = 70;

/** Credit limit floor and ceiling, and how much of park value the bank lends. */
const CREDIT_FLOOR = 25_000;
const CREDIT_CEILING = 500_000;
const CREDIT_OF_VALUE = 0.55;

/** A placed entity is worth this fraction of its build cost on the books. */
const RESALE_FRACTION = 0.65;

/** Monthly wage fallback if the staff system has not set one. */
const DEFAULT_WAGE: Record<StaffRole, number> = {
  janitor: 240,
  mechanic: 340,
  entertainer: 260,
  security: 300,
};

/** Cash below this, with no credit left, triggers a relief line of credit. */
const RELIEF_THRESHOLD = -6000;

// ---------------------------------------------------------------------------
// Ledger routing
// ---------------------------------------------------------------------------

export type LedgerLineKey =
  | 'rideRevenue'
  | 'shopRevenue'
  | 'admissionRevenue'
  | 'wages'
  | 'upkeep'
  | 'construction'
  | 'marketing'
  | 'loanInterest';

/** Lines that add to cash. Everything else is a cost. */
const REVENUE_LINES: ReadonlySet<LedgerLineKey> = new Set<LedgerLineKey>([
  'rideRevenue',
  'shopRevenue',
  'admissionRevenue',
]);

export function isRevenueLine(line: LedgerLineKey): boolean {
  return REVENUE_LINES.has(line);
}

/** Human labels for the finance panel, in display order. */
export const LEDGER_LABELS: ReadonlyArray<{ key: LedgerLineKey; label: string }> = Object.freeze([
  { key: 'rideRevenue', label: 'Ride tickets' },
  { key: 'shopRevenue', label: 'Shops & stalls' },
  { key: 'admissionRevenue', label: 'Admission' },
  { key: 'wages', label: 'Staff wages' },
  { key: 'upkeep', label: 'Upkeep' },
  { key: 'construction', label: 'Construction' },
  { key: 'marketing', label: 'Marketing' },
  { key: 'loanInterest', label: 'Loan interest' },
]);

/** Catalog name -> which revenue/cost line a transaction with that label hits. */
const NAME_LINE = new Map<string, LedgerLineKey>();
for (const item of CATALOG) {
  if (isShop(item)) NAME_LINE.set(item.name.toLowerCase(), 'shopRevenue');
  else if (isRide(item)) NAME_LINE.set(item.name.toLowerCase(), 'rideRevenue');
  else NAME_LINE.set(item.name.toLowerCase(), 'construction');
}

const KEYWORDS: ReadonlyArray<[RegExp, LedgerLineKey]> = [
  [/admission|entry|gate|ticket booth/i, 'admissionRevenue'],
  [/ride ticket|on-?ride|fare/i, 'rideRevenue'],
  [/wage|salary|payroll|hire|hiring|staff pay/i, 'wages'],
  [/upkeep|maintenance|servicing|running cost/i, 'upkeep'],
  [/interest|loan/i, 'loanInterest'],
  [/marketing|advert|campaign|promo|publicity|flyer|broadcast/i, 'marketing'],
  [/build|built|construct|demolish|placed|research|terrain|landscap/i, 'construction'],
  [/food|drink|snack|souvenir|shop|stall|kiosk|merch/i, 'shopRevenue'],
];

const unknownLabels = new Set<string>();

/**
 * Decide which line a transaction belongs to. Deliberately generous: build and
 * shop systems are written by other hands, so anything unrecognised still
 * lands somewhere sensible rather than vanishing from the books.
 */
export function classifyTransaction(label: string, amount: number): LedgerLineKey {
  const byName = NAME_LINE.get(label.trim().toLowerCase());
  if (byName) return byName;
  for (const [re, line] of KEYWORDS) if (re.test(label)) return line;
  if (!unknownLabels.has(label)) {
    unknownLabels.add(label);
    console.warn(`[economy] unclassified transaction "${label}" — booked as ${amount > 0 ? 'shop revenue' : 'construction'}`);
  }
  return amount > 0 ? 'shopRevenue' : 'construction';
}

const REFUND_RE = /refund|rebate|salvage|sold back|reclaim/i;

// ---------------------------------------------------------------------------
// Marketing campaigns
// ---------------------------------------------------------------------------

export interface CampaignDef {
  id: string;
  name: string;
  blurb: string;
  cost: number;
  glyph: string;
}

/**
 * Marketing spend lives in `economy.current.marketing`, which the guest system
 * already reads as an arrival multiplier — so a campaign's effect naturally
 * lasts exactly one month and then lapses.
 */
export const MARKETING_CAMPAIGNS: readonly CampaignDef[] = Object.freeze([
  {
    id: 'flyers',
    name: 'Holo-Flyers',
    blurb: 'Little spinning adverts handed out at the transit hub.',
    cost: 900,
    glyph: '📄',
  },
  {
    id: 'broadcast',
    name: 'System Broadcast',
    blurb: 'A thirty-second spot beamed to every moon in the system.',
    cost: 2600,
    glyph: '📡',
  },
  {
    id: 'festival',
    name: "Founder's Day Festival",
    blurb: 'Banners, free balloons, and a very loud parade.',
    cost: 6400,
    glyph: '🎉',
  },
]);

// ---------------------------------------------------------------------------
// Research
// ---------------------------------------------------------------------------

/** Credits of funding needed to finish researching an item. */
export function researchCostFor(def: CatalogItem): number {
  return Math.round(900 + def.tier * 460 + def.cost * 0.012);
}

export interface ResearchStatus {
  def: CatalogItem | null;
  progress: number;
  cost: number;
  budget: number;
  /** Whole in-game months remaining at the current budget, or Infinity. */
  monthsRemaining: number;
}

export function researchStatus(): ResearchStatus {
  const r = state.research;
  const def = r.targetId ? getDef(r.targetId) ?? null : null;
  const cost = def ? researchCostFor(def) : 0;
  const remaining = cost * (1 - r.progress);
  return {
    def,
    progress: r.progress,
    cost,
    budget: r.budget,
    monthsRemaining: r.budget > 0 && def ? remaining / r.budget : Infinity,
  };
}

// ---------------------------------------------------------------------------
// Park value / credit
// ---------------------------------------------------------------------------

/** Book value of everything standing in the park, plus a goodwill multiple. */
export function parkValue(): number {
  let assets = 0;
  for (const e of state.entities.values()) {
    const def = getDef(e.defId);
    if (def) assets += def.cost * RESALE_FRACTION;
  }
  let goodwill = 0;
  const hist = state.economy.history;
  for (let i = Math.max(0, hist.length - 3); i < hist.length; i++) {
    goodwill += Math.max(0, monthNet(hist[i]));
  }
  if (hist.length > 0) goodwill = (goodwill / Math.min(3, hist.length)) * 8;
  return 20_000 + assets + goodwill + Math.max(0, state.economy.cash) * 0.25;
}

export function creditLimit(): number {
  const raw = CREDIT_FLOOR + parkValue() * CREDIT_OF_VALUE;
  return Math.round(Math.max(CREDIT_FLOOR, Math.min(CREDIT_CEILING, raw)) / 500) * 500;
}

export function creditAvailable(): number {
  return Math.max(0, creditLimit() - state.economy.loan);
}

export function monthGross(m: FinanceMonth): number {
  return m.rideRevenue + m.shopRevenue + m.admissionRevenue;
}

export function monthCosts(m: FinanceMonth): number {
  return m.wages + m.upkeep + m.construction + m.marketing + m.loanInterest;
}

export function monthNet(m: FinanceMonth): number {
  return monthGross(m) - monthCosts(m);
}

// ---------------------------------------------------------------------------
// Park rating
// ---------------------------------------------------------------------------

export interface RatingBreakdown {
  happiness: number;
  rides: number;
  queues: number;
  litter: number;
  beauty: number;
  staff: number;
  reliability: number;
  value: number;
  /** Weighted 0..1 blend. */
  score: number;
  /** 0..1000 target the live rating eases toward. */
  target: number;
}

const RATING_WEIGHTS = {
  happiness: 0.28,
  rides: 0.14,
  queues: 0.1,
  litter: 0.12,
  beauty: 0.12,
  staff: 0.1,
  reliability: 0.09,
  value: 0.05,
};

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** Live, fully itemised rating computation — the finance/park panel shows this. */
export function ratingBreakdown(): RatingBreakdown {
  const s = state;

  // --- rides: how many, and how many different kinds -----------------------
  let rideCount = 0;
  let queueSum = 0;
  let queueN = 0;
  let relSum = 0;
  let relN = 0;
  let broken = 0;
  let attraction = 0;
  let shopCount = 0;
  const classes = new Set<RideClass>();

  for (const e of s.entities.values()) {
    const def = getDef(e.defId);
    if (!def) continue;
    if (isRide(def)) {
      rideCount += 1;
      classes.add(def.rideClass);
      if (e.status === 'broken') broken += 1;
      if (e.reliability !== undefined) {
        relSum += e.reliability;
        relN += 1;
      }
      if (e.status === 'operating') {
        const exc = e.ratings ? e.ratings.excitement : def.excitement;
        attraction += exc * (0.6 + 0.4 * e.stats.popularity);
        queueSum += rideWaitSeconds(e.id);
        queueN += 1;
      }
    } else if (isShop(def)) {
      shopCount += 1;
    }
  }

  const countScore = Math.min(1, rideCount / 8);
  const varietyScore = Math.min(1, classes.size / 5);
  const rides = clamp01(countScore * 0.6 + varietyScore * 0.4);

  // --- queues: a wall of people is the most visible failure ----------------
  const avgWait = queueN > 0 ? queueSum / queueN : 0;
  const queues = queueN === 0 ? 0.85 : clamp01(1 - avgWait / 300);

  // --- litter + beauty, sampled over the walkable park ---------------------
  let litterSum = 0;
  let beautySum = 0;
  let pathTiles = 0;
  const mask = s.pathMask;
  for (let i = 0; i < mask.length; i++) {
    const lit = s.litter[i];
    if (mask[i] === 0) continue;
    pathTiles += 1;
    litterSum += lit;
    beautySum += s.beauty[i];
  }
  const litter = pathTiles === 0 ? 1 : clamp01(1 - (litterSum / pathTiles) * 1.8);
  const beauty = pathTiles === 0 ? 0.4 : clamp01((beautySum / pathTiles) * 1.35);

  // --- staff coverage ------------------------------------------------------
  const needed = rideCount * 0.55 + shopCount * 0.3 + pathTiles / 55;
  const staff = needed <= 0.5 ? 1 : clamp01(s.staff.size / needed);

  // --- reliability ---------------------------------------------------------
  const avgRel = relN > 0 ? relSum / relN : 1;
  const reliability = clamp01(avgRel - (rideCount > 0 ? (broken / rideCount) * 0.55 : 0));

  // --- value for money -----------------------------------------------------
  const perceived = 6 + attraction * 1.35;
  const value = clamp01(0.35 + ((perceived - s.economy.admissionPrice) / Math.max(10, perceived)) * 0.9);

  const happiness = clamp01(s.park.avgHappiness);

  const score =
    happiness * RATING_WEIGHTS.happiness +
    rides * RATING_WEIGHTS.rides +
    queues * RATING_WEIGHTS.queues +
    litter * RATING_WEIGHTS.litter +
    beauty * RATING_WEIGHTS.beauty +
    staff * RATING_WEIGHTS.staff +
    reliability * RATING_WEIGHTS.reliability +
    value * RATING_WEIGHTS.value;

  return {
    happiness,
    rides,
    queues,
    litter,
    beauty,
    staff,
    reliability,
    value,
    score,
    target: clamp(250 + 750 * score, 0, 1000),
  };
}

// ---------------------------------------------------------------------------
// Awards
// ---------------------------------------------------------------------------

interface AwardDef {
  id: string;
  title: string;
  blurb: string;
  /** Sampled once an in-game hour; must hold for ~a whole month to be won. */
  test(b: RatingBreakdown): boolean;
}

const AWARDS: readonly AwardDef[] = Object.freeze([
  {
    id: 'value',
    title: 'Best Value in the System',
    blurb: 'Guests say the ticket is worth every credit.',
    test: (b) => b.value >= 0.72 && b.happiness >= 0.7,
  },
  {
    id: 'safest',
    title: 'Safest Park on Luna Prime',
    blurb: 'Not a single ride left anybody waiting up there.',
    test: (b) => b.reliability >= 0.82,
  },
  {
    id: 'beautiful',
    title: 'Most Beautiful Park',
    blurb: 'Every walkway is worth a photograph.',
    test: (b) => b.beauty >= 0.6,
  },
  {
    id: 'tidiest',
    title: 'Tidiest Park',
    blurb: 'You could eat your noodles off the promenade.',
    test: (b) => b.litter >= 0.93,
  },
  {
    id: 'friendliest',
    title: 'Friendliest Park',
    blurb: 'Nobody left without smiling.',
    test: (b) => b.happiness >= 0.82,
  },
  {
    id: 'shortestqueues',
    title: 'Shortest Queues',
    blurb: 'Guests barely had time to finish their pretzels.',
    test: (b) => b.queues >= 0.85 && b.rides >= 0.4,
  },
  {
    id: 'thrilling',
    title: 'Most Thrilling Park',
    blurb: 'The screaming is audible from orbit.',
    test: (b) => b.rides >= 0.75 && b.reliability >= 0.6,
  },
]);

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

let researchSpentThisMonth = 0;
let bestGrossMonth = 0;
let breakdownsThisMonth = 0;

/**
 * Research funding is booked under `construction` because `FinanceMonth` is a
 * frozen contract with no R&D line — this accessor lets the finance panel show
 * it as its own row anyway.
 */
export function researchSpendThisMonth(): number {
  return researchSpentThisMonth;
}

/** Gross revenue of the best month the park has ever filed. */
export function bestMonthGross(): number {
  return bestGrossMonth;
}

/** Distinct rides that have broken down since the month began. */
export function breakdownCountThisMonth(): number {
  return breakdownsThisMonth;
}

export class EconomySystem implements System {
  readonly name = 'economy';

  private unsub: Array<() => void> = [];
  private hourAccum = 0;
  private researchFraction = 0;
  private awardHits = new Map<string, number>();
  private awardSamples = 0;
  private lastWarnDay = -1;
  private lastBreakdownStatus = new Set<number>();

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  init(_ctx: GameContext): void {
    const s = state;

    // Day-one catalog. Research owns `unlocked`, so seed it here (idempotent —
    // a loaded save arrives with its own set and is left alone).
    if (s.unlocked.size === 0) for (const id of STARTER_UNLOCKS) s.unlocked.add(id);
    if (!s.research.targetId) this.pickNextResearch(false);

    s.economy.current.month = this.absoluteMonth();

    this.unsub.push(
      bus.on('economy:transaction', ({ label, amount }) => this.book(label, amount)),
      bus.on('economy:month', ({ month }) => this.closeMonth(month)),
      bus.on('ride:status', ({ entityId, status }) => this.onRideStatus(entityId, status)),
      bus.on('state:reloaded', () => {
        this.hourAccum = 0;
        this.researchFraction = 0;
        this.awardHits.clear();
        this.awardSamples = 0;
        this.lastBreakdownStatus.clear();
        breakdownsThisMonth = 0;
        researchSpentThisMonth = 0;
        for (const m of state.economy.history) {
          bestGrossMonth = Math.max(bestGrossMonth, monthGross(m));
        }
      }),
    );
  }

  dispose(): void {
    for (const off of this.unsub) off();
    this.unsub = [];
    this.awardHits.clear();
    this.lastBreakdownStatus.clear();
  }

  // -------------------------------------------------------------------------
  // Per-tick
  // -------------------------------------------------------------------------

  tick(dt: number, _ctx: GameContext): void {
    this.fundResearch(dt);
    this.easeRating(dt);

    this.hourAccum += dt;
    while (this.hourAccum >= HOUR_SECONDS) {
      this.hourAccum -= HOUR_SECONDS;
      this.hourlyPass();
    }
  }

  // -------------------------------------------------------------------------
  // Ledger
  // -------------------------------------------------------------------------

  /**
   * Route one transaction. Sign convention is *inferred from the line*, not
   * from the caller: a cost always reduces cash whether it arrives as +1200 or
   * -1200, and anything whose label reads as a refund always credits back.
   * That makes the books immune to whichever convention a caller picked.
   */
  private book(label: string, amount: number): void {
    if (!Number.isFinite(amount) || amount === 0) return;
    const line = classifyTransaction(label, amount);
    const cur = state.economy.current;

    if (REFUND_RE.test(label)) {
      const credit = Math.abs(amount);
      cur[line] -= credit;
      state.economy.cash += credit;
      return;
    }

    if (isRevenueLine(line)) {
      cur[line] += amount;
      state.economy.cash += amount;
    } else {
      const cost = Math.abs(amount);
      cur[line] += cost;
      state.economy.cash -= cost;
    }
  }

  /** Public helper so tightly-coupled systems can charge without the bus. */
  charge(label: string, amount: number): void {
    if (amount <= 0) return;
    bus.emit('economy:transaction', { label, amount: -Math.abs(amount) });
  }

  /** True if the park can pay `amount` without breaching its credit line. */
  canAfford(amount: number): boolean {
    return state.economy.cash - amount > -creditAvailable() * 0.5;
  }

  // -------------------------------------------------------------------------
  // Month rollover
  // -------------------------------------------------------------------------

  private absoluteMonth(): number {
    const c = state.clock;
    return c.month + (c.year - 1) * YEAR_MONTHS;
  }

  private closeMonth(absoluteMonth: number): void {
    const s = state;
    const closed = absoluteMonth - 1;

    // --- recurring costs ----------------------------------------------------
    let upkeep = 0;
    for (const e of s.entities.values()) {
      const def = getDef(e.defId);
      if (def) upkeep += def.upkeep;
    }
    if (upkeep > 0) this.book('Upkeep', -upkeep);

    let wages = 0;
    for (const st of s.staff.values()) {
      wages += st.wage > 0 ? st.wage : DEFAULT_WAGE[st.role];
    }
    if (wages > 0) this.book('Staff wages', -wages);

    const interest = s.economy.loan * (s.economy.interestRate / YEAR_MONTHS);
    if (interest > 0.5) this.book('Loan interest', -interest);

    // --- file the month -----------------------------------------------------
    const finished: FinanceMonth = { ...s.economy.current, month: closed };
    s.economy.history.push(finished);
    while (s.economy.history.length > 24) s.economy.history.shift();
    bestGrossMonth = Math.max(bestGrossMonth, monthGross(finished));

    s.economy.current = {
      month: absoluteMonth,
      rideRevenue: 0,
      shopRevenue: 0,
      admissionRevenue: 0,
      wages: 0,
      upkeep: 0,
      construction: 0,
      marketing: 0,
      loanInterest: 0,
    };
    researchSpentThisMonth = 0;

    // --- report it in one warm line ----------------------------------------
    const net = monthNet(finished);
    const name = MONTH_NAMES[(Math.max(1, closed) - 1) % MONTH_NAMES.length];
    const verdict =
      net > 0
        ? `${formatCredits(net)} profit — nicely done.`
        : net === 0
          ? 'broke exactly even.'
          : `${formatCredits(-net)} short this month.`;
    toast(
      `${name} closed: ${formatCredits(monthGross(finished))} in, ${formatCredits(monthCosts(finished))} out — ${verdict}`,
      net >= 0 ? 'good' : 'warn',
    );

    this.grantAwards();
    this.checkSolvency(true);

    this.awardHits.clear();
    this.awardSamples = 0;
    breakdownsThisMonth = 0;
  }

  // -------------------------------------------------------------------------
  // Hourly pass — rating target, park stats, award sampling, solvency
  // -------------------------------------------------------------------------

  private ratingTarget = 620;

  private hourlyPass(): void {
    const b = ratingBreakdown();
    this.ratingTarget = b.target;

    // Litter tile count is a park-level stat nobody else aggregates.
    let litterTiles = 0;
    for (let i = 0; i < state.litter.length; i++) if (state.litter[i] > 0.25) litterTiles += 1;
    state.park.litter = litterTiles;

    for (const a of AWARDS) {
      if (a.test(b)) this.awardHits.set(a.id, (this.awardHits.get(a.id) ?? 0) + 1);
    }
    this.awardSamples += 1;

    this.checkSolvency(false);
  }

  private easeRating(dt: number): void {
    const k = 1 - Math.exp(-dt / RATING_TAU);
    state.park.rating += (this.ratingTarget - state.park.rating) * k;
    if (state.park.rating < 0) state.park.rating = 0;
    if (state.park.rating > 1000) state.park.rating = 1000;
  }

  // -------------------------------------------------------------------------
  // Research
  // -------------------------------------------------------------------------

  /**
   * Funding trickles out across the month instead of landing in one lump, so
   * the research bar visibly creeps forward while you play. The credits still
   * total exactly `research.budget` per month.
   */
  private fundResearch(dt: number): void {
    const r = state.research;
    if (r.budget <= 0) return;
    if (!r.targetId) {
      this.pickNextResearch(false);
      if (!r.targetId) return;
    }
    const def = getDef(r.targetId);
    if (!def) {
      r.targetId = null;
      return;
    }
    if (state.economy.cash < -2000) return; // stop spending when deep in the red

    this.researchFraction += (r.budget * dt) / MONTH_SECONDS;
    if (this.researchFraction < 1) return;

    const spend = Math.floor(this.researchFraction);
    this.researchFraction -= spend;
    researchSpentThisMonth += spend;
    this.book('Research', -spend);

    r.progress += spend / researchCostFor(def);
    if (r.progress < 1) return;

    r.progress = 0;
    state.unlocked.add(def.id);
    bus.emit('research:unlocked', { defId: def.id });
    toast(`Research complete — ${def.name} is ready to build!`, 'good');
    this.pickNextResearch(true);
  }

  /**
   * Choose what the lab works on next. `researchCandidates` sorts purely by
   * tier then cost, which puts a cheap walkway variant at the front — a dull
   * thing to spend your first month on. Bias toward the things players
   * actually want unlocked, while still respecting tier order.
   */
  private pickNextResearch(announce: boolean): void {
    const candidates = researchCandidates(state.unlocked);
    const appeal = (c: CatalogItem): number =>
      c.category === 'ride' ? 0 : c.category === 'shop' ? 1 : c.category === 'facility' ? 2 : c.category === 'scenery' ? 3 : 4;
    const next = candidates
      .slice()
      .sort((a, b) => a.tier - b.tier || appeal(a) - appeal(b) || a.cost - b.cost)[0];
    state.research.targetId = next ? next.id : null;
    state.research.progress = 0;
    this.researchFraction = 0;
    if (announce && next) toast(`The lab moves on to ${next.name}.`, 'info');
  }

  /** Aim the lab at a specific catalog id. Returns false if it makes no sense. */
  setResearchTarget(id: string): boolean {
    const def = getDef(id);
    if (!def || state.unlocked.has(id)) return false;
    state.research.targetId = id;
    state.research.progress = 0;
    this.researchFraction = 0;
    toast(`Research target set: ${def.name}.`, 'info');
    return true;
  }

  setResearchBudget(perMonth: number): void {
    state.research.budget = Math.max(0, Math.round(perMonth));
  }

  // -------------------------------------------------------------------------
  // Loans & solvency
  // -------------------------------------------------------------------------

  takeLoan(amount: number): boolean {
    const want = Math.max(0, Math.round(amount));
    if (want <= 0) return false;
    const room = creditAvailable();
    if (room <= 0) {
      toast('The bank is holding your credit line where it is for now.', 'warn');
      return false;
    }
    const taken = Math.min(want, room);
    state.economy.loan += taken;
    state.economy.cash += taken;
    toast(`Loan approved: ${formatCredits(taken)} is in the park account.`, 'good');
    return true;
  }

  repayLoan(amount: number): boolean {
    const want = Math.max(0, Math.round(amount));
    if (want <= 0) return false;
    const paid = Math.min(want, state.economy.loan, Math.max(0, state.economy.cash));
    if (paid <= 0) {
      toast('Not enough spare cash to pay that down yet.', 'warn');
      return false;
    }
    state.economy.loan -= paid;
    state.economy.cash -= paid;
    toast(
      state.economy.loan <= 0
        ? 'Loan cleared — the park owns itself outright!'
        : `Paid ${formatCredits(paid)} off the loan.`,
      'good',
    );
    return true;
  }

  setAdmissionPrice(price: number): void {
    state.economy.admissionPrice = clamp(Math.round(price), 0, 120);
  }

  /** Buy a marketing campaign. The arrival boost lasts the rest of the month. */
  runCampaign(id: string): boolean {
    const c = MARKETING_CAMPAIGNS.find((m) => m.id === id);
    if (!c) return false;
    if (state.economy.cash < c.cost) {
      toast(`${c.name} costs ${formatCredits(c.cost)} — not quite yet.`, 'warn');
      return false;
    }
    this.book(`Marketing: ${c.name}`, -c.cost);
    toast(`${c.glyph} ${c.name} is running — expect a busier month!`, 'good');
    return true;
  }

  /**
   * Bankruptcy is a soft fail, always. Warn, offer credit, and if the park is
   * truly underwater with no credit left, Mission Control extends an
   * interest-free line so play continues. There is no losing screen.
   */
  private checkSolvency(monthEnd: boolean): void {
    const e = state.economy;
    if (e.cash >= 0) return;

    const day = state.clock.day + state.clock.month * MONTH_DAYS;
    if (!monthEnd && day === this.lastWarnDay) return;
    this.lastWarnDay = day;

    const room = creditAvailable();
    if (e.cash < RELIEF_THRESHOLD && room < 1000) {
      const relief = Math.round(Math.min(20_000, -e.cash + 4000));
      e.loan += relief;
      e.cash += relief;
      toast(
        `Mission Control sends ${formatCredits(relief)} of emergency credit. Take your time — the park is safe.`,
        'good',
      );
      return;
    }

    if (room >= 1000) {
      toast(
        `The account is ${formatCredits(-e.cash)} in the red. There is ${formatCredits(room)} of credit available whenever you want it.`,
        'warn',
      );
    } else {
      toast(`The account is ${formatCredits(-e.cash)} in the red — try raising a price or two.`, 'warn');
    }
  }

  // -------------------------------------------------------------------------
  // Event hooks
  // -------------------------------------------------------------------------

  private onRideStatus(entityId: number, status: string): void {
    if (status === 'broken') {
      if (!this.lastBreakdownStatus.has(entityId)) {
        this.lastBreakdownStatus.add(entityId);
        breakdownsThisMonth += 1;
      }
    } else {
      this.lastBreakdownStatus.delete(entityId);
    }
  }

  // -------------------------------------------------------------------------
  // Awards
  // -------------------------------------------------------------------------

  /**
   * At most two a month. A well-run park can qualify for five at once, and
   * five trophies in one breath is both a wall of toasts and a cheap-feeling
   * moment — the rest simply wait for next month, when they will still hold.
   */
  private grantAwards(): void {
    if (this.awardSamples < 24) return; // not enough of a month observed
    let granted = 0;
    for (const a of AWARDS) {
      if (granted >= 2) break;
      const hits = this.awardHits.get(a.id) ?? 0;
      if (hits / this.awardSamples < 0.9) continue;
      if (a.id === 'safest' && breakdownsThisMonth > 0) continue;
      if (state.park.awards.includes(a.title)) continue;
      state.park.awards.push(a.title);
      while (state.park.awards.length > 12) state.park.awards.shift();
      toast(`🏆 Award won — ${a.title}! ${a.blurb}`, 'good');
      granted += 1;
    }
  }

}

/** Convenience for panels that only need a snapshot of a placed thing's worth. */
export function entityBookValue(e: PlacedEntity): number {
  const def = getDef(e.defId);
  if (!def) return 0;
  return def.cost * RESALE_FRACTION;
}

/** Scenery count, used by the objective system and the park panel. */
export function sceneryCount(): number {
  let n = 0;
  for (const e of state.entities.values()) {
    const def = getDef(e.defId);
    if (def && isScenery(def)) n += 1;
  }
  return n;
}
