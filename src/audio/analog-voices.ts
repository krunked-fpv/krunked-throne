/**
 * Native Web Audio analog instruments for the procedural soundtrack.
 *
 * Every voice is built from band-limited browser oscillators, biquad filters and envelope automation,
 * i.e. the exact building blocks of a Juno / Prophet / Moog / TR-808 signal path. Nothing here is
 * sample-rendered on the main thread and there is no plucked-string or amp-sim modelling: the old
 * fake-guitar instruments are gone for good.
 *
 *   pad / brass / glass / drone   Juno-style detuned saw (or triangle) stacks through a swept lowpass
 *   bass / sub                    Moog / SH-101 saw+square through a resonant filter envelope, sine sub
 *   rhodes / bell                 sine tines with an FM "bark", 2nd/3rd-harmonic transient, stereo tremolo
 *   pluck / pulse                 sparse dark-synth motifs and Carpenter-style staccato pulses
 *   kick / boom / snare / clap /  TR-808 / CR-78 / 909-ish analog drum circuits from sine sweeps and
 *   hat / ohat / shaker / rim /   filtered noise
 *   perc / tick / riser / impact
 *
 * Each note owns a tiny node graph that disconnects itself when its last source ends. All calls are
 * feature-detected so the module stays a safe no-op against the permissive mocks used in Node tests.
 */

export const ANALOG_INSTRUMENTS = [
  'pad',
  'brass',
  'glass',
  'drone',
  'bass',
  'sub',
  'rhodes',
  'bell',
  'pluck',
  'pulse',
  'kick',
  'boom',
  'snare',
  'clap',
  'hat',
  'ohat',
  'shaker',
  'rim',
  'perc',
  'tick',
  'riser',
  'impact',
] as const;

export type AnalogInstrument = (typeof ANALOG_INSTRUMENTS)[number];

/** Which master-chain input a voice feeds: keys get chorus + tape wow, bass gets tape wow, drums stay dry. */
export type MusicBusName = 'keys' | 'bass' | 'drums';

export const INSTRUMENT_BUS: Record<AnalogInstrument, MusicBusName> = {
  pad: 'keys',
  brass: 'keys',
  glass: 'keys',
  drone: 'bass',
  bass: 'bass',
  sub: 'bass',
  rhodes: 'keys',
  bell: 'keys',
  pluck: 'keys',
  pulse: 'keys',
  kick: 'drums',
  boom: 'drums',
  snare: 'drums',
  clap: 'drums',
  hat: 'drums',
  ohat: 'drums',
  shaker: 'drums',
  rim: 'drums',
  perc: 'drums',
  tick: 'drums',
  riser: 'drums',
  impact: 'drums',
};

export interface VoiceBusses {
  keys: AudioNode;
  bass: AudioNode;
  drums: AudioNode;
  reverb: AudioNode;
  delay: AudioNode;
}

export interface AnalogNote {
  inst: AnalogInstrument;
  /** MIDI notes (chords for pads / keys, a single note for bass & motifs, ignored by most drums). */
  notes: readonly number[];
  /** Linear level. */
  gain: number;
  /** Gate length in seconds (release tails ring past it). */
  dur: number;
  /** Stereo position -1..1. */
  pan: number;
  /** Hall reverb send 0..1. */
  rev: number;
  /** Ping-pong tape delay send 0..1. */
  dly: number;
  /** 0..1 brightness: filter-envelope depth / cutoff / bark. */
  tone: number;
}

type Ctx = BaseAudioContext;

const noiseCache = new WeakMap<Ctx, AudioBuffer>();
const driveCurveCache = new WeakMap<Ctx, Float32Array<ArrayBuffer>>();

