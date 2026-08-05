/**
 * Objectives panel — the campaign ladder, with a progress bar per goal.
 *
 * There is no failure state anywhere in this game, so nothing here is ever
 * red, nothing counts down, and nothing scolds. Completed goals stay on the
 * list as a record of the run and get a green tick plus a one-off celebration
 * pulse the first time the player sees them finished.
 */
import { state } from '@/core/store';
import { bus } from '@/core/events';
import type { Objective } from '@/core/types';

import { campaignProgress, currentTutorialStep, isTutorialObjective } from '@/sim/Objectives';

import { bar, clear, el, pct, setText, type Bar } from './dom';
import { Panel, section } from './Panel';

interface Row {
  root: HTMLElement;
  bar: Bar;
  pct: HTMLElement;
  done: boolean;
}

export class ObjectivePanel extends Panel {
  private overallBar!: Bar;
  private overallText!: HTMLElement;
  private tutorialHost!: HTMLElement;
  private list!: HTMLElement;
  private rows = new Map<string, Row>();
  private listSig = '';
  private celebrated = new Set<string>();
  private unsub: Array<() => void> = [];

  constructor(onClose: () => void) {
    super('🎯', 'Objectives', onClose);
  }

  protected build(): void {
    this.overallBar = bar('', '#ff7a29', 9);
    this.overallText = el('span.v.num', null, '0%');
    this.body.appendChild(
      section(
        'Campaign',
        el(
          'div.need',
          null,
          el('div.hd', null, el('span.n', null, 'Luna Prime progress'), this.overallText),
          this.overallBar.root,
        ),
      ),
    );

    this.tutorialHost = el('div');
    this.body.appendChild(this.tutorialHost);

    this.list = el('div', { style: 'display:flex;flex-direction:column;gap:6px' });
    this.body.appendChild(section('Goals', this.list));

    this.unsub.push(bus.on('objective:update', () => this.refresh()));
  }

  refresh(): void {
    const p = campaignProgress();
    this.overallBar.set(p);
    setText(this.overallText, pct(p));

    this.refreshTutorial();
    this.refreshList();
  }

  private refreshTutorial(): void {
    const step = currentTutorialStep();
    if (!step) {
      if (this.tutorialHost.firstChild) clear(this.tutorialHost);
      return;
    }
    let card = this.tutorialHost.firstElementChild as HTMLElement | null;
    if (!card) {
      clear(this.tutorialHost);
      card = el(
        'div.sect',
        null,
        el('div.lab', null, 'First steps'),
        el(
          'div',
          {
            style:
              'padding:11px 13px;border-radius:14px;background:linear-gradient(180deg,rgba(255,122,41,.16),rgba(255,122,41,.04));' +
              'border:1px solid rgba(255,122,41,.34);display:flex;flex-direction:column;gap:7px',
          },
          el('div', { style: 'font-size:13.5px;line-height:1.4' }, ''),
          el('div.track', { style: 'height:6px' }, el('i', { style: 'background:#ff7a29;width:0%' })),
        ),
      );
      this.tutorialHost.appendChild(card);
    }
    const box = card.lastElementChild as HTMLElement;
    setText(box.firstElementChild as HTMLElement, step.text);
    const fill = (box.lastElementChild as HTMLElement).firstElementChild as HTMLElement;
    fill.style.width = pct(step.progress);
  }

  private refreshList(): void {
    const objs = state.objectives.filter((o) => !isTutorialObjective(o.id));
    const sig = objs.map((o) => `${o.id}:${o.complete ? 1 : 0}`).join('|');
    if (sig !== this.listSig) {
      this.listSig = sig;
      clear(this.list);
      this.rows.clear();
      if (objs.length === 0) {
        this.list.appendChild(el('div.tiny.muted', null, 'The campaign board fills in as the park grows.'));
      }
      for (const o of objs) {
        const row = this.makeRow(o);
        this.rows.set(o.id, row);
        this.list.appendChild(row.root);
      }
    }

    for (const o of objs) {
      const row = this.rows.get(o.id);
      if (!row) continue;
      row.bar.set(o.complete ? 1 : o.progress, o.complete ? '#4ff0c1' : '#4fd6ff');
      setText(row.pct, o.complete ? 'Done' : pct(o.progress));
      if (o.complete && !this.celebrated.has(o.id)) {
        this.celebrated.add(o.id);
        row.root.classList.add('celebrate');
        window.setTimeout(() => row.root.classList.remove('celebrate'), 2400);
      }
    }
  }

  private makeRow(o: Objective): Row {
    const b = bar('', '#4fd6ff', 5);
    const p = el('span.pc', null, '0%');
    const root = el(
      `div.obj${o.complete ? '.done' : ''}`,
      null,
      el('div.t', null, el('span.c', null, o.complete ? '✓' : ''), el('span', null, o.text), p),
      b.root,
    );
    return { root, bar: b, pct: p, done: o.complete };
  }

  override dispose(): void {
    for (const off of this.unsub) off();
    this.unsub = [];
    super.dispose();
  }
}
