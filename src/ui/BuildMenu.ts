/**
 * Build menu — the bottom bar the player spends most of their time in.
 *
 * A row of category tabs sits on the bottom edge; picking one springs a drawer
 * of cards up above it. Cards are deliberately chunky: a big glyph, the name,
 * the price, and for rides three little excitement/intensity/nausea bars that
 * a child can read as "how wild is it" without knowing what the words mean.
 *
 * Un-researched items are still shown — greyed, with the tier name attached —
 * because seeing what is coming is half the fun of a research tree. Clicking
 * one explains itself rather than doing nothing.
 *
 * Above the drawer floats a live placement hint fed by `hoverMessage()`, so
 * "you cannot build there" is answered where the player is already looking.
 */
import { formatCredits } from '@/core/clock';
import { bus, toast } from '@/core/events';
import { state } from '@/core/store';
import {
  isRide,
  isScenery,
  isShop,
  type BuildCategory,
  type CatalogItem,
  type SurfaceKind,
  type ToolMode,
} from '@/core/types';

import { CATALOG, TIER_NAMES } from '@/build/Catalog';
import { brushSize, hoverMessage, hoverTile, hoverValid } from '@/build/BuildController';

import { bar, button, clear, clickable, el, setClass, setText } from './dom';

type TabId = BuildCategory | 'demolish';

interface TabDef {
  id: TabId;
  glyph: string;
  label: string;
  blurb: string;
}

const TABS: readonly TabDef[] = [
  { id: 'path', glyph: '🛣️', label: 'Paths', blurb: 'Walkways and queue rails. Guests only go where a path goes.' },
  { id: 'ride', glyph: '🎢', label: 'Rides', blurb: 'The reason anybody bought a ticket.' },
  { id: 'shop', glyph: '🍔', label: 'Shops', blurb: 'Food, drink and things to take home.' },
  { id: 'facility', glyph: '🚻', label: 'Facilities', blurb: 'Restrooms, first aid and information.' },
  { id: 'scenery', glyph: '🌿', label: 'Scenery', blurb: 'Beauty raises the ratings of everything nearby.' },
  { id: 'terrain', glyph: '⛰️', label: 'Terrain', blurb: 'Reshape and repaint the moon itself.' },
];

interface TerrainTool {
  op: 'raise' | 'lower' | 'level' | 'paint';
  surface?: SurfaceKind;
  name: string;
  glyph: string;
  blurb: string;
}

const TERRAIN_TOOLS: readonly TerrainTool[] = [
  { op: 'raise', name: 'Raise Ground', glyph: '⬆️', blurb: 'Push the regolith up into hills.' },
  { op: 'lower', name: 'Lower Ground', glyph: '⬇️', blurb: 'Scoop out craters and basins.' },
  { op: 'level', name: 'Level Off', glyph: '▬', blurb: 'Flatten everything to the first height you click.' },
  { op: 'paint', surface: 'regolith', name: 'Regolith', glyph: '🟤', blurb: 'The default violet moon dust.' },
  { op: 'paint', surface: 'plaza', name: 'Plaza Deck', glyph: '⬜', blurb: 'Developed park ground.' },
  { op: 'paint', surface: 'crystal', name: 'Crystal Shelf', glyph: '💎', blurb: 'Glowing cyan crystal.' },
  { op: 'paint', surface: 'basalt', name: 'Basalt', glyph: '⬛', blurb: 'Dark volcanic rock.' },
  { op: 'paint', surface: 'ice', name: 'Ice Field', glyph: '🧊', blurb: 'Frozen volatile deposit.' },
  { op: 'paint', surface: 'water', name: 'Methane Pool', glyph: '🌊', blurb: 'Dark teal liquid methane.' },
];

const RATING_KEYS: ReadonlyArray<{ k: string; colour: string; title: string }> = [
  { k: 'E', colour: '#ffd166', title: 'Excitement' },
  { k: 'I', colour: '#ff3b57', title: 'Intensity' },
  { k: 'N', colour: '#4ff0c1', title: 'Nausea' },
];

