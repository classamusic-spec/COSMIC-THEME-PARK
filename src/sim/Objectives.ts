import type { GameContext, System } from '@/core/system';

/** TODO: full implementation. */
export class ObjectiveSystem implements System {
  readonly name = 'objectives';

  init(_ctx: GameContext): void {}

  tick(_dt: number, _ctx: GameContext): void {}

  update(_dt: number, _ctx: GameContext): void {}
}
