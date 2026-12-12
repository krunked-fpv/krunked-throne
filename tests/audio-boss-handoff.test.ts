import { describe, expect, it, vi } from 'vitest';
import type { InputFrame, SimState } from '@/contracts';
import {
  applyBuiltinMusicManifest,
  createFallbackBundle,
  hasManifestMusicTracks,
  overlayBuiltinMusicManifest,
} from '@/assets';
import {
  AudioEngine,
  resolveBuiltinMusicSlot,
  resolveMusicRoute,
  resolveSynthMusicTheme,
} from '@/audio';
import { GameApp, getBossMusicStatus } from '@/app/game-app';
import { stepSimulation, warpToArea } from '@/sim/ai';
import { drainEvents } from '@/sim/core';
import { createRunState } from '@/sim/entities';

function makeMockAudioContext() {
  const startedBuffers: Array<{ loop: boolean; buffer: AudioBuffer | null }> = [];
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
    destination: baseNode(),
    createBuffer(ch: number, len: number, sr: number) {
      const data = Array.from({ length: ch }, () => new Float32Array(len));
      return {
        length: len,
        sampleRate: sr,
        duration: len / sr,
        numberOfChannels: ch,
        getChannelData: (i: number) => data[i]!,
      };
    },
    createGain: () => ({ ...baseNode(), gain: makeParam(1) }),
    createOscillator: () => ({
      ...baseNode(),
      type: 'sine',
      frequency: makeParam(440),
      detune: makeParam(0),
      start() {},
      stop() {},
    }),
    createBiquadFilter: () => ({
      ...baseNode(),
      type: 'lowpass',
      frequency: makeParam(1000),
      Q: makeParam(1),
      gain: makeParam(0),
    }),
    createDelay: () => ({ ...baseNode(), delayTime: makeParam(0) }),
    createConvolver: () => ({ ...baseNode(), buffer: null }),
    createDynamicsCompressor: () => ({
      ...baseNode(),
      threshold: makeParam(-10),
      knee: makeParam(10),
      ratio: makeParam(4.5),
      attack: makeParam(0.004),
      release: makeParam(0.14),
    }),
    createWaveShaper: () => ({ ...baseNode(), curve: null }),
    createStereoPanner: () => ({ ...baseNode(), pan: makeParam(0) }),
    createBufferSource() {
      const rec = { loop: false, buffer: null as AudioBuffer | null };
      return {
        ...baseNode(),
        get buffer() {
          return rec.buffer;
        },
        set buffer(b: AudioBuffer | null) {
          rec.buffer = b;
        },
        get loop() {
          return rec.loop;
        },
        set loop(l: boolean) {
          rec.loop = l;
        },
        playbackRate: makeParam(1),
        start() {
          startedBuffers.push({ loop: rec.loop, buffer: rec.buffer });
        },
        stop() {},
      };
    },
    async decodeAudioData() {
      return ctx.createBuffer(2, 2205, 22050);
    },
    async resume() {
      ctx.state = 'running';
    },
    async suspend() {
      ctx.state = 'suspended';
    },
  };
  return { ctx: ctx as unknown as AudioContext, startedBuffers };
}

function makeFakeCanvas(): HTMLCanvasElement {
  const noop = () => {};
  const ctx2d = {
    canvas: { width: 426, height: 240 },
    imageSmoothingEnabled: false,
    fillStyle: '#000',
    strokeStyle: '#000',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    save: noop,
    restore: noop,
    setTransform: noop,
    translate: noop,
    rotate: noop,
    scale: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    arc: noop,
    ellipse: noop,
    rect: noop,
    fill: noop,
    stroke: noop,
    fillRect: noop,
    strokeRect: noop,
    clearRect: noop,
    clip: noop,
    setLineDash: noop,
    drawImage: noop,
    fillText: noop,
    measureText: (t: string) => ({ width: t.length * 6 }),
    createLinearGradient: () => ({ addColorStop: noop }),
    createRadialGradient: () => ({ addColorStop: noop }),
  };
  const classSet = new Set<string>();
  return {
    width: 426,
    height: 240,
    style: { width: '426px', height: '240px', imageRendering: 'pixelated' },
    tabIndex: 0,
    parentElement: null,
    classList: {
      toggle: (cls: string, force?: boolean) => {
        if (force === undefined) {
          if (classSet.has(cls)) classSet.delete(cls);
          else classSet.add(cls);
        } else if (force) {
          classSet.add(cls);
        } else {
          classSet.delete(cls);
        }
      },
    },
    getContext: () => ctx2d,
    addEventListener: noop,
    removeEventListener: noop,
    focus: noop,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 426, height: 240 }),
  } as unknown as HTMLCanvasElement;
}

