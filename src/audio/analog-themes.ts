/**
 * Original dark-analog wasteland score. Every progression, groove and motif here was written for
 * this game; nothing is transcribed from an existing soundtrack.
 *
 * The writing rules are the point: harmony and groove carry the music, not lead lines. Pads breathe
 * over whole bars, basses lock to the kick, motifs are a handful of notes with wide rests that the
 * tape delay answers, and there are no rock fills or solos anywhere.
 *
 * Notation (16 tokens per bar, `|` is decoration):
 *   `.` hold the previous note   `-` rest
 *   keys   : `C` full chord of the bar, `c` the same chord played softly, or an absolute MIDI note
 *   bass   : semitones above the bar's chord root
 *   arp    : index into the bar's chord voicing (one octave up; past the top it wraps up an octave)
 *   line   : absolute MIDI notes
 *   drums  : X accent, x hit, o soft, `-` ghost, `.` nothing
 */

import { hashString, makeRng, type Rand } from './dsp';
import { ANALOG_INSTRUMENTS, type AnalogInstrument, type AnalogNote } from './analog-voices';
import type { SynthMusicThemeId } from './synth-music';

export interface MusicEvent extends AnalogNote {
  /** Human timing offset from the grid, seconds. */
  offset: number;
  /** Only sounds on even (0) or odd (1) passes through the loop. */
  pass?: 0 | 1;
}

export interface CompiledTheme {
  id: SynthMusicThemeId;
  bpm: number;
  bars: number;
  steps: number;
  swing: number;
  /** Per-theme level calibration (measured against rendered RMS). */
  trim: number;
  /** Ping-pong tape delay time in beats and its feedback. */
  delayBeats: number;
  delayFeedback: number;
  events: MusicEvent[][];
  /** Instruments used, in order of first appearance. */
  instruments: AnalogInstrument[];
}

export const MUSIC_THEME_IDS: readonly SynthMusicThemeId[] = [
  'campfire',
  'desert',
  'sewers',
  'scrapyard',
  'caves',
  'frozen',
  'labs',
  'palace',
  'boss1',
  'boss2',
  'boss3',
  'boss4',
  'boss5',
  'boss_dead',
  'game_over',
];

/** Instruments that may carry a melodic motif. Kept sparse by construction and by test. */
export const MOTIF_INSTRUMENTS: readonly AnalogInstrument[] = ['pluck'];

interface Chord {
  root: number;
  v: readonly number[];
}

const ch = (root: number, ...v: number[]): Chord => ({ root, v });

interface PutOptions {
  g: number;
  dur: number;
  pan?: number;
  rev?: number;
  dly?: number;
  tone?: number;
  pass?: 0 | 1;
  /** Peak timing looseness, seconds. */
  loose?: number;
  lag?: number;
}

type LineOptions = Partial<Omit<PutOptions, 'dur'>> & { inst?: AnalogInstrument; gate?: number };

type Kit = Partial<Record<AnalogInstrument, string>>;

const DRUM_MIX: Partial<Record<AnalogInstrument, { g: number; pan: number; rev: number; dly?: number; tone?: number; note?: number; lag?: number }>> = {
  kick: { g: 0.85, pan: 0, rev: 0.02 },
  boom: { g: 0.8, pan: 0, rev: 0.05 },
  snare: { g: 0.6, pan: 0.04, rev: 0.16, lag: 0.004 },
  clap: { g: 0.5, pan: -0.06, rev: 0.2, lag: 0.006 },
  hat: { g: 0.5, pan: 0.28, rev: 0.03 },
  ohat: { g: 0.36, pan: 0.32, rev: 0.06 },
  shaker: { g: 0.42, pan: -0.34, rev: 0.05 },
  rim: { g: 0.42, pan: 0.22, rev: 0.22, dly: 0.12 },
  perc: { g: 0.6, pan: -0.24, rev: 0.12, note: 64 },
  tick: { g: 0.4, pan: 0.42, rev: 0.12, dly: 0.1 },
  impact: { g: 0.9, pan: 0, rev: 0.4 },
  riser: { g: 0.45, pan: 0, rev: 0.35 },
};

const HIT: Record<string, number> = { X: 1, x: 0.78, o: 0.52, '-': 0.3 };

class Score {
  readonly steps: number;
  readonly events: MusicEvent[][];
  private readonly rnd: Rand;
  readonly stepDur: number;
  readonly barDur: number;

  constructor(
    readonly id: SynthMusicThemeId,
    readonly bpm: number,
    readonly bars: number,
    readonly prog: readonly Chord[],
    readonly opts: { swing?: number; trim?: number; delayBeats?: number; delayFeedback?: number } = {},
  ) {
    if (prog.length !== bars) throw new Error(`${id}: ${prog.length} chords for ${bars} bars`);
    this.steps = bars * 16;
    this.stepDur = 60 / bpm / 4;
    this.barDur = this.stepDur * 16;
    this.events = Array.from({ length: this.steps }, () => []);
    this.rnd = makeRng(hashString(id));
  }

  chord(bar: number): Chord {
    return this.prog[bar % this.bars]!;
  }

  put(step: number, inst: AnalogInstrument, notes: readonly number[], o: PutOptions): void {
    const loose = o.loose ?? 0.006;
    this.events[step % this.steps]!.push({
      inst,
      notes,
      gain: o.g * (0.93 + this.rnd() * 0.14),
      dur: o.dur,
      pan: o.pan ?? 0,
      rev: o.rev ?? 0,
      dly: o.dly ?? 0,
      tone: o.tone ?? 0.4,
      offset: (o.lag ?? 0) + this.rnd() * loose,
      pass: o.pass,
    });
  }

  /** Walks a 16-token-per-bar pattern, calling `play` with each sounding token and its length. */
  private walk(bar: number, pattern: string, play: (tok: string, step: number, dur: number) => void): void {
    const toks = pattern.replace(/\|/g, ' ').trim().split(/\s+/);
    if (toks.length !== 16) throw new Error(`${this.id} bar ${bar}: ${toks.length} tokens`);
    toks.forEach((tok, i) => {
      if (tok === '.' || tok === '-') return;
      let j = i + 1;
      while (j < toks.length && toks[j] === '.') j++;
      play(tok, bar * 16 + i, (j - i) * this.stepDur);
    });
  }

