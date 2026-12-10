/**
 * 100% Original Procedural Wasteland Music & Ambience Sequencer.
 *
 * Plays the compositions in `music-themes.ts` with the rendered instruments in `music-instruments.ts`
 * through a lookahead scheduler and one shared "tape machine" master bus: separate tone and drum
 * busses, dusty slapback echo, a short canyon-room reverb, glue compression, and a presence dip that
 * leaves the 2-4 kHz band free for gunfire.
 *
 * Steam custom `.ogg` music bypasses SynthMusicSequencer completely in AudioEngine, preserving 100%
 * custom pack precedence. ZERO copyrighted melodies. 100% safe no-op in headless Node environments.
 */

import type { Voice } from './music-instruments';
import { getMusicTheme, type CompiledTheme, type MusicEvent } from './music-themes';

export type SynthMusicThemeId =
  | 'campfire'
  | 'desert'
  | 'sewers'
  | 'scrapyard'
  | 'caves'
  | 'frozen'
  | 'labs'
  | 'palace'
  | 'boss1'
  | 'boss2'
  | 'boss3'
  | 'boss4'
  | 'boss5'
  | 'boss_dead'
  | 'game_over';

export type SynthAmbienceKind =
  | 'campfire'
  | 'desert'
  | 'subterranean'
  | 'scrapyard'
  | 'caves'
  | 'frozen'
  | 'labs'
  | 'palace';

interface WarmMasterChain {
  toneIn: GainNode;
  drumIn: GainNode;
  spaceIn: GainNode;
  slapIn: GainNode;
  allNodes: AudioNode[];
}

interface NoiseBank {
  white: AudioBuffer;
  pink: AudioBuffer;
  brown: AudioBuffer;
}

const MASTER_MUSIC_GAIN = 0.6;
/** Guitars, bass and keys roll off here like a speaker cab; drums stay brighter on their own bus. */
const MASTER_LOWPASS_HZ = 5200;
const DRUM_LOWPASS_HZ = 9000;
/** Rendered instrument cache budget (float32 samples, ~24 MB). */
const MAX_CACHED_SAMPLES = 6_000_000;
/** Background pre-render pacing: one instrument voice per slice so gameplay never hitches. */
const PREWARM_SLICE_MS = 32;

const noiseBankCache = new WeakMap<AudioContext, NoiseBank>();
const roomIrCache = new WeakMap<AudioContext, AudioBuffer>();
const voiceBufferCache = new WeakMap<AudioContext, { map: Map<string, AudioBuffer>; samples: number }>();

/** Renders (once) and caches a voice, evicting least-recently-used instruments past the budget. */
function getVoiceBuffer(ctx: AudioContext, voice: Voice): AudioBuffer {
  let cache = voiceBufferCache.get(ctx);
  if (!cache) {
    cache = { map: new Map(), samples: 0 };
    voiceBufferCache.set(ctx, cache);
  }
  let buffer = cache.map.get(voice.key);
  if (buffer) {
    cache.map.delete(voice.key);
  } else {
    const data = voice.render();
    buffer = ctx.createBuffer(1, data.length, voice.sr);
    buffer.getChannelData(0).set(data);
    cache.samples += data.length;
    for (const [key, old] of cache.map) {
      if (cache.samples <= MAX_CACHED_SAMPLES) break;
      cache.map.delete(key);
      cache.samples -= old.length;
    }
  }
  cache.map.set(voice.key, buffer);
  return buffer;
}

/**
 * Deterministic fast PRNG for reproducible warm noise tables, reverb impulses,
 * and Karplus-Strong pick bursts without Math.random aliasing spikes.
 */
function createSeededNoiseRng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return (s / 0x100000000) * 2 - 1;
  };
}

function getNoiseBank(ctx: AudioContext): NoiseBank {
  let bank = noiseBankCache.get(ctx);
  if (bank) return bank;

  const sampleRate = ctx.sampleRate || 44100;
  const length = sampleRate * 2;
  const rand = createSeededNoiseRng(0x7a31d9c5);

  const white = ctx.createBuffer(1, length, sampleRate);
  const wData = white.getChannelData(0);
  for (let i = 0; i < length; i++) {
    wData[i] = rand();
  }

  // Pink noise (Paul Kellet's 7-stage filter)
  const pink = ctx.createBuffer(1, length, sampleRate);
  const pData = pink.getChannelData(0);
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  for (let i = 0; i < length; i++) {
    const w = rand();
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.96900 * b2 + w * 0.1538520;
    b3 = 0.86650 * b3 + w * 0.3104856;
    b4 = 0.55000 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.0168980;
    const val = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
    b6 = w * 0.115926;
    pData[i] = Math.max(-1, Math.min(1, val));
  }

  // Warm brown noise (leaky integrator)
  const brown = ctx.createBuffer(1, length, sampleRate);
  const brData = brown.getChannelData(0);
  let last = 0;
  for (let i = 0; i < length; i++) {
    const w = rand();
    last = (last + 0.02 * w) / 1.02;
    brData[i] = Math.max(-1, Math.min(1, last * 3.1));
  }

  bank = { white, pink, brown };
  noiseBankCache.set(ctx, bank);
  return bank;
}

