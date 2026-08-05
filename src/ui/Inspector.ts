/**
 * Inspector — the right-hand card that answers "what is this thing doing?".
 *
 * Three modes, chosen by what the player last clicked:
 *
 *  - **Ride / shop** — status, live ratings, queue, popularity, lifetime
 *    riders and takings, a price slider that writes `entity.price` directly,
 *    and open/close plus demolish.
 *  - **Guest** — name, age band, the mood bars, what they want right now, and
 *    the thought currently over their head.
 *  - **Nothing selected** — rather than an empty rectangle, the panel shows a
 *    live park scorecard built from `ratingBreakdown()`. It is the single most
 *    useful thing to look at when you are not looking at anything else, and it
 *    means the default HUD frame is never half-empty.
 *
 * The DOM for each mode is built once when the mode changes and only written
 * to on refresh, so dragging the price slider never rebuilds the panel under
 * the player's finger.
 */
import { formatCredits } from '@/core/clock';
import { bus, toast } from '@/core/events';
import { state } from '@/core/store';
import { isRide, isShop, type Guest, type PlacedEntity, type RideDef, type ShopDef } from '@/core/types';

import { getDef } from '@/build/Catalog';
import { removeEntity } from '@/build/BuildController';
import { entityBookValue, ratingBreakdown } from '@/sim/Economy';
import { rideCycles, rideWaitSeconds } from '@/sim/Rides';
import { dominantNeed } from '@/sim/Flavour';

import {
  bar,
  button,
  clear,
  duration,
  el,
  healthColour,
  num,
  pct,
  setClass,
  setText,
  slider,
  type Bar,
  type Slider,
} from './dom';

type Mode = 'none' | 'entity' | 'guest';

interface KPI {
  root: HTMLElement;
  value: HTMLElement;
}

function kpi(key: string, colour?: string): KPI {
  const value = el('div.v', null, '—');
  if (colour) value.style.color = colour;
  return { root: el('div.kpi', null, value, el('div.k', null, key)), value };
}

const STATUS_STYLE: Record<string, { cls: string; label: string }> = {
  operating: { cls: 'good', label: 'Open' },
  closed: { cls: 'warn', label: 'Closed' },
  broken: { cls: 'bad', label: 'Broken down' },
  testing: { cls: 'info', label: 'Test run' },
  construction: { cls: 'info', label: 'Building' },
};

export class Inspector {
  readonly root: HTMLElement;

  private headGlyph: HTMLElement;
  private headName: HTMLElement;
  private headSub: HTMLElement;
  private body: HTMLElement;

  /** Starts as `null` so the first `showNone()` actually builds the panel. */
  private mode: Mode | null = null;
  private keyId = -1;
  private unsub: Array<() => void> = [];

  /** Per-mode live handles, rebuilt whenever the mode/target changes. */
  private live: {
    status?: HTMLElement;
    kpis?: Record<string, KPI>;
    bars?: Record<string, Bar>;
    price?: Slider;
    openBtn?: HTMLButtonElement;
    thought?: HTMLElement;
    queueBar?: Bar;
    lines?: Record<string, HTMLElement>;
  } = {};

  constructor() {
    this.headGlyph = el('div.g', null, '🛰');
    this.headName = el('b', null, 'Luna Prime');
    this.headSub = el('div.tiny.muted', null, 'Park overview');
    this.body = el('div.body.cx-scroll');

    this.root = el(
      'div.cx-insp.glass',
      null,
      el(
        'header',
        null,
        this.headGlyph,
        el('div.t', null, this.headName, this.headSub),
        button('x', '✕', () => bus.emit('select:none', {}), { title: 'Close (Esc)' }),
      ),
      this.body,
    );

    this.unsub.push(
      bus.on('select:entity', ({ entityId }) => this.showEntity(entityId)),
      bus.on('select:guest', ({ guestId }) => this.showGuest(guestId)),
      bus.on('select:none', () => this.showNone()),
      bus.on('build:removed', ({ entityId }) => {
        if (this.mode === 'entity' && entityId === this.keyId) this.showNone();
      }),
      bus.on('state:reloaded', () => this.showNone()),
    );

    this.showNone();
  }

  // -------------------------------------------------------------------------
  // Mode switching
  // -------------------------------------------------------------------------

