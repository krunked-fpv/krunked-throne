/**
 * Rendered instruments for the procedural wasteland soundtrack.
 *
 * Strings are physically modelled (Karplus-Strong). Electric parts sum all their strings *before*
 * hitting a two-stage tube-style preamp and a guitar-cabinet curve, because the intermodulation of a
 * whole power chord inside one amp is precisely what separates "grunge guitar" from "buzzer".
 *
 * A `Voice` is a cache key plus a pure render function; `music-themes.ts` composes with voices and
 * `synth-music.ts` turns them into cached AudioBuffers.
 */

import {
  addPluck,
  biquad,
  fadeEdges,
  hashString,
  makeRng,
  midiToFreq,
  normalizePeak,
  polyBlep,
  saturate,
  SfxPad,
  softSat,
  type Rand,
} from './dsp';

export interface Voice {
  key: string;
  sr: number;
  render: () => Float32Array;
}

const SR = 32000;
const PAD_SR = 16000;
const TAU = Math.PI * 2;

const voiceCache = new Map<string, Voice>();

function voice(key: string, render: (rnd: Rand) => Float32Array, sr = SR): Voice {
  let v = voiceCache.get(key);
  if (!v) {
    v = { key, sr, render: () => render(makeRng(hashString(key))) };
    voiceCache.set(key, v);
  }
  return v;
}

const buf = (sec: number, sr = SR): Float32Array => new Float32Array(Math.floor(sec * sr));
const cents = (c: number): number => Math.pow(2, c / 1200);

// ============================================================================
// AMP & BODY MODELS
// ============================================================================

/** Tube-style preamp into a closed-back 4x12 curve (~110 Hz – 3.2 kHz). */
function amp(b: Float32Array, drive: number, dark = 0): void {
  biquad(b, SR, 'highpass', 95, 0.7);
  biquad(b, SR, 'peaking', 720, 0.7, 5); // mid hump pushes the first stage like an overdrive pedal
  saturate(b, drive, 0.12);
  biquad(b, SR, 'highpass', 60, 0.7); // strip the asymmetric-clipping DC
  biquad(b, SR, 'lowpass', 5200, 0.7);
  saturate(b, 1.7, 0.08);
  biquad(b, SR, 'highpass', 88, 0.8);
  biquad(b, SR, 'peaking', 130, 1.1, 4.5);
  biquad(b, SR, 'peaking', 430, 0.9, -4);
  biquad(b, SR, 'peaking', 1850, 0.9, 5 - dark * 4);
  biquad(b, SR, 'lowpass', 3200 - dark * 900, 0.85);
  biquad(b, SR, 'lowpass', 3700 - dark * 900, 0.7);
}

/** Spruce-top dreadnought: air resonance, top-plate resonance, pick presence. */
function woodBody(b: Float32Array): void {
  biquad(b, SR, 'highpass', 72, 0.7);
  biquad(b, SR, 'peaking', 108, 1.6, 4);
  biquad(b, SR, 'peaking', 212, 1.8, 3.5);
  biquad(b, SR, 'peaking', 430, 1.4, -2.5);
  biquad(b, SR, 'peaking', 2700, 0.8, 3.5);
  biquad(b, SR, 'lowpass', 6800, 0.6);
}

// ============================================================================
// GUITARS
// ============================================================================

/** Single fingerpicked steel string. */
export function acoustic(midi: number, hard = 0): Voice {
  return voice(`ac:${midi}:${hard}`, (rnd) => {
    const b = buf(2.6);
    addPluck(b, SR, 0, midiToFreq(midi) * cents((rnd() - 0.5) * 5), 0.8, {
      t60: midi < 52 ? 3.4 : 2.4,
      bright: 0.46 + hard * 0.2,
      pick: 0.24,
      damp: 0.3,
      rnd,
    });
    woodBody(b);
    normalizePeak(b, 0.9);
    fadeEdges(b, SR, 0.002, 0.5);
    return b;
  });
}