export function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** Shared 2 s white-noise table (deterministic LCG so every session gets the same grain). */
export function getMusicNoiseBuffer(ctx: Ctx): AudioBuffer {
  let buf = noiseCache.get(ctx);
  if (buf) return buf;
  const sr = ctx.sampleRate || 44100;
  buf = ctx.createBuffer(1, Math.floor(sr * 2), sr);
  const d = buf.getChannelData(0);
  let s = 0x2545f491;
  for (let i = 0; i < d.length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    d[i] = (s / 0x100000000) * 2 - 1;
  }
  noiseCache.set(ctx, buf);
  return buf;
}

/** Gentle symmetric tube-ish drive for snarling basses and the 808 boom (normalised to unity peak). */
function getDriveCurve(ctx: Ctx): Float32Array<ArrayBuffer> {
  let c = driveCurveCache.get(ctx);
  if (c) return c;
  const n = 1025;
  c = new Float32Array(new ArrayBuffer(n * 4));
  const k = 2.4;
  const norm = Math.tanh(k);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    c[i] = Math.tanh(k * x) / norm;
  }
  driveCurveCache.set(ctx, c);
  return c;
}

/** Collects every node a note creates so the whole graph can be torn down from one `onended`. */
class NoteGraph {
  readonly nodes: AudioNode[] = [];
  private readonly sources: AudioScheduledSourceNode[] = [];
  private readonly noiseSources = new Set<AudioBufferSourceNode>();
  private readonly earlyStops = new Map<AudioScheduledSourceNode, number>();

  constructor(readonly ctx: Ctx) {}

  /** Stops a short-lived partial before the rest of the note (it must not be the first source). */
  stopAt(src: AudioScheduledSourceNode, time: number): void {
    this.earlyStops.set(src, time);
  }

  gain(v: number, t: number): GainNode {
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(v, t);
    this.nodes.push(g);
    return g;
  }

  osc(type: OscillatorType, hz: number, t: number, detune = 0): OscillatorNode {
    const o = this.ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(hz, t);
    if (detune !== 0 && o.detune) o.detune.setValueAtTime(detune, t);
    this.nodes.push(o);
    this.sources.push(o);
    return o;
  }

  noise(): AudioBufferSourceNode {
    const src = this.ctx.createBufferSource();
    src.buffer = getMusicNoiseBuffer(this.ctx);
    src.loop = true;
    this.nodes.push(src);
    this.sources.push(src);
    this.noiseSources.add(src);
    return src;
  }

  filter(type: BiquadFilterType, hz: number, q: number, t: number, gainDb = 0): BiquadFilterNode {
    const f = this.ctx.createBiquadFilter();
    f.type = type;
    f.frequency.setValueAtTime(hz, t);
    f.Q.setValueAtTime(q, t);
    if (gainDb !== 0) f.gain.setValueAtTime(gainDb, t);
    this.nodes.push(f);
    return f;
  }

  panner(pan: number, t: number): StereoPannerNode | null {
    if (typeof this.ctx.createStereoPanner !== 'function') return null;
    const p = this.ctx.createStereoPanner();
    p.pan.setValueAtTime(Math.max(-1, Math.min(1, pan)), t);
    this.nodes.push(p);
    return p;
  }

  drive(): AudioNode | null {
    if (typeof this.ctx.createWaveShaper !== 'function') return null;
    const ws = this.ctx.createWaveShaper();
    ws.curve = getDriveCurve(this.ctx);
    ws.oversample = '2x';
    this.nodes.push(ws);
    return ws;
  }

  /** Starts every source at `t`, stops them at `end`, and frees the graph when they finish. */
  run(t: number, end: number): void {
    const first = this.sources[0];
    if (!first) return;
    for (const s of this.sources) {
      if (this.noiseSources.has(s as AudioBufferSourceNode)) {
        // Random read head so consecutive hats / snares never share the exact same grain.
        (s as AudioBufferSourceNode).start(t, Math.random() * 1.5);
      } else {
        s.start(t);
      }
      s.stop(s === first ? end : Math.min(end, this.earlyStops.get(s) ?? end));
    }
    const nodes = this.nodes;
    first.onended = () => {
      for (const n of nodes) {
        try {
          n.disconnect();
        } catch {
          // already gone
        }
      }
    };
  }
}

