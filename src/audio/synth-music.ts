/**
 * 100% Original Procedural Wasteland Music & Ambience Sequencer.
 * Pure Web Audio API lookahead step-sequencer routed through a dedicated warm
 * master music bus (sub-rumble high-pass, wooden low-shelf warmth, upper-mid
 * fatigue dip, ~4.6 kHz low-pass roll-off, damped dusty slapback echo, short
 * algorithmic canyon-room reverb, glue dynamics compressor, and balanced headroom)
 * directly into AudioEngine's musicDuckingGain and ambienceDuckingGain buses.
 *
 * Steam custom `.ogg` music bypasses SynthMusicSequencer completely in AudioEngine,
 * preserving 100% custom pack precedence.
 *
 * ZERO copyrighted melodies — all chord progressions, riffs, grooves, physical
 * plucked-string models, and ambient beds are original procedural compositions.
 * 100% safe no-op in headless Node environments.
 */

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

export interface MusicVoiceBus {
  dry: AudioNode;
  space: AudioNode;
  slap: AudioNode;
}

interface WarmMasterChain {
  dryIn: GainNode;
  spaceIn: GainNode;
  slapIn: GainNode;
  allNodes: AudioNode[];
}

interface NoiseBank {
  white: AudioBuffer;
  pink: AudioBuffer;
  brown: AudioBuffer;
}

type GuitarTone = 'acoustic' | 'twang' | 'grit' | 'crystal';

const MAX_PLUCK_CACHE = 180;
const MASTER_MUSIC_GAIN = 0.62;
const MASTER_LOWPASS_HZ = 4600;

const noiseBankCache = new WeakMap<AudioContext, NoiseBank>();
const tubeCurveCache = new WeakMap<AudioContext, Map<number, Float32Array<ArrayBuffer>>>();
const roomIrCache = new WeakMap<AudioContext, AudioBuffer>();
const pluckBufferCache = new WeakMap<AudioContext, Map<string, AudioBuffer>>();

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
 * Smooth symmetric hyperbolic-tangent overdrive curve (warm vintage tube rounding,
 * never harsh hard-clipping digital fizz).
 */
function getWarmTubeCurve(ctx: AudioContext, drive: number): Float32Array<ArrayBuffer> {
  let map = tubeCurveCache.get(ctx);
  if (!map) {
    map = new Map();
    tubeCurveCache.set(ctx, map);
  }
  const key = Math.round(drive * 10);
  let curve = map.get(key);
  if (curve) return curve;

  const n = 512;
  curve = new Float32Array(new ArrayBuffer(n * 4));
  const norm = Math.tanh(drive) || 1;
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    curve[i] = Math.tanh(x * drive) / norm;
  }
  map.set(key, curve);
  return curve;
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

/**
 * Extended Karplus-Strong plucked-string AudioBuffer generator with:
 * - Fractional delay linear interpolation for accurate concert tuning
 * - Pluck-position comb filtering (warm neck for acoustic, crisp bridge for desert twang)
 * - Soft damped one-pole averaging loop filter for organic harmonic decay
 * - Gentle 3 ms attack ramp and tail taper (zero clicks)
 */
function getKarplusStrongBuffer(
  ctx: AudioContext,
  midi: number,
  durSec: number,
  tone: GuitarTone,
): AudioBuffer {
  let cache = pluckBufferCache.get(ctx);
  if (!cache) {
    cache = new Map();
    pluckBufferCache.set(ctx, cache);
  }
  const qDur = Math.max(0.25, Math.min(2.6, Math.round(durSec * 10) / 10));
  const key = `${tone}:${midi}:${qDur}`;
  const cached = cache.get(key);
  if (cached) return cached;

  const sr = ctx.sampleRate || 44100;
  const freq = midiToFreq(midi);
  const exactPeriod = Math.max(6, sr / Math.max(36, freq));
  const bufLen = Math.ceil(exactPeriod) + 2;
  const ring = new Float32Array(bufLen);
  const rand = createSeededNoiseRng((midi * 977 + Math.round(qDur * 100) * 31 + tone.charCodeAt(0) * 131) >>> 0);

  // Pick burst shaping per guitar tone
  const burstLpCoeff =
    tone === 'acoustic' ? 0.32 : tone === 'twang' ? 0.54 : tone === 'grit' ? 0.44 : 0.68;
  const pickPosFrac =
    tone === 'acoustic' ? 0.31 : tone === 'twang' ? 0.17 : tone === 'grit' ? 0.22 : 0.14;
  const damping =
    tone === 'acoustic' ? 0.9942 : tone === 'twang' ? 0.9936 : tone === 'grit' ? 0.9895 : 0.9964;
  const lowpassBlend =
    tone === 'acoustic' ? 0.48 : tone === 'twang' ? 0.30 : tone === 'grit' ? 0.40 : 0.20;

  const rawPeriod = Math.floor(exactPeriod);
  const exc = new Float32Array(rawPeriod);
  let state = 0;
  let dc = 0;
  for (let i = 0; i < rawPeriod; i++) {
    // Subtle plucked triangular displacement blended with shaped pick noise
    const tri = 1 - Math.abs((i / Math.max(1, rawPeriod - 1)) * 2 - 1);
    const n = rand();
    state += burstLpCoeff * (n - state);
    const mixed = state * 0.78 + (tri * 2 - 1) * (tone === 'crystal' ? 0.36 : 0.22);
    exc[i] = mixed;
    dc += mixed;
  }
  dc /= Math.max(1, rawPeriod);

  // Comb notch simulating finger/pick position along the string length
  const pickOffset = Math.max(1, Math.min(rawPeriod - 1, Math.round(rawPeriod * pickPosFrac)));
  for (let i = 0; i < rawPeriod; i++) {
    const delayed = i >= pickOffset ? exc[i - pickOffset]! - dc : 0;
    ring[i] = exc[i]! - dc - delayed * (tone === 'acoustic' ? 0.58 : 0.66);
  }

  const outLen = Math.max(64, Math.floor(sr * qDur));
  const buffer = ctx.createBuffer(1, outLen, sr);
  const out = buffer.getChannelData(0);

  const intDelay = Math.floor(exactPeriod);
  const frac = exactPeriod - intDelay;
  let writeIdx = rawPeriod % bufLen;
  let prevFiltered = 0;
  let peak = 0.001;

  // Higher frets naturally damp slightly faster like physical bronze/nickel strings
  const registerComp = Math.pow(0.9985, Math.max(0, (midi - 52) / 12));
  const feedback = damping * registerComp;
  const driveAmt = tone === 'grit' ? 2.4 : tone === 'twang' ? 1.35 : 1.0;
  const driveNorm = driveAmt > 1 ? Math.tanh(driveAmt) : 1;

  for (let i = 0; i < outLen; i++) {
    let r0 = writeIdx - intDelay;
    if (r0 < 0) r0 += bufLen;
    let r1 = r0 - 1;
    if (r1 < 0) r1 += bufLen;
    const sample = ring[r0]! * (1 - frac) + ring[r1]! * frac;

    const smoothed = (sample * (1 - lowpassBlend) + prevFiltered * lowpassBlend) * feedback;
    prevFiltered = smoothed;
    ring[writeIdx] = smoothed;
    writeIdx += 1;
    if (writeIdx >= bufLen) writeIdx = 0;

    let shaped = driveAmt > 1 ? Math.tanh(sample * driveAmt) / driveNorm : sample;
    // Gentle DC guard on low strings
    if (tone === 'crystal') {
      const shimmer = Math.sin((2 * Math.PI * freq * 2 * i) / sr) * Math.exp((-i / sr) * 4.2) * 0.16;
      shaped = shaped * 0.88 + shimmer;
    }
    out[i] = shaped;
    const abs = Math.abs(shaped);
    if (abs > peak) peak = abs;
  }

  const invPeak = 0.86 / peak;
  const attackSamples = Math.max(1, Math.floor(sr * 0.0035));
  const releaseSamples = Math.max(1, Math.floor(sr * 0.09));
  for (let i = 0; i < outLen; i++) {
    let env = 1;
    if (i < attackSamples) {
      env = i / attackSamples;
    } else if (i > outLen - releaseSamples) {
      env = (outLen - i) / releaseSamples;
    }
    out[i] = out[i]! * invPeak * env;
  }

  if (cache.size >= MAX_PLUCK_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, buffer);
  return buffer;
}

/**
 * Builds the dedicated warm master music processing bus for Built-In procedural tracks:
 * - High-pass 32 Hz sub-rumble cleanup
 * - Low-shelf 160 Hz +2 dB acoustic body warmth
 * - Peaking 2.7 kHz -2.5 dB dip so SFX punch crisply with zero listener fatigue
 * - Master low-pass 4.6 kHz roll-off removing harsh digital buzz
 * - Parallel warm tape-style slapback delay + short algorithmic canyon-room reverb
 * - Dynamics compressor for cohesive mix glue
 */
function buildWarmMasterChain(ctx: AudioContext, dest: AudioNode): WarmMasterChain {
  const now = ctx.currentTime;
  const allNodes: AudioNode[] = [];

  const dryIn = ctx.createGain();
  const spaceIn = ctx.createGain();
  const slapIn = ctx.createGain();
  allNodes.push(dryIn, spaceIn, slapIn);

  const sumBus = ctx.createGain();
  dryIn.gain.setValueAtTime(1.0, now);
  spaceIn.gain.setValueAtTime(0.28, now);
  slapIn.gain.setValueAtTime(0.22, now);
  dryIn.connect(sumBus);
  allNodes.push(sumBus);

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
  hp.frequency.setValueAtTime(32, now);
  hp.Q.setValueAtTime(0.7, now);

  const lowShelf = ctx.createBiquadFilter();
  lowShelf.type = 'lowshelf';
  lowShelf.frequency.setValueAtTime(160, now);
  lowShelf.gain.setValueAtTime(2.0, now);

  const midDip = ctx.createBiquadFilter();
  midDip.type = 'peaking';
  midDip.frequency.setValueAtTime(2700, now);
  midDip.Q.setValueAtTime(1.1, now);
  midDip.gain.setValueAtTime(-2.5, now);

  const warmLp = ctx.createBiquadFilter();
  warmLp.type = 'lowpass';
  warmLp.frequency.setValueAtTime(MASTER_LOWPASS_HZ, now);
  warmLp.Q.setValueAtTime(0.65, now);

  sumBus.connect(hp);
  hp.connect(lowShelf);
  lowShelf.connect(midDip);
  midDip.connect(warmLp);
  allNodes.push(hp, lowShelf, midDip, warmLp);

  const outGain = ctx.createGain();
  outGain.gain.setValueAtTime(MASTER_MUSIC_GAIN, now);
  allNodes.push(outGain);

  if (typeof ctx.createDynamicsCompressor === 'function') {
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.setValueAtTime(-16, now);
    comp.knee.setValueAtTime(16, now);
    comp.ratio.setValueAtTime(3.2, now);
    comp.attack.setValueAtTime(0.012, now);
    comp.release.setValueAtTime(0.18, now);
    warmLp.connect(comp);
    comp.connect(outGain);
    allNodes.push(comp);
  } else {
    warmLp.connect(outGain);
  }

  outGain.connect(dest);
  return { dryIn, spaceIn, slapIn, allNodes };
}

