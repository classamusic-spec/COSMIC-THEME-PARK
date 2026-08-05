import * as THREE from 'three';

import { bus } from '@/core/events';
import { advanceClock } from '@/core/clock';
import { state } from '@/core/store';
import { QUALITY_PRESETS } from '@/core/types';
import { SystemRegistry, type GameContext } from '@/core/system';

import { createRenderer } from '@/engine/Renderer';
import { PostFXSystem } from '@/engine/PostFX';
import { CameraRigSystem } from '@/engine/CameraRig';
import { InputSystem } from '@/engine/Input';

import { MaterialSystem } from '@/assets/Materials';
import { LightingSystem } from '@/world/Lighting';
import { SkySystem } from '@/world/Sky';
import { TerrainSystem } from '@/world/Terrain';
import { PathSystem } from '@/world/Paths';
import { WeatherSystem } from '@/world/Weather';

import { EntityRenderSystem } from '@/render/EntityRenderer';
import { CrowdRenderSystem } from '@/render/CrowdRenderer';

import { BuildSystem } from '@/build/BuildController';
import { CoasterSystem } from '@/build/Coaster';

import { BeautySystem } from '@/sim/Beauty';
import { PathfindingSystem } from '@/sim/Pathfinding';
import { RideSystem } from '@/sim/Rides';
import { GuestSystem } from '@/sim/Guests';
import { StaffSystem } from '@/sim/Staff';
import { EconomySystem } from '@/sim/Economy';
import { ObjectiveSystem } from '@/sim/Objectives';
import { SaveSystem } from '@/sim/Save';

import { FXSystem } from '@/fx/Effects';
import { AudioSystem } from '@/audio/Audio';
import { UISystem } from '@/ui/UIRoot';

/** Fixed simulation step, in in-game seconds. */
const SIM_STEP = 1 / 20;
/** Never simulate more than this many steps in one frame (spiral-of-death guard). */
const MAX_STEPS_PER_FRAME = 8;

class App {
  private registry = new SystemRegistry();
  private ctx!: GameContext;
  private clockTHREE = new THREE.Clock();
  private accumulator = 0;
  private running = false;
  private frameCount = 0;
  private fpsAccum = 0;
  private fpsTimer = 0;
  fps = 60;

  async start(): Promise<void> {
    const mount = document.getElementById('app')!;
    const { renderer, scene, camera } = createRenderer(mount);

    const world = new THREE.Group();
    world.name = 'world';
    const fx = new THREE.Group();
    fx.name = 'fx';
    scene.add(world, fx);

    const timeUniform = { value: 0 };

    this.ctx = {
      scene,
      camera,
      renderer,
      world,
      fx,
      state,
      timeUniform,
      get: <T extends import('@/core/system').System>(name: string) => this.registry.get<T>(name),
    };

    // Registration order defines init order and per-frame update order.
    this.registry
      .add(new MaterialSystem())
      .add(new LightingSystem())
      .add(new SkySystem())
      .add(new TerrainSystem())
      .add(new PathSystem())
      .add(new WeatherSystem())
      // Beauty must refresh before the systems that sample it: ride ratings,
      // park rating and guest mood all read state.beauty in their own tick.
      .add(new BeautySystem())
      .add(new PathfindingSystem())
      .add(new RideSystem())
      .add(new GuestSystem())
      .add(new StaffSystem())
      .add(new EconomySystem())
      .add(new ObjectiveSystem())
      .add(new EntityRenderSystem())
      .add(new CrowdRenderSystem())
      .add(new CoasterSystem())
      .add(new BuildSystem())
      .add(new InputSystem())
      .add(new CameraRigSystem())
      .add(new FXSystem())
      .add(new AudioSystem())
      .add(new SaveSystem())
      .add(new UISystem())
      .add(new PostFXSystem());

    await this.registry.init(this.ctx);

    window.addEventListener('resize', this.onResize);
    document.addEventListener('visibilitychange', () => {
      // Avoid a huge dt spike when the tab regains focus.
      if (!document.hidden) this.clockTHREE.getDelta();
    });

    this.running = true;
    renderer.setAnimationLoop(this.frame);

    exposeDebugHandle(this);
  }

