import { bus } from './events';
import type { GameState } from './store';

/** In-game seconds in one park day. 1x speed => a day takes 10 real minutes. */
export const DAY_SECONDS = 600;
/** Days per in-game month. */
export const MONTH_DAYS = 8;
/** Months per year. */
export const YEAR_MONTHS = 4;

export const MONTH_NAMES = ['Ignition', 'Apogee', 'Perihelion', 'Umbra'];

/** Park opening / closing as a fraction of the day. */
export const OPEN_FRACTION = 0.25;
export const CLOSE_FRACTION = 0.92;

export function advanceClock(state: GameState, dt: number): void {
  const c = state.clock;
  c.elapsed += dt;
  c.dayFraction += dt / DAY_SECONDS;

  while (c.dayFraction >= 1) {
    c.dayFraction -= 1;
    c.day += 1;
    if (c.day > MONTH_DAYS) {
      c.day = 1;
      c.month += 1;
      if (c.month > YEAR_MONTHS) {
        c.month = 1;
        c.year += 1;
      }
      bus.emit('economy:month', { month: c.month + (c.year - 1) * YEAR_MONTHS });
    }
  }
}

/** True while the park is open to new arrivals. */
export function isParkOpen(state: GameState): boolean {
  return state.clock.dayFraction >= OPEN_FRACTION && state.clock.dayFraction < CLOSE_FRACTION;
}

/** Formatted wall clock, e.g. "14:32". */
export function formatTimeOfDay(dayFraction: number): string {
  const totalMinutes = Math.floor(dayFraction * 24 * 60);
  const h = Math.floor(totalMinutes / 60) % 24;
  const m = totalMinutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function formatDate(state: GameState): string {
  const c = state.clock;
  return `${MONTH_NAMES[(c.month - 1) % MONTH_NAMES.length]} ${c.day}, Yr ${c.year}`;
}

/** Credits formatted for the HUD. */
export function formatCredits(n: number): string {
  const sign = n < 0 ? '-' : '';
  const a = Math.abs(Math.round(n));
  if (a >= 1_000_000) return `${sign}₡${(a / 1_000_000).toFixed(2)}M`;
  if (a >= 10_000) return `${sign}₡${(a / 1000).toFixed(1)}k`;
  return `${sign}₡${a.toLocaleString('en-US')}`;
}
