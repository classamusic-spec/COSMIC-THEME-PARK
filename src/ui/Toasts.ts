/**
 * Toast stack — bottom-right notifications.
 *
 * Tone drives the left edge colour and the leading glyph. A toast that
 * carries a world position becomes clickable and flies the camera there,
 * which is the whole point of "Comet Chaser has broken down": you want to go
 * and look at it, not read about it.
 *
 * The stack is capped so a burst of month-end bookkeeping cannot paper over
 * the park, and each toast fades out over its own `ttl` in *real* seconds so
 * notifications behave the same whether the game is paused or on 4x.
 */
import { bus } from '@/core/events';
import type { Toast } from '@/core/types';

import { el } from './dom';

const MAX_VISIBLE = 5;
const FADE = 0.32;

const TONE_GLYPH: Record<Toast['tone'], string> = {
  info: '💬',
  good: '✨',
  warn: '⚠️',
  bad: '🚨',
};

interface Live {
  toast: Toast;
  node: HTMLElement;
  ttl: number;
  fading: boolean;
}

export class Toasts {
  readonly root: HTMLElement;

  private live: Live[] = [];
  private unsub: Array<() => void> = [];

  constructor() {
    this.root = el('div.cx-toasts');
    this.unsub.push(bus.on('toast', (t) => this.push(t)));
  }

  private push(t: Toast): void {
    const glyph = el('span.g', null, TONE_GLYPH[t.tone] ?? '💬');
    const msg = el('div.m', null, t.text);
    const node = el(`div.toast.${t.tone}`, null, glyph, msg);

    if (t.focus) {
      node.classList.add('clickable');
      node.title = 'Click to look at it';
      const pos = t.focus;
      node.addEventListener('click', () => {
        bus.emit('camera:focus', { pos, distance: 52 });
        this.dismiss(node);
      });
    }

    this.root.appendChild(node);
    this.live.push({ toast: t, node, ttl: Math.max(1.5, t.ttl), fading: false });

    // Oldest first out when the stack is full.
    while (this.live.filter((l) => !l.fading).length > MAX_VISIBLE) {
      const oldest = this.live.find((l) => !l.fading);
      if (!oldest) break;
      this.startFade(oldest);
    }
  }

  private dismiss(node: HTMLElement): void {
    const l = this.live.find((x) => x.node === node);
    if (l) this.startFade(l);
  }

  private startFade(l: Live): void {
    if (l.fading) return;
    l.fading = true;
    l.ttl = FADE;
    l.node.classList.add('out');
  }

  /** `dt` is real seconds — toasts must expire even while the game is paused. */
  update(dt: number): void {
    if (this.live.length === 0) return;
    for (let i = this.live.length - 1; i >= 0; i--) {
      const l = this.live[i];
      l.ttl -= dt;
      if (l.ttl > 0) continue;
      if (!l.fading) {
        this.startFade(l);
        continue;
      }
      l.node.remove();
      this.live.splice(i, 1);
    }
  }

  dispose(): void {
    for (const off of this.unsub) off();
    this.unsub = [];
    for (const l of this.live) l.node.remove();
    this.live = [];
    this.root.remove();
  }
}