function chain(...nodes: (AudioNode | null)[]): AudioNode {
  const real = nodes.filter((n): n is AudioNode => n !== null);
  for (let i = 0; i < real.length - 1; i++) real[i]!.connect(real[i + 1]!);
  return real[real.length - 1]!;
}

/** Sustain envelope: smooth exponential attack, hold, exponential release (no ramps that can click). */
function sustainEnv(p: AudioParam, t: number, atk: number, dur: number, rel: number, peak = 1): void {
  p.setValueAtTime(0, t);
  p.setTargetAtTime(peak, t, Math.max(0.001, atk / 3));
  p.setTargetAtTime(0, t + Math.max(dur, 0.001), Math.max(0.005, rel / 4));
}

/** Percussive envelope: linear 1-4 ms attack, exponential decay `tau`, choke at the gate if shorter. */
function hitEnv(p: AudioParam, t: number, peak: number, tau: number, atk = 0.0015): void {
  p.setValueAtTime(0, t);
  p.linearRampToValueAtTime(peak, t + atk);
  p.setTargetAtTime(0, t + atk, tau);
}

// ============================================================================
// KEYS & PADS
// ============================================================================

interface PadFlavor {
  wave: OscillatorType;
  detune: number;
  atk: number;
  rel: number;
  cutLo: number;
  cutHi: number;
  q: number;
  spread: number;
  level: number;
}

const PAD_FLAVORS: Record<'pad' | 'brass' | 'glass', PadFlavor> = {
  // Juno-60 string pad: two detuned saws per note, slow swell, filter blooms then settles.
  pad: { wave: 'sawtooth', detune: 7, atk: 1.1, rel: 1.9, cutLo: 380, cutHi: 1900, q: 0.9, spread: 0.6, level: 0.2 },
  // Prophet brass: same stack, snappy attack and a filter "blat" that settles back down.
  brass: { wave: 'sawtooth', detune: 9, atk: 0.04, rel: 0.42, cutLo: 700, cutHi: 3000, q: 1.5, spread: 0.45, level: 0.2 },
  // Glassy triangle choir: wintry and wide.
  glass: { wave: 'triangle', detune: 5, atk: 1.6, rel: 2.6, cutLo: 1400, cutHi: 2600, q: 0.6, spread: 0.75, level: 0.34 },
};

function padVoice(g: NoteGraph, n: AnalogNote, t: number, kind: 'pad' | 'brass' | 'glass'): { out: AudioNode; end: number } {
  const f = PAD_FLAVORS[kind];
  const vca = g.gain(0, t);
  const end = t + n.dur + f.rel * 1.4;
  const per = (n.gain * f.level) / Math.sqrt(Math.max(1, n.notes.length));
  const cut = f.cutLo + n.tone * f.cutHi;
  for (const side of [-1, 1] as const) {
    const lp = g.filter('lowpass', cut * 0.3, f.q, t);
    // Filter envelope sweeps only through the attack and then holds, so the biquad drops back to
    // cheap constant coefficients for the long sustain (a-rate automation is what costs CPU).
    if (kind === 'brass') {
      lp.frequency.linearRampToValueAtTime(cut, t + 0.06);
      lp.frequency.linearRampToValueAtTime(cut * 0.55, t + 0.5);
    } else {
      lp.frequency.linearRampToValueAtTime(cut, t + f.atk * 1.3);
    }
    const pan = g.panner(n.pan + side * f.spread, t);
    chain(lp, pan, vca);
    n.notes.forEach((m, i) => {
      // Static per-oscillator detune spread; the master tape wow supplies the slow analog drift.
      const d0 = side * (f.detune + i * 1.3) + (Math.random() - 0.5) * 3;
      const o = g.osc(f.wave, midiToHz(m), t, d0);
      const og = g.gain(per, t);
      chain(o, og, lp);
    });
  }
  sustainEnv(vca.gain, t, f.atk, n.dur, f.rel);
  return { out: vca, end };
}