  /** Sustained chords following the progression; repeated chords merge into one long swell. */
  pads(from: number, to: number, o: LineOptions = {}): this {
    let bar = from;
    while (bar <= to) {
      const c = this.chord(bar);
      let len = 1;
      while (bar + len <= to && this.chord(bar + len) === c) len++;
      this.put(bar * 16, o.inst ?? 'pad', c.v, {
        g: o.g ?? 0.5,
        dur: len * this.barDur,
        pan: o.pan ?? 0,
        rev: o.rev ?? 0.42,
        dly: o.dly ?? 0,
        tone: o.tone ?? 0.35,
        pass: o.pass,
        loose: 0.002,
      });
      bar += len;
    }
    return this;
  }

  /** Rhodes / brass chord stabs and single notes. */
  keys(bars: readonly number[], pattern: string, o: LineOptions = {}): this {
    const gate = o.gate ?? 1;
    for (const bar of bars) {
      this.walk(bar, pattern, (tok, step, dur) => {
        const soft = tok === 'c';
        const notes = tok === 'C' || soft ? this.chord(bar).v : [Number(tok)];
        if (notes.some((n) => !Number.isFinite(n))) throw new Error(`${this.id} bar ${bar}: bad key token ${tok}`);
        this.put(step, o.inst ?? 'rhodes', notes, {
          g: (o.g ?? 0.5) * (soft ? 0.62 : 1) * (notes.length > 1 ? 1 : 0.9),
          dur: dur * gate,
          pan: o.pan ?? 0,
          rev: o.rev ?? 0.3,
          dly: o.dly ?? 0.12,
          tone: o.tone ?? 0.45,
          pass: o.pass,
          loose: o.loose ?? 0.01,
        });
      });
    }
    return this;
  }

  /** Bassline in semitones above each bar's chord root. */
  bass(bars: readonly number[], pattern: string, o: LineOptions = {}): this {
    const gate = o.gate ?? 0.92;
    for (const bar of bars) {
      this.walk(bar, pattern, (tok, step, dur) => {
        const semis = Number(tok);
        if (!Number.isFinite(semis)) throw new Error(`${this.id} bar ${bar}: bad bass token ${tok}`);
        this.put(step, o.inst ?? 'bass', [this.chord(bar).root + semis], {
          g: (o.g ?? 0.6) * (step % 8 === 0 ? 1 : step % 4 === 0 ? 0.92 : 0.84),
          dur: dur * gate,
          pan: 0,
          rev: o.rev ?? 0,
          dly: o.dly ?? 0,
          tone: typeof o.tone === 'number' ? o.tone : 0.2,
          pass: o.pass,
          loose: 0.003,
        });
      });
    }
    return this;
  }

  /** Arpeggiates each bar's chord voicing (one octave up). */
  arp(bars: readonly number[], pattern: string, o: LineOptions & { octave?: number } = {}): this {
    const gate = o.gate ?? 1;
    for (const bar of bars) {
      const v = this.chord(bar).v;
      this.walk(bar, pattern, (tok, step, dur) => {
        const k = Number(tok);
        if (!Number.isInteger(k)) throw new Error(`${this.id} bar ${bar}: bad arp token ${tok}`);
        const note = v[k % v.length]! + 12 * Math.floor(k / v.length) + (o.octave ?? 12);
        this.put(step, o.inst ?? 'bell', [note], {
          g: o.g ?? 0.4,
          dur: dur * gate,
          pan: (o.pan ?? 0) + ((k % 3) - 1) * 0.22,
          rev: o.rev ?? 0.4,
          dly: o.dly ?? 0.35,
          tone: o.tone ?? 0.4,
          pass: o.pass,
          loose: o.loose ?? 0.008,
        });
      });
    }
    return this;
  }

  /** Single-note line in absolute MIDI (motifs, pulses). */
  line(bars: readonly number[], pattern: string, o: LineOptions = {}): this {
    const gate = o.gate ?? 0.9;
    for (const bar of bars) {
      this.walk(bar, pattern, (tok, step, dur) => {
        const m = Number(tok);
        if (!Number.isFinite(m)) throw new Error(`${this.id} bar ${bar}: bad line token ${tok}`);
        this.put(step, o.inst ?? 'pluck', [m], {
          g: o.g ?? 0.45,
          dur: dur * gate,
          pan: o.pan ?? 0.12,
          rev: o.rev ?? 0.3,
          dly: o.dly ?? 0.4,
          tone: o.tone ?? 0.4,
          pass: o.pass,
          loose: o.loose ?? 0.012,
        });
      });
    }
    return this;
  }

  drums(bars: readonly number[], kit: Kit, g = 1, o: { pass?: 0 | 1 } = {}): this {
    for (const bar of bars) {
      for (const [name, pat] of Object.entries(kit) as [AnalogInstrument, string][]) {
        if (pat.length !== 16) throw new Error(`${this.id} ${name} bar ${bar}: ${pat.length} chars`);
        const mix = DRUM_MIX[name];
        if (!mix) throw new Error(`${this.id}: ${name} is not a drum`);
        for (let i = 0; i < 16; i++) {
          const v = HIT[pat[i]!];
          if (v === undefined) continue;
          this.put(bar * 16 + i, name, [mix.note ?? 60], {
            g: mix.g * v * g,
            dur: this.stepDur,
            pan: mix.pan,
            rev: mix.rev,
            dly: mix.dly ?? 0,
            tone: mix.tone ?? v * 0.6,
            lag: mix.lag,
            loose: name === 'kick' || name === 'boom' ? 0.0015 : 0.005,
            pass: o.pass,
          });
        }
      }
    }
    return this;
  }

  hit(bar: number, step: number, inst: AnalogInstrument, notes: readonly number[], o: Partial<PutOptions> = {}): this {
    const mix = DRUM_MIX[inst];
    this.put(bar * 16 + step, inst, notes, {
      g: o.g ?? mix?.g ?? 0.5,
      dur: o.dur ?? this.barDur,
      pan: o.pan ?? mix?.pan ?? 0,
      rev: o.rev ?? mix?.rev ?? 0.3,
      dly: o.dly ?? 0,
      tone: o.tone ?? 0.5,
      pass: o.pass,
      loose: 0.002,
    });
    return this;
  }

