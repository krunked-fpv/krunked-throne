import { describe, expect, it } from 'vitest';
import {
  LOGICAL_HEIGHT,
  LOGICAL_WIDTH_4_3,
  SIM_DT,
  type InputFrame,
  type RenderSettings,
} from '@/contracts';
import { createFallbackBundle } from '@/assets';
import {
  SynthMusicSequencer,
  getSynthMusicThemeInfo,
  resolveSynthMusicTheme,
  type SynthMusicThemeId,
} from '@/audio/synth-music';
import { InputManager } from '@/input';
import { GameRenderer, clampCenteredLabelX, isSmoothMotionEnabled, lerpPosSafe } from '@/render';
import { stepSimulation } from '@/sim/ai';
import { createRunState } from '@/sim/entities';
import { SaveManager, createDefaultSaveData, validateSaveData } from '@/ui';

function createNoopCanvasContext(width: number, height: number): CanvasRenderingContext2D {
  const noop = () => {};
  const ctx = {
    canvas: { width, height },
    imageSmoothingEnabled: false,
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    fillStyle: '#000000',
    strokeStyle: '#000000',
    lineWidth: 1,
    font: '8px monospace',
    textAlign: 'left',
    textBaseline: 'top',
    save: noop,
    restore: noop,
    translate: noop,
    rotate: noop,
    scale: noop,
    setTransform: noop,
    resetTransform: noop,
    clearRect: noop,
    fillRect: noop,
    strokeRect: noop,
    drawImage: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    arc: noop,
    ellipse: noop,
    rect: noop,
    clip: noop,
    fill: noop,
    stroke: noop,
    fillText: noop,
    measureText: (t: string) => ({ width: t.length * 6 }),
    createLinearGradient: () => ({ addColorStop: noop }),
    createRadialGradient: () => ({ addColorStop: noop }),
    createPattern: () => null,
    getImageData: (_x: number, _y: number, w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4),
    }),
    putImageData: noop,
    createImageData: (w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4),
    }),
  };
  return ctx as unknown as CanvasRenderingContext2D;
}

function createMockAudioContext() {
  const created = {
    gains: 0,
    biquads: [] as Array<{ type: string; freq: number }>,
    delays: 0,
    convolvers: 0,
    compressors: 0,
    bufferSources: 0,
    oscillators: 0,
    waveShapers: 0,
    panners: 0,
  };
  const makeParam = (initial = 0) => ({
    value: initial,
    setValueAtTime(v: number) {
      this.value = v;
    },
    linearRampToValueAtTime(v: number) {
      this.value = v;
    },
    exponentialRampToValueAtTime(v: number) {
      this.value = v;
    },
    setTargetAtTime(v: number) {
      this.value = v;
    },
    cancelScheduledValues() {},
  });
  const baseNode = () => ({
    connect() {},
    disconnect() {},
  });
  const ctx = {
    state: 'running',
    currentTime: 0,
    sampleRate: 22050,
    createBuffer(channels: number, length: number, sampleRate: number) {
      const chs = Array.from({ length: channels }, () => new Float32Array(length));
      return {
        numberOfChannels: channels,
        length,
        sampleRate,
        duration: length / sampleRate,
        getChannelData: (i: number) => chs[i]!,
      };
    },
    createGain() {
      created.gains += 1;
      return { ...baseNode(), gain: makeParam(1) };
    },
    createBiquadFilter() {
      const rec = { type: 'lowpass', freq: 350 };
      created.biquads.push(rec);
      const frequency = makeParam(350);
      const origSet = frequency.setValueAtTime.bind(frequency);
      frequency.setValueAtTime = (v: number) => {
        rec.freq = v;
        origSet(v);
      };
      return {
        ...baseNode(),
        get type() {
          return rec.type;
        },
        set type(t: string) {
          rec.type = t;
        },
        frequency,
        Q: makeParam(1),
        gain: makeParam(0),
      };
    },
    createDelay() {
      created.delays += 1;
      return { ...baseNode(), delayTime: makeParam(0) };
    },
    createConvolver() {
      created.convolvers += 1;
      return { ...baseNode(), buffer: null };
    },
    createDynamicsCompressor() {
      created.compressors += 1;
      return {
        ...baseNode(),
        threshold: makeParam(-24),
        knee: makeParam(30),
        ratio: makeParam(12),
        attack: makeParam(0.003),
        release: makeParam(0.25),
      };
    },
    createBufferSource() {
      created.bufferSources += 1;
      return {
        ...baseNode(),
        buffer: null,
        loop: false,
        playbackRate: makeParam(1),
        start() {},
        stop() {},
      };
    },
    createOscillator() {
      created.oscillators += 1;
      return {
        ...baseNode(),
        type: 'sine',
        frequency: makeParam(440),
        detune: makeParam(0),
        start() {},
        stop() {},
      };
    },
    createWaveShaper() {
      created.waveShapers += 1;
      return { ...baseNode(), curve: null };
    },
    createStereoPanner() {
      created.panners += 1;
      return { ...baseNode(), pan: makeParam(0) };
    },
  };
  return { ctx: ctx as unknown as AudioContext, dest: baseNode() as unknown as AudioNode, created };
}