function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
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

interface ThemeDefinition {
  bpm: number;
  steps: number; // 16th-note steps per seamless bar-aligned loop (64 = 4 bars, 128 = 8 bars)
  swing?: number; // 0..0.22 16th-note swing offset fraction
  stepFn: (
    ctx: AudioContext,
    bus: MusicVoiceBus,
    time: number,
    step: number,
    stepDur: number
  ) => void;
}

// ============================================================================
// WARM MUSICAL INSTRUMENT VOICES (click-free attack/release, self-stopping)
// ============================================================================

function connectWithSends(
  ctx: AudioContext,
  source: AudioNode,
  bus: MusicVoiceBus,
  time: number,
  spaceSend: number = 0,
  slapSend: number = 0,
): void {
  source.connect(bus.dry);
  if (spaceSend > 0.005) {
    const sg = ctx.createGain();
    sg.gain.setValueAtTime(spaceSend, time);
    source.connect(sg);
    sg.connect(bus.space);
  }
  if (slapSend > 0.005) {
    const dg = ctx.createGain();
    dg.gain.setValueAtTime(slapSend, time);
    source.connect(dg);
    dg.connect(bus.slap);
  }
}

function playGuitar(
  ctx: AudioContext,
  bus: MusicVoiceBus,
  time: number,
  midi: number,
  vol = 0.24,
  dur = 0.95,
  opts: {
    tone?: GuitarTone;
    slideFrom?: number;
    slideSec?: number;
    cutoff?: number;
    space?: number;
    slap?: number;
    pan?: number;
    palmMute?: boolean;
  } = {},
): void {
  const tone = opts.tone ?? 'acoustic';
  const playDur = opts.palmMute ? Math.min(dur, 0.28) : dur;
  const buffer = getKarplusStrongBuffer(ctx, midi, Math.max(0.3, playDur + 0.08), tone);

  const src = ctx.createBufferSource();
  src.buffer = buffer;
  if (opts.slideFrom !== undefined && opts.slideFrom !== midi) {
    const startRatio = Math.pow(2, (opts.slideFrom - midi) / 12);
    const slideDur = opts.slideSec ?? Math.min(0.065, playDur * 0.28);
    src.playbackRate.setValueAtTime(startRatio, time);
    src.playbackRate.exponentialRampToValueAtTime(1.0, time + Math.max(0.015, slideDur));
  }

  // Acoustic wooden guitar-body warmth or soft cab rounding
  const body = ctx.createBiquadFilter();
  body.type = 'peaking';
  body.frequency.setValueAtTime(tone === 'acoustic' ? 195 : tone === 'grit' ? 320 : 280, time);
  body.Q.setValueAtTime(1.0, time);
  body.gain.setValueAtTime(tone === 'crystal' ? -1.5 : 2.8, time);

  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  const defaultCut =
    tone === 'acoustic' ? 2900 : tone === 'twang' ? 3100 : tone === 'grit' ? 1950 : 3900;
  const startCut = opts.palmMute ? Math.min(1250, opts.cutoff ?? defaultCut) : (opts.cutoff ?? defaultCut);
  lp.frequency.setValueAtTime(startCut, time);
  lp.frequency.exponentialRampToValueAtTime(Math.max(420, startCut * 0.42), time + playDur);
  lp.Q.setValueAtTime(tone === 'twang' ? 1.15 : 0.72, time);

  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.0001, time);
  gain.gain.linearRampToValueAtTime(vol, time + 0.004);
  gain.gain.setValueAtTime(vol * 0.88, time + Math.max(0.012, playDur * 0.48));
  gain.gain.exponentialRampToValueAtTime(0.0006, time + playDur);

  src.connect(body);
  body.connect(lp);
  lp.connect(gain);

  let tail: AudioNode = gain;
  if (opts.pan && Math.abs(opts.pan) > 0.01 && typeof ctx.createStereoPanner === 'function') {
    const panner = ctx.createStereoPanner();
    panner.pan.setValueAtTime(Math.max(-0.85, Math.min(0.85, opts.pan)), time);
    gain.connect(panner);
    tail = panner;
  }

  const space = opts.space ?? (tone === 'acoustic' ? 0.34 : tone === 'crystal' ? 0.56 : 0.24);
  const slap = opts.slap ?? (tone === 'twang' ? 0.42 : tone === 'crystal' ? 0.30 : 0.12);
  connectWithSends(ctx, tail, bus, time, space, slap);

  src.start(time);
  src.stop(time + playDur + 0.03);
}

function playWarmBass(
  ctx: AudioContext,
  bus: MusicVoiceBus,
  time: number,
  midi: number,
  vol = 0.26,
  dur = 0.28,
  opts: {
    sawMix?: number;
    cutoff?: number;
    resonance?: number;
    drive?: number;
    attack?: number;
    slideFrom?: number;
  } = {},
): void {
  const freq = midiToFreq(midi);
  const tri = ctx.createOscillator();
  const sub = ctx.createOscillator();
  const subGain = ctx.createGain();
  const lp = ctx.createBiquadFilter();
  const gain = ctx.createGain();

  tri.type = 'triangle';
  sub.type = 'sine';
  if (opts.slideFrom !== undefined && opts.slideFrom !== midi) {
    const startF = midiToFreq(opts.slideFrom);
    const slideT = Math.min(0.055, dur * 0.26);
    tri.frequency.setValueAtTime(startF, time);
    tri.frequency.exponentialRampToValueAtTime(freq, time + slideT);
    sub.frequency.setValueAtTime(startF, time);
    sub.frequency.exponentialRampToValueAtTime(freq, time + slideT);
  } else {
    tri.frequency.setValueAtTime(freq, time);
    sub.frequency.setValueAtTime(freq, time);
  }
  subGain.gain.setValueAtTime(0.55, time);

  const cutoff = opts.cutoff ?? 520;
  lp.type = 'lowpass';
  lp.frequency.setValueAtTime(Math.min(1800, cutoff * 1.45), time);
  lp.frequency.exponentialRampToValueAtTime(Math.max(110, cutoff * 0.48), time + dur);
  lp.Q.setValueAtTime(Math.min(2.2, opts.resonance ?? 1.0), time);

  const attack = opts.attack ?? 0.009;
  gain.gain.setValueAtTime(0.0001, time);
  gain.gain.linearRampToValueAtTime(vol, time + attack);
  gain.gain.setValueAtTime(vol * 0.84, time + Math.max(attack + 0.01, dur * 0.62));
  gain.gain.exponentialRampToValueAtTime(0.0006, time + dur);

  tri.connect(lp);
  sub.connect(subGain);
  subGain.connect(lp);

  let saw: OscillatorNode | null = null;
  if (opts.sawMix && opts.sawMix > 0.01) {
    saw = ctx.createOscillator();
    const sawGain = ctx.createGain();
    saw.type = 'sawtooth';
    saw.frequency.setValueAtTime(freq, time);
    saw.detune.setValueAtTime(-3, time);
    sawGain.gain.setValueAtTime(Math.min(0.55, opts.sawMix), time);
    saw.connect(sawGain);
    sawGain.connect(lp);
  }

  if (opts.drive && opts.drive > 1.05) {
    const shaper = ctx.createWaveShaper();
    shaper.curve = getWarmTubeCurve(ctx, Math.min(2.8, opts.drive));
    const postLp = ctx.createBiquadFilter();
    postLp.type = 'lowpass';
    postLp.frequency.setValueAtTime(Math.min(1250, cutoff * 1.35), time);
    postLp.Q.setValueAtTime(0.7, time);
    lp.connect(shaper);
    shaper.connect(postLp);
    postLp.connect(gain);
  } else {
    lp.connect(gain);
  }

  connectWithSends(ctx, gain, bus, time, 0.05, 0);

  tri.start(time);
  sub.start(time);
  saw?.start(time);
  tri.stop(time + dur + 0.03);
  sub.stop(time + dur + 0.03);
  saw?.stop(time + dur + 0.03);
}

function playKick(
  ctx: AudioContext,
  bus: MusicVoiceBus,
  time: number,
  vol = 0.38,
  punchFreq = 118,
  tailDur = 0.18,
): void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(punchFreq, time);
  osc.frequency.exponentialRampToValueAtTime(42, time + tailDur * 0.62);

  gain.gain.setValueAtTime(0.0001, time);
  gain.gain.linearRampToValueAtTime(vol, time + 0.004);
  gain.gain.exponentialRampToValueAtTime(0.0006, time + tailDur);

  osc.connect(gain);
  connectWithSends(ctx, gain, bus, time, 0.04, 0);
  osc.start(time);
  osc.stop(time + tailDur + 0.025);

  // Soft muted felt-beater thump
  const bank = getNoiseBank(ctx);
  const click = ctx.createBufferSource();
  click.buffer = bank.brown;
  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.setValueAtTime(280, time);
  bp.Q.setValueAtTime(0.9, time);
  const cg = ctx.createGain();
  cg.gain.setValueAtTime(0.0001, time);
  cg.gain.linearRampToValueAtTime(vol * 0.32, time + 0.0025);
  cg.gain.exponentialRampToValueAtTime(0.0006, time + 0.028);
  click.connect(bp);
  bp.connect(cg);
  cg.connect(bus.dry);
  click.start(time, (time * 3.7) % 1.2);
  click.stop(time + 0.035);
}