  compile(): CompiledTheme {
    const seen = new Set<AnalogInstrument>();
    const instruments: AnalogInstrument[] = [];
    for (const evs of this.events) {
      for (const e of evs) {
        if (!ANALOG_INSTRUMENTS.includes(e.inst)) throw new Error(`${this.id}: unknown instrument ${e.inst}`);
        if (seen.has(e.inst)) continue;
        seen.add(e.inst);
        instruments.push(e.inst);
      }
    }
    return {
      id: this.id,
      bpm: this.bpm,
      bars: this.bars,
      steps: this.steps,
      swing: this.opts.swing ?? 0,
      trim: this.opts.trim ?? 1,
      delayBeats: this.opts.delayBeats ?? 0.75,
      delayFeedback: this.opts.delayFeedback ?? 0.35,
      events: this.events,
      instruments,
    };
  }
}

const range = (a: number, b: number): number[] => Array.from({ length: b - a + 1 }, (_, i) => a + i);

// ============================================================================
// SHARED HARMONY (voicings sit in the warm F3..E5 window, roots in the bass register)
// ============================================================================

const Dm9 = ch(38, 53, 57, 60, 64);
const Bbmaj9 = ch(34, 57, 60, 62, 65);
const Gm9 = ch(43, 53, 57, 58, 62);
const Asus = ch(33, 55, 57, 62, 64);
const A7b9 = ch(33, 55, 58, 61, 64);
const Fmaj9 = ch(41, 55, 57, 60, 64);

// ============================================================================
// THE SONGS
// ============================================================================

/** "Dusk Over Ash" ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â title & campfire. D minor 9 Rhodes over a breathing Juno dusk pad. */
function campfire(): Score {
  const P = [Dm9, Dm9, Bbmaj9, Bbmaj9, Gm9, Gm9, Asus, A7b9, Bbmaj9, Bbmaj9, Fmaj9, Fmaj9, Gm9, Gm9, Asus, A7b9];
  const s = new Score('campfire', 68, 16, P, { swing: 0.1, trim: 1, delayBeats: 0.75, delayFeedback: 0.4 });
  s.pads(0, 15, { g: 0.55, tone: 0.3, rev: 0.5 });
  const mel: Record<number, string> = {
    0: 'C . . . . . . . . . 69 . . . 67 .',
    1: '- - - - 65 . . . . . . . 64 . . .',
    2: 'C . . . . . . . . . 65 . 69 . . .',
    3: '- - - - - - - - 67 . . . . . . .',
    4: 'C . . . . . . . . . 62 . 65 . . .',
    5: '- - - - 70 . . . 69 . . . . . . .',
    6: 'C . . . . . . . . . . . 64 . . .',
    7: 'C . . . . . . . 61 . . . . . . .',
    8: 'C . . . . . . . 72 . . . 69 . . .',
    9: '- - - - - - 67 . . . 65 . . . . .',
    10: 'C . . . . . . . 72 . . . 76 . . .',
    11: '- - - - 74 . . . 72 . . . 69 . . .',
    12: 'C . . . . . . . 70 . . . 69 . . .',
    13: '- - - - 65 . . . 62 . . . . . . .',
    14: 'C . . . . . . . . . . . 64 . 62 .',
    15: 'C . . . . . . . 61 . . . . . . .',
  };
  for (const [bar, pat] of Object.entries(mel)) s.keys([Number(bar)], pat, { g: 0.55, tone: 0.35, rev: 0.4, dly: 0.22 });
  // Sub roots breathe once per chord, then re-strike halfway through its second bar.
  for (const bar of [0, 2, 4, 6, 7, 8, 10, 12, 14, 15]) s.bass([bar], '0 . . . . . . . . . . . . . . .', { inst: 'sub', g: 0.5 });
  for (const bar of [1, 3, 5, 9, 11, 13]) s.bass([bar], '- - - - - - - - 0 . . . . . . .', { inst: 'sub', g: 0.42 });
  // B section: a slow heartbeat under the Rhodes, and stars of bell echoes every other pass.
  s.drums(range(8, 14), { boom: 'o...............', shaker: '........-.......' }, 0.55);
  s.line([3], '- - - - - - - - - - 81 . . . . .', { inst: 'bell', g: 0.3, dly: 0.55, rev: 0.5, pass: 1 });
  s.line([11], '- - - - - - - - - - 79 . . . 76 .', { inst: 'bell', g: 0.28, dly: 0.55, rev: 0.5, pass: 1 });
  return s;
}

/** "Sunbleach" ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â 1-x desert. Rubbery Moog bass, CR-78 pocket, Rhodes on the offbeats. */
function desert(): Score {
  const G69 = ch(43, 52, 57, 59, 62);
  const C6 = ch(36, 52, 55, 57, 60);
  const F9 = ch(41, 52, 55, 57, 60);
  const P = [Dm9, Dm9, F9, G69, Dm9, Dm9, F9, G69, Bbmaj9, C6, Dm9, Dm9, Bbmaj9, C6, Asus, A7b9];
  const s = new Score('desert', 104, 16, P, { swing: 0.12, trim: 1, delayBeats: 0.75, delayFeedback: 0.34 });
  const gA = '0 . . 0 - - 12 - - 0 . - 7 . 10 -';
  const gB = '0 . . 0 - - 12 - - 0 . - 3 . 5 -';
  const gC = '0 . . 0 - - 7 . - 0 . - 12 - 10 -';
  s.bass([0, 2, 4, 6], gA, { tone: 0.22 }).bass([1, 3, 5, 7], gB, { tone: 0.22 });
  s.bass([8, 10, 12, 14], gC, { tone: 0.3 }).bass([9, 11, 13, 15], gA, { tone: 0.3 });
  s.drums([0, 1], { kick: 'X......x..x.....', hat: 'o.x.o.x-o.x.o.xo', perc: '.......x......x.' }, 0.9);
  s.drums(range(2, 7), {
    kick: 'X......x..x.....',
    snare: '....x.......x...',
    hat: 'o.x.o.x-o.x.o.xo',
    perc: '.......x......x.',
  });
  s.drums(range(8, 15), {
    kick: 'X......x..x...x.',
    snare: '....x.......x...',
    clap: '....o.......o...',
    hat: 'o.x.o.x-o.x.o.x-',
    ohat: '..............x.',
    shaker: '..-...-...-...-.',
  });
  s.keys(range(0, 7), '- - C . - - - - - - C . - - - -', { g: 0.42, tone: 0.45, dly: 0.14 });
  s.keys(range(8, 15), '- - C . - - C - - - C . - - - -', { g: 0.44, tone: 0.5, dly: 0.14 });
  s.pads(0, 7, { g: 0.3, tone: 0.25 }).pads(8, 15, { g: 0.45, tone: 0.35 });
  // Sparse hypnotic motif: two or three notes, then the delay answers.
  s.line([1], '- - - - - - - - 69 . . . . . 72 .');
  s.line([3], '- - - - - - - - 74 . . . 72 . 69 .');
  s.line([5], '- - - - - - - - 69 . . . . . 67 .', { pass: 1 });
  s.line([7], '- - - - 67 . . . 69 . . . . . . .');
  s.line([9], '- - - - - - - - 77 . . . 76 . 74 .');
  s.line([11], '- - - - - - - - 72 . . . 69 . . .');
  s.line([13], '- - - - - - - - 77 . . . 79 . 76 .', { pass: 0 });
  s.line([13], '- - - - - - - - 74 . . . 72 . 69 .', { pass: 1 });
  s.line([15], '- - - - 73 . . . . . . . - - - -');
  return s;
}

