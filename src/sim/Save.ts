import type { GameContext, System } from '@/core/system';

/** TODO: full implementation. */
export class SaveSystem implements System {
  readonly name = 'save';

  init(_ctx: GameContext): void {}

  tick(_dt: number, _ctx: GameContext): void {}

  update(_dt: number, _ctx: GameContext): void {}
}