function playTom(
  ctx: AudioContext,
  bus: MusicVoiceBus,
  time: number,
  vol = 0.24,
  startFreq = 112,
  endFreq = 64,
  dur = 0.28,
): void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'triangle';
  osc.frequency.setValueAtTime(startFreq, time);
  osc.frequency.exponentialRampToValueAtTime(endFreq, time + dur * 0.65);

  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.setValueAtTime(startFreq * 2.8, time);

  gain.gain.setValueAtTime(0.0001, time);
  gain.gain.linearRampToValueAtTime(vol, time + 0.006);
  gain.gain.exponentialRampToValueAtTime(0.0006, time + dur);

  osc.connect(lp);
  lp.connect(gain);
  connectWithSends(ctx, gain, bus, time, 0.28, 0);
  osc.start(time);
  osc.stop(time + dur + 0.03);
}

function playSnare(
  ctx: AudioContext,
  bus: MusicVoiceBus,
  time: number,
  vol = 0.21,
  toneFreq = 182,
  dur = 0.145,
): void {
  const bank = getNoiseBank(ctx);
  const noise = ctx.createBufferSource();
  noise.buffer = bank.pink;

  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.setValueAtTime(1380, time);
  bp.Q.setValueAtTime(0.82, time);

  const nGain = ctx.createGain();
  nGain.gain.setValueAtTime(0.0001, time);
  nGain.gain.linearRampToValueAtTime(vol, time + 0.003);
  nGain.gain.exponentialRampToValueAtTime(0.0006, time + dur);

  noise.connect(bp);
  bp.connect(nGain);
  connectWithSends(ctx, nGain, bus, time, 0.22, 0.08);
  noise.start(time, (time * 7.13) % 1.3);
  noise.stop(time + dur + 0.025);

  // Warm wooden drum shell snap
  const body = ctx.createOscillator();
  const bGain = ctx.createGain();
  body.type = 'triangle';
  body.frequency.setValueAtTime(toneFreq, time);
  body.frequency.exponentialRampToValueAtTime(98, time + 0.068);
  bGain.gain.setValueAtTime(0.0001, time);
  bGain.gain.linearRampToValueAtTime(vol * 0.72, time + 0.0025);
  bGain.gain.exponentialRampToValueAtTime(0.0006, time + 0.082);

  body.connect(bGain);
  connectWithSends(ctx, bGain, bus, time, 0.14, 0);
  body.start(time);
  body.stop(time + 0.095);
}

function playRim(ctx: AudioContext, bus: MusicVoiceBus, time: number, vol = 0.11): void {
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.type = 'triangle';
  osc.frequency.setValueAtTime(420, time);
  osc.frequency.exponentialRampToValueAtTime(270, time + 0.028);
  g.gain.setValueAtTime(0.0001, time);
  g.gain.linearRampToValueAtTime(vol, time + 0.002);
  g.gain.exponentialRampToValueAtTime(0.0006, time + 0.042);

  const bank = getNoiseBank(ctx);
  const knock = ctx.createBufferSource();
  knock.buffer = bank.pink;
  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.setValueAtTime(960, time);
  bp.Q.setValueAtTime(2.0, time);
  const kg = ctx.createGain();
  kg.gain.setValueAtTime(0.0001, time);
  kg.gain.linearRampToValueAtTime(vol * 0.6, time + 0.002);
  kg.gain.exponentialRampToValueAtTime(0.0006, time + 0.032);

  osc.connect(g);
  knock.connect(bp);
  bp.connect(kg);
  connectWithSends(ctx, g, bus, time, 0.2, 0.14);
  connectWithSends(ctx, kg, bus, time, 0.16, 0.1);
  osc.start(time);
  knock.start(time, (time * 5.31) % 1.4);
  osc.stop(time + 0.055);
  knock.stop(time + 0.045);
}

function playShaker(
  ctx: AudioContext,
  bus: MusicVoiceBus,
  time: number,
  vol = 0.065,
  open = false,
): void {
  const bank = getNoiseBank(ctx);
  const noise = ctx.createBufferSource();
  noise.buffer = bank.pink;

  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.setValueAtTime(open ? 3600 : 4200, time);
  bp.Q.setValueAtTime(open ? 1.05 : 1.55, time);

  const dur = open ? 0.15 : 0.055;
  const atk = open ? 0.007 : 0.006;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.0001, time);
  gain.gain.linearRampToValueAtTime(vol, time + atk);
  gain.gain.exponentialRampToValueAtTime(0.0006, time + dur);

  noise.connect(bp);
  bp.connect(gain);
  connectWithSends(ctx, gain, bus, time, 0.14, 0.06);
  noise.start(time, (time * 11.7) % 1.4);
  noise.stop(time + dur + 0.02);
}

function playAnvilTap(
  ctx: AudioContext,
  bus: MusicVoiceBus,
  time: number,
  freq = 390,
  vol = 0.085,
  dur = 0.16,
): void {
  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.setValueAtTime(freq * 1.9, time);
  bp.Q.setValueAtTime(2.6, time);

  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.0001, time);
  gain.gain.linearRampToValueAtTime(vol, time + 0.003);
  gain.gain.exponentialRampToValueAtTime(0.0006, time + dur);

  const ratios = [1.0, 1.54, 2.38] as const;
  const weights = [0.55, 0.3, 0.15] as const;
  for (let i = 0; i < ratios.length; i++) {
    const osc = ctx.createOscillator();
    const og = ctx.createGain();
    osc.type = i === 0 ? 'triangle' : 'sine';
    osc.frequency.setValueAtTime(freq * ratios[i]!, time);
    og.gain.setValueAtTime(weights[i]!, time);
    osc.connect(og);
    og.connect(bp);
    osc.start(time);
    osc.stop(time + dur + 0.025);
  }
  bp.connect(gain);
  connectWithSends(ctx, gain, bus, time, 0.24, 0.18);
}

function playWarmPad(
  ctx: AudioContext,
  bus: MusicVoiceBus,
  time: number,
  midis: readonly number[],
  vol = 0.095,
  dur = 2.4,
  opts: {
    sawBlend?: number;
    cutoff?: number;
    attack?: number;
    space?: number;
  } = {},
): void {
  const lp = ctx.createBiquadFilter();
  const gain = ctx.createGain();
  const attack = Math.min(dur * 0.42, opts.attack ?? 0.34);
  const cutoff = opts.cutoff ?? 940;

  lp.type = 'lowpass';
  lp.frequency.setValueAtTime(cutoff * 0.72, time);
  lp.frequency.linearRampToValueAtTime(cutoff, time + attack * 1.2);
  lp.frequency.exponentialRampToValueAtTime(Math.max(240, cutoff * 0.62), time + dur);
  lp.Q.setValueAtTime(0.7, time);

  gain.gain.setValueAtTime(0.0001, time);
  gain.gain.linearRampToValueAtTime(vol, time + attack);
  gain.gain.setValueAtTime(vol * 0.88, time + Math.max(attack + 0.02, dur * 0.66));
  gain.gain.exponentialRampToValueAtTime(0.0006, time + dur);

  lp.connect(gain);
  connectWithSends(ctx, gain, bus, time, opts.space ?? 0.54, 0.05);

  const perVoice = 1 / Math.max(1, midis.length);
  const sawBlend = opts.sawBlend ?? 0;
  for (let i = 0; i < midis.length; i++) {
    const baseFreq = midiToFreq(midis[i]!);
    for (let d = 0; d < 2; d++) {
      const osc = ctx.createOscillator();
      const og = ctx.createGain();
      osc.type = d === 0 ? (sawBlend > 0.2 && i > 0 ? 'sawtooth' : 'triangle') : 'sine';
      osc.frequency.setValueAtTime(baseFreq, time);
      osc.detune.setValueAtTime(d === 0 ? -5.5 + (i % 2) * 2 : 5.5 - (i % 2) * 2, time);
      const w = d === 0 && osc.type === 'sawtooth' ? perVoice * Math.min(0.45, sawBlend) : perVoice * 0.56;
      og.gain.setValueAtTime(w, time);
      osc.connect(og);
      og.connect(lp);
      osc.start(time);
      osc.stop(time + dur + 0.05);
    }
  }
}

function playSoftBell(
  ctx: AudioContext,
  bus: MusicVoiceBus,
  time: number,
  midi: number,
  vol = 0.095,
  dur = 1.15,
  pan = 0,
): void {
  const freq = midiToFreq(midi);
  const carrier = ctx.createOscillator();
  const overtone = ctx.createOscillator();
  const overGain = ctx.createGain();
  const gain = ctx.createGain();

  carrier.type = 'sine';
  carrier.frequency.setValueAtTime(freq, time);
  overtone.type = 'triangle';
  overtone.frequency.setValueAtTime(freq * 2, time);

  overGain.gain.setValueAtTime(0.0001, time);
  overGain.gain.linearRampToValueAtTime(0.24, time + 0.006);
  overGain.gain.exponentialRampToValueAtTime(0.001, time + dur * 0.36);

  gain.gain.setValueAtTime(0.0001, time);
  gain.gain.linearRampToValueAtTime(vol, time + 0.009);
  gain.gain.exponentialRampToValueAtTime(0.0006, time + dur);

  carrier.connect(gain);
  overtone.connect(overGain);
  overGain.connect(gain);

  let tail: AudioNode = gain;
  if (Math.abs(pan) > 0.01 && typeof ctx.createStereoPanner === 'function') {
    const panner = ctx.createStereoPanner();
    panner.pan.setValueAtTime(Math.max(-0.85, Math.min(0.85, pan)), time);
    gain.connect(panner);
    tail = panner;
  }

  connectWithSends(ctx, tail, bus, time, 0.64, 0.24);
  carrier.start(time);
  overtone.start(time);
  carrier.stop(time + dur + 0.04);
  overtone.stop(time + dur + 0.04);
}