/** "Under the Grates" ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â 2-1 sewers. Dark dub / trip-hop: sub-bass, cavern echo, murky washes. */
function sewers(): Score {
  const Cm9 = ch(36, 51, 55, 58, 62);
  const Ab = ch(32, 51, 55, 60, 62);
  const Fm9 = ch(41, 51, 55, 56, 60);
  const Gsus = ch(31, 53, 55, 60, 62);
  const G7b9 = ch(31, 53, 56, 59, 62);
  const P = [Cm9, Cm9, Ab, Ab, Cm9, Cm9, Fm9, Gsus, Ab, Ab, Fm9, Fm9, Cm9, Cm9, Gsus, G7b9];
  const s = new Score('sewers', 90, 16, P, { swing: 0.16, trim: 1, delayBeats: 0.5, delayFeedback: 0.5 });
  s.bass(range(0, 15).filter((b) => b % 2 === 0), '0 . . . . . - 0 - - 7 . 10 . - -', { inst: 'sub', g: 0.7 });
  s.bass(range(0, 15).filter((b) => b % 2 === 1), '0 . . . . . - - 0 . . . 3 . 5 .', { inst: 'sub', g: 0.7 });
  s.drums([0, 1], { boom: 'X.........x.....', hat: 'x.-.x.-.x.-.x.-o' }, 0.85);
  s.drums(range(2, 15), {
    boom: 'X.........x.....',
    snare: '....x.......x...',
    hat: 'x.-.x.-.x.-.x.-o',
    rim: '..........-.....',
  });
  // Dub: the snare throws into the echo every other bar.
  s.drums(range(2, 15).filter((b) => b % 2 === 1), { rim: '............x...' }, 0.8);
  s.pads(0, 15, { g: 0.42, tone: 0.16, rev: 0.55 });
  s.keys(range(8, 15), '- - - - c . - - - - - - c . - -', { g: 0.4, tone: 0.3, dly: 0.5, rev: 0.35 });
  s.line([5], '- - - - - - - - 67 . . . 63 . . .', { inst: 'pulse', g: 0.3, dly: 0.55, tone: 0.2 });
  s.line([13], '- - - - - - - - 68 . . . 67 . . .', { inst: 'pulse', g: 0.3, dly: 0.55, tone: 0.2 });
  s.line([3], '- - - - - - - - - - 79 . . . . .', { inst: 'bell', g: 0.24, dly: 0.6, rev: 0.6, pass: 1 });
  s.line([11], '- - - - - - 74 . . . . . . . . .', { inst: 'bell', g: 0.24, dly: 0.6, rev: 0.6, pass: 1 });
  return s;
}

/** "Rust Engine" ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â 3-x scrapyard. Gritty dark-electro: muted analog bass, crunchy 909-ish kit, tense stabs. */
function scrapyard(): Score {
  const Em9 = ch(40, 55, 59, 62, 66);
  const Cmaj9 = ch(36, 55, 59, 62, 64);
  const Am9 = ch(33, 55, 59, 60, 64);
  const B7b9 = ch(35, 57, 60, 63, 66);
  const P = [Em9, Em9, Cmaj9, B7b9, Em9, Em9, Cmaj9, B7b9, Am9, Am9, Cmaj9, Cmaj9, Em9, Em9, Cmaj9, B7b9];
  const s = new Score('scrapyard', 116, 16, P, { swing: 0.03, trim: 1, delayBeats: 0.75, delayFeedback: 0.3 });
  s.bass(range(0, 15).filter((b) => b % 2 === 0), '0 - 0 - 12 - 0 0 - 0 - 0 3 - 2 -', { tone: 0.45, g: 0.55 });
  s.bass(range(0, 15).filter((b) => b % 2 === 1), '0 - 0 - 12 - 0 0 - 0 - 0 7 - 5 -', { tone: 0.45, g: 0.55 });
  s.drums(range(0, 15), {
    kick: 'X.....x.X.....x.',
    clap: '....X.......X...',
    snare: '....o.......o...',
    hat: 'x.xox.xox.xox.xo',
    tick: '..x.......x..x..',
  });
  s.drums(range(8, 15), { ohat: '..x...x...x...x.' }, 0.9);
  s.keys(range(0, 7), '- - - C - - - - - - C - - - - -', { inst: 'brass', g: 0.4, tone: 0.45, rev: 0.22, dly: 0.16 });
  s.keys(range(8, 15), '- - - C - - C - - - C - - C - -', { inst: 'brass', g: 0.4, tone: 0.5, rev: 0.22, dly: 0.16 });
  s.pads(8, 15, { g: 0.28, tone: 0.2 });
  s.line([3], '- - - - - - - - 71 . 72 . . . - -', { inst: 'pluck', tone: 0.5 });
  s.line([7], '- - - - - - - - 74 . 72 . 71 . . .', { inst: 'pluck', tone: 0.5 });
  s.line([11], '- - - - - - - - 76 . . . 74 . . .', { inst: 'pluck', tone: 0.55, pass: 1 });
  s.line([15], '- - - - 75 . . . 71 . . . - - - -', { inst: 'pluck', tone: 0.55 });
  return s;
}

