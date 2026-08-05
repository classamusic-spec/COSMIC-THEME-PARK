/**
 * Finance panel — the month's profit and loss, a canvas-drawn history chart,
 * the admission price, marketing, and the loan desk.
 *
 * The chart is drawn by hand into a 2D canvas rather than pulled from a chart
 * library: no network assets, and it lets the line follow the game's own
 * palette. Cash is a filled cyan area; revenue and cost sit behind it as
 * paired bars per month so a bad month is legible at a glance.
 */
import { MONTH_NAMES, YEAR_MONTHS, formatCredits } from '@/core/clock';
import { bus } from '@/core/events';
import { state } from '@/core/store';
import type { GameContext } from '@/core/system';
import type { FinanceMonth } from '@/core/types';

import {
  LEDGER_LABELS,
  MARKETING_CAMPAIGNS,
  creditAvailable,
  creditLimit,
  isRevenueLine,
  monthCosts,
  monthGross,
  monthNet,
  parkValue,
  researchSpendThisMonth,
  type EconomySystem,
} from '@/sim/Economy';

import { UI_COLORS } from './theme';
import { button, el, setText, slider, type Slider } from './dom';
import { Panel, ledgerRow, section, type LedgerRow } from './Panel';

const LOAN_STEP = 5000;

export class FinancePanel extends Panel {
  private rows = new Map<string, LedgerRow>();
  private grossRow!: LedgerRow;
  private costRow!: LedgerRow;
  private netRow!: LedgerRow;
  private researchRow!: LedgerRow;
  private canvas!: HTMLCanvasElement;
  private admission!: Slider;
  private loanLine!: HTMLElement;
  private creditLine!: HTMLElement;
  private valueLine!: HTMLElement;
  private monthTitle!: HTMLElement;
  private borrowBtn!: HTMLButtonElement;
  private repayBtn!: HTMLButtonElement;
  private unsub: Array<() => void> = [];

  constructor(private readonly ctx: GameContext, onClose: () => void) {
    super('📈', 'Finances', onClose);
  }

  private economy(): EconomySystem | undefined {
    return this.ctx.get<EconomySystem>('economy');
  }

  protected build(): void {
    // --- this month's ledger -------------------------------------------------
    this.monthTitle = el('div.lab', null, 'This month');
    const rowHost = el('div.rows');
    for (const { key, label } of LEDGER_LABELS) {
      const r = ledgerRow(label, isRevenueLine(key) ? 'pos' : 'neg');
      this.rows.set(key, r);
      rowHost.appendChild(r.root);
    }
    this.researchRow = ledgerRow('— of which research', 'neg');
    this.researchRow.root.style.opacity = '0.72';
    rowHost.appendChild(this.researchRow.root);

    this.grossRow = ledgerRow('Total income', 'pos');
    this.costRow = ledgerRow('Total outgoings', 'neg');
    this.netRow = ledgerRow('Profit this month', 'total');
    rowHost.appendChild(this.grossRow.root);
    rowHost.appendChild(this.costRow.root);
    rowHost.appendChild(this.netRow.root);

    this.body.appendChild(el('div.sect', null, this.monthTitle, rowHost));

    // --- chart ---------------------------------------------------------------
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'chart';
    this.body.appendChild(
      section(
        'History',
        this.canvas,
        el(
          'div',
          { style: 'display:flex;gap:12px;flex-wrap:wrap' },
          legend(UI_COLORS.cyan, 'Cash'),
          legend(UI_COLORS.mint, 'Income'),
          legend(UI_COLORS.rose, 'Costs'),
        ),
      ),
    );

    // --- admission -----------------------------------------------------------
    this.admission = slider('Admission price', 0, 90, 1, (v) => {
      this.economy()?.setAdmissionPrice(v);
      this.admission.set(v, formatCredits(v));
    });
    this.body.appendChild(
      section(
        'Gate',
        this.admission.root,
        el('div.tiny.muted', null, 'Charge at the gate, or let them in free and make it back on rides.'),
      ),
    );

    // --- marketing -----------------------------------------------------------
    const chips = el('div.chips');
    for (const c of MARKETING_CAMPAIGNS) {
      chips.appendChild(
        button('chip', `${c.glyph} ${c.name} · ${formatCredits(c.cost)}`, () => {
          this.economy()?.runCampaign(c.id);
        }, { title: c.blurb }),
      );
    }
    this.body.appendChild(section('Marketing', chips));

    // --- loans ---------------------------------------------------------------
    this.loanLine = el('div.row', null, el('span.n', null, 'Outstanding loan'), el('span.v', null, '—'));
    this.creditLine = el('div.row', null, el('span.n', null, 'Credit available'), el('span.v', null, '—'));
    this.valueLine = el('div.row', null, el('span.n', null, 'Park value'), el('span.v', null, '—'));
    this.borrowBtn = button('btn sm cyan', `Borrow ${formatCredits(LOAN_STEP)}`, () => {
      this.economy()?.takeLoan(LOAN_STEP);
      this.refresh();
    }, { style: 'flex:1 1 150px' });
    this.repayBtn = button('btn sm', `Repay ${formatCredits(LOAN_STEP)}`, () => {
      this.economy()?.repayLoan(LOAN_STEP);
      this.refresh();
    }, { style: 'flex:1 1 150px' });

    this.body.appendChild(
      section(
        'Bank',
        el('div.rows', null, this.loanLine, this.creditLine, this.valueLine),
        el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' }, this.borrowBtn, this.repayBtn),
        el('div.tiny.muted', null, 'Interest is charged monthly. Mission Control never forecloses.'),
      ),
    );

    this.unsub.push(bus.on('economy:month', () => this.refresh()));
  }

