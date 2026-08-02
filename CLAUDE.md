# Cosmic Theme Park — engineering contract

A construction & management simulation (tycoon/business-strategy game) in the
lineage of Theme Park / RollerCoaster Tycoon / Planet Coaster, set on alien
worlds. World 1 — **Luna Prime**, an airless crystalline moon orbiting a banded
gas giant — is the one that must be finished to a AAA bar. Other biomes are
listed in the world select as locked previews only.

The game must be **readable and delightful for a child** (big friendly shapes,
clear icons, forgiving economy, no gore, no fail-state shaming) and **deep
enough for an adult** (real supply/demand, ride ratings, finance graphs,
research, staff logistics, park rating).

## Non-negotiables

1. **TypeScript strict.** `npm run typecheck` must pass. No `any` in exported
   signatures; no `@ts-ignore` without a one-line justification comment.
2. **60 fps target at 1600×900** with ~600 guests on the `high` preset. Budget:
   **< 400 draw calls**, **< 2.2M triangles**. Instance everything repeated.
3. **No external network assets.** Everything is procedural or generated at
   runtime — textures, geometry, audio. The game must run offline from a
   plain `vite build`.
4. **Dispose what you create.** Every system's `dispose()` frees geometries,
   materials and render targets it allocated.
5. **Never block the frame.** Heavy generation goes in `init()` or is amortised
   across frames. No sync loops > 4 ms in `update()`/`tick()`.
6. **Own only your files.** The file-ownership table below is authoritative.
   Do not edit files owned by another agent. If you need something from
   another module, use the event bus (`@/core/events`) or shared state
   (`@/core/store`).

## Architecture

```
src/core/     types.ts store.ts events.ts system.ts clock.ts rng.ts   [FROZEN CONTRACT]
src/engine/   Renderer PostFX CameraRig Input
src/world/    Sky Lighting Terrain Paths Weather
src/assets/   Materials PropModels RideModels
src/render/   EntityRenderer CrowdRenderer
src/build/    Catalog BuildController Coaster
src/sim/      Pathfinding Rides Guests Staff Economy Objectives Save
src/fx/       Effects
src/audio/    Audio
src/ui/       UIRoot + panels
```

* `src/core/*` is a **frozen contract**. Read it; do not change it. If you
  genuinely need a new shared type, add it in your own module and export it.
* Every subsystem implements `System` from `@/core/system`:
  * `init(ctx)` — build meshes/materials once.
  * `tick(dt, ctx)` — fixed 1/20 s **in-game** step; skipped while paused.
  * `update(dt, ctx)` — every frame, **real** seconds; runs while paused.
    Camera, VFX and UI live here.
* `PostFXSystem` is registered last and owns the final draw call. Nothing else
  may call `renderer.render`.
* Systems find each other via `ctx.get<T>('name')` only where a hard coupling
  is unavoidable; prefer events.

## Rendering rules

* Working space is linear; output is sRGB with **ACES Filmic** tonemapping,
  exposure ~1.05. Author colours as sRGB hex and let three convert
  (`setHex(c, THREE.SRGBColorSpace)` or `new THREE.Color(hex)` with
  `ColorManagement` enabled, which is the default).
* Lights are physical. Use `MeshStandardMaterial`/`MeshPhysicalMaterial`.
  Emissive surfaces drive bloom — keep emissive intensity in the 1–6 range so
  bloom blooms rather than blows out.
* One shadow-casting directional light (the sun) plus an environment map for
  ambient. Do not add more shadow casters.
* Prefer **one material per family** and use instancing + per-instance colour
  over per-object materials. Batch small props into merged geometry.
* Texture: generate to canvas/`DataTexture` procedurally. Always set
  `colorSpace = THREE.SRGBColorSpace` on albedo/emissive maps and leave
  normal/roughness/metalness maps in the default linear space.

## Simulation rules

* All simulation is deterministic given a seed — use `Rng` from `@/core/rng`,
  never `Math.random()` in `tick()`.
* Guests and staff are plain objects in `state.guests` / `state.staff`. The
  renderers read them; the sim owns them.
* Pathfinding runs over `state.pathMask` / `state.occupancy`. Never allocate a
  new `Float32Array` per guest per frame — reuse scratch buffers.

## Verification before you report done

```bash
npm run typecheck
node tools/screenshot.mjs --shots hero,street,night --out shots --tag <yourname>
```

Look at your own PNGs with the Read tool before claiming the work is finished.
A screenshot that is black, flat-grey, or visibly untextured is a failure, not
a "known limitation".