/** "Lantern Geode" ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â 4-1 crystal caves. Bell & Rhodes arpeggios dissolving into stereo delay over a sub drone. */
function caves(): Score {
  const Am9 = ch(33, 57, 59, 60, 64);
  const Flyd = ch(29, 57, 59, 60, 64);
  const Cmaj7 = ch(36, 55, 59, 62, 64);
  const G6 = ch(31, 55, 59, 62, 64);
  const Esus = ch(40, 57, 59, 62, 64);
  const P = [Am9, Am9, Flyd, Flyd, Cmaj7, Cmaj7, G6, Esus, Flyd, Flyd, Am9, Am9, Dm9, Dm9, Esus, Esus];
  const s = new Score('caves', 80, 16, P, { swing: 0, trim: 1, delayBeats: 0.75, delayFeedback: 0.5 });
  s.hit(0, 0, 'drone', [33, 45], { g: 0.55, dur: 8 * s.barDur, rev: 0.3 });
  s.hit(8, 0, 'drone', [29, 41], { g: 0.55, dur: 4 * s.barDur, rev: 0.3 });
  s.hit(12, 0, 'drone', [38, 50], { g: 0.5, dur: 4 * s.barDur, rev: 0.3 });
  s.arp(range(0, 7), '0 - 2 - 3 - 1 - 4 - 2 - - - - -', { g: 0.34, dly: 0.45, rev: 0.5 });
  s.arp(range(8, 15), '0 - 2 - 4 - 3 - 1 - 4 - 2 - - -', { g: 0.34, dly: 0.45, rev: 0.5 });
  for (const bar of [0, 2, 4, 6, 7, 8, 10, 12, 14]) s.keys([bar], 'c . . . . . . . . . . . . . . .', { g: 0.42, tone: 0.3, rev: 0.55, dly: 0.2 });
  s.pads(8, 15, { inst: 'glass', g: 0.32, tone: 0.3, rev: 0.6 });
  s.drums([9, 11, 13, 15], { boom: 'o...............', rim: '..........-.....' }, 0.6);
  return s;
}

/** "White Static" ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â 5-x frozen city. Glassy Rhodes, melancholic sub pulse, cold crisp hats. */
function frozen(): Score {
  const Bm9 = ch(35, 57, 61, 62, 66);
  const Gmaj9 = ch(31, 54, 57, 59, 62);
  const Em9 = ch(40, 55, 59, 62, 66);
  const Fsus = ch(42, 52, 54, 59, 61);
  const F7b9 = ch(42, 52, 55, 58, 61);
  const Dmaj7 = ch(38, 54, 57, 61, 62);
  const P = [Bm9, Bm9, Gmaj9, Gmaj9, Em9, Em9, Fsus, F7b9, Gmaj9, Gmaj9, Dmaj7, Dmaj7, Em9, Em9, Fsus, F7b9];
  const s = new Score('frozen', 98, 16, P, { swing: 0.06, trim: 1, delayBeats: 0.75, delayFeedback: 0.42 });
  s.bass(range(0, 7), '0 - 0 - 0 - 0 - 0 - 0 - 0 - 0 -', { inst: 'sub', g: 0.6, gate: 0.85 });
  s.bass(range(8, 15), '0 . 0 - 0 . 0 - 0 . 0 - 0 . 12 -', { inst: 'sub', g: 0.6, gate: 0.85 });
  s.keys(range(0, 7), 'C . . . . . . . . . C . . . . .', { g: 0.44, tone: 0.75, rev: 0.45, dly: 0.2 });
  s.keys(range(8, 15), 'C . . . . . C . . . C . . . . .', { g: 0.44, tone: 0.75, rev: 0.45, dly: 0.2 });
  s.drums(range(2, 15), { kick: 'X.........X.....', hat: '..-...x...-...x.' }, 0.8);
  s.drums(range(8, 15), { rim: '............x...', shaker: '-.-.-.-.-.-.-.-.' }, 0.7);
  s.pads(8, 15, { inst: 'glass', g: 0.34, tone: 0.4, rev: 0.6 });
  s.line([1], '- - - - - - - - 78 . . . 74 . . .', { inst: 'bell', g: 0.3, dly: 0.45, rev: 0.5 });
  s.line([5], '- - - - - - - - 76 . . . 73 . . .', { inst: 'bell', g: 0.3, dly: 0.45, rev: 0.5 });
  s.line([9], '- - - - - - - - 81 . . . 78 . 74 .', { inst: 'pluck', g: 0.36, tone: 0.3, dly: 0.5, pass: 0 });
  s.line([13], '- - - - - - - - 79 . . . 78 . . .', { inst: 'pluck', g: 0.36, tone: 0.3, dly: 0.5 });
  return s;
}

