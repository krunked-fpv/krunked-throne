/**
 * Bespoke procedural weapon & combat SFX bank (100% original, zero audio files).
 *
 * Each distinct weapon `fireSound` id has its own recipe here, and weapons that *share* a fireSound id
 * in `data/weapons.ts` (e.g. SMG / Machinegun / Assault Rifle all emit `sndMachinegun`) get an
 * additional per-weapon voice through `resolveWeaponVoice()`. Recipes are rendered once into short
 * cached buffers with several micro-varied takes, so a shot at runtime costs one BufferSource.
 */

import { SfxPad, fadeEdges, hashString, makeRng, perceivedLoudness, scaleInPlace, softSat } from './dsp';

export interface SfxRecipe {
  /** Rendered length in seconds. */
  dur: number;
  /** Relative loudness (1 = reference pistol). */
  loud: number;
  /** 0..1 amount this cue ducks the music bus (big guns & explosions only). */
  duck?: number;
  /** Number of micro-varied takes to rotate through. */
  takes?: number;
  paint: (s: SfxPad) => void;
}

/** Per-take pitch/filter micro-variation. Combined with per-shot rate jitter this lands in ±4–7%. */
export const SFX_TAKE_VARIATION = 0.025;
export const SFX_RATE_JITTER_MAX = 0.045;
const DEFAULT_TAKES = 4;
const TARGET_LOUDNESS = 0.24;

// ============================================================================
// SHARED LAYER BUILDERS
// ============================================================================

type Thump = readonly [f0: number, f1: number, sweep: number, decay: number, gain: number];
/** Keeps sub thumps felt-not-dominant so guns still separate on laptop speakers. */
const THUMP_GAIN = 0.62;

type Crack = readonly [freq: number, q: number, decay: number, gain: number];

function thump(s: SfxPad, [f0, f1, sw, t, g]: Thump, at = 0): void {
  s.tone({ f: [f0, f1, sw], t, g: g * THUMP_GAIN, at });
}

function crack(s: SfxPad, [f, q, t, g]: Crack, at = 0): void {
  s.noise({ m: 'bp', f: [f * 1.3, f * 0.7, t * 2], q, t, g, at });
}

/** Gunpowder: transient snap, mid crack, chest thump and a filtered report tail. */
function gun(
  s: SfxPad,
  o: {
    snap: number;
    crack: Crack;
    thump: Thump;
    tail?: readonly [freq: number, decay: number, gain: number];
    sat?: number;
    slap?: number;
  },
): void {
  s.noise({ m: 'hp', f: 3800, t: 0.005, g: o.snap });
  crack(s, o.crack);
  thump(s, o.thump);
  if (o.tail) s.noise({ m: 'lp', f: [o.tail[0] * 2, o.tail[0], 0.03], q: 0.7, t: o.tail[1], g: o.tail[2], at: 0.006 });
  s.sat(o.sat ?? 1.8);
  if (o.slap) s.slap(o.slap);
}

/** Shell blast: 70–130 Hz sub-boom under a wide gritty mid blast. */
function blast(
  s: SfxPad,
  o: { sub: Thump; mid: readonly [from: number, to: number, decay: number, gain: number]; crack?: number; sat?: number },
): void {
  thump(s, o.sub);
  s.tone({ w: 'tri', f: [o.sub[0] * 2.1, o.sub[1] * 1.4, o.sub[2]], t: o.sub[3] * 0.5, g: o.sub[4] * 0.35 });
  s.noise({ m: 'lp', f: [o.mid[0], o.mid[1], o.mid[2] * 0.8], q: 0.9, t: o.mid[2], g: o.mid[3] });
  s.noise({ m: 'hp', f: 2600, t: 0.012, g: o.crack ?? 0.5 });
  s.sat(o.sat ?? 2.4);
}

/** Pump-action "chk-CHK". */
function pump(s: SfxPad, at: number, g: number, pitch = 1): void {
  s.noise({ m: 'bp', f: 1500 * pitch, q: 2.5, t: 0.016, g: g * 1.1, at });
  s.modes([760 * pitch, 1630 * pitch], 0.02, g * 0.4, at);
  s.noise({ m: 'bp', f: 2300 * pitch, q: 2.2, t: 0.02, g: g * 1.4, at: at + 0.085 });
  s.modes([980 * pitch, 2140 * pitch, 3300 * pitch], 0.026, g * 0.45, at + 0.085);
}

/** Crossbow release: KS bowstring twang, wooden limb knock and a whistling air zip. Zero gunpowder. */
function bow(
  s: SfxPad,
  o: { f: number; wood: readonly number[]; woodG?: number; zip: readonly [from: number, to: number]; zipG?: number; t60?: number },
): void {
  s.modes([2400, 3700], 0.006, 0.35);
  s.pluck(o.f, o.t60 ?? 0.32, 0.85, 0.95, 0.002, 0.12, 0.12);
  s.pluck(o.f * 1.007, (o.t60 ?? 0.32) * 0.8, 0.7, 0.5, 0.004, 0.16, 0.2);
  s.modes(o.wood, 0.026, o.woodG ?? 0.5, 0.001);
  s.noise({
    m: 'bp',
    f: { pts: [[0, o.zip[0] * 0.5], [0.02, o.zip[0]], [0.16, o.zip[1]]] },
    q: 5,
    a: 0.012,
    t: 0.05,
    g: o.zipG ?? 0.5,
    at: 0.008,
  });
}

/** Swung object: air whoosh that swells *into* the hit instead of cracking on frame 0. */
function swing(s: SfxPad, lo: number, hi: number, at: number, g = 0.8, width = 0.09): void {
  s.noise({
    m: 'bp',
    f: { pts: [[0, lo], [at, hi], [at + width * 1.6, lo * 0.8]] },
    q: 1.6,
    a: at,
    t: width * 0.5,
    g,
  });
}

/** Hollow launcher tube. */
function tube(s: SfxPad, f: number, g: number, t = 0.07): void {
  s.tone({ w: 'tri', f: { pts: [[0, f * 2.2], [0.018, f * 1.25], [0.12, f]] }, t, g, a: 0.002 });
  s.noise({ m: 'bp', f: [f * 3.2, f * 1.9, 0.04], q: 7, t: t * 0.7, g: g * 0.9, a: 0.002 });
  s.modes([f * 4.1, f * 6.6], 0.018, g * 0.25);
}

/** Rocket motor ignition: click, then a roar that swells up. */
function ignite(s: SfxPad, o: { lo: number; hi: number; rise: number; t: number; g: number; rumble: number }): void {
  s.modes([1900, 3100], 0.008, 0.25);
  s.noise({
    m: 'bp',
    f: { pts: [[0, o.lo], [o.rise, o.hi], [o.rise + o.t * 3, o.lo * 0.7]] },
    q: 0.75,
    a: o.rise,
    t: o.t,
    g: o.g,
    am: [34, 0.28],
  });
  s.noise({ m: 'lp', f: [420, 150, o.t * 2], q: 0.9, a: o.rise * 0.6, t: o.t * 1.3, g: o.g * 1.3 });
  s.tone({ w: 'saw', f: [o.rumble * 1.4, o.rumble, 0.2], t: o.t, a: o.rise, g: o.g * 0.3, lp: 400, vib: [19, 0.6] });
}

/** Descending resonant laser sweep with harmonic sizzle. */
function zap(
  s: SfxPad,
  o: { f0: number; f1: number; sweep: number; t: number; w?: 'sine' | 'saw' | 'sq' | 'tri'; fm?: readonly [number, number, number]; sizzle?: number },
): void {
  s.tone({ w: o.w ?? 'saw', f: [o.f0, o.f1, o.sweep], t: o.t, g: 0.7, fm: o.fm, lp: 7200 });
  s.tone({ w: 'sine', f: [o.f0 * 1.5, o.f1 * 1.5, o.sweep * 0.9], t: o.t * 0.7, g: 0.35 });
  if (o.sizzle) s.noise({ m: 'bp', f: [o.f0 * 1.9, o.f1 * 4, o.sweep], q: 4, t: o.t * 0.9, g: o.sizzle });
}

/** Sub-heavy plasma orb: BWOOOM body with a slowing WUB wobble. */
function plasma(
  s: SfxPad,
  o: { sub0: number; sub1: number; t: number; wub: number; body: number; bright?: number; a?: number },
): void {
  s.tone({ f: [o.sub0, o.sub1, o.t * 0.4], t: o.t, a: o.a ?? 0.006, g: 0.95 });
  s.tone({
    w: 'saw',
    f: [o.body, o.body * 0.42, o.t * 0.6],
    t: o.t * 0.9,
    a: o.a ?? 0.006,
    g: 0.85,
    lp: o.bright ?? 1100,
    am: [o.wub, 0.75],
  });
  s.tone({ w: 'saw', f: [o.body * 1.012, o.body * 0.427, o.t * 0.6], t: o.t * 0.8, a: o.a ?? 0.006, g: 0.7, lp: (o.bright ?? 1100) * 0.8 });
  s.noise({ m: 'bp', f: [2400, 500, o.t * 0.4], q: 6, t: o.t * 0.5, g: 0.28, wob: [o.wub, 0.6] });
  s.sat(1.5);
}

/** High-voltage arc: jagged pitch, random gating, static. */
function arc(s: SfxPad, o: { f: number; t: number; g?: number; crackle: number; hum?: number }): void {
  const g = o.g ?? 0.6;
  s.noise({ m: 'hp', f: 5200, t: 0.006, g: g * 1.2 });
  s.tone({ w: 'sq', f: [o.f * 1.6, o.f, o.t * 0.6], t: o.t, g: g * 0.55, jag: [190, 1.1], gate: [120, 0.62], lp: 5200 });
  s.noise({ m: 'bp', f: 4600, q: 1.4, t: o.t * 1.1, g: g * 0.95, gate: [150, 0.42], wob: [23, 0.7] });
  s.grains({ n: o.crackle, from: 0, to: o.t * 3.2, f: [2600, 8200], t: 0.0035, g: g * 1.1 });
  if (o.hum) s.tone({ w: 'saw', f: 118, t: o.t * 1.2, g: o.hum, lp: 700 });
}

/** Burning fuel: swept roar + embers. Slow attack, no transient crack. */
function fire(s: SfxPad, o: { lo: number; hi: number; a: number; t: number; g?: number; embers: number; growl?: number }): void {
  const g = o.g ?? 0.9;
  s.noise({
    m: 'bp',
    f: { pts: [[0, o.lo], [o.a * 1.6, o.hi], [o.a + o.t * 2.5, o.lo * 0.8]] },
    q: 0.8,
    a: o.a,
    t: o.t,
    g,
    am: [27, 0.22],
  });
  s.noise({ m: 'lp', f: 260, q: 0.8, a: o.a, t: o.t * 1.1, g: g * 0.9 });
  s.noise({ m: 'hp', f: 5200, a: o.a * 1.2, t: o.t * 0.8, g: g * 0.1 });
  s.grains({ n: o.embers, from: o.a * 0.5, to: o.a + o.t * 3, f: [2200, 6800], t: 0.003, g: g * 0.55 });
  if (o.growl) s.tone({ w: 'saw', f: o.growl, a: o.a, t: o.t, g: g * 0.3, lp: 420, vib: [23, 1.4] });
}

