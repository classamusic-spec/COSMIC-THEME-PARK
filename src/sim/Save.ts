/**
 * Save / load — the whole park, in one compact versioned blob.
 *
 * Shape of a slot in `localStorage`:
 *
 *   cosmic.save.v1.meta.<slot>   small JSON header, read by the load menu
 *   cosmic.save.v1.data.<slot>   the full serialised `GameState`
 *
 * Splitting the header out means `listSaves()` never has to parse a megabyte
 * of guests just to draw a menu row.
 *
 * Two things make the blob small enough to live inside a 5 MB storage quota
 * with 900 guests in the park:
 *
 *  - **Typed arrays go to base64.** Heights, surfaces, litter, beauty and the
 *    path mask are ~110 KB of binary that would otherwise be ~450 KB of JSON
 *    numbers. Tile occupancy is flattened to two parallel typed arrays (kind
 *    code + id) and gets the same treatment.
 *  - **Numbers are rounded to four decimals** on the way out. Nothing in the
 *    simulation is sensitive past that, and it roughly halves the text.
 *
 * Guest and staff *paths* are deliberately dropped. They are the largest and
 * least valuable thing in the file — a guest with an empty path simply asks
 * the pathfinder for a new one on its next decision tick, which is a state the
 * simulation already handles constantly.
 *
 * Loading restores **into** the existing `state` object rather than replacing
 * it: terrain, paths and the renderers all hold live references to the same
 * typed arrays and Maps, so they are refilled in place and then told to rebuild
 * with `state:reloaded`.
 *
 * A blob from a different `SAVE_VERSION` is refused with an explanation. It is
 * never partially applied — a half-loaded park is far worse than a declined
 * load.
 */
import { MONTH_NAMES, formatCredits } from '@/core/clock';
import { bus, toast } from '@/core/events';
import { GRID_H, GRID_W, type Guest, type Objective, type PlacedEntity, type Staff, type TileOccupant } from '@/core/types';
import { state, type GameState } from '@/core/store';
import type { GameContext, System } from '@/core/system';

// ---------------------------------------------------------------------------
// Slots + keys
// ---------------------------------------------------------------------------

export const SAVE_VERSION = 1;

const KEY_ROOT = 'cosmic.save.v1';
const metaKey = (slot: number): string => `${KEY_ROOT}.meta.${slot}`;
const dataKey = (slot: number): string => `${KEY_ROOT}.data.${slot}`;

/** Slot 0 is the rolling autosave; 1..3 are the player's named slots. */
export const AUTOSAVE_SLOT = 0;
export const NAMED_SLOTS = [1, 2, 3] as const;
const ALL_SLOTS = [0, 1, 2, 3] as const;

export interface SaveMeta {
  slot: number;
  name: string;
  /** Human date string, e.g. "5 Aug 2026, 14:02". */
  date: string;
  /** In-game date, e.g. "Apogee 3, Yr 2". */
  parkDate: string;
  cash: number;
  rating: number;
  guests: number;
  version: number;
}