/** "Containment" ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â 6-1 labs. Carpenter-style 16th filtered bass pulse under eerie suspended pads. */
function labs(): Score {
  const Asus2 = ch(33, 52, 57, 59, 64);
  const Flyd = ch(29, 53, 57, 59, 64);
  const Dm9b = ch(38, 53, 57, 62, 64);
  const Esus4 = ch(40, 52, 57, 59, 64);
  const E7b9 = ch(40, 53, 56, 59, 62);
  const P = [Asus2, Asus2, Flyd, Flyd, Asus2, Asus2, Dm9b, Esus4, Flyd, Flyd, Asus2, Asus2, Dm9b, Dm9b, Esus4, E7b9];
  const s = new Score('labs', 108, 16, P, { swing: 0, trim: 1, delayBeats: 0.75, delayFeedback: 0.36 });
  const pulse = '0 0 12 0 0 12 0 - 0 0 12 0 0 12 0 -';
  // The filter slowly opens across each half, like a hand on the cutoff knob.
  for (const bar of range(0, 15)) s.bass([bar], pulse, { g: 0.42, tone: 0.12 + (bar % 8) * 0.05, gate: 0.7 });
  s.pads(0, 15, { g: 0.5, tone: 0.28, rev: 0.5 });
  s.drums(range(0, 3), { tick: '..-...-...-...-.' }, 0.7);
  s.drums(range(4, 7), { kick: 'X.......X.......', tick: '..-...-...-...-.' });
  s.drums(range(8, 15), { kick: 'X.......X.......', snare: '....X.......X...', hat: '..x...x...x...x.' });
  s.line([2], '76 . . . . . . . 77 . . . . . . .', { inst: 'pulse', g: 0.34, tone: 0.35, dly: 0.4 });
  s.line([6], '76 . . . 74 . . . 72 . . . 71 . . .', { inst: 'pulse', g: 0.3, tone: 0.35, dly: 0.4 });
  s.line([10], '- - - - 81 . . . 80 . . . . . . .', { inst: 'pluck', g: 0.38, tone: 0.4, dly: 0.45 });
  s.line([14], '- - - - 76 . . . 77 . . . 71 . . .', { inst: 'pluck', g: 0.38, tone: 0.4, dly: 0.45, pass: 1 });
  return s;
}

/** "Hall of the Mutant King" ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â 7-x palace. Brassy Juno chords over a slow-burning sub drive. */
function palace(): Score {
  const Cm = ch(36, 55, 60, 63, 67);
  const Ab = ch(32, 56, 60, 63, 68);
  const Fm = ch(41, 56, 60, 65, 68);
  const G = ch(43, 55, 59, 62, 67);
  const Db = ch(37, 56, 61, 65, 68);
  const P = [Cm, Cm, Ab, Ab, Fm, Fm, G, G, Cm, Db, Cm, Db, Ab, Fm, G, G];
  const s = new Score('palace', 86, 16, P, { swing: 0.04, trim: 1, delayBeats: 0.75, delayFeedback: 0.32 });
  s.keys(range(0, 7), 'C . . . . . . . C . . . . . . .', { inst: 'brass', g: 0.42, tone: 0.4, rev: 0.4, gate: 0.94 });
  s.keys(range(8, 15), 'C . . . . . C . . . C . . . . .', { inst: 'brass', g: 0.44, tone: 0.48, rev: 0.4, gate: 0.94 });
  s.pads(0, 15, { g: 0.36, tone: 0.25, rev: 0.5 });
  s.bass(range(0, 7), '0 . 0 . 0 . 0 . 0 . 0 . 0 . 0 .', { g: 0.5, tone: 0.12 });
  s.bass(range(8, 15), '0 . 0 . 0 . 0 . 0 . 0 . 0 . 12 .', { g: 0.52, tone: 0.28 });
  s.drums(range(2, 15), { boom: 'X...............', snare: '........X.......' }, 0.9);
  s.drums(range(8, 15), { shaker: 'x-o-x-o-x-o-x-o-' }, 0.7);
  s.hit(0, 0, 'impact', [36], { pass: 0 }).hit(8, 0, 'impact', [36]);
  s.hit(7, 0, 'riser', [60], { dur: s.barDur }).hit(15, 0, 'riser', [60], { dur: s.barDur, pass: 1 });
  s.line([3], '- - - - - - - - 75 . . . 74 . . .', { inst: 'pluck', tone: 0.35 });
  s.line([7], '- - - - - - - - 71 . . . 74 . . .', { inst: 'pluck', tone: 0.35 });
  s.line([11], '- - - - - - - - 77 . . . 75 . . .', { inst: 'pluck', tone: 0.4 });
  s.line([13], '- - - - - - - - 80 . . . 79 . 77 .', { inst: 'pluck', tone: 0.4, pass: 1 });
  return s;
}

// ============================================================================
// BOSSES ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â dark synthwave / cyber-industrial. Four-on-the-floor or broken 909, snarling bass, chord hits.
// ============================================================================

/** "Bandit King" ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â Big Bandit. D minor synthwave drive. */
function boss1(): Score {
  const Dm = ch(38, 50, 57, 62, 65);
  const Bb = ch(34, 50, 58, 62, 65);
  const C = ch(36, 52, 55, 60, 64);
  const A = ch(33, 52, 57, 61, 64);
  const Gm = ch(43, 50, 55, 58, 62);
  const P = [Dm, Dm, Bb, Bb, C, C, A, A, Gm, Gm, Bb, Bb, Dm, Dm, A, A7b9];
  const s = new Score('boss1', 128, 16, P, { swing: 0, trim: 1, delayBeats: 0.75, delayFeedback: 0.3 });
  const gallop = '0 - 0 0 0 - 0 0 12 - 0 0 0 - 10 12';
  s.bass(range(0, 15), gallop, { tone: 0.68, g: 0.5, gate: 0.8 });
  s.drums([0, 1], { kick: 'X...X...X...X...', hat: 'x.x.x.x.x.x.x.x.' });
  s.drums(range(2, 15), {
    kick: 'X...X...X...X...',
    clap: '....X.......X...',
    snare: '....x.......x...',
    ohat: '..x...x...x...x.',
    hat: 'x.x.x.x.x.x.x.x.',
  });
  s.drums(range(8, 15), { tick: '.x.....x.x......' }, 0.8);
  s.keys([0, 2, 4, 6, 8, 10, 12, 14], 'C . . . . . . . - - - - - - - -', { inst: 'brass', g: 0.44, tone: 0.55, rev: 0.3 });
  s.keys([7, 15], '- - - - - - - - - - C . . . C .', { inst: 'brass', g: 0.4, tone: 0.6, rev: 0.3 });
  s.pads(0, 15, { g: 0.3, tone: 0.3 });
  s.hit(0, 0, 'impact', [38]).hit(8, 0, 'impact', [38]);
  s.line([3], '- - - - - - - - 74 . 72 . 69 . . .', { tone: 0.55 });
  s.line([7], '- - - - - - - - 73 . . . 76 . . .', { tone: 0.55 });
  s.line([11], '74 . . . 77 . . . 76 . . . 72 . . .', { tone: 0.6, pass: 1 });
  s.line([15], '- - - - - - - - 73 . . . 69 . . .', { tone: 0.6 });
  return s;
}

