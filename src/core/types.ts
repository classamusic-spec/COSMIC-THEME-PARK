/**
 * Cosmic Theme Park — shared type contract.
 *
 * This file is the vocabulary every subsystem compiles against. It is
 * intentionally dependency-free (no three.js imports) so that simulation,
 * UI and rendering layers can all consume it without cycles.
 */

// ---------------------------------------------------------------------------
// Geometry / grid
// ---------------------------------------------------------------------------

/** Integer tile coordinate on the park grid. */
export interface TileCoord {
  x: number;
  z: number;
}

/** Continuous world-space position, in metres. Y is up. */
export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

/** Size of one grid tile in world metres. */
export const TILE_SIZE = 4;

/** Park grid dimensions (tiles). */
export const GRID_W = 96;
export const GRID_H = 96;

export type Rotation = 0 | 1 | 2 | 3;

export function tileKey(x: number, z: number): number {
  return z * GRID_W + x;
}

export function keyToTile(key: number): TileCoord {
  return { x: key % GRID_W, z: Math.floor(key / GRID_W) };
}

export function inBounds(x: number, z: number): boolean {
  return x >= 0 && z >= 0 && x < GRID_W && z < GRID_H;
}

/** Convert tile coord -> world-space centre of that tile. */
export function tileToWorld(x: number, z: number): { x: number; z: number } {
  return {
    x: (x - GRID_W / 2 + 0.5) * TILE_SIZE,
    z: (z - GRID_H / 2 + 0.5) * TILE_SIZE,
  };
}

/** Convert world-space position -> tile coord (floored). */
export function worldToTile(wx: number, wz: number): TileCoord {
  return {
    x: Math.floor(wx / TILE_SIZE + GRID_W / 2),
    z: Math.floor(wz / TILE_SIZE + GRID_H / 2),
  };
}

// ---------------------------------------------------------------------------
// Terrain
// ---------------------------------------------------------------------------

export type SurfaceKind =
  | 'regolith'      // default lunar dust
  | 'crystal'       // glowing crystal shelf
  | 'basalt'        // dark volcanic rock
  | 'ice'           // frozen volatile deposit
  | 'plaza'         // developed park ground
  | 'water';        // liquid methane pool

export interface TerrainSample {
  /** Height in world metres at the tile's north-west corner. */
  height: number;
  surface: SurfaceKind;
}

// ---------------------------------------------------------------------------
// Tile occupancy
// ---------------------------------------------------------------------------

export type TileOccupant =
  | { kind: 'empty' }
  | { kind: 'path'; pathId: number }
  | { kind: 'building'; entityId: number }
  | { kind: 'track'; entityId: number }
  | { kind: 'scenery'; entityId: number };

// ---------------------------------------------------------------------------
// Catalog — every placeable thing in the game
// ---------------------------------------------------------------------------

export type BuildCategory =
  | 'path'
  | 'ride'
  | 'shop'
  | 'facility'
  | 'scenery'
  | 'terrain';

export type RideClass = 'thrill' | 'gentle' | 'kiddie' | 'coaster' | 'transport' | 'water';

/** Shared fields for anything the player can place. */
export interface CatalogItemBase {
  id: string;
  name: string;
  /** One-line flavour text shown in the build menu. */
  blurb: string;
  category: BuildCategory;
  /** Footprint in tiles (before rotation). */
  footprint: { w: number; h: number };
  /** Capital cost in credits. */
  cost: number;
  /** Ongoing cost per in-game month. */
  upkeep: number;
  /** Research tier: 0 = available from day one. */
  tier: number;
  /** Emoji/glyph used by the UI when no icon render exists. */
  glyph: string;
}

export interface RideDef extends CatalogItemBase {
  category: 'ride';
  rideClass: RideClass;
  /** Base ratings 0..10 before scenery/design modifiers. */
  excitement: number;
  intensity: number;
  nausea: number;
  /** Guests carried per dispatch. */
  capacity: number;
  /** Seconds for one full cycle at 1x sim speed. */
  rideDuration: number;
  /** Seconds to load/unload. */
  loadDuration: number;
  /** Default ticket price in credits. */
  defaultPrice: number;
  /** Minimum guest age band that will ride it. */
  minAgeBand: AgeBand;
  /** Height of the ride envelope in metres — used for camera framing + LOD. */
  envelopeHeight: number;
}

export type ShopGood =
  | 'food'
  | 'drink'
  | 'souvenir'
  | 'restroom'
  | 'firstaid'
  | 'info';

export interface ShopDef extends CatalogItemBase {
  category: 'shop' | 'facility';
  good: ShopGood;
  /** How much one purchase restores of the matching need (0..1). */
  satisfies: number;
  defaultPrice: number;
  /** Cost to the park of one unit sold. */
  unitCost: number;
}

