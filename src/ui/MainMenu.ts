/**
 * Main menu / world select, and the settings + save sheet behind it.
 *
 * Luna Prime is the only playable world in v1; the other four biomes are
 * listed as locked previews so the shape of the game is visible from the first
 * screen. Locked cards say what they are and when they arrive rather than
 * simply refusing to be clicked.
 *
 * The menu deliberately steps aside on its own once play is under way — the
 * capture harness and any resumed session drive the simulation directly, and a
 * title card frozen over a running park would be a bug, not a feature.
 */
import { bus, toast } from '@/core/events';
import { state } from '@/core/store';
import { QUALITY_PRESETS, type QualitySettings } from '@/core/types';

import { deleteSave, listSaveDetails, loadGame, saveGame, type SaveMeta } from '@/sim/Save';

import { button, clear, clickable, el, setClass } from './dom';

interface WorldPreview {
  id: string;
  name: string;
  tagline: string;
  colour: string;
  glow: string;
  unlocked: boolean;
  status: string;
}

const WORLDS: readonly WorldPreview[] = [
  {
    id: 'luna-prime',
    name: 'Luna Prime',
    tagline: 'An airless crystal moon under a banded gas giant. Neon boardwalk, hard black shadows.',
    colour: 'radial-gradient(circle at 32% 28%, #8fa2d8, #3a3752 62%, #16142a)',
    glow: '#4fd6ff',
    unlocked: true,
    status: 'Play',
  },
  {
    id: 'ember-reach',
    name: 'Ember Reach',
    tagline: 'Ash plains and lava chimneys. Rides you feel in your teeth.',
    colour: 'radial-gradient(circle at 32% 28%, #ffb26b, #c4442a 60%, #40130c)',
    glow: '#ff7a29',
    unlocked: false,
    status: 'Coming soon',
  },
  {
    id: 'tidal-deep',
    name: 'Tidal Deep',
    tagline: 'A drowned world of bioluminous reefs, built on floating pontoons.',
    colour: 'radial-gradient(circle at 32% 28%, #6ff0e0, #1a7f96 60%, #06232e)',
    glow: '#4ff0c1',
    unlocked: false,
    status: 'Coming soon',
  },
  {
    id: 'verdant-halo',
    name: 'Verdant Halo',
    tagline: 'A ringworld garden. Endless summer, and a horizon that curves upward.',
    colour: 'radial-gradient(circle at 32% 28%, #c8ff9a, #4c9c3f 60%, #123010)',
    glow: '#9dff6b',
    unlocked: false,
    status: 'Coming soon',
  },
  {
    id: 'storm-crown',
    name: 'Storm Crown',
    tagline: 'Sky platforms in the cloud tops of a hurricane world.',
    colour: 'radial-gradient(circle at 32% 28%, #d9c6ff, #6f45c8 60%, #1d1140)',
    glow: '#ff4fd8',
    unlocked: false,
    status: 'Coming soon',
  },
];

const PRESETS: ReadonlyArray<QualitySettings['preset']> = ['low', 'medium', 'high', 'ultra'];

const SESSION_KEY = 'cosmic.menu.seen';

// ---------------------------------------------------------------------------

export class MainMenu {
  readonly root: HTMLElement;

  private visible = true;
  private sheet: SettingsSheet | null = null;
  private onDismiss: () => void;
  private resumeSpeed: 0 | 1 | 2 | 4;
  private unsub: Array<() => void> = [];

  constructor(onDismiss: () => void) {
    this.onDismiss = onDismiss;
    this.root = el('div.cx-menu');
    this.build();

    // A title card over a running park would be a bug. Hold the clock while
    // the menu is up and hand the player's speed back when they press play.
    this.resumeSpeed = state.clock.speed === 0 ? 1 : state.clock.speed;
    this.setSpeed(0);

    // Anything that can only happen once play is genuinely under way takes the
    // menu down by itself. The capture harness drives the simulation directly
    // rather than clicking Play, and software-rasterised frames are far too
    // sparse to rely on a per-frame check alone.
    this.unsub.push(
      bus.on('guest:spawned', () => this.dismiss()),
      bus.on('camera:focus', () => this.dismiss()),
      bus.on('state:reloaded', () => this.dismiss()),
    );
  }

  private setSpeed(s: 0 | 1 | 2 | 4): void {
    state.clock.speed = s;
    bus.emit('clock:speed', { speed: s });
  }

  /** True once the player (or the running simulation) has moved past the title. */
  get open(): boolean {
    return this.visible;
  }

  private build(): void {
    const r = this.root;

    r.appendChild(
      el(
        'div.wordmark',
        null,
        el('h1', null, 'Cosmic Theme Park'),
        el('p', null, 'Build a carnival on somebody else’s moon'),
      ),
    );

    const grid = el('div.worlds');
    for (const w of WORLDS) grid.appendChild(this.worldCard(w));
    r.appendChild(grid);

    const actions = el('div.menu-actions');
    actions.appendChild(button('btn primary', '▶  Play Luna Prime', () => this.dismiss()));
    const saves = listSaveDetails();
    if (saves.length > 0) {
      actions.appendChild(
        button('btn', '📂  Continue', () => {
          const newest = saves[0];
          if (loadGame(newest.slot)) this.dismiss();
        }),
      );
    }
    actions.appendChild(button('btn', '⚙  Settings & saves', () => this.openSheet()));
    r.appendChild(actions);

    r.appendChild(
      el(
        'div.foot',
        null,
        'Drag to look around · scroll to zoom · space pauses · R rotates what you are placing',
      ),
    );
  }