function storage(): Storage | null {
  try {
    const s = window.localStorage;
    // Some privacy modes expose the object but throw on write.
    const probe = `${KEY_ROOT}.probe`;
    s.setItem(probe, '1');
    s.removeItem(probe);
    return s;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// base64 <-> typed arrays
// ---------------------------------------------------------------------------

const B64_CHUNK = 8192;

function bytesToB64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += B64_CHUNK) {
    const slice = bytes.subarray(i, Math.min(i + B64_CHUNK, bytes.length));
    let s = '';
    for (let j = 0; j < slice.length; j++) s += String.fromCharCode(slice[j]);
    out += s;
  }
  return btoa(out);
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function f32ToB64(a: Float32Array): string {
  return bytesToB64(new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
}

function i32ToB64(a: Int32Array): string {
  return bytesToB64(new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
}

function b64ToF32(b64: string): Float32Array {
  const bytes = b64ToBytes(b64);
  // atob output is not guaranteed to be 4-byte aligned, so copy into a fresh
  // buffer rather than viewing it.
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return new Float32Array(copy.buffer, 0, Math.floor(copy.length / 4));
}

function b64ToI32(b64: string): Int32Array {
  const bytes = b64ToBytes(b64);
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return new Int32Array(copy.buffer, 0, Math.floor(copy.length / 4));
}

// ---------------------------------------------------------------------------
// Tile occupancy packing
// ---------------------------------------------------------------------------

const OCC_KINDS = ['empty', 'path', 'building', 'track', 'scenery'] as const;
type OccKind = (typeof OCC_KINDS)[number];

function packOccupancy(occ: readonly TileOccupant[]): { kinds: string; ids: string } {
  const kinds = new Uint8Array(occ.length);
  const ids = new Int32Array(occ.length);
  for (let i = 0; i < occ.length; i++) {
    const o = occ[i];
    const k = OCC_KINDS.indexOf(o.kind as OccKind);
    kinds[i] = k < 0 ? 0 : k;
    ids[i] = o.kind === 'path' ? o.pathId : o.kind === 'empty' ? 0 : o.entityId;
  }
  return { kinds: bytesToB64(kinds), ids: i32ToB64(ids) };
}

function unpackOccupancy(target: TileOccupant[], kindsB64: string, idsB64: string): void {
  const kinds = b64ToBytes(kindsB64);
  const ids = b64ToI32(idsB64);
  const n = target.length;
  for (let i = 0; i < n; i++) {
    const k = i < kinds.length ? kinds[i] : 0;
    const id = i < ids.length ? ids[i] : 0;
    switch (OCC_KINDS[k] ?? 'empty') {
      case 'path':
        target[i] = { kind: 'path', pathId: id };
        break;
      case 'building':
        target[i] = { kind: 'building', entityId: id };
        break;
      case 'track':
        target[i] = { kind: 'track', entityId: id };
        break;
      case 'scenery':
        target[i] = { kind: 'scenery', entityId: id };
        break;
      default:
        target[i] = { kind: 'empty' };
        break;
    }
  }
}

// ---------------------------------------------------------------------------
// Blob shape
// ---------------------------------------------------------------------------

/** Guests minus their (regenerable, expensive) path. */
type SavedGuest = Omit<Guest, 'path' | 'pathIndex'>;
type SavedStaff = Omit<Staff, 'path' | 'pathIndex'>;

interface SaveBlob {
  version: number;
  grid: { w: number; h: number };
  clock: GameState['clock'];
  weather: GameState['weather'];
  economy: GameState['economy'];
  park: GameState['park'];
  quality: GameState['quality'];
  tool: GameState['tool'];

  heights: string;
  surfaces: string;
  litter: string;
  beauty: string;
  pathMask: string;
  occKinds: string;
  occIds: string;

  entities: PlacedEntity[];
  guests: SavedGuest[];
  staff: SavedStaff[];

  unlocked: string[];
  research: GameState['research'];
  objectives: Objective[];
  entranceTile: { x: number; z: number };
  nextEntityId: number;
  nextGuestId: number;
  nextStaffId: number;
  introDone: boolean;
}

/** Trim float noise; nothing here is meaningful past four decimals. */
function roundReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.round(value * 1e4) / 1e4;
  }
  return value;
}

function serialize(): string {
  const s = state;

  const guests: SavedGuest[] = [];
  for (const g of s.guests.values()) {
    const { path: _p, pathIndex: _pi, ...rest } = g;
    guests.push(rest);
  }
  const staff: SavedStaff[] = [];
  for (const st of s.staff.values()) {
    const { path: _p, pathIndex: _pi, ...rest } = st;
    staff.push(rest);
  }

  const occ = packOccupancy(s.occupancy);

  const blob: SaveBlob = {
    version: SAVE_VERSION,
    grid: { w: GRID_W, h: GRID_H },
    clock: s.clock,
    weather: s.weather,
    economy: s.economy,
    park: s.park,
    quality: s.quality,
    tool: s.tool,

    heights: f32ToB64(s.heights),
    surfaces: bytesToB64(s.surfaces),
    litter: f32ToB64(s.litter),
    beauty: f32ToB64(s.beauty),
    pathMask: bytesToB64(s.pathMask),
    occKinds: occ.kinds,
    occIds: occ.ids,

    entities: [...s.entities.values()],
    guests,
    staff,

    unlocked: [...s.unlocked],
    research: s.research,
    objectives: s.objectives,
    entranceTile: s.entranceTile,
    nextEntityId: s.nextEntityId,
    nextGuestId: s.nextGuestId,
    nextStaffId: s.nextStaffId,
    introDone: s.introDone,
  };

  return JSON.stringify(blob, roundReplacer);
}

/** Copy a decoded typed array into the live one, which renderers alias. */
function fillF32(target: Float32Array, src: Float32Array): void {
  const n = Math.min(target.length, src.length);
  for (let i = 0; i < n; i++) target[i] = src[i];
  for (let i = n; i < target.length; i++) target[i] = 0;
}

function fillU8(target: Uint8Array, src: Uint8Array): void {
  const n = Math.min(target.length, src.length);
  for (let i = 0; i < n; i++) target[i] = src[i];
  for (let i = n; i < target.length; i++) target[i] = 0;
}

function deserialize(blob: SaveBlob): void {
  const s = state;

  Object.assign(s.clock, blob.clock);
  Object.assign(s.weather, blob.weather);
  Object.assign(s.economy, blob.economy);
  Object.assign(s.park, blob.park);
  Object.assign(s.quality, blob.quality);
  s.tool = blob.tool ?? { kind: 'inspect' };

  fillF32(s.heights, b64ToF32(blob.heights));
  fillU8(s.surfaces, b64ToBytes(blob.surfaces));
  fillF32(s.litter, b64ToF32(blob.litter));
  fillF32(s.beauty, b64ToF32(blob.beauty));
  fillU8(s.pathMask, b64ToBytes(blob.pathMask));
  unpackOccupancy(s.occupancy, blob.occKinds, blob.occIds);

  s.entities.clear();
  for (const e of blob.entities) s.entities.set(e.id, e);

  s.guests.clear();
  for (const g of blob.guests) {
    s.guests.set(g.id, { ...g, path: [], pathIndex: 0 } as Guest);
  }

  s.staff.clear();
  for (const st of blob.staff) {
    s.staff.set(st.id, { ...st, path: [], pathIndex: 0 } as Staff);
  }

  s.unlocked.clear();
  for (const id of blob.unlocked) s.unlocked.add(id);

  Object.assign(s.research, blob.research);

  s.objectives.length = 0;
  for (const o of blob.objectives) s.objectives.push(o);

  s.entranceTile.x = blob.entranceTile.x;
  s.entranceTile.z = blob.entranceTile.z;
  s.nextEntityId = blob.nextEntityId;
  s.nextGuestId = blob.nextGuestId;
  s.nextStaffId = blob.nextStaffId;
  // Always true on load, whatever the blob says: replaying the opening camera
  // sweep over an established park would be jarring, not cinematic.
  s.introDone = true;

  s.selection.entityId = -1;
  s.selection.guestId = -1;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function parkDateString(): string {
  const c = state.clock;
  return `${MONTH_NAMES[(c.month - 1) % MONTH_NAMES.length]} ${c.day}, Yr ${c.year}`;
}

function defaultName(slot: number): string {
  return slot === AUTOSAVE_SLOT ? 'Autosave' : `Slot ${slot}`;
}

function isValidSlot(slot: number): boolean {
  return Number.isInteger(slot) && slot >= 0 && slot < ALL_SLOTS.length;
}

/**
 * Write the whole park into `slot`. Returns false (with a toast) rather than
 * throwing if storage is unavailable or full — losing a save is annoying,
 * crashing the game on top of it is unforgivable.
 */
export function saveGame(slot: number, name?: string): boolean {
  if (!isValidSlot(slot)) return false;
  const store = storage();
  if (!store) {
    toast('This browser will not let the park save locally.', 'warn');
    return false;
  }

  let data: string;
  try {
    data = serialize();
  } catch (err) {
    console.error('[save] serialisation failed', err);
    toast('Something went wrong writing the save. Nothing was lost.', 'bad');
    return false;
  }

  const meta: SaveMeta = {
    slot,
    name: name ?? readMeta(slot)?.name ?? defaultName(slot),
    date: new Date().toLocaleString(),
    parkDate: parkDateString(),
    cash: Math.round(state.economy.cash),
    rating: Math.round(state.park.rating),
    guests: state.park.guestCount,
    version: SAVE_VERSION,
  };

  try {
    store.setItem(dataKey(slot), data);
    store.setItem(metaKey(slot), JSON.stringify(meta));
  } catch (err) {
    console.error('[save] storage write failed', err);
    // A partial write is worse than none — drop whatever landed.
    try {
      store.removeItem(dataKey(slot));
      store.removeItem(metaKey(slot));
    } catch {
      /* nothing else to try */
    }
    toast('No room left to save. Try deleting an old save slot.', 'warn');
    return false;
  }

  if (slot !== AUTOSAVE_SLOT) {
    toast(`Park saved to ${meta.name}.`, 'good');
  }
  return true;
}

function readMeta(slot: number): SaveMeta | null {
  const store = storage();
  if (!store) return null;
  const raw = store.getItem(metaKey(slot));
  if (!raw) return null;
  try {
    const m = JSON.parse(raw) as SaveMeta;
    return typeof m?.slot === 'number' ? m : null;
  } catch {
    return null;
  }
}

/**
 * Restore a slot. A version mismatch, a missing slot or corrupt JSON all
 * decline politely and leave the running park untouched.
 */
export function loadGame(slot: number): boolean {
  if (!isValidSlot(slot)) return false;
  const store = storage();
  if (!store) return false;

  const raw = store.getItem(dataKey(slot));
  if (!raw) {
    toast('That save slot is empty.', 'warn');
    return false;
  }

  let blob: SaveBlob;
  try {
    blob = JSON.parse(raw) as SaveBlob;
  } catch (err) {
    console.error('[save] corrupt blob in slot', slot, err);
    toast('That save could not be read, so it was left alone.', 'bad');
    return false;
  }

  if (blob?.version !== SAVE_VERSION) {
    toast(
      `That save is from an older version of Cosmic Theme Park (v${blob?.version ?? '?'}), so it cannot be opened.`,
      'warn',
    );
    return false;
  }
  if (blob.grid?.w !== GRID_W || blob.grid?.h !== GRID_H) {
    toast('That save was made on a different park grid and cannot be opened.', 'warn');
    return false;
  }

  try {
    deserialize(blob);
  } catch (err) {
    console.error('[save] deserialisation failed', err);
    toast('That save could not be opened.', 'bad');
    return false;
  }

  bus.emit('state:reloaded', {});
  bus.emit('select:none', {});
  const meta = readMeta(slot);
  toast(
    `Loaded ${meta?.name ?? defaultName(slot)} — ${parkDateString()}, ${formatCredits(state.economy.cash)} in the bank.`,
    'good',
  );
  return true;
}

/** Every occupied slot, newest first is not assumed — slot order is stable. */
export function listSaves(): { slot: number; name: string; date: string }[] {
  const out: { slot: number; name: string; date: string }[] = [];
  for (const slot of ALL_SLOTS) {
    const m = readMeta(slot);
    if (!m) continue;
    out.push({ slot, name: m.name, date: m.date });
  }
  return out;
}

/** Full headers, for a load menu that wants to show cash and park date. */
export function listSaveDetails(): SaveMeta[] {
  const out: SaveMeta[] = [];
  for (const slot of ALL_SLOTS) {
    const m = readMeta(slot);
    if (m) out.push(m);
  }
  return out;
}

export function deleteSave(slot: number): void {
  if (!isValidSlot(slot)) return;
  const store = storage();
  if (!store) return;
  store.removeItem(dataKey(slot));
  store.removeItem(metaKey(slot));
}

export function hasSave(slot: number): boolean {
  return readMeta(slot) !== null;
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export class SaveSystem implements System {
  readonly name = 'save';

  private unsub: Array<() => void> = [];

  init(_ctx: GameContext): void {
    // Autosave on the month roll. Deliberately no auto-*load* on boot: a
    // returning player should choose to reopen their park, and the screenshot
    // harness must always start from a clean world.
    this.unsub.push(
      bus.on('economy:month', () => {
        saveGame(AUTOSAVE_SLOT, 'Autosave');
      }),
    );
  }

  dispose(): void {
    for (const off of this.unsub) off();
    this.unsub = [];
  }

  // Instance forwarders, for systems that reach this through `ctx.get('save')`.
  save(slot: number, name?: string): boolean {
    return saveGame(slot, name);
  }

  load(slot: number): boolean {
    return loadGame(slot);
  }

  list(): { slot: number; name: string; date: string }[] {
    return listSaves();
  }

  remove(slot: number): void {
    deleteSave(slot);
  }
}