/** Deep sustained sub drone: sine fundamental + soft triangle octave so it reads on small speakers. */
function droneVoice(g: NoteGraph, n: AnalogNote, t: number): { out: AudioNode; end: number } {
  const vca = g.gain(0, t);
  const lp = g.filter('lowpass', 320 + n.tone * 400, 0.7, t);
  const per = (n.gain * 0.42) / Math.sqrt(Math.max(1, n.notes.length));
  for (const m of n.notes) {
    const hz = midiToHz(m);
    const a = g.osc('sine', hz, t);
    const ag = g.gain(per, t);
    chain(a, ag, lp);
    const b = g.osc('triangle', hz * 2, t, 4);
    const bg = g.gain(per * 0.3, t);
    chain(b, bg, lp);
  }
  lp.connect(vca);
  sustainEnv(vca.gain, t, 2.2, n.dur, 2.8);
  return { out: vca, end: t + n.dur + 3.6 };
}

/** Dusty Rhodes: pure sine tine, a 2nd/3rd-harmonic bell transient, warm lowpass, stereo tremolo. */
function rhodesVoice(g: NoteGraph, n: AnalogNote, t: number): { out: AudioNode; end: number } {
  const lowest = Math.min(...n.notes);
  const sum = g.gain(1, t);
  const per = (n.gain * 0.36) / Math.sqrt(Math.max(1, n.notes.length));
  for (const m of n.notes) {
    const hz = midiToHz(m);
    const car = g.osc('sine', hz, t);
    const cg = g.gain(per, t);
    chain(car, cg, sum);
    // The "bark": harmonics that only live for the strike, then stop to free the audio thread.
    for (const [mult, amp, tau] of [
      [2, 0.26, 0.3],
      [3, 0.1, 0.09],
    ] as const) {
      const h = g.osc('sine', hz * mult, t);
      g.stopAt(h, t + tau * 6);
      const hg = g.gain(0, t);
      hitEnv(hg.gain, t, per * amp * (0.6 + n.tone * 0.8), tau, 0.002);
      chain(h, hg, sum);
    }
  }
  const lp = g.filter('lowpass', 1500 + n.tone * 2100 + midiToHz(lowest), 0.5, t);
  const pan = g.panner(n.pan, t);
  if (pan) {
    const lfo = g.osc('sine', 4.2 + Math.random() * 0.8, t);
    const depth = g.gain(0.28, t);
    lfo.connect(depth);
    depth.connect(pan.pan);
  }
  const vca = g.gain(0, t);
  vca.gain.linearRampToValueAtTime(1, t + 0.003);
  vca.gain.setTargetAtTime(0.0, t + 0.003, 1.1 + Math.max(0, 70 - lowest) * 0.03);
  vca.gain.setTargetAtTime(0, t + n.dur, 0.14);
  chain(sum, lp, pan, vca);
  return { out: vca, end: t + Math.min(n.dur + 0.9, 5) };
}

/** Warm struck chime: near-harmonic partials, the upper ones dying first. */
function bellVoice(g: NoteGraph, n: AnalogNote, t: number): { out: AudioNode; end: number } {
  const sum = g.gain(1, t);
  for (const m of n.notes) {
    const hz = midiToHz(m);
    for (const [mult, amp, tau] of [
      [1, 1, 0.9],
      [2.01, 0.32, 0.42],
      [3.02, 0.12, 0.2],
      [5.43, 0.035, 0.08],
    ] as const) {
      const o = g.osc('sine', hz * mult, t);
      const og = g.gain(0, t);
      hitEnv(og.gain, t, n.gain * 0.28 * amp, tau, 0.0025);
      chain(o, og, sum);
    }
  }
  const lp = g.filter('lowpass', 2600 + n.tone * 1600, 0.5, t);
  const pan = g.panner(n.pan, t);
  const out = chain(sum, lp, pan);
  return { out, end: t + 3.2 };
}

