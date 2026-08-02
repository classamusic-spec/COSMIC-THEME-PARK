import type { GameContext, System } from '@/core/system';

/** TODO: full implementation. */
export class WeatherSystem implements System {
  readonly name = 'weather';

  init(_ctx: GameContext): void {}

  tick(_dt: number, _ctx: GameContext): void {}

  update(_dt: number, _ctx: GameContext): void {}
}