export interface SceneryDef extends CatalogItemBase {
  category: 'scenery';
  /** Contribution to the local "wow" field that boosts nearby ride excitement. */
  beauty: number;
  /** Radius in tiles over which beauty applies. */
  beautyRadius: number;
  /** Height in metres, for placement collision + LOD. */
  height: number;
}

export interface PathDef extends CatalogItemBase {
  category: 'path';
  /** Walk-speed multiplier. */
  speed: number;
  beauty: number;
}

export type CatalogItem = RideDef | ShopDef | SceneryDef | PathDef;

export function isRide(i: CatalogItem): i is RideDef {
  return i.category === 'ride';
}
export function isShop(i: CatalogItem): i is ShopDef {
  return i.category === 'shop' || i.category === 'facility';
}
export function isScenery(i: CatalogItem): i is SceneryDef {
  return i.category === 'scenery';
}

// ---------------------------------------------------------------------------
// Placed entities
// ---------------------------------------------------------------------------

export type EntityStatus = 'operating' | 'closed' | 'broken' | 'testing' | 'construction';

export interface PlacedEntity {
  id: number;
  defId: string;
  category: BuildCategory;
  origin: TileCoord;
  rotation: Rotation;
  /** World-space anchor (centre of footprint, on the ground). */
  world: Vec3Like;
  status: EntityStatus;
  /** Ticket / item price set by the player. */
  price: number;
  // --- Ride-only runtime state (undefined for non-rides) ---
  queue?: number[];          // guest ids waiting
  riders?: number[];         // guest ids currently on board
  cycleTimer?: number;       // seconds remaining in current phase
  phase?: 'loading' | 'running' | 'unloading' | 'idle';
  reliability?: number;      // 0..1, decays with use
  breakdownTimer?: number;   // seconds until repaired
  /** Ratings after scenery + layout modifiers. */
  ratings?: { excitement: number; intensity: number; nausea: number };
  /** Lifetime stats. */
  stats: {
    totalRiders: number;
    revenue: number;
    /** Rolling popularity 0..1 driven by guest satisfaction. */
    popularity: number;
  };
  /** Tiles occupied, cached for fast teardown. */
  tiles: number[];
  /** Entrance tile that guests walk to (usually adjacent to footprint). */
  entrance?: TileCoord;
  exit?: TileCoord;
  /** Custom coaster track, if this is a designed coaster. */
  trackId?: number;
}

// ---------------------------------------------------------------------------
// Guests
// ---------------------------------------------------------------------------

export type AgeBand = 'child' | 'teen' | 'adult' | 'senior';

export interface GuestNeeds {
  /** All 0..1 where 1 = fully satisfied / comfortable. */
  hunger: number;
  thirst: number;
  bathroom: number;
  energy: number;
  /** 0..1 where 1 = ecstatic. */
  happiness: number;
  /** 0..1 where 1 = about to be sick. */
  nausea: number;
}

export type GuestGoal =
  | { kind: 'wander' }
  | { kind: 'ride'; entityId: number }
  | { kind: 'shop'; entityId: number; good: ShopGood }
  | { kind: 'queue'; entityId: number }
  | { kind: 'onRide'; entityId: number }
  | { kind: 'leave' }
  | { kind: 'sit'; entityId: number };

export interface Guest {
  id: number;
  name: string;
  ageBand: AgeBand;
  /** Continuous world position. */
  pos: Vec3Like;
  /** Facing angle in radians. */
  heading: number;
  speed: number;
  needs: GuestNeeds;
  /** Credits in the guest's pocket. */
  cash: number;
  /** How much they'll tolerate paying, 0..1 relative to expectation. */
  generosity: number;
  /** Preference for intensity, 0..1. Children skew low. */
  thrillTolerance: number;
  goal: GuestGoal;
  /** Current path as tile keys, consumed front-to-back. */
  path: number[];
  pathIndex: number;
  /** Most recent thought, surfaced in UI bubbles. */
  thought: string;
  thoughtTimer: number;
  /** Seconds since spawn. */
  age: number;
  /** Cosmetic palette indices chosen at spawn. */
  look: { suit: number; visor: number; accent: number; scale: number };
  /** Rides already experienced, to avoid immediate repeats. */
  ridden: number[];
  /** True once the guest has entered the park proper. */
  inPark: boolean;
}

// ---------------------------------------------------------------------------
// Staff
// ---------------------------------------------------------------------------

export type StaffRole = 'janitor' | 'mechanic' | 'entertainer' | 'security';

export interface Staff {
  id: number;
  role: StaffRole;
  name: string;
  pos: Vec3Like;
  heading: number;
  path: number[];
  pathIndex: number;
  /** Entity currently being serviced, if any. */
  target?: number;
  wage: number;
  /** Cosmetic. */
  look: { suit: number; accent: number };
}

// ---------------------------------------------------------------------------
// Economy
// ---------------------------------------------------------------------------