  refresh(): void {
    const e = state.economy;
    const m = e.current;

    const absMonth = ((m.month - 1) % YEAR_MONTHS + YEAR_MONTHS) % YEAR_MONTHS;
    setText(this.monthTitle, `This month — ${MONTH_NAMES[absMonth]}`);

    for (const { key } of LEDGER_LABELS) {
      const row = this.rows.get(key);
      if (!row) continue;
      const v = m[key];
      setText(row.value, `${isRevenueLine(key) ? '+' : '−'}${formatCredits(v)}`);
      row.root.style.opacity = v === 0 ? '0.45' : '1';
    }
    setText(this.researchRow.value, `−${formatCredits(researchSpendThisMonth())}`);

    setText(this.grossRow.value, formatCredits(monthGross(m)));
    setText(this.costRow.value, formatCredits(monthCosts(m)));
    const net = monthNet(m);
    setText(this.netRow.value, `${net >= 0 ? '+' : '−'}${formatCredits(Math.abs(net))}`);
    this.netRow.value.style.color = net >= 0 ? UI_COLORS.mint : UI_COLORS.rose;

    if (document.activeElement !== this.admission.input) {
      this.admission.set(Math.round(e.admissionPrice), formatCredits(e.admissionPrice));
    }

    setText(this.loanLine.lastChild as HTMLElement, formatCredits(e.loan));
    setText(this.creditLine.lastChild as HTMLElement, formatCredits(creditAvailable()));
    setText(this.valueLine.lastChild as HTMLElement, formatCredits(parkValue()));
    this.borrowBtn.disabled = creditAvailable() < 500;
    this.borrowBtn.title = `Credit limit ${formatCredits(creditLimit())}`;
    this.repayBtn.disabled = e.loan <= 0 || e.cash <= 0;

    this.drawChart();
  }

  // -------------------------------------------------------------------------
  // Chart
  // -------------------------------------------------------------------------