function playEchoDrip(
  ctx: AudioContext,
  bus: MusicVoiceBus,
  time: number,
  midi: number,
  vol = 0.085,
  pan = 0,
): void {
  const freq = midiToFreq(midi);
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(freq * 0.86, time);
  osc.frequency.exponentialRampToValueAtTime(freq * 1.18, time + 0.085);

  gain.gain.setValueAtTime(0.0001, time);
  gain.gain.linearRampToValueAtTime(vol, time + 0.005);
  gain.gain.exponentialRampToValueAtTime(0.0006, time + 0.19);

  osc.connect(gain);
  let tail: AudioNode = gain;
  if (Math.abs(pan) > 0.01 && typeof ctx.createStereoPanner === 'function') {
    const panner = ctx.createStereoPanner();
    panner.pan.setValueAtTime(Math.max(-0.85, Math.min(0.85, pan)), time);
    gain.connect(panner);
    tail = panner;
  }

  connectWithSends(ctx, tail, bus, time, 0.68, 0.52);
  osc.start(time);
  osc.stop(time + 0.22);
}

function playWarmSynthLead(
  ctx: AudioContext,
  bus: MusicVoiceBus,
  time: number,
  midi: number,
  vol = 0.13,
  dur = 0.42,
  opts: {
    sawMix?: number;
    cutoff?: number;
    slideFrom?: number;
    attack?: number;
    vibrato?: boolean;
    space?: number;
    slap?: number;
  } = {},
): void {
  const freq = midiToFreq(midi);
  const osc1 = ctx.createOscillator();
  const osc2 = ctx.createOscillator();
  const osc2Gain = ctx.createGain();
  const lp = ctx.createBiquadFilter();
  const gain = ctx.createGain();

  osc1.type = 'triangle';
  osc2.type = opts.sawMix && opts.sawMix > 0.05 ? 'sawtooth' : 'sine';
  osc2.detune.setValueAtTime(4.5, time);
  osc2Gain.gain.setValueAtTime(opts.sawMix ?? 0.35, time);

  if (opts.slideFrom !== undefined && opts.slideFrom !== midi) {
    const f0 = midiToFreq(opts.slideFrom);
    const glide = Math.min(0.075, dur * 0.28);
    osc1.frequency.setValueAtTime(f0, time);
    osc1.frequency.exponentialRampToValueAtTime(freq, time + glide);
    osc2.frequency.setValueAtTime(f0, time);
    osc2.frequency.exponentialRampToValueAtTime(freq, time + glide);
  } else {
    osc1.frequency.setValueAtTime(freq, time);
    osc2.frequency.setValueAtTime(freq, time);
  }

  let lfo: OscillatorNode | null = null;
  if (opts.vibrato && dur >= 0.35) {
    lfo = ctx.createOscillator();
    const lfoGain = ctx.createGain();
    lfo.type = 'sine';
    lfo.frequency.setValueAtTime(5.1, time);
    lfoGain.gain.setValueAtTime(0.0001, time);
    lfoGain.gain.linearRampToValueAtTime(7.5, time + Math.min(0.28, dur * 0.5));
    lfo.connect(lfoGain);
    lfoGain.connect(osc1.detune);
    lfoGain.connect(osc2.detune);
  }

  const cutoff = Math.min(2400, opts.cutoff ?? 1650);
  lp.type = 'lowpass';
  lp.frequency.setValueAtTime(cutoff, time);
  lp.frequency.exponentialRampToValueAtTime(Math.max(420, cutoff * 0.46), time + dur);
  lp.Q.setValueAtTime(0.95, time);

  const atk = opts.attack ?? 0.018;
  gain.gain.setValueAtTime(0.0001, time);
  gain.gain.linearRampToValueAtTime(vol, time + atk);
  gain.gain.setValueAtTime(vol * 0.84, time + Math.max(atk + 0.015, dur * 0.65));
  gain.gain.exponentialRampToValueAtTime(0.0006, time + dur);

  osc1.connect(lp);
  osc2.connect(osc2Gain);
  osc2Gain.connect(lp);
  lp.connect(gain);
  connectWithSends(ctx, gain, bus, time, opts.space ?? 0.42, opts.slap ?? 0.22);

  osc1.start(time);
  osc2.start(time);
  lfo?.start(time);
  osc1.stop(time + dur + 0.04);
  osc2.stop(time + dur + 0.04);
  lfo?.stop(time + dur + 0.04);
}

// ============================================================================
// DISTINCT WASTELAND BIOME & BOSS COMPOSITIONS (GROOVE, PHRASING & RESTS)
// ============================================================================

interface BossThemeConfig {
  bpm: number;
  rootMidi: number;
  swing: number;
  useGritGuitar: boolean;
  useAnvil: boolean;
  useBrassPad: boolean;
  riffA: ReadonlyArray<number | null>;
  riffB: ReadonlyArray<number | null>;
  leadCalls: Readonly<Record<number, { iv: number; len: number; slide?: number }>>;
}

function createBossTheme(cfg: BossThemeConfig): ThemeDefinition {
  const { bpm, rootMidi, swing, useGritGuitar, useAnvil, useBrassPad, riffA, riffB, leadCalls } = cfg;
  return {
    bpm,
    steps: 64, // 4 full bars with A/B tension & cadence turnaround
    swing,
    stepFn: (ctx, bus, time, step, stepDur) => {
      const bar = Math.floor(step / 16);
      const local = step % 16;

      // Driving rock-western boss drums with breathing pocket & bar-4 fill
      if (local === 0 || local === 6 || local === 10 || (bar % 2 === 1 && local === 14)) {
        playKick(ctx, bus, time, local === 0 ? 0.42 : 0.33, 132, 0.15);
      }
      if (local === 4 || local === 12) {
        playSnare(ctx, bus, time, 0.24, 192, 0.14);
        if (useAnvil && bar % 2 === 0 && local === 12) {
          playAnvilTap(ctx, bus, time, midiToFreq(rootMidi + 31), 0.075, 0.15);
        }
      } else if (bar === 3 && (local === 14 || local === 15)) {
        playTom(ctx, bus, time, 0.22, local === 14 ? 124 : 96, 58, 0.18);
      }
      if (local % 2 === 0) {
        playShaker(ctx, bus, time, local % 4 === 2 ? 0.068 : 0.042, local === 14 && bar !== 3);
      }

      // Grounded warm-driven boss bass & optional palm-muted grit guitar doubling
      const pat = bar < 3 ? (bar % 2 === 0 ? riffA : riffB) : riffB;
      const barShift = bar === 2 ? 5 : bar === 3 ? (local < 8 ? 3 : 7) : 0;
      const iv = pat[local];
      if (iv !== null && iv !== undefined) {
        const accented = local === 0 || local === 6 || local === 10;
        const bassMidi = rootMidi + iv + (bar >= 2 && local < 12 ? barShift - (iv >= 7 ? 7 : 0) : 0);
        playWarmBass(ctx, bus, time, bassMidi, accented ? 0.28 : 0.21, stepDur * 1.65, {
          sawMix: 0.36,
          cutoff: accented ? 780 : 540,
          resonance: 1.4,
          drive: 1.9,
        });
        if (useGritGuitar) {
          playGuitar(ctx, bus, time, bassMidi + 12, accented ? 0.18 : 0.12, stepDur * (accented ? 2.6 : 1.3), {
            tone: 'grit',
            palmMute: !accented,
            space: 0.18,
            slap: 0.24,
            pan: -0.18,
          });
        }
      }

      // Dramatic dark minor orchestral-synth pad swelling on bar changes
      if (local === 0) {
        const shift = bar === 2 ? 5 : bar === 3 ? 7 : 0;
        const third = bar === 3 ? 4 : 3;
        const chord = [rootMidi + 12 + shift, rootMidi + 12 + shift + third, rootMidi + 19 + shift];
        playWarmPad(ctx, bus, time, chord, useBrassPad ? 0.115 : 0.075, stepDur * 15, {
          sawBlend: useBrassPad ? 0.34 : 0.18,
          cutoff: useBrassPad ? 1180 : 860,
          attack: useBrassPad ? 0.09 : 0.22,
          space: 0.48,
        });
      }

      // Phrased heroic/ominous melodic hook (with open rests so combat breathes)
      const call = leadCalls[step];
      if (call) {
        const note = rootMidi + 24 + call.iv;
        const slideFrom = call.slide !== undefined ? rootMidi + 24 + call.slide : undefined;
        if (useGritGuitar && !useBrassPad) {
          playGuitar(ctx, bus, time, note, 0.22, stepDur * call.len, {
            tone: 'twang',
            slideFrom,
            cutoff: 2700,
            space: 0.34,
            slap: 0.44,
            pan: 0.16,
          });
        } else {
          playWarmSynthLead(ctx, bus, time, note, 0.145, stepDur * call.len, {
            sawMix: 0.38,
            cutoff: 1750,
            slideFrom,
            vibrato: call.len >= 4,
            space: 0.44,
            slap: 0.22,
          });
        }
      }
    },
  };
}

