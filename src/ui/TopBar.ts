/**
 * Top bar — the always-on readout: money, park rating, crowd, date and clock,
 * plus the speed control and the buttons that open every other panel.
 *
 * Everything here is rebuilt once and then only *written to* on refresh, with
 * `setText` guarding each write, so a bar that refreshes eight times a second
 * costs almost nothing and — crucially — never reflows. Every number is
 * monospace and tabular: a cash figure ticking from ₡9,999 to ₡10,000 must not
 * shove the panel next to it sideways.
 */
import { formatCredits, formatDate, formatTimeOfDay, isParkOpen } from '@/core/clock';
import { bus } from '@/core/events';
import { state } from '@/core/store';

import { bar, button, el, gauge, num, setClass, setText, type Bar, type Gauge } from './dom';

/** Ids the top bar can ask the shell to toggle. */
export type PanelId = 'finance' | 'staff' | 'research' | 'objectives' | 'menu';

interface PanelButton {
  id: PanelId;
  glyph: string;
  title: string;
  node: HTMLButtonElement;
  dot: HTMLElement;
}

const SPEEDS: ReadonlyArray<{ speed: 0 | 1 | 2 | 4; label: string; title: string }> = [
  { speed: 0, label: '❚❚', title: 'Pause (Space)' },
  { speed: 1, label: '▶', title: 'Normal speed (1)' },
  { speed: 2, label: '▶▶', title: 'Double speed (2)' },
  { speed: 4, label: '▶▶▶', title: 'Quadruple speed (3)' },
];

const PANEL_BUTTONS: ReadonlyArray<{ id: PanelId; glyph: string; title: string }> = [
  { id: 'objectives', glyph: '🎯', title: 'Objectives' },
  { id: 'finance', glyph: '📈', title: 'Finances' },
  { id: 'staff', glyph: '👷', title: 'Staff' },
  { id: 'research', glyph: '🔬', title: 'Research' },
  { id: 'menu', glyph: '⚙', title: 'Menu & settings' },
];

function ratingColour(r: number): string {
  if (r >= 700) return '#4ff0c1';
  if (r >= 480) return '#4fd6ff';
  if (r >= 300) return '#ffd166';
  return '#ff7a29';
}

function ratingWord(r: number): string {
  if (r >= 820) return 'Legendary';
  if (r >= 700) return 'Beloved';
  if (r >= 560) return 'Popular';
  if (r >= 420) return 'Steady';
  if (r >= 260) return 'Finding feet';
  return 'New';
}

export class TopBar {
  readonly root: HTMLElement;

  private cashVal!: HTMLElement;
  private cashStat!: HTMLElement;
  private cashSub!: HTMLElement;
  private ratingGauge!: Gauge;
  private ratingWord!: HTMLElement;
  private guestVal!: HTMLElement;
  private guestSub!: HTMLElement;
  private happyBar!: Bar;
  private clockVal!: HTMLElement;
  private dateVal!: HTMLElement;
  private speedBtns: HTMLButtonElement[] = [];
  private panelBtns: PanelButton[] = [];
  private unsub: Array<() => void> = [];

  constructor(private readonly onPanel: (id: PanelId) => void) {
    this.root = el('div.cx-top.glass');
    this.build();
    this.unsub.push(bus.on('clock:speed', () => this.paintSpeed()));
    this.paintSpeed();
  }

  // -------------------------------------------------------------------------

