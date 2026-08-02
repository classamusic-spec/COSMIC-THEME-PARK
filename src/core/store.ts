import {
  GRID_H,
  GRID_W,
  QUALITY_PRESETS,
  tileKey,
  type Economy,
  type GameClock,
  type Guest,
  type Objective,
  type ParkStats,
  type PlacedEntity,
  type QualitySettings,
  type Staff,
  type SurfaceKind,
  type TileOccupant,
  type ToolMode,
  type Weather,
} from './types';

/**
 * The entire mutable game state. Systems read and write this directly —
 * there is no reducer indirection, because the simulation runs at 60 Hz and
 * copies would dominate the frame budget. Mutations that other systems care
 * about are announced through the event bus.
 */
export interface GameState {
  clock: GameClock;
  weather: Weather;
  economy: Economy;
  park: ParkStats;
  quality: QualitySettings;
  tool: ToolMode;

  /** Terrain height per grid *vertex* — (GRID_W+1) x (GRID_H+1). */
  heights: Float32Array;
  /** Surface material per tile. */
  surfaces: Uint8Array;
  /** What sits on each tile. */
  occupancy: TileOccupant[];
  /** Litter amount per tile, 0..1. */
  litter: Float32Array;
  /** Cached "beauty" field per tile from nearby scenery, 0..1. */
  beauty: Float32Array;
  /** Path connectivity bitmask per tile (N=1,E=2,S=4,W=8); 0 = no path. */
  pathMask: Uint8Array;

  entities: Map<number, PlacedEntity>;
  guests: Map<number, Guest>;
  staff: Map<number, Staff>;

  /** Ids unlocked for building. */
  unlocked: Set<string>;
  /** Current research target + progress 0..1. */
  research: { targetId: string | null; progress: number; budget: number };

  objectives: Objective[];

  selection: { entityId: number; guestId: number };

  /** Tile the guests spawn on / leave from. */
  entranceTile: { x: number; z: number };

  nextEntityId: number;
  nextGuestId: number;
  nextStaffId: number;

  /** Wall-clock seconds since the session began (for VFX time uniforms). */
  renderTime: number;

  /** Set true once the intro camera sweep has finished. */
  introDone: boolean;
}

export const SURFACE_ORDER: SurfaceKind[] = [
  'regolith',
  'crystal',
  'basalt',
  'ice',
  'plaza',
  'water',
];

export function surfaceIndex(s: SurfaceKind): number {
  return Math.max(0, SURFACE_ORDER.indexOf(s));
}

export function createState(): GameState {
  const tiles = GRID_W * GRID_H;
  const occupancy: TileOccupant[] = new Array(tiles);
  for (let i = 0; i < tiles; i++) occupancy[i] = { kind: 'empty' };

  return {
    clock: { elapsed: 0, dayFraction: 0.28, day: 1, month: 1, year: 1, speed: 1 },
    weather: { kind: 'clear', intensity: 0, timer: 240 },
    economy: {
      cash: 120_000,
      loan: 40_000,
      interestRate: 0.04,
      admissionPrice: 22,
      history: [],
      current: {
        month: 1,
        rideRevenue: 0,
        shopRevenue: 0,
        admissionRevenue: 0,
        wages: 0,
        upkeep: 0,
        construction: 0,
        marketing: 0,
        loanInterest: 0,
      },
    },
    park: {
      rating: 620,
      guestCount: 0,
      guestsEver: 0,
      avgHappiness: 0.7,
      litter: 0,
      awards: [],
    },
    quality: { ...QUALITY_PRESETS.high },
    tool: { kind: 'inspect' },

    heights: new Float32Array((GRID_W + 1) * (GRID_H + 1)),
    surfaces: new Uint8Array(tiles),
    occupancy,
    litter: new Float32Array(tiles),
    beauty: new Float32Array(tiles),
    pathMask: new Uint8Array(tiles),

    entities: new Map(),
    guests: new Map(),
    staff: new Map(),

    unlocked: new Set<string>(),
    research: { targetId: null, progress: 0, budget: 800 },

    objectives: [],

    selection: { entityId: -1, guestId: -1 },

    entranceTile: { x: Math.floor(GRID_W / 2), z: GRID_H - 2 },

    nextEntityId: 1,
    nextGuestId: 1,
    nextStaffId: 1,

    renderTime: 0,
    introDone: false,
  };
}

// ---------------------------------------------------------------------------
// Terrain height helpers — heights live on grid vertices, not tile centres.
// ---------------------------------------------------------------------------

export function vertKey(x: number, z: number): number {
  return z * (GRID_W + 1) + x;
}

export function getVertHeight(s: GameState, x: number, z: number): number {
  const cx = Math.max(0, Math.min(GRID_W, x));
  const cz = Math.max(0, Math.min(GRID_H, z));
  return s.heights[vertKey(cx, cz)];
}

/** Average height of a tile's four corners. */
export function tileHeight(s: GameState, x: number, z: number): number {
  return (
    (getVertHeight(s, x, z) +
      getVertHeight(s, x + 1, z) +
      getVertHeight(s, x, z + 1) +
      getVertHeight(s, x + 1, z + 1)) *
    0.25
  );
}

/** Bilinearly sampled terrain height at continuous world coordinates. */
export function sampleHeightWorld(s: GameState, wx: number, wz: number): number {
  const TILE = 4;
  const fx = wx / TILE + GRID_W / 2;
  const fz = wz / TILE + GRID_H / 2;
  const x0 = Math.floor(fx);
  const z0 = Math.floor(fz);
  const tx = fx - x0;
  const tz = fz - z0;
  const h00 = getVertHeight(s, x0, z0);
  const h10 = getVertHeight(s, x0 + 1, z0);
  const h01 = getVertHeight(s, x0, z0 + 1);
  const h11 = getVertHeight(s, x0 + 1, z0 + 1);
  return (h00 * (1 - tx) + h10 * tx) * (1 - tz) + (h01 * (1 - tx) + h11 * tx) * tz;
}

export function occupantAt(s: GameState, x: number, z: number): TileOccupant {
  if (x < 0 || z < 0 || x >= GRID_W || z >= GRID_H) return { kind: 'empty' };
  return s.occupancy[tileKey(x, z)];
}

export function isWalkable(s: GameState, x: number, z: number): boolean {
  if (x < 0 || z < 0 || x >= GRID_W || z >= GRID_H) return false;
  return s.occupancy[tileKey(x, z)].kind === 'path';
}

/** Singleton state instance. Systems import this. */
export const state: GameState = createState();