const THEMES: Record<SynthMusicThemeId, ThemeDefinition> = {
  // 1. Title & Campfire: Lonely, moody slow dusty acoustic western fingerpicking in D minor (8 bars, 82 BPM)
  campfire: {
    bpm: 82,
    steps: 128,
    swing: 0.1,
    stepFn: (ctx, bus, time, step, stepDur) => {
      const bar = Math.floor(step / 16);
      const local = step % 16;

      // Dm9 -> C6 -> Bbmaj7 -> A7sus4 | Dm9 -> Fmaj7 -> Gm7 -> Asus4
      const bassRoots = [38, 36, 34, 33, 38, 41, 43, 33] as const;
      const bassFifths = [45, 43, 41, 40, 45, 48, 38, 40] as const;
      const voicings: readonly (readonly number[])[] = [
        [50, 57, 62, 64, 65], // Dm9
        [48, 55, 60, 62, 64], // C6/9
        [46, 53, 57, 62, 65], // Bbmaj7
        [45, 52, 57, 62, 61], // A7sus4 -> A
        [50, 57, 62, 65, 69], // Dm
        [48, 53, 57, 60, 64], // Fmaj7
        [46, 55, 58, 62, 65], // Gm7
        [45, 52, 57, 60, 62], // Asus4/Am
      ];

      // Soft distant desert night pad entering subtly every 2 bars
      if (local === 0 && bar % 2 === 0) {
        const v = voicings[bar]!;
        playWarmPad(ctx, bus, time, [v[0]!, v[1]!, v[2]!], 0.052, stepDur * 30, {
          cutoff: 640,
          attack: 0.72,
          space: 0.72,
        });
      }

      // Warm sparse acoustic upright bass on beat 1 and gentle pickup before next chord
      if (local === 0) {
        playWarmBass(ctx, bus, time, bassRoots[bar]!, 0.21, stepDur * 8.5, {
          cutoff: 320,
          attack: 0.022,
        });
      } else if (local === 10 && bar % 2 === 1) {
        playWarmBass(ctx, bus, time, bassFifths[bar]!, 0.13, stepDur * 4.5, {
          cutoff: 290,
          attack: 0.02,
        });
      }

      // Unhurried Travis-inspired dusty bronze acoustic guitar arpeggio (plenty of natural ring & space)
      const arpPattern: Readonly<Record<number, { idx: number; vel: number; len: number; pan: number }>> = {
        0: { idx: 0, vel: 0.21, len: 6.5, pan: -0.14 },
        3: { idx: 1, vel: 0.14, len: 4.8, pan: -0.04 },
        6: { idx: 2, vel: 0.16, len: 5.2, pan: 0.08 },
        8: { idx: 3, vel: 0.13, len: 4.5, pan: 0.16 },
        11: { idx: 1, vel: 0.12, len: 4.0, pan: -0.06 },
        14: { idx: 2, vel: 0.13, len: 3.4, pan: 0.1 },
      };
      const slot = arpPattern[local];
      if (slot && !(bar === 7 && local >= 11)) {
        const chord = voicings[bar]!;
        const note = chord[slot.idx % chord.length]!;
        playGuitar(ctx, bus, time, note, slot.vel, stepDur * slot.len, {
          tone: 'acoustic',
          cutoff: 2550,
          space: 0.44,
          slap: 0.16,
          pan: slot.pan,
        });
      }

      // Lonely whistling-horizon acoustic melody notes with gentle slides & open resting bars
      const melody: Readonly<Record<number, { n: number; s?: number; len: number }>> = {
        4: { n: 69, s: 67, len: 6.5 },
        12: { n: 65, len: 4.5 },
        18: { n: 67, len: 5.5 },
        26: { n: 64, len: 5.5 },
        36: { n: 65, s: 64, len: 6.0 },
        44: { n: 62, len: 5.0 },
        52: { n: 64, len: 7.0 },
        68: { n: 72, s: 69, len: 6.5 },
        76: { n: 69, len: 5.0 },
        84: { n: 67, len: 5.5 },
        92: { n: 65, len: 4.5 },
        100: { n: 62, s: 60, len: 7.0 },
        112: { n: 64, len: 9.0 },
      };
      const mel = melody[step];
      if (mel) {
        playGuitar(ctx, bus, time, mel.n, 0.2, stepDur * mel.len, {
          tone: 'acoustic',
          slideFrom: mel.s,
          slideSec: 0.085,
          cutoff: 2800,
          space: 0.56,
          slap: 0.26,
          pan: 0.18,
        });
      }

      // Soft warm muted heartbeat pulse only in the second half (bars 5..8)
      if (bar >= 4) {
        if (local === 0) {
          playKick(ctx, bus, time, 0.13, 86, 0.18);
        }
        if (local === 8 && bar < 7) {
          playRim(ctx, bus, time, 0.055);
        }
        if (local === 4 || local === 12) {
          playShaker(ctx, bus, time, 0.028, false);
        }
      }
    },
  },

  // 2. Desert (1-1..1-3): Swampy mid-tempo D Dorian / minor blues western-rock groove (8 bars, 112 BPM)
  desert: {
    bpm: 112,
    steps: 128,
    swing: 0.16,
    stepFn: (ctx, bus, time, step, stepDur) => {
      const bar = Math.floor(step / 16);
      const local = step % 16;

      // Loose dusty western-rock drum swing (punchy kick, dry woody snare, ghost rimshot, soft shaker)
      if (local === 0 || local === 6 || local === 10 || (bar % 4 === 3 && local === 14)) {
        playKick(ctx, bus, time, local === 0 ? 0.38 : 0.29, 120, 0.16);
      }
      if (local === 4 || local === 12) {
        playSnare(ctx, bus, time, 0.21, 178, 0.14);
      } else if (local === 7 || (bar % 2 === 1 && local === 15)) {
        playRim(ctx, bus, time, 0.075);
      }
      if (local % 2 === 0) {
        playShaker(ctx, bus, time, local % 4 === 2 ? 0.068 : 0.04, local === 14 && bar % 2 === 0);
      }

      // Swampy D Dorian / minor blues rolling bass (Dm7 -> Dm7 -> G7 -> F/A7 turnaround)
      const bassDmA: ReadonlyArray<number | null> = [38, null, null, 41, 43, null, 41, null, 38, null, 36, null, 38, null, null, null];
      const bassDmB: ReadonlyArray<number | null> = [38, null, 38, 41, 43, 44, 43, null, 41, null, 38, null, 36, null, 38, null];
      const bassG7: ReadonlyArray<number | null> = [43, null, null, 46, 47, null, 45, null, 43, null, 41, null, 38, null, null, null];
      const bassTurn: ReadonlyArray<number | null> = [41, null, null, 41, 40, null, 38, null, 33, null, 36, null, 38, null, 36, null];
      const bassRow =
        bar % 4 === 0 ? bassDmA : bar % 4 === 1 ? bassDmB : bar % 4 === 2 ? bassG7 : bassTurn;
      const bNote = bassRow[local];
      if (bNote !== null && bNote !== undefined) {
        playWarmBass(ctx, bus, time, bNote, local === 0 ? 0.28 : 0.22, stepDur * 2.1, {
          sawMix: 0.2,
          cutoff: 520,
          resonance: 1.1,
          drive: 1.35,
          slideFrom: local === 4 ? bNote - 2 : undefined,
        });
      }

      // Syncopated dry acoustic-resonator chop comping on offbeats (gives irresistible desert strut!)
      const chopBar = bar % 4;
      if (local === 2 || local === 10) {
        const dyad =
          chopBar === 2 ? [55, 59] : chopBar === 3 && local === 10 ? [52, 57] : [50, 57];
        for (let k = 0; k < dyad.length; k++) {
          playGuitar(ctx, bus, time + k * 0.014, dyad[k]!, 0.13, stepDur * 1.9, {
            tone: 'acoustic',
            palmMute: local === 2,
            cutoff: 2200,
            space: 0.22,
            slap: 0.2,
            pan: -0.24,
          });
        }
      }

      // Warm dusty organ-like heat-shimmer pad blooming underneath the B-half (bars 5..8)
      if (bar >= 4 && local === 0) {
        const pads: readonly (readonly number[])[] = [
          [50, 57, 60, 65], // Dm7
          [50, 57, 62, 64], // Dm9
          [47, 53, 55, 62], // G7
          [45, 52, 55, 60], // Am7
        ];
        playWarmPad(ctx, bus, time, pads[bar - 4]!, 0.068, stepDur * 15, {
          cutoff: 820,
          attack: 0.28,
          space: 0.48,
        });
      }

      // Catchy twangy Karplus-Strong slide guitar lead with call-and-response phrasing & rests
      const lead: Readonly<Record<number, { n: number; s?: number; len: number; vel?: number }>> = {
        // Bar 1 call (D Dorian hook with blue-note bend)
        2: { n: 62, s: 60, len: 2.6 },
        5: { n: 65, len: 2.4 },
        8: { n: 67, s: 65, len: 2.2 },
        10: { n: 68, len: 1.8, vel: 0.2 },
        12: { n: 65, len: 3.4 },
        // Bar 2 breathing answer (leaves beats 3-4 open)
        18: { n: 62, len: 4.5 },
        24: { n: 60, s: 62, len: 3.6, vel: 0.19 },
        // Bar 3 Dorian B-natural lift over G7
        34: { n: 69, s: 67, len: 2.8 },
        38: { n: 71, s: 69, len: 3.2 },
        42: { n: 69, len: 2.2 },
        45: { n: 65, len: 3.0 },
        // Bar 4 dusty turnaround tag
        50: { n: 67, s: 65, len: 2.6 },
        54: { n: 65, len: 2.2 },
        58: { n: 62, len: 5.0 },
        // Bar 5-6 higher canyon refrain
        66: { n: 74, s: 72, len: 3.2, vel: 0.23 },
        72: { n: 72, len: 2.4 },
        76: { n: 69, len: 4.2 },
        86: { n: 67, s: 68, len: 2.6 },
        90: { n: 65, len: 2.8 },
        94: { n: 62, len: 4.0 },
        // Bar 7-8 cool swagger resolve with room to loop cleanly
        98: { n: 67, s: 65, len: 2.6 },
        102: { n: 71, s: 69, len: 3.8 },
        108: { n: 69, len: 3.4 },
        114: { n: 65, len: 2.8 },
        118: { n: 64, len: 2.2 },
        120: { n: 62, len: 6.2 },
      };
      const hit = lead[step];
      if (hit) {
        playGuitar(ctx, bus, time, hit.n, hit.vel ?? 0.225, stepDur * hit.len, {
          tone: 'twang',
          slideFrom: hit.s,
          slideSec: 0.06,
          cutoff: 2950,
          space: 0.34,
          slap: 0.46,
          pan: 0.2,
        });
      }
    },
  },

  // 3. Sewers (2-1): Moody dark subterranean dub-bass + misty pads + echoing drips (4 bars, 92 BPM)
  sewers: {
    bpm: 92,
    steps: 64,
    swing: 0.08,
    stepFn: (ctx, bus, time, step, stepDur) => {
      const bar = Math.floor(step / 16);
      const local = step % 16;
      const roots = [36, 34, 32, 31] as const; // C2 -> Bb1 -> Ab1 -> G1

      // Deep muffled pipe thump & sparse rim
      if (local === 0 || (bar % 2 === 1 && local === 10)) {
        playKick(ctx, bus, time, 0.3, 88, 0.24);
      }
      if (local === 8) {
        playSnare(ctx, bus, time, 0.13, 138, 0.18);
      }
      if (local === 6 || local === 14) {
        playRim(ctx, bus, time, 0.065);
      }
      if (local % 4 === 2) {
        playShaker(ctx, bus, time, 0.032, false);
      }

      // Moody dub-style warm low sub bassline with space
      const bassSlots: Readonly<Record<number, number>> = { 0: 0, 3: 0, 6: 7, 10: 3, 13: 0 };
      const bOff = bassSlots[local];
      if (bOff !== undefined && !(bar === 3 && local === 13)) {
        playWarmBass(ctx, bus, time, roots[bar]! + bOff, local === 0 ? 0.27 : 0.18, stepDur * 2.5, {
          sawMix: 0.08,
          cutoff: local === 0 ? 390 : 310,
          resonance: 1.5,
        });
      }

      // Damp brooding subterranean pad
      if (local === 0) {
        const pads: readonly (readonly number[])[] = [
          [48, 51, 55, 62], // Cm9
          [46, 51, 55, 60], // Cm7/Bb
          [44, 51, 55, 60], // Abmaj7
          [43, 48, 53, 55], // Gsus4
        ];
        playWarmPad(ctx, bus, time, pads[bar]!, 0.088, stepDur * 15.5, {
          cutoff: 620,
          attack: 0.42,
          space: 0.68,
        });
      }

      // Sparse muted nylon/acoustic hollow shadow notes
      const plucks: Readonly<Record<number, number>> = { 4: 60, 12: 63, 22: 62, 36: 58, 44: 55, 52: 59 };
      if (plucks[step] !== undefined) {
        playGuitar(ctx, bus, time, plucks[step]!, 0.13, stepDur * 4.2, {
          tone: 'acoustic',
          cutoff: 1450,
          space: 0.58,
          slap: 0.36,
          pan: -0.25,
        });
      }

      // Echoing stereo tunnel water drips tuned to C natural minor
      const drips: Readonly<Record<number, { n: number; pan: number }>> = {
        2: { n: 75, pan: 0.48 },
        11: { n: 72, pan: -0.42 },
        19: { n: 79, pan: 0.36 },
        30: { n: 74, pan: -0.5 },
        39: { n: 75, pan: 0.45 },
        47: { n: 70, pan: -0.35 },
        56: { n: 72, pan: 0.38 },
      };
      const d = drips[step];
      if (d) {
        playEchoDrip(ctx, bus, time, d.n, 0.082, d.pan);
      }
    },
  },

  // 4. Scrapyard (3-1..3-3): Gritty driving industrial-western grunge groove in F# minor (8 bars, 120 BPM)
  scrapyard: {
    bpm: 120,
    steps: 128,
    swing: 0.09,
    stepFn: (ctx, bus, time, step, stepDur) => {
      const bar = Math.floor(step / 16);
      const local = step % 16;

      // Heavy industrial-western stomp
      if (local === 0 || local === 3 || local === 8 || (bar % 2 === 1 && local === 11)) {
        playKick(ctx, bus, time, local === 0 ? 0.4 : 0.32, 134, 0.145);
      }
      if (local === 4 || local === 12) {
        playSnare(ctx, bus, time, 0.23, 198, 0.13);
      }
      // Subtle warm resonant pipe/scrap strikes (replaces harsh square FM clangs)
      if (local === 12 && bar % 2 === 0) {
        playAnvilTap(ctx, bus, time, 440, 0.075, 0.16);
      } else if (local === 6 || (bar === 3 && local === 14) || (bar === 7 && local === 14)) {
        playAnvilTap(ctx, bus, time, bar % 2 === 0 ? 554.37 : 659.25, 0.055, 0.11);
      }
      if (local % 2 === 0) {
        playShaker(ctx, bus, time, local % 4 === 2 ? 0.062 : 0.036, local === 10);
      }

      // Driving F#m -> A -> D -> C#7 grunge-western bass & palm-muted grit guitar chug
      const riffFm: ReadonlyArray<number | null> = [42, null, 42, 45, null, 42, 47, null, 42, null, 40, null, 45, null, 42, null];
      const riffLift: ReadonlyArray<number | null> = [45, null, 45, 47, null, 49, 47, null, 38, null, 38, 42, null, 40, 37, null];
      const phrase = bar % 4 < 2 ? riffFm : bar % 4 === 2 ? riffLift : [38, null, 42, null, 45, null, 42, null, 37, null, 40, null, 41, null, null, null];
      const note = phrase[local];
      if (note !== null && note !== undefined) {
        const accent = local === 0 || local === 6 || local === 12;
        playWarmBass(ctx, bus, time, note, accent ? 0.27 : 0.21, stepDur * 1.55, {
          sawMix: 0.34,
          cutoff: accent ? 760 : 520,
          resonance: 1.5,
          drive: 2.0,
        });
        playGuitar(ctx, bus, time, note + 12, accent ? 0.175 : 0.115, stepDur * (accent ? 2.5 : 1.25), {
          tone: 'grit',
          palmMute: !accent,
          cutoff: 2050,
          space: 0.2,
          slap: 0.22,
          pan: -0.22,
        });
      }

      // Rusty low pad tension in bars 5..8
      if (bar >= 4 && local === 0) {
        const chords: readonly (readonly number[])[] = [
          [54, 57, 61],
          [54, 59, 61],
          [57, 61, 64],
          [50, 54, 57],
        ];
        playWarmPad(ctx, bus, time, chords[bar - 4]!, 0.068, stepDur * 14.5, {
          sawBlend: 0.2,
          cutoff: 780,
          attack: 0.24,
          space: 0.4,
        });
      }

      // Grit-twang western lead riffs answered across 8 bars with crisp rests
      const lead: Readonly<Record<number, { n: number; s?: number; len: number }>> = {
        2: { n: 66, s: 64, len: 3.0 },
        9: { n: 69, len: 3.2 },
        20: { n: 71, s: 69, len: 2.8 },
        24: { n: 69, len: 2.6 },
        28: { n: 66, len: 3.8 },
        34: { n: 73, s: 71, len: 3.4 },
        40: { n: 71, len: 2.6 },
        44: { n: 69, len: 3.6 },
        56: { n: 68, len: 5.0 },
        66: { n: 66, s: 64, len: 2.6 },
        70: { n: 69, len: 2.4 },
        74: { n: 73, s: 71, len: 4.2 },
        88: { n: 71, len: 3.0 },
        92: { n: 69, len: 3.2 },
        98: { n: 76, s: 73, len: 4.0 },
        104: { n: 73, len: 3.0 },
        112: { n: 71, s: 69, len: 3.6 },
        120: { n: 68, len: 5.5 },
      };
      const hit = lead[step];
      if (hit) {
        playGuitar(ctx, bus, time, hit.n, 0.195, stepDur * hit.len, {
          tone: 'twang',
          slideFrom: hit.s,
          cutoff: 2550,
          space: 0.3,
          slap: 0.38,
          pan: 0.22,
        });
      }
    },
  },

  // 5. Crystal Caves (4-1 & Vault): Shimmering crystalline Karplus-Strong plucks + velvety drone (4 bars, 88 BPM)
  caves: {
    bpm: 88,
    steps: 64,
    swing: 0.06,
    stepFn: (ctx, bus, time, step, stepDur) => {
      const bar = Math.floor(step / 16);
      const local = step % 16;
      const roots = [31, 29, 27, 26] as const; // G1 -> F1 -> Eb1 -> D1

      // Deep breathing cavern sub swell
      if (local === 0 || local === 8) {
        playWarmBass(ctx, bus, time, roots[bar]! + (local === 8 ? 12 : 0), local === 0 ? 0.24 : 0.14, stepDur * 7.5, {
          cutoff: 300,
          attack: 0.04,
        });
      }

      // Lush glowing harmonic cavern pad
      if (local === 0) {
        const pads: readonly (readonly number[])[] = [
          [55, 58, 62, 69], // Gm9
          [53, 57, 60, 67], // Fadd9
          [51, 55, 58, 65], // Ebadd9
          [50, 55, 57, 62], // Dsus4
        ];
        playWarmPad(ctx, bus, time, pads[bar]!, 0.095, stepDur * 15.8, {
          cutoff: 1120,
          attack: 0.46,
          space: 0.74,
        });
      }

      // Cascading crystalline Karplus-Strong plucks with airy syncopation & stereo shimmer
      const crystalBars: readonly (readonly (number | null)[])[] = [
        [67, null, 70, 74, null, null, 77, null, 74, null, 70, null, null, 69, null, null],
        [65, null, 69, 72, null, null, 74, null, 72, null, 69, null, null, null, 67, null],
        [63, null, 67, 70, null, null, 74, null, 70, null, 67, null, null, 65, null, null],
        [62, null, 67, 69, null, null, 72, null, 69, null, null, 66, null, null, 74, null],
      ];
      const cNote = crystalBars[bar]![local];
      if (cNote !== null && cNote !== undefined) {
        const pan = ((step % 5) - 2) * 0.22;
        playGuitar(ctx, bus, time, cNote, 0.165, stepDur * 5.2, {
          tone: 'crystal',
          cutoff: 3600,
          space: 0.66,
          slap: 0.36,
          pan,
        });
      }

      // Occasional distant resonant bell halo on bar lift
      if (local === 6) {
        const chimes = [81, 79, 77, 74] as const;
        playSoftBell(ctx, bus, time, chimes[bar]!, 0.068, 1.45, bar % 2 === 0 ? 0.35 : -0.35);
      }

      // Soft distant cavern tom heartbeat
      if (local === 0 || local === 12) {
        playTom(ctx, bus, time, local === 0 ? 0.19 : 0.12, 82, 52, 0.32);
      }
    },
  },

  // 6. Frozen City (5-1..5-3): Spacious icy twilight bells/pad + warm pulsing 8th bass (8 bars, 104 BPM)
  frozen: {
    bpm: 104,
    steps: 128,
    swing: 0.04,
    stepFn: (ctx, bus, time, step, stepDur) => {
      const bar = Math.floor(step / 16);
      const local = step % 16;

      // Crisp restrained winter beat
      if (local === 0 || local === 6 || (bar % 2 === 1 && local === 10)) {
        playKick(ctx, bus, time, 0.3, 108, 0.17);
      }
      if (local === 4 || local === 12) {
        playSnare(ctx, bus, time, 0.165, 202, 0.15);
      }
      if (local % 2 === 1) {
        playShaker(ctx, bus, time, local % 4 === 3 ? 0.05 : 0.03, local === 15 && bar % 2 === 1);
      }

      // Pulsing warm muted analog bass (Am -> F -> Dm -> E7sus4) with gentle breathing bar sweep
      const roots = [33, 29, 38, 40, 33, 29, 36, 40] as const;
      if (local % 2 === 0 && !(bar === 7 && local >= 12)) {
        const oct = local === 6 || local === 14 ? 12 : 0;
        const swell = 420 + Math.sin((step / 32) * Math.PI) * 200;
        playWarmBass(ctx, bus, time, roots[bar]! + oct, local % 4 === 0 ? 0.22 : 0.15, stepDur * 1.6, {
          sawMix: 0.18,
          cutoff: swell,
          resonance: 1.2,
        });
      }

      // Wide cold twilight pad bed
      if (local === 0) {
        const pads: readonly (readonly number[])[] = [
          [57, 60, 64, 71], // Am9
          [53, 57, 60, 64], // Fmaj7
          [50, 57, 60, 64], // Dm9
          [52, 57, 59, 64], // E7sus4
          [57, 60, 64, 67], // Am7
          [53, 57, 60, 67], // Fadd9
          [55, 60, 64, 67], // C/G
          [52, 56, 59, 64], // E
        ];
        playWarmPad(ctx, bus, time, pads[bar]!, 0.088, stepDur * 15.5, {
          cutoff: 1050,
          attack: 0.36,
          space: 0.68,
        });
      }

      // Sparse delicate icy bell sparks (generous silence & reverb tail — zero fatigue)
      const bellSeq: Readonly<Record<number, { n: number; pan: number }>> = {
        0: { n: 76, pan: -0.3 },
        6: { n: 72, pan: 0.28 },
        12: { n: 79, pan: -0.15 },
        18: { n: 76, pan: 0.32 },
        26: { n: 72, pan: -0.25 },
        32: { n: 74, pan: 0.22 },
        38: { n: 69, pan: -0.32 },
        44: { n: 72, pan: 0.18 },
        50: { n: 71, pan: -0.2 },
        58: { n: 76, pan: 0.3 },
        64: { n: 81, pan: -0.26 },
        70: { n: 76, pan: 0.26 },
        76: { n: 79, pan: -0.18 },
        84: { n: 77, pan: 0.3 },
        90: { n: 76, pan: -0.22 },
        96: { n: 72, pan: 0.2 },
        104: { n: 74, pan: -0.28 },
        112: { n: 71, pan: 0.24 },
      };
      const bell = bellSeq[step];
      if (bell) {
        playSoftBell(ctx, bus, time, bell.n, 0.088, 1.35, bell.pan);
      }

      // Soft clean melancholic synth melody entering over bars 5..8
      const frozenLead: Readonly<Record<number, { n: number; s?: number; len: number }>> = {
        66: { n: 69, s: 67, len: 7.5 },
        76: { n: 72, len: 5.5 },
        82: { n: 69, len: 6.5 },
        96: { n: 67, s: 69, len: 7.5 },
        106: { n: 64, len: 5.5 },
        114: { n: 68, len: 9.0 },
      };
      const fl = frozenLead[step];
      if (fl) {
        playWarmSynthLead(ctx, bus, time, fl.n, 0.105, stepDur * fl.len, {
          sawMix: 0.08,
          cutoff: 1450,
          slideFrom: fl.s,
          attack: 0.055,
          vibrato: true,
          space: 0.62,
          slap: 0.2,
        });
      }
    },
  },

  // 7. Labs (6-1): Eerie pulsing dark sci-fi analog synth in E Phrygian / minor (4 bars, 102 BPM)
  labs: {
    bpm: 102,
    steps: 64,
    swing: 0.03,
    stepFn: (ctx, bus, time, step, stepDur) => {
      const bar = Math.floor(step / 16);
      const local = step % 16;

      // Minimal tense mechanical heartbeat percussion
      if (local === 0 || local === 8 || (bar === 3 && local === 14)) {
        playKick(ctx, bus, time, 0.31, 104, 0.15);
      }
      if (local === 4 || local === 12) {
        playRim(ctx, bus, time, 0.09);
      }
      if (local === 12 && bar % 2 === 1) {
        playSnare(ctx, bus, time, 0.13, 210, 0.095);
      }
      if (local % 2 === 0) {
        playShaker(ctx, bus, time, local % 4 === 0 ? 0.044 : 0.025, false);
      }

      // Hypnotic warm pulsing analog sequence with deliberate rests (tamed resonance — zero screech)
      const seq: ReadonlyArray<number | null> = [40, 40, null, 47, 41, null, 40, null, 40, null, 43, 47, 46, null, 41, null];
      const shift = bar === 2 ? -2 : bar === 3 ? 1 : 0;
      const bMidi = seq[local];
      if (bMidi !== null && bMidi !== undefined) {
        const sweep = 360 + Math.sin((step / 64) * Math.PI * 2) * 210 + (local % 4 === 0 ? 150 : 0);
        playWarmBass(ctx, bus, time, bMidi + shift, local % 4 === 0 ? 0.24 : 0.17, stepDur * 1.4, {
          sawMix: 0.32,
          cutoff: sweep,
          resonance: 1.9,
          drive: 1.3,
        });
      }

      // Unsettling eerie suspended synth bed
      if (local === 0) {
        const pads: readonly (readonly number[])[] = [
          [52, 55, 59, 64], // Em
          [52, 53, 59, 64], // Em(b9) tension
          [50, 55, 57, 62], // Dsus4
          [51, 55, 59, 63], // D#aug eerie veil
        ];
        playWarmPad(ctx, bus, time, pads[bar]!, 0.09, stepDur * 15.2, {
          sawBlend: 0.22,
          cutoff: 760,
          attack: 0.34,
          space: 0.64,
        });
      }

      // Soft hypnotic telemetry pings & echoing eerie analog melody
      const echoes: Readonly<Record<number, { n: number; s?: number; len: number }>> = {
        6: { n: 67, len: 3.5 },
        14: { n: 65, len: 3.0 },
        24: { n: 64, s: 65, len: 4.5 },
        38: { n: 69, len: 3.2 },
        46: { n: 67, len: 3.2 },
        54: { n: 71, s: 69, len: 5.5 },
      };
      const ec = echoes[step];
      if (ec) {
        playWarmSynthLead(ctx, bus, time, ec.n, 0.1, stepDur * ec.len, {
          sawMix: 0.16,
          cutoff: 1320,
          slideFrom: ec.s,
          attack: 0.03,
          space: 0.6,
          slap: 0.42,
        });
      }
      if (local === 3 && bar % 2 === 0) {
        playSoftBell(ctx, bus, time, bar === 0 ? 79 : 83, 0.055, 0.65, bar === 0 ? 0.4 : -0.4);
      }
    },
  },

  // 8. Palace (7-1..7-3): Dramatic heavy minor orchestral-synth drive in C minor (8 bars, 108 BPM)
  palace: {
    bpm: 108,
    steps: 128,
    swing: 0.04,
    stepFn: (ctx, bus, time, step, stepDur) => {
      const bar = Math.floor(step / 16);
      const local = step % 16;

      // Solemn heavy marching timpani/kick + disciplined snare cadence
      if (local === 0 || local === 8 || (bar % 2 === 1 && local === 12)) {
        playKick(ctx, bus, time, 0.38, 110, 0.22);
        if (local === 0) {
          playTom(ctx, bus, time, 0.22, 98, 56, 0.34);
        }
      }
      if (local === 4 || local === 12) {
        playSnare(ctx, bus, time, local === 4 ? 0.2 : 0.15, 184, 0.14);
      } else if (bar % 2 === 1 && (local === 14 || local === 15)) {
        playSnare(ctx, bus, time, 0.095, 190, 0.09);
      }
      if (local % 4 === 2) {
        playShaker(ctx, bus, time, 0.042, false);
      }

      // Cm -> Abmaj7 -> Fm7 -> G | Cm -> Eb -> Fm7 -> Gsus4/G
      const roots = [36, 32, 29, 31, 36, 39, 29, 31] as const;
      const chords: readonly (readonly number[])[] = [
        [48, 55, 60, 63, 67], // Cm
        [44, 51, 56, 60, 67], // Abmaj7
        [41, 48, 53, 56, 60], // Fm7
        [43, 50, 55, 59, 62], // G
        [48, 55, 60, 63, 72], // Cm (octave lift)
        [51, 55, 58, 63, 67], // Eb
        [41, 48, 53, 56, 63], // Fm7
        [43, 50, 55, 59, 65], // G7
      ];

      // Broad orchestral-synth brass/organ swell
      if (local === 0 || (bar >= 4 && local === 8)) {
        playWarmPad(ctx, bus, time, chords[bar]!, local === 0 ? 0.115 : 0.085, stepDur * (bar >= 4 ? 7.9 : 15.4), {
          sawBlend: 0.3,
          cutoff: bar >= 4 ? 1280 : 1040,
          attack: 0.09,
          space: 0.56,
        });
      }

      // Authoritative driving minor bass pedal
      if (local % 4 === 0 || local === 14) {
        playWarmBass(ctx, bus, time, roots[bar]!, local === 0 ? 0.29 : 0.22, stepDur * 2.8, {
          sawMix: 0.3,
          cutoff: 620,
          resonance: 1.2,
          drive: 1.45,
        });
      }

      // Dramatic deep baritone guitar accent answering beat 1
      if (local === 6 || local === 10) {
        const c = chords[bar]!;
        playGuitar(ctx, bus, time, c[local === 6 ? 1 : 2]!, 0.135, stepDur * 3.0, {
          tone: 'grit',
          palmMute: true,
          cutoff: 1550,
          space: 0.34,
          slap: 0.2,
          pan: -0.22,
        });
      }

      // Regal tragic imperial melody with soaring sustained notes & phrase rests
      const motif: Readonly<Record<number, { n: number; s?: number; len: number }>> = {
        0: { n: 72, len: 5.5 },
        6: { n: 75, len: 2.2 },
        8: { n: 74, len: 3.8 },
        12: { n: 72, len: 3.6 },
        16: { n: 68, s: 70, len: 5.5 },
        22: { n: 72, len: 2.2 },
        24: { n: 75, len: 6.5 },
        32: { n: 77, s: 75, len: 5.5 },
        38: { n: 75, len: 2.2 },
        40: { n: 72, len: 6.0 },
        48: { n: 74, len: 5.5 },
        56: { n: 71, len: 6.5 },
        // Second 4-bar dramatic climb
        64: { n: 79, s: 75, len: 5.5 },
        70: { n: 77, len: 2.2 },
        72: { n: 75, len: 3.8 },
        76: { n: 74, len: 3.6 },
        80: { n: 75, len: 5.5 },
        86: { n: 74, len: 2.2 },
        88: { n: 70, len: 6.2 },
        96: { n: 72, s: 70, len: 5.2 },
        102: { n: 75, len: 2.2 },
        104: { n: 77, len: 5.8 },
        112: { n: 79, s: 77, len: 6.0 },
        120: { n: 74, len: 6.5 },
      };
      const m = motif[step];
      if (m) {
        playWarmSynthLead(ctx, bus, time, m.n, 0.14, stepDur * m.len, {
          sawMix: 0.34,
          cutoff: 1680,
          slideFrom: m.s,
          attack: 0.032,
          vibrato: true,
          space: 0.56,
          slap: 0.24,
        });
      }
    },
  },

  // 9. Distinct Boss Themes (warm high-energy western-grunge & dramatic orchestral-synth drives)
  boss1: createBossTheme({
    bpm: 134,
    rootMidi: 40, // Em — Big Bandit desert showdown
    swing: 0.13,
    useGritGuitar: true,
    useAnvil: false,
    useBrassPad: false,
    riffA: [0, null, 0, 3, 5, null, 3, null, 0, null, -2, null, 3, null, 0, null],
    riffB: [0, null, 3, null, 5, 6, 5, null, 3, null, 0, null, -2, null, 0, null],
    leadCalls: {
      2: { iv: 0, slide: -2, len: 2.8 },
      6: { iv: 3, len: 2.4 },
      10: { iv: 7, slide: 5, len: 4.5 },
      20: { iv: 6, len: 2.0 },
      22: { iv: 5, len: 2.2 },
      26: { iv: 3, len: 4.0 },
      34: { iv: 5, slide: 3, len: 2.8 },
      38: { iv: 7, len: 2.6 },
      42: { iv: 10, slide: 7, len: 4.5 },
      52: { iv: 7, len: 2.8 },
      56: { iv: 12, slide: 10, len: 6.0 },
    },
  }),
  boss2: createBossTheme({
    bpm: 138,
    rootMidi: 38, // Dm Phrygian — Big Dog scrapyard juggernaut
    swing: 0.08,
    useGritGuitar: true,
    useAnvil: true,
    useBrassPad: false,
    riffA: [0, 0, null, 1, null, 0, 7, null, 0, null, 5, null, 3, null, 1, null],
    riffB: [0, 0, null, 3, null, 5, 7, null, 8, null, 7, null, 5, 3, 1, null],
    leadCalls: {
      0: { iv: 0, len: 3.4 },
      6: { iv: 1, len: 2.4 },
      10: { iv: 7, len: 4.2 },
      18: { iv: 8, slide: 7, len: 3.0 },
      24: { iv: 5, len: 4.2 },
      32: { iv: 10, slide: 8, len: 3.6 },
      38: { iv: 7, len: 2.6 },
      42: { iv: 5, len: 4.0 },
      50: { iv: 3, len: 2.8 },
      54: { iv: 1, len: 2.8 },
      58: { iv: 0, len: 5.0 },
    },
  }),
  boss3: createBossTheme({
    bpm: 144,
    rootMidi: 42, // F#m — Lil' Hunter high-speed pursuit
    swing: 0.05,
    useGritGuitar: true,
    useAnvil: false,
    useBrassPad: true,
    riffA: [0, null, 12, null, 3, null, 7, null, 0, null, 10, null, 7, null, 5, null],
    riffB: [0, null, 12, null, 5, null, 7, 10, 7, null, 5, null, 3, null, 2, null],
    leadCalls: {
      2: { iv: 7, slide: 5, len: 3.0 },
      8: { iv: 12, len: 4.5 },
      16: { iv: 10, len: 2.8 },
      20: { iv: 7, len: 3.2 },
      26: { iv: 5, len: 4.0 },
      34: { iv: 12, slide: 10, len: 3.2 },
      40: { iv: 15, slide: 12, len: 4.8 },
      48: { iv: 14, len: 3.2 },
      54: { iv: 11, len: 6.5 },
    },
  }),
  boss4: createBossTheme({
    bpm: 136,
    rootMidi: 36, // Cm — The Krunked Throne solemn juggernaut
    swing: 0.03,
    useGritGuitar: false,
    useAnvil: false,
    useBrassPad: true,
    riffA: [0, null, 0, null, 7, null, 3, null, 0, null, 8, null, 7, null, 5, null],
    riffB: [0, null, 0, 3, 5, null, 7, null, 8, null, 7, null, 5, null, 11, null],
    leadCalls: {
      0: { iv: 12, len: 5.5 },
      6: { iv: 15, len: 2.4 },
      8: { iv: 14, len: 4.8 },
      16: { iv: 8, slide: 10, len: 5.0 },
      24: { iv: 12, len: 5.5 },
      32: { iv: 17, slide: 15, len: 5.5 },
      40: { iv: 15, len: 4.8 },
      48: { iv: 14, len: 5.2 },
      56: { iv: 11, len: 6.8 },
    },
  }),
  boss5: createBossTheme({
    bpm: 148,
    rootMidi: 37, // C#m — Throne II climactic harmonic-minor finale
    swing: 0.03,
    useGritGuitar: true,
    useAnvil: false,
    useBrassPad: true,
    riffA: [0, 0, null, 7, null, 12, 10, null, 8, null, 7, null, 3, null, 11, null],
    riffB: [0, 0, null, 8, null, 7, 5, null, 3, null, 5, null, 7, null, 11, 12],
    leadCalls: {
      0: { iv: 12, len: 4.0 },
      4: { iv: 15, len: 3.5 },
      8: { iv: 19, slide: 17, len: 5.5 },
      16: { iv: 17, len: 3.5 },
      20: { iv: 15, len: 3.5 },
      24: { iv: 14, len: 5.5 },
      32: { iv: 15, slide: 12, len: 4.0 },
      36: { iv: 19, len: 3.5 },
      40: { iv: 20, len: 5.5 },
      48: { iv: 19, len: 3.5 },
      52: { iv: 16, len: 3.5 },
      56: { iv: 12, len: 7.0 },
    },
  }),

  // 10. Boss Defeated / Throne Silence: Warm dusty settling haze + lingering acoustic harmonics
  boss_dead: {
    bpm: 74,
    steps: 64,
    stepFn: (ctx, bus, time, step, stepDur) => {
      if (step === 0) {
        playWarmPad(ctx, bus, time, [48, 55, 62], 0.068, stepDur * 30, {
          cutoff: 520,
          attack: 0.68,
          space: 0.78,
        });
      } else if (step === 32) {
        playWarmPad(ctx, bus, time, [46, 53, 60], 0.062, stepDur * 30, {
          cutoff: 480,
          attack: 0.68,
          space: 0.78,
        });
      }
      const notes: Readonly<Record<number, number>> = { 6: 67, 22: 63, 38: 65, 54: 60 };
      if (notes[step] !== undefined) {
        playGuitar(ctx, bus, time, notes[step]!, 0.135, stepDur * 8.5, {
          tone: 'acoustic',
          cutoff: 1950,
          space: 0.72,
          slap: 0.28,
        });
      }
    },
  },

  // 11. Game Over: Somber slow dusty acoustic farewell arpeggio (4 bars, 68 BPM, Am)
  game_over: {
    bpm: 68,
    steps: 64,
    stepFn: (ctx, bus, time, step, stepDur) => {
      const bar = Math.floor(step / 16);
      const local = step % 16;
      const roots = [33, 29, 38, 33] as const;
      const pads: readonly (readonly number[])[] = [
        [45, 52, 57, 60], // Am
        [41, 48, 53, 57], // Fmaj7
        [45, 50, 53, 57], // Dm
        [45, 52, 55, 59], // Am9
      ];
      if (local === 0) {
        playWarmPad(ctx, bus, time, pads[bar]!, 0.075, stepDur * 15.5, {
          cutoff: 560,
          attack: 0.48,
          space: 0.72,
        });
        playWarmBass(ctx, bus, time, roots[bar]!, 0.19, stepDur * 12, {
          cutoff: 270,
          attack: 0.03,
        });
      }
      const arp: Readonly<Record<number, number>> = { 0: 0, 4: 1, 8: 2, 12: 3 };
      if (arp[local] !== undefined) {
        const n = pads[bar]![arp[local]!]! + 12;
        playGuitar(ctx, bus, time, n, 0.155, stepDur * 6.5, {
          tone: 'acoustic',
          cutoff: 2100,
          space: 0.64,
          slap: 0.22,
        });
      }
    },
  },
};