function categoryOf(tab: TabId): BuildCategory | null {
  return tab === 'demolish' ? null : tab;
}

/** One-word class label under a ride's name. */
function subtitleFor(item: CatalogItem): string {
  if (isRide(item)) return item.rideClass;
  if (isShop(item)) return item.good;
  if (isScenery(item)) return 'scenery';
  return 'walkway';
}

export class BuildMenu {
  readonly root: HTMLElement;

  private tabsRow: HTMLElement;
  private drawer: HTMLElement | null = null;
  private grid: HTMLElement | null = null;
  private drawerBlurb: HTMLElement | null = null;
  private hint: HTMLElement | null = null;

  private tabButtons = new Map<TabId, HTMLButtonElement>();
  private cardNodes = new Map<string, HTMLElement>();

  private openTab: TabId | null = null;
  private selectedId: string | null = null;
  private lastHint = '';
  private unsub: Array<() => void> = [];

  constructor() {
    this.root = el('div.cx-build');
    this.tabsRow = el('div.cx-tabs.glass');
    this.buildTabs();
    this.root.appendChild(this.tabsRow);

    this.unsub.push(
      bus.on('tool:changed', (t) => this.onToolChanged(t)),
      bus.on('research:unlocked', () => this.rebuildGrid()),
      bus.on('state:reloaded', () => this.rebuildGrid()),
    );
  }

  // -------------------------------------------------------------------------
  // Tabs
  // -------------------------------------------------------------------------

  private buildTabs(): void {
    for (const t of TABS) {
      const b = button('', null, () => this.toggleTab(t.id), { title: t.blurb });
      b.appendChild(el('span.g', null, t.glyph));
      b.appendChild(el('span.t', null, t.label));
      this.tabButtons.set(t.id, b);
      this.tabsRow.appendChild(b);
    }
    this.tabsRow.appendChild(el('div.tsep'));
    const dem = button('', null, () => this.pickDemolish(), {
      title: 'Sell a ride, shop or piece of scenery back (Delete)',
    });
    dem.appendChild(el('span.g', null, '💥'));
    dem.appendChild(el('span.t', null, 'Demolish'));
    this.tabButtons.set('demolish', dem);
    this.tabsRow.appendChild(dem);
  }

  private toggleTab(id: TabId): void {
    if (this.openTab === id) {
      this.closeDrawer();
      bus.emit('tool:changed', { kind: 'inspect' });
      return;
    }
    this.openTab = id;
    this.paintTabs();
    this.showDrawer();
  }

  private pickDemolish(): void {
    this.closeDrawer();
    bus.emit('tool:changed', { kind: 'demolish' });
  }

  private paintTabs(): void {
    for (const [id, node] of this.tabButtons) {
      const active =
        id === 'demolish' ? state.tool.kind === 'demolish' : this.openTab === id;
      setClass(node, 'on', active);
    }
  }

  // -------------------------------------------------------------------------
  // Drawer
  // -------------------------------------------------------------------------

  private showDrawer(): void {
    if (!this.drawer) {
      this.grid = el('div.cx-grid.cx-scroll');
      this.drawerBlurb = el('p');
      this.drawer = el(
        'div.cx-drawer.glass',
        null,
        el('div.head', null, el('h3'), this.drawerBlurb),
        this.grid,
      );
      this.root.insertBefore(this.drawer, this.tabsRow);
    }
    this.rebuildGrid();
  }

  private closeDrawer(): void {
    this.openTab = null;
    this.drawer?.remove();
    this.drawer = null;
    this.grid = null;
    this.drawerBlurb = null;
    this.cardNodes.clear();
    this.paintTabs();
  }