/**
 * Generates a short warm stereo algorithmic canyon/wooden-room impulse response
 * with soft early reflections and progressively darkened decay tail (~1.05 s).
 */
function getRoomImpulseResponse(ctx: AudioContext): AudioBuffer {
  let ir = roomIrCache.get(ctx);
  if (ir) return ir;

  const sr = ctx.sampleRate || 44100;
  const durSec = 1.05;
  const len = Math.max(1, Math.floor(sr * durSec));
  ir = ctx.createBuffer(2, len, sr);
  const preDelay = Math.floor(sr * 0.014);
  const earlyTaps: ReadonlyArray<readonly [number, number, number]> = [
    [0.019, 0.42, 0.28],
    [0.031, 0.25, 0.38],
    [0.047, 0.30, 0.22],
    [0.068, 0.19, 0.26],
    [0.093, 0.16, 0.14],
  ];

  for (let ch = 0; ch < 2; ch++) {
    const out = ir.getChannelData(ch);
    const rand = createSeededNoiseRng(ch === 0 ? 0x2c1b3c6d : 0x517cc1b7);
    let lp = 0;
    let lp2 = 0;
    for (let i = preDelay; i < len; i++) {
      const t = (i - preDelay) / Math.max(1, len - preDelay);
      // Smooth envelope bloom + natural exponential decay
      const fadeIn = Math.min(1, (i - preDelay) / (sr * 0.018));
      const env = fadeIn * Math.pow(1 - t, 2.75);
      // Progressively darken reflection tail for dusty warmth
      const coeff = 0.26 * (1 - t * 0.72) + 0.05;
      lp += coeff * (rand() - lp);
      lp2 += coeff * (lp - lp2);
      out[i] = lp2 * env * 0.58;
    }
    for (const [sec, gL, gR] of earlyTaps) {
      const idx = Math.floor(sec * sr);
      if (idx >= 1 && idx < len - 1) {
        const g = (ch === 0 ? gL : gR) * 0.34;
        out[idx - 1]! += g * 0.25;
        out[idx]! += g * 0.5;
        out[idx + 1]! += g * 0.25;
      }
    }
  }

  roomIrCache.set(ctx, ir);
  return ir;
}