/** Sparse dark-synth motif voice: saw + square through a plucky resonant lowpass. */
function pluckVoice(g: NoteGraph, n: AnalogNote, t: number): { out: AudioNode; end: number } {
  const m = n.notes[0] ?? 60;
  const hz = midiToHz(m);
  const lp = g.filter('lowpass', 320 + n.tone * 2400, 2.4, t);
  lp.frequency.setTargetAtTime(240, t + 0.002, 0.11 + n.tone * 0.1);
  const a = g.osc('sawtooth', hz, t, -6);
  const ag = g.gain(n.gain * 0.24, t);
  const b = g.osc('square', hz, t, 6);
  const bg = g.gain(n.gain * 0.12, t);
  chain(a, ag, lp);
  chain(b, bg, lp);
  const vca = g.gain(0, t);
  vca.gain.linearRampToValueAtTime(1, t + 0.003);
  vca.gain.setTargetAtTime(0.35, t + 0.003, 0.22);
  vca.gain.setTargetAtTime(0, t + n.dur, 0.08);
  const pan = g.panner(n.pan, t);
  const out = chain(lp, vca, pan);
  return { out, end: t + n.dur + 0.5 };
}

/** Carpenter-style staccato pulse / arpeggiator: hollow square, short filter snap. */
function pulseVoice(g: NoteGraph, n: AnalogNote, t: number): { out: AudioNode; end: number } {
  const m = n.notes[0] ?? 60;
  const lp = g.filter('lowpass', 500 + n.tone * 2200, 1.8, t);
  lp.frequency.setTargetAtTime(380, t + 0.002, 0.07);
  const o = g.osc('square', midiToHz(m), t);
  const og = g.gain(n.gain * 0.2, t);
  chain(o, og, lp);
  const vca = g.gain(0, t);
  vca.gain.linearRampToValueAtTime(1, t + 0.002);
  vca.gain.setTargetAtTime(0, t + 0.002, Math.min(0.2, n.dur * 0.7 + 0.04));
  const pan = g.panner(n.pan, t);
  const out = chain(lp, vca, pan);
  return { out, end: t + Math.min(n.dur, 0.6) + 0.35 };
}

// ============================================================================
// BASS
// ============================================================================

/**
 * Moog / SH-101 bass: detuned saw + square through a resonant lowpass whose envelope plucks from
 * ~900 Hz down to ~140 Hz on every note, with an unfiltered sine underneath for sub weight.
 * `tone` raises the sweep and resonance; above 0.6 it snarls through a soft tube drive.
 */
function bassVoice(g: NoteGraph, n: AnalogNote, t: number): { out: AudioNode; end: number } {
  const m = n.notes[0] ?? 36;
  const hz = midiToHz(m);
  const peak = 600 + n.tone * 1500;
  const floor = 110 + n.tone * 150;
  const lp = g.filter('lowpass', peak, 2 + n.tone * 7, t);
  lp.frequency.setTargetAtTime(floor, t + 0.003, 0.05 + (1 - n.tone) * 0.07);
  const saw = g.osc('sawtooth', hz, t, -5);
  const sawG = g.gain(0.3, t);
  const sq = g.osc('square', hz, t, 5);
  const sqG = g.gain(0.14, t);
  chain(saw, sawG, lp);
  chain(sq, sqG, lp);
  const vca = g.gain(0, t);
  const body = g.gain(n.gain, t);
  if (n.tone > 0.6) {
    const pre = g.gain(1.6, t);
    const ws = g.drive();
    const post = g.gain(0.62, t);
    chain(lp, pre, ws, post, body);
  } else {
    lp.connect(body);
  }
  const sub = g.osc('sine', hz, t);
  const subG = g.gain(n.gain * 0.62, t);
  chain(sub, subG, vca);
  body.connect(vca);
  vca.gain.linearRampToValueAtTime(1, t + 0.004);
  vca.gain.setTargetAtTime(0.74, t + 0.004, 0.22);
  vca.gain.setTargetAtTime(0, t + n.dur, 0.025);
  return { out: vca, end: t + n.dur + 0.2 };
}

