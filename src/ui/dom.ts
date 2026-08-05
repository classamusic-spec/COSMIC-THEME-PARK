/**
 * Tiny DOM toolkit for the HUD.
 *
 * The UI is hand-rolled DOM rather than a framework, so these helpers carry
 * the weight a framework normally would: terse element construction, a text
 * setter that skips the write when nothing changed (the HUD refreshes several
 * times a second and a needless `textContent` write dirties layout), and the
 * two shared widgets — progress bars and the ring gauge.
 */

export type Child = Node | string | null | undefined | false;

/** `el('div.card.on', { title: 'x' }, 'hello')` — tag with optional .classes. */
export function el<K extends keyof HTMLElementTagNameMap>(
  spec: K | string,
  attrs?: Record<string, string> | null,
  ...children: Child[]
): HTMLElement {
  const dot = spec.indexOf('.');
  const tag = (dot < 0 ? spec : spec.slice(0, dot)) || 'div';
  const node = document.createElement(tag);
  if (dot >= 0) node.className = spec.slice(dot + 1).replace(/\./g, ' ');
  if (attrs) {
    for (const k in attrs) {
      if (k === 'class') node.className = `${node.className} ${attrs[k]}`.trim();
      else node.setAttribute(k, attrs[k]);
    }
  }
  append(node, children);
  return node;
}

export function append(parent: Node, children: Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    parent.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
}

export function clear(node: Node): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

/** Write text only if it differs — keeps the HUD from thrashing layout. */
export function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

/** Toggle a class only if it differs. */
export function setClass(node: HTMLElement, cls: string, on: boolean): void {
  if (node.classList.contains(cls) !== on) node.classList.toggle(cls, on);
}

/** Set an inline style property only if it differs. */
export function setStyle(node: HTMLElement, prop: string, value: string): void {
  if (node.style.getPropertyValue(prop) !== value) node.style.setProperty(prop, value);
}

export function button(
  cls: string,
  label: Child,
  onClick: () => void,
  attrs?: Record<string, string>,
): HTMLButtonElement {
  const b = el(`button.${cls}`, attrs, label) as HTMLButtonElement;
  b.type = 'button';
  b.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick();
  });
  return b;
}

/**
 * A clickable panel that is *not* a `<button>`.
 *
 * `<button>` lays its children out inside an anonymous box that refuses to
 * grow the button's own height, so a multi-line card (glyph, wrapped name,
 * three rating bars, a price) spills out past its own border. Anything with
 * real internal layout gets this instead: a plain div wearing the button's
 * role, focusability and Enter/Space handling.
 */
export function clickable(
  cls: string,
  onClick: () => void,
  attrs?: Record<string, string>,
): HTMLElement {
  const node = el(`div.${cls}`, attrs);
  node.setAttribute('role', 'button');
  node.tabIndex = 0;
  node.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick();
  });
  node.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    e.stopPropagation();
    onClick();
  });
  return node;
}

// ---------------------------------------------------------------------------
// Widgets
// ---------------------------------------------------------------------------

export interface Bar {
  root: HTMLElement;
  fill: HTMLElement;
  /** `v` is 0..1. */
  set(v: number, colour?: string): void;
}

/** A 0..1 progress track. Optionally prefixed by a one-character key. */
export function bar(key: string, colour: string, height?: number): Bar {
  const fill = el('i');
  fill.style.background = colour;
  fill.style.width = '0%';
  const track = el('div.track', null, fill);
  if (height !== undefined) track.style.height = `${height}px`;
  const root = key
    ? el('div.barrow', null, el('span.bk', null, key), track)
    : track;
  return {
    root,
    fill,
    set(v: number, c?: string): void {
      const pct = `${Math.round(Math.max(0, Math.min(1, v)) * 100)}%`;
      setStyle(fill, 'width', pct);
      if (c !== undefined) setStyle(fill, 'background', c);
    },
  };
}

const GAUGE_R = 17;
const GAUGE_C = 2 * Math.PI * GAUGE_R;

export interface Gauge {
  root: HTMLElement;
  /** `v` is 0..1; `label` is the text printed in the middle. */
  set(v: number, label: string, colour: string): void;
}

/** The little ring meter used for park rating. */
export function gauge(): Gauge {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 42 42');
  const mk = (cls: string): SVGCircleElement => {
    const c = document.createElementNS(ns, 'circle');
    c.setAttribute('cx', '21');
    c.setAttribute('cy', '21');
    c.setAttribute('r', String(GAUGE_R));
    c.setAttribute('class', cls);
    return c;
  };
  const trk = mk('trk');
  const arc = mk('arc');
  arc.style.strokeDasharray = `${GAUGE_C}`;
  arc.style.strokeDashoffset = `${GAUGE_C}`;
  svg.appendChild(trk);
  svg.appendChild(arc);
  const pip = el('div.pip', null, '—');
  const root = el('div.gauge', null, svg, pip);
  return {
    root,
    set(v: number, label: string, colour: string): void {
      const t = Math.max(0, Math.min(1, v));
      setStyle(arc as unknown as HTMLElement, 'stroke-dashoffset', `${GAUGE_C * (1 - t)}`);
      setStyle(arc as unknown as HTMLElement, 'stroke', colour);
      setText(pip, label);
    },
  };
}

export interface Slider {
  root: HTMLElement;
  input: HTMLInputElement;
  value: HTMLElement;
  set(v: number, text: string): void;
}

/** Labelled range input whose track fills up to the thumb. */
export function slider(
  label: string,
  min: number,
  max: number,
  step: number,
  onInput: (v: number) => void,
): Slider {
  const input = document.createElement('input');
  input.type = 'range';
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  const value = el('span.v', null, '');
  const paint = (): void => {
    const v = Number(input.value);
    input.style.setProperty('--fill', `${((v - min) / Math.max(1e-6, max - min)) * 100}%`);
  };
  input.addEventListener('input', () => {
    paint();
    onInput(Number(input.value));
  });
  const root = el(
    'div.slider',
    null,
    el('div.hd', null, el('span.lab', null, label), value),
    input,
  );
  return {
    root,
    input,
    value,
    set(v: number, text: string): void {
      if (document.activeElement !== input) {
        const s = String(v);
        if (input.value !== s) input.value = s;
      }
      paint();
      setText(value, text);
    },
  };
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/** Compact integer with thin separators, e.g. `12,480`. */
export function num(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

export function pct(v: number): string {
  return `${Math.round(Math.max(0, Math.min(1, v)) * 100)}%`;
}

/** In-game seconds -> "4m 20s" / "1h 05m". */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** Green through amber to red, for 0..1 "good" scales. */
export function healthColour(v: number): string {
  if (v >= 0.66) return '#4ff0c1';
  if (v >= 0.36) return '#ffd166';
  return '#ff3b57';
}