/** Shared music master: tone/drum busses → echo + room → warmth EQ → presence dip → glue compressor. */
function buildWarmMasterChain(ctx: AudioContext, dest: AudioNode): WarmMasterChain {
  const now = ctx.currentTime;
  const allNodes: AudioNode[] = [];

  const toneIn = ctx.createGain();
  const drumIn = ctx.createGain();
  const spaceIn = ctx.createGain();
  const slapIn = ctx.createGain();
  allNodes.push(toneIn, drumIn, spaceIn, slapIn);

  const sumBus = ctx.createGain();
  toneIn.gain.setValueAtTime(0.72, now);
  drumIn.gain.setValueAtTime(0.78, now);
  spaceIn.gain.setValueAtTime(0.6, now);
  slapIn.gain.setValueAtTime(0.4, now);

  const toneLp = ctx.createBiquadFilter();
  toneLp.type = 'lowpass';
  toneLp.frequency.setValueAtTime(MASTER_LOWPASS_HZ, now);
  toneLp.Q.setValueAtTime(0.65, now);
  const drumLp = ctx.createBiquadFilter();
  drumLp.type = 'lowpass';
  drumLp.frequency.setValueAtTime(DRUM_LOWPASS_HZ, now);
  drumLp.Q.setValueAtTime(0.6, now);
  toneIn.connect(toneLp);
  toneLp.connect(sumBus);
  drumIn.connect(drumLp);
  drumLp.connect(sumBus);
  allNodes.push(sumBus, toneLp, drumLp);

  // Warm damped slapback tape echo (~168 ms)
  if (typeof ctx.createDelay === 'function') {
    const delay = ctx.createDelay(0.6);
    delay.delayTime.setValueAtTime(0.168, now);
    const fb = ctx.createGain();
    fb.gain.setValueAtTime(0.24, now);
    const slapLp = ctx.createBiquadFilter();
    slapLp.type = 'lowpass';
    slapLp.frequency.setValueAtTime(2100, now);
    slapLp.Q.setValueAtTime(0.6, now);
    const slapHp = ctx.createBiquadFilter();
    slapHp.type = 'highpass';
    slapHp.frequency.setValueAtTime(260, now);

    slapIn.connect(delay);
    delay.connect(slapLp);
    slapLp.connect(slapHp);
    slapHp.connect(sumBus);
    slapHp.connect(fb);
    fb.connect(delay);
    allNodes.push(delay, fb, slapLp, slapHp);
  } else {
    slapIn.connect(sumBus);
  }

  // Short warm canyon/room reverb via procedural stereo impulse response
  if (typeof ctx.createConvolver === 'function') {
    const conv = ctx.createConvolver();
    conv.buffer = getRoomImpulseResponse(ctx);
    const revHp = ctx.createBiquadFilter();
    revHp.type = 'highpass';
    revHp.frequency.setValueAtTime(220, now);
    const revLp = ctx.createBiquadFilter();
    revLp.type = 'lowpass';
    revLp.frequency.setValueAtTime(3200, now);

    spaceIn.connect(conv);
    conv.connect(revHp);
    revHp.connect(revLp);
    revLp.connect(sumBus);
    allNodes.push(conv, revHp, revLp);
  } else if (typeof ctx.createDelay === 'function') {
    const fallbackDelay = ctx.createDelay(0.5);
    fallbackDelay.delayTime.setValueAtTime(0.115, now);
    const fallbackFb = ctx.createGain();
    fallbackFb.gain.setValueAtTime(0.18, now);
    spaceIn.connect(fallbackDelay);
    fallbackDelay.connect(sumBus);
    fallbackDelay.connect(fallbackFb);
    fallbackFb.connect(fallbackDelay);
    allNodes.push(fallbackDelay, fallbackFb);
  } else {
    spaceIn.connect(sumBus);
  }

  const hp = ctx.createBiquadFilter();
  hp.type = 'highpass';
  hp.frequency.setValueAtTime(42, now);
  hp.Q.setValueAtTime(0.7, now);

  const lowShelf = ctx.createBiquadFilter();
  lowShelf.type = 'lowshelf';
  lowShelf.frequency.setValueAtTime(110, now);
  lowShelf.gain.setValueAtTime(-3, now);

  const midDip = ctx.createBiquadFilter();
  midDip.type = 'peaking';
  midDip.frequency.setValueAtTime(2700, now);
  midDip.Q.setValueAtTime(1.1, now);
  midDip.gain.setValueAtTime(-2.5, now);

  sumBus.connect(hp);
  hp.connect(lowShelf);
  lowShelf.connect(midDip);
  allNodes.push(hp, lowShelf, midDip);

  const outGain = ctx.createGain();
  outGain.gain.setValueAtTime(MASTER_MUSIC_GAIN, now);
  allNodes.push(outGain);

  if (typeof ctx.createDynamicsCompressor === 'function') {
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.setValueAtTime(-13, now);
    comp.knee.setValueAtTime(12, now);
    comp.ratio.setValueAtTime(2.6, now);
    comp.attack.setValueAtTime(0.02, now);
    comp.release.setValueAtTime(0.18, now);
    midDip.connect(comp);
    comp.connect(outGain);
    allNodes.push(comp);
  } else {
    midDip.connect(outGain);
  }

  outGain.connect(dest);
  return { toneIn, drumIn, spaceIn, slapIn, allNodes };
}

/**
 * Resolves a music track key (e.g. 'mus/1', 'musThemeA', 'mus/Boss3') to an original synth theme.
 */