/** Spinning saw-blade ring. */
function blade(s: SfxPad, f: number, spin: number, t: number, g = 0.6): void {
  s.tone({ f: { pts: [[0, f * 0.6], [0.05, f], [0.4, f * 1.08]] }, a: 0.008, t, g: g * 0.6, fm: [1.414, 1.6, t * 1.5], am: [spin, 0.6] });
  s.tone({ f: { pts: [[0, f * 1.7], [0.06, f * 2.76]] }, a: 0.01, t: t * 0.8, g: g * 0.35, am: [spin * 1.01, 0.7] });
  s.noise({ m: 'bp', f: { pts: [[0, 2600], [0.07, 6200]] }, q: 6, a: 0.012, t: t * 0.6, g: g * 0.7, am: [spin, 0.8] });
}

function boing(s: SfxPad, f: number, g: number, t = 0.07): void {
  s.tone({ f: { pts: [[0, f * 0.7], [0.03, f * 1.35], [0.14, f]] }, t, g, vib: [31, 1.6] });
  s.modes([f * 6.8, f * 11.3], 0.05, g * 0.3, 0.004);
}

/** Plasma-blade hum sweeping past the ear: VWOOM-ZSSSH. */
function saber(s: SfxPad, f: number, at: number, t: number, g = 0.8): void {
  for (const d of [1, 1.013]) {
    s.tone({
      w: 'saw',
      f: { pts: [[0, f * 0.82 * d], [at, f * 1.4 * d], [at + t * 2, f * 0.88 * d]] },
      a: at,
      t,
      g: g * 0.5,
      lp: 1700,
      am: [f * 0.25, 0.25],
    });
  }
  s.noise({ m: 'bp', f: { pts: [[0, 900], [at, 3800], [at + t * 2, 1400]] }, q: 2.5, a: at, t: t * 0.8, g: g * 0.6 });
}

function clang(s: SfxPad, freqs: readonly number[], t: number, g: number, at: number): void {
  s.noise({ m: 'bp', f: 2600, q: 0.8, t: 0.005, g: g * 0.8, at });
  s.modes(freqs, t, g, at);
}

function wet(s: SfxPad, g: number, at = 0): void {
  s.noise({ m: 'bp', f: { pts: [[0, 420], [0.04, 1300], [0.1, 340]] }, q: 2.6, t: 0.05, g, at, gate: [70, 0.7] });
  s.tone({ f: { pts: [[0, 190], [0.05, 320], [0.12, 110]] }, t: 0.045, g: g * 0.6, at });
}

/** Golden-weapon signature: a short ringing coin glint over the base weapon. */
function gold(s: SfxPad): void {
  s.modes([2637, 3951, 5919], 0.1, 0.2, 0.012);
}

/** Ultra-weapon signature: radioactive shimmer. */
function ultra(s: SfxPad, g = 0.3): void {
  s.tone({ w: 'tri', f: [880, 440, 0.12], t: 0.12, g, am: [24, 0.8], at: 0.01 });
  s.tone({ f: [1760, 1320, 0.1], t: 0.1, g: g * 0.6, am: [31, 0.8], at: 0.01 });
}

/** Cursed-weapon signature: a detuned whisper dragging behind the shot. */
function curse(s: SfxPad): void {
  s.tone({ w: 'saw', f: [110, 61, 0.2], a: 0.03, t: 0.1, g: 0.22, lp: 500, vib: [13, 1.2] });
  s.noise({ m: 'bp', f: { pts: [[0, 3000], [0.18, 700]] }, q: 7, a: 0.05, t: 0.06, g: 0.22 });
}

// ============================================================================
// WEAPON FIRE RECIPES (keyed by data/weapons.ts `fireSound`)
// ============================================================================

const R: Record<string, SfxRecipe> = {};

function def(key: string, dur: number, loud: number, paint: (s: SfxPad) => void, extra?: Partial<SfxRecipe>): void {
  R[key] = { dur, loud, paint, ...extra };
}

function derive(key: string, base: string, extraPaint: (s: SfxPad) => void, over?: Partial<SfxRecipe>): void {
  const b = R[base]!;
  R[key] = {
    ...b,
    ...over,
    paint: (s) => {
      b.paint(s);
      extraPaint(s);
    },
  };
}

// --- Pistols & revolvers: dry snap, upper-mid crack, brass tick -------------------------------------
const pistolPaint = (s: SfxPad): void => {
  gun(s, { snap: 0.9, crack: [2300, 1, 0.014, 1], thump: [290, 105, 0.016, 0.03, 0.75], tail: [700, 0.045, 0.28], sat: 1.7, slap: 0.25 });
  s.modes([4300, 6150], 0.018, 0.12, 0.026);
};
def('sndPistol', 0.26, 1, pistolPaint);
def('sndRustyRevolver', 0.28, 0.95, (s) => {
  gun(s, { snap: 0.25, crack: [1050, 1.8, 0.022, 1], thump: [210, 92, 0.02, 0.035, 0.7], tail: [420, 0.06, 0.35], sat: 2.6 });
  s.grains({ n: 7, from: 0.03, to: 0.14, f: [1300, 2600], t: 0.006, g: 0.25 });
});
def('sndHeavyRevoler', 0.5, 1.25, (s) => {
  gun(s, { snap: 1, crack: [1500, 0.7, 0.03, 1.1], thump: [190, 58, 0.03, 0.085, 1.1], tail: [520, 0.12, 0.5], sat: 2.8, slap: 0.45 });
  s.modes([3100, 4700], 0.02, 0.1, 0.05);
});
derive('sndGoldPistol', 'sndPistol', gold, { dur: 0.4 });
def('sndUltraPistol', 0.45, 1.25, (s) => {
  gun(s, { snap: 1, crack: [1800, 0.7, 0.028, 1], thump: [170, 60, 0.03, 0.07, 1], tail: [600, 0.09, 0.4], sat: 2.6, slap: 0.3 });
  ultra(s);
});
def('sndFrogPistol', 0.26, 1, (s) => {
  s.tone({ w: 'sq', f: { pts: [[0, 240], [0.03, 420], [0.12, 130]] }, t: 0.04, g: 0.7, lp: 1500, am: [46, 0.85] });
  wet(s, 0.6);
  crack(s, [1500, 1.4, 0.01, 0.6]);
});
derive('sndGoldFrogPistol', 'sndFrogPistol', gold, { dur: 0.4 });
def('sndSeekerPistol', 0.32, 0.95, (s) => {
  bow(s, { f: 294, wood: [520, 1180], woodG: 0.35, zip: [4200, 2600], t60: 0.16 });
  s.tone({ w: 'tri', f: { pts: [[0, 900], [0.06, 1700], [0.2, 1300]] }, a: 0.02, t: 0.06, g: 0.3, vib: [42, 2.5], at: 0.02 });
});
def('sndSmartgun', 0.18, 0.95, (s) => {
  gun(s, { snap: 0.7, crack: [2700, 1.4, 0.009, 0.9], thump: [260, 130, 0.015, 0.022, 0.55], sat: 1.6 });
  s.tone({ w: 'sq', f: { pts: [[0, 1250], [0.05, 2100]] }, t: 0.03, g: 0.28, at: 0.02, lp: 3600 });
});
def('sndTurretFire', 0.24, 1, (s) => {
  gun(s, { snap: 0.5, crack: [1900, 1.6, 0.014, 0.9], thump: [160, 88, 0.015, 0.035, 0.8], sat: 2 });
  clang(s, [410, 870, 1520], 0.03, 0.3, 0.012);
  s.tone({ w: 'saw', f: [380, 620, 0.06], t: 0.04, g: 0.18, at: 0.05, lp: 1400 });
});

// --- SMG / machineguns / assault rifles: staccato barks -----------------------------------------------
def('sndMachinegun', 0.2, 1, (s) => {
  gun(s, { snap: 0.6, crack: [1750, 1, 0.016, 1], thump: [185, 82, 0.018, 0.034, 0.65], tail: [520, 0.03, 0.22], sat: 2.2, slap: 0.15 });
  s.modes([1250, 2730], 0.01, 0.18, 0.02);
});
def('sndTripleMachinegun', 0.24, 1.1, (s) => {
  for (const [i, at] of [0, 0.009, 0.019].entries()) {
    crack(s, [1500 + i * 420, 1, 0.014, 0.75], at);
    thump(s, [195 - i * 14, 78, 0.018, 0.032, 0.55], at);
  }
  s.noise({ m: 'hp', f: 3600, t: 0.005, g: 0.6 });
  s.noise({ m: 'lp', f: 620, t: 0.045, g: 0.3 });
  s.sat(2.8);
});
def('sndQuadMachinegun', 0.28, 1.15, (s) => {
  for (const [i, at] of [0, 0.007, 0.016, 0.027].entries()) {
    crack(s, [1150 + i * 350, 0.8, 0.018, 0.7], at);
    thump(s, [165 - i * 10, 64, 0.02, 0.045, 0.6], at);
  }
  s.noise({ m: 'lp', f: 480, t: 0.06, g: 0.45 });
  s.sat(3.4);
  s.slap(0.25);
});
def('sndRogueRifle', 0.24, 1, (s) => {
  gun(s, { snap: 0.9, crack: [3100, 1.5, 0.013, 1], thump: [320, 150, 0.014, 0.024, 0.55], tail: [1500, 0.04, 0.25], sat: 1.6 });
  crack(s, [4200, 1.8, 0.009, 0.7], 0.021); // bolt slap
  s.tone({ w: 'sq', f: [1500, 500, 0.02], t: 0.02, g: 0.22, lp: 4200 });
});
def('sndGruntFire', 0.2, 0.95, (s) => {
  gun(s, { snap: 0.5, crack: [3000, 2, 0.012, 1], thump: [330, 150, 0.014, 0.022, 0.6], sat: 1.6 });
  s.tone({ w: 'sq', f: [1900, 900, 0.018], t: 0.02, g: 0.35, lp: 5000 });
});
def('sndHyperRifle', 0.14, 1, (s) => {
  s.noise({ m: 'hp', f: 5200, t: 0.004, g: 0.8 });
  crack(s, [3600, 2.2, 0.009, 1]);
  s.tone({ w: 'saw', f: [1500, 260, 0.01], t: 0.018, g: 0.55, lp: 5200 });
  thump(s, [240, 120, 0.01, 0.018, 0.5]);
  s.sat(1.8);
});
def('sndHeavyMachinegun', 0.3, 1.2, (s) => {
  gun(s, { snap: 0.6, crack: [1050, 0.8, 0.03, 1], thump: [135, 50, 0.025, 0.07, 1.15], tail: [360, 0.06, 0.4], sat: 3.2, slap: 0.2 });
  s.modes([620, 1390, 2280], 0.022, 0.22, 0.03);
});
const minigunPaint = (s: SfxPad): void => {
  thump(s, [120, 64, 0.02, 0.034, 1]);
  crack(s, [880, 1.1, 0.018, 0.95]);
  s.noise({ m: 'hp', f: 3000, t: 0.004, g: 0.4 });
  s.sat(2.8);
  s.tone({ w: 'saw', f: [470, 520, 0.1], a: 0.01, t: 0.05, hold: 0.03, g: 0.16, lp: 1500, am: [30, 0.5] });
  s.modes([1480, 2960], 0.008, 0.2, 0.022);
};
def('sndMinigun', 0.17, 1, minigunPaint);
def('sndDoubleMinigun', 0.18, 1.1, (s) => {
  thump(s, [105, 52, 0.02, 0.04, 1]);
  thump(s, [132, 70, 0.02, 0.03, 0.7], 0.012);
  crack(s, [700, 1, 0.02, 0.9]);
  crack(s, [1150, 1, 0.014, 0.8], 0.013);
  s.sat(3.4);
  s.tone({ w: 'saw', f: 352, a: 0.01, t: 0.05, hold: 0.04, g: 0.2, lp: 1200, am: [30, 0.5] });
});