describe('wave2: True 120 Hz Sub-Tick Interpolation & Render-Rate Aim', () => {
  it('advances camera, player, and bullet render coordinates smoothly across 4 consecutive 8.33 ms frames inside 1 sim tick', () => {
    const bundle = createFallbackBundle();
    const renderer = new GameRenderer(bundle);
    const state = createRunState({ mutant: 'fish', seed: 1337, crown: 'none', skin: 'a', goldenWeapon: null });
    // Place Fish in an open position with enemies cleared for clean straight-line motion
    state.enemies = [];
    renderer.getCamera().snapTo(state.player.x, state.player.y);

    const settings: RenderSettings = {
      widescreen: false,
      targetFps: 120,
      classic30Fps: false,
      smoothInterpolation: true,
      screenShakeScale: 0,
      crosshairStyle: 0,
      showFps: true,
      pixelSnap: false,
    };

    // Simulate at 3x backing scale (960x720 for 320x240 logical viewport, matching 1280x720 desktop fit)
    const scale = 3;
    const ctx = createNoopCanvasContext(LOGICAL_WIDTH_4_3 * scale, LOGICAL_HEIGHT * scale);

    // Step 1 warm tick moving right and firing Fish's Revolver so a live bullet moves across the next tick
    const input: InputFrame = {
      moveX: 1,
      moveY: 0,
      aimWorldX: state.player.x + 120,
      aimWorldY: state.player.y,
      fireHeld: true,
      firePressed: true,
      activeHeld: false,
      activePressed: false,
      swapPressed: false,
      pickupPressed: false,
      pausePressed: false,
    };
    renderer.captureTickSnapshot(state);
    stepSimulation(state, input);
    const fixedTick = state.tick;
    expect(state.projectiles.length).toBeGreaterThan(0);

    // Step 4 consecutive 120 Hz frames (8.3333 ms each) within ONE 33.3333 ms 30 Hz sim tick
    const subDt = 1 / 120;
    let accumulator = 0;
    const samples: Array<{
      alpha: number;
      viewLeft: number;
      playerX: number;
      bulletX: number;
      aimAngle: number;
    }> = [];

    for (let f = 0; f < 4; f++) {
      const alpha = accumulator / SIM_DT;
      const cursorScreen = { x: 250, y: 120 + f * 12 };
      const pPos = renderer.getInterpolatedPlayerPos(state, alpha);
      renderer.updatePresentation(state, pPos.x + 120, pPos.y + f * 12, subDt, settings, alpha);
      renderer.renderWorld(ctx, state, settings, alpha, cursorScreen, 'kbm', 'generic');
      const sample = renderer.getLastRenderSample()!;
      expect(sample.tick).toBe(fixedTick);
      expect(sample.smoothMotion).toBe(true);
      expect(sample.renderScale).toBe(scale);
      expect(sample.projectiles.length).toBeGreaterThan(0);
      samples.push({
        alpha: Number(sample.alpha.toFixed(4)),
        viewLeft: sample.viewLeft,
        playerX: sample.playerX,
        bulletX: sample.projectiles[0]!.x,
        aimAngle: sample.playerAimAngle,
      });
      accumulator += subDt;
    }

    // All 4 consecutive 120 Hz frames must produce 4 strictly increasing distinct positions
    for (let i = 1; i < 4; i++) {
      expect(samples[i]!.viewLeft).toBeGreaterThan(samples[i - 1]!.viewLeft);
      expect(samples[i]!.playerX).toBeGreaterThan(samples[i - 1]!.playerX);
      expect(samples[i]!.bulletX).toBeGreaterThan(samples[i - 1]!.bulletX);
      expect(samples[i]!.aimAngle).toBeGreaterThan(samples[i - 1]!.aimAngle);
    }
    expect(new Set(samples.map((s) => s.viewLeft)).size).toBe(4);
    expect(new Set(samples.map((s) => s.playerX)).size).toBe(4);
    expect(new Set(samples.map((s) => s.bulletX)).size).toBe(4);
    expect(new Set(samples.map((s) => s.aimAngle)).size).toBe(4);
  });

  it('guards newly spawned (0, 0) coordinates and large teleports from streaking, and interpolates portal_transition player pull via pre-tick snapshot', () => {
    expect(lerpPosSafe(0, 0, 220, 180, 0.25, 110)).toEqual({ x: 220, y: 180 });
    expect(lerpPosSafe(100, 100, 300, 100, 0.5, 56)).toEqual({ x: 300, y: 100 });
    expect(lerpPosSafe(100, 100, 108, 104, 0.5, 56)).toEqual({ x: 104, y: 102 });

    const renderer = new GameRenderer(createFallbackBundle());
    const state = createRunState({ mutant: 'fish', seed: 42, crown: 'none', skin: 'a', goldenWeapon: null });
    state.phase = 'portal_transition';
    state.player.x = 120;
    state.player.y = 140;
    state.player.prevX = 120;
    state.player.prevY = 140;
    renderer.captureTickSnapshot(state);
    // Simulate stepPortal moving player during portal_transition without refreshing player.prevX
    state.tick += 1;
    state.player.x = 128;
    state.player.y = 144;
    expect(renderer.getInterpolatedPlayerPos(state, 0.25)).toEqual({ x: 122, y: 141 });
    expect(renderer.getInterpolatedPlayerPos(state, 0.75)).toEqual({ x: 126, y: 143 });
  });

  it('defaults smoothInterpolation ON in fresh and migrated legacy v1 saves while keeping 30 FPS snapped', () => {
    const def = createDefaultSaveData();
    expect(def.render.smoothInterpolation).toBe(true);
    expect(def.render.pixelSnap).toBe(false);
    expect(isSmoothMotionEnabled(def.render)).toBe(true);
    expect(isSmoothMotionEnabled({ ...def.render, targetFps: 30, classic30Fps: true })).toBe(false);
    expect(isSmoothMotionEnabled({ ...def.render, smoothInterpolation: false })).toBe(false);

    // Existing v1 saves serialized pixelSnap: true with no smoothInterpolation toggle -> migrate ON
    const migrated = validateSaveData({ render: { targetFps: 120, pixelSnap: true } });
    expect(migrated.render.smoothInterpolation).toBe(true);
    expect(migrated.render.pixelSnap).toBe(false);

    // Explicit opt-out persists cleanly
    const optedOut = validateSaveData({ render: { targetFps: 120, smoothInterpolation: false } });
    expect(optedOut.render.smoothInterpolation).toBe(false);
    expect(optedOut.render.pixelSnap).toBe(true);

    const sm = new SaveManager();
    sm.updateRender({ smoothInterpolation: false });
    expect(sm.getData().render.smoothInterpolation).toBe(false);
    expect(sm.getData().render.pixelSnap).toBe(true);
  });

  it('preserves explicit logical size in InputManager even when canvas backing resolution is display-scaled 3x', () => {
    const input = new InputManager();
    input.setLogicalSize(320, 240);
    const fakeCanvas = {
      width: 960,
      height: 720,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 960, height: 720 }),
      addEventListener() {},
      removeEventListener() {},
    } as unknown as HTMLCanvasElement;
    input.attach(fakeCanvas);
    expect(input.getPointerLogical()).toEqual({ x: 160, y: 120 });
    input.simulateMouseMoveClient(480, 360, fakeCanvas.getBoundingClientRect());
    expect(input.getPointerLogical()).toEqual({ x: 160, y: 120 });
    input.simulateMouseMoveClient(481, 360, fakeCanvas.getBoundingClientRect());
    expect(input.getPointerLogical().x).toBeCloseTo(160 + 1 / 3, 5);
  });
});