/** Six staggered strings raked by a pick, with a little string scrape. */
export function strum(shape: readonly (number | null)[], dir: 'D' | 'U', soft = false): Voice {
  const notes = shape.filter((n): n is number => n !== null);
  return voice(`st:${notes.join('.')}:${dir}${soft ? 's' : ''}`, (rnd) => {
    const b = buf(2.8);
    // An up-stroke only catches the treble strings, and lighter.
    const order = dir === 'D' ? notes : notes.slice(-4).reverse();
    let at = 0.002;
    order.forEach((m, i) => {
      addPluck(b, SR, at * SR, midiToFreq(m) * cents((rnd() - 0.5) * 6), (0.75 + rnd() * 0.25) * (dir === 'D' ? 1 - i * 0.04 : 0.8), {
        t60: m < 52 ? 3 : 2.1,
        bright: soft ? 0.48 : 0.64,
        pick: 0.2,
        damp: 0.27,
        rnd,
      });
      at += (soft ? 0.019 : 0.011) * (0.75 + rnd() * 0.5);
    });
    const scrape = new SfxPad(0.12, SR, rnd);
    scrape.noise({ m: 'bp', f: 3400, q: 1.2, a: 0.004, t: 0.016, g: soft ? 0.06 : 0.13 });
    for (let i = 0; i < scrape.out.length; i++) b[i]! += scrape.out[i]!;
    woodBody(b);
    normalizePeak(b, 0.9);
    fadeEdges(b, SR, 0.002, 0.6);
    return b;
  });
}

/** Left-hand-damped strum: pure rhythm. */
export function scratch(): Voice {
  return voice('scratch', (rnd) => {
    const p = new SfxPad(0.14, SR, rnd);
    for (let i = 0; i < 5; i++) p.pluck(110 * (1 + i * 0.4), 0.05, 0.7, 0.4, i * 0.006, 0.4);
    p.noise({ m: 'bp', f: 2200, q: 1, t: 0.02, g: 0.25 });
    woodBody(p.out);
    normalizePeak(p.out, 0.7);
    return p.out;
  });
}

/** Ringing distorted power chord. `take` gives a second, differently-detuned performance for double-tracking. */
export function power(midi: number, take = 0, drive = 11): Voice {
  return voice(`pw:${midi}:${take}:${drive}`, (rnd) => {
    const b = buf(2.6);
    for (const [i, iv] of [0, 7, 12].entries()) {
      addPluck(b, SR, (i * 0.005 + rnd() * 0.003) * SR, midiToFreq(midi + iv) * cents((rnd() - 0.5) * 9), 0.8 - i * 0.12, {
        t60: 4.2,
        bright: 0.74,
        pick: 0.13,
        damp: 0.2,
        rnd,
      });
    }
    amp(b, drive);
    normalizePeak(b, 0.9);
    fadeEdges(b, SR, 0.0015, 0.8);
    return b;
  });
}

/** Palm-muted chug: short damped strings, all wood-thump and pick. */
export function chug(midi: number, take = 0, drive = 9): Voice {
  return voice(`pm:${midi}:${take}:${drive}`, (rnd) => {
    const b = buf(0.3);
    for (const iv of [0, 7]) {
      addPluck(b, SR, rnd() * 0.003 * SR, midiToFreq(midi + iv) * cents((rnd() - 0.5) * 8), 0.8, {
        t60: 0.34,
        bright: 0.68,
        pick: 0.09,
        damp: 0.42,
        rnd,
      });
    }
    amp(b, drive, 0.35);
    biquad(b, SR, 'peaking', 118, 1.2, 4);
    normalizePeak(b, 0.9);
    fadeEdges(b, SR, 0.0012, 0.12);
    return b;
  });
}

/** Fuzzed lead / bottleneck slide: glides into pitch, then blooms into vibrato. */
export function lead(midi: number, from: number, sec: number): Voice {
  const dur = Math.round(sec * 10) / 10;
  return voice(`ld:${midi}:${from}:${dur}`, (rnd) => {
    const b = buf(dur + 0.35);
    const f1 = midiToFreq(midi);
    const f0 = midiToFreq(from);
    const glide = Math.min(0.17, dur * 0.35);
    let ph = rnd();
    let ph2 = rnd();
    let lp = 0;
    for (let i = 0; i < b.length; i++) {
      const t = i / SR;
      const u = Math.min(1, t / glide);
      const eased = u * u * (3 - 2 * u);
      const vibDepth = Math.min(1, Math.max(0, (t - glide - 0.12) / 0.35)) * 0.012;
      const f = f0 * Math.pow(f1 / f0, eased) * (1 + vibDepth * Math.sin(TAU * 5.4 * t));
      const dt = f / SR;
      ph = (ph + dt) % 1;
      ph2 = (ph2 + dt * 0.5) % 1;
      const saw = 2 * ph - 1 - polyBlep(ph, dt);
      const sub = 2 * ph2 - 1 - polyBlep(ph2, dt * 0.5);
      const pickNoise = (rnd() - 0.5) * 0.9 * Math.exp(-t * 130);
      const slideNoise = u < 1 && from !== midi ? (rnd() - 0.5) * 0.14 : 0;
      const env = Math.min(1, t / 0.006) * (0.55 + 0.45 * Math.exp(-t * 2.4)) * (t > dur ? Math.exp(-(t - dur) * 14) : 1);
      const raw = (saw * 0.8 + sub * 0.28 + pickNoise + slideNoise) * env;
      const c = 0.16 + 0.22 * Math.exp(-t * 5);
      lp += c * (raw - lp);
      b[i] = lp;
    }
    amp(b, 3.2, 0.3);
    normalizePeak(b, 0.85);
    fadeEdges(b, SR, 0.002, 0.12);
    return b;
  });
}