// --- Pop / bouncer / party -------------------------------------------------------------------------------
def('sndPopgun', 0.16, 1, (s) => {
  s.tone({ f: { pts: [[0, 240], [0.012, 620], [0.05, 520]] }, t: 0.02, g: 1 });
  s.noise({ m: 'bp', f: 780, q: 9, t: 0.018, g: 0.9 });
  s.modes([1180], 0.012, 0.3);
});
def('sndBouncerSmg', 0.26, 1, (s) => {
  boing(s, 245, 0.8, 0.05);
  crack(s, [1400, 1.4, 0.01, 0.5]);
  s.modes([1960, 3120], 0.06, 0.28, 0.01);
});
def('sndBouncerShotgun', 0.45, 1.15, (s) => {
  thump(s, [150, 74, 0.03, 0.06, 0.8]);
  s.noise({ m: 'lp', f: [1800, 500, 0.06], t: 0.05, g: 0.7 });
  s.sat(2);
  boing(s, 172, 0.75, 0.1);
  boing(s, 231, 0.35, 0.08);
  s.modes([1470, 2390, 3500], 0.09, 0.2, 0.02);
});
def('sndPartyHorn', 0.5, 0.9, (s) => {
  s.tone({ w: 'saw', f: { pts: [[0, 310], [0.05, 466], [0.3, 440], [0.42, 300]] }, a: 0.02, hold: 0.16, t: 0.06, g: 0.5, lp: 2400, vib: [27, 0.5] });
  s.tone({ w: 'sq', f: { pts: [[0, 312], [0.05, 470], [0.3, 446]] }, a: 0.02, hold: 0.14, t: 0.06, g: 0.3, lp: 3000 });
  s.noise({ m: 'bp', f: 1900, q: 3, a: 0.01, hold: 0.1, t: 0.08, g: 0.3, am: [27, 0.6] });
  s.grains({ n: 18, from: 0.02, to: 0.4, f: [2600, 7000], t: 0.004, g: 0.2 });
});

// --- Shotguns, slugs, flak -----------------------------------------------------------------------------
def('sndShotgun', 0.52, 1.3, (s) => {
  blast(s, { sub: [150, 72, 0.04, 0.085, 1], mid: [4200, 480, 0.085, 0.9], crack: 0.6, sat: 2.6 });
  s.slap(0.3);
  pump(s, 0.27, 0.26);
}, { duck: 0.16 });
def('sndDoubleShotgun', 0.72, 1.5, (s) => {
  blast(s, { sub: [128, 54, 0.05, 0.13, 1.1], mid: [3600, 320, 0.13, 1], crack: 0.8, sat: 3.4 });
  s.noise({ m: 'bp', f: [900, 400, 0.08], q: 0.8, t: 0.07, g: 0.6, at: 0.016 });
  s.grains({ n: 26, from: 0.01, to: 0.16, f: [500, 2600], t: 0.006, g: 0.4 });
  s.sat(1.6);
  s.slap(0.4);
  pump(s, 0.42, 0.18, 0.75);
}, { duck: 0.28 });
def('sndSawedOffShotgun', 0.5, 1.45, (s) => {
  blast(s, { sub: [172, 84, 0.03, 0.07, 0.9], mid: [6200, 900, 0.07, 1.1], crack: 1, sat: 4 });
  s.grains({ n: 22, from: 0.02, to: 0.24, f: [900, 4200], t: 0.005, g: 0.28 });
  s.slap(0.5, 1.4);
}, { duck: 0.22 });
derive('sndGoldShotgun', 'sndShotgun', gold);
def('sndUltraShotgun', 0.7, 1.5, (s) => {
  blast(s, { sub: [118, 50, 0.05, 0.14, 1.1], mid: [3800, 380, 0.11, 0.9], crack: 0.7, sat: 2.8 });
  ultra(s, 0.36);
  s.slap(0.35);
}, { duck: 0.26 });
def('sndEraser', 0.42, 1.3, (s) => {
  s.noise({ m: 'bp', f: { pts: [[0, 5200], [0.14, 380]] }, q: 3.4, t: 0.07, g: 1.2 });
  s.noise({ m: 'bp', f: { pts: [[0, 7400], [0.1, 900]] }, q: 5, t: 0.05, g: 0.7, am: [95, 0.7] });
  thump(s, [110, 60, 0.04, 0.09, 1]);
  s.sat(2.2);
}, { duck: 0.18 });
def('sndWaveGun', 0.46, 1.15, (s) => {
  s.noise({ m: 'bp', f: 900, q: 2.6, t: 0.11, g: 1, wob: [17, 1.1] });
  s.tone({ f: { pts: [[0, 420], [0.06, 180], [0.12, 340], [0.2, 130]] }, t: 0.1, g: 0.75, vib: [17, 3] });
  thump(s, [130, 70, 0.03, 0.06, 0.7]);
  s.sat(1.8);
});
def('sndSlugger', 0.46, 1.35, (s) => {
  thump(s, [155, 62, 0.03, 0.1, 1.1]);
  crack(s, [1250, 0.9, 0.022, 0.9]);
  s.noise({ m: 'hp', f: 3000, t: 0.006, g: 0.5 });
  s.sat(2.6);
  s.modes([1180, 1870, 3010], 0.085, 0.26, 0.006);
  pump(s, 0.28, 0.14, 0.9);
}, { duck: 0.16 });
def('sndHeavySlugger', 0.62, 1.5, (s) => {
  thump(s, [124, 44, 0.04, 0.16, 1.2]);
  crack(s, [820, 0.8, 0.035, 0.9]);
  s.sat(3.2);
  s.modes([690, 1130, 1920], 0.12, 0.28, 0.008);
  s.slap(0.3);
}, { duck: 0.28 });
def('sndSuperSlugger', 0.66, 1.5, (s) => {
  for (const at of [0, 0.012, 0.022, 0.035, 0.05]) {
    thump(s, [160, 58, 0.03, 0.09, 0.6], at);
    crack(s, [1400, 0.9, 0.018, 0.6], at);
  }
  s.sat(3);
  s.modes([1020, 1610, 2480, 3560], 0.11, 0.22, 0.02);
  s.slap(0.3);
}, { duck: 0.28 });
def('sndHyperSlugger', 0.4, 1.35, (s) => {
  s.noise({ m: 'hp', f: 4600, t: 0.007, g: 1 });
  s.tone({ w: 'saw', f: [2100, 150, 0.018], t: 0.04, g: 0.6, lp: 4600 });
  thump(s, [180, 70, 0.02, 0.08, 1]);
  s.sat(2.4);
  s.modes([2210, 3490], 0.13, 0.22, 0.004);
}, { duck: 0.16 });
def('sndFlakCannon', 0.6, 1.4, (s) => {
  tube(s, 128, 0.7, 0.07);
  blast(s, { sub: [140, 66, 0.04, 0.1, 1], mid: [2600, 420, 0.08, 0.8], crack: 0.4, sat: 2.2 });
  s.grains({ n: 46, from: 0.02, to: 0.38, f: [2200, 6800], t: 0.008, g: 0.34 });
}, { duck: 0.22 });
def('sndSuperFlakCannon', 0.85, 1.55, (s) => {
  tube(s, 86, 0.9, 0.12);
  blast(s, { sub: [112, 44, 0.06, 0.18, 1.2], mid: [2200, 300, 0.13, 0.9], crack: 0.5, sat: 3 });
  s.grains({ n: 90, from: 0.03, to: 0.65, f: [1700, 6200], t: 0.01, g: 0.36 });
}, { duck: 0.34 });
def('sndFireShotgun', 0.6, 1.3, (s) => {
  blast(s, { sub: [132, 74, 0.04, 0.07, 0.8], mid: [2200, 500, 0.06, 0.6], crack: 0.2, sat: 1.8 });
  fire(s, { lo: 480, hi: 1500, a: 0.04, t: 0.11, g: 1.1, embers: 26 });
}, { duck: 0.12 });
def('sndDoubleFireShotgun', 0.8, 1.45, (s) => {
  blast(s, { sub: [112, 56, 0.05, 0.12, 1], mid: [1800, 380, 0.09, 0.7], crack: 0.25, sat: 2.4 });
  fire(s, { lo: 320, hi: 1100, a: 0.05, t: 0.18, g: 1.3, embers: 44, growl: 62 });
}, { duck: 0.24 });
def('sndSeekerShotgun', 0.42, 1.15, (s) => {
  for (const [i, at] of [0, 0.018, 0.039, 0.063].entries()) s.pluck(131 + i * 29, 0.2, 0.85, 0.65, at);
  s.modes([240, 610], 0.045, 0.6);
  s.noise({ m: 'bp', f: { pts: [[0, 2000], [0.04, 4600], [0.2, 2200]] }, q: 4, a: 0.02, t: 0.07, g: 0.6 });
  for (const at of [0.03, 0.06]) s.tone({ w: 'tri', f: { pts: [[0, 800], [0.07, 1650], [0.2, 1250]] }, a: 0.02, t: 0.06, g: 0.2, vib: [38, 2], at });
});