  private drawChart(): void {
    const cv = this.canvas;
    const rect = cv.getBoundingClientRect();
    if (rect.width < 8) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(rect.width);
    const h = Math.round(rect.height);
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
    }
    const g = cv.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);

    const hist: FinanceMonth[] = state.economy.history.slice(-12);
    const months = hist.concat([state.economy.current]);

    // One filed month is a dot, not a graph. Say so rather than drawing an
    // empty box that reads as a broken widget.
    if (months.length < 2) {
      g.fillStyle = 'rgba(150,160,200,0.7)';
      g.font = '12px ui-monospace, monospace';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText('The books open at the end of the month', w / 2, h / 2 - 8);
      g.fillStyle = 'rgba(150,160,200,0.45)';
      g.font = '10px ui-monospace, monospace';
      g.fillText('income, costs and cash will chart here', w / 2, h / 2 + 10);
      return;
    }

    const padL = 8;
    const padR = 8;
    const padT = 10;
    const padB = 16;
    const iw = w - padL - padR;
    const ih = h - padT - padB;

    // Baseline grid.
    g.strokeStyle = 'rgba(150,170,235,0.12)';
    g.lineWidth = 1;
    for (let i = 0; i <= 3; i++) {
      const y = Math.round(padT + (ih * i) / 3) + 0.5;
      g.beginPath();
      g.moveTo(padL, y);
      g.lineTo(w - padR, y);
      g.stroke();
    }

    if (months.length < 1) return;

    let peak = 1;
    for (const m of months) peak = Math.max(peak, monthGross(m), monthCosts(m));

    // Paired income/cost bars.
    const slot = iw / months.length;
    const bw = Math.max(2, Math.min(9, slot * 0.32));
    for (let i = 0; i < months.length; i++) {
      const cx = padL + slot * (i + 0.5);
      const inc = (monthGross(months[i]) / peak) * ih;
      const cost = (monthCosts(months[i]) / peak) * ih;
      g.fillStyle = 'rgba(79,240,193,0.42)';
      g.fillRect(cx - bw - 1, padT + ih - inc, bw, inc);
      g.fillStyle = 'rgba(255,59,87,0.42)';
      g.fillRect(cx + 1, padT + ih - cost, bw, cost);
    }

    // Cash line — running balance reconstructed backwards from today.
    const cash: number[] = new Array(months.length);
    let running = state.economy.cash;
    for (let i = months.length - 1; i >= 0; i--) {
      cash[i] = running;
      running -= monthNet(months[i]);
    }
    let lo = Math.min(0, ...cash);
    let hi = Math.max(...cash, 1);
    if (hi - lo < 1) hi = lo + 1;
    const pad = (hi - lo) * 0.12;
    lo -= pad;
    hi += pad;
    const yOf = (v: number): number => padT + ih - ((v - lo) / (hi - lo)) * ih;
    const xOf = (i: number): number => padL + (months.length === 1 ? iw / 2 : (iw * i) / (months.length - 1));

    // Zero line, if it is in frame.
    if (lo < 0 && hi > 0) {
      g.strokeStyle = 'rgba(255,59,87,0.35)';
      g.setLineDash([3, 3]);
      g.beginPath();
      g.moveTo(padL, yOf(0));
      g.lineTo(w - padR, yOf(0));
      g.stroke();
      g.setLineDash([]);
    }

    const grad = g.createLinearGradient(0, padT, 0, padT + ih);
    grad.addColorStop(0, 'rgba(79,214,255,0.34)');
    grad.addColorStop(1, 'rgba(79,214,255,0.02)');
    g.beginPath();
    g.moveTo(xOf(0), padT + ih);
    for (let i = 0; i < cash.length; i++) g.lineTo(xOf(i), yOf(cash[i]));
    g.lineTo(xOf(cash.length - 1), padT + ih);
    g.closePath();
    g.fillStyle = grad;
    g.fill();

    g.beginPath();
    for (let i = 0; i < cash.length; i++) {
      const x = xOf(i);
      const y = yOf(cash[i]);
      if (i === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.strokeStyle = UI_COLORS.cyan;
    g.lineWidth = 2;
    g.lineJoin = 'round';
    g.stroke();

    // Highlight the newest point.
    const lx = xOf(cash.length - 1);
    const ly = yOf(cash[cash.length - 1]);
    g.beginPath();
    g.arc(lx, ly, 3.6, 0, Math.PI * 2);
    g.fillStyle = '#ffffff';
    g.fill();
    g.strokeStyle = UI_COLORS.cyan;
    g.lineWidth = 2;
    g.stroke();

    // Month labels at the ends only — anything more is unreadable at 132 px.
    g.fillStyle = 'rgba(150,160,200,0.75)';
    g.font = '9px ui-monospace, monospace';
    g.textBaseline = 'top';
    const first = months[0];
    g.textAlign = 'left';
    g.fillText(MONTH_NAMES[((first.month - 1) % YEAR_MONTHS + YEAR_MONTHS) % YEAR_MONTHS], padL, padT + ih + 4);
    g.textAlign = 'right';
    g.fillText('now', w - padR, padT + ih + 4);
  }

  override dispose(): void {
    for (const off of this.unsub) off();
    this.unsub = [];
    super.dispose();
  }
}

function legend(colour: string, label: string): HTMLElement {
  const dot = el('i');
  dot.style.cssText = `width:9px;height:9px;border-radius:99px;background:${colour};display:inline-block`;
  return el('span.tiny.muted', { style: 'display:inline-flex;align-items:center;gap:6px' }, dot, label);
}
