/**
 * The pinned goal card, bottom-left.
 *
 * While the tutorial chain is running it shows the current step in warm orange
 * with a short "what to do" line — that *is* the tutorial overlay: a small,
 * dismissible card that never darkens the screen, never blocks a click, and
 * never advances on a timer, so a child who wanders off to look at the gas
 * giant comes back to exactly where they were.
 *
 * Once the tutorial is done it quietly becomes the campaign tracker, showing
 * the nearest unfinished objective and its progress.
 */
import { bus } from '@/core/events';
import { state } from '@/core/store';

import { currentTutorialStep, isTutorialObjective } from '@/sim/Objectives';

import { bar, button, el, pct, setClass, setText, type Bar } from './dom';

/** Warm, concrete instructions keyed by tutorial objective id. */
const TUTORIAL_HELP: Record<string, string> = {
  'tut-path': 'Tap Paths at the bottom, then drag along the ground from the gate.',
  'tut-ride': 'Tap Rides, pick something gentle, and drop it beside your walkway.',
  'tut-shop': 'Tap Shops and put a snack stall where the crowd walks past.',
  'tut-janitor': 'Tap the 👷 button up top, then the + beside Janitor.',
  'tut-guests': 'Nothing left to do but press play and watch them arrive.',
};

function helpFor(id: string): string {
  return TUTORIAL_HELP[id] ?? 'Take as long as you like — nothing here can be failed.';
}

export class Tracker {
  readonly root: HTMLElement;

  private title: HTMLElement;
  private text: HTMLElement;
  private help: HTMLElement;
  private bar: Bar;
  private pctText: HTMLElement;
  private hidden = false;
  private lastId = '';
  private unsub: Array<() => void> = [];

  constructor(private readonly onOpenObjectives: () => void) {
    this.title = el('b', null, 'First steps');
    this.text = el('div.txt', null, '');
    this.help = el('div.tiny.muted', { style: 'line-height:1.4' }, '');
    this.bar = bar('', '#ff7a29', 5);
    this.pctText = el('span.pc', null, '');

    this.root = el(
      'div.cx-track-card.glass.tut',
      null,
      el(
        'div.hd',
        null,
        el('span.g', null, '🎯'),
        this.title,
        this.pctText,
        button('x', '✕', () => this.hide(), { title: 'Hide the tracker' }),
      ),
      this.text,
      this.help,
      this.bar.root,
    );

    this.root.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('.x')) return;
      this.onOpenObjectives();
    });
    this.root.style.cursor = 'pointer';

    this.unsub.push(bus.on('state:reloaded', () => { this.hidden = false; this.lastId = ''; }));
  }

  private hide(): void {
    this.hidden = true;
    this.root.style.display = 'none';
  }

  /** Bring the card back — the top bar's objectives button does this. */
  show(): void {
    this.hidden = false;
    this.root.style.display = '';
  }

  refresh(): void {
    if (this.hidden) return;

    const tut = currentTutorialStep();
    const target =
      tut ?? state.objectives.find((o) => !o.complete && !isTutorialObjective(o.id)) ?? null;

    if (!target) {
      this.root.style.display = 'none';
      return;
    }
    this.root.style.display = '';

    if (target.id !== this.lastId) {
      this.lastId = target.id;
      setClass(this.root, 'tut', tut !== null);
      setText(this.title, tut ? 'First steps' : 'Next goal');
      setText(this.text, target.text);
      setText(this.help, tut ? helpFor(target.id) : 'Click for the whole campaign board.');
      this.bar.set(target.progress, tut ? '#ff7a29' : '#4fd6ff');
    }
    this.bar.set(target.progress, tut ? '#ff7a29' : '#4fd6ff');
    setText(this.pctText, pct(target.progress));
  }

  dispose(): void {
    for (const off of this.unsub) off();
    this.unsub = [];
    this.root.remove();
  }
}