// --- Flame -----------------------------------------------------------------------------------------------
def('sndFlamerStart', 0.44, 0.95, (s) => fire(s, { lo: 360, hi: 1050, a: 0.035, t: 0.1, embers: 18 }));
def('sndDragonStart', 0.62, 1.1, (s) => {
  fire(s, { lo: 210, hi: 720, a: 0.04, t: 0.16, embers: 20, growl: 74 });
  s.tone({ w: 'saw', f: { pts: [[0, 92], [0.08, 118], [0.4, 66]] }, a: 0.04, t: 0.13, g: 0.45, lp: 620, am: [39, 0.6] });
  s.sat(1.7);
});
def('sndIncinerator', 0.3, 0.95, (s) => {
  fire(s, { lo: 1100, hi: 2300, a: 0.02, t: 0.055, g: 0.8, embers: 14 });
  s.noise({ m: 'hp', f: 4200, a: 0.015, t: 0.05, g: 0.4 });
});
def('sndFlameCannon', 0.85, 1.4, (s) => {
  tube(s, 130, 0.9, 0.06);
  fire(s, { lo: 420, hi: 1700, a: 0.13, t: 0.26, g: 1.2, embers: 60, growl: 85 });
  s.sat(1.6);
}, { duck: 0.22 });
def('sndFlare', 0.7, 1.05, (s) => {
  tube(s, 235, 0.65, 0.05);
  s.noise({ m: 'bp', f: { pts: [[0, 2200], [0.12, 5400], [0.6, 4200]] }, q: 2.4, a: 0.05, t: 0.18, g: 0.55, am: [61, 0.5], at: 0.03 });
  s.tone({ f: { pts: [[0, 900], [0.3, 1900]] }, a: 0.05, t: 0.12, g: 0.16, at: 0.05, vib: [19, 0.6] });
  s.grains({ n: 24, from: 0.06, to: 0.6, f: [3200, 7600], t: 0.003, g: 0.3 });
});

// --- Bows, bolts, splinters, discs -----------------------------------------------------------------------
def('sndCrossbow', 0.5, 1.05, (s) => bow(s, { f: 147, wood: [310, 690, 1240], zip: [5200, 1700] }));
def('sndHeavyCrossbow', 0.7, 1.25, (s) => {
  bow(s, { f: 82, wood: [170, 390, 720], woodG: 0.9, zip: [3400, 900], zipG: 0.7, t60: 0.6 });
  s.noise({ m: 'lp', f: 320, t: 0.03, g: 0.6 });
}, { duck: 0.08 });
def('sndSuperCrossbow', 0.62, 1.25, (s) => {
  // Five strings let go in an audible rake, each with its own latch snap.
  for (const [i, at] of [0, 0.026, 0.05, 0.078, 0.108].entries()) {
    s.pluck(123 + i * 24, 0.3, 0.85, 0.6, at, 0.12, 0.12);
    s.noise({ m: 'bp', f: 2300 + i * 350, q: 2, t: 0.008, g: 0.5, at });
  }
  bow(s, { f: 110, wood: [260, 570, 1080], woodG: 0.7, zip: [4600, 1300], zipG: 0.9 });
}, { duck: 0.08 });
derive('sndGoldCrossbow', 'sndCrossbow', gold);
def('sndUltraCrossbow', 0.65, 1.25, (s) => {
  bow(s, { f: 131, wood: [280, 620, 1150], zip: [6000, 1100], zipG: 0.9, t60: 0.45 });
  ultra(s, 0.4);
});
def('sndSplinterGun', 0.34, 1.05, (s) => {
  s.noise({ m: 'hp', f: 3400, t: 0.016, g: 0.55 });
  s.modes([880, 1930], 0.012, 0.6);
  s.pluck(330, 0.1, 0.9, 0.5);
  for (const at of [0.012, 0.024, 0.033, 0.047, 0.062]) s.noise({ m: 'bp', f: [5600, 2600, 0.03], q: 7, t: 0.014, g: 0.55, at });
});
def('sndSplinterPistol', 0.24, 0.9, (s) => {
  s.noise({ m: 'hp', f: 4600, t: 0.01, g: 0.5 });
  s.modes([1320, 2700], 0.009, 0.6);
  s.pluck(494, 0.07, 0.9, 0.4);
  for (const at of [0.01, 0.026]) s.noise({ m: 'bp', f: [7000, 3400, 0.03], q: 8, t: 0.012, g: 0.5, at });
});
def('sndSuperSplinterGun', 0.46, 1.2, (s) => {
  s.noise({ m: 'bp', f: 1900, q: 1.2, t: 0.03, g: 0.7 });
  s.modes([520, 1180, 2100], 0.02, 0.7);
  s.pluck(196, 0.16, 0.9, 0.6);
  for (let i = 0; i < 12; i++) s.noise({ m: 'bp', f: [5000 - i * 180, 1900, 0.04], q: 7, t: 0.016, g: 0.45, at: 0.008 + i * 0.013 });
});
def('sndDiscgun', 0.62, 1.1, (s) => {
  s.modes([640, 1470], 0.015, 0.5);
  blade(s, 1180, 47, 0.13);
});
def('sndSuperDiscGun', 0.85, 1.3, (s) => {
  s.modes([430, 1010], 0.03, 0.7);
  blade(s, 820, 33, 0.2);
  blade(s, 1010, 41, 0.17, 0.45);
  blade(s, 1330, 52, 0.15, 0.4);
}, { duck: 0.1 });

// --- Launchers -------------------------------------------------------------------------------------------
def('sndGrenade', 0.36, 1.2, (s) => {
  tube(s, 148, 1, 0.062);
  s.noise({ m: 'lp', f: [900, 260, 0.04], a: 0.004, t: 0.05, g: 0.35 });
});
derive('sndGoldGrenade', 'sndGrenade', gold, { dur: 0.45 });
def('sndUltraGrenade', 0.6, 1.35, (s) => {
  tube(s, 112, 1.1, 0.09);
  ultra(s, 0.4);
}, { duck: 0.12 });
def('sndGrenadeRifle', 0.24, 1.1, (s) => {
  tube(s, 232, 0.9, 0.036);
  crack(s, [1600, 1.2, 0.012, 0.5]);
  s.modes([1500, 2420], 0.012, 0.22, 0.03);
});
def('sndGrenadeShotgun', 0.46, 1.3, (s) => {
  for (const [i, at] of [0, 0.014, 0.03, 0.047].entries()) s.tone({ w: 'tri', f: [(132 + i * 22) * 2, 132 + i * 22, 0.02], t: 0.05, g: 0.5, at });
  tube(s, 150, 0.5, 0.05);
  thump(s, [130, 66, 0.04, 0.08, 0.8]);
  s.noise({ m: 'lp', f: [1600, 340, 0.05], t: 0.06, g: 0.5 });
  s.sat(1.7);
}, { duck: 0.16 });
def('sndHeavyNader', 0.55, 1.35, (s) => {
  tube(s, 84, 1.1, 0.11);
  s.noise({ m: 'lp', f: 240, t: 0.09, g: 0.7 });
  clang(s, [330, 710], 0.05, 0.28, 0.1);
}, { duck: 0.16 });
def('sndToxicLauncher', 0.55, 1.15, (s) => {
  tube(s, 164, 0.9, 0.06);
  for (let i = 0; i < 6; i++) s.tone({ f: { pts: [[0, 210 + i * 45], [0.04, 420 + i * 60]] }, a: 0.006, t: 0.018, g: 0.4, at: 0.06 + i * 0.055 });
  s.noise({ m: 'bp', f: 3200, q: 1.4, a: 0.05, t: 0.12, g: 0.22, at: 0.04 });
});
def('sndClusterLauncher', 0.6, 1.25, (s) => {
  tube(s, 140, 0.95, 0.07);
  s.grains({ n: 16, from: 0.06, to: 0.34, f: [900, 2100], t: 0.012, g: 0.5 });
}, { duck: 0.12 });
def('sndHyperLauncher', 0.5, 1.3, (s) => {
  s.noise({ m: 'bp', f: { pts: [[0, 6200], [0.1, 700]] }, q: 2, t: 0.06, g: 0.9 });
  s.tone({ w: 'saw', f: [1300, 110, 0.03], t: 0.07, g: 0.5, lp: 3600 });
  tube(s, 118, 0.8, 0.08);
}, { duck: 0.16 });
def('sndBloodLauncher', 0.5, 1.15, (s) => {
  tube(s, 126, 0.8, 0.06);
  wet(s, 0.9, 0.015);
});
def('sndBloodCannon', 0.75, 1.35, (s) => {
  tube(s, 74, 1, 0.12);
  wet(s, 1.1, 0.01);
  wet(s, 0.8, 0.09);
  s.grains({ n: 20, from: 0.05, to: 0.45, f: [300, 1200], t: 0.012, g: 0.4 });
  s.sat(1.6);
}, { duck: 0.2 });
def('sndRocket', 0.8, 1.25, (s) => {
  ignite(s, { lo: 420, hi: 2100, rise: 0.055, t: 0.17, g: 0.95, rumble: 82 });
  thump(s, [150, 70, 0.03, 0.05, 0.6]);
}, { duck: 0.14 });
derive('sndGoldRocket', 'sndRocket', (s) => {
  gold(s);
  s.modes([2637, 3951], 0.2, 0.55, 0.05);
});
def('sndSuperBazooka', 1.05, 1.5, (s) => {
  ignite(s, { lo: 260, hi: 1500, rise: 0.08, t: 0.27, g: 1.1, rumble: 56 });
  ignite(s, { lo: 500, hi: 2600, rise: 0.12, t: 0.18, g: 0.5, rumble: 74 });
  thump(s, [120, 48, 0.04, 0.12, 1]);
  s.sat(1.8);
}, { duck: 0.28 });
def('sndNukeFire', 1.4, 1.55, (s) => {
  s.tone({ w: 'sq', f: { pts: [[0, 660], [0.09, 990]] }, t: 0.035, g: 0.28, lp: 2400 });
  thump(s, [96, 34, 0.08, 0.3, 1.2], 0.05);
  s.noise({ m: 'lp', f: { pts: [[0, 200], [0.22, 1900], [1.2, 160]] }, q: 1.1, a: 0.16, t: 0.36, g: 1.2, am: [21, 0.3], at: 0.04 });
  s.tone({ w: 'saw', f: { pts: [[0, 38], [0.3, 72], [1.2, 40]] }, a: 0.12, t: 0.4, g: 0.5, lp: 320, vib: [14, 0.8], at: 0.04 });
  s.sat(2);
}, { duck: 0.4 });

// --- Lasers ---------------------------------------------------------------------------------------------
def('sndLaser', 0.26, 1, (s) => zap(s, { f0: 3400, f1: 420, sweep: 0.026, t: 0.042, sizzle: 0.4 }));
derive('sndGoldLaser', 'sndLaser', gold, { dur: 0.4 });
def('sndUltraLaser', 0.45, 1.2, (s) => {
  zap(s, { f0: 2900, f1: 260, sweep: 0.045, t: 0.07, w: 'sq', sizzle: 0.45 });
  ultra(s, 0.4);
});
def('sndLaserCannon', 0.85, 1.45, (s) => {
  zap(s, { f0: 1500, f1: 92, sweep: 0.1, t: 0.19, sizzle: 0.35, fm: [0.5, 0.8, 0.2] });
  s.tone({ w: 'saw', f: [190, 62, 0.12], t: 0.2, g: 0.6, lp: 900 });
  s.noise({ m: 'hp', f: 4200, t: 0.02, g: 0.5 });
  s.sat(1.8);
}, { duck: 0.26 });