export function resolveSynthMusicTheme(trackKey: string): SynthMusicThemeId {
  const norm = trackKey
    .toLowerCase()
    .replace(/^mus[/_-]?/, '')
    .replace(/\.ogg$/, '')
    .trim();

  if (norm.includes('gameover') || norm === 'dead') return 'game_over';
  if (norm.includes('bossdead') || norm.includes('silence')) return 'boss_dead';
  if (norm.startsWith('boss4b') || norm.startsWith('boss5') || norm.startsWith('boss8')) return 'boss5';
  if (norm.startsWith('boss4') || norm.startsWith('boss7')) return 'boss4';
  if (norm.startsWith('boss3') || norm.startsWith('boss6')) return 'boss3';
  if (norm.startsWith('boss2')) return 'boss2';
  if (norm.startsWith('boss1') || norm.startsWith('boss')) return 'boss1';

  if (norm.includes('theme') || norm.includes('campfire') || norm.includes('credits')) {
    return 'campfire';
  }
  if (norm === '100' || norm === '100b' || norm.includes('vault')) {
    return 'caves';
  }
  if (norm === '1' || norm === '1b' || norm === '101' || norm.includes('desert') || norm.includes('oasis')) {
    return 'desert';
  }
  if (norm === '2' || norm === '2b' || norm === '102' || norm.includes('sewer') || norm.includes('pizza')) {
    return 'sewers';
  }
  if (
    norm === '3' ||
    norm === '3b' ||
    norm === '103' ||
    norm === '107' ||
    norm.includes('scrap') ||
    norm.includes('mansion') ||
    norm.includes('crib') ||
    norm === 'yv'
  ) {
    return 'scrapyard';
  }
  if (norm === '4' || norm === '4b' || norm === '104' || norm.includes('cave')) {
    return 'caves';
  }
  if (norm === '5' || norm === '5b' || norm === '105' || norm.includes('frozen') || norm.includes('jungle')) {
    return 'frozen';
  }
  if (norm === '6' || norm === '6b' || norm.includes('lab')) {
    return 'labs';
  }
  if (norm === '7' || norm === '7b' || norm === '106' || norm === '106b' || norm.includes('palace') || norm === 'hq') {
    return 'palace';
  }

  return 'desert';
}

/**
 * Resolves an ambience key (e.g. 'amb/0', 'amb/5', 'ambSewers') to a procedural ambience profile.
 */
export function resolveSynthAmbienceKind(ambKey: string): SynthAmbienceKind {
  const norm = ambKey
    .toLowerCase()
    .replace(/^amb[/_-]?/, '')
    .replace(/\.ogg$/, '')
    .trim();

  if (norm === '0' || norm === '0b' || norm === '0c' || norm.includes('campfire')) return 'campfire';
  if (norm === '1' || norm === '101' || norm.includes('desert') || norm.includes('oasis')) return 'desert';
  if (norm === '2' || norm === '102' || norm.includes('sewer')) return 'subterranean';
  if (norm === '3' || norm === '103' || norm.includes('scrap') || norm.includes('mansion')) return 'scrapyard';
  if (norm === '4' || norm === '104' || norm.includes('cave')) return 'caves';
  if (norm === '5' || norm === '105' || norm.includes('frozen') || norm.includes('jungle')) return 'frozen';
  if (norm === '6' || norm === '106' || norm.includes('lab') || norm.includes('hq')) return 'labs';
  if (norm === '7' || norm === '100' || norm.includes('palace') || norm.includes('vault')) {
    return 'palace';
  }
  return 'desert';
}

interface TrackFadeGroup {
  tone: GainNode;
  drum: GainNode;
  space: GainNode;
  slap: GainNode;
}

/** Fires one scored note into the mix. Nodes free themselves when the sample ends. */
function playMusicEvent(ctx: AudioContext, group: TrackFadeGroup, ev: MusicEvent, time: number, level: number): void {
  const src = ctx.createBufferSource();
  src.buffer = getVoiceBuffer(ctx, ev.voice);
  const g = ctx.createGain();
  const nodes: AudioNode[] = [g];
  g.gain.setValueAtTime(ev.gain * level, time);
  if (ev.dur !== undefined) {
    g.gain.setTargetAtTime(0, time + ev.dur, 0.028);
  }
  src.connect(g);
  let out: AudioNode = g;
  if (ev.pan !== 0 && typeof ctx.createStereoPanner === 'function') {
    const p = ctx.createStereoPanner();
    p.pan.setValueAtTime(ev.pan, time);
    g.connect(p);
    nodes.push(p);
    out = p;
  }
  out.connect(ev.drum ? group.drum : group.tone);
  for (const [amount, dest] of [
    [ev.space, group.space],
    [ev.slap, group.slap],
  ] as const) {
    if (amount <= 0) continue;
    const send = ctx.createGain();
    send.gain.setValueAtTime(amount, time);
    out.connect(send);
    send.connect(dest);
    nodes.push(send);
  }
  src.onended = () => {
    for (const n of nodes) disconnectSafely(n);
  };
  src.start(time);
  if (ev.dur !== undefined) src.stop(time + ev.dur + 0.22);
}

interface AmbienceSession {
  bus: GainNode;
  sources: Array<{ stop?: (when?: number) => void; disconnect: () => void }>;
  intervalId: ReturnType<typeof setInterval> | null;
}

function disconnectSafely(node: AudioNode): void {
  try {
    node.disconnect();
  } catch {
    // ignore
  }
}

export class SynthMusicSequencer {
  private readonly ctx: AudioContext | null;
  private readonly musicDest: AudioNode | null;
  private readonly ambienceDest: AudioNode | null;