export interface LedgerLine {
  label: string;
  amount: number;
}

export interface FinanceMonth {
  month: number;
  rideRevenue: number;
  shopRevenue: number;
  admissionRevenue: number;
  wages: number;
  upkeep: number;
  construction: number;
  marketing: number;
  loanInterest: number;
}

export interface Economy {
  cash: number;
  loan: number;
  interestRate: number;
  admissionPrice: number;
  /** Rolling 24-month history, newest last. */
  history: FinanceMonth[];
  current: FinanceMonth;
}

// ---------------------------------------------------------------------------
// Time / weather / world
// ---------------------------------------------------------------------------

export interface GameClock {
  /** Total elapsed in-game seconds. */
  elapsed: number;
  /** 0..1 through the current day. */
  dayFraction: number;
  day: number;
  month: number;
  year: number;
  /** 0 = paused, 1 = normal, 2/4 = fast. */
  speed: 0 | 1 | 2 | 4;
}

export type WeatherKind = 'clear' | 'dust' | 'meteor' | 'aurora' | 'eclipse';

export interface Weather {
  kind: WeatherKind;
  /** 0..1 intensity ramp. */
  intensity: number;
  /** Seconds until the next weather roll. */
  timer: number;
}

// ---------------------------------------------------------------------------
// Park-level aggregates
// ---------------------------------------------------------------------------

export interface ParkStats {
  /** 0..1000, RCT-style. */
  rating: number;
  guestCount: number;
  guestsEver: number;
  /** Rolling averages, 0..1. */
  avgHappiness: number;
  /** Litter tiles. */
  litter: number;
  awards: string[];
}

export interface Objective {
  id: string;
  text: string;
  /** 0..1 */
  progress: number;
  complete: boolean;
}

// ---------------------------------------------------------------------------
// Notifications / events surfaced to the player
// ---------------------------------------------------------------------------

export type ToastTone = 'info' | 'good' | 'warn' | 'bad';

export interface Toast {
  id: number;
  tone: ToastTone;
  text: string;
  ttl: number;
  /** Optional world position to fly the camera to when clicked. */
  focus?: Vec3Like;
}

// ---------------------------------------------------------------------------
// Tool / interaction modes
// ---------------------------------------------------------------------------

export type ToolMode =
  | { kind: 'inspect' }
  | { kind: 'place'; defId: string; rotation: Rotation }
  | { kind: 'path'; defId: string }
  | { kind: 'demolish' }
  | { kind: 'terrain'; op: 'raise' | 'lower' | 'level' | 'paint'; surface?: SurfaceKind }
  | { kind: 'coaster'; trackId: number };

// ---------------------------------------------------------------------------
// Quality settings
// ---------------------------------------------------------------------------

export interface QualitySettings {
  preset: 'low' | 'medium' | 'high' | 'ultra';
  shadows: boolean;
  shadowMapSize: number;
  bloom: boolean;
  ssao: boolean;
  motionBlur: boolean;
  volumetrics: boolean;
  maxGuests: number;
  pixelRatioCap: number;
  anisotropy: number;
}

export const QUALITY_PRESETS: Record<QualitySettings['preset'], QualitySettings> = {
  low: {
    preset: 'low', shadows: false, shadowMapSize: 1024, bloom: true, ssao: false,
    motionBlur: false, volumetrics: false, maxGuests: 200, pixelRatioCap: 1, anisotropy: 2,
  },
  medium: {
    preset: 'medium', shadows: true, shadowMapSize: 2048, bloom: true, ssao: false,
    motionBlur: false, volumetrics: true, maxGuests: 500, pixelRatioCap: 1.25, anisotropy: 4,
  },
  high: {
    preset: 'high', shadows: true, shadowMapSize: 3072, bloom: true, ssao: true,
    motionBlur: true, volumetrics: true, maxGuests: 900, pixelRatioCap: 1.5, anisotropy: 8,
  },
  ultra: {
    preset: 'ultra', shadows: true, shadowMapSize: 4096, bloom: true, ssao: true,
    motionBlur: true, volumetrics: true, maxGuests: 1400, pixelRatioCap: 2, anisotropy: 16,
  },
};

// ---------------------------------------------------------------------------
// Worlds / biomes
// ---------------------------------------------------------------------------

export interface WorldDef {
  id: string;
  name: string;
  tagline: string;
  /** Only 'luna-prime' is fully implemented in v1; others are previews. */
  unlocked: boolean;
  gravity: number;
  /** Palette used by terrain + sky shaders. */
  palette: {
    ground: [number, number, number];
    groundAccent: [number, number, number];
    skyTop: [number, number, number];
    skyHorizon: [number, number, number];
    sun: [number, number, number];
    fog: [number, number, number];
    nebulaA: [number, number, number];
    nebulaB: [number, number, number];
  };
}
