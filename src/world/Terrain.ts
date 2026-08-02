import type { GameContext, System } from '@/core/system';

/** TODO: full implementation. */
export class TerrainSystem implements System {
  readonly name = 'terrain';

  init(_ctx: GameContext): void {}

  tick(_dt: number, _ctx: GameContext): void {}

  update(_dt: number, _ctx: GameContext): void {}
}