  private disposed = false;
  private suspended = false;

  // Persistent warm master processing bus (shared across seamless track crossfades)
  private masterChain: WarmMasterChain | null = null;

  // Music state
  private currentMusicKey: string | null = null;
  private currentThemeId: SynthMusicThemeId | null = null;
  private activeTrackGroup: TrackFadeGroup | null = null;
  private musicTimer: ReturnType<typeof setInterval> | null = null;
  private nextStepTime = 0;
  private stepIndex = 0;
  private loopPass = 0;

  // Ambience state
  private currentAmbienceKey: string | null = null;
  private ambienceSession: AmbienceSession | null = null;
  private pendingTimeouts = new Set<ReturnType<typeof setTimeout>>();

  private readonly lookaheadMs = 25;
  private readonly scheduleAheadSec = 0.12;

  constructor(
    ctx: AudioContext | null,
    musicDest: AudioNode | null,
    ambienceDest: AudioNode | null,
  ) {
    this.ctx = ctx;
    this.musicDest = musicDest;
    this.ambienceDest = ambienceDest;
  }

  private ensureMasterChain(): WarmMasterChain | null {
    if (this.masterChain) return this.masterChain;
    if (!this.ctx || !this.musicDest || this.ctx.state === 'closed') return null;
    this.masterChain = buildWarmMasterChain(this.ctx, this.musicDest);
    return this.masterChain;
  }

  private scheduleCleanup(fn: () => void, delayMs: number): void {
    const id = setTimeout(() => {
      this.pendingTimeouts.delete(id);
      fn();
    }, delayMs);
    this.pendingTimeouts.add(id);
  }

  public getCurrentMusic(): string | null {
    return this.currentMusicKey;
  }

  public getCurrentTheme(): SynthMusicThemeId | null {
    return this.currentThemeId;
  }

  public getCurrentAmbience(): string | null {
    return this.currentAmbienceKey;
  }

  public isPlayingMusic(): boolean {
    return this.musicTimer !== null && !this.disposed;
  }

  public isPlayingAmbience(): boolean {
    return this.ambienceSession !== null && !this.disposed;
  }

  public setSuspended(suspended: boolean): void {
    this.suspended = suspended;
    if (!suspended && this.ctx && this.ctx.state !== 'closed') {
      this.nextStepTime = this.ctx.currentTime + 0.05;
    }
  }

  public isSuspended(): boolean {
    return this.suspended;
  }

  /**
   * Starts playing an original procedural wasteland theme routed through the warm master
   * music bus with click-free crossfade and bar-aligned lookahead scheduling.
   * Safe no-op in headless Node or when AudioContext is absent/closed.
   */
  public playMusic(trackKey: string, fadeSec: number = 0.45): void {
    if (this.disposed) return;

    const themeId = resolveSynthMusicTheme(trackKey);
    if (this.currentMusicKey === trackKey && this.musicTimer !== null) {
      return;
    }
    // Avoid restarting bar 0 abruptly when two track aliases resolve to the same biome theme
    if (this.currentThemeId === themeId && this.musicTimer !== null) {
      this.currentMusicKey = trackKey;
      return;
    }

    this.stopMusic(Math.min(0.35, Math.max(0.06, fadeSec)));

    this.currentMusicKey = trackKey;
    this.currentThemeId = themeId;

    if (!this.ctx || !this.musicDest || this.ctx.state === 'closed') {
      return;
    }

    try {
      const chain = this.ensureMasterChain();
      if (!chain) return;

      const now = this.ctx.currentTime;
      const rampSec = Math.max(0.04, fadeSec);
      const tone = this.ctx.createGain();
      const drum = this.ctx.createGain();
      const space = this.ctx.createGain();
      const slap = this.ctx.createGain();
      for (const g of [tone, drum, space, slap]) {
        g.gain.setValueAtTime(0.0001, now);
        g.gain.linearRampToValueAtTime(1.0, now + rampSec);
      }
      tone.connect(chain.toneIn);
      drum.connect(chain.drumIn);
      space.connect(chain.spaceIn);
      slap.connect(chain.slapIn);

      const group: TrackFadeGroup = { tone, drum, space, slap };
      this.activeTrackGroup = group;
      this.stepIndex = 0;
      this.loopPass = 0;

      const theme = getMusicTheme(themeId);
      const stepDur = 60 / theme.bpm / 4; // 16th-note step duration
      for (const ev of theme.events[0]!) getVoiceBuffer(this.ctx, ev.voice);
      this.prewarm(theme, group);
      this.nextStepTime = this.ctx.currentTime + 0.06;

      const scheduleTick = () => {
        if (this.disposed || !this.ctx || this.activeTrackGroup !== group || this.ctx.state === 'closed') {
          if (this.activeTrackGroup === group) this.stopMusic(0);
          return;
        }
        if (this.suspended || this.ctx.state !== 'running') {
          this.nextStepTime = this.ctx.currentTime + 0.05;
          return;
        }

        const currentTime = this.ctx.currentTime;
        if (this.nextStepTime < currentTime - 0.25) {
          // Resync cleanly without bursting dropped notes
          this.nextStepTime = currentTime + 0.045;
        }

        while (this.nextStepTime < currentTime + this.scheduleAheadSec) {
          const swung = this.nextStepTime + (this.stepIndex % 2 === 1 ? stepDur * theme.swing : 0);
          for (const ev of theme.events[this.stepIndex]!) {
            if (ev.pass !== undefined && ev.pass !== this.loopPass % 2) continue;
            try {
              // No two passes land identically: a player breathes around the beat.
              const t = swung + ev.offset + Math.random() * 0.003;
              playMusicEvent(this.ctx, group, ev, t, theme.trim * (0.96 + Math.random() * 0.08));
            } catch {
              // Keep scheduler resilient
            }
          }
          if (++this.stepIndex >= theme.steps) {
            this.stepIndex = 0;
            this.loopPass++;
          }
          this.nextStepTime += stepDur;
        }
      };

      scheduleTick();
      this.musicTimer = setInterval(scheduleTick, this.lookaheadMs);
    } catch {
      this.stopMusic(0);
    }
  }

