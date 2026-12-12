/**
 * Zero-dependency sample-level DSP toolkit shared by the procedural SFX (`synth-sfx.ts`) and the
 * procedural soundtrack (`music-instruments.ts`).
 *
 * Everything here is a pure function over `Float32Array`s, so recipes render identically in the
 * browser and in headless Node â€” which is what lets the test suite measure actual spectra instead
 * of asserting on node graphs.
 */

export type Rand = () => number;

const TAU = Math.PI * 2;

/** Deterministic uniform [0, 1) generator (mulberry32). */
export function makeRng(seed: number): Rand {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a string hash for stable per-key seeds. */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** Fast rational tanh approximation (monotonic, bounded to [-1, 1]). */
export function softSat(x: number): number {
  if (x > 3) return 1;
  if (x < -3) return -1;
  const x2 = x * x;
  return (x * (27 + x2)) / (27 + 9 * x2);
}

export function peakOf(buf: Float32Array): number {
  let p = 0;
  for (let i = 0; i < buf.length; i++) {
    const a = Math.abs(buf[i]!);
    if (a > p) p = a;
  }
  return p;
}

/** Loudest windowed RMS â€” a far better "how loud does it feel" proxy than the sample peak. */
export function maxWindowRms(buf: Float32Array, sr: number, windowSec = 0.04): number {
  const w = Math.max(8, Math.min(buf.length, Math.floor(sr * windowSec)));
  let sum = 0;
  let best = 0;
  for (let i = 0; i < buf.length; i++) {
    sum += buf[i]! * buf[i]!;
    if (i >= w) sum -= buf[i - w]! * buf[i - w]!;
    if (sum > best) best = sum;
  }
  return Math.sqrt(Math.max(0, best) / w);
}

/** K-weighted loudness: discounts sub-bass and favours the presence band the ear is tuned to. */
export function perceivedLoudness(buf: Float32Array, sr: number): number {
  const k = buf.slice();
  biquad(k, sr, 'highpass', 120);
  biquad(k, sr, 'highshelf', 1500, 0.7, 4);
  return maxWindowRms(k, sr, 0.05);
}

export function scaleInPlace(buf: Float32Array, g: number): void {
  for (let i = 0; i < buf.length; i++) buf[i]! *= g;
}

export function normalizePeak(buf: Float32Array, target = 0.9): void {
  const p = peakOf(buf);
  if (p > 1e-6) scaleInPlace(buf, target / p);
}

/** Drives a peak-normalised signal into soft saturation (k ~ 1 warm â€¦ 6 fuzz) and re-normalises. */
export function saturate(buf: Float32Array, k: number, bias = 0): void {
  const p = peakOf(buf);
  if (p < 1e-6) return;
  const pre = k / p;
  const dc = softSat(bias);
  for (let i = 0; i < buf.length; i++) buf[i] = softSat(buf[i]! * pre + bias) - dc;
}

/** Click-free edges. */
export function fadeEdges(buf: Float32Array, sr: number, inSec: number, outSec: number): void {
  const a = Math.min(buf.length, Math.floor(sr * inSec));
  for (let i = 0; i < a; i++) buf[i]! *= i / a;
  const r = Math.min(buf.length, Math.floor(sr * outSec));
  for (let i = 0; i < r; i++) buf[buf.length - 1 - i]! *= i / r;
}

export type BiquadType = 'lowpass' | 'highpass' | 'peaking' | 'lowshelf' | 'highshelf';

/** RBJ cookbook biquad, processed in place. */
export function biquad(
  buf: Float32Array,
  sr: number,
  type: BiquadType,
  freq: number,
  q = 0.707,
  gainDb = 0,
): void {
  const w = (TAU * Math.min(freq, sr * 0.45)) / sr;
  const cw = Math.cos(w);
  const sw = Math.sin(w);
  const alpha = sw / (2 * q);
  const A = Math.pow(10, gainDb / 40);
  let b0 = 1;
  let b1 = 0;
  let b2 = 0;
  let a0 = 1;
  let a1 = 0;
  let a2 = 0;
  switch (type) {
    case 'lowpass':
      b1 = 1 - cw;
      b0 = b1 / 2;
      b2 = b0;
      a0 = 1 + alpha;
      a1 = -2 * cw;
      a2 = 1 - alpha;
      break;
    case 'highpass':
      b1 = -(1 + cw);
      b0 = (1 + cw) / 2;
      b2 = b0;
      a0 = 1 + alpha;
      a1 = -2 * cw;
      a2 = 1 - alpha;
      break;
    case 'peaking':
      b0 = 1 + alpha * A;
      b1 = -2 * cw;
      b2 = 1 - alpha * A;
      a0 = 1 + alpha / A;
      a1 = -2 * cw;
      a2 = 1 - alpha / A;
      break;
    default: {
      const s = 2 * Math.sqrt(A) * ((sw / 2) * Math.SQRT2);
      const sign = type === 'lowshelf' ? 1 : -1;
      const c = sign * cw;
      b0 = A * (A + 1 - (A - 1) * c + s);
      b1 = sign * 2 * A * (A - 1 - (A + 1) * c);
      b2 = A * (A + 1 - (A - 1) * c - s);
      a0 = A + 1 + (A - 1) * c + s;
      a1 = -sign * 2 * (A - 1 + (A + 1) * c);
      a2 = A + 1 + (A - 1) * c - s;
    }
  }
  b0 /= a0;
  b1 /= a0;
  b2 /= a0;
  a1 /= a0;
  a2 /= a0;
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < buf.length; i++) {
    const x = buf[i]!;
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    buf[i] = y;
  }
}

