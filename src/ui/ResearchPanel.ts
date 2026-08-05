/**
 * Research panel — pick what the lab works on, and how hard it works.
 *
 * `researchCandidates()` is already sorted tier-then-cost, which is exactly
 * the order a player wants to browse. Anything above the tier the park has
 * started on is still listed, so the ladder ahead is visible; picking a
 * far-off item is allowed, it just takes longer.
 */
import { formatCredits } from '@/core/clock';
import { bus } from '@/core/events';
import { state } from '@/core/store';
import type { GameContext } from '@/core/system';
import { isRide, type CatalogItem } from '@/core/types';

import { TIER_NAMES, researchCandidates } from '@/build/Catalog';
import { researchCostFor, researchStatus, type EconomySystem } from '@/sim/Economy';

import { bar, button, clear, clickable, el, pct, setClass, setText, slider, type Bar, type Slider } from './dom';
import { Panel, section } from './Panel';

const BUDGETS: ReadonlyArray<{ v: number; label: string }> = [
  { v: 0, label: 'Paused' },
  { v: 400, label: 'Trickle' },
  { v: 800, label: 'Steady' },
  { v: 1600, label: 'Hard' },
  { v: 3200, label: 'Flat out' },
];

export class ResearchPanel extends Panel {
  private targetGlyph!: HTMLElement;
  private targetName!: HTMLElement;
  private targetBlurb!: HTMLElement;
  private progress!: Bar;
  private progressText!: HTMLElement;
  private eta!: HTMLElement;
  private budget!: Slider;
  private budgetChips!: HTMLElement;
  private list!: HTMLElement;
  private unlockedCount!: HTMLElement;
  private listSig = '';
  private unsub: Array<() => void> = [];

  constructor(private readonly ctx: GameContext, onClose: () => void) {
    super('🔬', 'Research', onClose);
  }

  private economy(): EconomySystem | undefined {
    return this.ctx.get<EconomySystem>('economy');
  }

  protected build(): void {
    // --- current target ------------------------------------------------------
    this.targetGlyph = el('span', { style: 'font-size:30px' }, '🔬');
    this.targetName = el('div', { style: 'font-size:15px;font-weight:700' }, 'Nothing yet');
    this.targetBlurb = el('div.tiny.muted', { style: 'line-height:1.35' }, '');
    this.progress = bar('', '#4fd6ff', 9);
    this.progressText = el('span.v.num', null, '0%');
    this.eta = el('div.tiny.muted', null, '');

    this.body.appendChild(
      section(
        'In the lab',
        el(
          'div',
          {
            style:
              'display:flex;gap:12px;align-items:flex-start;padding:12px;border-radius:14px;' +
              'background:linear-gradient(180deg,rgba(79,214,255,.12),rgba(79,214,255,.03));' +
              'border:1px solid rgba(79,214,255,.28)',
          },
          this.targetGlyph,
          el('div', { style: 'flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:4px' },
            this.targetName,
            this.targetBlurb,
          ),
        ),
        el('div.need', null, el('div.hd', null, el('span.n', null, 'Progress'), this.progressText), this.progress.root),
        this.eta,
      ),
    );

    // --- budget --------------------------------------------------------------
    this.budget = slider('Credits per month', 0, 4000, 100, (v) => {
      this.economy()?.setResearchBudget(v);
      this.budget.set(v, formatCredits(v));
      this.paintBudgetChips();
    });
    this.budgetChips = el('div.chips');
    for (const b of BUDGETS) {
      this.budgetChips.appendChild(
        button('chip', b.label, () => {
          this.economy()?.setResearchBudget(b.v);
          this.refresh();
        }, { title: `${formatCredits(b.v)} per month` }),
      );
    }
    this.body.appendChild(section('Funding', this.budget.root, this.budgetChips));

    // --- candidates ----------------------------------------------------------
    this.unlockedCount = el('span.tiny.muted', null, '');
    this.list = el('div', { style: 'display:flex;flex-direction:column;gap:6px' });
    this.body.appendChild(section('Next up', this.unlockedCount, this.list));

    this.unsub.push(bus.on('research:unlocked', () => this.refresh()));
  }

  refresh(): void {
    const st = researchStatus();

    if (st.def) {
      setText(this.targetGlyph, st.def.glyph);
      setText(this.targetName, st.def.name);
      setText(this.targetBlurb, st.def.blurb);
    } else {
      setText(this.targetGlyph, '🏁');
      setText(this.targetName, 'Everything is researched');
      setText(this.targetBlurb, 'The whole Luna Prime catalogue is open to you.');
    }
    this.progress.set(st.progress);
    setText(this.progressText, pct(st.progress));
    setText(
      this.eta,
      !st.def
        ? 'Nothing left on the board.'
        : st.budget <= 0
          ? 'Funding is paused — the lab is idle.'
          : `${formatCredits(Math.round(st.cost * (1 - st.progress)))} to go · about ${
              st.monthsRemaining < 1 ? 'less than a month' : `${Math.ceil(st.monthsRemaining)} months`
            } at this funding.`,
    );

    if (document.activeElement !== this.budget.input) {
      this.budget.set(state.research.budget, `${formatCredits(state.research.budget)}/mo`);
    }
    this.paintBudgetChips();

    setText(this.unlockedCount, `${state.unlocked.size} of ${state.unlocked.size + researchCandidates(state.unlocked).length} unlocked`);
    this.refreshList();
  }

  private paintBudgetChips(): void {
    const kids = this.budgetChips.children;
    for (let i = 0; i < kids.length && i < BUDGETS.length; i++) {
      setClass(kids[i] as HTMLElement, 'on', state.research.budget === BUDGETS[i].v);
    }
  }

  private refreshList(): void {
    const cands = researchCandidates(state.unlocked).slice(0, 14);
    const sig = `${state.research.targetId ?? ''}|${cands.map((c) => c.id).join(',')}`;
    if (sig === this.listSig) return;
    this.listSig = sig;

    clear(this.list);
    if (cands.length === 0) {
      this.list.appendChild(el('div.tiny.muted', null, 'Nothing left to discover. Go build something enormous.'));
      return;
    }
    for (const c of cands) this.list.appendChild(this.candidateRow(c));
  }

  private candidateRow(c: CatalogItem): HTMLElement {
    const active = state.research.targetId === c.id;
    const row = clickable(
      'row',
      () => {
        this.economy()?.setResearchTarget(c.id);
        this.listSig = '';
        this.refresh();
      },
      { title: c.blurb, style: 'border-radius:10px;cursor:pointer' },
    );

    row.appendChild(el('span', { style: 'font-size:18px' }, c.glyph));
    row.appendChild(
      el(
        'span.n',
        null,
        el('span', { style: 'display:block;font-weight:600' }, c.name),
        el('span.tiny.muted', null, `${TIER_NAMES[Math.min(c.tier, TIER_NAMES.length - 1)]}${isRide(c) ? ` · ${c.rideClass}` : ''}`),
      ),
    );
    row.appendChild(el('span.v.tiny', null, formatCredits(researchCostFor(c))));
    if (active) {
      row.style.background = 'rgba(79,214,255,.16)';
      row.style.boxShadow = 'inset 0 0 0 1px rgba(79,214,255,.5)';
    }
    return row;
  }

  override dispose(): void {
    for (const off of this.unsub) off();
    this.unsub = [];
    super.dispose();
  }
}
