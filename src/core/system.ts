import type * as THREE from 'three';
import type { GameState } from './store';

/**
 * Everything a system is handed at init. Systems must not import each other
 * directly for cross-talk — use the event bus or read shared state.
 */
export interface GameContext {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  /** Root group for anything that belongs to the park (cleared on world reload). */
  world: THREE.Group;
  /** Root group for transient VFX so it can be culled/cleared cheaply. */
  fx: THREE.Group;
  state: GameState;
  /** Shared uniform driven every frame with elapsed render seconds. */
  timeUniform: { value: number };
  /** Look up a registered system by name (escape hatch for tight couplings). */
  get<T extends System>(name: string): T | undefined;
}

export interface System {
  readonly name: string;
  /** Called once, in registration order, before the first frame. */
  init?(ctx: GameContext): void | Promise<void>;
  /**
   * Fixed-timestep simulation step. `dt` is in *in-game* seconds and is
   * already scaled by the clock speed. Not called while paused.
   */
  tick?(dt: number, ctx: GameContext): void;
  /**
   * Per-frame update in *real* seconds. Always called, even while paused —
   * use it for camera, VFX and anything that must stay alive when the
   * simulation is frozen.
   */
  update?(dt: number, ctx: GameContext): void;
  dispose?(): void;
}

/** Ordered system registry with a simple name index. */
export class SystemRegistry {
  private list: System[] = [];
  private index = new Map<string, System>();

  add(sys: System): this {
    this.list.push(sys);
    this.index.set(sys.name, sys);
    return this;
  }

  get<T extends System>(name: string): T | undefined {
    return this.index.get(name) as T | undefined;
  }

  all(): readonly System[] {
    return this.list;
  }

  async init(ctx: GameContext): Promise<void> {
    for (const s of this.list) {
      if (s.init) await s.init(ctx);
    }
  }

  tick(dt: number, ctx: GameContext): void {
    for (const s of this.list) s.tick?.(dt, ctx);
  }

  update(dt: number, ctx: GameContext): void {
    for (const s of this.list) s.update?.(dt, ctx);
  }

  dispose(): void {
    for (const s of this.list) s.dispose?.();
    this.list = [];
    this.index.clear();
  }
}