  private rebuildGrid(): void {
    const grid = this.grid;
    const tab = this.openTab;
    if (!grid || !tab) return;

    const def = TABS.find((t) => t.id === tab);
    const head = this.drawer?.querySelector('h3');
    if (head) setText(head as HTMLElement, def ? def.label : 'Build');
    if (this.drawerBlurb) setText(this.drawerBlurb, def ? def.blurb : '');

    clear(grid);
    this.cardNodes.clear();

    if (tab === 'terrain') {
      for (const t of TERRAIN_TOOLS) this.addTerrainCard(grid, t);
      return;
    }

    const cat = categoryOf(tab);
    if (!cat) return;
    const items = CATALOG.filter((c) => c.category === cat);
    // Cheapest first inside a tier — the natural order to grow a park in.
    const sorted = items.slice().sort((a, b) => a.tier - b.tier || a.cost - b.cost);
    for (const item of sorted) this.addCard(grid, item);
  }

  private addCard(grid: HTMLElement, item: CatalogItem): void {
    const unlocked = state.unlocked.has(item.id);
    const tierName = TIER_NAMES[Math.min(item.tier, TIER_NAMES.length - 1)];

    const parts: HTMLElement[] = [
      el(
        'div.top',
        null,
        el('span.glyph', null, item.glyph),
        el(
          'div',
          { style: 'min-width:0;flex:1 1 auto' },
          el('div.nm', null, item.name),
          el('div.tag', null, subtitleFor(item)),
        ),
      ),
    ];

    if (isRide(item)) {
      const bars = el('div.bars');
      const vals = [item.excitement, item.intensity, item.nausea];
      for (let i = 0; i < RATING_KEYS.length; i++) {
        const k = RATING_KEYS[i];
        const b = bar(k.k, k.colour);
        b.set(vals[i] / 10);
        b.root.title = `${k.title} ${vals[i].toFixed(1)} / 10`;
        bars.appendChild(b.root);
      }
      parts.push(bars);
    } else if (isScenery(item)) {
      const bars = el('div.bars');
      const b = bar('B', '#ff4fd8');
      b.set(item.beauty);
      b.root.title = `Beauty ${item.beauty.toFixed(2)} over ${item.beautyRadius} tiles`;
      bars.appendChild(b.root);
      parts.push(bars);
    }

    parts.push(
      unlocked
        ? el('div.cost', null, formatCredits(item.cost))
        : el('div.lock', null, '🔒 ', tierName),
    );

    const card = clickable(
      'card',
      () => {
        if (!unlocked) {
          toast(`${item.name} needs ${tierName} research first. Set it as the lab's target!`, 'info');
          return;
        }
        this.select(item);
      },
      { title: item.blurb },
    );
    for (const p of parts) card.appendChild(p);

    setClass(card, 'locked', !unlocked);
    setClass(card, 'poor', unlocked && state.economy.cash < item.cost);
    setClass(card, 'on', this.selectedId === item.id);
    this.cardNodes.set(item.id, card);
    grid.appendChild(card);
  }

  private addTerrainCard(grid: HTMLElement, t: TerrainTool): void {
    const id = `terrain:${t.op}:${t.surface ?? ''}`;
    const card = clickable(
      'card',
      () => {
        this.selectedId = id;
        this.paintCards();
        bus.emit('tool:changed', { kind: 'terrain', op: t.op, surface: t.surface });
      },
      { title: `${t.blurb}  ·  [ and ] resize the brush` },
    );
    card.appendChild(
      el(
        'div.top',
        null,
        el('span.glyph', null, t.glyph),
        el(
          'div',
          { style: 'min-width:0;flex:1 1 auto' },
          el('div.nm', null, t.name),
          el('div.tag', null, t.op === 'paint' ? 'surface' : 'sculpt'),
        ),
      ),
    );
    card.appendChild(el('div.cost', { style: 'color:var(--cyan)' }, `Brush ${brushSize()}`));
    setClass(card, 'on', this.selectedId === id);
    this.cardNodes.set(id, card);
    grid.appendChild(card);
  }

