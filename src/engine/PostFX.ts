import type { GameContext, System } from '@/core/system';

/** TODO: full post-processing chain. For now, a straight forward render. */
export class PostFXSystem implements System {
  readonly name = 'postfx';
  private ctx!: GameContext;

  init(ctx: GameContext): void {
    this.ctx = ctx;
  }

  update(_dt: number): void {
    const { renderer, scene, camera } = this.ctx;
    renderer.render(scene, camera);
  }
}