  /** Renders the rest of the theme's instruments in small background slices, in order of first use. */
  private prewarm(theme: CompiledTheme, group: TrackFadeGroup): void {
    let i = 0;
    const slice = () => {
      const voice = theme.voices[i++];
      if (!voice || !this.ctx || this.activeTrackGroup !== group || this.ctx.state === 'closed') return;
      getVoiceBuffer(this.ctx, voice);
      this.scheduleCleanup(slice, PREWARM_SLICE_MS);
    };
    this.scheduleCleanup(slice, PREWARM_SLICE_MS);
  }

  /**
   * Stops procedural music playback with a smooth click-free fade-out.
   */
  public stopMusic(fadeSec: number = 0.28): void {
    if (this.musicTimer !== null) {
      clearInterval(this.musicTimer);
      this.musicTimer = null;
    }

    const oldGroup = this.activeTrackGroup;
    this.activeTrackGroup = null;
    this.currentMusicKey = null;
    this.currentThemeId = null;

    if (!oldGroup) return;
    const nodes = [oldGroup.tone, oldGroup.drum, oldGroup.space, oldGroup.slap];

    if (this.ctx && this.ctx.state !== 'closed' && fadeSec > 0.01) {
      try {
        const now = this.ctx.currentTime;
        for (const g of nodes) {
          g.gain.cancelScheduledValues(now);
          g.gain.setValueAtTime(Math.max(0.0001, g.gain.value), now);
          g.gain.linearRampToValueAtTime(0.0001, now + fadeSec);
        }
        this.scheduleCleanup(() => {
          for (const g of nodes) disconnectSafely(g);
        }, Math.ceil((fadeSec + 0.08) * 1000));
        return;
      } catch {
        // Fall through to immediate disconnect
      }
    }

    for (const g of nodes) disconnectSafely(g);
  }

  /**
   * Alias for playAmbience() for ergonomic API parity.
   */
  public startAmbience(ambKey: string, fadeSec: number = 0.6): void {
    this.playAmbience(ambKey, fadeSec);
  }

