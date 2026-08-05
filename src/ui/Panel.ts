/**
 * Shared chrome for the left-hand panels (finance, staff, research,
 * objectives). Each subclass fills `body` once in `build()` and then only
 * writes numbers in `refresh()`.
 */
import { button, el } from './dom';

export abstract class Panel {
  readonly root: HTMLElement;
  protected readonly body: HTMLElement;

  private built = false;

  protected constructor(glyph: string, title: string, onClose: () => void) {
    this.body = el('div.body.cx-scroll');
    this.root = el(
      'div.cx-panel.glass',
      null,
      el(
        'header',
        null,
        el('span.g', null, glyph),
        el('h2', null, title),
        button('x', '✕', onClose, { title: 'Close' }),
      ),
      this.body,
    );
  }

  /** Called once, the first time the panel is shown. */
  protected abstract build(): void;

  /** Called on a throttle while the panel is visible. */
  abstract refresh(): void;

  onShow(): void {
    if (!this.built) {
      this.built = true;
      this.build();
    }
    this.refresh();
  }

  dispose(): void {
    this.root.remove();
  }
}

/** `<div class="sect">` with a rule-line heading. */
export function section(label: string, ...children: (Node | string)[]): HTMLElement {
  return el('div.sect', null, el('div.lab', null, label), ...children);
}

/** One label/value line inside a `.rows` group. */
export interface LedgerRow {
  root: HTMLElement;
  value: HTMLElement;
}

export function ledgerRow(label: string, cls = ''): LedgerRow {
  const value = el('span.v', null, '—');
  return { root: el(`div.row${cls ? `.${cls}` : ''}`, null, el('span.n', null, label), value), value };
}