/** "Scrap Hound" ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â Big Dog. E phrygian cyber-industrial with metal ticks and broken 909 kicks. */
function boss2(): Score {
  const Em = ch(40, 52, 55, 59, 64);
  const F = ch(41, 53, 57, 60, 65);
  const C = ch(36, 52, 55, 60, 64);
  const B7b9 = ch(35, 57, 60, 63, 66);
  const P = [Em, Em, F, Em, Em, Em, C, B7b9, Em, F, Em, F, C, C, B7b9, B7b9];
  const s = new Score('boss2', 132, 16, P, { swing: 0, trim: 1, delayBeats: 0.5, delayFeedback: 0.28 });
  s.bass(range(0, 15), '0 0 - 0 0 - 1 - 0 0 - 0 12 - 1 -', { tone: 0.62, g: 0.5, gate: 0.75 });
  s.drums(range(0, 15), {
    kick: 'X..x..X...X..x..',
    clap: '....X.......X...',
    tick: '..x.x...x...x.x.',
    hat: 'x.x.x.x.x.x.x.x.',
  });
  s.drums(range(8, 15), { snare: '....x.......x..o', ohat: '......x.......x.' });
  s.keys(range(0, 15), '- - - - - - C . - - - - - - C .', { inst: 'brass', g: 0.4, tone: 0.55, rev: 0.25, dly: 0.12 });
  s.pads(8, 15, { g: 0.26, tone: 0.2 });
  s.hit(0, 0, 'impact', [40]).hit(8, 0, 'impact', [40], { pass: 1 });
  s.line([3], '76 . . . 77 . . . 76 . . . - - - -', { inst: 'pulse', g: 0.36, tone: 0.5, dly: 0.3 });
  s.line([7], '- - - - 79 . . . 77 . . . 76 . . .', { inst: 'pulse', g: 0.36, tone: 0.5, dly: 0.3 });
  s.line([11], '- - - - - - - - 81 . 79 . 77 . . .', { tone: 0.6 });
  s.line([15], '76 . . . - - - - 75 . . . - - - -', { tone: 0.6, pass: 0 });
  return s;
}

/** "Glass Predator" ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â Lil Hunter / Hyper Crystal. F# minor arpeggiated dark synthwave. */
function boss3(): Score {
  const Fsm = ch(42, 57, 61, 64, 68);
  const D = ch(38, 54, 57, 61, 62);
  const Bm = ch(35, 54, 57, 62, 66);
  const Cs7 = ch(37, 53, 56, 59, 61);
  const P = [Fsm, Fsm, D, D, Bm, Bm, Cs7, Cs7, D, D, Fsm, Fsm, Bm, Cs7, Fsm, Cs7];
  const s = new Score('boss3', 130, 16, P, { swing: 0, trim: 1, delayBeats: 0.75, delayFeedback: 0.34 });
  s.bass(range(0, 15), '0 . . 0 . . 0 . 12 . . 0 . . 7 .', { tone: 0.6, g: 0.52 });
  s.drums(range(0, 15), {
    kick: 'X...X...X...X...',
    clap: '....X.......X...',
    ohat: '..x...x...x...x.',
    shaker: '.x...x...x...x..',
  });
  s.arp(range(0, 7), '0 - 2 - 1 - 3 - 0 - 2 - 1 - 3 -', { inst: 'pulse', g: 0.3, tone: 0.45, dly: 0.25, rev: 0.25, octave: 12 });
  s.arp(range(8, 15), '0 - 2 - 3 - 4 - 3 - 2 - 1 - 2 -', { inst: 'pulse', g: 0.32, tone: 0.55, dly: 0.25, rev: 0.25, octave: 12 });
  s.keys([0, 4, 8, 12], 'C . . . . . . . . . . . . . . .', { inst: 'brass', g: 0.4, tone: 0.5, rev: 0.35 });
  s.pads(0, 15, { g: 0.28, tone: 0.3 });
  s.hit(0, 0, 'impact', [42]).hit(7, 0, 'riser', [60], { dur: s.barDur });
  s.line([5], '- - - - - - - - 73 . . . 76 . . .', { tone: 0.5 });
  s.line([13], '- - - - - - - - 78 . . . 76 . 73 .', { tone: 0.55 });
  return s;
}

/** "Throne of Rads" ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â Nuclear Throne / Technomancer. C minor: brass hits, 808 boom, pounding drive. */
function boss4(): Score {
  const Cm = ch(36, 55, 60, 63, 67);
  const Ab = ch(32, 56, 60, 63, 68);
  const Eb = ch(39, 55, 58, 63, 67);
  const Bb = ch(34, 53, 58, 62, 65);
  const G = ch(43, 55, 59, 62, 67);
  const Fm = ch(41, 56, 60, 65, 68);
  const P = [Cm, Cm, Ab, Ab, Eb, Eb, Bb, G, Cm, Cm, Fm, Fm, Ab, Bb, G, G];
  const s = new Score('boss4', 134, 16, P, { swing: 0, trim: 1, delayBeats: 0.75, delayFeedback: 0.3 });
  s.bass(range(0, 15), '0 . 0 . 0 . 0 . 0 . 0 . 12 . 10 .', { tone: 0.8, g: 0.5, gate: 0.85 });
  s.drums(range(0, 15), {
    kick: 'X.......X.x.....',
    boom: 'X...............',
    snare: '....X.......X...',
    clap: '....x.......x...',
    hat: 'x.xox.xox.xox.xo',
  });
  s.keys(range(0, 15).filter((b) => b % 2 === 0), 'C . . C . . C . - - - - - - - -', { inst: 'brass', g: 0.42, tone: 0.6, rev: 0.32 });
  s.pads(0, 15, { g: 0.32, tone: 0.3 });
  s.hit(0, 0, 'impact', [36]).hit(8, 0, 'impact', [36]);
  s.hit(7, 0, 'riser', [60], { dur: s.barDur }).hit(15, 0, 'riser', [60], { dur: s.barDur });
  s.line([5], '- - - - - - - - 79 . . . 75 . . .', { tone: 0.55 });
  s.line([13], '- - - - - - - - 80 . . . 79 . 74 .', { tone: 0.55 });
  return s;
}