// --- Plasma --------------------------------------------------------------------------------------------
def('sndPlasma', 0.5, 1.15, (s) => plasma(s, { sub0: 190, sub1: 72, t: 0.1, wub: 17, body: 420 }));
derive('sndGoldPlasma', 'sndPlasma', gold);
def('sndPlasmaRifle', 0.36, 1.1, (s) => plasma(s, { sub0: 260, sub1: 98, t: 0.065, wub: 24, body: 610, bright: 1700 }));
def('sndPlasmaMinigun', 0.26, 1, (s) => plasma(s, { sub0: 340, sub1: 140, t: 0.042, wub: 34, body: 880, bright: 2400, a: 0.003 }));
def('sndPlasmaBig', 0.85, 1.4, (s) => plasma(s, { sub0: 132, sub1: 48, t: 0.19, wub: 12, body: 260, bright: 900, a: 0.012 }), { duck: 0.24 });
def('sndPlasmaHuge', 1.5, 1.65, (s) => {
  plasma(s, { sub0: 104, sub1: 31, t: 0.38, wub: 8, body: 170, bright: 780, a: 0.02 });
  s.tone({ w: 'saw', f: { pts: [[0, 82], [0.2, 130], [1.2, 48]] }, a: 0.05, t: 0.34, g: 0.5, lp: 1000, am: [8, 0.8] });
  s.noise({ m: 'bp', f: { pts: [[0, 300], [0.16, 2600], [1, 400]] }, q: 2, a: 0.08, t: 0.25, g: 0.45 });
  s.sat(1.5);
}, { duck: 0.5 });
def('sndDevastator', 0.95, 1.5, (s) => {
  plasma(s, { sub0: 150, sub1: 44, t: 0.2, wub: 19, body: 330, bright: 1500 });
  s.noise({ m: 'hp', f: 2600, t: 0.03, g: 0.6 });
  s.grains({ n: 40, from: 0.02, to: 0.5, f: [700, 3400], t: 0.01, g: 0.35 });
  s.sat(1.6);
}, { duck: 0.32 });

// --- Lightning -----------------------------------------------------------------------------------------
def('sndLightningPistol', 0.36, 1, (s) => arc(s, { f: 1300, t: 0.06, crackle: 26 }));
def('sndLightningRifle', 0.5, 1.1, (s) => arc(s, { f: 820, t: 0.1, crackle: 40, hum: 0.25 }));
def('sndLightningShotgun', 0.6, 1.3, (s) => {
  arc(s, { f: 1050, t: 0.11, crackle: 70 });
  arc(s, { f: 640, t: 0.09, g: 0.5, crackle: 30 });
  thump(s, [140, 72, 0.03, 0.06, 0.7]);
}, { duck: 0.14 });
def('sndLightningCannon', 1, 1.4, (s) => {
  arc(s, { f: 420, t: 0.24, crackle: 110, hum: 0.6 });
  s.tone({ w: 'saw', f: { pts: [[0, 60], [0.3, 180], [0.9, 80]] }, a: 0.03, t: 0.22, g: 0.45, lp: 1200, am: [50, 0.6] });
  thump(s, [120, 46, 0.05, 0.14, 0.9]);
  s.sat(1.7);
}, { duck: 0.26 });

// --- Melee -----------------------------------------------------------------------------------------------
def('sndWrench', 0.5, 1.1, (s) => {
  swing(s, 520, 1900, 0.055);
  clang(s, [740, 1690, 2960, 4420], 0.085, 0.42, 0.06);
});
derive('sndGoldWrench', 'sndWrench', gold);
def('sndScrewdriver', 0.24, 0.85, (s) => {
  swing(s, 1500, 4400, 0.025, 0.8, 0.04);
  s.modes([3300, 5400], 0.025, 0.35, 0.03);
});
derive('sndGoldScrewdriver', 'sndScrewdriver', gold, { dur: 0.36 });
def('sndShovel', 0.7, 1.2, (s) => {
  swing(s, 300, 1150, 0.09, 1, 0.14);
  clang(s, [392, 910, 1660, 2540], 0.14, 0.42, 0.1);
  thump(s, [120, 72, 0.03, 0.05, 0.5], 0.1);
});
def('sndUltraShovel', 0.8, 1.3, (s) => {
  for (const at of [0.06, 0.11, 0.16]) swing(s, 360, 1400, at, 0.6, 0.1);
  clang(s, [392, 910, 1660], 0.13, 0.36, 0.12);
  ultra(s, 0.34);
});
def('sndHammer', 0.75, 1.35, (s) => {
  swing(s, 170, 640, 0.12, 1.1, 0.16);
  thump(s, [105, 46, 0.04, 0.12, 1.2], 0.13);
  clang(s, [236, 590, 1180], 0.09, 0.4, 0.13);
  s.sat(1.7);
}, { duck: 0.1 });
def('sndBloodHammer', 0.7, 1.3, (s) => {
  swing(s, 180, 620, 0.1, 1, 0.14);
  thump(s, [112, 52, 0.04, 0.09, 1], 0.11);
  wet(s, 1, 0.11);
});
def('sndChickenSword', 0.55, 1.05, (s) => {
  swing(s, 900, 3600, 0.05, 0.8, 0.07);
  s.modes([2190, 3470, 5230], 0.13, 0.3, 0.045);
});
def('sndBlackSword', 0.75, 1.25, (s) => {
  swing(s, 320, 1900, 0.07, 0.9, 0.12);
  s.modes([880, 1325, 2460, 3180], 0.2, 0.28, 0.06);
  s.tone({ w: 'saw', f: [98, 55, 0.2], a: 0.05, t: 0.14, g: 0.3, lp: 420, vib: [9, 0.8] });
});
def('sndJackHammer', 0.26, 1.15, (s) => {
  for (const at of [0, 0.045]) {
    thump(s, [140, 74, 0.015, 0.022, 1], at);
    crack(s, [1100, 1.6, 0.012, 0.9], at);
    s.modes([930, 2110], 0.02, 0.35, at + 0.003);
  }
  s.noise({ m: 'hp', f: 3800, a: 0.01, t: 0.04, g: 0.25, at: 0.06 });
  s.sat(2.2);
});
def('sndGuitar', 0.95, 1.15, (s) => {
  swing(s, 380, 1300, 0.06, 0.7, 0.1);
  for (const [i, f] of [82.4, 123.5, 164.8, 196, 246.9].entries()) s.pluck(f, 0.9, 0.75, 0.4, 0.062 + i * 0.006, 0.2);
  s.modes([210, 430, 860], 0.03, 0.6, 0.06);
});
def('sndElectricGuitarHit1', 1.1, 1.3, (s) => {
  for (const [i, f] of [82.4, 123.5, 164.8].entries()) s.pluck(f, 1.6, 0.9, 0.7, 0.04 + i * 0.004, 0.1);
  s.sat(6, 0.2);
  s.filter('highpass', 110);
  s.filter('lowpass', 3400);
  s.filter('lowpass', 3800);
  arc(s, { f: 900, t: 0.07, g: 0.3, crackle: 22 });
});
def('sndEnergySword', 0.62, 1.2, (s) => saber(s, 118, 0.075, 0.12));
def('sndEnergyScrewdriver', 0.34, 1, (s) => saber(s, 262, 0.03, 0.055));
def('sndEnergyHammer', 0.85, 1.35, (s) => {
  saber(s, 66, 0.12, 0.18, 1);
  thump(s, [130, 42, 0.05, 0.13, 1], 0.13);
  s.sat(1.5);
}, { duck: 0.12 });
def('sndLightningHammer', 0.8, 1.3, (s) => {
  swing(s, 180, 700, 0.1, 0.9, 0.14);
  thump(s, [116, 50, 0.04, 0.09, 0.9], 0.11);
  s.noise({ m: 'bp', f: 4400, q: 1.4, t: 0.12, g: 0.7, gate: [150, 0.42], at: 0.11 });
  s.grains({ n: 50, from: 0.11, to: 0.5, f: [2400, 8000], t: 0.004, g: 0.7 });
}, { duck: 0.12 });
// Gun Gun literally hurls a gun: mechanical ka-chunk + tumbling clatter.
def('sndWeaponPickup', 0.3, 0.95, (s) => {
  s.noise({ m: 'bp', f: 1300, q: 2.4, t: 0.014, g: 0.8 });
  s.modes([620, 1410, 2650], 0.03, 0.5, 0.002);
  s.noise({ m: 'bp', f: 2500, q: 2, t: 0.016, g: 1, at: 0.075 });
  s.modes([930, 2070, 3420], 0.05, 0.5, 0.077);
});

// ============================================================================
// PER-WEAPON VOICES for weapons that share a fireSound id in data/weapons.ts
// ============================================================================

export const WEAPON_VOICE_PREFIX = 'wep:';
const W = (id: string): string => WEAPON_VOICE_PREFIX + id;

def(W('smg'), 0.13, 0.9, (s) => {
  gun(s, { snap: 0.8, crack: [3100, 1.4, 0.009, 1], thump: [285, 155, 0.012, 0.018, 0.5], sat: 1.5 });
  s.modes([3600, 5100], 0.008, 0.14, 0.014);
});
def(W('assault_rifle'), 0.3, 1.1, (s) =>
  gun(s, { snap: 1, crack: [1350, 0.7, 0.026, 1.1], thump: [165, 62, 0.02, 0.052, 0.8], tail: [760, 0.07, 0.4], sat: 2.6, slap: 0.35 }));
