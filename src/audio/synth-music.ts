/**
 * 100% Original Procedural Dark-Analog Wasteland Soundtrack & Ambience.
 *
 * Plays the scores in `analog-themes.ts` on the native Web Audio analog instruments in
 * `analog-voices.ts` (Juno pads, Moog bass, Rhodes, TR-808 / CR-78 kits) through a lookahead
 * scheduler and one shared "tape & space" master chain:
 *
 *   keys  â”€â–º stereo chorus â”€â”
 *   bass  â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”´â”€â–º tape wow & flutter â”€â–º warm resonant lowpass (4.4 kHz) â”€â”
 *   drums â”€â–º soft top-end shelf â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”¤
 *   reverb send â”€â–º procedural hall/canyon convolution â”€â–º dark return EQ â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”¤
 *   delay send  â”€â–º stereo ping-pong tape delay (repeats darken every bounce) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”¤
 *                                                                                      â–¼
 *            rumble HP â”€â–º 2.7 kHz presence dip (room for gunfire) â”€â–º glue compressor â”€â–º soft limiter
 *
 * Steam custom `.ogg` music bypasses SynthMusicSequencer completely in AudioEngine, preserving 100%
 * custom pack precedence. ZERO copyrighted melodies. 100% safe no-op in headless Node environments.
 */

import { playAnalogNote, type VoiceBusses } from './analog-voices';
import { getMusicTheme, type CompiledTheme } from './analog-themes';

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

type Ctx = BaseAudioContext;

/** Make-up gain into the soft limiter. Calibrated against offline-rendered RMS / peak. */
export const MASTER_MUSIC_GAIN = 0.8;
/** Warm musical ceiling for every tonal part (keys + bass). Drums keep their own softer shelf. */
export const MUSIC_TONE_LOWPASS_HZ = 4400;
/** Soft limiter output ceiling: the music bus itself can never clip. */
export const MUSIC_LIMIT_CEILING = 0.95;
/** Tape wow (slow pitch drift) and flutter rates / depths, in Hz and seconds of delay modulation. */
export const TAPE_WOW_HZ = 0.33;
const TAPE_WOW_DEPTH_SEC = 0.00045;
const TAPE_FLUTTER_HZ = 5.6;
const TAPE_FLUTTER_DEPTH_SEC = 0.000025;

interface AnalogMasterChain {
  keysIn: GainNode;
  bassIn: GainNode;
  drumIn: GainNode;
  revIn: GainNode;
  dlyIn: GainNode;
  allNodes: AudioNode[];
  setDelay(sec: number, feedback: number, when: number): void;
}

interface NoiseBank {
  white: AudioBuffer;
  pink: AudioBuffer;
  brown: AudioBuffer;
}

const noiseBankCache = new WeakMap<Ctx, NoiseBank>();
const hallIrCache = new WeakMap<Ctx, AudioBuffer>();
const limiterCurveCache = new WeakMap<Ctx, Float32Array<ArrayBuffer>>();

/** Deterministic fast PRNG for reproducible noise tables and reverb impulses. */
function createSeededNoiseRng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return (s / 0x100000000) * 2 - 1;
  };
}

