/**
 * UIRoot — the HUD shell.
 *
 * Owns every piece of DOM chrome in the game and the one refresh loop that
 * feeds them. Three rules keep it cheap enough to sit in front of a 60 fps
 * renderer:
 *
 *  1. **Nothing is rebuilt per frame.** Widgets are constructed once and only
 *     written to, and every write goes through `setText`/`setClass`, which
 *     skip identical values so the browser never re-lays-out for nothing.
 *  2. **Refresh is throttled, not per-frame.** The top bar and inspector run
 *     at ~9 Hz — faster than the eye needs for a counter, far slower than the
 *     render loop. Only the placement hint and the toast timers are per-frame,
 *     because those track the pointer and real time.
 *  3. **`update()`, never `tick()`.** The HUD must stay alive and clickable
 *     while the game is paused, which is exactly what `update()` guarantees.
 *
 * Layout: a floating top bar; a bottom-centre build bar with a spring-up card
 * drawer; a right-hand inspector; left-hand panels for finance, staff,
 * research and objectives; a pinned goal tracker bottom-left; and toasts
 * bottom-right. Everything is `position: fixed` inside `#ui-root`, which is
 * `pointer-events: none` so the park stays draggable between panels.
 */
import { bus } from '@/core/events';
import { state } from '@/core/store';
import type { GameContext, System } from '@/core/system';

import { injectStyles, removeStyles } from './theme';
import { TopBar, type PanelId } from './TopBar';
import { BuildMenu } from './BuildMenu';
import { Inspector } from './Inspector';
import { Toasts } from './Toasts';
import { Tracker } from './Tracker';
import { MainMenu, SettingsSheet, menuAlreadySeen } from './MainMenu';
import { FinancePanel } from './FinancePanel';
import { StaffPanel } from './StaffPanel';
import { ResearchPanel } from './ResearchPanel';
import { ObjectivePanel } from './ObjectivePanel';
import type { Panel } from './Panel';

/** Seconds between full HUD refreshes. ~9 Hz reads as instant, costs nothing. */
const REFRESH_PERIOD = 0.11;

type SidePanelId = Exclude<PanelId, 'menu'>;

const HOTKEYS: Readonly<Record<string, PanelId>> = {
  KeyF: 'finance',
  KeyH: 'staff',
  KeyL: 'research',
  KeyO: 'objectives',
  KeyM: 'menu',
};

export class UISystem implements System {
  readonly name = 'ui';

  private host: HTMLElement | null = null;
  private topBar!: TopBar;
  private build!: BuildMenu;
  private inspector!: Inspector;
  private toasts!: Toasts;
  private tracker!: Tracker;
  private menu: MainMenu | null = null;
  private settings: SettingsSheet | null = null;

  private panels = new Map<SidePanelId, Panel>();
  private openPanel: SidePanelId | null = null;
  private ctx!: GameContext;

  private visible = true;
  private accum = 0;
  private lastPump = 0;
  private pumpTimer = 0;
  private unsub: Array<() => void> = [];
  private keyHandler: ((e: KeyboardEvent) => void) | null = null;
  private resizeHandler: (() => void) | null = null;

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  init(ctx: GameContext): void {
    this.ctx = ctx;
    injectStyles();

    const host = document.getElementById('ui-root');
    if (!host) {
      console.warn('[ui] #ui-root is missing — the HUD has nowhere to live');
      return;
    }
    this.host = host;

    this.tracker = new Tracker(() => this.togglePanel('objectives'));
    this.topBar = new TopBar((id) => this.onPanelButton(id));
    this.build = new BuildMenu();
    this.inspector = new Inspector();
    this.toasts = new Toasts();

    host.appendChild(this.topBar.root);
    host.appendChild(this.tracker.root);
    host.appendChild(this.build.root);
    host.appendChild(this.inspector.root);
    host.appendChild(this.toasts.root);

    // The title card only fronts a genuinely fresh session. A reload mid-play,
    // or the capture harness driving the sim, goes straight to the park.
    if (!menuAlreadySeen() && state.clock.elapsed < 30 && state.guests.size === 0) {
      this.menu = new MainMenu(() => {
        /* nothing extra to do — the overlay hides itself */
      });
      host.appendChild(this.menu.root);
    }

    // Opening a panel from elsewhere in the game (a toast, an objective).
    this.unsub.push(
      bus.on('select:entity', () => this.closePanelIfNarrow()),
      bus.on('select:guest', () => this.closePanelIfNarrow()),
      bus.on('research:unlocked', () => this.topBar.setBadge('research', true)),
      bus.on('economy:month', () => this.topBar.setBadge('finance', true)),
    );

    this.keyHandler = (e: KeyboardEvent): void => this.onKey(e);
    window.addEventListener('keydown', this.keyHandler);
    this.resizeHandler = (): void => this.syncNarrow();
    window.addEventListener('resize', this.resizeHandler);

    // Independent of the render loop — see `update()`.
    this.pumpTimer = window.setInterval(() => this.pump(), 110);

    // Escape hatch for art review and marketing captures: the HUD sits on top
    // of every vantage point the capture harness photographs, so give the
    // outside world a way to take it off without touching the game.
    //   window.__COSMIC_UI.setVisible(false)   or   ?nohud=1
    const handle = { setVisible: (v: boolean) => this.setVisible(v), isVisible: () => this.visible };
    (window as unknown as Record<string, unknown>).__COSMIC_UI = handle;
    try {
      if (new URLSearchParams(window.location.search).has('nohud')) this.setVisible(false);
    } catch {
      /* exotic URL — keep the HUD */
    }

    this.refresh();
  }