def(W('heavy_assault_rifle'), 0.36, 1.25, (s) => {
  gun(s, { snap: 0.9, crack: [900, 0.6, 0.036, 1.1], thump: [150, 46, 0.025, 0.085, 1.2], tail: [560, 0.09, 0.45], sat: 3.6, slap: 0.4 });
  s.modes([2100, 3400], 0.014, 0.12, 0.04);
});
def(W('pop_rifle'), 0.15, 1, (s) => {
  s.tone({ f: { pts: [[0, 420], [0.01, 980], [0.04, 840]] }, t: 0.015, g: 1 });
  s.noise({ m: 'bp', f: 1320, q: 8, t: 0.013, g: 0.9 });
  crack(s, [3000, 1.5, 0.006, 0.5]);
});
def(W('assault_slugger'), 0.36, 1.25, (s) => {
  thump(s, [185, 78, 0.02, 0.06, 1.1]);
  crack(s, [1700, 1, 0.018, 1]);
  s.sat(2.6);
  s.modes([1560, 2470], 0.05, 0.24, 0.004);
}, { duck: 0.1 });
def(W('gatling_slugger'), 0.38, 1.3, (s) => {
  thump(s, [142, 66, 0.025, 0.07, 1.1]);
  crack(s, [1050, 1, 0.022, 0.9]);
  s.sat(3);
  s.tone({ w: 'saw', f: [330, 420, 0.1], a: 0.02, t: 0.07, g: 0.2, lp: 1100, am: [30, 0.5] });
  clang(s, [840, 1960], 0.03, 0.25, 0.07);
}, { duck: 0.12 });
derive(W('golden_slugger'), 'sndSlugger', gold);
def(W('idpd_slugger'), 0.42, 1.25, (s) => {
  thump(s, [170, 70, 0.025, 0.08, 1]);
  crack(s, [2100, 1.6, 0.018, 0.9]);
  s.tone({ w: 'sq', f: [1500, 320, 0.03], t: 0.04, g: 0.35, lp: 4200 });
  s.sat(2.2);
  s.modes([2490, 3920], 0.07, 0.2, 0.004);
}, { duck: 0.12 });
def(W('auto_shotgun'), 0.4, 1.25, (s) => {
  blast(s, { sub: [168, 88, 0.03, 0.062, 1], mid: [4600, 700, 0.058, 0.9], crack: 0.6, sat: 2.6 });
  clang(s, [1120, 2360], 0.016, 0.3, 0.075);
  s.modes([860, 1820], 0.012, 0.24, 0.125);
}, { duck: 0.14 });
def(W('auto_flame_shotgun'), 0.46, 1.2, (s) => {
  blast(s, { sub: [160, 92, 0.03, 0.05, 0.8], mid: [2600, 700, 0.045, 0.6], crack: 0.25, sat: 1.8 });
  fire(s, { lo: 700, hi: 2000, a: 0.03, t: 0.07, g: 1, embers: 18 });
}, { duck: 0.1 });
def(W('auto_grenade_shotgun'), 0.38, 1.25, (s) => {
  for (const f of [172, 205, 236]) tube(s, f, 0.55, 0.04);
  thump(s, [150, 78, 0.03, 0.05, 0.8]);
  clang(s, [1050, 2200], 0.016, 0.25, 0.09);
  s.sat(1.7);
}, { duck: 0.12 });
def(W('laser_rifle'), 0.4, 1.15, (s) => {
  zap(s, { f0: 1900, f1: 170, sweep: 0.05, t: 0.075, sizzle: 0.3 });
  thump(s, [150, 70, 0.03, 0.06, 0.7]);
  s.sat(1.6);
});
def(W('laser_minigun'), 0.15, 0.95, (s) => zap(s, { f0: 2500, f1: 700, sweep: 0.014, t: 0.022, w: 'sq', sizzle: 0.3 }));
def(W('ion_cannon'), 1.2, 1.5, (s) => {
  s.tone({ f: { pts: [[0, 180], [0.22, 2400], [0.3, 70]] }, a: 0.02, t: 0.28, g: 0.6, fm: [2, 0.7, 0.4] });
  s.tone({ w: 'saw', f: [140, 46, 0.2], a: 0.02, t: 0.3, g: 0.7, lp: 900, at: 0.18 });
  s.noise({ m: 'bp', f: { pts: [[0, 600], [0.2, 5200], [0.9, 500]] }, q: 2, a: 0.16, t: 0.2, g: 0.6 });
  s.sat(1.7);
}, { duck: 0.36 });
def(W('lightning_smg'), 0.2, 0.95, (s) => arc(s, { f: 2000, t: 0.03, crackle: 12 }));
def(W('idpd_plasma_minigun'), 0.24, 1, (s) => {
  plasma(s, { sub0: 400, sub1: 170, t: 0.036, wub: 42, body: 1120, bright: 3200, a: 0.003 });
  s.tone({ w: 'sq', f: [2300, 1200, 0.02], t: 0.015, g: 0.2, lp: 5000 });
});
def(W('gatling_bazooka'), 0.5, 1.2, (s) => {
  ignite(s, { lo: 620, hi: 2700, rise: 0.03, t: 0.09, g: 0.95, rumble: 104 });
  thump(s, [165, 84, 0.025, 0.04, 0.7]);
  clang(s, [720, 1540], 0.03, 0.22, 0.1);
}, { duck: 0.1 });
derive(W('golden_nuke_launcher'), 'sndNukeFire', gold);
def(W('toxic_bow'), 0.6, 1.05, (s) => {
  bow(s, { f: 165, wood: [330, 720, 1290], zip: [4300, 1500] });
  for (let i = 0; i < 4; i++) s.tone({ f: { pts: [[0, 260 + i * 60], [0.04, 520 + i * 70]] }, a: 0.006, t: 0.016, g: 0.3, at: 0.07 + i * 0.05 });
});
def(W('auto_crossbow'), 0.3, 1, (s) => {
  bow(s, { f: 208, wood: [420, 900, 1600], zip: [5800, 2400], t60: 0.14 });
  s.modes([1700, 2900], 0.008, 0.3, 0.06);
  s.modes([1500, 2600], 0.008, 0.26, 0.1);
});
def(W('heavy_auto_crossbow'), 0.4, 1.15, (s) => {
  bow(s, { f: 117, wood: [240, 530, 980], woodG: 0.8, zip: [4000, 1300], zipG: 0.6, t60: 0.22 });
  clang(s, [760, 1620], 0.015, 0.22, 0.09);
});
def(W('heavy_splinter_gun'), 0.5, 1.2, (s) => {
  thump(s, [170, 92, 0.02, 0.04, 0.8]);
  s.modes([390, 860, 1620], 0.024, 0.8);
  s.pluck(147, 0.2, 0.9, 0.6);
  for (const at of [0.01, 0.024, 0.041, 0.06]) s.noise({ m: 'bp', f: [3600, 1300, 0.04], q: 6, t: 0.022, g: 0.6, at });
});
def(W('sticky_launcher'), 0.4, 1.15, (s) => {
  tube(s, 178, 0.9, 0.05);
  wet(s, 0.55, 0.05);
  s.tone({ f: { pts: [[0, 340], [0.07, 170]] }, t: 0.03, g: 0.4, at: 0.08 });
});
def(W('eggplant'), 0.4, 1.1, (s) => {
  swing(s, 420, 1300, 0.055, 0.8);
  s.tone({ f: [230, 105, 0.03], t: 0.05, g: 1, at: 0.06 });
  wet(s, 0.6, 0.06);
});
derive(W('golden_hammer'), 'sndHammer', gold);
def(W('gun_gun'), 0.5, 1.15, (s) => {
  R.sndWeaponPickup!.paint(s);
  swing(s, 500, 1700, 0.11, 0.6, 0.1);
  thump(s, [170, 84, 0.03, 0.05, 0.8]);
  s.grains({ n: 9, from: 0.18, to: 0.42, f: [900, 2600], t: 0.012, g: 0.4 });
});

// ============================================================================
// EXPLOSIONS
// ============================================================================

function explosion(s: SfxPad, size: number): void {
  s.noise({ m: 'hp', f: 2200, t: 0.012, g: 0.6 });
  thump(s, [130 / Math.sqrt(size), 34, 0.07 * size, 0.2 * size, 1.25]);
  s.noise({ m: 'lp', f: [3800, 130, 0.09 * size], q: 1.1, t: 0.17 * size, g: 1.15 });
  s.sat(3 + size * 0.5);
  s.grains({ n: Math.floor(34 * size), from: 0.07, to: 0.62 * size, f: [350, 2600], t: 0.007, g: 0.24 });
  s.noise({ m: 'lp', f: 190, a: 0.06, t: 0.26 * size, g: 0.4 });
  s.slap(0.2, 1.8);
}
def('sndExplosionS', 0.7, 1.35, (s) => explosion(s, 0.62), { duck: 0.22 });
def('sndExplosion', 1.15, 1.6, (s) => explosion(s, 1), { duck: 0.36 });
def('sndExplosionL', 1.6, 1.75, (s) => explosion(s, 1.45), { duck: 0.45 });
def('sndExplosionCar', 1.4, 1.65, (s) => {
  explosion(s, 1.15);
  clang(s, [310, 740, 1390, 2120], 0.16, 0.2, 0.05);
  s.grains({ n: 16, from: 0.2, to: 1.1, f: [900, 3000], t: 0.02, g: 0.16 });
}, { duck: 0.4 });
def('sndNukeExplosion', 2.4, 1.9, (s) => {
  explosion(s, 2);
  s.tone({ f: [58, 26, 0.5], a: 0.02, t: 0.6, g: 0.9 });
  s.noise({ m: 'lp', f: { pts: [[0, 180], [0.4, 520], [2, 110]] }, a: 0.3, t: 0.55, g: 0.55 });
}, { duck: 0.6 });
def('sndFlakExplode', 0.6, 1.25, (s) => {
  explosion(s, 0.5);
  s.grains({ n: 50, from: 0, to: 0.4, f: [2400, 7200], t: 0.008, g: 0.26 });
}, { duck: 0.16 });
def('sndSuperFlakExplode', 0.9, 1.45, (s) => {
  explosion(s, 0.85);
  s.grains({ n: 90, from: 0, to: 0.7, f: [2000, 6800], t: 0.01, g: 0.26 });
}, { duck: 0.3 });
def('sndPlasmaBigExplode', 1.1, 1.5, (s) => {
  plasma(s, { sub0: 160, sub1: 38, t: 0.24, wub: 14, body: 300, bright: 1300 });
  s.noise({ m: 'lp', f: [3200, 200, 0.12], t: 0.16, g: 0.8 });
  s.sat(2);
}, { duck: 0.36 });
def('sndCorpseExplo', 0.7, 1.3, (s) => {
  explosion(s, 0.6);
  wet(s, 0.7, 0.02);
}, { duck: 0.16 });
def('sndBloodLauncherExplo', 0.75, 1.35, (s) => {
  explosion(s, 0.65);
  wet(s, 0.9, 0.01);
  wet(s, 0.6, 0.11);
}, { duck: 0.2 });
def('sndGeneratorBreak', 1.5, 1.65, (s) => {
  explosion(s, 1.2);
  arc(s, { f: 500, t: 0.3, g: 0.4, crackle: 60 });
}, { duck: 0.4 });

// ============================================================================
// HITS, KILLS, PICKUPS, FEEDBACK
// ============================================================================

