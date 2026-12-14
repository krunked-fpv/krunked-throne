import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LOGICAL_HEIGHT,
  LOGICAL_WIDTH_16_9,
  type RenderSettings,
  type SimState,
} from '@/contracts';
import {
  createFallbackBundle,
  createFallbackManifest,
  freezeFallbackTextures,
  type AssetBundle,
  type TextureImageSource,
} from '@/assets';
import { ATLAS_PAGE_HEIGHT, ATLAS_PAGE_WIDTH } from '@/assets/fallback-fonts';
import { PerfMonitor, isPerfOverlayQueryEnabled } from '@/app/perf-monitor';
import { SynthMusicSequencer } from '@/audio/synth-music';
import { CameraController } from '@/render/camera';
import { LightingPass } from '@/render/lighting';
import { GameRenderer, computeBackingRenderScale } from '@/render/renderer';
import { createRunState } from '@/sim/entities';

function createMockAudioContext() {
  const stats = {
    convolvers: 0,
    oscillatorsStarted: 0,
    oscillatorsStopped: 0,
    disconnected: 0,
    waveShapers: 0,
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
    disconnect() {
      stats.disconnected += 1;
    },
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
      return { ...baseNode(), gain: makeParam(1) };
    },
    createBiquadFilter() {
      return {
        ...baseNode(),
        type: 'lowpass',
        frequency: makeParam(350),
        Q: makeParam(1),
        gain: makeParam(0),
      };
    },
    createDelay() {
      return { ...baseNode(), delayTime: makeParam(0) };
    },
    createConvolver() {
      stats.convolvers += 1;
      return { ...baseNode(), buffer: null };
    },
    createDynamicsCompressor() {
      return {
        ...baseNode(),
        threshold: makeParam(-24),
        knee: makeParam(30),
        ratio: makeParam(12),
        attack: makeParam(0.003),
        release: makeParam(0.25),
      };
    },
    createWaveShaper() {
      stats.waveShapers += 1;
      return { ...baseNode(), curve: null, oversample: 'none' };
    },
    createStereoPanner() {
      return { ...baseNode(), pan: makeParam(0) };
    },
    createOscillator() {
      return {
        ...baseNode(),
        type: 'sine',
        frequency: makeParam(440),
        detune: makeParam(0),
        start() {
          stats.oscillatorsStarted += 1;
        },
        stop() {
          stats.oscillatorsStopped += 1;
        },
      };
    },
    createBufferSource() {
      return {
        ...baseNode(),
        buffer: null,
        loop: false,
        playbackRate: makeParam(1),
        onended: null as null | (() => void),
        start() {},
        stop() {},
      };
    },
  };
  return {
    ctx: ctx as unknown as AudioContext,
    dest: baseNode() as unknown as AudioNode,
    stats,
  };
}

function createTrackingCanvasCtx() {
  const gcoHistory: string[] = [];
  const fillTexts: string[] = [];
  let saveCalls = 0;
  let restoreCalls = 0;
  let fillRectCalls = 0;
  let drawImageCalls = 0;
  let currentGco = 'source-over';
  const noop = () => {};

  const mock = {
    imageSmoothingEnabled: false,
    globalAlpha: 1,
    fillStyle: '#000000',
    strokeStyle: '#000000',
    lineWidth: 1,
    font: '8px monospace',
    textAlign: 'left',
    textBaseline: 'top',
    get globalCompositeOperation(): string {
      return currentGco;
    },
    set globalCompositeOperation(v: string) {
      currentGco = v;
      gcoHistory.push(v);
    },
    save() {
      saveCalls += 1;
    },
    restore() {
      restoreCalls += 1;
    },
    setTransform: noop,
    translate: noop,
    rotate: noop,
    scale: noop,
    clearRect: noop,
    fillRect() {
      fillRectCalls += 1;
    },
    strokeRect: noop,
    drawImage() {
      drawImageCalls += 1;
    },
    fillText(t: string) {
      fillTexts.push(t);
    },
    measureText: (t: string) => ({ width: t.length * 6 }),
  };

  return {
    ctx: mock as unknown as CanvasRenderingContext2D,
    getCounts: () => ({
      saveCalls,
      restoreCalls,
      fillRectCalls,
      drawImageCalls,
      gcoHistory: [...gcoHistory],
      fillTexts: [...fillTexts],
    }),
  };
}