  private worldCard(w: WorldPreview): HTMLElement {
    const orb = el('div.orb');
    orb.style.background = w.colour;
    orb.style.color = w.glow;

    const card = clickable(
      `world ${w.unlocked ? 'open' : 'lock'}`,
      () => {
        if (w.unlocked) this.dismiss();
        else toast(`${w.name} is still under construction. Luna Prime first!`, 'info');
      },
      { title: w.tagline },
    );
    card.appendChild(orb);
    card.appendChild(el('b', null, w.name));
    card.appendChild(el('p', null, w.tagline));
    card.appendChild(el('div.st', null, w.unlocked ? `▶ ${w.status}` : `🔒 ${w.status}`));
    return card;
  }

  private openSheet(): void {
    if (this.sheet) return;
    this.sheet = new SettingsSheet(() => {
      this.sheet?.dispose();
      this.sheet = null;
    });
    this.root.appendChild(this.sheet.root);
  }

  /** Fade the menu out and hand control back to the game. */
  dismiss(): void {
    if (!this.visible) return;
    this.visible = false;
    for (const off of this.unsub) off();
    this.unsub = [];
    if (state.clock.speed === 0) this.setSpeed(this.resumeSpeed);
    try {
      window.sessionStorage?.setItem(SESSION_KEY, '1');
    } catch {
      /* private browsing — the menu simply reappears on reload */
    }
    this.root.classList.add('out');
    window.setTimeout(() => {
      this.root.style.display = 'none';
      this.root.classList.remove('out');
    }, 320);
    this.onDismiss();
  }

  /** Called every frame — a simulation that is clearly running dismisses us. */
  update(): void {
    if (!this.visible) return;
    if (state.clock.elapsed > 240 || state.guests.size > 0) this.dismiss();
  }

  dispose(): void {
    for (const off of this.unsub) off();
    this.unsub = [];
    this.sheet?.dispose();
    this.sheet = null;
    this.root.remove();
  }
}

/** True if the title card has already been shown this browser session. */
export function menuAlreadySeen(): boolean {
  try {
    return window.sessionStorage?.getItem(SESSION_KEY) === '1';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Settings + saves
// ---------------------------------------------------------------------------

export class SettingsSheet {
  readonly root: HTMLElement;

  private presetChips: HTMLElement;
  private detail: HTMLElement;
  private slots: HTMLElement;

  constructor(private readonly onClose: () => void) {
    this.presetChips = el('div.chips');
    this.detail = el('div.tiny.muted');
    this.slots = el('div', { style: 'display:flex;flex-direction:column;gap:8px' });

    for (const p of PRESETS) {
      this.presetChips.appendChild(
        button('chip', p[0].toUpperCase() + p.slice(1), () => this.setPreset(p), {
          title: `${QUALITY_PRESETS[p].maxGuests} guests · shadows ${QUALITY_PRESETS[p].shadows ? 'on' : 'off'}`,
        }),
      );
    }

    const sheet = el(
      'div.cx-sheet.glass',
      null,
      el(
        'header',
        null,
        el('h2', null, 'Settings & saves'),
        button('x', '✕', () => this.close(), { title: 'Close' }),
      ),
      el(
        'div.body.cx-scroll',
        null,
        el('div.sect', null, el('div.lab', null, 'Graphics quality'), this.presetChips, this.detail),
        el('div.sect', null, el('div.lab', null, 'Save slots'), this.slots),
      ),
    );

    this.root = el('div.cx-modal', null, sheet);
    this.root.addEventListener('click', (e) => {
      if (e.target === this.root) this.close();
    });

    this.paintPresets();
    this.paintSlots();
  }

  private close(): void {
    this.onClose();
  }

  private setPreset(p: QualitySettings['preset']): void {
    state.quality = { ...QUALITY_PRESETS[p] };
    bus.emit('quality:changed', { preset: p });
    this.paintPresets();
  }

  private paintPresets(): void {
    const kids = this.presetChips.children;
    for (let i = 0; i < kids.length; i++) setClass(kids[i] as HTMLElement, 'on', PRESETS[i] === state.quality.preset);
    const q = state.quality;
    this.detail.textContent =
      `Up to ${q.maxGuests} guests · shadows ${q.shadows ? `${q.shadowMapSize}px` : 'off'} · ` +
      `bloom ${q.bloom ? 'on' : 'off'} · ambient occlusion ${q.ssao ? 'on' : 'off'}`;
  }

  private paintSlots(): void {
    clear(this.slots);
    const details = new Map<number, SaveMeta>(listSaveDetails().map((m) => [m.slot, m]));
    for (const slot of [0, 1, 2, 3]) {
      const meta = details.get(slot);
      const name = slot === 0 ? 'Autosave' : `Slot ${slot}`;
      const row = el(
        'div.slot',
        null,
        el(
          'div.t',
          null,
          el('b', null, meta ? meta.name : name),
          el('span', null, meta ? `${meta.parkDate} · ₡${Math.round(meta.cash).toLocaleString('en-US')}` : 'Empty'),
        ),
      );
      if (slot !== 0) {
        row.appendChild(
          button('btn sm', 'Save', () => {
            if (saveGame(slot, `${name} — Luna Prime`)) this.paintSlots();
          }),
        );
      }
      row.appendChild(
        button('btn sm cyan', 'Load', () => {
          if (loadGame(slot)) this.close();
        }, meta ? {} : { disabled: 'true' }),
      );
      if (meta && slot !== 0) {
        row.appendChild(
          button('btn sm danger', '🗑', () => {
            deleteSave(slot);
            this.paintSlots();
          }, { title: 'Delete this save', style: 'width:44px;padding:0' }),
        );
      }
      this.slots.appendChild(row);
    }
  }

  dispose(): void {
    this.root.remove();
  }
}