  /** Show or hide every piece of chrome at once. */
  setVisible(v: boolean): void {
    this.visible = v;
    if (this.host) this.host.style.display = v ? '' : 'none';
  }

  dispose(): void {
    if (this.pumpTimer) window.clearInterval(this.pumpTimer);
    this.pumpTimer = 0;
    if (this.keyHandler) window.removeEventListener('keydown', this.keyHandler);
    this.keyHandler = null;
    if (this.resizeHandler) window.removeEventListener('resize', this.resizeHandler);
    this.resizeHandler = null;
    for (const off of this.unsub) off();
    this.unsub = [];

    for (const p of this.panels.values()) p.dispose();
    this.panels.clear();
    this.settings?.dispose();
    this.settings = null;
    this.menu?.dispose();
    this.menu = null;

    this.topBar?.dispose();
    this.build?.dispose();
    this.inspector?.dispose();
    this.toasts?.dispose();
    this.tracker?.dispose();

    delete (window as unknown as Record<string, unknown>).__COSMIC_UI;
    if (this.host) this.host.style.display = '';
    removeStyles();
    this.host = null;
  }

  // -------------------------------------------------------------------------
  // Panels
  // -------------------------------------------------------------------------

  private onPanelButton(id: PanelId): void {
    if (id === 'menu') {
      this.toggleSettings();
      return;
    }
    if (id === 'objectives') this.tracker.show();
    this.togglePanel(id);
  }

  private togglePanel(id: SidePanelId): void {
    if (this.openPanel === id) {
      this.closePanel();
      return;
    }
    this.closePanel();
    const panel = this.panelFor(id);
    this.openPanel = id;
    this.host?.appendChild(panel.root);
    panel.onShow();
    this.topBar.setBadge(id, false);
    this.topBar.setActive(new Set<PanelId>([id]));
    this.syncNarrow();
  }

  private closePanel(): void {
    if (!this.openPanel) return;
    this.panels.get(this.openPanel)?.root.remove();
    this.openPanel = null;
    this.topBar.setActive(new Set<PanelId>());
    this.syncNarrow();
  }

  /** Phone width: the inspector and a side panel cannot both have the screen. */
  private get narrow(): boolean {
    return window.innerWidth < 820;
  }

  private closePanelIfNarrow(): void {
    if (this.narrow) this.closePanel();
  }

  /** Tuck the inspector away while a panel owns a phone-sized screen. */
  private syncNarrow(): void {
    this.inspector.root.style.display = this.narrow && this.openPanel ? 'none' : '';
  }

  private panelFor(id: SidePanelId): Panel {
    let p = this.panels.get(id);
    if (p) return p;
    switch (id) {
      case 'finance':
        p = new FinancePanel(this.ctx, () => this.closePanel());
        break;
      case 'staff':
        p = new StaffPanel(() => this.closePanel());
        break;
      case 'research':
        p = new ResearchPanel(this.ctx, () => this.closePanel());
        break;
      default:
        p = new ObjectivePanel(() => this.closePanel());
        break;
    }
    this.panels.set(id, p);
    return p;
  }

  private toggleSettings(): void {
    if (this.settings) {
      this.settings.dispose();
      this.settings = null;
      this.topBar.setActive(this.openPanel ? new Set<PanelId>([this.openPanel]) : new Set<PanelId>());
      return;
    }
    this.settings = new SettingsSheet(() => {
      this.settings?.dispose();
      this.settings = null;
      this.topBar.setActive(this.openPanel ? new Set<PanelId>([this.openPanel]) : new Set<PanelId>());
    });
    this.host?.appendChild(this.settings.root);
    const active = new Set<PanelId>(['menu']);
    if (this.openPanel) active.add(this.openPanel);
    this.topBar.setActive(active);
  }

  // -------------------------------------------------------------------------
  // Keyboard
  // -------------------------------------------------------------------------

  private onKey(e: KeyboardEvent): void {
    if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;

    if (e.code === 'Escape') {
      if (this.settings) {
        this.settings.dispose();
        this.settings = null;
        return;
      }
      if (this.openPanel) {
        this.closePanel();
        return;
      }
      return; // Input owns the rest of Escape.
    }

    const id = HOTKEYS[e.code];
    if (!id) return;
    e.preventDefault();
    this.onPanelButton(id);
  }

  // -------------------------------------------------------------------------
  // Frame
  // -------------------------------------------------------------------------

  /**
   * Real seconds — the HUD keeps running while the simulation is paused.
   *
   * This delegates to the same pump as the interval below rather than doing
   * the work itself: a browser is free to stop calling `requestAnimationFrame`
   * whenever it decides the page is not visible (a background tab, or a
   * headless capture between composites), and a clock that stops ticking
   * because nobody is looking at the canvas is a bug the player would notice
   * the moment they came back.
   */
  update(_dt: number, _ctx: GameContext): void {
    if (!this.host) return;
    this.pump();
  }

  /**
   * One HUD step, on its own real-time clock. Safe to call at any rate: the
   * per-frame work is pointer-following only, and the expensive refresh is
   * behind a fixed accumulator.
   */
  private pump(): void {
    if (!this.host) return;
    const now = performance.now();
    const dt = this.lastPump > 0 ? Math.min(0.5, (now - this.lastPump) / 1000) : 0;
    this.lastPump = now;

    this.menu?.update();
    this.toasts.update(dt);
    // The placement hint follows the pointer, so it cannot be throttled.
    this.build.refresh();

    this.accum += dt;
    if (this.accum < REFRESH_PERIOD) return;
    this.accum = 0;
    this.refresh();
  }

  private refresh(): void {
    this.topBar.refresh();
    this.inspector.refresh();
    this.tracker.refresh();
    if (this.openPanel) this.panels.get(this.openPanel)?.refresh();
  }
}