// ============================================================================
// SYNTH MUSIC & AMBIENCE SEQUENCER
// ============================================================================

interface TrackFadeGroup {
  dry: GainNode;
  space: GainNode;
  slap: GainNode;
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
      const dry = this.ctx.createGain();
      const space = this.ctx.createGain();
      const slap = this.ctx.createGain();
      for (const g of [dry, space, slap]) {
        g.gain.setValueAtTime(0.0001, now);
        g.gain.linearRampToValueAtTime(1.0, now + rampSec);
      }
      dry.connect(chain.dryIn);
      space.connect(chain.spaceIn);
      slap.connect(chain.slapIn);

      const group: TrackFadeGroup = { dry, space, slap };
      this.activeTrackGroup = group;
      this.stepIndex = 0;
      this.nextStepTime = now + 0.045;

      const theme = THEMES[themeId];
      const stepDur = 60 / theme.bpm / 4; // 16th-note step duration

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
          // Resync cleanly onto the next bar subdivision without bursting dropped notes
          this.nextStepTime = currentTime + 0.045;
        }

        while (this.nextStepTime < currentTime + this.scheduleAheadSec) {
          const swingOffset =
            theme.swing && this.stepIndex % 2 === 1 ? stepDur * theme.swing : 0;
          try {
            theme.stepFn(
              this.ctx,
              group,
              this.nextStepTime + swingOffset,
              this.stepIndex,
              stepDur,
            );
          } catch {
            // Keep scheduler resilient
          }
          this.stepIndex = (this.stepIndex + 1) % theme.steps;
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
    const nodes = [oldGroup.dry, oldGroup.space, oldGroup.slap];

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
  const def = THEMES[themeId];
  return {
    bpm: def.bpm,
    steps: def.steps,
    bars: def.steps / 16,
    swing: def.swing ?? 0,
  };
}