  private onResize = (): void => {
    const { camera, renderer } = this.ctx;
    const w = window.innerWidth;
    const h = window.innerHeight;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
    bus.emit('frame', { dt: 0 });
  };

  private frame = (): void => {
    if (!this.running) return;
    const raw = this.clockTHREE.getDelta();
    // Clamp to survive tab-outs and breakpoint pauses.
    const dt = Math.min(raw, 0.1);

    this.fpsAccum += 1;
    this.fpsTimer += dt;
    if (this.fpsTimer >= 0.5) {
      this.fps = this.fpsAccum / this.fpsTimer;
      this.fpsAccum = 0;
      this.fpsTimer = 0;
    }

    state.renderTime += dt;
    this.ctx.timeUniform.value = state.renderTime;

    // --- fixed-step simulation -------------------------------------------
    const speed = state.clock.speed;
    if (speed > 0) {
      this.accumulator += dt * speed;
      let steps = 0;
      while (this.accumulator >= SIM_STEP && steps < MAX_STEPS_PER_FRAME) {
        advanceClock(state, SIM_STEP);
        this.registry.tick(SIM_STEP, this.ctx);
        this.accumulator -= SIM_STEP;
        steps += 1;
      }
      if (steps === MAX_STEPS_PER_FRAME) this.accumulator = 0;
    }

    // --- per-frame update (runs even while paused) ------------------------
    this.registry.update(dt, this.ctx);
    bus.emit('frame', { dt });

    this.frameCount += 1;
  };

  /** Advance simulation systems only — no per-frame update, no render. */
  tickOnly(dt: number): void {
    this.registry.tick(dt, this.ctx);
  }

  get frames(): number {
    return this.frameCount;
  }

  get context(): GameContext {
    return this.ctx;
  }
}

/**
 * Debug/automation handle. The screenshot harness uses this to drive the
 * camera to fixed vantage points and to know when the world has settled.
 */
function exposeDebugHandle(app: App): void {
  const handle = {
    app,
    state,
    bus,
    THREE,
    get ready(): boolean {
      return app.frames > 8;
    },
    get fps(): number {
      return app.fps;
    },
    setSpeed(s: 0 | 1 | 2 | 4) {
      state.clock.speed = s;
      bus.emit('clock:speed', { speed: s });
    },
    setTimeOfDay(f: number) {
      state.clock.dayFraction = Math.max(0, Math.min(0.9999, f));
    },
    /**
     * Run the simulation forward without rendering.
     *
     * The render loop clamps dt to 0.1s to survive tab-outs, which means a
     * slow renderer starves the simulation — under software rasterisation the
     * park would need hours of wall-clock to fill with guests. Capture and
     * tests use this to reach a settled park in a few seconds.
     */
    warmSim(gameSeconds: number): number {
      const steps = Math.min(20_000, Math.max(0, Math.floor(gameSeconds / SIM_STEP)));
      for (let i = 0; i < steps; i++) {
        advanceClock(state, SIM_STEP);
        app.tickOnly(SIM_STEP);
      }
      return state.guests.size;
    },
    setQuality(preset: 'low' | 'medium' | 'high' | 'ultra') {
      state.quality = { ...QUALITY_PRESETS[preset] };
      bus.emit('quality:changed', { preset });
    },
    focus(x: number, y: number, z: number, distance = 60) {
      bus.emit('camera:focus', { pos: { x, y, z }, distance });
    },
  };
  (window as unknown as Record<string, unknown>).__COSMIC = handle;
}

const app = new App();
app.start().catch((err) => {
  console.error('[cosmic] fatal boot error', err);
  const el = document.createElement('pre');
  el.style.cssText =
    'position:fixed;inset:0;margin:0;padding:24px;color:#ff8080;background:#0a0a12;' +
    'font:13px/1.5 ui-monospace,monospace;white-space:pre-wrap;overflow:auto;z-index:9999';
  el.textContent = `Cosmic Theme Park failed to start.\n\n${err?.stack ?? err}`;
  document.body.appendChild(el);
});
