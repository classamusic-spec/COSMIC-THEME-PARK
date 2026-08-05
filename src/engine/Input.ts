/**
 * Cosmic Theme Park — input layer.
 *
 * One place that owns the browser's pointer/keyboard/touch mess and turns it
 * into a small, frame-stable API the rest of the game reads. Nothing in here
 * makes gameplay decisions: hotkeys are translated into bus events and the
 * systems that own that state react.
 *
 * Frame model
 * -----------
 * Raw DOM events accumulate into "pending" buckets. `InputSystem.update()`
 * latches those buckets into per-frame values and clears them. Because the
 * InputSystem is registered before the camera and after the build controller,
 * every reader inside one frame sees exactly the same numbers — no ordering
 * races, no "who consumed the wheel first" bugs.
 *
 * Latched-per-frame:  pointerDelta(), wheelDelta(), gesture()
 * Sticky-until-read:  consumeClick(), consumeSecondaryClick(), consumeKeyPress()
 * Live:               pointerNDC(), pointerPixels(), pointerDown(), keyHeld()
 */
import * as THREE from 'three';

import { bus } from '@/core/events';
import { state } from '@/core/store';
import type { GameContext, System } from '@/core/system';
import type { Rotation } from '@/core/types';

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/** Pointer travel (px) above which a press stops counting as a click. */
const CLICK_SLOP = 5;
/** Press duration (ms) above which a press stops counting as a click. */
const CLICK_TIME = 600;
/** Wheel deltas are normalised so one mouse notch ~= 1.0. */
const WHEEL_NOTCH = 100;
/** Per-frame clamp so a trackpad flick cannot teleport the camera. */
const WHEEL_CLAMP = 6;
/** Two-finger separation (px) below which pinch/twist are ignored as noise. */
const PINCH_MIN_SPAN = 24;

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

/** Per-frame touch gesture summary. Zeroed and refilled every frame. */
export interface GestureFrame {
  /** One-finger drag, in CSS pixels. */
  panX: number;
  panY: number;
  /** Two-finger pinch as a log ratio: > 0 means fingers spread (zoom in). */
  pinch: number;
  /** Two-finger twist, radians, positive = counter-clockwise on screen. */
  twist: number;
  /** Number of touch points currently down. */
  touches: number;
}

interface PointerSample {
  x: number;
  y: number;
  type: string;
}

const ndc = new THREE.Vector2(0, 0);
const px = new THREE.Vector2(-1, -1);
const frameDelta = new THREE.Vector2(0, 0);
const pendingDelta = new THREE.Vector2(0, 0);

const buttons = new Set<number>();
const held = new Set<string>();
const framePresses = new Set<string>();
const pendingPresses = new Set<string>();

const activePointers = new Map<number, PointerSample>();

const gestureFrame: GestureFrame = { panX: 0, panY: 0, pinch: 0, twist: 0, touches: 0 };
const gesturePending: GestureFrame = { panX: 0, panY: 0, pinch: 0, twist: 0, touches: 0 };

let pendingWheel = 0;
let frameWheel = 0;

let pendingClicks = 0;
let pendingSecondaryClicks = 0;

let overUI = false;
let overUIDirty = false;
let pointerInside = false;
/** False until the first pointer event, and again once the pointer leaves the window. */
let pointerSeen = false;

/** Where and when the current primary press started, for click classification. */
let pressX = 0;
let pressY = 0;
let pressTime = 0;
let pressTravel = 0;
let pressOverUI = false;

/** Two-finger gesture reference frame, rebuilt whenever the pair changes. */
let pinchSpan = 0;
let pinchAngle = 0;
let pinchValid = false;

const raycaster = new THREE.Raycaster();
let pickList: THREE.Object3D[] = [];
let pickRecursive = true;
const hits: THREE.Intersection[] = [];
let pick: THREE.Intersection | null = null;

/** Speed shown before the last Space-pause, so unpausing restores it. */
let speedBeforePause: 1 | 2 | 4 = 1;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Pointer position in normalised device coordinates (-1..1, +Y up).
 * Returns a shared vector — read it, do not mutate it.
 */
export function pointerNDC(): THREE.Vector2 {
  return ndc;
}