  private showNone(): void {
    if (this.mode === 'none') return;
    this.mode = 'none';
    this.keyId = -1;
    this.buildPark();
  }

  private showEntity(id: number): void {
    const e = state.entities.get(id);
    if (!e) {
      this.showNone();
      return;
    }
    if (this.mode === 'entity' && this.keyId === id) return;
    this.mode = 'entity';
    this.keyId = id;
    this.buildEntity(e);
  }

  private showGuest(id: number): void {
    const g = state.guests.get(id);
    if (!g) {
      this.showNone();
      return;
    }
    if (this.mode === 'guest' && this.keyId === id) return;
    this.mode = 'guest';
    this.keyId = id;
    this.buildGuest(g);
  }

  private head(glyph: string, name: string, sub: string): void {
    setText(this.headGlyph, glyph);
    setText(this.headName, name);
    setText(this.headSub, sub);
  }

  // -------------------------------------------------------------------------
  // Park overview (nothing selected)
  // -------------------------------------------------------------------------

  private buildPark(): void {
    clear(this.body);
    this.live = { kpis: {}, bars: {}, lines: {} };
    this.head('🛰', 'Luna Prime', 'Park overview · click anything');

    const k = this.live.kpis as Record<string, KPI>;
    k.rating = kpi('Park rating', '#4fd6ff');
    k.guests = kpi('Guests today');
    k.rides = kpi('Attractions');
    k.value = kpi('Park value', '#ffd166');
    this.body.appendChild(el('div.kpis', null, k.rating.root, k.guests.root, k.rides.root, k.value.root));

    const sect = el('div.sect', null, el('div.lab', null, 'What the crowd thinks'));
    const b = this.live.bars as Record<string, Bar>;
    const rows: ReadonlyArray<[string, string]> = [
      ['happiness', 'Happiness'],
      ['rides', 'Ride line-up'],
      ['queues', 'Short queues'],
      ['litter', 'Cleanliness'],
      ['beauty', 'Scenery'],
      ['staff', 'Staffing'],
      ['reliability', 'Reliability'],
      ['value', 'Value for money'],
    ];
    for (const [key, label] of rows) {
      b[key] = bar('', '#4fd6ff', 7);
      const val = el('span.v.num', null, '—');
      (this.live.lines as Record<string, HTMLElement>)[key] = val;
      sect.appendChild(
        el(
          'div.need',
          null,
          el('div.hd', null, el('span.n', null, label), val),
          b[key].root,
        ),
      );
    }
    this.body.appendChild(sect);

    const awards = el('div.sect', null, el('div.lab', null, 'Awards'), el('div.tiny.muted', null, '—'));
    (this.live.lines as Record<string, HTMLElement>).awards = awards.lastChild as HTMLElement;
    this.body.appendChild(awards);
  }

  private refreshPark(): void {
    const k = this.live.kpis;
    const b = this.live.bars;
    const l = this.live.lines;
    if (!k || !b || !l) return;

    const rb = ratingBreakdown();
    setText(k.rating.value, String(Math.round(state.park.rating)));
    setText(k.guests.value, num(state.park.guestCount));

    let rides = 0;
    let shops = 0;
    for (const e of state.entities.values()) {
      const def = getDef(e.defId);
      if (!def) continue;
      if (isRide(def)) rides += 1;
      else if (isShop(def)) shops += 1;
    }
    setText(k.rides.value, `${rides}`);
    setText(k.rides.root.lastChild as HTMLElement, shops > 0 ? `Rides · ${shops} shops` : 'Rides');
    setText(k.value.value, formatCredits(state.economy.cash));

    const vals: Record<string, number> = {
      happiness: rb.happiness,
      rides: rb.rides,
      queues: rb.queues,
      litter: rb.litter,
      beauty: rb.beauty,
      staff: rb.staff,
      reliability: rb.reliability,
      value: rb.value,
    };
    for (const key in vals) {
      const v = vals[key];
      b[key].set(v, healthColour(v));
      setText(l[key], pct(v));
    }

    const awards = state.park.awards;
    setText(l.awards, awards.length ? awards.slice(-4).join(' · ') : 'None won yet — keep the park tidy and busy.');
  }

  // -------------------------------------------------------------------------
  // Ride / shop
  // -------------------------------------------------------------------------