export interface PluckOptions {
  /** Seconds for the string to decay 60 dB. */
  t60: number;
  /** Excitation brightness 0 (thumb) .. 1 (hard pick). */
  bright: number;
  /** Pluck position along the string (0.5 = middle, 0.1 = bridge). */
  pick?: number;
  /** Loop-filter damping 0 (bright sustaining steel) .. 0.5 (dull). */
  damp?: number;
  rnd: Rand;
}

/** Karplus-Strong plucked string added into `out` starting at sample `at`. */
export function addPluck(
  out: Float32Array,
  sr: number,
  at: number,
  freq: number,
  gain: number,
  opts: PluckOptions,
): void {
  const damp = opts.damp ?? 0.28;
  // Loop filter (1-d)x + d*x1 delays by ~d samples; compensate so the string stays in tune.
  const period = Math.max(4, sr / freq - damp);
  const intP = Math.floor(period);
  const frac = period - intP;
  const len = intP + 2;
  const ring = new Float32Array(len);
  const c = 0.06 + 0.9 * opts.bright * opts.bright;
  const exc = new Float32Array(intP);
  let lp = 0;
  let lp2 = 0;
  let dc = 0;
  for (let i = 0; i < intP; i++) {
    lp += c * (opts.rnd() * 2 - 1 - lp);
    lp2 += c * (lp - lp2);
    exc[i] = lp2;
    dc += lp2;
  }
  dc /= intP;
  const pickN = Math.max(1, Math.round(intP * (opts.pick ?? 0.22)));
  let peak = 1e-6;
  for (let i = 0; i < intP; i++) {
    const v = exc[i]! - dc - 0.85 * (exc[(i + intP - pickN) % intP]! - dc);
    ring[i] = v;
    peak = Math.max(peak, Math.abs(v));
  }
  const norm = gain / peak;
  const fb = Math.pow(10, -3 / (freq * opts.t60));
  let w = intP;
  let prev = 0;
  const end = out.length;
  for (let i = Math.max(0, Math.floor(at)); i < end; i++) {
    let r0 = w - intP;
    if (r0 < 0) r0 += len;
    let r1 = r0 - 1;
    if (r1 < 0) r1 += len;
    const s = ring[r0]! * (1 - frac) + ring[r1]! * frac;
    ring[w] = fb * ((1 - damp) * s + damp * prev);
    prev = s;
    w = w + 1 === len ? 0 : w + 1;
    out[i]! += s * norm;
  }
}