describe('Mobile Performance Regressions', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('packs every procedural fallback atlas page strictly within <=2048x2048 bounds', () => {
    expect(ATLAS_PAGE_WIDTH).toBeLessThanOrEqual(2048);
    expect(ATLAS_PAGE_HEIGHT).toBeLessThanOrEqual(2048);

    const manifest = createFallbackManifest();
    expect(manifest.textures.length).toBeGreaterThanOrEqual(1);
    expect(manifest.textures.length).toBeLessThanOrEqual(3);

    for (const tex of manifest.textures) {
      expect(tex.width, `tex ${tex.id} width`).toBeGreaterThanOrEqual(16);
      expect(tex.width, `tex ${tex.id} width`).toBeLessThanOrEqual(2048);
      expect(tex.height, `tex ${tex.id} height`).toBeGreaterThanOrEqual(16);
      expect(tex.height, `tex ${tex.id} height`).toBeLessThanOrEqual(2048);
    }

    for (const spr of Object.values(manifest.sprites)) {
      for (const f of spr.frames) {
        const page = manifest.textures[f.textureId];
        expect(page, `${spr.name} missing page ${f.textureId}`).toBeDefined();
        expect(f.srcX + f.srcW).toBeLessThanOrEqual(page!.width);
        expect(f.srcY + f.srcH).toBeLessThanOrEqual(page!.height);
      }
    }

    for (const font of Object.values(manifest.fonts)) {
      const page = manifest.textures[font.tpag.textureId];
      expect(page, `${font.name} missing page ${font.tpag.textureId}`).toBeDefined();
      expect(font.tpag.srcX + font.tpag.srcW).toBeLessThanOrEqual(page!.width);
      expect(font.tpag.srcY + font.tpag.srcH).toBeLessThanOrEqual(page!.height);
    }
  });

  it('freezes referenced fallback canvas pages into ImageBitmap and prunes unreferenced pages', async () => {
    class FakeCanvas {
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext() {
        return {};
      }
    }
    vi.stubGlobal('HTMLCanvasElement', FakeCanvas);

    const closedBitmaps: number[] = [];
    vi.stubGlobal('createImageBitmap', async (source: { width: number; height: number }) => {
      const id = closedBitmaps.length;
      return {
        width: source.width,
        height: source.height,
        close() {
          closedBitmaps.push(id);
        },
      } as unknown as ImageBitmap;
    });

    const canvas0 = new FakeCanvas(512, 512) as unknown as HTMLCanvasElement;
    const canvas1 = new FakeCanvas(512, 512) as unknown as HTMLCanvasElement;
    const rasterImg = { width: 1024, height: 1184 } as unknown as HTMLImageElement;
    const textures = new Map<number, TextureImageSource>([
      [0, canvas0],
      [1, canvas1],
      [2, rasterImg],
    ]);
    let baseDisposed = false;
    const baseManifest = createFallbackManifest();
    const minimalBundle: AssetBundle = {
      manifest: {
        ...baseManifest,
        textures: [
          { id: 0, groupName: 'fallback', file: 'fallback_0.png', width: 512, height: 512, embedded: true },
          { id: 1, groupName: 'fallback', file: 'fallback_1.png', width: 512, height: 512, embedded: true },
          { id: 2, groupName: 'builtin-raster', file: 'builtin-atlas-0.png', width: 1024, height: 1184, embedded: false },
        ],
        sprites: {
          sprUsedFallback: {
            ...Object.values(baseManifest.sprites)[0]!,
            name: 'sprUsedFallback',
            frames: [
              { textureId: 0, srcX: 0, srcY: 0, srcW: 16, srcH: 16, targetX: 0, targetY: 0, targetW: 16, targetH: 16, boundW: 16, boundH: 16 },
            ],
          },
          sprBuiltinRaster: {
            ...Object.values(baseManifest.sprites)[0]!,
            name: 'sprBuiltinRaster',
            frames: [
              { textureId: 2, srcX: 0, srcY: 0, srcW: 16, srcH: 16, targetX: 0, targetY: 0, targetW: 16, targetH: 16, boundW: 16, boundH: 16 },
            ],
          },
        },
        fonts: {},
      },
      textures,
      sourceMode: 'fallback',
      baseUrl: '',
      getTexture: (id) => textures.get(id),
      getSprite: (name) => minimalBundle.manifest.sprites[name],
      getFont: () => undefined,
      getSound: () => undefined,
      getAudioUrl: () => '',
      dispose: () => {
        baseDisposed = true;
      },
    };

    const frozen = await freezeFallbackTextures(minimalBundle);
    expect(frozen).toBe(minimalBundle);
    // Page 0 was converted to ImageBitmap and original mutable canvas cleared
    expect(typeof (textures.get(0) as ImageBitmap | undefined)?.close).toBe('function');
    expect(canvas0.width).toBe(0);
    expect(canvas0.height).toBe(0);
    // Page 1 was unreferenced and pruned cleanly
    expect(textures.has(1)).toBe(false);
    expect(canvas1.width).toBe(0);
    // Page 2 (builtin raster HTMLImageElement) stayed untouched
    expect(textures.get(2)).toBe(rasterImg);

    minimalBundle.dispose?.();
    expect(baseDisposed).toBe(true);
    expect(closedBitmaps).toHaveLength(1);
  });

  it('caps coarse-pointer mobile backing scale <= 2 and avoids spurious resizes on fractional DPR 2.625', () => {
    // Smooth Motion OFF always locks to 1x
    expect(computeBackingRenderScale(1.7166, 2.625, false, true)).toBe(1);
    expect(computeBackingRenderScale(3, 2, false, false)).toBe(1);

    // Flagship mobile landscape (915x412, DPR 2.625 and 3.0) caps at 2x (852x480), never 3x/4x
    expect(computeBackingRenderScale(412 / LOGICAL_HEIGHT, 2.625, true, true)).toBe(2);
    expect(computeBackingRenderScale(412 / LOGICAL_HEIGHT, 3.0, true, true)).toBe(2);

    // Desktop preserves full 1x..4x crisp scale range
    expect(computeBackingRenderScale(1, 1, true, false)).toBe(1);
    expect(computeBackingRenderScale(3, 1, true, false)).toBe(3);
    expect(computeBackingRenderScale(4, 1, true, false)).toBe(4);

    // Fractional DPR hysteresis: tiny viewport jitter around the 1.5x boundary does not thrash scale
    const settled = computeBackingRenderScale(0.76, 2.0, true, true);
    expect(settled).toBe(2);
    expect(computeBackingRenderScale(0.74, 2.0, true, true, settled)).toBe(2);
    expect(computeBackingRenderScale(0.76, 2.0, true, true, settled)).toBe(2);

    // End-to-end applyCanvasSize: repeated calls with fractional mobile DPR 2.625 and +/-2px jitter cause 0 resizes
    vi.stubGlobal('window', {
      innerWidth: 915,
      innerHeight: 412,
      devicePixelRatio: 2.625,
      matchMedia: (q: string) => ({
        matches: q.includes('pointer: coarse') || q.includes('hover: none'),
      }),
    });

    const renderer = new GameRenderer(createFallbackBundle());
    let backingWidthSets = 0;
    let backingHeightSets = 0;
    let curW = 320;
    let curH = 240;
    const fakeCanvas = {
      get width() {
        return curW;
      },
      set width(v: number) {
        backingWidthSets += 1;
        curW = v;
      },
      get height() {
        return curH;
      },
      set height(v: number) {
        backingHeightSets += 1;
        curH = v;
      },
      style: { width: '', height: '', imageRendering: '' },
    } as unknown as HTMLCanvasElement;

    const settings: RenderSettings = {
      widescreen: true,
      targetFps: 0,
      classic30Fps: false,
      smoothInterpolation: true,
      screenShakeScale: 1,
      crosshairStyle: 0,
      showFps: false,
      pixelSnap: false,
    };

    renderer.applyCanvasSize(fakeCanvas, settings, { width: 915, height: 412 });
    expect(fakeCanvas.width).toBe(LOGICAL_WIDTH_16_9 * 2);
    expect(fakeCanvas.height).toBe(LOGICAL_HEIGHT * 2);
    expect(backingWidthSets).toBe(1);
    expect(backingHeightSets).toBe(1);

    // Simulate repeated mobile chrome viewport / address bar jitter
    for (const jitter of [
      { width: 915, height: 412 },
      { width: 914, height: 411 },
      { width: 916, height: 413 },
      { width: 915, height: 412 },
    ]) {
      renderer.applyCanvasSize(fakeCanvas, settings, jitter);
    }
    expect(backingWidthSets).toBe(1);
    expect(backingHeightSets).toBe(1);
  });

  it('LightingPass bright-biome fast path performs 0 composite switches or draws when no glows are visible', () => {
    const state: SimState = createRunState({ seed: 1337, mutant: 'fish' });
    state.biome = 'desert';
    state.map.biome = 'desert';
    state.map.darkness = 0;
    state.projectiles = [];
    state.particles = [];
    state.portal.active = false;
    // Move any glowing props (like rad canisters) far off-screen
    for (const prop of state.props) {
      prop.x = 5000;
      prop.y = 5000;
    }

    const camera = new CameraController();
    camera.setViewport(LOGICAL_WIDTH_16_9, LOGICAL_HEIGHT);
    const lighting = new LightingPass();
    const rec = createTrackingCanvasCtx();

    lighting.render(
      rec.ctx,
      state,
      camera,
      state.player.x,
      state.player.y,
      1,
      undefined,
      { left: 0, top: 0 },
      false,
    );

    const counts = rec.getCounts();
    expect(counts.saveCalls).toBe(0);
    expect(counts.restoreCalls).toBe(0);
    expect(counts.fillRectCalls).toBe(0);
    expect(counts.drawImageCalls).toBe(0);
    expect(counts.gcoHistory).toEqual([]);

    // When an on-screen glowing laser exists on a bright biome, it still renders and restores source-over
    const visibleGlow = createTrackingCanvasCtx();
    lighting.render(
      visibleGlow.ctx,
      state,
      camera,
      state.player.x,
      state.player.y,
      1,
      [
        {
          x: 120,
          y: 120,
          radius: 36,
          innerRadius: 22,
          intensity: 1,
          glowColor: '#ff3838',
          glowRadius: 15,
          glowAlpha: 0.16,
          priority: true,
        },
      ],
      { left: 0, top: 0 },
      false,
    );
    const glowCounts = visibleGlow.getCounts();
    expect(glowCounts.gcoHistory).toEqual(['lighter', 'source-over']);
    expect(glowCounts.fillRectCalls + glowCounts.drawImageCalls).toBeGreaterThan(0);
  });

  it('SynthMusicSequencer keeps master DSP bypassed in AMBIENCE/OFF modes and tears it down on stopMusic', () => {
    const { ctx, dest, stats } = createMockAudioContext();
    const seq = new SynthMusicSequencer(ctx, dest, dest);

    // Idle & Ambience-only mode never instantiate the heavy reverb/LFO/shaper master chain
    expect(seq.hasActiveMasterChain()).toBe(false);
    seq.playAmbience('amb/1', 0);
    expect(seq.hasActiveMasterChain()).toBe(false);
    expect(stats.convolvers).toBe(0);
    expect(stats.waveShapers).toBe(0);
    seq.stopAmbience(0);

    // Playing synth music builds master chain lazily (1 convolver + 4 LFOs)
    seq.playMusic('mus/1', 0);
    expect(seq.hasActiveMasterChain()).toBe(true);
    expect(stats.convolvers).toBe(1);
    const lfosBeforeStop = stats.oscillatorsStarted;
    expect(lfosBeforeStop).toBeGreaterThanOrEqual(4);

    // Crossfading to another synth track reuses the same master chain cleanly
    seq.playMusic('mus/2', 0.1);
    expect(seq.hasActiveMasterChain()).toBe(true);
    expect(stats.convolvers).toBe(1);

    // Stopping music (OFF / AMBIENCE / .ogg mode) stops LFOs and tears down master chain
    seq.stopMusic(0);
    expect(seq.hasActiveMasterChain()).toBe(false);
    expect(stats.oscillatorsStopped).toBeGreaterThanOrEqual(4);
    expect(stats.disconnected).toBeGreaterThan(0);

    seq.dispose();
  });

  it('keeps ?perf=1 telemetry overlay off by default with 0 draw calls and renders metrics only when enabled', () => {
    expect(isPerfOverlayQueryEnabled('')).toBe(false);
    expect(isPerfOverlayQueryEnabled('?seed=1337')).toBe(false);
    expect(isPerfOverlayQueryEnabled('?perf=0')).toBe(false);
    expect(isPerfOverlayQueryEnabled('?perf=false')).toBe(false);
    expect(isPerfOverlayQueryEnabled('?perf=1')).toBe(true);
    expect(isPerfOverlayQueryEnabled('?seed=1337&perf=1')).toBe(true);
    expect(isPerfOverlayQueryEnabled('?perf=true')).toBe(true);

    const monitor = new PerfMonitor(false);
    expect(monitor.isEnabled()).toBe(false);

    const meta = {
      fps: 60,
      simHz: 30,
      backingW: 852,
      backingH: 480,
      renderScale: 2,
      dpr: 2.625,
      atlasW: 2048,
      atlasH: 2048,
      floorW: 864,
      floorH: 864,
    };
    monitor.recordFrame(
      {
        nowMs: 1000,
        rafMs: 16.6,
        workMs: 4.2,
        simMs: 0.3,
        flrMs: 0.4,
        entMs: 1.5,
        lgtMs: 0.1,
        hudMs: 1.2,
      },
      meta,
    );

    const offRec = createTrackingCanvasCtx();
    monitor.renderOverlay(offRec.ctx, 852, 480);
    expect(offRec.getCounts().fillRectCalls).toBe(0);
    expect(offRec.getCounts().fillTexts).toHaveLength(0);

    monitor.setEnabled(true);
    expect(monitor.isEnabled()).toBe(true);
    monitor.recordResize(1100);
    const snap = monitor.getSnapshot(1100, meta);
    expect(snap.enabled).toBe(true);
    expect(snap.backingW).toBe(852);
    expect(snap.backingH).toBe(480);
    expect(snap.atlasW).toBe(2048);
    expect(snap.resizes).toBe(1);

    const onRec = createTrackingCanvasCtx();
    monitor.renderOverlay(onRec.ctx, 852, 480);
    expect(onRec.getCounts().fillRectCalls).toBeGreaterThan(0);
    const joined = onRec.getCounts().fillTexts.join(' | ');
    expect(joined).toContain('FPS 60');
    expect(joined).toContain('30Hz');
    expect(joined).toContain('852x480');
    expect(joined).toContain('rsz:1');
    expect(joined).toContain('atl:2048x2048');
  });
});