/** Clean baritone spaghetti-western twang with amp tremolo. */
export function twang(midi: number, sec = 2): Voice {
  return voice(`tw:${midi}`, (rnd) => {
    const b = buf(Math.max(2.2, sec));
    const f = midiToFreq(midi);
    addPluck(b, SR, 0, f, 0.85, { t60: 3.2, bright: 0.86, pick: 0.09, damp: 0.2, rnd });
    addPluck(b, SR, 60, f * 1.003, 0.35, { t60: 2.6, bright: 0.7, pick: 0.16, damp: 0.24, rnd });
    biquad(b, SR, 'highpass', 105);
    saturate(b, 1.5);
    biquad(b, SR, 'peaking', 1500, 0.9, 4);
    biquad(b, SR, 'lowpass', 4200, 0.8);
    for (let i = 0; i < b.length; i++) {
      const t = i / SR;
      b[i]! *= 1 - 0.36 * Math.min(1, t / 0.4) * (0.5 - 0.5 * Math.cos(TAU * 5.6 * t));
    }
    normalizePeak(b, 0.85);
    fadeEdges(b, SR, 0.0015, 0.5);
    return b;
  });
}

/** Chorused clean electric: cavern chimes and post-rock arpeggios. */
export function clean(midi: number): Voice {
  return voice(`cl:${midi}`, (rnd) => {
    const dry = buf(3);
    addPluck(dry, SR, 0, midiToFreq(midi), 0.8, { t60: 4, bright: 0.5, pick: 0.32, damp: 0.24, rnd });
    const b = buf(3);
    for (let i = 0; i < b.length; i++) {
      const d = (0.011 + 0.0032 * Math.sin((TAU * 0.8 * i) / SR)) * SR;
      const j = i - d;
      const k = Math.floor(j);
      const wet = k > 0 ? dry[k]! + (dry[k + 1]! - dry[k]!) * (j - k) : 0;
      b[i] = dry[i]! * 0.7 + wet * 0.55 + Math.sin((TAU * midiToFreq(midi) * 2 * i) / SR) * Math.exp((-i / SR) * 3.4) * 0.07;
    }
    biquad(b, SR, 'highpass', 130);
    biquad(b, SR, 'lowpass', 3000, 0.7);
    normalizePeak(b, 0.8);
    fadeEdges(b, SR, 0.004, 0.8);
    return b;
  });
}

/** Controlled amp feedback swell. */
export function feedback(midi: number): Voice {
  return voice(`fb:${midi}`, (rnd) => {
    const b = buf(4.5);
    const f = midiToFreq(midi);
    for (let i = 0; i < b.length; i++) {
      const t = i / SR;
      const v = 1 + 0.004 * Math.sin(TAU * 4.6 * t);
      b[i] =
        (Math.sin(TAU * f * t * v) * Math.min(1, t / 1.6) +
          Math.sin(TAU * f * 2.0 * t) * 0.35 * Math.min(1, t / 2.8) +
          (rnd() - 0.5) * 0.04) *
        Math.min(1, (4.5 - t) / 1.2);
    }
    amp(b, 2.4, 0.5);
    normalizePeak(b, 0.7);
    fadeEdges(b, SR, 0.2, 0.6);
    return b;
  });
}

// ============================================================================
// BASS & SYNTHS
// ============================================================================

export type BassTone = 'round' | 'fuzz' | 'sub';