/**
 * Value-over-time spec used by every sweepable parameter:
 * - `number`              constant
 * - `[from, to, tau]`     exponential approach with time constant `tau` seconds
 * - `{ pts: [[t, v]â€¦] }`  log-interpolated breakpoints (rise/fall whooshes)
 */
export type Curve =
  | number
  | readonly [from: number, to: number, tau: number]
  | { readonly pts: ReadonlyArray<readonly [number, number]> };

export function evalCurve(c: Curve, t: number): number {
  if (typeof c === 'number') return c;
  if ('pts' in c) {
    const pts = c.pts;
    const first = pts[0]!;
    if (t <= first[0]) return first[1];
    for (let i = 1; i < pts.length; i++) {
      const b = pts[i]!;
      if (t < b[0]) {
        const a = pts[i - 1]!;
        return a[1] * Math.pow(b[1] / a[1], (t - a[0]) / (b[0] - a[0]));
      }
    }
    return pts[pts.length - 1]![1];
  }
  return c[1] + (c[0] - c[1]) * Math.exp(-t / c[2]);
}

interface LayerBase {
  /** Linear layer gain. */
  g: number;
  /** Exponential decay time constant (s). */
  t: number;
  /** Attack (s); 0 = instant transient. */
  a?: number;
  /** Sustain before the decay starts (s). */
  hold?: number;
  /** Start offset (s). */
  at?: number;
  /** Amplitude modulation [Hz, depth 0..1]. */
  am?: readonly [number, number];
  /** Random on/off gating [Hz, probability of ON]. */
  gate?: readonly [number, number];
}

export interface ToneLayer extends LayerBase {
  w?: 'sine' | 'tri' | 'saw' | 'sq';
  f: Curve;
  /** FM [ratio, index, index decay tau]. */
  fm?: readonly [number, number, number];
  /** Vibrato [Hz, semitones]. */
  vib?: readonly [number, number];
  /** Random pitch sample-and-hold [Hz, octaves] for jagged electrical arcs. */
  jag?: readonly [number, number];
  /** One-pole low-pass on this layer only. */
  lp?: number;
}

export interface NoiseLayer extends LayerBase {
  m: 'lp' | 'bp' | 'hp';
  f: Curve;
  q?: number;
  /** Filter wobble [Hz, octaves]. */
  wob?: readonly [number, number];
}

/** One-shot rendering surface that SFX recipes paint layers onto. */
export class SfxPad {
  public readonly out: Float32Array;
  /** Per-shot tonal micro-variation multiplier. */
  public p: number;
  /** Per-shot filter micro-variation multiplier. */
  public fl: number;

  constructor(
    public readonly dur: number,
    public readonly sr: number,
    public readonly rnd: Rand,
    variation = 0,
  ) {
    this.out = new Float32Array(Math.max(64, Math.floor(dur * sr)));
    this.p = 1 + (rnd() - 0.5) * 2 * variation;
    this.fl = 1 + (rnd() - 0.5) * 2 * variation * 1.3;
  }