  /**
   * Starts procedural environmental ambience routed into ambienceDuckingGain.
   * Safe no-op in headless Node or when AudioContext is absent/closed.
   */
  public playAmbience(ambKey: string, fadeSec: number = 0.6): void {
    if (this.disposed) return;

    if (this.currentAmbienceKey === ambKey && this.ambienceSession !== null) {
      return;
    }

    this.stopAmbience(Math.min(0.35, Math.max(0.06, fadeSec)));
    this.currentAmbienceKey = ambKey;

    if (!this.ctx || !this.ambienceDest || this.ctx.state === 'closed') {
      return;
    }

    try {
      const ctx = this.ctx;
      const now = ctx.currentTime;
      const kind = resolveSynthAmbienceKind(ambKey);
      const bank = getNoiseBank(ctx);

      const bus = ctx.createGain();
      bus.gain.setValueAtTime(0.0001, now);
      bus.gain.linearRampToValueAtTime(0.38, now + Math.max(0.06, fadeSec));
      bus.connect(this.ambienceDest);

      const sources: Array<{ stop?: (when?: number) => void; disconnect: () => void }> = [bus];
      let intervalId: ReturnType<typeof setInterval> | null = null;

      if (kind === 'campfire') {
        // Cozy low ember hearth rumble + gentle soft wood crackles
        const noise = ctx.createBufferSource();
        noise.buffer = bank.brown;
        noise.loop = true;

        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.setValueAtTime(210, now);

        const rumbleGain = ctx.createGain();
        rumbleGain.gain.setValueAtTime(0.46, now);

        noise.connect(lp);
        lp.connect(rumbleGain);
        rumbleGain.connect(bus);
        noise.start(now);
        sources.push(noise, lp, rumbleGain);

        // Desert night wind: two slow, out-of-phase gusts so it never audibly cycles.
        const wind = ctx.createBufferSource();
        wind.buffer = bank.pink;
        wind.loop = true;
        const windBp = ctx.createBiquadFilter();
        windBp.type = 'bandpass';
        windBp.frequency.setValueAtTime(420, now);
        windBp.Q.setValueAtTime(1.6, now);
        const windGain = ctx.createGain();
        windGain.gain.setValueAtTime(0.3, now);
        wind.connect(windBp);
        windBp.connect(windGain);
        windGain.connect(bus);
        for (const [hz, depth, param] of [
          [0.07, 150, windBp.frequency],
          [0.11, 0.16, windGain.gain],
        ] as const) {
          const lfo = ctx.createOscillator();
          const amt = ctx.createGain();
          lfo.frequency.setValueAtTime(hz, now);
          amt.gain.setValueAtTime(depth, now);
          lfo.connect(amt);
          amt.connect(param);
          lfo.start(now);
          sources.push(lfo, amt);
        }
        wind.start(now);
        sources.push(wind, windBp, windGain);

        intervalId = setInterval(() => {
          if (this.disposed || this.suspended || ctx.state !== 'running') return;
          if (Math.random() > 0.52) return;
          try {
            const t = ctx.currentTime + Math.random() * 0.08;
            const crackle = ctx.createBufferSource();
            crackle.buffer = bank.pink;
            const bp = ctx.createBiquadFilter();
            bp.type = 'bandpass';
            bp.frequency.setValueAtTime(1400 + Math.random() * 2400, t);
            bp.Q.setValueAtTime(2.8, t);
            const g = ctx.createGain();
            const dur = 0.014 + Math.random() * 0.026;
            const peak = 0.09 + Math.random() * 0.14;
            g.gain.setValueAtTime(0.0001, t);
            g.gain.linearRampToValueAtTime(peak, t + 0.002);
            g.gain.exponentialRampToValueAtTime(0.0006, t + dur);
            crackle.connect(bp);
            bp.connect(g);
            g.connect(bus);
            crackle.start(t, Math.random() * 1.2);
            crackle.stop(t + dur + 0.012);
          } catch {
            // ignore
          }
        }, 210);
      } else if (kind === 'desert' || kind === 'scrapyard') {
        const noise = ctx.createBufferSource();
        noise.buffer = kind === 'desert' ? bank.pink : bank.brown;
        noise.loop = true;

        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.setValueAtTime(kind === 'desert' ? 360 : 280, now);
        bp.Q.setValueAtTime(1.3, now);

        const lfo = ctx.createOscillator();
        const lfoGain = ctx.createGain();
        lfo.type = 'sine';
        lfo.frequency.setValueAtTime(0.12, now);
        lfoGain.gain.setValueAtTime(135, now);
        lfo.connect(lfoGain);
        lfoGain.connect(bp.frequency);

        const g = ctx.createGain();
        g.gain.setValueAtTime(0.32, now);

        noise.connect(bp);
        bp.connect(g);
        g.connect(bus);
        noise.start(now);
        lfo.start(now);
        sources.push(noise, bp, lfo, lfoGain, g);
      } else if (kind === 'frozen') {
        // Soft wide wintry wind (gentle resonance so it never whistles harshly)
        const noise = ctx.createBufferSource();
        noise.buffer = bank.pink;
        noise.loop = true;

        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.setValueAtTime(640, now);
        bp.Q.setValueAtTime(2.1, now);

        const lfo = ctx.createOscillator();
        const lfoGain = ctx.createGain();
        lfo.type = 'sine';
        lfo.frequency.setValueAtTime(0.09, now);
        lfoGain.gain.setValueAtTime(210, now);
        lfo.connect(lfoGain);
        lfoGain.connect(bp.frequency);

        const g = ctx.createGain();
        g.gain.setValueAtTime(0.28, now);

        noise.connect(bp);
        bp.connect(g);
        g.connect(bus);
        noise.start(now);
        lfo.start(now);
        sources.push(noise, bp, lfo, lfoGain, g);
      } else {
        const noise = ctx.createBufferSource();
        noise.buffer = bank.brown;
        noise.loop = true;

        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.setValueAtTime(kind === 'palace' ? 190 : 165, now);

        const drone1 = ctx.createOscillator();
        const drone2 = ctx.createOscillator();
        const droneGain = ctx.createGain();
        const baseFreq = kind === 'palace' ? 65.41 : kind === 'caves' ? 49 : 55;
        drone1.type = 'sine';
        drone1.frequency.setValueAtTime(baseFreq, now);
        drone2.type = 'triangle';
        drone2.frequency.setValueAtTime(baseFreq * 1.498, now);
        droneGain.gain.setValueAtTime(0.14, now);

        const droneLp = ctx.createBiquadFilter();
        droneLp.type = 'lowpass';
        droneLp.frequency.setValueAtTime(145, now);

        noise.connect(lp);
        lp.connect(bus);
        drone1.connect(droneLp);
        drone2.connect(droneLp);
        droneLp.connect(droneGain);
        droneGain.connect(bus);

        noise.start(now);
        drone1.start(now);
        drone2.start(now);
        sources.push(noise, lp, drone1, drone2, droneLp, droneGain);

        if (kind === 'subterranean' || kind === 'caves') {
          intervalId = setInterval(() => {
            if (this.disposed || this.suspended || ctx.state !== 'running') return;
            if (Math.random() > 0.32) return;
            try {
              const t = ctx.currentTime + 0.02;
              const osc = ctx.createOscillator();
              const g = ctx.createGain();
              const f0 = 620 + Math.random() * 520;
              osc.type = 'sine';
              osc.frequency.setValueAtTime(f0, t);
              osc.frequency.exponentialRampToValueAtTime(f0 * 1.42, t + 0.085);
              g.gain.setValueAtTime(0.0001, t);
              g.gain.linearRampToValueAtTime(0.065, t + 0.004);
              g.gain.exponentialRampToValueAtTime(0.0006, t + 0.14);
              osc.connect(g);
              g.connect(bus);
              osc.start(t);
              osc.stop(t + 0.16);
            } catch {
              // ignore
            }
          }, 1100);
        }
      }

      this.ambienceSession = { bus, sources, intervalId };
    } catch {
      this.stopAmbience(0);
    }
  }