describe('wave3-cleanup: Left/Right Edge Viewport Label Clamping', () => {
  it('keeps long weapon callouts like ASSAULT RIFLE and LASER RIFLE strictly inside viewport margins', () => {
    const viewLeft = 100;
    const viewW = 320;
    const textW = 78; // e.g., "ASSAULT RIFLE" + outline
    const leftClampedCenter = clampCenteredLabelX(92, textW, viewLeft, viewW, 4);
    expect(leftClampedCenter - textW * 0.5).toBeGreaterThanOrEqual(viewLeft + 4);

    const rightClampedCenter = clampCenteredLabelX(418, textW, viewLeft, viewW, 4);
    expect(rightClampedCenter + textW * 0.5).toBeLessThanOrEqual(viewLeft + viewW - 4);

    const midCenter = clampCenteredLabelX(250, textW, viewLeft, viewW, 4);
    expect(midCenter).toBe(250);
  });
});

describe('wave2: Warm Wasteland Procedural Music Bus & Biome Themes', () => {
  it('routes Built-In music through the tape & space master (warm ~4.4 kHz LPF, ping-pong delay, hall reverb, glue compressor) across all themes without errors', () => {
    const { ctx, dest, created } = createMockAudioContext();
    const seq = new SynthMusicSequencer(ctx, dest, dest);
    const allThemes: readonly { key: string; id: SynthMusicThemeId }[] = [
      { key: 'musThemeA', id: 'campfire' },
      { key: 'mus/1', id: 'desert' },
      { key: 'mus/2', id: 'sewers' },
      { key: 'mus/3', id: 'scrapyard' },
      { key: 'mus/4', id: 'caves' },
      { key: 'mus/5', id: 'frozen' },
      { key: 'mus/6', id: 'labs' },
      { key: 'mus/7', id: 'palace' },
      { key: 'mus/Boss1', id: 'boss1' },
      { key: 'mus/Boss2', id: 'boss2' },
      { key: 'mus/Boss3', id: 'boss3' },
      { key: 'mus/Boss4A', id: 'boss4' },
      { key: 'mus/Boss4B', id: 'boss5' },
      { key: 'mus/BossDead', id: 'boss_dead' },
      { key: 'musGameOver', id: 'game_over' },
    ];

    for (const entry of allThemes) {
      expect(resolveSynthMusicTheme(entry.key)).toBe(entry.id);
      const info = getSynthMusicThemeInfo(entry.id);
      expect(info.steps % 16).toBe(0);
      expect(info.bars).toBeGreaterThanOrEqual(4);
      seq.playMusic(entry.key, 0.25);
      expect(seq.isPlayingMusic()).toBe(true);
      expect(seq.getCurrentTheme()).toBe(entry.id);
    }

    // Dedicated warm master bus components present
    expect(created.delays).toBeGreaterThanOrEqual(1);
    expect(created.convolvers).toBeGreaterThanOrEqual(1);
    expect(created.compressors).toBeGreaterThanOrEqual(1);
    expect(created.biquads.some((b) => b.type === 'lowpass' && b.freq >= 4200 && b.freq <= 5500)).toBe(true);
    expect(created.bufferSources).toBeGreaterThan(0);

    seq.dispose();
    expect(seq.isPlayingMusic()).toBe(false);
  });
});