/** Pure dub / trip-hop sub: sine + a whisper of 2nd harmonic, rounded attack. */
function subVoice(g: NoteGraph, n: AnalogNote, t: number): { out: AudioNode; end: number } {
  const m = n.notes[0] ?? 36;
  const hz = midiToHz(m);
  const a = g.osc('sine', hz, t);
  const b = g.osc('sine', hz * 2, t);
  const bg = g.gain(0.16 + n.tone * 0.2, t);
  const sum = g.gain(n.gain * 0.72, t);
  a.connect(sum);
  chain(b, bg, sum);
  const lp = g.filter('lowpass', 520, 0.6, t);
  const vca = g.gain(0, t);
  vca.gain.linearRampToValueAtTime(1, t + 0.012);
  vca.gain.setTargetAtTime(0.82, t + 0.012, 0.4);
  vca.gain.setTargetAtTime(0, t + n.dur, 0.06);
  chain(sum, lp, vca);
  return { out: vca, end: t + n.dur + 0.4 };
}

// ============================================================================
// ANALOG DRUM MACHINE
// ============================================================================

function kickVoice(g: NoteGraph, n: AnalogNote, t: number, long: boolean): { out: AudioNode; end: number } {
  const o = g.osc('sine', long ? 118 : 160, t);
  o.frequency.exponentialRampToValueAtTime(long ? 46 : 54, t + (long ? 0.09 : 0.05));
  o.frequency.exponentialRampToValueAtTime(long ? 41 : 46, t + (long ? 0.9 : 0.3));
  const vca = g.gain(0, t);
  hitEnv(vca.gain, t, n.gain * (long ? 0.85 : 0.95), long ? 0.32 : 0.085);
  if (long) {
    const pre = g.gain(1.3, t);
    const ws = g.drive();
    const post = g.gain(0.72, t);
    chain(o, pre, ws, post, vca);
  } else {
    o.connect(vca);
  }
  // Beater click.
  const nz = g.noise();
  const hp = g.filter('highpass', 2600, 0.7, t);
  const cg = g.gain(0, t);
  hitEnv(cg.gain, t, n.gain * (long ? 0.08 : 0.16), 0.004, 0.0005);
  chain(nz, hp, cg, vca);
  return { out: vca, end: t + (long ? 1.6 : 0.5) };
}

function snareVoice(g: NoteGraph, n: AnalogNote, t: number): { out: AudioNode; end: number } {
  const out = g.gain(1, t);
  const body = g.osc('triangle', 205, t);
  body.frequency.exponentialRampToValueAtTime(168, t + 0.05);
  const bg = g.gain(0, t);
  hitEnv(bg.gain, t, n.gain * 0.5, 0.05);
  chain(body, bg, out);
  const nz = g.noise();
  const hp = g.filter('highpass', 750, 0.7, t);
  const bp = g.filter('bandpass', 1900 + n.tone * 900, 0.7, t);
  const lp = g.filter('lowpass', 6500, 0.6, t);
  const ng = g.gain(0, t);
  hitEnv(ng.gain, t, n.gain * 0.95, 0.05 + n.tone * 0.05, 0.001);
  chain(nz, hp, bp, lp, ng, out);
  const pan = g.panner(n.pan, t);
  return { out: chain(out, pan), end: t + 0.55 };
}

