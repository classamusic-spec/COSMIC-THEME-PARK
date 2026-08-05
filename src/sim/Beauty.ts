/**
 * The scenery "beauty" field.
 *
 * `state.beauty` is read all over the game — the park rating samples it along
 * the walkways, ride ratings sample it around their footprint, and guests use
 * it when they decide whether a corner of the park is pleasant. Nothing was
 * writing it, so every one of those reads was getting zero: scenery cost money
 * and did nothing at all.
 *
 * This system owns that array. Each scenery piece (and each path tile, a little)
 * splats a radial falloff into the field; the result is clamped to 0..1 so the
 * consumers' assumptions hold.
 */
import { bus } from '@/core/events';
import { state } from '@/core/store';
import { GRID_H, GRID_W, tileKey, type SceneryDef } from '@/core/types';
import type { GameContext, System } from '@/core/system';
import { getDef } from '@/build/Catalog';
import { PATH_STYLE_IDS } from '@/world/Paths';

/** Recompute at most this often (in-game seconds) even if edits keep arriving. */
const REBUILD_INTERVAL = 1.5;

/**
 * A scenery piece contributes its full beauty at the centre, tapering to zero
 * at the edge of its radius. Smoothstep rather than linear so clusters of
 * scenery build up a soft plateau instead of a cone of visible seams.
 */
function falloff(distSq: number, radiusSq: number): number {
  if (distSq >= radiusSq) return 0;
  const t = 1 - distSq / radiusSq;
  return t * t * (3 - 2 * t);
}

export function recomputeBeauty(): void {
  const s = state;
  const field = s.beauty;
  field.fill(0);

  // --- scenery ------------------------------------------------------------
  for (const e of s.entities.values()) {
    if (e.category !== 'scenery') continue;
    const def = getDef(e.defId) as SceneryDef | undefined;
    if (!def || def.category !== 'scenery') continue;

    // Splat from the footprint centre so wide pieces do not bias to a corner.
    const cx = e.origin.x + (def.footprint.w - 1) * 0.5;
    const cz = e.origin.z + (def.footprint.h - 1) * 0.5;
    const r = Math.max(1, def.beautyRadius);
    const rSq = r * r;

    const x0 = Math.max(0, Math.floor(cx - r));
    const x1 = Math.min(GRID_W - 1, Math.ceil(cx + r));
    const z0 = Math.max(0, Math.floor(cz - r));
    const z1 = Math.min(GRID_H - 1, Math.ceil(cz + r));

    for (let z = z0; z <= z1; z++) {
      const dz = z - cz;
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const w = falloff(dx * dx + dz * dz, rSq);
        if (w > 0) field[tileKey(x, z)] += def.beauty * w;
      }
    }
  }

  // --- paths contribute their own small amount on their own tile ----------
  for (let i = 0; i < s.occupancy.length; i++) {
    const occ = s.occupancy[i];
    if (occ.kind !== 'path') continue;
    const def = getDef(PATH_STYLE_IDS[occ.pathId] ?? PATH_STYLE_IDS[0]);
    if (def && def.category === 'path') field[i] += def.beauty;
  }

  // --- litter subtracts, then clamp ---------------------------------------
  for (let i = 0; i < field.length; i++) {
    const v = field[i] - s.litter[i] * 0.35;
    field[i] = v <= 0 ? 0 : v >= 1 ? 1 : v;
  }
}

export class BeautySystem implements System {
  readonly name = 'beauty';
  private dirty = true;
  private timer = 0;
  private offBuild: (() => void) | null = null;
  private offRemove: (() => void) | null = null;
  private offReload: (() => void) | null = null;

  init(_ctx: GameContext): void {
    const markDirty = (): void => {
      this.dirty = true;
    };
    this.offBuild = bus.on('build:placed', markDirty);
    this.offRemove = bus.on('build:removed', markDirty);
    this.offReload = bus.on('state:reloaded', markDirty);
    recomputeBeauty();
    this.dirty = false;
  }

  tick(dt: number): void {
    this.timer += dt;
    if (!this.dirty || this.timer < REBUILD_INTERVAL) return;
    this.timer = 0;
    this.dirty = false;
    recomputeBeauty();
  }

  dispose(): void {
    this.offBuild?.();
    this.offRemove?.();
    this.offReload?.();
    this.offBuild = this.offRemove = this.offReload = null;
  }
}