export function bass(midi: number, tone: BassTone = 'round'): Voice {
  return voice(`bs:${tone}:${midi}`, (rnd) => {
    const b = buf(2.2);
    const f = midiToFreq(midi);
    addPluck(b, SR, 0, f, 0.9, { t60: 2.6, bright: tone === 'fuzz' ? 0.6 : 0.36, pick: 0.2, damp: 0.34, rnd });
    for (let i = 0; i < b.length; i++) {
      const t = i / SR;
      // Weight the octave over the fundamental: that is the part small speakers can actually play.
      const body = Math.sin(TAU * f * t) * 0.26 + Math.sin(TAU * 2 * f * t) * 0.34;
      b[i]! += body * (tone === 'sub' ? 2 : 0.8) * Math.exp(-t * 1.5) * Math.min(1, t / 0.008);
    }
    if (tone === 'fuzz') {
      // Parallel blend: clean lows stay solid under the fuzz instead of farting out.
      const dirt = b.slice();
      biquad(dirt, SR, 'highpass', 140);
      saturate(dirt, 9, 0.2);
      biquad(dirt, SR, 'highpass', 120);
      biquad(dirt, SR, 'lowpass', 1900, 0.8);
      biquad(b, SR, 'lowpass', 240, 0.7);
      normalizePeak(b, 0.8);
      for (let i = 0; i < b.length; i++) b[i]! += dirt[i]! * 0.75 * Math.exp((-i / SR) * 0.8);
    } else {
      saturate(b, 1.5);
      biquad(b, SR, 'lowpass', tone === 'sub' ? 480 : 1500, 0.7);
    }
    biquad(b, SR, 'highpass', 46);
    biquad(b, SR, 'lowshelf', 80, 0.7, -4);
    normalizePeak(b, 0.9);
    fadeEdges(b, SR, 0.003, 0.4);
    return b;
  });
}

/** Resonant analog-style synth bass pluck. */
export function synthBass(midi: number, open = 0): Voice {
  return voice(`sb:${midi}:${open}`, (rnd) => {
    const b = buf(0.6);
    const f = midiToFreq(midi);
    let ph = rnd();
    let ph2 = 0;
    let l = 0;
    let bp = 0;
    for (let i = 0; i < b.length; i++) {
      const t = i / SR;
      const dt = f / SR;
      ph = (ph + dt) % 1;
      ph2 = (ph2 + dt * 0.503) % 1;
      const x = 2 * ph - 1 - polyBlep(ph, dt) + (ph2 < 0.5 ? 0.6 : -0.6);
      const fc = 240 + (1100 + open * 1200) * Math.exp(-t * (11 - open * 4));
      const g = 2 * Math.sin((Math.PI * fc) / SR);
      const h = x - l - 0.42 * bp;
      bp += g * h;
      l += g * bp;
      b[i] = softSat(l * 1.3) * Math.min(1, t / 0.003) * Math.exp(-t * 5.5);
    }
    biquad(b, SR, 'lowshelf', 110, 0.7, -5);
    normalizePeak(b, 0.85);
    fadeEdges(b, SR, 0.001, 0.15);
    return b;
  });
}

/** Slow detuned analog pad chord, attack and release baked in. */
export function pad(midis: readonly number[], sec: number, cutoff = 750): Voice {
  const dur = Math.round(sec * 2) / 2;
  return voice(
    `pd:${midis.join('.')}:${dur}:${cutoff}`,
    (rnd) => {
      const b = buf(dur, PAD_SR);
      for (const m of midis) {
        for (const d of [-6, 7]) {
          const dt = (midiToFreq(m) * cents(d + rnd() * 2)) / PAD_SR;
          let ph = rnd();
          for (let i = 0; i < b.length; i++) {
            ph += dt;
            if (ph >= 1) ph -= 1;
            b[i]! += 2 * ph - 1 - polyBlep(ph, dt);
          }
        }
      }
      let l1 = 0;
      let l2 = 0;
      for (let i = 0; i < b.length; i++) {
        const t = i / PAD_SR;
        const c = 1 - Math.exp((-TAU * cutoff * (0.7 + 0.3 * Math.sin(TAU * 0.11 * t))) / PAD_SR);
        l1 += c * (b[i]! - l1);
        l2 += c * (l1 - l2);
        const env = Math.min(1, t / (dur * 0.3), (dur - t) / (dur * 0.3));
        b[i] = l2 * env;
      }
      biquad(b, PAD_SR, 'highpass', 90);
      normalizePeak(b, 0.8);
      return b;
    },
    PAD_SR,
  );
}