def('hit_confirm', 0.07, 0.62, (s) => {
  s.modes([2350, 3560], 0.011, 0.6);
  s.noise({ m: 'bp', f: 1500, q: 1.4, t: 0.006, g: 0.8 });
  thump(s, [380, 190, 0.008, 0.014, 0.6]);
});
def('hit_confirm_kill', 0.2, 0.85, (s) => {
  s.modes([1760, 2640, 4180], 0.04, 0.5);
  s.noise({ m: 'bp', f: 2300, q: 1, t: 0.01, g: 0.8 });
  thump(s, [260, 82, 0.02, 0.04, 1]);
});
def('hit_flesh', 0.2, 0.9, (s) => {
  thump(s, [260, 88, 0.02, 0.032, 1]);
  s.noise({ m: 'bp', f: [1700, 620, 0.02], q: 1.2, t: 0.02, g: 0.85 });
  s.sat(1.6);
});
def('hit_wall', 0.16, 0.7, (s) => {
  s.noise({ m: 'bp', f: 2500, q: 1.2, t: 0.012, g: 0.9 });
  s.modes([720, 1260], 0.012, 0.4);
  s.grains({ n: 5, from: 0.01, to: 0.09, f: [1200, 3600], t: 0.004, g: 0.3 });
});
def('hit_metal', 0.36, 0.8, (s) => clang(s, [1270, 2680, 4390], 0.055, 0.6, 0));
def('hit_heavy', 0.34, 1.1, (s) => {
  thump(s, [150, 48, 0.03, 0.075, 1.2]);
  s.noise({ m: 'bp', f: [900, 350, 0.04], q: 1, t: 0.04, g: 0.9 });
  s.sat(2);
});
def('hit_energy', 0.22, 0.85, (s) => {
  zap(s, { f0: 1500, f1: 300, sweep: 0.02, t: 0.03, sizzle: 0.3 });
  s.grains({ n: 8, from: 0, to: 0.1, f: [2400, 6000], t: 0.003, g: 0.4 });
});
def('kill_crunch', 0.42, 1.1, (s) => {
  thump(s, [210, 52, 0.03, 0.07, 1.1]);
  s.noise({ m: 'bp', f: [1600, 340, 0.05], q: 1, t: 0.05, g: 0.9 });
  s.tone({ w: 'saw', f: [340, 70, 0.05], t: 0.05, g: 0.45, lp: 1400 });
  s.sat(2.4);
  s.grains({ n: 14, from: 0.02, to: 0.24, f: [380, 1600], t: 0.009, g: 0.35 });
});
def('kill_boss', 1.5, 1.6, (s) => {
  explosion(s, 1.2);
  s.tone({ w: 'saw', f: { pts: [[0, 190], [0.5, 120], [1.3, 42]] }, a: 0.02, t: 0.4, g: 0.5, lp: 800, vib: [11, 1.5] });
  s.sat(1.6);
}, { duck: 0.4 });
def('player_death', 1.1, 1.4, (s) => {
  thump(s, [140, 38, 0.08, 0.2, 1.2]);
  s.noise({ m: 'bp', f: [1400, 260, 0.1], q: 1, t: 0.09, g: 0.8 });
  s.tone({ w: 'saw', f: { pts: [[0, 330], [0.6, 82]] }, t: 0.25, g: 0.5, lp: 1200, vib: [7, 0.8] });
  s.sat(1.9);
}, { duck: 0.4 });
// Boss entrance: a fuzzed low power chord slamming down over a gong and a sub drop.
def('boss_sting', 1.3, 1.2, (s) => {
  for (const [i, f] of [41.2, 61.7, 82.4, 123.5].entries()) s.pluck(f, 2.4, 0.85, 0.6, i * 0.007, 0.16, 0.12);
  s.sat(5, 0.15);
  s.filter('highpass', 70);
  s.filter('peaking', 1800, 1, 5);
  s.filter('lowpass', 3000);
  s.tone({ w: 'saw', f: [98, 61.7, 0.4], a: 0.03, t: 0.28, g: 0.3, lp: 900 });
  thump(s, [92, 32, 0.12, 0.28, 0.9]);
  s.modes([187, 421, 655, 1130], 0.32, 0.16);
}, { duck: 0.4 });
def('rad_pickup', 0.28, 0.72, (s) => {
  for (const [i, f] of [1318.5, 1975.5, 2637].entries()) s.modes([f, f * 2.01, f * 3.03], 0.045 + i * 0.012, 0.42, i * 0.03);
});
def('ammo_pickup', 0.3, 0.9, (s) => {
  s.noise({ m: 'bp', f: 1800, q: 2, t: 0.01, g: 0.7 });
  s.modes([690, 1520], 0.016, 0.5);
  s.noise({ m: 'bp', f: 2700, q: 2, t: 0.01, g: 0.7, at: 0.06 });
  s.modes([988, 1976, 2964], 0.06, 0.42, 0.062);
});
def('hp_pickup', 0.6, 0.95, (s) => {
  for (const [i, f] of [392, 493.9, 587.3, 784].entries()) {
    s.tone({ w: 'tri', f, a: 0.006, t: 0.09, g: 0.42, at: i * 0.055 });
    s.tone({ f: f * 2, a: 0.006, t: 0.07, g: 0.16, at: i * 0.055 });
  }
});
def('chest_open', 0.7, 1.05, (s) => {
  thump(s, [150, 74, 0.02, 0.05, 0.9]);
  s.modes([240, 520, 910], 0.03, 0.6);
  s.noise({ m: 'bp', f: { pts: [[0, 500], [0.09, 1300]] }, q: 6, a: 0.02, t: 0.04, g: 0.45, at: 0.02, gate: [90, 0.6] });
  for (const [i, f] of [784, 1174.7, 1568].entries()) s.modes([f, f * 2.01], 0.11, 0.26, 0.12 + i * 0.05);
});
def('chest_big', 1, 1.2, (s) => {
  thump(s, [110, 50, 0.03, 0.1, 1.1]);
  clang(s, [190, 430, 820], 0.06, 0.5, 0);
  for (const [i, f] of [587.3, 784, 1174.7, 1568, 2349].entries()) s.modes([f, f * 2.01], 0.16, 0.26, 0.12 + i * 0.06);
});
def('generic_pickup', 0.3, 0.8, (s) => {
  s.modes([880, 1760], 0.05, 0.5);
  s.modes([1318.5, 2637], 0.06, 0.45, 0.06);
});
def('empty_click', 0.12, 0.75, (s) => {
  s.noise({ m: 'bp', f: 2900, q: 3, t: 0.004, g: 1 });
  s.modes([1750, 3900], 0.006, 0.6);
  s.noise({ m: 'bp', f: 1900, q: 3, t: 0.005, g: 0.8, at: 0.036 });
  s.modes([1180, 2600], 0.008, 0.45, 0.036);
});
def('deflect', 0.4, 1, (s) => {
  clang(s, [1860, 3330, 5210], 0.085, 0.6, 0);
  s.noise({ m: 'bp', f: { pts: [[0, 2600], [0.1, 6000]] }, q: 4, t: 0.03, g: 0.35 });
});
def('reload_shell', 0.3, 0.8, (s) => pump(s, 0, 0.8));
def('reload_bolt', 0.22, 0.7, (s) => {
  for (const at of [0, 0.03, 0.058]) s.modes([1300, 2350], 0.008, 0.5, at);
  s.modes([410, 880], 0.02, 0.7, 0.09);
});
def('reload_nade', 0.24, 0.8, (s) => {
  tube(s, 310, 0.3, 0.02);
  s.modes([520, 1140, 2050], 0.02, 0.6, 0.06);
  s.noise({ m: 'bp', f: 1700, q: 2, t: 0.012, g: 0.8, at: 0.06 });
});
def('reload_energy', 0.3, 0.7, (s) => {
  s.tone({ w: 'saw', f: { pts: [[0, 180], [0.2, 620]] }, a: 0.06, t: 0.05, g: 0.5, lp: 1800, am: [22, 0.5] });
  s.modes([1480], 0.03, 0.3, 0.17);
});
def('reload_spark', 0.24, 0.65, (s) => s.grains({ n: 18, from: 0, to: 0.16, f: [2600, 7600], t: 0.004, g: 0.9, fade: 0 }));

// --- Enemy fire & world cues that previously fell through to the generic pistol ------------------------
def('enemy_gun', 0.2, 0.85, (s) =>
  gun(s, { snap: 0.4, crack: [1500, 1.3, 0.016, 0.9], thump: [230, 110, 0.018, 0.03, 0.8], sat: 2 }));
def('enemy_sniper', 0.5, 1.15, (s) =>
  gun(s, { snap: 1, crack: [2100, 0.8, 0.03, 1], thump: [170, 64, 0.025, 0.07, 0.9], tail: [900, 0.13, 0.45], sat: 2.4, slap: 0.5 }));
def('enemy_spit', 0.26, 0.9, (s) => {
  wet(s, 0.9);
  s.tone({ w: 'saw', f: [520, 180, 0.04], t: 0.04, g: 0.35, lp: 1500 });
});
def('enemy_orb', 0.34, 1, (s) => plasma(s, { sub0: 230, sub1: 110, t: 0.07, wub: 21, body: 330, bright: 1400 }));
def('enemy_beam', 0.5, 1.15, (s) => {
  s.tone({ w: 'saw', f: 88, a: 0.02, hold: 0.2, t: 0.07, g: 0.7, lp: 1400, am: [44, 0.5] });
  s.tone({ w: 'saw', f: 177, a: 0.02, hold: 0.2, t: 0.06, g: 0.35, lp: 2200 });
  s.noise({ m: 'bp', f: 2300, q: 1.4, a: 0.02, hold: 0.2, t: 0.06, g: 0.35, am: [44, 0.6] });
});
def('enemy_fire', 0.4, 1, (s) => fire(s, { lo: 500, hi: 1500, a: 0.03, t: 0.08, embers: 16 }));
def('enemy_throw', 0.22, 0.75, (s) => {
  swing(s, 500, 1500, 0.04, 0.8, 0.07);
  s.modes([1700, 2900], 0.012, 0.25, 0.02);
});
def('enemy_swing', 0.34, 0.95, (s) => {
  swing(s, 340, 1300, 0.07, 1, 0.11);
  thump(s, [130, 74, 0.02, 0.04, 0.6], 0.07);
});
def('ground_slam', 0.6, 1.4, (s) => {
  thump(s, [120, 40, 0.04, 0.14, 1.2]);
  s.noise({ m: 'lp', f: [1300, 220, 0.06], t: 0.09, g: 0.8 });
  s.sat(2.2);
  s.grains({ n: 16, from: 0.04, to: 0.35, f: [350, 1400], t: 0.01, g: 0.3 });
}, { duck: 0.2 });
def('force_hum', 0.42, 0.75, (s) => {
  s.tone({ w: 'saw', f: { pts: [[0, 130], [0.12, 196], [0.4, 147]] }, a: 0.05, hold: 0.1, t: 0.07, g: 0.5, lp: 1300 });
  s.tone({ f: { pts: [[0, 520], [0.15, 784], [0.4, 588]] }, a: 0.05, hold: 0.08, t: 0.07, g: 0.3, vib: [8, 0.3] });
});
def('force_burst', 0.6, 1.2, (s) => {
  s.tone({ w: 'saw', f: [880, 98, 0.07], t: 0.12, g: 0.6, lp: 2600 });
  thump(s, [160, 54, 0.04, 0.12, 1]);
  s.noise({ m: 'bp', f: [3600, 500, 0.1], q: 1.2, t: 0.1, g: 0.7 });
  s.sat(1.7);
}, { duck: 0.14 });
def('gas_hiss', 0.6, 0.7, (s) => {
  s.noise({ m: 'bp', f: { pts: [[0, 2000], [0.08, 4200], [0.5, 2600]] }, q: 0.9, a: 0.02, t: 0.13, g: 0.8 });
  for (let i = 0; i < 4; i++) s.tone({ f: { pts: [[0, 190 + i * 50], [0.05, 380 + i * 60]] }, a: 0.006, t: 0.018, g: 0.25, at: 0.04 + i * 0.07 });
});
def('servo', 0.36, 0.85, (s) => {
  s.tone({ w: 'saw', f: { pts: [[0, 240], [0.15, 520], [0.3, 430]] }, a: 0.02, hold: 0.1, t: 0.05, g: 0.4, lp: 1600 });
  clang(s, [640, 1380, 2300], 0.03, 0.4, 0.17);
});
def('bone_rattle', 0.3, 0.8, (s) => s.grains({ n: 12, from: 0, to: 0.22, f: [700, 1900], t: 0.009, g: 0.8, fade: 0.6 }));