  tone(o: ToneLayer): this {
    const { sr, out, rnd } = this;
    const at = Math.floor((o.at ?? 0) * sr);
    const a = o.a ?? 0.0008;
    const hold = o.hold ?? 0;
    const end = Math.min(out.length, at + Math.floor((a + hold + o.t * 7) * sr));
    const kind = o.w ?? 'sine';
    const lpC = o.lp ? 1 - Math.exp((-TAU * o.lp * this.fl) / sr) : 1;
    let lp = 0;
    let ph = 0;
    let mph = 0;
    let f = 0;
    let jagMul = 1;
    let jagLeft = 0;
    let gateOn = 1;
    let gateLeft = 0;
    for (let i = at; i < end; i++) {
      const t = (i - at) / sr;
      if ((i - at) % 8 === 0) {
        f = evalCurve(o.f, t) * this.p;
        if (o.vib) f *= Math.pow(2, (Math.sin(TAU * o.vib[0] * t) * o.vib[1]) / 12);
      }
      if (o.jag && --jagLeft <= 0) {
        jagMul = Math.pow(2, (rnd() * 2 - 1) * o.jag[1]);
        jagLeft = Math.floor((sr / o.jag[0]) * (0.4 + rnd() * 1.2));
      }
      if (o.gate && --gateLeft <= 0) {
        gateOn = rnd() < o.gate[1] ? 1 : 0.08;
        gateLeft = Math.floor((sr / o.gate[0]) * (0.4 + rnd() * 1.2));
      }
      let inst = f * jagMul;
      if (o.fm) {
        mph += (inst * o.fm[0]) / sr;
        inst += inst * o.fm[1] * Math.exp(-t / o.fm[2]) * Math.sin(TAU * mph);
      }
      const dt = Math.min(0.45, Math.max(0, inst / sr));
      ph += dt;
      if (ph >= 1) ph -= Math.floor(ph);
      let v: number;
      if (kind === 'sine') v = Math.sin(TAU * ph);
      else if (kind === 'tri') v = 1 - 4 * Math.abs(ph - 0.5);
      else if (kind === 'saw') v = 2 * ph - 1 - polyBlep(ph, dt);
      else v = (ph < 0.5 ? 1 : -1) + polyBlep(ph, dt) - polyBlep((ph + 0.5) % 1, dt);
      if (lpC < 1) {
        lp += lpC * (v - lp);
        v = lp;
      }
      let env = t < a ? t / a : t < a + hold ? 1 : Math.exp(-(t - a - hold) / o.t);
      if (o.am) env *= 1 - o.am[1] * (0.5 + 0.5 * Math.cos(TAU * o.am[0] * t));
      out[i]! += v * env * gateOn * o.g;
    }
    return this;
  }

  noise(o: NoiseLayer): this {
    const { sr, out, rnd } = this;
    const at = Math.floor((o.at ?? 0) * sr);
    const a = o.a ?? 0.0004;
    const hold = o.hold ?? 0;
    const end = Math.min(out.length, at + Math.floor((a + hold + o.t * 7) * sr));
    const k = 1 / (o.q ?? 0.8);
    let ic1 = 0;
    let ic2 = 0;
    let a1 = 0;
    let a2 = 0;
    let a3 = 0;
    let comp = 1;
    let gateOn = 1;
    let gateLeft = 0;
    for (let i = at; i < end; i++) {
      const t = (i - at) / sr;
      if ((i - at) % 16 === 0) {
        let f = evalCurve(o.f, t) * this.fl;
        if (o.wob) f *= Math.pow(2, Math.sin(TAU * o.wob[0] * t) * o.wob[1]);
        const g = Math.tan(Math.PI * Math.min(0.45, Math.max(0.0004, f / sr)));
        a1 = 1 / (1 + g * (g + k));
        a2 = g * a1;
        a3 = g * a2;
        // Narrow/low filters pass far less white-noise energy; compensate so `g` means "how loud"
        // regardless of cutoff and noise layers stay audible next to tonal thumps.
        if (o.m !== 'hp') comp = Math.min(3.2, Math.max(1, Math.sqrt(6000 / (o.m === 'bp' ? f * k : f))));
      }
      if (o.gate && --gateLeft <= 0) {
        gateOn = rnd() < o.gate[1] ? 1 : 0.06;
        gateLeft = Math.floor((sr / o.gate[0]) * (0.4 + rnd() * 1.2));
      }
      const x = rnd() * 2 - 1;
      const v3 = x - ic2;
      const v1 = a1 * ic1 + a2 * v3;
      const v2 = ic2 + a2 * ic1 + a3 * v3;
      ic1 = 2 * v1 - ic1;
      ic2 = 2 * v2 - ic2;
      const v = o.m === 'lp' ? v2 * comp : o.m === 'bp' ? v1 * k * 1.4 * comp : x - k * v1 - v2;
      let env = t < a ? t / a : t < a + hold ? 1 : Math.exp(-(t - a - hold) / o.t);
      if (o.am) env *= 1 - o.am[1] * (0.5 + 0.5 * Math.cos(TAU * o.am[0] * t));
      out[i]! += v * env * gateOn * o.g;
    }
    return this;
  }