/** Reversed, filtered breath: eerie sci-fi riser. */
export function swell(midi: number, sec = 2.4): Voice {
  return voice(`sw:${midi}:${sec}`, (rnd) => {
    const p = new SfxPad(sec, SR, rnd);
    const f = midiToFreq(midi);
    p.tone({ w: 'saw', f: [f, f * 0.94, sec], a: sec * 0.85, t: 0.06, g: 0.4, lp: 1200, vib: [3.1, 0.4] });
    p.tone({ f: [f * 2.01, f * 1.8, sec], a: sec * 0.88, t: 0.05, g: 0.3, vib: [4.3, 0.5] });
    p.noise({ m: 'bp', f: { pts: [[0, 300], [sec * 0.9, 1900]] }, q: 3, a: sec * 0.88, t: 0.04, g: 0.25 });
    normalizePeak(p.out, 0.7);
    fadeEdges(p.out, SR, 0.1, 0.08);
    return p.out;
  });
}

/** Soft frosted bell. */
export function bell(midi: number): Voice {
  return voice(`bl:${midi}`, (rnd) => {
    const p = new SfxPad(2, SR, rnd);
    const f = midiToFreq(midi);
    p.modes([f, f * 2.76, f * 5.4], 0.5, 0.5);
    normalizePeak(p.out, 0.7);
    fadeEdges(p.out, SR, 0.003, 0.4);
    return p.out;
  });
}

// ============================================================================
// DUSTY DRUM KIT
// ============================================================================

export type DrumName =
  | 'kick'
  | 'boom'
  | 'snare'
  | 'ghost'
  | 'rim'
  | 'hat'
  | 'ohat'
  | 'ride'
  | 'crash'
  | 'tomH'
  | 'tomM'
  | 'tomL'
  | 'stomp'
  | 'clap'
  | 'shaker'
  | 'tamb'
  | 'anvil'
  | 'clank'
  | 'tick';

const HAT_PARTIALS = [3170, 4230, 5410, 6370, 7590, 8810];