// ============================================================================
// ROUTING
// ============================================================================

export const SFX_RECIPES: Readonly<Record<string, SfxRecipe>> = R;

const LOWER_INDEX = new Map<string, string>(Object.keys(R).map((k) => [k.toLowerCase(), k]));

/** Ordered pattern routes for every non-weapon cue (first match wins). Keys are lower-cased. */
const ROUTES: ReadonlyArray<readonly [RegExp, string]> = [
  // Feedback & reloads
  [/empty|dryfire|corpseexplodead/, 'empty_click'],
  [/hitconfirm|hit_confirm|crithit/, 'hit_confirm'],
  [/^sndshotreload/, 'reload_shell'],
  [/^sndcrossreload/, 'reload_bolt'],
  [/^sndnadereload/, 'reload_nade'],
  [/^sndplasmareload/, 'reload_energy'],
  [/^sndlightningreload/, 'reload_spark'],
  // Explosions
  [/nukeexplosion/, 'sndNukeExplosion'],
  [/superflakexplode/, 'sndSuperFlakExplode'],
  [/flakexplode/, 'sndFlakExplode'],
  [/plasma\w*explode/, 'sndPlasmaBigExplode'],
  [/bloodlauncherexplo/, 'sndBloodLauncherExplo'],
  [/corpseexplo|frogexplode/, 'sndCorpseExplo'],
  [/generatorbreak|nothinggenerators/, 'sndGeneratorBreak'],
  [/explofreak(dead|killself)|exploguardiandead/, 'sndExplosion'],
  [/gas|frogstart/, 'gas_hiss'],
  // Deaths before generic hits (and before pickups: "RadMaggotDie")
  [/^sndplayerdea|^sndmutant\d+(dead|die)/, 'player_death'],
  [/(nothing|boss|bigbandit|bigdog|lilhunter|technomancer|hypercrystal|last)\w*(dead|die|death)/, 'kill_boss'],
  [/dead|die|death|kill/, 'kill_crunch'],
  [/corpseimpact|impwrist|hammerheadproc/, 'hit_heavy'],
  [/plasmahit|lightninghit|laserhit/, 'hit_energy'],
  [/metal|armor/, 'hit_metal'],
  [/hit\w*wall|wallhit/, 'hit_wall'],
  [/discbounce/, 'hit_metal'],
  [/hurt|hit|damage|impact/, 'hit_flesh'],
  [/explo|blast|boom|barrel|detonate/, 'sndExplosion'],
  // Deflects & enemy melee
  [/meleeflip|deflect|reflect|ricochet/, 'deflect'],
  [/juggernaut|slam/, 'ground_slam'],
  [/melee|assassinattack|swing|slash/, 'enemy_swing'],
  // Pickups
  [/radpickup|pickuprad|canister/, 'rad_pickup'],
  [/big\w*chest|healthchestbig/, 'chest_big'],
  [/chest/, 'chest_open'],
  [/ammo/, 'ammo_pickup'],
  [/hppickup|pickuphp|health/, 'hp_pickup'],
  [/pickup|luckyshot|bloodlustproc|statuexp|gem/, 'generic_pickup'],
  // Enemy ordnance
  [/sniper/, 'enemy_sniper'],
  [/lilhunterbouncer/, 'sndBouncerSmg'],
  [/missile|rocketfire/, W('gatling_bazooka')],
  [/throwna(de|te)|thrownade|snowbotthrow|chickenthrow/, 'enemy_throw'],
  [/beam(start|loop|end)?$|horrorbeam|nothing2beam/, 'enemy_beam'],
  [/nothingfire|nothingsmallball|nothing2ball|ballmamafire|guardianfire|lastpattern/, 'enemy_orb'],
  [/hypercrystalrelease/, 'force_burst'],
  [/crystalshield|crystaltb|shieldershield|eyesloop|horrorloop|guardianappear|guardiandisappear|necromancerrevive|lasercrystalcharge/, 'force_hum'],
  [/scorpionfire|vomit|slurp|bloodgamble/, 'enemy_spit'],
  [/fireballer|salamander|flame|dragon|incinerator|flare/, 'enemy_fire'],
  [/spawnturret|snowbotslidestart/, 'servo'],
  [/mutant14turn/, 'bone_rattle'],
  [/jockfire|elitegruntrocket/, 'sndRocket'],
  [/portalstrikefire|poppop/, 'sndPopgun'],
  [/grunt|inspectorfire|elite\w*fire|shielderfire/, 'sndGruntFire'],
];

/** Last-resort recipe per classifier kind, only for unrecognised third-party keys. */
const KIND_DEFAULTS: Readonly<Record<string, string>> = {
  bullet: 'enemy_gun',
  shell: 'sndShotgun',
  bolt: 'sndCrossbow',
  explosive: 'sndGrenade',
  flame: 'sndFlamerStart',
  energy: 'sndLaser',
  melee: 'enemy_swing',
  explosion: 'sndExplosion',
  hit: 'hit_flesh',
  hit_confirm: 'hit_confirm',
  death: 'kill_crunch',
  pickup: 'generic_pickup',
  empty: 'empty_click',
  boss_intro: 'boss_sting',
};

/** Kinds served by this bank; all others stay on the node-graph synth in `synth-fallback.ts`. */
export function isSfxBankKind(kind: string): boolean {
  return kind in KIND_DEFAULTS;
}

const routeCache = new Map<string, string | null>();

/**
 * Resolves any sound key (weapon fireSound, `wep:<id>` weapon voice, or combat cue) to a recipe id.
 * Returns null when the cue belongs to the node-graph synth (UI, portals, level-ups, alerts…).
 */
export function resolveSfxRecipeId(soundKey: string, kind: string): string | null {
  const cacheKey = `${kind}|${soundKey}`;
  const hit = routeCache.get(cacheKey);
  if (hit !== undefined) return hit;
  const low = soundKey.toLowerCase();
  let id: string | null = LOWER_INDEX.get(low) ?? null;
  if (!id && (isSfxBankKind(kind) || /reload$|reloadupg$|gas|hammerheadproc/.test(low))) {
    for (const [re, target] of ROUTES) {
      if (re.test(low)) {
        id = target;
        break;
      }
    }
    if (!id) id = KIND_DEFAULTS[kind] ?? null;
  }
  routeCache.set(cacheKey, id);
  return id;
}

/**
 * Picks the voice for a specific player weapon. Distinguishes weapons that share one `fireSound` id,
 * and layers the golden/cursed signature onto shared-id variants that have no bespoke recipe.
 */
export function resolveWeaponVoice(weaponId: string, fireSound: string): string {
  const direct = W(weaponId);
  if (R[direct]) return direct;
  const m = /^(golden|cursed)_(.+)$/.exec(weaponId);
  if (m && !fireSound.toLowerCase().startsWith('sndgold')) {
    const sibling = W(m[2]!);
    const base = R[sibling] ? sibling : LOWER_INDEX.get(fireSound.toLowerCase());
    if (base) {
      derive(direct, base, m[1] === 'golden' ? gold : curse, { dur: Math.max(0.4, R[base]!.dur) });
      LOWER_INDEX.set(direct.toLowerCase(), direct);
      return direct;
    }
  }
  return fireSound;
}

// ============================================================================
// RENDERING
// ============================================================================

/** Renders one take of a recipe. Pure and deterministic — usable from tests and tooling. */
export function renderSfx(recipeId: string, sampleRate: number, take = 0): Float32Array {
  const recipe = R[recipeId];
  if (!recipe) return new Float32Array(0);
  const rnd = makeRng(hashString(recipeId) + take * 7919);
  const pad = new SfxPad(recipe.dur, sampleRate, rnd, SFX_TAKE_VARIATION);
  recipe.paint(pad);
  const out = pad.out;
  fadeEdges(out, sampleRate, 0, Math.min(0.03, recipe.dur * 0.2));
  const loud = perceivedLoudness(out, sampleRate);
  if (loud > 1e-6) scaleInPlace(out, (TARGET_LOUDNESS * Math.sqrt(recipe.loud)) / loud);
  // Rounded peaks: transients stay punchy but the buffer itself can never exceed full scale.
  for (let i = 0; i < out.length; i++) {
    const x = out[i]!;
    const a = Math.abs(x);
    if (a > 0.7) out[i] = Math.sign(x) * (0.7 + 0.3 * softSat((a - 0.7) / 0.3));
  }
  return out;
}

export interface SfxTake {
  buffer: AudioBuffer;
  /** How long this cue should occupy a polyphony slot (time to fall 24 dB), ms. */
  holdMs: number;
  duck: number;
}

const takeCache = new WeakMap<BaseAudioContext, Map<string, SfxTake[]>>();
const lastTake = new Map<string, number>();

function audibleMs(buf: Float32Array, sr: number): number {
  const win = Math.max(1, Math.floor(sr * 0.005));
  let max = 0;
  const env: number[] = [];
  for (let i = 0; i < buf.length; i += win) {
    let p = 0;
    for (let j = i; j < Math.min(buf.length, i + win); j++) p = Math.max(p, Math.abs(buf[j]!));
    env.push(p);
    if (p > max) max = p;
  }
  let last = env.length - 1;
  while (last > 0 && env[last]! < max * 0.063) last--;
  return Math.max(45, Math.min(260, (last + 1) * 5));
}

/** Returns a (lazily rendered, cached) take, never repeating the previous one back-to-back. */
export function getSfxTake(ctx: BaseAudioContext, recipeId: string): SfxTake | null {
  const recipe = R[recipeId];
  if (!recipe) return null;
  let map = takeCache.get(ctx);
  if (!map) {
    map = new Map();
    takeCache.set(ctx, map);
  }
  let takes = map.get(recipeId);
  if (!takes) {
    takes = [];
    map.set(recipeId, takes);
  }
  const want = recipe.takes ?? DEFAULT_TAKES;
  let idx: number;
  if (takes.length < want) {
    idx = takes.length;
    const sr = ctx.sampleRate || 44100;
    const data = renderSfx(recipeId, sr, idx);
    const buffer = ctx.createBuffer(1, data.length, sr);
    buffer.getChannelData(0).set(data);
    takes.push({ buffer, holdMs: audibleMs(data, sr), duck: recipe.duck ?? 0 });
  } else {
    const prev = lastTake.get(recipeId) ?? -1;
    idx = Math.floor(Math.random() * (want - 1));
    if (idx >= prev) idx++;
    idx = Math.min(want - 1, idx);
  }
  lastTake.set(recipeId, idx);
  return takes[idx]!;
}