  /** Inharmonic struck modes (bells, clangs, wood, brass): higher partials die faster. */
  modes(freqs: readonly number[], t: number, g: number, at = 0): this {
    const { sr, out, rnd } = this;
    const start = Math.floor(at * sr);
    freqs.forEach((f0, idx) => {
      const f = f0 * this.p * (1 + (rnd() - 0.5) * 0.016);
      if (f > sr * 0.45) return;
      const tau = t / (1 + idx * 0.38);
      const amp = g / (1 + idx * 0.28);
      const w = (TAU * f) / sr;
      const end = Math.min(out.length, start + Math.floor(tau * 7 * sr));
      const dec = Math.exp(-1 / (tau * sr));
      let e = amp;
      for (let i = start; i < end; i++) {
        out[i]! += Math.sin(w * (i - start)) * e * Math.min(1, (i - start) / 12);
        e *= dec;
      }
    });
    return this;
  }

  /** Taut string. */
  pluck(freq: number, t60: number, bright: number, g: number, at = 0, damp = 0.22, pick = 0.16): this {
    addPluck(this.out, this.sr, Math.floor(at * this.sr), freq * this.p, g, {
      t60,
      bright,
      damp,
      pick,
      rnd: this.rnd,
    });
    return this;
  }

  /** Cloud of tiny resonant ticks: embers, shrapnel, arcs, debris, rattles. */
  grains(o: {
    n: number;
    from: number;
    to: number;
    f: readonly [number, number];
    t: number;
    g: number;
    /** 1 = fades out over the span, 0 = flat. */
    fade?: number;
  }): this {
    const { sr, out, rnd } = this;
    for (let k = 0; k < o.n; k++) {
      const u = rnd();
      const start = Math.floor((o.from + (o.to - o.from) * u) * sr);
      const f = o.f[0] * Math.pow(o.f[1] / o.f[0], rnd()) * this.fl;
      const amp = o.g * (0.3 + 0.7 * rnd()) * (1 - (o.fade ?? 1) * u * 0.85) * (rnd() < 0.5 ? -1 : 1);
      const tau = o.t * (0.5 + rnd());
      const end = Math.min(out.length, start + Math.floor(tau * 6 * sr));
      const w = (TAU * Math.min(f, sr * 0.45)) / sr;
      for (let i = start; i < end; i++) {
        const n = i - start;
        out[i]! += (Math.sin(w * n) * 0.75 + (rnd() - 0.5) * 0.7) * Math.exp(-n / (tau * sr)) * amp;
      }
    }
    return this;
  }

  /** Discrete darkened early reflections: gives gunshots an outdoor/canyon body without reverb mush. */
  slap(g: number, size = 1): this {
    const { sr, out } = this;
    const src = out.slice();
    for (const [sec, amt] of [
      [0.023, 1],
      [0.041, 0.7],
      [0.067, 0.5],
    ] as const) {
      const d = Math.floor(sec * size * sr);
      let lp = 0;
      for (let i = d; i < out.length; i++) {
        lp += 0.16 * (src[i - d]! - lp);
        out[i]! += lp * g * amt;
      }
    }
    return this;
  }

  sat(k: number, bias = 0): this {
    saturate(this.out, k, bias);
    return this;
  }

  filter(type: BiquadType, freq: number, q = 0.707, gainDb = 0): this {
    biquad(this.out, this.sr, type, freq, q, gainDb);
    return this;
  }
}

/** PolyBLEP residual keeping saw/square free of digital aliasing fizz. */
export function polyBlep(ph: number, dt: number): number {
  if (dt <= 0) return 0;
  if (ph < dt) {
    const t = ph / dt;
    return t + t - t * t - 1;
  }
  if (ph > 1 - dt) {
    const t = (ph - 1) / dt;
    return t * t + t + t + 1;
  }
  return 0;
}
