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
import { CameraController } from '@/render/camera';
import { stepSimulation, warpToArea } from '@/sim/ai';
import { damageProp } from '@/sim/combat';
import { SeededRng, drainEvents } from '@/sim/core';
import { createRunState, isDelayedIntroBossState } from '@/sim/entities';
import { loadAreaIntoState } from '@/sim/progression';
import { DEFAULT_TARGET_FPS, LOGICAL_HEIGHT, LOGICAL_WIDTH_16_9 } from '@/contracts';
import { HudRenderer, isBossIntroSplashActive } from '@/ui';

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

describe('Backlog #15 & #16: Delayed-Intro Boss Music (5-3 await_drop & hq-3 idle_desk) & Clean 7-3 Sim Events', () => {
  it('keeps Frozen City area music on 5-3 while Lil Hunter awaits drop and switches cleanly to boss3 on drop-in', () => {
    const state = createRunState({ mutant: 'fish', seed: 5301 });
    state.player.godMode = true;
    warpToArea(state, '5-3', 0);

    expect(state.boss?.bossId).toBe('lil_hunter');
    const lilHunter = state.enemies.find((e) => e.id === state.boss!.entityId)!;
    expect(lilHunter.aiState).toBe('await_drop');
    expect(isDelayedIntroBossState(lilHunter.aiState)).toBe(true);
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

    // 1. Spawn events on 5-3 play Frozen City area music (mus/5) + ambience (amb/5) while awaiting drop-in
    engine.consumeEvents(drainEvents(state), state.player.x, state.player.y);
    expect(engine.getStats().currentMusic).toBe('mus/5');
    expect(engine.getStats().currentAmbience).toBe('amb/5');
    expect(seq.isPlayingMusic()).toBe(true);
    expect(seq.getCurrentTheme()).toBe('frozen');
    expect(seq.isPlayingAmbience()).toBe(true);

    // Loop 1 delayed 5-3 routes cleanly to Frozen City B-side (mus/5b)
    expect(resolveMusicRoute({ areaCode: '5-3', biome: 'frozen_city', loop: 1, bossId: null })).toMatchObject({
      musicTrack: 'mus/5b',
      ambienceTrack: 'amb/5',
    });

    // 2. Step simulation until Lil' Hunter drops in -> leaves await_drop and switches cleanly to mus/Boss3
    let guard = 0;
    while (lilHunter.aiState === 'await_drop' && guard < 160) {
      stepSimulation(state, { ...IDLE_INPUT, aimWorldX: state.player.x + 20, aimWorldY: state.player.y });
      if (lilHunter.aiState === 'await_drop') {
        expect(getBossMusicStatus(state)).toEqual({ activeBossId: null, bossDefeated: false });
        drainEvents(state);
      }
      guard += 1;
    }

    expect(lilHunter.aiState).not.toBe('await_drop');
    expect(isDelayedIntroBossState(lilHunter.aiState)).toBe(false);
    expect(getBossMusicStatus(state)).toEqual({ activeBossId: 'lil_hunter', bossDefeated: false });

    engine.consumeEvents(drainEvents(state), state.player.x, state.player.y);
    expect(engine.getStats().currentMusic).toBe('mus/Boss3');
    expect(engine.getStats().currentAmbience).toBe('amb/5');
    expect(seq.getCurrentTheme()).toBe('boss3');

    engine.dispose();
  });

  it('keeps IDPD HQ area music on hq-3 while Captain sits at desk and switches cleanly to boss8 on provocation', () => {
    const state = createRunState({ mutant: 'fish', seed: 8301 });
    state.player.godMode = true;
    warpToArea(state, 'hq-3', 1);

    expect(state.boss?.bossId).toBe('captain');
    const captain = state.enemies.find((e) => e.id === state.boss!.entityId)!;
    expect(captain.aiState).toBe('idle_desk');
    expect(isDelayedIntroBossState(captain.aiState)).toBe(true);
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

    // 1. Spawn events on hq-3 play HQ area music (mus/106) + ambience (amb/106) while Captain is unprovoked
    engine.consumeEvents(drainEvents(state), state.player.x, state.player.y);
    expect(engine.getStats().currentMusic).toBe('mus/106');
    expect(engine.getStats().currentAmbience).toBe('amb/106');
    expect(seq.isPlayingMusic()).toBe(true);
    expect(seq.getCurrentTheme()).toBe('palace');
    expect(seq.isPlayingAmbience()).toBe(true);

    // Rogue on hq-3 while Captain sits at desk routes cleanly to mus/106b
    expect(
      resolveMusicRoute({ areaCode: 'hq-3', biome: 'hq', loop: 1, mutant: 'rogue', bossId: null }),
    ).toMatchObject({
      musicTrack: 'mus/106b',
      ambienceTrack: 'amb/106',
    });

    // 2. Provoke Captain by damaging Captain's desk -> wakes and switches cleanly to mus/Boss8 (boss5)
    const desk = state.props.find((p) => p.kind === 'captain_desk');
    expect(desk).toBeDefined();
    const rng = SeededRng.fromState(state.rngState);
    damageProp(state, desk!, 10, rng);
    state.rngState = rng.getState();

    stepSimulation(state, { ...IDLE_INPUT, aimWorldX: captain.x, aimWorldY: captain.y });
    expect(captain.aiState).not.toBe('idle_desk');
    expect(isDelayedIntroBossState(captain.aiState)).toBe(false);
    expect(getBossMusicStatus(state)).toEqual({ activeBossId: 'captain', bossDefeated: false });

    engine.consumeEvents(drainEvents(state), state.player.x, state.player.y);
    expect(engine.getStats().currentMusic).toBe('mus/Boss8');
    expect(engine.getStats().currentAmbience).toBe('amb/106');
    expect(seq.getCurrentTheme()).toBe('boss5');
    expect(resolveSynthMusicTheme('mus/Boss8')).toBe('boss5');

    engine.dispose();
  });

  it('hands off 5-3 (await_drop -> active) and hq-3 (idle_desk -> active, Fish & Rogue) inside GameApp with zero duplicate playMusic calls', async () => {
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
          startRun: (m?: 'fish' | 'rogue', seed?: number, crown?: 'none') => void;
          warpArea: (area: '5-3' | 'hq-3', loop?: number) => void;
        };
      };
      await app.init();
      const bridge = internal.createDebugBridge();
      bridge.startRun('fish', 5302, 'none');

      const playMusicSpy = vi.spyOn(internal.audio, 'playMusic');

      // 5-3: starts Frozen City area music immediately while Lil' Hunter is in await_drop
      bridge.warpArea('5-3', 0);
      expect(playMusicSpy).toHaveBeenCalledTimes(1);
      expect(internal.audio.getStats().currentMusic).toBe('mus/5');
      expect(internal.audio.getStats().currentAmbience).toBe('amb/5');

      const st53 = internal.simState!;
      st53.player.godMode = true;
      const lilHunter = st53.enemies.find((e) => e.id === st53.boss!.entityId)!;
      expect(lilHunter.aiState).toBe('await_drop');

      // Stepping while still in await_drop keeps area music with zero extra playMusic calls
      playMusicSpy.mockClear();
      internal.runSingleSimTick({ ...IDLE_INPUT, aimWorldX: st53.player.x + 20, aimWorldY: st53.player.y });
      expect(lilHunter.aiState).toBe('await_drop');
      expect(playMusicSpy).toHaveBeenCalledTimes(0);
      expect(internal.audio.getStats().currentMusic).toBe('mus/5');

      // Advance until drop-in triggers -> single clean handoff to mus/Boss3
      let guard = 0;
      while (lilHunter.aiState === 'await_drop' && guard < 160) {
        internal.runSingleSimTick({ ...IDLE_INPUT, aimWorldX: st53.player.x + 20, aimWorldY: st53.player.y });
        guard += 1;
      }
      expect(lilHunter.aiState).not.toBe('await_drop');
      expect(playMusicSpy).toHaveBeenCalledTimes(1);
      expect(internal.audio.getStats().currentMusic).toBe('mus/Boss3');
      expect(internal.audio.getStats().currentAmbience).toBe('amb/5');

      // hq-3 (Fish): starts IDPD HQ area music (mus/106) while Captain sits at desk
      playMusicSpy.mockClear();
      bridge.warpArea('hq-3', 1);
      expect(playMusicSpy).toHaveBeenCalledTimes(1);
      expect(internal.audio.getStats().currentMusic).toBe('mus/106');
      expect(internal.audio.getStats().currentAmbience).toBe('amb/106');

      const stHq = internal.simState!;
      stHq.player.godMode = true;
      const captain = stHq.enemies.find((e) => e.id === stHq.boss!.entityId)!;
      expect(captain.aiState).toBe('idle_desk');

      playMusicSpy.mockClear();
      internal.runSingleSimTick({ ...IDLE_INPUT, aimWorldX: captain.x, aimWorldY: captain.y });
      expect(captain.aiState).toBe('idle_desk');
      expect(playMusicSpy).toHaveBeenCalledTimes(0);
      expect(internal.audio.getStats().currentMusic).toBe('mus/106');

      const desk = stHq.props.find((p) => p.kind === 'captain_desk')!;
      const rng = SeededRng.fromState(stHq.rngState);
      damageProp(stHq, desk, 10, rng);
      stHq.rngState = rng.getState();
      internal.runSingleSimTick({ ...IDLE_INPUT, aimWorldX: captain.x, aimWorldY: captain.y });
      expect(captain.aiState).not.toBe('idle_desk');
      expect(playMusicSpy).toHaveBeenCalledTimes(1);
      expect(internal.audio.getStats().currentMusic).toBe('mus/Boss8');
      expect(internal.audio.getStats().currentAmbience).toBe('amb/106');

      // hq-3 (Rogue): starts Rogue HQ B-track (mus/106b) while Captain sits at desk, then mus/Boss8 on wake
      bridge.startRun('rogue', 8302, 'none');
      playMusicSpy.mockClear();
      bridge.warpArea('hq-3', 1);
      expect(playMusicSpy).toHaveBeenCalledTimes(1);
      expect(internal.audio.getStats().currentMusic).toBe('mus/106b');
      expect(internal.audio.getStats().currentAmbience).toBe('amb/106');

      const stRogueHq = internal.simState!;
      stRogueHq.player.godMode = true;
      const rogueCaptain = stRogueHq.enemies.find((e) => e.id === stRogueHq.boss!.entityId)!;
      const rogueDesk = stRogueHq.props.find((p) => p.kind === 'captain_desk')!;
      const rngRogue = SeededRng.fromState(stRogueHq.rngState);
      damageProp(stRogueHq, rogueDesk, 10, rngRogue);
      stRogueHq.rngState = rngRogue.getState();
      playMusicSpy.mockClear();
      internal.runSingleSimTick({ ...IDLE_INPUT, aimWorldX: rogueCaptain.x, aimWorldY: rogueCaptain.y });
      expect(rogueCaptain.aiState).not.toBe('idle_desk');
      expect(playMusicSpy).toHaveBeenCalledTimes(1);
      expect(internal.audio.getStats().currentMusic).toBe('mus/Boss8');
      expect(internal.audio.getStats().currentAmbience).toBe('amb/106');

      app.destroy();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('emits Palace area music (mus/7 on Loop 0, mus/7b on Loop 1) and never emits stale mus/Boss4Silence on 7-3 loadAreaIntoState', () => {
    const stateL0 = createRunState({ mutant: 'fish', seed: 7301 });
    stateL0.events = [];
    loadAreaIntoState(stateL0, '7-3', 0);

    expect(stateL0.events.some((e) => e.type === 'music' && e.track === 'mus/Boss4Silence')).toBe(false);
    expect(stateL0.events.some((e) => e.type === 'music' && e.track === 'mus/Boss4A')).toBe(false);
    const musicL0 = stateL0.events.find((e) => e.type === 'music');
    expect(musicL0).toEqual({
      type: 'music',
      track: 'mus/7',
      ambience: 'amb/7',
      boss: false,
    });

    const stateL1 = createRunState({ mutant: 'fish', seed: 7302 });
    stateL1.events = [];
    loadAreaIntoState(stateL1, '7-3', 1);

    expect(stateL1.events.some((e) => e.type === 'music' && e.track === 'mus/Boss4Silence')).toBe(false);
    expect(stateL1.events.some((e) => e.type === 'music' && e.track === 'mus/Boss4A')).toBe(false);
    expect(stateL1.events.some((e) => e.type === 'music' && e.track === 'mus/Boss4B')).toBe(false);
    const musicL1 = stateL1.events.find((e) => e.type === 'music');
    expect(musicL1).toEqual({
      type: 'music',
      track: 'mus/7b',
      ambience: 'amb/7',
      boss: false,
    });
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

describe('Backlog #17: Delayed-Intro Boss HUD Splash Guard Alignment', () => {
  it('suppresses Boss Intro splash across sleep (3-3/7-3), await_drop (5-3), and idle_desk (hq-3) even if introTicks > 0, then shows on wake', () => {
    const cases = [
      { area: '3-3' as const, loop: 0, delayedState: 'sleep', awakeState: 'active', seed: 17001 },
      { area: '7-3' as const, loop: 0, delayedState: 'sleep', awakeState: 'orb_volley', seed: 17002 },
      { area: '5-3' as const, loop: 0, delayedState: 'await_drop', awakeState: 'arrive_slam', seed: 17003 },
      { area: 'hq-3' as const, loop: 1, delayedState: 'idle_desk', awakeState: 'dash_start', seed: 17004 },
    ];

    const bundle = createFallbackBundle();
    const hud = new HudRenderer(bundle);
    const camera = new CameraController();
    const renderSettings = {
      widescreen: true,
      targetFps: DEFAULT_TARGET_FPS,
      classic30Fps: false,
      screenShakeScale: 1,
      crosshairStyle: 0,
      showFps: false,
      pixelSnap: true,
    };

    for (const tc of cases) {
      const state = createRunState({ mutant: 'fish', seed: tc.seed });
      warpToArea(state, tc.area, tc.loop);
      expect(state.boss).not.toBeNull();
      const bossEntity = state.enemies.find((e) => e.id === state.boss!.entityId);
      expect(bossEntity).toBeDefined();
      expect(bossEntity!.aiState).toBe(tc.delayedState);
      expect(isDelayedIntroBossState(bossEntity!.aiState)).toBe(true);

      // Even when introTicks is forced > 0 during a delayed pre-wake state, HUD MUST suppress the splash
      state.boss!.introTicks = 45;
      expect(isBossIntroSplashActive(state)).toBe(false);

      // Spy on full-screen dark splash fill (#09060e / #09060d): must NOT trigger while delayed
      const fillRects: Array<{ fill: string; w: number; h: number }> = [];
      const canvas = makeFakeCanvas();
      const ctx = canvas.getContext('2d')!;
      const origFillRect = ctx.fillRect;
      ctx.fillRect = (_x: number, _y: number, w: number, h: number) => {
        fillRects.push({ fill: String(ctx.fillStyle), w, h });
        origFillRect.call(ctx, _x, _y, w, h);
      };

      hud.render(ctx, {
        state,
        camera,
        renderSettings,
        fps: 60,
        width: LOGICAL_WIDTH_16_9,
        height: LOGICAL_HEIGHT,
      });
      const drewDelayedSplash = fillRects.some(
        (r) => (r.fill === '#09060e' || r.fill === '#09060d') && r.w === LOGICAL_WIDTH_16_9 && r.h === LOGICAL_HEIGHT,
      );
      expect(drewDelayedSplash).toBe(false);

      // Once awakened into active combat state, Boss Intro splash activates cleanly
      bossEntity!.aiState = tc.awakeState;
      expect(isDelayedIntroBossState(bossEntity!.aiState)).toBe(false);
      expect(isBossIntroSplashActive(state)).toBe(true);

      fillRects.length = 0;
      hud.render(ctx, {
        state,
        camera,
        renderSettings,
        fps: 60,
        width: LOGICAL_WIDTH_16_9,
        height: LOGICAL_HEIGHT,
      });
      const drewAwakeSplash = fillRects.some(
        (r) => (r.fill === '#09060e' || r.fill === '#09060d') && r.w === LOGICAL_WIDTH_16_9 && r.h === LOGICAL_HEIGHT,
      );
      expect(drewAwakeSplash).toBe(true);
    }
  });
});