  private buildEntity(e: PlacedEntity): void {
    clear(this.body);
    this.live = { kpis: {}, bars: {}, lines: {} };

    const def = getDef(e.defId);
    const name = def ? def.name : e.defId;
    this.head(def ? def.glyph : '📦', name, def ? def.blurb : '');

    const ride = def && isRide(def) ? (def as RideDef) : null;
    const shop = def && isShop(def) ? (def as ShopDef) : null;

    // --- status row ---------------------------------------------------------
    this.live.status = el('span.pill.info', null, 'Open');
    this.body.appendChild(
      el(
        'div',
        { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
        this.live.status,
        el('span.tiny.muted', null, ride ? `${ride.rideClass} ride` : shop ? `sells ${shop.good}` : 'scenery'),
      ),
    );

    const k = this.live.kpis as Record<string, KPI>;
    const l = this.live.lines as Record<string, HTMLElement>;

    if (ride) {
      // --- ratings ----------------------------------------------------------
      const sect = el('div.sect', null, el('div.lab', null, 'Ratings'));
      const b = this.live.bars as Record<string, Bar>;
      const defs: ReadonlyArray<[string, string, string]> = [
        ['excitement', 'Excitement', '#ffd166'],
        ['intensity', 'Intensity', '#ff3b57'],
        ['nausea', 'Nausea', '#4ff0c1'],
      ];
      for (const [key, label, colour] of defs) {
        b[key] = bar('', colour, 7);
        const v = el('span.v.num', null, '—');
        l[key] = v;
        sect.appendChild(el('div.need', null, el('div.hd', null, el('span.n', null, label), v), b[key].root));
      }
      this.body.appendChild(sect);

      // --- queue ------------------------------------------------------------
      const qb = bar('', '#4fd6ff', 7);
      this.live.queueBar = qb;
      l.queue = el('span.v.num', null, '—');
      this.body.appendChild(
        el(
          'div.sect',
          null,
          el('div.lab', null, 'Queue'),
          el('div.need', null, el('div.hd', null, el('span.n', null, 'Waiting now'), l.queue), qb.root),
        ),
      );

      k.wait = kpi('Typical wait');
      k.pop = kpi('Popularity');
      k.riders = kpi('Lifetime riders');
      k.revenue = kpi('Lifetime takings', '#ffd166');
      this.body.appendChild(el('div.kpis', null, k.wait.root, k.pop.root, k.riders.root, k.revenue.root));

      k.reliab = kpi('Reliability');
      k.cycles = kpi('Cycles run');
      this.body.appendChild(el('div.kpis', null, k.reliab.root, k.cycles.root));
    } else {
      k.sales = kpi('Items sold');
      k.revenue = kpi('Lifetime takings', '#ffd166');
      k.margin = kpi('Margin each', '#4ff0c1');
      k.pop = kpi('Popularity');
      this.body.appendChild(el('div.kpis', null, k.sales.root, k.revenue.root, k.margin.root, k.pop.root));
    }

    // --- price --------------------------------------------------------------
    if (ride || shop) {
      const max = Math.max(12, Math.ceil((ride ? ride.defaultPrice : shop!.defaultPrice) * 3));
      const s = slider(ride ? 'Ticket price' : 'Item price', 0, max, 1, (v) => {
        e.price = v;
        s.set(v, formatCredits(v));
        this.paintPriceAdvice(e, def);
      });
      this.live.price = s;
      l.advice = el('div.tiny.muted', null, '');
      this.body.appendChild(el('div.sect', null, s.root, l.advice));
    }

    // --- actions ------------------------------------------------------------
    const actions = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' });
    if (ride) {
      this.live.openBtn = button('btn sm', 'Close ride', () => this.toggleOpen(e), {
        style: 'flex:1 1 130px',
      });
      actions.appendChild(this.live.openBtn);
    }
    actions.appendChild(
      button(
        'btn sm danger',
        `Sell back ${formatCredits(entityBookValue(e))}`,
        () => {
          const label = def ? def.name : 'That';
          if (removeEntity(e.id)) toast(`${label} sold back to the yard.`, 'info');
        },
        { style: 'flex:1 1 130px' },
      ),
    );
    actions.appendChild(
      button('btn sm', '🎥 Look at it', () => bus.emit('camera:focus', { pos: e.world, distance: 46 }), {
        style: 'flex:1 1 100%',
      }),
    );
    this.body.appendChild(actions);
  }

  private paintPriceAdvice(e: PlacedEntity, def: ReturnType<typeof getDef>): void {
    const l = this.live.lines;
    if (!l || !l.advice || !def) return;
    const base = isRide(def) ? def.defaultPrice : isShop(def) ? def.defaultPrice : 0;
    if (base <= 0) return;
    const ratio = e.price / base;
    let msg: string;
    if (ratio <= 0.01) msg = 'Free — guests adore it, but it earns nothing.';
    else if (ratio < 0.75) msg = 'A bargain. Expect queues.';
    else if (ratio <= 1.25) msg = 'About what guests expect to pay.';
    else if (ratio <= 1.8) msg = 'Pricey. Only worth it if the ratings are high.';
    else msg = 'Steep — plenty of guests will walk straight past.';
    setText(l.advice, msg);
  }

  private toggleOpen(e: PlacedEntity): void {
    if (e.status === 'operating') {
      e.status = 'closed';
      bus.emit('ride:status', { entityId: e.id, status: 'closed' });
    } else if (e.status === 'closed') {
      e.status = 'operating';
      bus.emit('ride:status', { entityId: e.id, status: 'operating' });
    } else {
      toast('Wait for it to finish what it is doing first.', 'info');
    }
  }

  private refreshEntity(): void {
    const e = state.entities.get(this.keyId);
    if (!e) {
      this.showNone();
      return;
    }
    const def = getDef(e.defId);
    const k = this.live.kpis;
    const l = this.live.lines;
    const b = this.live.bars;
    if (!k || !l) return;

    const st = STATUS_STYLE[e.status] ?? { cls: 'info', label: e.status };
    if (this.live.status) {
      const node = this.live.status;
      setText(node, e.status === 'broken' && e.breakdownTimer ? `${st.label} · ${duration(e.breakdownTimer)}` : st.label);
      node.className = `pill ${st.cls}`;
    }

    if (def && isRide(def)) {
      const r = e.ratings ?? { excitement: def.excitement, intensity: def.intensity, nausea: def.nausea };
      const vals: Record<string, number> = {
        excitement: r.excitement,
        intensity: r.intensity,
        nausea: r.nausea,
      };
      for (const key in vals) {
        b?.[key]?.set(vals[key] / 10);
        if (l[key]) setText(l[key], vals[key].toFixed(1));
      }

      const q = e.queue ? e.queue.length : 0;
      this.live.queueBar?.set(Math.min(1, q / Math.max(6, def.capacity * 2)), q > def.capacity * 2 ? '#ff3b57' : '#4fd6ff');
      if (l.queue) setText(l.queue, `${q} guest${q === 1 ? '' : 's'}`);

      if (k.wait) setText(k.wait.value, duration(rideWaitSeconds(e.id)));
      if (k.pop) setText(k.pop.value, pct(e.stats.popularity));
      if (k.riders) setText(k.riders.value, num(e.stats.totalRiders));
      if (k.revenue) setText(k.revenue.value, formatCredits(e.stats.revenue));
      if (k.reliab) {
        const rel = e.reliability ?? 1;
        setText(k.reliab.value, pct(rel));
        k.reliab.value.style.color = healthColour(rel);
      }
      if (k.cycles) setText(k.cycles.value, num(rideCycles(e.id)));

      if (this.live.openBtn) {
        const open = e.status === 'operating';
        setText(this.live.openBtn, open ? 'Close ride' : 'Open ride');
        setClass(this.live.openBtn, 'primary', !open && e.status === 'closed');
      }
    } else if (def && isShop(def)) {
      const sold = def.defaultPrice > 0 ? Math.round(e.stats.totalRiders) : 0;
      if (k.sales) setText(k.sales.value, num(sold));
      if (k.revenue) setText(k.revenue.value, formatCredits(e.stats.revenue));
      if (k.margin) {
        const margin = e.price - def.unitCost;
        setText(k.margin.value, formatCredits(margin));
        k.margin.value.style.color = margin > 0 ? '#4ff0c1' : '#ff3b57';
      }
      if (k.pop) setText(k.pop.value, pct(e.stats.popularity));
    }

    if (this.live.price && document.activeElement !== this.live.price.input) {
      this.live.price.set(Math.round(e.price), formatCredits(e.price));
      this.paintPriceAdvice(e, def);
    }
  }

  // -------------------------------------------------------------------------
  // Guest
  // -------------------------------------------------------------------------

  private buildGuest(g: Guest): void {
    clear(this.body);
    this.live = { kpis: {}, bars: {}, lines: {} };
    this.head('🧑‍🚀', g.name, `${g.ageBand} visitor`);

    const l = this.live.lines as Record<string, HTMLElement>;
    const k = this.live.kpis as Record<string, KPI>;
    const b = this.live.bars as Record<string, Bar>;

    this.live.status = el('span.pill.good', null, 'Content');
    this.body.appendChild(
      el(
        'div',
        { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
        this.live.status,
        el('span.tiny.muted', null, `Thrill appetite ${pct(g.thrillTolerance)}`),
      ),
    );

    this.live.thought = el('div.bubble', null, '…');
    this.body.appendChild(this.live.thought);

    const sect = el('div.sect', null, el('div.lab', null, 'How they are doing'));
    const rows: ReadonlyArray<[string, string]> = [
      ['happiness', 'Happiness'],
      ['hunger', 'Fed'],
      ['thirst', 'Watered'],
      ['bathroom', 'Comfortable'],
      ['energy', 'Energy'],
      ['nausea', 'Settled stomach'],
    ];
    for (const [key, label] of rows) {
      b[key] = bar('', '#4ff0c1', 7);
      const v = el('span.v.num', null, '—');
      l[key] = v;
      sect.appendChild(el('div.need', null, el('div.hd', null, el('span.n', null, label), v), b[key].root));
    }
    this.body.appendChild(sect);

    k.cash = kpi('In their pocket', '#ffd166');
    k.ridden = kpi('Rides ridden');
    k.doing = kpi('Right now');
    k.time = kpi('Time in park');
    this.body.appendChild(el('div.kpis', null, k.cash.root, k.ridden.root, k.doing.root, k.time.root));

    this.body.appendChild(
      button('btn sm', '🎥 Follow them', () => {
        const cur = state.guests.get(this.keyId);
        if (cur) bus.emit('camera:focus', { pos: cur.pos, distance: 18 });
      }),
    );
  }

  private refreshGuest(): void {
    const g = state.guests.get(this.keyId);
    if (!g) {
      this.showNone();
      return;
    }
    const l = this.live.lines;
    const k = this.live.kpis;
    const b = this.live.bars;
    if (!l || !k || !b) return;

    const need = dominantNeed(g);
    if (this.live.status) {
      setText(this.live.status, need);
      this.live.status.className = `pill ${need === 'Content' ? 'good' : 'warn'}`;
    }
    if (this.live.thought) setText(this.live.thought, `“${g.thought || 'Just looking around…'}”`);

    const n = g.needs;
    const vals: Record<string, number> = {
      happiness: n.happiness,
      hunger: n.hunger,
      thirst: n.thirst,
      bathroom: n.bathroom,
      energy: n.energy,
      nausea: 1 - n.nausea,
    };
    for (const key in vals) {
      const v = vals[key];
      b[key].set(v, healthColour(v));
      setText(l[key], pct(v));
    }

    setText(k.cash.value, formatCredits(g.cash));
    setText(k.ridden.value, String(g.ridden.length));
    setText(k.doing.value, goalWord(g));
    k.doing.value.style.fontSize = '13px';
    setText(k.time.value, duration(g.age));
  }

  // -------------------------------------------------------------------------

  refresh(): void {
    if (this.mode === 'entity') this.refreshEntity();
    else if (this.mode === 'guest') this.refreshGuest();
    else this.refreshPark();
  }

  dispose(): void {
    for (const off of this.unsub) off();
    this.unsub = [];
    this.root.remove();
  }
}

function goalWord(g: Guest): string {
  switch (g.goal.kind) {
    case 'ride': {
      const e = state.entities.get(g.goal.entityId);
      const def = e ? getDef(e.defId) : undefined;
      return def ? `→ ${def.name}` : 'Heading to a ride';
    }
    case 'queue':
      return 'Queueing';
    case 'onRide':
      return 'On a ride!';
    case 'shop': {
      const e = state.entities.get(g.goal.entityId);
      const def = e ? getDef(e.defId) : undefined;
      return def ? `→ ${def.name}` : 'Shopping';
    }
    case 'sit':
      return 'Resting';
    case 'leave':
      return 'Heading home';
    default:
      return 'Wandering';
  }
}