/**
 * Pointer position in CSS pixels relative to the canvas.
 * Returns a shared vector — read it, do not mutate it.
 */
export function pointerPixels(): THREE.Vector2 {
  return px;
}

/**
 * Pointer movement during this frame, in CSS pixels.
 * Returns a shared vector — read it, do not mutate it.
 */
export function pointerDelta(): THREE.Vector2 {
  return frameDelta;
}

/** Is a mouse button currently held? 0 = left, 1 = middle, 2 = right. */
export function pointerDown(button = 0): boolean {
  return buttons.has(button);
}

/** Any button at all. */
export function pointerAnyDown(): boolean {
  return buttons.size > 0;
}

/** Is a physical key held? Uses `KeyboardEvent.code` ("KeyW", "Space", ...). */
export function keyHeld(code: string): boolean {
  return held.has(code);
}

/** True on the single frame a key went down. Consuming clears it. */
export function consumeKeyPress(code: string): boolean {
  return framePresses.delete(code);
}

/** True once per completed left click on the world, then resets. */
export function consumeClick(): boolean {
  if (pendingClicks <= 0) return false;
  pendingClicks -= 1;
  return true;
}

/** True once per completed right click on the world, then resets. */
export function consumeSecondaryClick(): boolean {
  if (pendingSecondaryClicks <= 0) return false;
  pendingSecondaryClicks -= 1;
  return true;
}

/** Wheel movement for this frame in notches. Positive = scrolled down/away. */
export function wheelDelta(): number {
  return frameWheel;
}

/** Touch gesture summary for this frame. Shared object — read only. */
export function gesture(): Readonly<GestureFrame> {
  return gestureFrame;
}

/** True while the pointer sits over any element inside `#ui-root`. */
export function isPointerOverUI(): boolean {
  return overUI;
}

/** True while the pointer is inside the canvas. */
export function isPointerInside(): boolean {
  return pointerInside;
}

/**
 * Objects the input layer raycasts against every frame. Pass an empty array to
 * switch picking off (the raycast is skipped entirely when the list is empty).
 */
export function setPickList(objects: THREE.Object3D[], recursive = true): void {
  pickList = objects;
  pickRecursive = recursive;
  if (objects.length === 0) pick = null;
}

/** Nearest hit from the maintained pick list, or null. */
export function pickResult(): THREE.Intersection | null {
  return pick;
}

/**
 * The raycaster aimed down the pointer this frame. Callers may use
 * `pointerRaycaster().ray` directly, e.g. to intersect a math plane.
 */
export function pointerRaycaster(): THREE.Raycaster {
  return raycaster;
}