function clapVoice(g: NoteGraph, n: AnalogNote, t: number): { out: AudioNode; end: number } {
  const nz = g.noise();
  const bp = g.filter('bandpass', 1250, 1.1, t);
  const hp = g.filter('highpass', 480, 0.7, t);
  const vca = g.gain(0, t);
  const p = vca.gain;
  const lvl = n.gain * 0.9;
  for (const off of [0, 0.0095, 0.0195]) {
    p.setValueAtTime(lvl, t + off);
    p.setTargetAtTime(lvl * 0.12, t + off, 0.0028);
  }
  p.setValueAtTime(lvl * 0.9, t + 0.029);
  p.setTargetAtTime(0, t + 0.029, 0.055);
  const pan = g.panner(n.pan, t);
  return { out: chain(nz, bp, hp, vca, pan), end: t + 0.45 };
}

function hatVoice(g: NoteGraph, n: AnalogNote, t: number, open: boolean): { out: AudioNode; end: number } {
  const nz = g.noise();
  const hp = g.filter('highpass', 6800, 0.8, t);
  const pk = g.filter('peaking', 9800, 1.2, t, 4);
  const lp = g.filter('lowpass', 12500, 0.6, t);
  const vca = g.gain(0, t);
  hitEnv(vca.gain, t, n.gain * 0.5, open ? 0.1 + n.tone * 0.06 : 0.014 + n.tone * 0.012, 0.0008);
  const pan = g.panner(n.pan, t);
  return { out: chain(nz, hp, pk, lp, vca, pan), end: t + (open ? 0.75 : 0.16) };
}

function shakerVoice(g: NoteGraph, n: AnalogNote, t: number): { out: AudioNode; end: number } {
  const nz = g.noise();
  const bp = g.filter('bandpass', 5400, 1.3, t);
  const vca = g.gain(0, t);
  vca.gain.linearRampToValueAtTime(n.gain * 0.42, t + 0.012);
  vca.gain.setTargetAtTime(0, t + 0.012, 0.024);
  const pan = g.panner(n.pan, t);
  return { out: chain(nz, bp, vca, pan), end: t + 0.22 };
}

/** CR-78 rim / clave: two short sine modes plus a tick of noise. */
function rimVoice(g: NoteGraph, n: AnalogNote, t: number): { out: AudioNode; end: number } {
  const out = g.gain(1, t);
  for (const [hz, amp, tau] of [
    [1720, 0.42, 0.012],
    [830, 0.3, 0.02],
  ] as const) {
    const o = g.osc('sine', hz, t);
    const og = g.gain(0, t);
    hitEnv(og.gain, t, n.gain * amp, tau, 0.0005);
    chain(o, og, out);
  }
  const pan = g.panner(n.pan, t);
  return { out: chain(out, pan), end: t + 0.16 };
}

/** CR-78 conga / bongo: tuned sine with a pitch drop. */
function percVoice(g: NoteGraph, n: AnalogNote, t: number): { out: AudioNode; end: number } {
  const hz = midiToHz(n.notes[0] ?? 62);
  const o = g.osc('sine', hz * 1.2, t);
  o.frequency.exponentialRampToValueAtTime(hz, t + 0.035);
  const vca = g.gain(0, t);
  hitEnv(vca.gain, t, n.gain * 0.6, 0.07 + n.tone * 0.05, 0.001);
  const pan = g.panner(n.pan, t);
  return { out: chain(o, vca, pan), end: t + 0.45 };
}

/** Industrial metallic tick: two inharmonic squares through a tight bandpass. */
function tickVoice(g: NoteGraph, n: AnalogNote, t: number): { out: AudioNode; end: number } {
  const bp = g.filter('bandpass', 3900, 2.6, t);
  for (const hz of [2930, 4470]) {
    const o = g.osc('square', hz, t);
    const og = g.gain(n.gain * 0.12, t);
    chain(o, og, bp);
  }
  const vca = g.gain(0, t);
  hitEnv(vca.gain, t, 1, 0.009, 0.0005);
  const pan = g.panner(n.pan, t);
  return { out: chain(bp, vca, pan), end: t + 0.12 };
}

