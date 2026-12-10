import {
  LOGICAL_HEIGHT,
  LOGICAL_WIDTH_4_3,
  type ControlSettings,
  type GamepadFamily,
  type InputDeviceMode,
  type InputFrame,
  type KeyBindings,
  type WorldMap,
} from '@/contracts';
import type { CameraController } from '@/render/camera';
import {
  DEFAULT_CONTROL_SETTINGS,
  GamepadManager,
  applyControllerAimAssist,
  detectGamepadFamily,
  type AimAssistEnemy,
  type GamepadDebugSnapshot,
  type GamepadDisconnectInfo,
  type GamepadLike,
  type GamepadPollResult,
  type GamepadProfileKind,
  type RumblePreset,
  type RumbleSpec,
} from './gamepad';
import {
  TouchControlsManager,
  detectMobileOrTouchEnvironment,
  triggerTouchHaptic,
  type TouchEnvironmentLike,
} from './touch-controls';

export const DEFAULT_KEYBINDINGS: KeyBindings = {
  up: 'KeyW',
  down: 'KeyS',
  left: 'KeyA',
  right: 'KeyD',
  swap: 'KeyQ',
  pickup: 'KeyE',
  pause: 'Escape',
  activeAlt: 'Space',
};

export interface PointerSnapshot {
  logicalX: number;
  logicalY: number;
  down: boolean;
  clicked: boolean;
  rightClicked: boolean;
  moved?: boolean;
}

export interface MenuInputSnapshot {
  pointer: PointerSnapshot;
  navUp: boolean;
  navDown: boolean;
  navLeft: boolean;
  navRight: boolean;
  confirm: boolean;
  back: boolean;
  retry: boolean;
  prevTab?: boolean;
  nextTab?: boolean;
  secondary?: boolean;
  tertiary?: boolean;
  deviceMode?: InputDeviceMode;
  selectIndex?: number;
  capturedKeyCode?: string;
}

export interface SimInputContext {
  enemies?: readonly AimAssistEnemy[];
  map?: WorldMap | null;
}

export interface InputManagerOptions {
  controls?: ControlSettings;
  getGamepads?: () => readonly (GamepadLike | null | undefined)[];
  nowMs?: () => number;
  onUserInteraction?: (mode: InputDeviceMode) => void;
  touchEnv?: TouchEnvironmentLike;
  userAgent?: string;
  onGamepadConnect?: (info: { padIndex: number; padName: string | null; family: GamepadFamily }) => void;
  onGamepadDisconnect?: (info: GamepadDisconnectInfo) => void;
}

const TOUCH_COMPAT_MOUSE_WINDOW_MS = 450;

const TOUCH_HAPTIC_PATTERNS: Partial<Record<RumblePreset, number | readonly number[]>> = {
  hurt: 28,
  explosion: 35,
  death: [45, 30, 65],
  fire_heavy: 14,
  parry: 16,
};

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/**
 * Converts client (browser viewport) pointer coordinates into logical canvas pixel coordinates.
 */
export function clientToLogicalCanvas(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  logicalWidth: number,
  logicalHeight: number,
): { x: number; y: number } {
  if (rect.width <= 0 || rect.height <= 0) {
    return { x: logicalWidth * 0.5, y: logicalHeight * 0.5 };
  }
  const nx = (clientX - rect.left) / rect.width;
  const ny = (clientY - rect.top) / rect.height;
  return {
    x: clamp(nx * logicalWidth, 0, logicalWidth),
    y: clamp(ny * logicalHeight, 0, logicalHeight),
  };
}

function isTouchSynthesizedMouseEvent(e: MouseEvent): boolean {
  const sc = (e as MouseEvent & { sourceCapabilities?: { firesTouchEvents?: boolean } })
    .sourceCapabilities;
  return Boolean(sc && sc.firesTouchEvents);
}

/**
 * Unified input controller handling:
 * - WASD/Arrows + Mouse (KBM) with custom keybinds
 * - First-class PC + Tesla Chromium Gamepad (standard + non-standard evdev/HID, aim assist, rumble)
 * - Sleek, Non-Blocking, Invisible-Until-Touch Floating Dual-Stick & Edge Ghost Triggers
 * - Automatic active device switching (`'kbm' | 'gamepad' | 'touch'`)
 * - Accurate client -> logical canvas -> world coordinate transform via CameraController
 * - Edge-triggered pressed flags cleared cleanly per simulation step
 * - 100% headless-Node-safe with direct simulation injection helpers
 */
export class InputManager {
  private keybinds: KeyBindings;
  private controlSettings: ControlSettings;
  private readonly gamepad: GamepadManager;
  private readonly touch: TouchControlsManager;
  private readonly nowMsFn: () => number;
  private readonly onUserInteraction?: (mode: InputDeviceMode) => void;
  private readonly touchEnv?: TouchEnvironmentLike;
  private readonly onGamepadConnect?: (info: {
    padIndex: number;
    padName: string | null;
    family: GamepadFamily;
  }) => void;
  private readonly onGamepadDisconnect?: (info: GamepadDisconnectInfo) => void;

  private canvas: HTMLCanvasElement | null = null;
  private touchCaptureParent: HTMLElement | null = null;
  private coarseMediaQuery: MediaQueryList | null = null;
  private logicalWidth = LOGICAL_WIDTH_4_3;
  private logicalHeight = LOGICAL_HEIGHT;
  private hasExplicitLogicalSize = false;
  private gameplayActive = false;

  private deviceMode: InputDeviceMode = 'kbm';
  private keysHeld = new Set<string>();
  private mouseButtonsHeld = new Set<number>();

  // Logical canvas pointer coordinates
  private pointerLogicalX = LOGICAL_WIDTH_4_3 * 0.5;
  private pointerLogicalY = LOGICAL_HEIGHT * 0.5;
  private pointerMoved = false;
  private activeMenuTouchPointerId: number | null = null;

  // Dedup timestamps between PointerEvent and Mouse/TouchEvent (per-button for chorded LMB+RMB!)
  private lastPointerMouseMoveMs = -10000;
  private lastPointerTouchMs = -10000;
  private lastAnyTouchMs = -10000;
  private lastPointerDownMsByButton = new Map<number, number>();
  private lastPointerUpMsByButton = new Map<number, number>();
  private lastWheelSwapMs = -10000;
  private lastMouseClientX: number | null = null;
  private lastMouseClientY: number | null = null;
  private latestPassiveClientX: number | null = null;
  private latestPassiveClientY: number | null = null;
  private capturedPointerIds = new Set<number>();
  private gamepadBaselineOnKbm: {
    lx: number;
    ly: number;
    rx: number;
    ry: number;
    activeButtonCount: number;
  } | null = null;
  private captureGamepadBaselineNextPoll = false;

  // Edge-triggered simulation latches (cleared on consumeSimInput / clearSimLatches)
  private firePressed = false;
  private activePressed = false;
  private swapPressed = false;
  private pickupPressed = false;
  private pausePressed = false;
  private retryPressed = false;
  private selectIndex: number | undefined = undefined;

  // Edge-triggered UI / Menu latches (nav directions buffered with step counters so rapid taps never collapse)
  private menuClicked = false;
  private menuRightClicked = false;
  private menuNavUpCount = 0;
  private menuNavDownCount = 0;
  private menuNavLeftCount = 0;
  private menuNavRightCount = 0;
  private menuConfirm = false;
  private menuBack = false;
  private menuRetry = false;
  private menuPrevTab = false;
  private menuNextTab = false;
  private menuSecondary = false;
  private menuTertiary = false;
  private menuSelectIndex: number | undefined = undefined;

  // Keybind rebinding capture state
  private capturingKey = false;
  private capturedKeyCode: string | undefined = undefined;