const DRUMS: Record<DrumName, (rnd: Rand) => SfxPad> = {
  kick: (rnd) => {
    const p = new SfxPad(0.5, SR, rnd);
    p.tone({ f: [190, 58, 0.028], t: 0.075, g: 1 });
    p.tone({ w: 'tri', f: [270, 104, 0.02], t: 0.05, g: 0.6 }); // chest
    p.noise({ m: 'bp', f: 2600, q: 0.9, t: 0.005, g: 0.5 }); // beater
    p.noise({ m: 'lp', f: 340, t: 0.07, g: 0.22, at: 0.012 }); // room
    return p.sat(2);
  },
  boom: (rnd) => {
    const p = new SfxPad(1.6, SR, rnd);
    p.tone({ f: [98, 41, 0.07], t: 0.36, g: 1 });
    p.noise({ m: 'lp', f: 240, a: 0.01, t: 0.22, g: 0.4 });
    return p.sat(1.4);
  },
  snare: (rnd) => {
    const p = new SfxPad(0.5, SR, rnd);
    p.tone({ f: [262, 186, 0.015], t: 0.06, g: 0.8 });
    p.tone({ f: [410, 331, 0.012], t: 0.035, g: 0.4 });
    p.noise({ m: 'bp', f: 2100, q: 0.6, t: 0.018, g: 0.8 });
    p.noise({ m: 'hp', f: 2900, t: 0.085, g: 0.42 }); // wires
    p.noise({ m: 'bp', f: 900, q: 0.6, t: 0.1, g: 0.2, at: 0.014 }); // room
    return p.sat(2.2);
  },
  ghost: (rnd) => {
    const p = new SfxPad(0.22, SR, rnd);
    p.tone({ f: [225, 182, 0.015], t: 0.03, g: 0.6 });
    p.noise({ m: 'bp', f: 2600, q: 0.7, t: 0.04, g: 0.4 });
    return p;
  },
  rim: (rnd) => {
    const p = new SfxPad(0.16, SR, rnd);
    p.modes([810, 1690, 2480], 0.022, 0.8);
    p.noise({ m: 'bp', f: 2000, q: 1.2, t: 0.006, g: 0.5 });
    return p;
  },
  hat: (rnd) => {
    const p = new SfxPad(0.16, SR, rnd);
    for (const f of HAT_PARTIALS) p.tone({ w: 'sq', f, t: 0.016, g: 0.09 });
    p.noise({ m: 'hp', f: 5600, t: 0.022, g: 0.5 });
    return p.filter('highpass', 3600);
  },
  ohat: (rnd) => {
    const p = new SfxPad(0.6, SR, rnd);
    for (const f of HAT_PARTIALS) p.tone({ w: 'sq', f, t: 0.11, g: 0.08 });
    p.noise({ m: 'hp', f: 4800, t: 0.13, g: 0.45 });
    return p.filter('highpass', 3200);
  },
  ride: (rnd) => {
    const p = new SfxPad(1.1, SR, rnd);
    p.modes([2960, 4180, 5230, 6880], 0.09, 0.25);
    p.modes([1540, 3890], 0.04, 0.4);
    p.noise({ m: 'bp', f: 5200, q: 0.7, t: 0.16, g: 0.2 });
    return p.filter('highpass', 1200);
  },
  crash: (rnd) => {
    const p = new SfxPad(2, SR, rnd);
    for (const f of [1870, 2930, ...HAT_PARTIALS]) p.tone({ w: 'sq', f: f * (0.98 + rnd() * 0.04), t: 0.3, g: 0.05 });
    p.noise({ m: 'hp', f: 2400, a: 0.002, t: 0.36, g: 0.6 });
    p.noise({ m: 'bp', f: 1300, q: 0.6, t: 0.1, g: 0.3 });
    return p.filter('highpass', 700);
  },
  tomH: (rnd) => tom(rnd, 168, 112),
  tomM: (rnd) => tom(rnd, 132, 86),
  tomL: (rnd) => tom(rnd, 104, 64),
  stomp: (rnd) => {
    const p = new SfxPad(0.5, SR, rnd);
    p.tone({ f: [118, 62, 0.02], t: 0.07, g: 1 });
    p.modes([182, 264, 391], 0.04, 0.4); // floorboards
    p.noise({ m: 'lp', f: 900, t: 0.03, g: 0.45 });
    return p.sat(1.5);
  },
  clap: (rnd) => {
    const p = new SfxPad(0.4, SR, rnd);
    for (const at of [0, 0.011, 0.024, 0.031]) p.noise({ m: 'bp', f: 1350 + rnd() * 300, q: 1.1, t: 0.012, g: 0.7, at });
    p.noise({ m: 'bp', f: 1200, q: 0.8, t: 0.07, g: 0.25, at: 0.03 });
    return p;
  },
  shaker: (rnd) => {
    const p = new SfxPad(0.14, SR, rnd);
    p.noise({ m: 'bp', f: 5600, q: 0.8, a: 0.018, t: 0.02, g: 0.6 });
    return p;
  },
  tamb: (rnd) => {
    const p = new SfxPad(0.3, SR, rnd);
    p.grains({ n: 26, from: 0, to: 0.14, f: [4600, 8600], t: 0.01, g: 0.4 });
    p.noise({ m: 'hp', f: 5200, t: 0.045, g: 0.3 });
    return p;
  },
  anvil: (rnd) => {
    const p = new SfxPad(1.1, SR, rnd);
    p.modes([520, 1270, 2110, 3180, 4020], 0.2, 0.5);
    p.noise({ m: 'bp', f: 2400, q: 0.8, t: 0.007, g: 0.8 });
    return p.sat(1.5);
  },
  clank: (rnd) => {
    const p = new SfxPad(0.35, SR, rnd);
    p.modes([340, 790, 1430, 2350], 0.045, 0.6);
    p.noise({ m: 'bp', f: 1500, q: 1.2, t: 0.012, g: 0.7 });
    return p.sat(1.8);
  },
  tick: (rnd) => {
    const p = new SfxPad(0.08, SR, rnd);
    p.modes([2900, 4600], 0.007, 0.7);
    return p;
  },
};

function tom(rnd: Rand, f0: number, f1: number): SfxPad {
  const p = new SfxPad(0.7, SR, rnd);
  p.tone({ f: [f0 * 1.25, f1, 0.05], t: 0.13, g: 1 });
  p.noise({ m: 'bp', f: f0 * 7, q: 0.8, t: 0.02, g: 0.4 });
  p.noise({ m: 'lp', f: 420, t: 0.1, g: 0.2, at: 0.01 });
  return p.sat(1.6);
}

/** `take` picks one of several micro-varied hits so repeated drums never machine-gun. */
export function drum(name: DrumName, take = 0): Voice {
  return voice(`dr:${name}:${take}`, (rnd) => {
    const p = DRUMS[name](rnd);
    normalizePeak(p.out, 0.9);
    fadeEdges(p.out, SR, 0, 0.05);
    return p.out;
  });
}