function getNoiseBank(ctx: Ctx): NoiseBank {
  let bank = noiseBankCache.get(ctx);
  if (bank) return bank;

  const sampleRate = ctx.sampleRate || 44100;
  const length = sampleRate * 2;
  const rand = createSeededNoiseRng(0x7a31d9c5);

  const white = ctx.createBuffer(1, length, sampleRate);
  const wData = white.getChannelData(0);
  for (let i = 0; i < length; i++) wData[i] = rand();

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
    b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856;
    b4 = 0.55 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.016898;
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
 * Procedural stereo hall / canyon impulse response (~2.8 s): soft pre-delay, a cluster of early
 * reflections, then a decorrelated tail that darkens as it decays, like air eating the highs.
 */
function getHallImpulseResponse(ctx: Ctx): AudioBuffer {
  let ir = hallIrCache.get(ctx);
  if (ir) return ir;
  const sr = ctx.sampleRate || 44100;
  const len = Math.max(1, Math.floor(sr * 2.8));
  ir = ctx.createBuffer(2, len, sr);
  const preDelay = Math.floor(sr * 0.022);
  const early: ReadonlyArray<readonly [number, number, number]> = [
    [0.027, 0.5, 0.31],
    [0.041, 0.28, 0.46],
    [0.059, 0.34, 0.24],
    [0.083, 0.2, 0.3],
    [0.112, 0.18, 0.14],
    [0.149, 0.1, 0.16],
  ];
  for (let ch = 0; ch < 2; ch++) {
    const out = ir.getChannelData(ch);
    const rand = createSeededNoiseRng(ch === 0 ? 0x2c1b3c6d : 0x517cc1b7);
    let lp = 0;
    let lp2 = 0;
    for (let i = preDelay; i < len; i++) {
      const t = (i - preDelay) / Math.max(1, len - preDelay);
      const fadeIn = Math.min(1, (i - preDelay) / (sr * 0.06));
      const env = fadeIn * Math.exp(-t * 6.2);
      const coeff = 0.42 * (1 - t) + 0.035;
      lp += coeff * (rand() - lp);
      lp2 += coeff * (lp - lp2);
      out[i] = lp2 * env;
    }
    for (const [sec, gL, gR] of early) {
      const idx = Math.floor(sec * sr);
      if (idx >= 1 && idx < len - 1) {
        const g = (ch === 0 ? gL : gR) * 0.12;
        out[idx - 1]! += g * 0.3;
        out[idx]! += g * 0.5;
        out[idx + 1]! += g * 0.3;
      }
    }
  }
  hallIrCache.set(ctx, ir);
  return ir;
}

/**
 * Soft limiter transfer curve. The shaper is fed at 0.5x, so the curve spans +/-2.0 of real input:
 * transparent below 0.7, then rounding smoothly into `MUSIC_LIMIT_CEILING`.
 */
export function buildMusicLimiterCurve(samples = 2049): Float32Array<ArrayBuffer> {
  const curve = new Float32Array(new ArrayBuffer(samples * 4));
  const knee = 0.7;
  const span = MUSIC_LIMIT_CEILING - knee;
  for (let i = 0; i < samples; i++) {
    const u = ((i * 2) / (samples - 1) - 1) * 2;
    const a = Math.abs(u);
    curve[i] = a <= knee ? u : Math.sign(u) * (knee + span * Math.tanh((a - knee) / span));
  }
  return curve;
}

function getLimiterCurve(ctx: Ctx): Float32Array<ArrayBuffer> {
  let c = limiterCurveCache.get(ctx);
  if (!c) {
    c = buildMusicLimiterCurve();
    limiterCurveCache.set(ctx, c);
  }
  return c;
}

/** Builds the persistent tape & space master chain (shared across seamless track crossfades). */
function buildAnalogMasterChain(ctx: Ctx, dest: AudioNode): AnalogMasterChain {
  const now = ctx.currentTime;
  const allNodes: AudioNode[] = [];
  const gain = (v: number): GainNode => {
    const g = ctx.createGain();
    g.gain.setValueAtTime(v, now);
    allNodes.push(g);
    return g;
  };
  const filter = (type: BiquadFilterType, hz: number, q: number, db = 0): BiquadFilterNode => {
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.setValueAtTime(hz, now);
    f.Q.setValueAtTime(q, now);
    if (db !== 0) f.gain.setValueAtTime(db, now);
    allNodes.push(f);
    return f;
  };
  const panner = (pan: number): AudioNode | null => {
    if (typeof ctx.createStereoPanner !== 'function') return null;
    const p = ctx.createStereoPanner();
    p.pan.setValueAtTime(pan, now);
    allNodes.push(p);
    return p;
  };
  const lfo = (hz: number, depth: number, param: AudioParam): void => {
    const o = ctx.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(hz, now);
    const amt = gain(depth);
    o.connect(amt);
    amt.connect(param);
    o.start(now);
    allNodes.push(o);
  };
  const hasDelay = typeof ctx.createDelay === 'function';

  const keysIn = gain(1);
  const bassIn = gain(1);
  const drumIn = gain(0.9);
  const revIn = gain(1);
  const dlyIn = gain(1);
  const sum = gain(1);

  // --- Stereo chorus on keys & pads (two slowly modulated short delays, spread hard L/R) ---
  const tapeBus = gain(1);
  const chorusDry = gain(0.8);
  keysIn.connect(chorusDry);
  chorusDry.connect(tapeBus);
  if (hasDelay) {
    for (const [side, base, hz] of [
      [-1, 0.011, 0.42],
      [1, 0.016, 0.37],
    ] as const) {
      const d = ctx.createDelay(0.05);
      d.delayTime.setValueAtTime(base, now);
      allNodes.push(d);
      lfo(hz, 0.0016, d.delayTime);
      const wet = gain(0.34);
      keysIn.connect(d);
      const p = panner(side * 0.85);
      if (p) {
        d.connect(p);
        p.connect(wet);
      } else {
        d.connect(wet);
      }
      wet.connect(tapeBus);
    }
  }
  bassIn.connect(tapeBus);

  // --- Tape wow & flutter: a tiny modulated delay makes every sustained chord drift like tape ---
  const toneLp = filter('lowpass', MUSIC_TONE_LOWPASS_HZ, 0.8);
  if (hasDelay) {
    const wow = ctx.createDelay(0.05);
    wow.delayTime.setValueAtTime(0.008, now);
    allNodes.push(wow);
    lfo(TAPE_WOW_HZ, TAPE_WOW_DEPTH_SEC, wow.delayTime);
    lfo(TAPE_FLUTTER_HZ, TAPE_FLUTTER_DEPTH_SEC, wow.delayTime);
    tapeBus.connect(wow);
    wow.connect(toneLp);
  } else {
    tapeBus.connect(toneLp);
  }
  toneLp.connect(sum);

  // --- Drums: own bus, gentle top shelf so hats stay crisp but never fizzy ---
  const drumShelf = filter('highshelf', 7000, 0.7, -3);
  const drumLp = filter('lowpass', 11500, 0.6);
  drumIn.connect(drumShelf);
  drumShelf.connect(drumLp);
  drumLp.connect(sum);

  // --- Lush hall / canyon reverb ---
  if (typeof ctx.createConvolver === 'function') {
    const conv = ctx.createConvolver();
    conv.buffer = getHallImpulseResponse(ctx);
    allNodes.push(conv);
    const revHp = filter('highpass', 190, 0.7);
    const revLp = filter('lowpass', 4200, 0.6);
    const revRet = gain(0.85);
    revIn.connect(conv);
    conv.connect(revHp);
    revHp.connect(revLp);
    revLp.connect(revRet);
    revRet.connect(sum);
  } else {
    revIn.connect(sum);
  }

  // --- Stereo ping-pong tape delay: L -> R -> (darker) L ... ---
  let delayL: DelayNode | null = null;
  let delayR: DelayNode | null = null;
  let delayFb: GainNode | null = null;
  if (hasDelay) {
    delayL = ctx.createDelay(2);
    delayR = ctx.createDelay(2);
    delayL.delayTime.setValueAtTime(0.43, now);
    delayR.delayTime.setValueAtTime(0.43, now);
    allNodes.push(delayL, delayR);
    const inHp = filter('highpass', 260, 0.7);
    const inLp = filter('lowpass', 2600, 0.7);
    delayFb = gain(0.35);
    const fbLp = filter('lowpass', 2100, 0.6);
    const ret = gain(0.8);
    dlyIn.connect(inHp);
    inHp.connect(inLp);
    inLp.connect(delayL);
    delayL.connect(delayR);
    delayR.connect(delayFb);
    delayFb.connect(fbLp);
    fbLp.connect(delayL);
    const pL = panner(-0.8);
    const pR = panner(0.8);
    if (pL && pR) {
      delayL.connect(pL);
      delayR.connect(pR);
      pL.connect(ret);
      pR.connect(ret);
    } else {
      delayL.connect(ret);
      delayR.connect(ret);
    }
    ret.connect(sum);
  }

  // --- Mastering: rumble HP, presence dip for gunfire, glue compression, soft limiter ---
  const hp = filter('highpass', 30, 0.7);
  const dip = filter('peaking', 2700, 1.1, -2.5);
  sum.connect(hp);
  hp.connect(dip);
  let post: AudioNode = dip;
  if (typeof ctx.createDynamicsCompressor === 'function') {
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.setValueAtTime(-18, now);
    comp.knee.setValueAtTime(9, now);
    comp.ratio.setValueAtTime(2.3, now);
    comp.attack.setValueAtTime(0.03, now);
    comp.release.setValueAtTime(0.24, now);
    allNodes.push(comp);
    dip.connect(comp);
    post = comp;
  }
  const makeup = gain(MASTER_MUSIC_GAIN);
  post.connect(makeup);
  if (typeof ctx.createWaveShaper === 'function') {
    const limIn = gain(0.5);
    const lim = ctx.createWaveShaper();
    lim.curve = getLimiterCurve(ctx);
    lim.oversample = '2x';
    allNodes.push(lim);
    makeup.connect(limIn);
    limIn.connect(lim);
    lim.connect(dest);
  } else {
    makeup.connect(dest);
  }

  return {
    keysIn,
    bassIn,
    drumIn,
    revIn,
    dlyIn,
    allNodes,
    setDelay(sec: number, feedback: number, when: number): void {
      if (!delayL || !delayR || !delayFb) return;
      const s = Math.max(0.05, Math.min(1.9, sec));
      // Glide rather than jump: a crossfade between tempos sounds like a tape machine re-locking.
      delayL.delayTime.setTargetAtTime(s, when, 0.25);
      delayR.delayTime.setTargetAtTime(s, when, 0.25);
      delayFb.gain.setTargetAtTime(Math.max(0, Math.min(0.62, feedback)), when, 0.2);
    },
  };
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

/** One track's fade group: its own gains into every master-chain input, plus a tape-hiss bed. */
interface TrackFadeGroup {
  keys: GainNode;
  bass: GainNode;
  drum: GainNode;
  rev: GainNode;
  dly: GainNode;
  hiss: AudioBufferSourceNode | null;
  busses: VoiceBusses;
}

function createTrackGroup(ctx: Ctx, chain: AnalogMasterChain, fadeSec: number): TrackFadeGroup {
  const now = ctx.currentTime;
  const mk = (dest: AudioNode): GainNode => {
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(1.0, now + Math.max(0.04, fadeSec));
    g.connect(dest);
    return g;
  };
  const keys = mk(chain.keysIn);
  const bass = mk(chain.bassIn);
  const drum = mk(chain.drumIn);
  const rev = mk(chain.revIn);
  const dly = mk(chain.dlyIn);

  // Barely-there warm tape hiss under the music so silence between phrases still feels analog.
  let hiss: AudioBufferSourceNode | null = null;
  try {
    hiss = ctx.createBufferSource();
    hiss.buffer = getNoiseBank(ctx).pink;
    hiss.loop = true;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(2600, now);
    bp.Q.setValueAtTime(0.45, now);
    const hg = ctx.createGain();
    hg.gain.setValueAtTime(0.006, now);
    hiss.connect(bp);
    bp.connect(hg);
    hg.connect(drum);
    hiss.start(now);
    hiss.onended = () => {
      disconnectSafely(bp);
      disconnectSafely(hg);
    };
  } catch {
    hiss = null;
  }

  return { keys, bass, drum, rev, dly, hiss, busses: { keys, bass, drums: drum, reverb: rev, delay: dly } };
}

function fadeOutTrackGroup(ctx: Ctx, group: TrackFadeGroup, fadeSec: number, defer: (fn: () => void, ms: number) => void): void {
  const nodes = [group.keys, group.bass, group.drum, group.rev, group.dly];
  const release = () => {
    for (const g of nodes) disconnectSafely(g);
    if (group.hiss) {
      try {
        group.hiss.stop();
      } catch {
        // ignore
      }
      disconnectSafely(group.hiss);
    }
  };
  if (ctx.state !== 'closed' && fadeSec > 0.01) {
    try {
      const now = ctx.currentTime;
      for (const g of nodes) {
        g.gain.cancelScheduledValues(now);
        g.gain.setValueAtTime(Math.max(0.0001, g.gain.value), now);
        g.gain.linearRampToValueAtTime(0.0001, now + fadeSec);
      }
      defer(release, Math.ceil((fadeSec + 0.08) * 1000));
      return;
    } catch {
      // Fall through to immediate release
    }
  }
  release();
}

/** Fires every event of one 16th-note step. `jitter` supplies the per-note human looseness. */
function scheduleThemeStep(
  ctx: Ctx,
  theme: CompiledTheme,
  group: TrackFadeGroup,
  stepIndex: number,
  loopPass: number,
  stepTime: number,
  stepDur: number,
  jitter: () => number,
): void {
  const swung = stepTime + (stepIndex % 2 === 1 ? stepDur * theme.swing : 0);
  for (const ev of theme.events[stepIndex]!) {
    if (ev.pass !== undefined && ev.pass !== loopPass % 2) continue;
    try {
      // No two passes land identically: a player breathes around the beat.
      const t = swung + ev.offset + jitter() * 0.003;
      playAnalogNote(ctx, group.busses, { ...ev, gain: ev.gain * theme.trim * (0.96 + jitter() * 0.08) }, t);
    } catch {
      // Keep scheduler resilient
    }
  }
}

/**
 * Schedules `seconds` of a theme into an (Offline)AudioContext through the exact same master chain
 * and voices the live sequencer uses. Used to measure rendered peak / RMS headroom in a browser.
 *
 * Like the live lookahead scheduler, notes are created just ahead of the render position (via
 * `OfflineAudioContext.suspend()`), so the graph only ever holds the notes that are actually sounding.
 */
export function scheduleSynthMusicOffline(ctx: Ctx, dest: AudioNode, trackKey: string, seconds: number): CompiledTheme {
  const chain = buildAnalogMasterChain(ctx, dest);
  const theme = getMusicTheme(resolveSynthMusicTheme(trackKey));
  const beat = 60 / theme.bpm;
  chain.setDelay(theme.delayBeats * beat, theme.delayFeedback, 0);
  const group = createTrackGroup(ctx, chain, 0.04);
  const stepDur = beat / 4;
  let t = 0.05;
  let step = 0;
  let pass = 0;
  const scheduleUntil = (until: number): void => {
    while (t < Math.min(until, seconds)) {
      scheduleThemeStep(ctx, theme, group, step, pass, t, stepDur, Math.random);
      if (++step >= theme.steps) {
        step = 0;
        pass++;
      }
      t += stepDur;
    }
  };
  const off = ctx as Partial<OfflineAudioContext>;
  const CHUNK = 1;
  if (typeof off.suspend === 'function' && typeof off.resume === 'function' && typeof off.startRendering === 'function') {
    scheduleUntil(CHUNK + 0.25);
    for (let s = CHUNK; s < seconds; s += CHUNK) {
      const at = s;
      void off.suspend.call(ctx, at).then(() => {
        scheduleUntil(at + CHUNK + 0.25);
        void (ctx as OfflineAudioContext).resume();
      });
    }
  } else {
    scheduleUntil(seconds);
  }
  return theme;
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

/** Pentatonic crystal tones for cave glints (A minor pentatonic, A5..E7). */
const CRYSTAL_HZ = [880, 1046.5, 1174.7, 1318.5, 1568, 1760, 2093, 2349.3, 2637];

export class SynthMusicSequencer {
  private readonly ctx: AudioContext | null;
  private readonly musicDest: AudioNode | null;
  private readonly ambienceDest: AudioNode | null;

  private disposed = false;
  private suspended = false;

  // Persistent tape & space master chain (shared across seamless track crossfades, torn down when idle)
  private masterChain: AnalogMasterChain | null = null;
  private musicSessionGen = 0;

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

  private ensureMasterChain(): AnalogMasterChain | null {
    if (this.masterChain) return this.masterChain;
    if (!this.ctx || !this.musicDest || this.ctx.state === 'closed') return null;
    this.masterChain = buildAnalogMasterChain(this.ctx, this.musicDest);
    return this.masterChain;
  }

  private teardownMasterChain(): void {
    const chain = this.masterChain;
    if (!chain) return;
    this.masterChain = null;
    for (const node of chain.allNodes) {
      if (typeof (node as OscillatorNode).stop === 'function') {
        try {
          (node as OscillatorNode).stop();
        } catch {
          // ignore
        }
      }
      disconnectSafely(node);
    }
  }

  public hasActiveMasterChain(): boolean {
    return this.masterChain !== null;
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
   * Starts playing an original procedural theme routed through the tape & space master chain with
   * click-free crossfade and lookahead scheduling.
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
    this.musicSessionGen += 1;

    this.currentMusicKey = trackKey;
    this.currentThemeId = themeId;

    if (!this.ctx || !this.musicDest || this.ctx.state === 'closed') {
      return;
    }

    try {
      const chain = this.ensureMasterChain();
      if (!chain) return;
      const ctx = this.ctx;

      const theme = getMusicTheme(themeId);
      const beat = 60 / theme.bpm;
      const stepDur = beat / 4; // 16th-note step duration
      chain.setDelay(theme.delayBeats * beat, theme.delayFeedback, ctx.currentTime);

      const group = createTrackGroup(ctx, chain, Math.max(0.04, fadeSec));
      this.activeTrackGroup = group;
      this.stepIndex = 0;
      this.loopPass = 0;
      this.nextStepTime = ctx.currentTime + 0.06;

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
          scheduleThemeStep(this.ctx, theme, group, this.stepIndex, this.loopPass, this.nextStepTime, stepDur, Math.random);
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

  /**
   * Stops procedural music playback with a smooth click-free fade-out and releases
   * the heavy WebAudio master DSP chain (ConvolverNode, LFOs, delays, compressor, shaper)
   * once idle so AMBIENCE / OFF / .ogg playback pays zero background DSP cost.
   */
  public stopMusic(fadeSec: number = 0.28): void {
    this.musicSessionGen += 1;
    const stopGen = this.musicSessionGen;

    if (this.musicTimer !== null) {
      clearInterval(this.musicTimer);
      this.musicTimer = null;
    }

    const oldGroup = this.activeTrackGroup;
    this.activeTrackGroup = null;
    this.currentMusicKey = null;
    this.currentThemeId = null;

    if (oldGroup && this.ctx) {
      fadeOutTrackGroup(this.ctx, oldGroup, fadeSec, (fn, ms) => this.scheduleCleanup(fn, ms));
    }

    if (!this.masterChain) return;
    if (fadeSec <= 0.01 || !oldGroup || !this.ctx || this.ctx.state === 'closed') {
      this.teardownMasterChain();
      return;
    }
    const teardownDelayMs = Math.ceil((Math.max(0, fadeSec) + 0.14) * 1000);
    this.scheduleCleanup(() => {
      if (this.musicSessionGen === stopGen && this.musicTimer === null && this.activeTrackGroup === null) {
        this.teardownMasterChain();
      }
    }, teardownDelayMs);
  }

  /**
   * Alias for playAmbience() for ergonomic API parity.
   */
  public startAmbience(ambKey: string, fadeSec: number = 0.6): void {
    this.playAmbience(ambKey, fadeSec);
  }

  /** A crystalline glint (caves) or sonar ping (labs / sewers) with a few decaying stereo echoes. */
  private ping(bus: GainNode, hz: number, level: number, decay: number, echoes: number, gap: number): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const t0 = ctx.currentTime + 0.03;
    for (let k = 0; k <= echoes; k++) {
      const t = t0 + k * gap;
      const amp = level * Math.pow(0.45, k);
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(hz, t);
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(amp, t + 0.004);
      g.gain.setTargetAtTime(0, t + 0.004, decay / 4);
      let out: AudioNode = g;
      osc.connect(g);
      let p: StereoPannerNode | null = null;
      if (typeof ctx.createStereoPanner === 'function') {
        p = ctx.createStereoPanner();
        p.pan.setValueAtTime(k === 0 ? 0 : k % 2 === 1 ? -0.6 : 0.6, t);
        g.connect(p);
        out = p;
      }
      out.connect(bus);
      osc.onended = () => {
        disconnectSafely(g);
        if (p) disconnectSafely(p);
      };
      osc.start(t);
      osc.stop(t + decay + 0.05);
    }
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
      const alive = () => !this.disposed && !this.suspended && ctx.state === 'running';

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
          if (!alive()) return;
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
            crackle.onended = () => {
              disconnectSafely(bp);
              disconnectSafely(g);
            };
            crackle.start(t, Math.random() * 1.2);
            crackle.stop(t + dur + 0.012);
          } catch {
            // ignore
          }
        }, 210);
      } else if (kind === 'desert' || kind === 'scrapyard' || kind === 'frozen') {
        // Filtered wind gusts: two noise layers drifting out of phase so the wind never loops audibly.
        const layers =
          kind === 'frozen'
            ? ([
                [bank.pink, 640, 2.1, 0.09, 210, 0.46],
                [bank.brown, 280, 0.9, 0.05, 90, 0.34],
              ] as const)
            : kind === 'desert'
              ? ([
                  [bank.pink, 360, 1.3, 0.12, 135, 0.5],
                  [bank.brown, 180, 0.8, 0.06, 60, 0.36],
                ] as const)
              : ([
                  [bank.brown, 280, 1.3, 0.12, 135, 0.56],
                  [bank.pink, 900, 2.4, 0.08, 260, 0.16],
                ] as const);
        for (const [buffer, hz, q, lfoHz, lfoDepth, level] of layers) {
          const noise = ctx.createBufferSource();
          noise.buffer = buffer;
          noise.loop = true;
          const bp = ctx.createBiquadFilter();
          bp.type = 'bandpass';
          bp.frequency.setValueAtTime(hz, now);
          bp.Q.setValueAtTime(q, now);
          const lfo = ctx.createOscillator();
          const lfoGain = ctx.createGain();
          lfo.type = 'sine';
          lfo.frequency.setValueAtTime(lfoHz, now);
          lfoGain.gain.setValueAtTime(lfoDepth, now);
          lfo.connect(lfoGain);
          lfoGain.connect(bp.frequency);
          const g = ctx.createGain();
          g.gain.setValueAtTime(level, now);
          noise.connect(bp);
          bp.connect(g);
          g.connect(bus);
          noise.start(now, Math.random() * 1.5);
          lfo.start(now);
          sources.push(noise, bp, lfo, lfoGain, g);
        }
      } else {
        const noise = ctx.createBufferSource();
        noise.buffer = bank.brown;
        noise.loop = true;

        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.setValueAtTime(kind === 'palace' ? 190 : 165, now);
        // Keep the rumble a floor, not a wall: it must never mask the music's own sub-bass.
        const rumble = ctx.createGain();
        rumble.gain.setValueAtTime(0.5, now);

        const drone1 = ctx.createOscillator();
        const drone2 = ctx.createOscillator();
        const droneGain = ctx.createGain();
        const baseFreq = kind === 'palace' ? 65.41 : kind === 'caves' ? 49 : 55;
        drone1.type = 'sine';
        drone1.frequency.setValueAtTime(baseFreq, now);
        drone2.type = 'triangle';
        drone2.frequency.setValueAtTime(baseFreq * 1.498, now);
        droneGain.gain.setValueAtTime(0.09, now);

        const droneLp = ctx.createBiquadFilter();
        droneLp.type = 'lowpass';
        droneLp.frequency.setValueAtTime(145, now);

        noise.connect(lp);
        lp.connect(rumble);
        rumble.connect(bus);
        drone1.connect(droneLp);
        drone2.connect(droneLp);
        droneLp.connect(droneGain);
        droneGain.connect(bus);

        noise.start(now);
        drone1.start(now);
        drone2.start(now);
        sources.push(noise, lp, rumble, drone1, drone2, droneLp, droneGain);

        if (kind === 'caves') {
          // Sparse crystalline glints ringing off the geode walls.
          intervalId = setInterval(() => {
            if (!alive() || Math.random() > 0.3) return;
            try {
              const hz = CRYSTAL_HZ[Math.floor(Math.random() * CRYSTAL_HZ.length)]!;
              this.ping(bus, hz, 0.05, 1.6, 3, 0.34);
            } catch {
              // ignore
            }
          }, 1300);
        } else if (kind === 'labs') {
          // Distant sonar sweep from the containment level.
          intervalId = setInterval(() => {
            if (!alive() || Math.random() > 0.35) return;
            try {
              this.ping(bus, 1180, 0.045, 1.1, 2, 0.62);
            } catch {
              // ignore
            }
          }, 3200);
        } else if (kind === 'subterranean') {
          // Water drips echoing down the pipes.
          intervalId = setInterval(() => {
            if (!alive() || Math.random() > 0.32) return;
            try {
              this.ping(bus, 620 + Math.random() * 520, 0.06, 0.16, 2, 0.21);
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
   * Permanently disposes sequencer timers, the master chain (including its LFOs), and cleanup handles.
   */
  public dispose(): void {
    this.disposed = true;
    this.stopMusic(0);
    this.stopAmbience(0);
    this.teardownMasterChain();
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