  private build(): void {
    const r = this.root;

    r.appendChild(el('div.cx-crest', { title: 'Luna Prime' }, '🎢'));
    r.appendChild(
      el(
        'div.cx-title',
        null,
        el('b', null, 'Luna Prime'),
        el('span', null, 'Cosmic Theme Park'),
      ),
    );

    // --- cash ---------------------------------------------------------------
    this.cashVal = el('div.val.num', null, '₡0');
    this.cashSub = el('div.sub', null, 'Balance');
    this.cashStat = el(
      'div.stat.money',
      { title: 'Cash on hand' },
      el('span.ico', null, '💰'),
      el('div.col', null, this.cashVal, this.cashSub),
    );
    r.appendChild(this.cashStat);

    // --- rating -------------------------------------------------------------
    this.ratingGauge = gauge();
    this.ratingWord = el('div.val', { style: 'font-size:15px;font-weight:700' }, 'Rating');
    r.appendChild(
      el(
        'div.stat',
        { title: 'Park rating, 0–1000' },
        this.ratingGauge.root,
        el('div.col', null, this.ratingWord, el('div.sub', null, 'Park rating')),
      ),
    );

    // --- guests -------------------------------------------------------------
    this.guestVal = el('div.val.num', null, '0');
    this.guestSub = el('div.sub', null, 'Guests');
    this.happyBar = bar('', '#4ff0c1', 4);
    this.happyBar.root.style.width = '56px';
    r.appendChild(
      el(
        'div.stat.wide',
        { title: 'Guests in the park, and how happy they are' },
        el('span.ico', null, '🧑‍🚀'),
        el('div.col', null, this.guestVal, this.guestSub, this.happyBar.root),
      ),
    );

    r.appendChild(el('div.cx-spring'));

    // --- date + clock -------------------------------------------------------
    this.clockVal = el('div.val.num', null, '00:00');
    this.dateVal = el('div.sub', null, '');
    r.appendChild(
      el(
        'div.stat',
        { title: 'Park date and time' },
        el('span.ico', null, '🌗'),
        el('div.col', null, this.clockVal, this.dateVal),
      ),
    );

    // --- speed --------------------------------------------------------------
    const speed = el('div.cx-speed');
    for (const s of SPEEDS) {
      const b = button('', s.label, () => this.setSpeed(s.speed), { title: s.title });
      if (s.speed === 0) b.classList.add('paused');
      this.speedBtns.push(b);
      speed.appendChild(b);
    }
    r.appendChild(speed);

    r.appendChild(el('div.cx-sep'));

    // --- panel buttons ------------------------------------------------------
    for (const p of PANEL_BUTTONS) {
      const dot = el('span.dot');
      dot.style.display = 'none';
      const node = button('iconbtn', el('span', null, p.glyph), () => this.onPanel(p.id), {
        title: p.title,
        'aria-label': p.title,
      });
      node.appendChild(dot);
      this.panelBtns.push({ ...p, node, dot });
      r.appendChild(node);
    }
  }

  private setSpeed(s: 0 | 1 | 2 | 4): void {
    state.clock.speed = s;
    bus.emit('clock:speed', { speed: s });
    this.paintSpeed();
  }

  private paintSpeed(): void {
    for (let i = 0; i < SPEEDS.length; i++) {
      setClass(this.speedBtns[i], 'on', state.clock.speed === SPEEDS[i].speed);
    }
  }

  // -------------------------------------------------------------------------

  /** Mark a panel button with an attention dot. */
  setBadge(id: PanelId, on: boolean): void {
    const b = this.panelBtns.find((p) => p.id === id);
    if (b) b.dot.style.display = on ? '' : 'none';
  }

  setActive(open: ReadonlySet<PanelId>): void {
    for (const b of this.panelBtns) setClass(b.node, 'on', open.has(b.id));
  }

  /** Cheap per-refresh write of every live number. */
  refresh(): void {
    const s = state;

    const cash = s.economy.cash;
    setText(this.cashVal, formatCredits(cash));
    setClass(this.cashStat, 'neg', cash < 0);
    const loan = s.economy.loan;
    setText(this.cashSub, loan > 0 ? `Loan ${formatCredits(loan)}` : 'Balance');

    const rating = s.park.rating;
    this.ratingGauge.set(rating / 1000, String(Math.round(rating)), ratingColour(rating));
    setText(this.ratingWord, ratingWord(rating));

    setText(this.guestVal, num(s.park.guestCount));
    const happy = s.park.avgHappiness;
    setText(this.guestSub, `Guests · ${Math.round(happy * 100)}% happy`);
    this.happyBar.set(happy, happy >= 0.6 ? '#4ff0c1' : happy >= 0.4 ? '#ffd166' : '#ff3b57');

    setText(this.clockVal, formatTimeOfDay(s.clock.dayFraction));
    setText(this.dateVal, `${formatDate(s)} · ${isParkOpen(s) ? 'Open' : 'Closed'}`);

    this.paintSpeed();
  }

  dispose(): void {
    for (const off of this.unsub) off();
    this.unsub = [];
    this.root.remove();
  }
}