  private select(item: CatalogItem): void {
    this.selectedId = item.id;
    this.paintCards();
    if (item.category === 'path') bus.emit('tool:changed', { kind: 'path', defId: item.id });
    else bus.emit('tool:changed', { kind: 'place', defId: item.id, rotation: 0 });
  }

  private paintCards(): void {
    for (const [id, node] of this.cardNodes) setClass(node, 'on', this.selectedId === id);
  }

  // -------------------------------------------------------------------------
  // Tool sync — the tool can also change from a hotkey or another panel.
  // -------------------------------------------------------------------------

  private onToolChanged(tool: ToolMode): void {
    if (tool.kind === 'place' || tool.kind === 'path') this.selectedId = tool.defId;
    else if (tool.kind === 'terrain') this.selectedId = `terrain:${tool.op}:${tool.surface ?? ''}`;
    else this.selectedId = null;
    this.paintCards();
    this.paintTabs();
  }

  /** Open the drawer on a given category — used by the tutorial's nudges. */
  openCategory(cat: BuildCategory): void {
    this.openTab = cat;
    this.paintTabs();
    this.showDrawer();
  }

  // -------------------------------------------------------------------------
  // Placement hint
  // -------------------------------------------------------------------------

  refresh(): void {
    const tool = state.tool;
    const wants =
      tool.kind === 'place' || tool.kind === 'path' || tool.kind === 'demolish' || tool.kind === 'terrain';

    if (!wants) {
      this.setHint('', false, false);
      return;
    }

    const tile = hoverTile();
    const msg = hoverMessage();
    if (!tile) {
      this.setHint(
        tool.kind === 'demolish'
          ? 'Point at something to sell it back'
          : 'Point at the ground to place it',
        false,
        false,
      );
      return;
    }
    const ok = hoverValid();
    this.setHint(ok ? okText(tool) : msg || 'You cannot build there', ok, !ok);
  }

  private setHint(text: string, ok: boolean, bad: boolean): void {
    if (!text) {
      if (this.hint) {
        this.hint.remove();
        this.hint = null;
        this.lastHint = '';
      }
      return;
    }
    if (!this.hint) {
      this.hint = el('div.cx-hint');
      this.root.insertBefore(this.hint, this.root.firstChild);
      this.lastHint = '';
    }
    setClass(this.hint, 'ok', ok);
    setClass(this.hint, 'bad', bad);
    if (text === this.lastHint) return;
    this.lastHint = text;
    clear(this.hint);
    this.hint.appendChild(el('span', null, ok ? '✅' : bad ? '⚠️' : '👆'));
    this.hint.appendChild(el('span', null, text));
    if (state.tool.kind === 'place') {
      this.hint.appendChild(el('span.k', null, 'R'));
      this.hint.appendChild(el('span', { style: 'color:var(--dim)' }, 'rotate'));
    }
    if (state.tool.kind === 'terrain') {
      this.hint.appendChild(el('span.k', null, '[ ]'));
      this.hint.appendChild(el('span', { style: 'color:var(--dim)' }, 'brush size'));
    }
    this.hint.appendChild(el('span.k', null, 'Esc'));
    this.hint.appendChild(el('span', { style: 'color:var(--dim)' }, 'done'));
  }

  dispose(): void {
    for (const off of this.unsub) off();
    this.unsub = [];
    this.cardNodes.clear();
    this.tabButtons.clear();
    this.root.remove();
  }
}

function okText(tool: ToolMode): string {
  switch (tool.kind) {
    case 'demolish':
      return 'Click to sell this back';
    case 'path':
      return 'Click and drag to lay walkway';
    case 'terrain':
      return tool.op === 'paint' ? 'Click and drag to paint' : 'Click and drag to sculpt';
    default:
      return 'Click to build here';
  }
}