/** "Second Coronation" ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â Throne II / Mom / Captain. G minor, the heaviest, fastest drive in the game. */
function boss5(): Score {
  const Gm = ch(43, 55, 58, 62, 67);
  const Eb = ch(39, 55, 58, 63, 67);
  const Cm = ch(36, 55, 60, 63, 67);
  const D7b9 = ch(38, 54, 57, 60, 63);
  const P = [Gm, Gm, Eb, Eb, Cm, Cm, D7b9, D7b9, Gm, Eb, Cm, D7b9, Gm, Eb, D7b9, D7b9];
  const s = new Score('boss5', 138, 16, P, { swing: 0, trim: 1, delayBeats: 0.75, delayFeedback: 0.3 });
  s.bass(range(0, 15), '0 - 0 12 0 - 0 0 0 - 0 12 1 - 0 0', { tone: 0.88, g: 0.48, gate: 0.8 });
  s.drums(range(0, 15), {
    kick: 'X...X...X...X.x.',
    snare: '....X.......X...',
    clap: '....x.......x...',
    hat: 'x.x.x.x.x.x.x.x.',
    tick: 'x.......x.......',
  });
  s.drums(range(8, 15), { ohat: '..x...x...x...x.', boom: 'X...............' });
  s.keys(range(0, 15), 'C . . . . . . . . . C . . . . .', { inst: 'brass', g: 0.4, tone: 0.65, rev: 0.3, gate: 0.6 });
  s.pads(0, 15, { g: 0.3, tone: 0.35 });
  for (const bar of [0, 4, 8, 12]) s.hit(bar, 0, 'impact', [43]);
  s.hit(15, 0, 'riser', [60], { dur: s.barDur });
  s.line([3], '- - - - - - - - 74 . . . 75 . 74 .', { tone: 0.6 });
  s.line([7], '- - - - - - - - 78 . . . 75 . . .', { tone: 0.6 });
  s.line([11], '- - - - - - - - 79 . . . 78 . 74 .', { tone: 0.65, pass: 1 });
  return s;
}

/** "Exhale" ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â boss down. A warm pad sigh and one fading Rhodes progression in F. */
function bossDead(): Score {
  const Csus = ch(36, 53, 55, 60, 62);
  const P = [Fmaj9, Fmaj9, Dm9, Dm9, Bbmaj9, Bbmaj9, Csus, Csus];
  const s = new Score('boss_dead', 72, 8, P, { swing: 0.08, trim: 1, delayBeats: 0.75, delayFeedback: 0.4 });
  s.pads(0, 7, { g: 0.55, tone: 0.28, rev: 0.55 });
  s.keys([0], 'C . . . . . . . . . . . 72 . . .', { g: 0.5, tone: 0.3, rev: 0.45, dly: 0.25 });
  s.keys([2], 'C . . . . . . . 69 . . . . . . .', { g: 0.46, tone: 0.3, rev: 0.45, dly: 0.25 });
  s.keys([4], 'C . . . . . . . . . 65 . . . . .', { g: 0.42, tone: 0.28, rev: 0.45, dly: 0.25 });
  s.keys([6], 'C . . . . . . . . . . . - - - -', { g: 0.38, tone: 0.25, rev: 0.5, dly: 0.25 });
  for (const bar of [0, 2, 4, 6]) s.bass([bar], '0 . . . . . . . . . . . . . . .', { inst: 'sub', g: 0.42 });
  return s;
}

/** "Ashes Settle" ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â game over. G minor, slower, darker, a single descending Rhodes line. */
function gameOver(): Score {
  const Gm9b = ch(43, 53, 57, 58, 62);
  const Ebmaj7 = ch(39, 55, 58, 62, 63);
  const Cm9 = ch(36, 51, 55, 58, 62);
  const D7sus = ch(38, 55, 57, 60, 62);
  const P = [Gm9b, Gm9b, Ebmaj7, Ebmaj7, Cm9, Cm9, D7sus, D7sus];
  const s = new Score('game_over', 62, 8, P, { swing: 0.06, trim: 1, delayBeats: 0.75, delayFeedback: 0.42 });
  s.pads(0, 7, { g: 0.5, tone: 0.22, rev: 0.6 });
  s.keys([0], 'C . . . . . . . . . . . 70 . . .', { g: 0.46, tone: 0.28, rev: 0.5, dly: 0.28 });
  s.keys([2], 'C . . . . . . . 67 . . . . . . .', { g: 0.44, tone: 0.26, rev: 0.5, dly: 0.28 });
  s.keys([4], 'C . . . . . . . 63 . . . 62 . . .', { g: 0.42, tone: 0.24, rev: 0.5, dly: 0.28 });
  s.keys([6], 'C . . . . . . . . . . . - - - -', { g: 0.38, tone: 0.22, rev: 0.55, dly: 0.28 });
  for (const bar of [0, 2, 4, 6]) s.bass([bar], '0 . . . . . . . . . . . . . . .', { inst: 'sub', g: 0.38 });
  return s;
}

const BUILDERS: Record<SynthMusicThemeId, () => Score> = {
  campfire,
  desert,
  sewers,
  scrapyard,
  caves,
  frozen,
  labs,
  palace,
  boss1,
  boss2,
  boss3,
  boss4,
  boss5,
  boss_dead: bossDead,
  game_over: gameOver,
};

/** Per-theme loudness calibration, measured from offline-rendered RMS in Chromium. */
const THEME_TRIM: Partial<Record<SynthMusicThemeId, number>> = {
  campfire: 0.74,
  desert: 0.63,
  sewers: 0.78,
  scrapyard: 0.77,
  caves: 0.8,
  frozen: 0.92,
  labs: 0.9,
  palace: 0.78,
  boss1: 0.94,
  boss2: 0.98,
  boss3: 0.7,
  boss4: 0.87,
  boss5: 0.9,
  boss_dead: 0.84,
  game_over: 0.8,
};

const compiled = new Map<SynthMusicThemeId, CompiledTheme>();

export function getMusicTheme(id: SynthMusicThemeId): CompiledTheme {
  let t = compiled.get(id);
  if (!t) {
    t = BUILDERS[id]().compile();
    t.trim *= THEME_TRIM[id] ?? 1;
    compiled.set(id, t);
  }
  return t;
}
