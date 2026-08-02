import type { Toast, ToolMode, Vec3Like } from './types';

/**
 * Typed, synchronous event bus. Systems communicate through this rather than
 * holding references to each other, which keeps the module graph acyclic.
 */
export interface GameEvents {
  /** A placeable was successfully built. */
  'build:placed': { entityId: number; defId: string };
  /** Something was demolished. */
  'build:removed': { entityId: number };
  /** Player picked a new tool. */
  'tool:changed': ToolMode;
  /** Selection changed (entity id, or -1 for none, or negative guest handle). */
  'select:entity': { entityId: number };
  'select:guest': { guestId: number };
  'select:none': Record<string, never>;
  /** A ride opened / closed / broke. */
  'ride:status': { entityId: number; status: string };
  'ride:dispatch': { entityId: number; riders: number };
  /** Guest lifecycle. */
  'guest:spawned': { guestId: number };
  'guest:left': { guestId: number; happy: boolean };
  'guest:thought': { guestId: number; text: string };
  /** Money moved. */
  'economy:transaction': { label: string; amount: number };
  /** Month rolled over — finance page should refresh. */
  'economy:month': { month: number };
  /** Player-facing notification. */
  'toast': Toast;
  /** Camera should fly somewhere. */
  'camera:focus': { pos: Vec3Like; distance?: number };
  /** Simulation speed changed. */
  'clock:speed': { speed: number };
  /** Research finished. */
  'research:unlocked': { defId: string };
  /** Objective progressed. */
  'objective:update': { id: string };
  /** UI should fully re-read state (after load). */
  'state:reloaded': Record<string, never>;
  /** Quality preset changed. */
  'quality:changed': { preset: string };
  /** Emitted once per frame after simulation, before render. */
  'frame': { dt: number };
}

type Handler<K extends keyof GameEvents> = (payload: GameEvents[K]) => void;

class EventBus {
  private map = new Map<string, Set<(p: unknown) => void>>();

  on<K extends keyof GameEvents>(key: K, fn: Handler<K>): () => void {
    let set = this.map.get(key as string);
    if (!set) {
      set = new Set();
      this.map.set(key as string, set);
    }
    set.add(fn as (p: unknown) => void);
    return () => this.off(key, fn);
  }

  once<K extends keyof GameEvents>(key: K, fn: Handler<K>): void {
    const off = this.on(key, (p) => {
      off();
      fn(p);
    });
  }

  off<K extends keyof GameEvents>(key: K, fn: Handler<K>): void {
    this.map.get(key as string)?.delete(fn as (p: unknown) => void);
  }

  emit<K extends keyof GameEvents>(key: K, payload: GameEvents[K]): void {
    const set = this.map.get(key as string);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(payload);
      } catch (err) {
        console.error(`[events] handler for "${String(key)}" threw`, err);
      }
    }
  }

  clear(): void {
    this.map.clear();
  }
}

export const bus = new EventBus();

let toastId = 1;

/** Convenience helper — push a player-facing notification. */
export function toast(text: string, tone: Toast['tone'] = 'info', focus?: Vec3Like): void {
  bus.emit('toast', { id: toastId++, tone, text, ttl: tone === 'bad' ? 9 : 6, focus });
}