const IDLE_INPUT: InputFrame = {
  moveX: 0,
  moveY: 0,
  aimWorldX: 0,
  aimWorldY: 0,
  fireHeld: false,
  firePressed: false,
  activeHeld: false,
  activePressed: false,
  swapPressed: false,
  pickupPressed: false,
  pausePressed: false,
};

describe('Backlog #12: 3-3 & 7-3 Area Music Startup While Boss Is Asleep -> Boss Music On Wake', () => {
  it('starts Scrapyard area music on 3-3 while Big Dog sleeps and switches cleanly to boss2 on wake', () => {
    const state = createRunState({ mutant: 'fish', seed: 1337 });
    warpToArea(state, '3-3', 0);

    expect(state.boss?.bossId).toBe('big_dog');
    const bigDog = state.enemies.find((e) => e.id === state.boss!.entityId)!;
    expect(bigDog.aiState).toBe('sleep');
    expect(getBossMusicStatus(state)).toEqual({ activeBossId: null, bossDefeated: false });

    const { ctx } = makeMockAudioContext();
    const engine = new AudioEngine({
      context: ctx,
      manifest: createFallbackBundle().manifest,
      settings: { musicMode: 'full' },
    });
    const seq = (
      engine as unknown as {
        synthSequencer: { getCurrentTheme(): string | null; isPlayingMusic(): boolean; isPlayingAmbience(): boolean };
      }
    ).synthSequencer;

    // 1. Spawn events on 3-3 start Scrapyard music (mus/3) + Scrapyard ambience (amb/3) immediately
    engine.consumeEvents(drainEvents(state), state.player.x, state.player.y);
    expect(engine.getStats().currentMusic).toBe('mus/3');
    expect(engine.getStats().currentAmbience).toBe('amb/3');
    expect(seq.isPlayingMusic()).toBe(true);
    expect(seq.getCurrentTheme()).toBe('scrapyard');
    expect(seq.isPlayingAmbience()).toBe(true);

    // Loop 1 sleeping 3-3 routes cleanly to Scrapyard B-side (mus/3b)
    expect(resolveMusicRoute({ areaCode: '3-3', biome: 'scrapyard', loop: 1, bossId: null })).toMatchObject({
      musicTrack: 'mus/3b',
      ambienceTrack: 'amb/3',
    });

    // 2. Provoke Big Dog via real simulation tick -> wakes and transitions immediately to mus/Boss2 (boss2)
    state.player.x = bigDog.x;
    state.player.y = bigDog.y + 48;
    stepSimulation(state, { ...IDLE_INPUT, aimWorldX: bigDog.x, aimWorldY: bigDog.y });

    expect(bigDog.aiState).not.toBe('sleep');
    expect(getBossMusicStatus(state)).toEqual({ activeBossId: 'big_dog', bossDefeated: false });

    engine.consumeEvents(drainEvents(state), state.player.x, state.player.y);
    expect(engine.getStats().currentMusic).toBe('mus/Boss2');
    expect(engine.getStats().currentAmbience).toBe('amb/3');
    expect(seq.getCurrentTheme()).toBe('boss2');

    engine.dispose();
  });

  it('starts Palace area music on 7-3 while Throne I sleeps and switches cleanly to boss4 on wake', () => {
    const state = createRunState({ mutant: 'fish', seed: 1337 });
    warpToArea(state, '7-3', 0);

    expect(state.boss?.bossId).toBe('nuclear_throne');
    const throne = state.enemies.find((e) => e.id === state.boss!.entityId)!;
    expect(throne.aiState).toBe('sleep');
    expect(getBossMusicStatus(state)).toEqual({ activeBossId: null, bossDefeated: false });

    const { ctx } = makeMockAudioContext();
    const engine = new AudioEngine({
      context: ctx,
      manifest: createFallbackBundle().manifest,
      settings: { musicMode: 'full' },
    });
    const seq = (
      engine as unknown as {
        synthSequencer: { getCurrentTheme(): string | null; isPlayingMusic(): boolean; isPlayingAmbience(): boolean };
      }
    ).synthSequencer;

    // 1. Spawn events on 7-3 start Palace music (mus/7) + Palace ambience (amb/7) immediately
    engine.consumeEvents(drainEvents(state), state.player.x, state.player.y);
    expect(engine.getStats().currentMusic).toBe('mus/7');
    expect(engine.getStats().currentAmbience).toBe('amb/7');
    expect(seq.isPlayingMusic()).toBe(true);
    expect(seq.getCurrentTheme()).toBe('palace');
    expect(seq.isPlayingAmbience()).toBe(true);

    // Loop 1 sleeping 7-3 routes cleanly to Palace B-side (mus/7b)
    expect(resolveMusicRoute({ areaCode: '7-3', biome: 'palace', loop: 1, bossId: null })).toMatchObject({
      musicTrack: 'mus/7b',
      ambienceTrack: 'amb/7',
    });

    // 2. Approach the carpet on 7-3 via real simulation tick -> Throne wakes and transitions immediately to mus/Boss4A (boss4)
    state.player.x = throne.x;
    state.player.y = throne.y + 100;
    stepSimulation(state, { ...IDLE_INPUT, aimWorldX: throne.x, aimWorldY: throne.y });

    expect(throne.aiState).not.toBe('sleep');
    expect(getBossMusicStatus(state)).toEqual({ activeBossId: 'nuclear_throne', bossDefeated: false });

    engine.consumeEvents(drainEvents(state), state.player.x, state.player.y);
    expect(engine.getStats().currentMusic).toBe('mus/Boss4A');
    expect(engine.getStats().currentAmbience).toBe('amb/7');
    expect(seq.getCurrentTheme()).toBe('boss4');
    expect(resolveSynthMusicTheme('mus/Boss4A')).toBe('boss4');

    engine.dispose();
  });

  it('hands off 3-3 and 7-3 sleeping -> awake -> defeated cleanly inside GameApp with zero duplicate playMusic calls', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ version: 1, tracks: {} }),
      text: async () => '{"version":1,"tracks":{}}',
    })) as unknown as typeof fetch;

    try {
      const app = new GameApp(makeFakeCanvas());
      const internal = app as unknown as {
        simState: SimState | null;
        audio: AudioEngine;
        runSingleSimTick: (input: InputFrame) => void;
        createDebugBridge: () => {
          startRun: (m?: 'fish', seed?: number, crown?: 'none') => void;
          warpArea: (area: '3-3' | '7-3', loop?: number) => void;
        };
      };
      await app.init();
      const bridge = internal.createDebugBridge();
      bridge.startRun('fish', 1337, 'none');

      const playMusicSpy = vi.spyOn(internal.audio, 'playMusic');

      // 3-3: starts Scrapyard area track immediately while Big Dog sleeps
      bridge.warpArea('3-3', 0);
      expect(playMusicSpy).toHaveBeenCalledTimes(1);
      expect(internal.audio.getStats().currentMusic).toBe('mus/3');
      expect(internal.audio.getStats().currentAmbience).toBe('amb/3');

      const st33 = internal.simState!;
      const dog = st33.enemies.find((e) => e.id === st33.boss!.entityId)!;
      expect(dog.aiState).toBe('sleep');
      st33.player.x = dog.x;
      st33.player.y = dog.y + 48;
      playMusicSpy.mockClear();
      internal.runSingleSimTick({ ...IDLE_INPUT, aimWorldX: dog.x, aimWorldY: dog.y });
      expect(dog.aiState).not.toBe('sleep');
      expect(playMusicSpy).toHaveBeenCalledTimes(1);
      expect(internal.audio.getStats().currentMusic).toBe('mus/Boss2');
      expect(internal.audio.getStats().currentAmbience).toBe('amb/3');

      // 7-3: starts Palace area track immediately while Throne I sleeps
      playMusicSpy.mockClear();
      bridge.warpArea('7-3', 0);
      expect(playMusicSpy).toHaveBeenCalledTimes(1);
      expect(internal.audio.getStats().currentMusic).toBe('mus/7');
      expect(internal.audio.getStats().currentAmbience).toBe('amb/7');

      const st73 = internal.simState!;
      const throne = st73.enemies.find((e) => e.id === st73.boss!.entityId)!;
      expect(throne.aiState).toBe('sleep');
      st73.player.x = throne.x;
      st73.player.y = throne.y + 100;
      playMusicSpy.mockClear();
      internal.runSingleSimTick({ ...IDLE_INPUT, aimWorldX: throne.x, aimWorldY: throne.y });
      expect(throne.aiState).not.toBe('sleep');
      expect(playMusicSpy).toHaveBeenCalledTimes(1);
      expect(internal.audio.getStats().currentMusic).toBe('mus/Boss4A');
      expect(internal.audio.getStats().currentAmbience).toBe('amb/7');

      app.destroy();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('Track 2: Clean-Room public/music/manifest.json Drop-In Loader & AudioEngine Playback', () => {
  it('maps clean-room kt-*.ogg slots into AudioEngine buffer playback, rejects non-kt filenames, and falls back gracefully per unpopulated slot', async () => {
    const bundle = createFallbackBundle();
    expect(hasManifestMusicTracks(bundle.manifest)).toBe(false);

    const applied = applyBuiltinMusicManifest(bundle, {
      version: 1,
      tracks: {
        scrapyard: 'kt-scrapyard.ogg',
        boss2: 'kt-boss.ogg',
        palace: 'kt-palace.ogg',
        boss4: 'kt-boss-throne.ogg',
        boss4b: 'kt-boss-throne.ogg',
        // Retail Steam filename or traversal must be silently ignored by runtime firewall
        desert: 'mus1.ogg' as unknown as string,
        labs: '../secret.ogg' as unknown as string,
      },
    });
    expect(applied).toBe(5);
    expect(hasManifestMusicTracks(bundle.manifest)).toBe(true);
    expect(bundle.manifest.music['mus/3']).toBe('music/kt-scrapyard.ogg');
    expect(bundle.manifest.music['mus/Boss2']).toBe('music/kt-boss.ogg');
    expect(bundle.manifest.music['mus/7']).toBe('music/kt-palace.ogg');
    expect(bundle.manifest.music['mus/Boss4A']).toBe('music/kt-boss-throne.ogg');
    expect(bundle.manifest.music['mus/Boss4B']).toBe('music/kt-boss-throne.ogg');
    expect(bundle.manifest.music['mus/1']).toBe('');
    expect(bundle.manifest.music['mus/6']).toBe('');
    expect(bundle.getAudioUrl('music/kt-scrapyard.ogg')).toBe('./music/kt-scrapyard.ogg');
    expect(resolveBuiltinMusicSlot('mus/Boss4B')).toBe('boss4b');

    const fetchedUrls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      fetchedUrls.push(String(input));
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => new ArrayBuffer(32),
      };
    }) as unknown as typeof fetch;

    try {
      const { ctx, startedBuffers } = makeMockAudioContext();
      const engine = new AudioEngine({
        context: ctx,
        manifest: bundle.manifest,
        resolveAudioUrl: (relPath) => bundle.getAudioUrl(relPath),
      });
      // Populated public/music/ tracks automatically honor musicMode === 'full'
      expect(engine.settings.musicMode).toBe('full');

      // 3-3 asleep -> loops clean-room kt-scrapyard.ogg (2ch decoded buffer) while biome ambience stays procedural (1ch noise)
      engine.routeContext({ areaCode: '3-3', biome: 'scrapyard', bossId: null });
      await new Promise((r) => setTimeout(r, 0));
      expect(fetchedUrls).toContain('./music/kt-scrapyard.ogg');
      const musicBuffers = () => startedBuffers.filter((b) => b.buffer?.numberOfChannels === 2);
      const ambienceBuffers = () => startedBuffers.filter((b) => b.buffer?.numberOfChannels === 1);
      expect(musicBuffers().length).toBe(1);
      expect(musicBuffers()[0]!.loop).toBe(true);
      expect(ambienceBuffers().length).toBeGreaterThanOrEqual(1);

      // 3-3 awake -> crossfades cleanly to kt-boss.ogg
      engine.routeContext({ areaCode: '3-3', biome: 'scrapyard', bossId: 'big_dog' });
      await new Promise((r) => setTimeout(r, 0));
      expect(fetchedUrls).toContain('./music/kt-boss.ogg');
      expect(musicBuffers().length).toBe(2);

      // 7-3 awake & 0-1 Throne II both share kt-boss-throne.ogg -> fetched only ONCE via URL cache deduplication
      engine.routeContext({ areaCode: '7-3', biome: 'palace', bossId: 'nuclear_throne' });
      await new Promise((r) => setTimeout(r, 0));
      engine.routeContext({ areaCode: '0-1', biome: 'campfire', bossId: 'throne_ii' });
      await new Promise((r) => setTimeout(r, 0));
      expect(fetchedUrls.filter((u) => u === './music/kt-boss-throne.ogg')).toHaveLength(1);

      // Unpopulated slot ('sewers' / 2-1) falls back gracefully without fetching any missing .ogg
      const fetchesBeforeSewers = fetchedUrls.length;
      engine.routeContext({ areaCode: '2-1', biome: 'sewers', bossId: null });
      await new Promise((r) => setTimeout(r, 0));
      expect(fetchedUrls.length).toBe(fetchesBeforeSewers);

      engine.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('fails soft with zero errors when public/music/manifest.json is empty', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ version: 1, tracks: {} }),
    })) as unknown as typeof fetch;

    try {
      const bundle = await overlayBuiltinMusicManifest(createFallbackBundle());
      expect(hasManifestMusicTracks(bundle.manifest)).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