/** Recompute the raycaster from the current pointer + camera. */
export function syncRaycaster(camera: THREE.Camera): THREE.Raycaster {
  raycaster.setFromCamera(ndc, camera);
  return raycaster;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function elementIsUI(x: number, y: number): boolean {
  if (x < 0 || y < 0) return false;
  let node: Element | null = document.elementFromPoint(x, y);
  while (node) {
    if (node.id === 'ui-root') return true;
    node = node.parentElement;
  }
  return false;
}

function normaliseWheel(e: WheelEvent): number {
  let d = e.deltaY;
  if (e.deltaMode === 1) d *= 16; // lines
  else if (e.deltaMode === 2) d *= 400; // pages
  return d / WHEEL_NOTCH;
}

function resetGesture(g: GestureFrame): void {
  g.panX = 0;
  g.panY = 0;
  g.pinch = 0;
  g.twist = 0;
}

/** Shortest signed angular difference, so a twist never wraps by 2*PI. */
function angleDelta(a: number, b: number): number {
  let d = a - b;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function touchPair(): [PointerSample, PointerSample] | null {
  let a: PointerSample | null = null;
  let b: PointerSample | null = null;
  for (const p of activePointers.values()) {
    if (p.type === 'mouse') continue;
    if (!a) a = p;
    else if (!b) {
      b = p;
      break;
    }
  }
  return a && b ? [a, b] : null;
}

function rebuildPinchFrame(): void {
  const pair = touchPair();
  if (!pair) {
    pinchValid = false;
    return;
  }
  const dx = pair[1].x - pair[0].x;
  const dy = pair[1].y - pair[0].y;
  pinchSpan = Math.hypot(dx, dy);
  pinchAngle = Math.atan2(dy, dx);
  pinchValid = pinchSpan > PINCH_MIN_SPAN;
}

// ---------------------------------------------------------------------------
// Hotkeys — translated to events; this module never mutates game systems.
// ---------------------------------------------------------------------------

function emitSpeed(speed: 0 | 1 | 2 | 4): void {
  // The clock lives in core state and several systems mirror it; set it here so
  // a keypress is never silently swallowed, and announce it so UI can follow.
  state.clock.speed = speed;
  bus.emit('clock:speed', { speed });
}

function togglePause(): void {
  const cur = state.clock.speed;
  if (cur === 0) {
    emitSpeed(speedBeforePause);
  } else {
    speedBeforePause = cur;
    emitSpeed(0);
  }
}

function rotatePlacement(): void {
  const tool = state.tool;
  if (tool.kind !== 'place') return;
  const rotation = (((tool.rotation + 1) % 4) as Rotation);
  bus.emit('tool:changed', { kind: 'place', defId: tool.defId, rotation });
}

function handleHotkey(code: string): boolean {
  switch (code) {
    case 'Space':
      togglePause();
      return true;
    case 'Digit1':
    case 'Numpad1':
      emitSpeed(1);
      return true;
    case 'Digit2':
    case 'Numpad2':
      emitSpeed(2);
      return true;
    case 'Digit3':
    case 'Numpad3':
      emitSpeed(4);
      return true;
    case 'Escape':
      bus.emit('select:none', {});
      bus.emit('tool:changed', { kind: 'inspect' });
      return true;
    case 'KeyR':
      rotatePlacement();
      return true;
    case 'Delete':
    case 'Backspace':
      bus.emit('tool:changed', { kind: 'demolish' });
      return true;
    default:
      return false;
  }
}

/** Typing in a panel must never drive the park. */
function isTextEntryTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  const tag = el.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    el.isContentEditable === true
  );
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export class InputSystem implements System {
  readonly name = 'input';

  private canvas: HTMLCanvasElement | null = null;
  private detach: Array<() => void> = [];

  init(ctx: GameContext): void {
    const canvas = ctx.renderer.domElement;
    this.canvas = canvas;

    // Suppress the browser's own gestures; ours are better behaved.
    canvas.style.touchAction = 'none';
    if (canvas.tabIndex < 0) canvas.tabIndex = 0;

    const on = <K extends keyof HTMLElementEventMap>(
      el: HTMLElement,
      type: K,
      fn: (e: HTMLElementEventMap[K]) => void,
      opts?: AddEventListenerOptions,
    ): void => {
      el.addEventListener(type, fn as EventListener, opts);
      this.detach.push(() => el.removeEventListener(type, fn as EventListener, opts));
    };
    const onWin = <K extends keyof WindowEventMap>(
      type: K,
      fn: (e: WindowEventMap[K]) => void,
      opts?: AddEventListenerOptions,
    ): void => {
      window.addEventListener(type, fn as EventListener, opts);
      this.detach.push(() => window.removeEventListener(type, fn as EventListener, opts));
    };

    on(canvas, 'pointerdown', this.onPointerDown);
    // Move/up live on the window so a drag that leaves the canvas still tracks.
    onWin('pointermove', this.onPointerMove);
    onWin('pointerup', this.onPointerUp);
    onWin('pointercancel', this.onPointerUp);
    on(canvas, 'pointerenter', this.onPointerEnter);
    onWin('pointerout', this.onPointerOut);
    on(canvas, 'wheel', this.onWheel, { passive: false });
    on(canvas, 'contextmenu', this.onContextMenu);
    onWin('keydown', this.onKeyDown);
    onWin('keyup', this.onKeyUp);
    onWin('blur', this.onBlur);
  }

  // -- DOM handlers ---------------------------------------------------------

  private setPointer(e: PointerEvent): void {
    const canvas = this.canvas;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (px.x >= 0) {
      pendingDelta.x += x - px.x;
      pendingDelta.y += y - px.y;
    }
    px.set(x, y);
    ndc.set(
      rect.width > 0 ? (x / rect.width) * 2 - 1 : 0,
      rect.height > 0 ? -((y / rect.height) * 2 - 1) : 0,
    );
  }

  private onPointerDown = (e: PointerEvent): void => {
    const canvas = this.canvas;
    this.setPointer(e);
    pointerSeen = true;
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
    gesturePending.touches = activePointers.size;

    // Answer this one synchronously — click gating depends on it.
    overUI = elementIsUI(e.clientX, e.clientY);
    overUIDirty = false;

    if (e.pointerType === 'mouse') {
      buttons.add(e.button);
    } else {
      buttons.add(0);
    }

    if (e.button === 0 || e.button === 2 || e.pointerType !== 'mouse') {
      pressX = e.clientX;
      pressY = e.clientY;
      pressTime = performance.now();
      pressTravel = 0;
      pressOverUI = overUI;
    }

    if (activePointers.size >= 2) rebuildPinchFrame();

    // Keep keyboard focus on the canvas so hotkeys keep working after a click.
    if (!overUI && canvas) {
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        /* capture is best-effort; drags still track via window listeners */
      }
      canvas.focus({ preventScroll: true });
      e.preventDefault();
    }
  };

  private onPointerMove = (e: PointerEvent): void => {
    pointerSeen = true;
    const prev = activePointers.get(e.pointerId);
    const wasTracking = prev !== undefined;
    if (prev) {
      const dx = e.clientX - prev.x;
      const dy = e.clientY - prev.y;
      prev.x = e.clientX;
      prev.y = e.clientY;
      pressTravel += Math.hypot(dx, dy);

      if (e.pointerType !== 'mouse' && activePointers.size === 1) {
        gesturePending.panX += dx;
        gesturePending.panY += dy;
      }
    }

    // The primary pointer drives the shared cursor. For touch, only do so while
    // a single finger is down, or a pinch would drag the cursor across screen.
    const isPrimary = e.pointerType === 'mouse' || (wasTracking && activePointers.size === 1);
    if (isPrimary) this.setPointer(e);

    if (activePointers.size >= 2 && e.pointerType !== 'mouse') {
      const pair = touchPair();
      if (pair) {
        const dx = pair[1].x - pair[0].x;
        const dy = pair[1].y - pair[0].y;
        const span = Math.hypot(dx, dy);
        const ang = Math.atan2(dy, dx);
        if (pinchValid && span > PINCH_MIN_SPAN) {
          gesturePending.pinch += Math.log(span / pinchSpan);
          gesturePending.twist += angleDelta(ang, pinchAngle);
        }
        pinchSpan = span;
        pinchAngle = ang;
        pinchValid = span > PINCH_MIN_SPAN;
      }
    }

    overUIDirty = true;
  };

  private onPointerUp = (e: PointerEvent): void => {
    const tracked = activePointers.delete(e.pointerId);
    gesturePending.touches = activePointers.size;

    if (e.pointerType === 'mouse') buttons.delete(e.button);
    else if (activePointers.size === 0) buttons.clear();

    if (activePointers.size >= 2) rebuildPinchFrame();
    else pinchValid = false;

    const isPrimaryRelease = e.pointerType !== 'mouse' ? tracked : e.button === 0 || e.button === 2;
    if (isPrimaryRelease && tracked) {
      const travel = Math.max(pressTravel, Math.hypot(e.clientX - pressX, e.clientY - pressY));
      const quick = performance.now() - pressTime < CLICK_TIME;
      if (!pressOverUI && travel <= CLICK_SLOP && quick) {
        if (e.pointerType !== 'mouse' || e.button === 0) pendingClicks += 1;
        else pendingSecondaryClicks += 1;
      }
    }

    const canvas = this.canvas;
    if (canvas && canvas.hasPointerCapture?.(e.pointerId)) {
      canvas.releasePointerCapture(e.pointerId);
    }
    overUIDirty = true;
  };

  private onPointerEnter = (): void => {
    pointerSeen = true;
  };

  /**
   * Only a `pointerout` with no relatedTarget means the pointer actually left
   * the window. Leaving the canvas *for a HUD panel* is not leaving the game,
   * and clearing `overUI` here would let that click fall through to the world.
   */
  private onPointerOut = (e: PointerEvent): void => {
    if (e.relatedTarget === null) {
      pointerSeen = false;
      pointerInside = false;
      overUI = false;
      overUIDirty = false;
    }
  };

  private onWheel = (e: WheelEvent): void => {
    if (elementIsUI(e.clientX, e.clientY)) return; // let panels scroll
    e.preventDefault();
    pendingWheel += normaliseWheel(e);
  };

  private onContextMenu = (e: MouseEvent): void => {
    e.preventDefault(); // right-drag orbits, so no browser menu
  };

  private onKeyDown = (e: KeyboardEvent): void => {
    if (isTextEntryTarget(e.target)) return;
    if (!e.repeat) {
      held.add(e.code);
      pendingPresses.add(e.code);
      if (handleHotkey(e.code)) e.preventDefault();
    }
    // Arrows and space scroll the page otherwise.
    if (
      e.code === 'Space' ||
      e.code === 'ArrowUp' ||
      e.code === 'ArrowDown' ||
      e.code === 'ArrowLeft' ||
      e.code === 'ArrowRight'
    ) {
      e.preventDefault();
    }
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    held.delete(e.code);
  };

  private onBlur = (): void => {
    // Never leave a key or button stuck down after an alt-tab.
    held.clear();
    pendingPresses.clear();
    buttons.clear();
    activePointers.clear();
    pinchValid = false;
    pointerInside = false;
    pendingDelta.set(0, 0);
    gesturePending.touches = 0;
    resetGesture(gesturePending);
  };

  // -- frame ----------------------------------------------------------------

  update(_dt: number, ctx: GameContext): void {
    // Latch the pending buckets so every reader this frame agrees.
    frameDelta.copy(pendingDelta);
    pendingDelta.set(0, 0);

    frameWheel = Math.max(-WHEEL_CLAMP, Math.min(WHEEL_CLAMP, pendingWheel));
    pendingWheel = 0;

    gestureFrame.panX = gesturePending.panX;
    gestureFrame.panY = gesturePending.panY;
    gestureFrame.pinch = gesturePending.pinch;
    gestureFrame.twist = gesturePending.twist;
    gestureFrame.touches = gesturePending.touches;
    resetGesture(gesturePending);

    // Key-press edges last exactly one frame, whether or not anyone read them.
    framePresses.clear();
    for (const code of pendingPresses) framePresses.add(code);
    pendingPresses.clear();

    const canvas = this.canvas;
    if (canvas && pointerSeen) {
      const rect = canvas.getBoundingClientRect();
      pointerInside = px.x >= 0 && px.y >= 0 && px.x < rect.width && px.y < rect.height;
      // One layout-forcing hit-test per frame at most, not one per pointermove.
      // Frozen while a button is held: crossing a HUD panel mid-drag must not
      // abort the drag.
      if (overUIDirty && buttons.size === 0) {
        overUIDirty = false;
        overUI = elementIsUI(rect.left + px.x, rect.top + px.y);
      }
    } else {
      pointerInside = false;
    }

    // Maintained pick against whatever the build/select layers registered.
    if (pickList.length > 0 && !overUI && pointerInside) {
      raycaster.setFromCamera(ndc, ctx.camera);
      hits.length = 0;
      raycaster.intersectObjects(pickList, pickRecursive, hits);
      pick = hits.length > 0 ? hits[0] : null;
    } else {
      pick = null;
    }
  }

  dispose(): void {
    for (const off of this.detach) off();
    this.detach.length = 0;
    this.canvas = null;
    held.clear();
    framePresses.clear();
    pendingPresses.clear();
    buttons.clear();
    activePointers.clear();
    pickList = [];
    pick = null;
    hits.length = 0;
    pendingClicks = 0;
    pendingSecondaryClicks = 0;
    pendingWheel = 0;
    frameWheel = 0;
    overUI = false;
    pointerInside = false;
    pointerSeen = false;
    resetGesture(gestureFrame);
    resetGesture(gesturePending);
  }
}