  // Bound DOM listeners for clean attach/detach
  private attached = false;
  private boundKeyDown = (e: KeyboardEvent) => this.onKeyDown(e);
  private boundKeyUp = (e: KeyboardEvent) => this.onKeyUp(e);
  private boundCapturePointerMove = (e: PointerEvent) => this.onCapturePointerMove(e);
  private boundCaptureMouseMove = (e: MouseEvent) => this.onCaptureMouseMove(e);
  private boundPointerDown = (e: PointerEvent) => this.onPointerDown(e);
  private boundPointerMove = (e: PointerEvent) => this.onPointerMove(e);
  private boundPointerUp = (e: PointerEvent) => this.onPointerUp(e);
  private boundPointerCancel = (e: PointerEvent) => this.onPointerCancel(e);
  private boundTouchStart = (e: TouchEvent) => this.onTouchStart(e);
  private boundTouchMove = (e: TouchEvent) => this.onTouchMove(e);
  private boundTouchEnd = (e: TouchEvent) => this.onTouchEnd(e);
  private boundParentPointerDown = (e: PointerEvent) => this.onParentPointerDown(e);
  private boundParentTouchStart = (e: TouchEvent) => this.onParentTouchStart(e);
  private boundParentTouchMove = (e: TouchEvent) => this.onParentTouchMove(e);
  private boundParentTouchEnd = (e: TouchEvent) => this.onParentTouchEnd(e);
  private boundCoarseMediaChange = (e: MediaQueryListEvent) => this.onCoarseMediaChange(e);
  private boundMouseMove = (e: MouseEvent) => this.onMouseMove(e);
  private boundMouseDown = (e: MouseEvent) => this.onMouseDown(e);
  private boundMouseUp = (e: MouseEvent) => this.onMouseUp(e);
  private boundWheel = (e: WheelEvent) => this.onWheel(e);
  private boundContextMenu = (e: MouseEvent) => e.preventDefault();
  private boundBlur = () => this.resetHeldState();