  /**
   * Stops procedural ambience and cleans up all nodes and timers cleanly.
   */
  public stopAmbience(fadeSec: number = 0.35): void {
    const session = this.ambienceSession;
    this.ambienceSession = null;
    this.currentAmbienceKey = null;

    if (!session) return;
    if (session.intervalId !== null) {
      clearInterval(session.intervalId);
    }

    const cleanupNodes = () => {
      for (const node of session.sources) {
        if (node.stop) {
          try {
            node.stop();
          } catch {
            // ignore
          }
        }
        try {
          node.disconnect();
        } catch {
          // ignore
        }
      }
    };

    if (this.ctx && this.ctx.state !== 'closed' && fadeSec > 0.01) {
      try {
        const now = this.ctx.currentTime;
        session.bus.gain.cancelScheduledValues(now);
        session.bus.gain.setValueAtTime(Math.max(0.0001, session.bus.gain.value), now);
        session.bus.gain.linearRampToValueAtTime(0.0001, now + fadeSec);
        this.scheduleCleanup(cleanupNodes, Math.ceil((fadeSec + 0.06) * 1000));
        return;
      } catch {
        // Fall through to immediate cleanup
      }
    }

    cleanupNodes();
  }

  /**
   * Permanently disposes sequencer timers, warm master bus, and scheduled cleanup handles.
   */
  public dispose(): void {
    this.disposed = true;
    this.stopMusic(0);
    this.stopAmbience(0);
    if (this.masterChain) {
      for (const node of this.masterChain.allNodes) {
        disconnectSafely(node);
      }
      this.masterChain = null;
    }
    for (const id of this.pendingTimeouts) {
      clearTimeout(id);
    }
    this.pendingTimeouts.clear();
  }
}

/**
 * Returns the exported theme timing table metadata for verification & tests.
 */
export function getSynthMusicThemeInfo(themeId: SynthMusicThemeId): {
  bpm: number;
  steps: number;
  bars: number;
  swing: number;
} {
  const { bpm, steps, bars, swing } = getMusicTheme(themeId);
  return { bpm, steps, bars, swing };
}
