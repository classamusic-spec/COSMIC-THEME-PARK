// One-shot scaffolding helper: writes a minimal, compiling System stub for
// every module the game wires up, so the skeleton boots before the real
// implementations land. Safe to re-run — it never overwrites an existing file.
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

const root = process.cwd();

const stubs = [
  ['src/engine/PostFX.ts', 'PostFXSystem', 'postfx'],
  ['src/engine/CameraRig.ts', 'CameraRigSystem', 'camera'],
  ['src/engine/Input.ts', 'InputSystem', 'input'],
  ['src/assets/Materials.ts', 'MaterialSystem', 'materials'],
  ['src/world/Lighting.ts', 'LightingSystem', 'lighting'],
  ['src/world/Sky.ts', 'SkySystem', 'sky'],
  ['src/world/Terrain.ts', 'TerrainSystem', 'terrain'],
  ['src/world/Paths.ts', 'PathSystem', 'paths'],
  ['src/world/Weather.ts', 'WeatherSystem', 'weather'],
  ['src/render/EntityRenderer.ts', 'EntityRenderSystem', 'entities'],
  ['src/render/CrowdRenderer.ts', 'CrowdRenderSystem', 'crowd'],
  ['src/build/BuildController.ts', 'BuildSystem', 'build'],
  ['src/build/Coaster.ts', 'CoasterSystem', 'coaster'],
  ['src/sim/Pathfinding.ts', 'PathfindingSystem', 'pathfinding'],
  ['src/sim/Rides.ts', 'RideSystem', 'rides'],
  ['src/sim/Guests.ts', 'GuestSystem', 'guests'],
  ['src/sim/Staff.ts', 'StaffSystem', 'staff'],
  ['src/sim/Economy.ts', 'EconomySystem', 'economy'],
  ['src/sim/Objectives.ts', 'ObjectiveSystem', 'objectives'],
  ['src/sim/Save.ts', 'SaveSystem', 'save'],
  ['src/fx/Effects.ts', 'FXSystem', 'fx'],
  ['src/audio/Audio.ts', 'AudioSystem', 'audio'],
  ['src/ui/UIRoot.ts', 'UISystem', 'ui'],
];

const template = (cls, name) => `import type { GameContext, System } from '@/core/system';

/** TODO: full implementation. */
export class ${cls} implements System {
  readonly name = '${name}';

  init(_ctx: GameContext): void {}

  tick(_dt: number, _ctx: GameContext): void {}

  update(_dt: number, _ctx: GameContext): void {}
}
`;

// PostFX owns the final draw call, so its stub must actually present a frame.
const postfxStub = `import type { GameContext, System } from '@/core/system';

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
`;

let made = 0;
for (const [rel, cls, name] of stubs) {
  const abs = join(root, rel);
  if (existsSync(abs)) continue;
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, rel.endsWith('PostFX.ts') ? postfxStub : template(cls, name));
  made++;
}
console.log(`wrote ${made} stub(s)`);