  constructor(
    keybinds: KeyBindings = DEFAULT_KEYBINDINGS,
    options: InputManagerOptions = {},
  ) {
    this.keybinds = { ...keybinds };
    this.controlSettings = { ...DEFAULT_CONTROL_SETTINGS, ...(options.controls ?? {}) };
    this.nowMsFn =
      options.nowMs ??
      (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.onUserInteraction = options.onUserInteraction;
    this.touchEnv = options.touchEnv;
    this.onGamepadConnect = options.onGamepadConnect;
    this.onGamepadDisconnect = options.onGamepadDisconnect;

    this.gamepad = new GamepadManager({
      getGamepads: options.getGamepads,
      nowMs: this.nowMsFn,
      userAgent: options.userAgent,
      onConnect: (pad) => {
        this.onUserInteraction?.('gamepad');
        const family = detectGamepadFamily(pad.id, options.userAgent);
        this.onGamepadConnect?.({
          padIndex: pad.index,
          padName: pad.id || null,
          family,
        });
      },
      onDisconnect: (info) => {
        this.onGamepadDisconnect?.(info);
      },
    });
    this.gamepad.applySettings(this.controlSettings);
    this.touch = new TouchControlsManager();

    // Auto-sense genuine touch-only environments (phones/tablets/Tesla) while strictly keeping
    // desktop PCs, touchscreen laptops, and headless Node in 'kbm' mode (zero audio unlock here).
    if (
      detectMobileOrTouchEnvironment(this.touchEnv) &&
      this.controlSettings.touchMode !== 'off'
    ) {
      this.deviceMode = 'touch';
    }
  }

  setKeybinds(keybinds: KeyBindings): void {
    this.keybinds = { ...keybinds };
  }

  getKeybinds(): KeyBindings {
    return { ...this.keybinds };
  }

  setControlSettings(settings: ControlSettings): void {
    this.controlSettings = { ...settings };
    this.gamepad.applySettings(this.controlSettings);
    if (this.controlSettings.touchMode === 'off') {
      this.touch.clearAllTouches();
    }
  }

  getControlSettings(): ControlSettings {
    return { ...this.controlSettings };
  }

  getInputMode(): InputDeviceMode {
    return this.deviceMode;
  }

  /**
   * STRICT VISIBILITY RULE:
   * Returns true ONLY when real touch input is the active device mode AND
   * touch controls are not disabled in Options. Never true on desktop KBM or Gamepad.
   */
  isTouchOverlayVisible(): boolean {
    return this.deviceMode === 'touch' && this.controlSettings.touchMode !== 'off';
  }

  getGamepadInfo(): {
    connected: boolean;
    padIndex: number | null;
    padName: string | null;
    family: GamepadFamily;
    profile: GamepadProfileKind | null;
  } {
    return this.gamepad.getConnectedInfo();
  }

  getGamepadDebugState(): GamepadDebugSnapshot {
    return this.gamepad.getRawDebugState();
  }

  getTouchManager(): TouchControlsManager {
    return this.touch;
  }

  getGamepadManager(): GamepadManager {
    return this.gamepad;
  }

  setGameplayActive(active: boolean): void {
    if (this.gameplayActive !== active) {
      this.gameplayActive = active;
      this.touch.clearAllTouches();
      this.activeMenuTouchPointerId = null;
      if (active) {
        this.clearSimLatches();
      } else {
        this.clearMenuLatches();
      }
    }
  }

  setLogicalSize(width: number, height: number): void {
    const nextW = Math.max(1, width);
    const nextH = Math.max(1, height);
    if (this.logicalWidth > 0 && this.logicalHeight > 0 && (nextW !== this.logicalWidth || nextH !== this.logicalHeight)) {
      this.pointerLogicalX = clamp((this.pointerLogicalX / this.logicalWidth) * nextW, 0, nextW);
      this.pointerLogicalY = clamp((this.pointerLogicalY / this.logicalHeight) * nextH, 0, nextH);
    }
    this.logicalWidth = nextW;
    this.logicalHeight = nextH;
    this.hasExplicitLogicalSize = true;
    this.touch.setLogicalSize(this.logicalWidth, this.logicalHeight);
  }

  beginKeyCapture(): void {
    this.capturingKey = true;
    this.capturedKeyCode = undefined;
  }

  cancelKeyCapture(): void {
    this.capturingKey = false;
    this.capturedKeyCode = undefined;
  }

  isCapturingKey(): boolean {
    return this.capturingKey;
  }

  private setDeviceMode(next: InputDeviceMode): void {
    if (this.deviceMode !== next) {
      if (this.deviceMode === 'touch' && next !== 'touch') {
        this.touch.clearAllTouches();
        this.activeMenuTouchPointerId = null;
      }
      if (this.deviceMode === 'gamepad' && next === 'kbm') {
        const dbg = this.gamepad.getRawDebugState();
        this.gamepadBaselineOnKbm = dbg.connected
          ? {
              lx: dbg.lx,
              ly: dbg.ly,
              rx: dbg.rx,
              ry: dbg.ry,
              activeButtonCount: dbg.activeButtonCount,
            }
          : null;
      } else if (next === 'gamepad') {
        this.gamepadBaselineOnKbm = null;
        this.captureGamepadBaselineNextPoll = false;
      }
      this.deviceMode = next;
    }
    this.onUserInteraction?.(next);
  }

  attach(canvas: HTMLCanvasElement): void {
    this.detach();
    this.canvas = canvas;
    if (!this.hasExplicitLogicalSize) {
      this.logicalWidth = canvas.width || LOGICAL_WIDTH_4_3;
      this.logicalHeight = canvas.height || LOGICAL_HEIGHT;
    }
    this.touch.setLogicalSize(this.logicalWidth, this.logicalHeight);
    this.pointerLogicalX = this.logicalWidth * 0.5;
    this.pointerLogicalY = this.logicalHeight * 0.5;

    if (
      this.deviceMode === 'kbm' &&
      this.controlSettings.touchMode !== 'off' &&
      detectMobileOrTouchEnvironment(this.touchEnv)
    ) {
      this.deviceMode = 'touch';
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', this.boundKeyDown);
      window.addEventListener('keyup', this.boundKeyUp);
      window.addEventListener('pointermove', this.boundCapturePointerMove, { capture: true, passive: true });
      window.addEventListener('mousemove', this.boundCaptureMouseMove, { capture: true, passive: true });
      window.addEventListener('pointermove', this.boundPointerMove);
      window.addEventListener('pointerup', this.boundPointerUp);
      window.addEventListener('pointercancel', this.boundPointerCancel);
      window.addEventListener('mousemove', this.boundMouseMove);
      window.addEventListener('mouseup', this.boundMouseUp);
      window.addEventListener('blur', this.boundBlur);

      if (typeof window.matchMedia === 'function') {
        try {
          const mql = window.matchMedia('(pointer: coarse) and (hover: none)');
          if (mql) {
            this.coarseMediaQuery = mql;
            if (typeof mql.addEventListener === 'function') {
              mql.addEventListener('change', this.boundCoarseMediaChange);
            } else if (typeof mql.addListener === 'function') {
              mql.addListener(this.boundCoarseMediaChange);
            }
          }
        } catch {
          // Ignore unsupported/mock matchMedia implementations
        }
      }
    }

    canvas.addEventListener('pointerdown', this.boundPointerDown);
    canvas.addEventListener('touchstart', this.boundTouchStart, { passive: false });
    canvas.addEventListener('touchmove', this.boundTouchMove, { passive: false });
    canvas.addEventListener('touchend', this.boundTouchEnd, { passive: false });
    canvas.addEventListener('touchcancel', this.boundTouchEnd, { passive: false });
    canvas.addEventListener('mousedown', this.boundMouseDown);
    canvas.addEventListener('wheel', this.boundWheel, { passive: false });
    canvas.addEventListener('contextmenu', this.boundContextMenu);

    // Letterbox-safe touch capture on parent (#app) so thumbs landing in dark side/bottom margins
    // during gameplay still drive movement/aim cleanly on ultrawide phones & Tesla displays.
    const parent = canvas.parentElement;
    if (parent && typeof parent.addEventListener === 'function') {
      this.touchCaptureParent = parent;
      parent.addEventListener('pointerdown', this.boundParentPointerDown);
      parent.addEventListener('touchstart', this.boundParentTouchStart, { passive: false });
      parent.addEventListener('touchmove', this.boundParentTouchMove, { passive: false });
      parent.addEventListener('touchend', this.boundParentTouchEnd, { passive: false });
      parent.addEventListener('touchcancel', this.boundParentTouchEnd, { passive: false });
    }

    this.gamepad.attachListeners();
    this.attached = true;
  }

  detach(): void {
    if (!this.attached) return;
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.boundKeyDown);
      window.removeEventListener('keyup', this.boundKeyUp);
      window.removeEventListener('pointermove', this.boundCapturePointerMove, true);
      window.removeEventListener('mousemove', this.boundCaptureMouseMove, true);
      window.removeEventListener('pointermove', this.boundPointerMove);
      window.removeEventListener('pointerup', this.boundPointerUp);
      window.removeEventListener('pointercancel', this.boundPointerCancel);
      window.removeEventListener('mousemove', this.boundMouseMove);
      window.removeEventListener('mouseup', this.boundMouseUp);
      window.removeEventListener('blur', this.boundBlur);
    }
    if (this.coarseMediaQuery) {
      try {
        if (typeof this.coarseMediaQuery.removeEventListener === 'function') {
          this.coarseMediaQuery.removeEventListener('change', this.boundCoarseMediaChange);
        } else if (typeof this.coarseMediaQuery.removeListener === 'function') {
          this.coarseMediaQuery.removeListener(this.boundCoarseMediaChange);
        }
      } catch {
        // Ignore cleanup errors on synthetic MediaQueryList mocks
      }
      this.coarseMediaQuery = null;
    }
    if (this.touchCaptureParent && typeof this.touchCaptureParent.removeEventListener === 'function') {
      this.touchCaptureParent.removeEventListener('pointerdown', this.boundParentPointerDown);
      this.touchCaptureParent.removeEventListener('touchstart', this.boundParentTouchStart);
      this.touchCaptureParent.removeEventListener('touchmove', this.boundParentTouchMove);
      this.touchCaptureParent.removeEventListener('touchend', this.boundParentTouchEnd);
      this.touchCaptureParent.removeEventListener('touchcancel', this.boundParentTouchEnd);
    }
    this.touchCaptureParent = null;
    if (this.canvas) {
      this.canvas.removeEventListener('pointerdown', this.boundPointerDown);
      this.canvas.removeEventListener('touchstart', this.boundTouchStart);
      this.canvas.removeEventListener('touchmove', this.boundTouchMove);
      this.canvas.removeEventListener('touchend', this.boundTouchEnd);
      this.canvas.removeEventListener('touchcancel', this.boundTouchEnd);
      this.canvas.removeEventListener('mousedown', this.boundMouseDown);
      this.canvas.removeEventListener('wheel', this.boundWheel);
      this.canvas.removeEventListener('contextmenu', this.boundContextMenu);
    }
    this.gamepad.detachListeners();
    this.canvas = null;
    this.attached = false;
  }

  resetHeldState(): void {
    this.keysHeld.clear();
    this.mouseButtonsHeld.clear();
    this.lastPointerDownMsByButton.clear();
    this.lastPointerUpMsByButton.clear();
    this.releaseAllCapturedPointers();
    this.touch.clearAllTouches();
    this.gamepad.resetState();
    this.activeMenuTouchPointerId = null;
  }

  private releaseAllCapturedPointers(): void {
    if (this.canvas && typeof this.canvas.releasePointerCapture === 'function') {
      for (const pointerId of this.capturedPointerIds) {
        try {
          if (!this.canvas.hasPointerCapture || this.canvas.hasPointerCapture(pointerId)) {
            this.canvas.releasePointerCapture(pointerId);
          }
        } catch {
          // Ignore already-released or synthetic pointerIds
        }
      }
    }
    this.capturedPointerIds.clear();
  }

  /**
   * Restores clean live pointer tracking immediately when closing an HTML overlay
   * (such as the F9 Playtest Drawer): releases any lingering pointer capture, clears
   * pointer/mouse/touch dedup cooldowns, re-asserts KBM mode without letting a steady
   * resting gamepad axis snap the reticle back on the first resumed poll, and projects
   * the latest passively observed viewport cursor coordinate into logical canvas space.
   */
  syncPointerAfterOverlayClose(restoreKbm: boolean = true): { x: number; y: number } {
    this.releaseAllCapturedPointers();
    this.lastPointerMouseMoveMs = -10000;
    this.lastAnyTouchMs = -10000;
    this.lastPointerDownMsByButton.clear();
    this.lastPointerUpMsByButton.clear();
    if (restoreKbm) {
      this.touch.clearAllTouches();
      this.activeMenuTouchPointerId = null;
      this.deviceMode = 'kbm';
      this.gamepadBaselineOnKbm = null;
      this.captureGamepadBaselineNextPoll = true;
    }
    const clientX = this.latestPassiveClientX ?? this.lastMouseClientX;
    const clientY = this.latestPassiveClientY ?? this.lastMouseClientY;
    if (this.canvas && clientX !== null && clientY !== null) {
      const pos = this.mapClientEvent(clientX, clientY);
      this.pointerLogicalX = pos.x;
      this.pointerLogicalY = pos.y;
      this.lastMouseClientX = clientX;
      this.lastMouseClientY = clientY;
    }
    this.pointerMoved = false;
    return { x: this.pointerLogicalX, y: this.pointerLogicalY };
  }

  getPointerLogical(): { x: number; y: number } {
    return { x: this.pointerLogicalX, y: this.pointerLogicalY };
  }

  isRetryPressed(): boolean {
    return this.retryPressed;
  }

  consumeRetryPressed(): boolean {
    const was = this.retryPressed;
    this.retryPressed = false;
    return was;
  }

  updatePresentation(dtSeconds: number): void {
    this.touch.updateFade(dtSeconds);
  }

  renderTouchOverlay(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    width: number,
    height: number,
    nearbyInteractable: boolean,
    timeSec: number,
  ): void {
    if (!this.isTouchOverlayVisible()) return;
    this.touch.render(ctx, width, height, {
      visible: true,
      nearbyInteractable,
      timeSec,
    });
  }

  rumble(specOrPreset: RumblePreset | RumbleSpec): boolean {
    if (this.deviceMode !== 'gamepad') return false;
    return this.gamepad.rumble(specOrPreset);
  }

  triggerTouchHapticForPreset(preset: RumblePreset): boolean {
    if (this.deviceMode !== 'touch' || !this.controlSettings.gamepadRumble) {
      return false;
    }
    const pattern = TOUCH_HAPTIC_PATTERNS[preset];
    if (pattern === undefined) return false;
    return triggerTouchHaptic(pattern, this.controlSettings.gamepadRumble);
  }

  /**
   * Triggers a clear tactile test pulse on the connected gamepad (bypassing active
   * deviceMode so mouse clicks on the Options status card still rumble the pad),
   * or falls back to mobile micro-haptics when in touch mode.
   */
  testRumble(): boolean {
    if (!this.controlSettings.gamepadRumble) {
      return false;
    }
    if (this.gamepad.getConnectedInfo().connected) {
      const rumbled = this.gamepad.rumble({
        durationMs: 140,
        weakMagnitude: 0.45,
        strongMagnitude: 0.65,
        priority: 10,
      });
      if (rumbled) return true;
    }
    if (this.deviceMode === 'touch') {
      return triggerTouchHaptic(35, this.controlSettings.gamepadRumble);
    }
    return false;
  }

  // --------------------------------------------------------------------------
  // Headless-friendly input injection methods (used by both DOM events & tests)
  // --------------------------------------------------------------------------

  private isCodeBoundToNonPauseAction(code: string): boolean {
    const kb = this.keybinds;
    return (
      code === kb.up ||
      code === kb.down ||
      code === kb.left ||
      code === kb.right ||
      code === kb.swap ||
      code === kb.pickup ||
      code === kb.activeAlt
    );
  }

  simulateKeyDown(code: string, repeat: boolean = false): void {
    this.setDeviceMode('kbm');

    if (this.capturingKey) {
      if (!repeat) {
        if (code === 'Escape') {
          this.menuBack = true;
        } else {
          this.capturedKeyCode = code;
        }
        this.capturingKey = false;
      }
      return;
    }

    const wasHeld = this.keysHeld.has(code);
    this.keysHeld.add(code);
    if (repeat || wasHeld) return;

    const kb = this.keybinds;

    // Gameplay edge-triggered actions
    if (code === kb.swap) this.swapPressed = true;
    if (code === kb.pickup) this.pickupPressed = true;
    const isPauseKey =
      code === kb.pause ||
      code === 'Escape' ||
      (code === 'KeyP' && !this.isCodeBoundToNonPauseAction('KeyP'));
    if (isPauseKey) {
      this.pausePressed = true;
      if (!this.gameplayActive) {
        this.menuBack = true;
      }
    }
    if (code === kb.activeAlt) {
      this.activePressed = true;
    }
    if (code === 'KeyR' && !this.isCodeBoundToNonPauseAction('KeyR') && kb.pause !== 'KeyR') {
      this.retryPressed = true;
      if (!this.gameplayActive) {
        this.menuRetry = true;
      }
    }

    // Quick pick 1-5 (both top-row Digit1..5 and Numpad1..5)
    let pickedDigit: number | undefined = undefined;
    if (code === 'Digit1' || code === 'Numpad1') pickedDigit = 0;
    else if (code === 'Digit2' || code === 'Numpad2') pickedDigit = 1;
    else if (code === 'Digit3' || code === 'Numpad3') pickedDigit = 2;
    else if (code === 'Digit4' || code === 'Numpad4') pickedDigit = 3;
    else if (code === 'Digit5' || code === 'Numpad5') pickedDigit = 4;

    if (pickedDigit !== undefined) {
      this.selectIndex = pickedDigit;
      if (!this.gameplayActive) {
        this.menuSelectIndex = pickedDigit;
      }
    }

    // Menu navigation (suppressed while gameplayActive so gameplay WASD/Space never auto-confirms Mutation/GameOver on frame 0!)
    if (!this.gameplayActive) {
      if (code === 'ArrowUp' || code === kb.up) this.menuNavUpCount = Math.min(16, this.menuNavUpCount + 1);
      if (code === 'ArrowDown' || code === kb.down) this.menuNavDownCount = Math.min(16, this.menuNavDownCount + 1);
      if (code === 'ArrowLeft' || code === kb.left) this.menuNavLeftCount = Math.min(16, this.menuNavLeftCount + 1);
      if (code === 'ArrowRight' || code === kb.right) this.menuNavRightCount = Math.min(16, this.menuNavRightCount + 1);
      if (code === 'Enter' || code === 'Space') this.menuConfirm = true;
      if (code === 'BracketLeft') this.menuPrevTab = true;
      if (code === 'BracketRight') this.menuNextTab = true;
    }
  }

  simulateKeyUp(code: string): void {
    this.keysHeld.delete(code);
  }

  simulateMouseMoveLogical(logicalX: number, logicalY: number): void {
    this.pointerLogicalX = clamp(logicalX, 0, this.logicalWidth);
    this.pointerLogicalY = clamp(logicalY, 0, this.logicalHeight);
    this.pointerMoved = true;
    this.setDeviceMode('kbm');
  }

  simulateMouseMoveClient(
    clientX: number,
    clientY: number,
    rect: { left: number; top: number; width: number; height: number },
  ): void {
    const pos = clientToLogicalCanvas(
      clientX,
      clientY,
      rect,
      this.logicalWidth,
      this.logicalHeight,
    );
    this.simulateMouseMoveLogical(pos.x, pos.y);
  }

  simulateMouseButton(button: number, down: boolean): void {
    this.setDeviceMode('kbm');
    if (down) {
      const wasDown = this.mouseButtonsHeld.has(button);
      this.mouseButtonsHeld.add(button);
      if (!wasDown) {
        if (button === 0) {
          this.firePressed = true;
          if (!this.gameplayActive) {
            this.menuClicked = true;
          }
          this.pointerMoved = true;
        } else if (button === 2) {
          this.activePressed = true;
          if (!this.gameplayActive) {
            this.menuRightClicked = true;
          }
        }
      }
    } else {
      this.mouseButtonsHeld.delete(button);
    }
  }

  simulateWheel(deltaY: number): void {
    if (deltaY !== 0) {
      this.setDeviceMode('kbm');
      this.swapPressed = true;
    }
  }

  simulateTouchStartLogical(pointerId: number, logicalX: number, logicalY: number): void {
    const x = clamp(logicalX, 0, this.logicalWidth);
    const y = clamp(logicalY, 0, this.logicalHeight);

    if (this.gameplayActive) {
      if (this.controlSettings.touchMode === 'off') {
        return;
      }
      this.setDeviceMode('touch');
      this.touch.handleGameplayTouchStart(pointerId, x, y);
      return;
    }

    this.setDeviceMode('touch');
    // Menu tap / slider drag start
    this.pointerLogicalX = x;
    this.pointerLogicalY = y;
    this.pointerMoved = true;
    this.activeMenuTouchPointerId = pointerId;
    this.mouseButtonsHeld.add(0);
    this.menuClicked = true;
  }

  simulateTouchMoveLogical(pointerId: number, logicalX: number, logicalY: number): void {
    const x = clamp(logicalX, 0, this.logicalWidth);
    const y = clamp(logicalY, 0, this.logicalHeight);

    if (this.gameplayActive) {
      if (this.controlSettings.touchMode === 'off') {
        return;
      }
      this.setDeviceMode('touch');
      this.touch.handleGameplayTouchMove(pointerId, x, y);
      return;
    }

    this.setDeviceMode('touch');
    if (this.activeMenuTouchPointerId === pointerId) {
      this.pointerLogicalX = x;
      this.pointerLogicalY = y;
      this.pointerMoved = true;
    }
  }

  simulateTouchEnd(pointerId: number): void {
    this.touch.handleGameplayTouchEnd(pointerId);
    if (this.activeMenuTouchPointerId === pointerId) {
      this.activeMenuTouchPointerId = null;
      this.mouseButtonsHeld.delete(0);
    }
  }

  // --------------------------------------------------------------------------
  // DOM event handlers
  // --------------------------------------------------------------------------

  private mapClientEvent(clientX: number, clientY: number): { x: number; y: number } {
    if (!this.canvas) {
      return { x: this.pointerLogicalX, y: this.pointerLogicalY };
    }
    const rect = this.canvas.getBoundingClientRect();
    if (!this.hasExplicitLogicalSize) {
      this.logicalWidth = this.canvas.width || this.logicalWidth;
      this.logicalHeight = this.canvas.height || this.logicalHeight;
      this.touch.setLogicalSize(this.logicalWidth, this.logicalHeight);
    }
    return clientToLogicalCanvas(clientX, clientY, rect, this.logicalWidth, this.logicalHeight);
  }

  private onKeyDown(e: KeyboardEvent): void {
    if (
      e.code === 'ArrowUp' ||
      e.code === 'ArrowDown' ||
      e.code === 'ArrowLeft' ||
      e.code === 'ArrowRight' ||
      e.code === 'Space'
    ) {
      e.preventDefault();
    }
    this.simulateKeyDown(e.code, e.repeat);
  }

  private onKeyUp(e: KeyboardEvent): void {
    this.simulateKeyUp(e.code);
  }

  /**
   * Synchronizes held mouse button state directly from the W3C PointerEvent.buttons bitmask
   * (bit 1 = LMB/0, bit 2 = RMB/2, bit 4 = MMB/1). Essential in Chromium where chorded
   * LMB+RMB presses and partial button releases emit `pointermove` with updated `buttons`
   * instead of secondary `pointerdown`/`pointerup` events.
   */
  private syncMouseButtonsBitmask(buttons: number, now: number): boolean {
    let changed = false;
    const checks: ReadonlyArray<readonly [number, number]> = [
      [0, 1], // LMB
      [2, 2], // RMB
      [1, 4], // MMB
    ];
    for (let i = 0; i < checks.length; i++) {
      const [btn, mask] = checks[i]!;
      const isDown = (buttons & mask) !== 0;
      const wasDown = this.mouseButtonsHeld.has(btn);
      if (isDown !== wasDown) {
        changed = true;
        if (isDown) {
          this.lastPointerDownMsByButton.set(btn, now);
          this.lastPointerUpMsByButton.delete(btn);
        } else {
          this.lastPointerUpMsByButton.set(btn, now);
          this.lastPointerDownMsByButton.delete(btn);
        }
        this.simulateMouseButton(btn, isDown);
      }
    }
    return changed;
  }

  private onPointerDown(e: PointerEvent): void {
    const pos = this.mapClientEvent(e.clientX, e.clientY);
    if (e.pointerType === 'touch') {
      e.preventDefault();
      this.lastPointerTouchMs = this.nowMsFn();
      this.lastAnyTouchMs = this.lastPointerTouchMs;
      if (this.canvas && typeof this.canvas.setPointerCapture === 'function') {
        try {
          this.canvas.setPointerCapture(e.pointerId);
          this.capturedPointerIds.add(e.pointerId);
        } catch {
          // Synthetic PointerEvents do not own an active browser pointerId
        }
      }
      this.simulateTouchStartLogical(e.pointerId, pos.x, pos.y);
      return;
    }

    const now = this.nowMsFn();
    this.lastPointerMouseMoveMs = now;
    this.lastPointerDownMsByButton.set(e.button, now);
    this.lastPointerUpMsByButton.delete(e.button);
    this.lastMouseClientX = e.clientX;
    this.lastMouseClientY = e.clientY;
    this.simulateMouseMoveLogical(pos.x, pos.y);
    this.simulateMouseButton(e.button, true);
    if (typeof e.buttons === 'number' && e.buttons !== 0) {
      this.syncMouseButtonsBitmask(e.buttons, now);
    }
  }

  private isSubThresholdMouseJitter(clientX: number, clientY: number): boolean {
    if (this.deviceMode === 'kbm' || this.lastMouseClientX === null || this.lastMouseClientY === null) {
      return false;
    }
    return Math.hypot(clientX - this.lastMouseClientX, clientY - this.lastMouseClientY) < 2;
  }

  private onCapturePointerMove(e: PointerEvent): void {
    if (!this.canvas || e.pointerType === 'touch') return;
    if (typeof e.clientX !== 'number' || typeof e.clientY !== 'number') return;
    this.latestPassiveClientX = e.clientX;
    this.latestPassiveClientY = e.clientY;
    if (this.deviceMode === 'kbm') {
      const pos = this.mapClientEvent(e.clientX, e.clientY);
      this.pointerLogicalX = pos.x;
      this.pointerLogicalY = pos.y;
    }
  }

  private onCaptureMouseMove(e: MouseEvent): void {
    if (!this.canvas || isTouchSynthesizedMouseEvent(e)) return;
    if (typeof e.clientX !== 'number' || typeof e.clientY !== 'number') return;
    const now = this.nowMsFn();
    if (now - this.lastAnyTouchMs < TOUCH_COMPAT_MOUSE_WINDOW_MS) return;
    this.latestPassiveClientX = e.clientX;
    this.latestPassiveClientY = e.clientY;
    if (this.deviceMode === 'kbm') {
      const pos = this.mapClientEvent(e.clientX, e.clientY);
      this.pointerLogicalX = pos.x;
      this.pointerLogicalY = pos.y;
    }
  }

  private onPointerMove(e: PointerEvent): void {
    if (!this.canvas) return;
    const pos = this.mapClientEvent(e.clientX, e.clientY);
    if (e.pointerType === 'touch') {
      if (this.gameplayActive || this.activeMenuTouchPointerId === e.pointerId) {
        e.preventDefault();
      }
      this.lastPointerTouchMs = this.nowMsFn();
      this.lastAnyTouchMs = this.lastPointerTouchMs;
      this.simulateTouchMoveLogical(e.pointerId, pos.x, pos.y);
      return;
    }

    const now = this.nowMsFn();
    // Sync chorded mouse button presses/releases from PointerEvent.buttons BEFORE jitter gate
    const buttonsChanged =
      typeof e.buttons === 'number' ? this.syncMouseButtonsBitmask(e.buttons, now) : false;

    if (!buttonsChanged && this.isSubThresholdMouseJitter(e.clientX, e.clientY)) {
      return;
    }
    this.lastMouseClientX = e.clientX;
    this.lastMouseClientY = e.clientY;
    this.lastPointerMouseMoveMs = now;
    this.simulateMouseMoveLogical(pos.x, pos.y);
  }

  private onPointerUp(e: PointerEvent): void {
    if (e.pointerType === 'touch') {
      this.lastPointerTouchMs = this.nowMsFn();
      this.lastAnyTouchMs = this.lastPointerTouchMs;
      if (this.canvas && typeof this.canvas.releasePointerCapture === 'function') {
        try {
          if (this.canvas.hasPointerCapture?.(e.pointerId)) {
            this.canvas.releasePointerCapture(e.pointerId);
          }
        } catch {
          // ignore synthetic pointer errors
        }
      }
      this.capturedPointerIds.delete(e.pointerId);
      this.simulateTouchEnd(e.pointerId);
      return;
    }

    const now = this.nowMsFn();
    this.lastPointerMouseMoveMs = now;
    this.lastPointerUpMsByButton.set(e.button, now);
    this.lastPointerDownMsByButton.delete(e.button);
    this.simulateMouseButton(e.button, false);
    if (typeof e.buttons === 'number') {
      this.syncMouseButtonsBitmask(e.buttons, now);
    }
  }

  private onPointerCancel(e: PointerEvent): void {
    this.capturedPointerIds.delete(e.pointerId);
    if (e.pointerType === 'touch') {
      this.lastAnyTouchMs = this.nowMsFn();
      this.simulateTouchEnd(e.pointerId);
    } else {
      this.mouseButtonsHeld.clear();
    }
  }

  private onTouchStart(e: TouchEvent): void {
    e.preventDefault();
    const now = this.nowMsFn();
    this.lastAnyTouchMs = now;
    if (now - this.lastPointerTouchMs < 25) {
      return; // Already handled by PointerEvent
    }
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i]!;
      const pos = this.mapClientEvent(t.clientX, t.clientY);
      this.simulateTouchStartLogical(10000 + t.identifier, pos.x, pos.y);
    }
  }

  private onTouchMove(e: TouchEvent): void {
    e.preventDefault();
    const now = this.nowMsFn();
    this.lastAnyTouchMs = now;
    if (now - this.lastPointerTouchMs < 25) {
      return;
    }
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i]!;
      const pos = this.mapClientEvent(t.clientX, t.clientY);
      this.simulateTouchMoveLogical(10000 + t.identifier, pos.x, pos.y);
    }
  }

  private onTouchEnd(e: TouchEvent): void {
    const now = this.nowMsFn();
    this.lastAnyTouchMs = now;
    if (now - this.lastPointerTouchMs < 25) {
      return;
    }
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i]!;
      this.simulateTouchEnd(10000 + t.identifier);
    }
  }

  private onCoarseMediaChange(e: MediaQueryListEvent): void {
    if (e.matches) {
      if (this.controlSettings.touchMode !== 'off' && this.deviceMode === 'kbm') {
        this.deviceMode = 'touch';
      }
    } else if (this.deviceMode === 'touch') {
      this.touch.clearAllTouches();
      this.activeMenuTouchPointerId = null;
      this.deviceMode = 'kbm';
    }
  }

  private onParentPointerDown(e: PointerEvent): void {
    if (!this.gameplayActive) return;
    if (e.target === this.canvas) return;
    if (e.pointerType !== 'touch') return;
    if (this.controlSettings.touchMode === 'off') return;
    if (typeof e.preventDefault === 'function') e.preventDefault();
    const pos = this.mapClientEvent(e.clientX, e.clientY);
    this.lastPointerTouchMs = this.nowMsFn();
    this.lastAnyTouchMs = this.lastPointerTouchMs;
    this.simulateTouchStartLogical(e.pointerId, pos.x, pos.y);
  }

  private onParentTouchStart(e: TouchEvent): void {
    if (!this.gameplayActive) return;
    if (e.target === this.canvas) return;
    if (this.controlSettings.touchMode === 'off') return;
    if (typeof e.preventDefault === 'function') e.preventDefault();
    const now = this.nowMsFn();
    this.lastAnyTouchMs = now;
    if (now - this.lastPointerTouchMs < 25) {
      return;
    }
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i]!;
      const pos = this.mapClientEvent(t.clientX, t.clientY);
      this.simulateTouchStartLogical(10000 + t.identifier, pos.x, pos.y);
    }
  }

  private onParentTouchMove(e: TouchEvent): void {
    if (!this.gameplayActive) return;
    if (e.target === this.canvas) return;
    if (this.controlSettings.touchMode === 'off') return;
    if (typeof e.preventDefault === 'function') e.preventDefault();
    const now = this.nowMsFn();
    this.lastAnyTouchMs = now;
    if (now - this.lastPointerTouchMs < 25) {
      return;
    }
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i]!;
      const pos = this.mapClientEvent(t.clientX, t.clientY);
      this.simulateTouchMoveLogical(10000 + t.identifier, pos.x, pos.y);
    }
  }

  private onParentTouchEnd(e: TouchEvent): void {
    if (e.target === this.canvas) return;
    const now = this.nowMsFn();
    this.lastAnyTouchMs = now;
    if (now - this.lastPointerTouchMs < 25) {
      return;
    }
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i]!;
      this.simulateTouchEnd(10000 + t.identifier);
    }
  }

  private onMouseMove(e: MouseEvent): void {
    if (!this.canvas || isTouchSynthesizedMouseEvent(e)) return;
    const now = this.nowMsFn();
    if (now - this.lastPointerMouseMoveMs < 6) return;
    if (now - this.lastAnyTouchMs < TOUCH_COMPAT_MOUSE_WINDOW_MS) return;
    if (this.isSubThresholdMouseJitter(e.clientX, e.clientY)) return;
    this.lastMouseClientX = e.clientX;
    this.lastMouseClientY = e.clientY;
    const pos = this.mapClientEvent(e.clientX, e.clientY);
    this.simulateMouseMoveLogical(pos.x, pos.y);
  }

  private onMouseDown(e: MouseEvent): void {
    if (isTouchSynthesizedMouseEvent(e)) return;
    const now = this.nowMsFn();
    const lastDownForBtn = this.lastPointerDownMsByButton.get(e.button) ?? -10000;
    if (now - lastDownForBtn < 12) return;
    if (now - this.lastAnyTouchMs < TOUCH_COMPAT_MOUSE_WINDOW_MS) return;
    this.lastMouseClientX = e.clientX;
    this.lastMouseClientY = e.clientY;
    if (this.canvas) {
      const pos = this.mapClientEvent(e.clientX, e.clientY);
      this.simulateMouseMoveLogical(pos.x, pos.y);
    }
    this.simulateMouseButton(e.button, true);
  }

  private onMouseUp(e: MouseEvent): void {
    if (isTouchSynthesizedMouseEvent(e)) return;
    const now = this.nowMsFn();
    const lastUpForBtn = this.lastPointerUpMsByButton.get(e.button) ?? -10000;
    if (now - lastUpForBtn < 12) return;
    if (now - this.lastAnyTouchMs < TOUCH_COMPAT_MOUSE_WINDOW_MS) return;
    this.simulateMouseButton(e.button, false);
  }

  private onWheel(e: WheelEvent): void {
    e.preventDefault();
    if (e.deltaY === 0) return;
    const now = this.nowMsFn();
    if (now - this.lastWheelSwapMs < 80) return;
    this.lastWheelSwapMs = now;
    this.simulateWheel(e.deltaY);
  }

  // --------------------------------------------------------------------------
  // Gamepad polling & latch merging
  // --------------------------------------------------------------------------

  private pollGamepadAndMerge(): GamepadPollResult {
    const gp = this.gamepad.poll();
    if (!gp.connected) {
      this.captureGamepadBaselineNextPoll = false;
      this.gamepadBaselineOnKbm = null;
    } else if (this.deviceMode === 'kbm') {
      const dbg = this.gamepad.getRawDebugState();
      if (this.captureGamepadBaselineNextPoll) {
        this.captureGamepadBaselineNextPoll = false;
        this.gamepadBaselineOnKbm = gp.hadActivity
          ? {
              lx: dbg.lx,
              ly: dbg.ly,
              rx: dbg.rx,
              ry: dbg.ry,
              activeButtonCount: dbg.activeButtonCount,
            }
          : null;
        return {
          ...gp,
          hadActivity: false,
          moveX: 0,
          moveY: 0,
          aimActive: false,
          aimMagnitude: 0,
          fireHeld: false,
          firePressed: false,
          activeHeld: false,
          activePressed: false,
          swapPressed: false,
          pickupPressed: false,
          pausePressed: false,
          retryPressed: false,
          menuNavUp: false,
          menuNavDown: false,
          menuNavLeft: false,
          menuNavRight: false,
          menuConfirm: false,
          menuBack: false,
          menuPrevTab: false,
          menuNextTab: false,
          menuSecondary: false,
          menuTertiary: false,
        };
      }
      if (gp.hadActivity) {
        const base = this.gamepadBaselineOnKbm;
        const hasNewButtonEdge =
          gp.firePressed ||
          gp.activePressed ||
          gp.swapPressed ||
          gp.pickupPressed ||
          gp.pausePressed ||
          gp.retryPressed ||
          gp.menuConfirm ||
          gp.menuBack ||
          gp.menuPrevTab ||
          gp.menuNextTab ||
          gp.menuSecondary ||
          gp.menuTertiary ||
          gp.menuNavUp ||
          gp.menuNavDown ||
          gp.menuNavLeft ||
          gp.menuNavRight;
        const stickDeltaMoved =
          !base ||
          Math.hypot(dbg.lx - base.lx, dbg.ly - base.ly) > 0.14 ||
          Math.hypot(dbg.rx - base.rx, dbg.ry - base.ry) > 0.14 ||
          dbg.activeButtonCount > base.activeButtonCount;
        if (hasNewButtonEdge || stickDeltaMoved) {
          this.gamepadBaselineOnKbm = null;
          this.setDeviceMode('gamepad');
        } else {
          // Ignore unchanging resting axis drift / stuck switches while user is actively on KBM
          return {
            ...gp,
            hadActivity: false,
            moveX: 0,
            moveY: 0,
            aimActive: false,
            aimMagnitude: 0,
            fireHeld: false,
            activeHeld: false,
          };
        }
      } else {
        this.gamepadBaselineOnKbm = null;
      }
    } else if (gp.hadActivity) {
      this.gamepadBaselineOnKbm = null;
      this.setDeviceMode('gamepad');
    }

    if (gp.firePressed) this.firePressed = true;
    if (gp.activePressed) this.activePressed = true;
    if (gp.swapPressed) this.swapPressed = true;
    if (gp.pickupPressed) this.pickupPressed = true;
    if (gp.pausePressed) this.pausePressed = true;
    if (gp.retryPressed) {
      this.retryPressed = true;
      if (!this.gameplayActive) {
        this.menuRetry = true;
      }
    }

    if (!this.gameplayActive) {
      if (gp.menuNavUp) this.menuNavUpCount = Math.min(16, this.menuNavUpCount + 1);
      if (gp.menuNavDown) this.menuNavDownCount = Math.min(16, this.menuNavDownCount + 1);
      if (gp.menuNavLeft) this.menuNavLeftCount = Math.min(16, this.menuNavLeftCount + 1);
      if (gp.menuNavRight) this.menuNavRightCount = Math.min(16, this.menuNavRightCount + 1);
      if (gp.menuConfirm) this.menuConfirm = true;
      if (gp.menuBack) this.menuBack = true;
      if (gp.menuPrevTab) this.menuPrevTab = true;
      if (gp.menuNextTab) this.menuNextTab = true;
      if (gp.menuSecondary) this.menuSecondary = true;
      if (gp.menuTertiary) this.menuTertiary = true;
    }

    return gp;
  }

  /**
   * High-frequency gamepad poll for 60/120 Hz render frames between 30 Hz sim steps,
   * capturing brief button taps into edge latches so zero inputs are dropped.
   */
  pollGamepad(): GamepadPollResult {
    return this.pollGamepadAndMerge();
  }

  /**
   * Smoothly refreshes Gamepad / Touch crosshair & aim world coordinates at 60/120 Hz
   * using the interpolated player position so reticle and camera look-ahead never stutter at 30 Hz.
   */
  updatePresentationAim(
    camera: CameraController,
    interpPlayerX: number,
    interpPlayerY: number,
    simContext?: SimInputContext,
  ): { x: number; y: number } {
    if (this.deviceMode === 'gamepad') {
      const gp = this.pollGamepadAndMerge();
      let dirX = gp.aimDirX;
      let dirY = gp.aimDirY;
      if (this.controlSettings.gamepadAimAssist && simContext?.enemies) {
        const assisted = applyControllerAimAssist(
          interpPlayerX,
          interpPlayerY,
          dirX,
          dirY,
          simContext.enemies,
          simContext.map ?? null,
          { enabled: true },
        );
        dirX = assisted.dirX;
        dirY = assisted.dirY;
      }
      const lookDist = 76 + gp.aimMagnitude * 28;
      const aimWorldX = interpPlayerX + dirX * lookDist;
      const aimWorldY = interpPlayerY + dirY * lookDist;
      const scr = camera.worldToScreen(aimWorldX, aimWorldY);
      this.pointerLogicalX = clamp(scr.x, 0, camera.viewportWidth);
      this.pointerLogicalY = clamp(scr.y, 0, camera.viewportHeight);
      return { x: aimWorldX, y: aimWorldY };
    }

    if (this.isTouchOverlayVisible()) {
      const aimStick = this.touch.getAimStickState();
      const aimDir = this.touch.getLastAimDirection();
      let dirX = aimDir.x;
      let dirY = aimDir.y;
      if (this.controlSettings.gamepadAimAssist && simContext?.enemies) {
        const assisted = applyControllerAimAssist(
          interpPlayerX,
          interpPlayerY,
          dirX,
          dirY,
          simContext.enemies,
          simContext.map ?? null,
          { enabled: true },
        );
        dirX = assisted.dirX;
        dirY = assisted.dirY;
      }
      const lookDist = 72 + (aimStick.active ? aimStick.magnitude : 0) * 26;
      const aimWorldX = interpPlayerX + dirX * lookDist;
      const aimWorldY = interpPlayerY + dirY * lookDist;
      const scr = camera.worldToScreen(aimWorldX, aimWorldY);
      this.pointerLogicalX = clamp(scr.x, 0, camera.viewportWidth);
      this.pointerLogicalY = clamp(scr.y, 0, camera.viewportHeight);
      return { x: aimWorldX, y: aimWorldY };
    }

    return camera.screenToWorld(this.pointerLogicalX, this.pointerLogicalY);
  }

  /**
   * Polls pause state while preserving gameplay edge latches (fire/active/swap/pickup)
   * across hitstop freeze ticks so rapid inputs during kill-stop never get swallowed.
   */
  consumePauseOnly(): boolean {
    this.pollGamepadAndMerge();
    const touchPause = this.touch.isTriggerPressed('pause');
    const wasPaused = this.pausePressed || touchPause;
    this.pausePressed = false;
    return wasPaused;
  }

  /**
   * Produces a clean per-tick InputFrame for SimEngine and clears all
   * edge-triggered sim press latches so single clicks/presses fire once.
   */
  consumeSimInput(
    camera: CameraController,
    playerWorldX?: number,
    playerWorldY?: number,
    simContext?: SimInputContext,
  ): InputFrame {
    const gp = this.pollGamepadAndMerge();
    const touchSample = this.touch.sampleGameplay();
    const kb = this.keybinds;

    if (touchSample.firePressed) this.firePressed = true;
    if (touchSample.activePressed) this.activePressed = true;
    if (touchSample.swapPressed) this.swapPressed = true;
    if (touchSample.pickupPressed) this.pickupPressed = true;
    if (touchSample.pausePressed) this.pausePressed = true;

    let moveX = gp.moveX + touchSample.moveX;
    let moveY = gp.moveY + touchSample.moveY;

    if (this.keysHeld.has(kb.left) || this.keysHeld.has('ArrowLeft')) moveX -= 1;
    if (this.keysHeld.has(kb.right) || this.keysHeld.has('ArrowRight')) moveX += 1;
    if (this.keysHeld.has(kb.up) || this.keysHeld.has('ArrowUp')) moveY -= 1;
    if (this.keysHeld.has(kb.down) || this.keysHeld.has('ArrowDown')) moveY += 1;

    const mag = Math.hypot(moveX, moveY);
    if (mag > 1) {
      moveX /= mag;
      moveY /= mag;
    }

    let aimWorldX: number;
    let aimWorldY: number;

    if (
      this.deviceMode === 'gamepad' &&
      playerWorldX !== undefined &&
      playerWorldY !== undefined
    ) {
      // Keep touch aim direction synchronized if player switches devices mid-run
      let dirX = gp.aimDirX;
      let dirY = gp.aimDirY;

      if (this.controlSettings.gamepadAimAssist && simContext?.enemies) {
        const assisted = applyControllerAimAssist(
          playerWorldX,
          playerWorldY,
          dirX,
          dirY,
          simContext.enemies,
          simContext.map ?? null,
          { enabled: true },
        );
        dirX = assisted.dirX;
        dirY = assisted.dirY;
      }

      const lookDist = 76 + gp.aimMagnitude * 28;
      aimWorldX = playerWorldX + dirX * lookDist;
      aimWorldY = playerWorldY + dirY * lookDist;
      const scr = camera.worldToScreen(aimWorldX, aimWorldY);
      this.pointerLogicalX = clamp(scr.x, 0, camera.viewportWidth);
      this.pointerLogicalY = clamp(scr.y, 0, camera.viewportHeight);
    } else if (
      this.isTouchOverlayVisible() &&
      playerWorldX !== undefined &&
      playerWorldY !== undefined
    ) {
      let dirX = touchSample.aimDirX;
      let dirY = touchSample.aimDirY;
      if (this.controlSettings.gamepadAimAssist && simContext?.enemies) {
        const assisted = applyControllerAimAssist(
          playerWorldX,
          playerWorldY,
          dirX,
          dirY,
          simContext.enemies,
          simContext.map ?? null,
          { enabled: true },
        );
        dirX = assisted.dirX;
        dirY = assisted.dirY;
      }
      const lookDist = 72 + touchSample.aimMagnitude * 26;
      aimWorldX = playerWorldX + dirX * lookDist;
      aimWorldY = playerWorldY + dirY * lookDist;
      const scr = camera.worldToScreen(aimWorldX, aimWorldY);
      this.pointerLogicalX = clamp(scr.x, 0, camera.viewportWidth);
      this.pointerLogicalY = clamp(scr.y, 0, camera.viewportHeight);
    } else {
      const world = camera.screenToWorld(this.pointerLogicalX, this.pointerLogicalY);
      aimWorldX = world.x;
      aimWorldY = world.y;
    }

    const fireHeld = this.mouseButtonsHeld.has(0) || gp.fireHeld || touchSample.fireHeld;
    const activeHeld =
      this.mouseButtonsHeld.has(2) ||
      this.keysHeld.has(kb.activeAlt) ||
      gp.activeHeld ||
      touchSample.activeHeld;

    const frame: InputFrame = {
      moveX,
      moveY,
      aimWorldX,
      aimWorldY,
      fireHeld,
      firePressed: this.firePressed,
      activeHeld,
      activePressed: this.activePressed,
      swapPressed: this.swapPressed,
      pickupPressed: this.pickupPressed,
      pausePressed: this.pausePressed,
      selectIndex: this.selectIndex,
    };

    // Clear edge-triggered sim latches after sampling
    this.clearSimLatches();

    return frame;
  }

  clearSimLatches(): void {
    this.firePressed = false;
    this.activePressed = false;
    this.swapPressed = false;
    this.pickupPressed = false;
    this.pausePressed = false;
    this.selectIndex = undefined;
  }

  clearMenuLatches(): void {
    this.pointerMoved = false;
    this.menuClicked = false;
    this.menuRightClicked = false;
    this.menuNavUpCount = 0;
    this.menuNavDownCount = 0;
    this.menuNavLeftCount = 0;
    this.menuNavRightCount = 0;
    this.menuConfirm = false;
    this.menuBack = false;
    this.menuRetry = false;
    this.menuPrevTab = false;
    this.menuNextTab = false;
    this.menuSecondary = false;
    this.menuTertiary = false;
    this.menuSelectIndex = undefined;
    this.capturedKeyCode = undefined;
  }

  clearAllLatches(): void {
    this.clearSimLatches();
    this.clearMenuLatches();
  }

  /**
   * Produces a clean per-frame UI/menu interaction snapshot, draining 1 step per
   * buffered directional nav direction so rapid keyboard taps never collapse into 1.
   */
  consumeMenuInput(): MenuInputSnapshot {
    this.pollGamepadAndMerge();
    const navUp = this.menuNavUpCount > 0;
    const navDown = this.menuNavDownCount > 0;
    const navLeft = this.menuNavLeftCount > 0;
    const navRight = this.menuNavRightCount > 0;
    if (navUp) this.menuNavUpCount -= 1;
    if (navDown) this.menuNavDownCount -= 1;
    if (navLeft) this.menuNavLeftCount -= 1;
    if (navRight) this.menuNavRightCount -= 1;

    // Defer confirm until every buffered nav step (including this frame's step) has settled so
    // `else if (input.confirm)` menu handlers never drop Enter on rapid `Nx Arrow + Enter` bursts.
    const navFiredThisFrame = navUp || navDown || navLeft || navRight;
    const hasRemainingNav =
      this.menuNavUpCount > 0 ||
      this.menuNavDownCount > 0 ||
      this.menuNavLeftCount > 0 ||
      this.menuNavRightCount > 0;
    const confirmNow = this.menuConfirm && !navFiredThisFrame && !hasRemainingNav;

    const snap: MenuInputSnapshot = {
      pointer: {
        logicalX: this.pointerLogicalX,
        logicalY: this.pointerLogicalY,
        down: this.mouseButtonsHeld.has(0),
        clicked: this.menuClicked,
        rightClicked: this.menuRightClicked,
        moved: this.pointerMoved,
      },
      navUp,
      navDown,
      navLeft,
      navRight,
      confirm: confirmNow,
      back: this.menuBack,
      retry: this.menuRetry,
      prevTab: this.menuPrevTab,
      nextTab: this.menuNextTab,
      secondary: this.menuSecondary,
      tertiary: this.menuTertiary,
      deviceMode: this.deviceMode,
      selectIndex: this.menuSelectIndex,
      capturedKeyCode: this.capturedKeyCode,
    };

    // Clear single-shot UI latches while preserving remaining buffered directional nav counts
    this.pointerMoved = false;
    this.menuClicked = false;
    this.menuRightClicked = false;
    if (confirmNow) this.menuConfirm = false;
    this.menuBack = false;
    this.menuRetry = false;
    this.menuPrevTab = false;
    this.menuNextTab = false;
    this.menuSecondary = false;
    this.menuTertiary = false;
    this.menuSelectIndex = undefined;
    this.capturedKeyCode = undefined;

    return snap;
  }
}