/** Filtered-noise swell that sweeps up into a section change. */
function riserVoice(g: NoteGraph, n: AnalogNote, t: number): { out: AudioNode; end: number } {
  const nz = g.noise();
  const bp = g.filter('bandpass', 260, 2.4, t);
  bp.frequency.exponentialRampToValueAtTime(2800 + n.tone * 2000, t + n.dur);
  const vca = g.gain(0, t);
  vca.gain.linearRampToValueAtTime(n.gain * 0.5, t + n.dur);
  vca.gain.setTargetAtTime(0, t + n.dur, 0.04);
  const pan = g.panner(n.pan, t);
  return { out: chain(nz, bp, vca, pan), end: t + n.dur + 0.3 };
}

/** Boss chord-hit thud: sub sine drop + dark noise bloom. */
function impactVoice(g: NoteGraph, n: AnalogNote, t: number): { out: AudioNode; end: number } {
  const out = g.gain(1, t);
  const o = g.osc('sine', 74, t);
  o.frequency.exponentialRampToValueAtTime(31, t + 0.7);
  const og = g.gain(0, t);
  hitEnv(og.gain, t, n.gain * 0.85, 0.45, 0.002);
  chain(o, og, out);
  const nz = g.noise();
  const lp = g.filter('lowpass', 520, 0.7, t);
  const ng = g.gain(0, t);
  hitEnv(ng.gain, t, n.gain * 0.5, 0.22, 0.003);
  chain(nz, lp, ng, out);
  return { out, end: t + 2.4 };
}

// ============================================================================
// DISPATCH
// ============================================================================

/**
 * Schedules one note at `time` into the given busses (dry + reverb / delay sends).
 * Returns the time its graph will have fully released.
 */
export function playAnalogNote(ctx: Ctx, busses: VoiceBusses, n: AnalogNote, time: number): number {
  const g = new NoteGraph(ctx);
  const t = Math.max(time, ctx.currentTime);
  let v: { out: AudioNode; end: number };
  switch (n.inst) {
    case 'pad':
    case 'brass':
    case 'glass':
      v = padVoice(g, n, t, n.inst);
      break;
    case 'drone':
      v = droneVoice(g, n, t);
      break;
    case 'bass':
      v = bassVoice(g, n, t);
      break;
    case 'sub':
      v = subVoice(g, n, t);
      break;
    case 'rhodes':
      v = rhodesVoice(g, n, t);
      break;
    case 'bell':
      v = bellVoice(g, n, t);
      break;
    case 'pluck':
      v = pluckVoice(g, n, t);
      break;
    case 'pulse':
      v = pulseVoice(g, n, t);
      break;
    case 'kick':
      v = kickVoice(g, n, t, false);
      break;
    case 'boom':
      v = kickVoice(g, n, t, true);
      break;
    case 'snare':
      v = snareVoice(g, n, t);
      break;
    case 'clap':
      v = clapVoice(g, n, t);
      break;
    case 'hat':
      v = hatVoice(g, n, t, false);
      break;
    case 'ohat':
      v = hatVoice(g, n, t, true);
      break;
    case 'shaker':
      v = shakerVoice(g, n, t);
      break;
    case 'rim':
      v = rimVoice(g, n, t);
      break;
    case 'perc':
      v = percVoice(g, n, t);
      break;
    case 'tick':
      v = tickVoice(g, n, t);
      break;
    case 'riser':
      v = riserVoice(g, n, t);
      break;
    case 'impact':
      v = impactVoice(g, n, t);
      break;
  }
  const busKey = INSTRUMENT_BUS[n.inst];
  v.out.connect(busses[busKey]);
  for (const [amount, dest] of [
    [n.rev, busses.reverb],
    [n.dly, busses.delay],
  ] as const) {
    if (amount <= 0) continue;
    const send = g.gain(amount, t);
    v.out.connect(send);
    send.connect(dest);
  }
  g.run(t, v.end);
  return v.end;
}
