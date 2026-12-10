/**
 * Original wasteland compositions. Every riff, progression and groove here was written for this
 * game; nothing is transcribed from an existing soundtrack.
 *
 * Notation (16 tokens per bar, `|` is decoration):
 *   `.` let the previous note ring   `-` choke / rest
 *   guitar & bass : semitones above the root; `!` = ringing power chord, bare = palm-muted chug
 *   lead          : MIDI note, or `from/to` for a bottleneck slide
 *   strum         : D / U strokes, lowercase = soft, x = muted scratch
 *   drums         : X accent, x hit, o soft, `-` ghost-quiet
 */

import { hashString, makeRng, type Rand } from './dsp';
import {
  acoustic,
  bass,
  bell,
  chug,
  clean,
  drum,
  feedback,
  lead,
  pad,
  power,
  scratch,
  strum,
  swell,
  synthBass,
  twang,
  type BassTone,
  type DrumName,
  type Voice,
} from './music-instruments';
import type { SynthMusicThemeId } from './synth-music';

export interface MusicEvent {
  voice: Voice;
  gain: number;
  pan: number;
  /** Human timing offset from the grid, seconds. */
  offset: number;
  /** Choke the voice after this many seconds; undefined = ring out. */
  dur?: number;
  space: number;
  slap: number;
  drum: boolean;
  /** Only sounds on even (0) or odd (1) passes through the loop. */
  pass?: 0 | 1;
}

export interface CompiledTheme {
  id: SynthMusicThemeId;
  bpm: number;
  bars: number;
  steps: number;
  swing: number;
  /** Per-theme level calibration. */
  trim: number;
  events: MusicEvent[][];
  /** Unique voices in order of first use, for background pre-rendering. */
  voices: Voice[];
}

interface PutOptions {
  g: number;
  pan?: number;
  dur?: number;
  space?: number;
  slap?: number;
  drum?: boolean;
  /** Peak timing looseness, seconds. */
  loose?: number;
  lag?: number;
  pass?: 0 | 1;
}

type LineOptions = { g?: number; pan?: number; space?: number; slap?: number; pass?: 0 | 1 };

const DRUM_MIX: Record<DrumName, { g: number; pan: number; space: number; takes: number; lag?: number }> = {
  kick: { g: 0.8, pan: 0, space: 0.06, takes: 2 },
  boom: { g: 0.6, pan: 0, space: 0.4, takes: 1 },
  snare: { g: 0.78, pan: 0.06, space: 0.22, takes: 3, lag: 0.007 },
  ghost: { g: 0.3, pan: 0.06, space: 0.08, takes: 2, lag: 0.004 },
  rim: { g: 0.3, pan: 0.2, space: 0.3, takes: 2, lag: 0.006 },
  hat: { g: 0.36, pan: 0.32, space: 0.02, takes: 3 },
  ohat: { g: 0.3, pan: 0.32, space: 0.05, takes: 1 },
  ride: { g: 0.32, pan: -0.36, space: 0.1, takes: 2 },
  crash: { g: 0.3, pan: -0.26, space: 0.2, takes: 1 },
  tomH: { g: 0.6, pan: 0.28, space: 0.16, takes: 1 },
  tomM: { g: 0.64, pan: -0.06, space: 0.16, takes: 1 },
  tomL: { g: 0.7, pan: -0.34, space: 0.16, takes: 1 },
  stomp: { g: 0.6, pan: -0.08, space: 0.14, takes: 2 },
  clap: { g: 0.3, pan: 0.12, space: 0.28, takes: 2, lag: 0.008 },
  shaker: { g: 0.17, pan: -0.3, space: 0.04, takes: 3 },
  tamb: { g: 0.16, pan: 0.4, space: 0.08, takes: 2 },
  anvil: { g: 0.22, pan: -0.44, space: 0.34, takes: 2 },
  clank: { g: 0.26, pan: 0.46, space: 0.24, takes: 2 },
  tick: { g: 0.14, pan: 0.36, space: 0.1, takes: 2 },
};

/** Section balance: the guitars are the band, the low end is the floor it stands on. */
const MIX = { guitar: 1.75, lead: 1.5, pick: 1.8, strum: 1.5, pad: 1.1, bass: 0.72, synth: 1 };

const HIT: Record<string, number> = { X: 1, x: 0.8, o: 0.52, '-': 0.28 };

type Kit = Partial<Record<DrumName, string>>;
type Shape = readonly (number | null)[];

class Score {
  readonly steps: number;
  readonly events: MusicEvent[][];
  private readonly rnd: Rand;
  private readonly stepDur: number;

  constructor(
    readonly id: SynthMusicThemeId,
    readonly bpm: number,
    readonly bars: number,
    readonly swing = 0,
    readonly trim = 1,
  ) {
    this.steps = bars * 16;
    this.stepDur = 60 / bpm / 4;
    this.events = Array.from({ length: this.steps }, () => []);
    this.rnd = makeRng(hashString(id));
  }

  private put(step: number, voice: Voice, o: PutOptions): void {
    const loose = o.loose ?? 0.005;
    this.events[step % this.steps]!.push({
      voice,
      gain: o.g * (0.92 + this.rnd() * 0.16),
      pan: o.pan ?? 0,
      offset: (o.lag ?? 0) + this.rnd() * loose,
      dur: o.dur,
      space: o.space ?? 0,
      slap: o.slap ?? 0,
      drum: o.drum ?? false,
      pass: o.pass,
    });
  }

  /** Walks a 16-token-per-bar pattern, calling `play` with each sounding token and its length. */
  private walk(bar: number, pattern: string, play: (tok: string, step: number, dur: number) => void): void {
    const toks = pattern.replace(/\|/g, ' ').trim().split(/\s+/);
    if (toks.length % 16 !== 0) throw new Error(`${this.id} bar ${bar}: ${toks.length} tokens`);
    toks.forEach((tok, i) => {
      if (tok === '.' || tok === '-') return;
      let j = i + 1;
      while (j < toks.length && toks[j] === '.') j++;
      play(tok, bar * 16 + i, (j - i) * this.stepDur);
    });
  }

  drums(bars: readonly number[], kit: Kit, g = 1): this {
    for (const bar of bars) {
      for (const [name, pat] of Object.entries(kit) as [DrumName, string][]) {
        if (pat.length !== 16) throw new Error(`${this.id} ${name} bar ${bar}: ${pat.length} chars`);
        const mix = DRUM_MIX[name];
        for (let i = 0; i < 16; i++) {
          const v = HIT[pat[i]!];
          if (v === undefined) continue;
          this.put(bar * 16 + i, drum(name, Math.floor(this.rnd() * mix.takes)), {
            g: mix.g * v * g,
            pan: mix.pan,
            space: mix.space,
            drum: true,
            lag: mix.lag,
            loose: name === 'kick' ? 0.002 : 0.005,
          });
        }
      }
    }
    return this;
  }

  /** Double-tracked electric guitar: two different performances panned apart. */
  guitar(root: number, bars: readonly number[], pattern: string, o: LineOptions & { drive?: number; wide?: number } = {}): this {
    const g = o.g ?? 0.3;
    const wide = o.wide ?? 0.62;
    const drive = o.drive ?? 11;
    for (const bar of bars) {
      this.walk(bar, pattern, (tok, step, dur) => {
        const ring = tok.endsWith('!');
        const midi = root + parseInt(tok, 10);
        const acc = step % 4 === 0 ? 1 : 0.86;
        for (const take of [0, 1]) {
          this.put(step, ring ? power(midi, take, drive) : chug(midi, take, drive - 2), {
            g: g * acc * MIX.guitar,
            pan: take === 0 ? -wide : wide,
            dur: ring ? dur * 0.97 : undefined,
            space: o.space ?? 0.1,
            slap: o.slap ?? 0,
            loose: 0.008,
            pass: o.pass,
          });
        }
      });
    }
    return this;
  }

  bassline(root: number, bars: readonly number[], pattern: string, tone: BassTone = 'round', o: LineOptions = {}): this {
    for (const bar of bars) {
      this.walk(bar, pattern, (tok, step, dur) => {
        this.put(step, bass(root + parseInt(tok, 10), tone), {
          g: MIX.bass * (o.g ?? 0.5) * (step % 8 === 0 ? 1 : 0.88),
          dur: dur * 0.94,
          pass: o.pass,
          loose: 0.004,
        });
      });
    }
    return this;
  }

  synthBassline(root: number, bars: readonly number[], pattern: string, o: LineOptions & { open?: number } = {}): this {
    for (const bar of bars) {
      this.walk(bar, pattern, (tok, step) => {
        this.put(step, synthBass(root + parseInt(tok, 10), o.open ?? 0), {
          g: MIX.synth * (o.g ?? 0.36) * (step % 4 === 0 ? 1 : 0.8),
          space: o.space ?? 0.04,
          loose: 0.002,
          pass: o.pass,
        });
      });
    }
    return this;
  }

  lead(bar: number, pattern: string, o: LineOptions = {}): this {
    this.walk(bar, pattern, (tok, step, dur) => {
      const [a, b] = tok.split('/').map(Number);
      const to = b ?? a!;
      this.put(step, lead(to, a!, Math.min(2.4, dur)), {
        g: MIX.lead * (o.g ?? 0.22),
        pan: o.pan ?? 0.16,
        space: o.space ?? 0.3,
        slap: o.slap ?? 0.4,
        dur: dur + 0.1,
        loose: 0.014,
        pass: o.pass,
      });
    });
    return this;
  }

  /** Single-note picked line on any melodic voice. */
  pick(bars: readonly number[], pattern: string, inst: (midi: number) => Voice, o: LineOptions = {}): this {
    for (const bar of bars) {
      this.walk(bar, pattern, (tok, step) => {
        this.put(step, inst(Number(tok)), {
          g: MIX.pick * (o.g ?? 0.28) * (step % 4 === 0 ? 1 : 0.82),
          pan: o.pan ?? 0,
          space: o.space ?? 0.3,
          slap: o.slap ?? 0.2,
          loose: 0.011,
          pass: o.pass,
        });
      });
    }
    return this;
  }

  /** Fingerpicks a chord: tokens are string numbers counted up from the lowest sounding string. */
  arp(bar: number, shape: Shape, pattern: string, o: LineOptions & { inst?: (midi: number) => Voice } = {}): this {
    const notes = shape.filter((n): n is number => n !== null);
    const inst = o.inst ?? acoustic;
    this.walk(bar, pattern, (tok, step) => {
      const i = Math.min(notes.length - 1, Number(tok));
      this.put(step, inst(notes[i]!), {
        g: MIX.pick * (o.g ?? 0.4) * (i === 0 ? 1.12 : 0.85),
        pan: (o.pan ?? 0) + (i - 2.5) * 0.06,
        space: o.space ?? 0.22,
        slap: o.slap ?? 0.06,
        loose: 0.012,
        pass: o.pass,
      });
    });
    return this;
  }

  strum(bar: number, shape: Shape, pattern: string, o: LineOptions = {}): this {
    this.walk(bar, pattern, (tok, step) => {
      const soft = tok === 'd' || tok === 'u';
      const v = tok === 'x' ? scratch() : strum(shape, tok.toUpperCase() as 'D' | 'U', soft);
      this.put(step, v, {
        g: MIX.strum * (o.g ?? 0.44) * (tok === 'D' ? 1 : tok === 'x' ? 0.45 : 0.72),
        pan: o.pan ?? -0.14,
        space: o.space ?? 0.2,
        slap: o.slap ?? 0.04,
        loose: 0.01,
        pass: o.pass,
      });
    });
    return this;
  }

  pad(bar: number, bars: number, notes: readonly number[], o: LineOptions & { cutoff?: number } = {}): this {
    this.put(bar * 16, pad(notes, bars * 16 * this.stepDur + 1.2, o.cutoff ?? 750), {
      g: MIX.pad * (o.g ?? 0.2),
      pan: o.pan ?? 0,
      space: o.space ?? 0.4,
      pass: o.pass,
    });
    return this;
  }

  /** One-off sound effect-ish voice (swells, feedback, bells). */
  hit(bar: number, step: number, voice: Voice, o: LineOptions & { dur?: number } = {}): this {
    this.put(bar * 16 + step, voice, {
      g: o.g ?? 0.2,
      pan: o.pan ?? 0,
      space: o.space ?? 0.4,
      slap: o.slap ?? 0,
      dur: o.dur,
      pass: o.pass,
    });
    return this;
  }

  compile(): CompiledTheme {
    const seen = new Set<string>();
    const voices: Voice[] = [];
    for (const evs of this.events) {
      for (const e of evs) {
        if (seen.has(e.voice.key)) continue;
        seen.add(e.voice.key);
        voices.push(e.voice);
      }
    }
    const { id, bpm, bars, steps, swing, trim, events } = this;
    return { id, bpm, bars, steps, swing, trim, events, voices };
  }
}

const range = (a: number, b: number): number[] => Array.from({ length: b - a + 1 }, (_, i) => a + i);

// Open-position acoustic shapes, low string → high, drop-D tuning.
const Dm: Shape = [38, 45, 50, 57, 62, 65];
const Dsus2: Shape = [38, 45, 50, 57, 62, 64];
const Bb: Shape = [null, 46, 53, 58, 62, 65];
const A7: Shape = [null, 45, 52, 55, 61, 64];
const Asus: Shape = [null, 45, 52, 57, 62, 64];
const F: Shape = [41, 48, 53, 57, 60, 65];
const Gm: Shape = [43, 50, 55, 58, 62, 67];
const C: Shape = [null, 48, 52, 55, 60, 64];

// ============================================================================
// THE SONGS
// ============================================================================

/** "Last Match" — 3 a.m., one fire, one guitar. Fingerpicked verse, strummed chorus, then silence. */
function campfire(): Score {
  const s = new Score('campfire', 76, 16, 0.08, 1.2);
  const roll = '0 . 3 . 1 . 4 . 2 . 3 . 5 . 3 .';
  const open = '0 . . . 2 . 4 . 3 . . . 5 . . .';
  const rest = '0 . 2 . 3 . 4 . . . . . - - - -';
  s.arp(0, Dm, roll).arp(1, Dsus2, open).arp(2, Bb, roll).arp(3, A7, rest);
  s.arp(4, Dm, roll).arp(5, F, roll).arp(6, Gm, open).arp(7, A7, '0 . 2 . 3 . 4 . 3 . 2 . 1 . - -');
  const ballad = 'D . . . x . d u . u D . x . d u';
  s.strum(8, Dm, ballad).strum(9, C, ballad).strum(10, Bb, ballad).strum(11, F, 'D . . . x . d u . u D . . . . .');
  s.strum(12, Gm, ballad).strum(13, Dm, ballad).strum(14, Asus, 'D . . . . . d . D . . . . . . .');
  s.strum(14, A7, '- - - - - - - - d . . . . . . .', { g: 0.3 });
  s.strum(15, Dm, 'd . . . . . . . . . . . . . . .', { g: 0.4 });
  // Open low-D drone underneath the picking.
  s.bassline(26, [0, 1, 4], '0 . . . . . . . . . . . 0 . . .', 'round', { g: 0.26 });
  s.bassline(26, [2], '8 . . . . . . . . . . . 7 . . .', 'round', { g: 0.26 });
  s.bassline(26, [3, 7], '7 . . . . . . . . . . . - - - -', 'round', { g: 0.26 });
  s.bassline(26, [5], '3 . . . . . . . . . . . 3 . . .', 'round', { g: 0.26 });
  s.bassline(26, [6], '5 . . . . . . . . . . . 7 . . .', 'round', { g: 0.26 });
  s.bassline(26, [8], '0 . . . . . . . 0 . . . . . 10 .', 'round', { g: 0.34 });
  s.bassline(26, [9], '10 . . . . . . . 10 . . . . . 8 .', 'round', { g: 0.34 });
  s.bassline(26, [10], '8 . . . . . . . 8 . . . 5 . 3 .', 'round', { g: 0.34 });
  s.bassline(26, [11], '3 . . . . . . . 3 . . . 5 . . .', 'round', { g: 0.34 });
  s.bassline(26, [12], '5 . . . . . . . 5 . . . 3 . . .', 'round', { g: 0.34 });
  s.bassline(26, [13], '0 . . . . . . . 0 . . . 5 . . .', 'round', { g: 0.34 });
  s.bassline(26, [14], '7 . . . . . . . . . . . . . . .', 'round', { g: 0.34 });
  s.bassline(26, [15], '0 . . . . . . . . . . . - - - -', 'round', { g: 0.3 });
  // A boot heel on the dirt, and a lonely slide that only shows up every second time round.
  s.drums(range(8, 13), { stomp: 'x.......o.......', shaker: '..-...-...-...-.' }, 0.5);
  s.drums([15], { boom: 'o...............' }, 0.4);
  s.lead(1, '- - - - - - - - 67/69 . . . 65 . . .', { pass: 1, g: 0.1 });
  s.lead(5, '- - - - 69 . 67 . 65 . . . 60/62 . . .', { pass: 1, g: 0.1 });
  s.lead(8, '67/69 . . . . . 67 . 65 . . . 62 . . .', { pass: 1, g: 0.12 });
  s.lead(10, '62/65 . . . . . 62 . 60 . 58 . . . . .', { pass: 1, g: 0.12 });
  s.lead(12, '60/62 . . . . . 65 . 67 . . . 65 . 62 .', { pass: 1, g: 0.12 });
  return s;
}

/** "Bandit Weather" — swampy D-blues strut, boots on floorboards. */
function desert(): Score {
  const s = new Score('desert', 104, 16, 0.2);
  const R = 38;
  const r1 = '0! . . 0 - 0 3! . 5! . 3! . 0 0 - -';
  const r2 = '0! . . 0 - 0 3! . 6! 5! . 3! . . -2! .';
  const r3 = '0! . . 0 - 0 3! . 5! . 6! . 5! . 3! .';
  const stop = '0! . . . . . - - - - - - - - - -';
  s.guitar(R, [0, 2, 4, 6, 10], r1).guitar(R, [1, 5, 11], r2).guitar(R, [3], r3).guitar(R, [7], stop);
  s.guitar(R, [8, 12], '5! . . . . . 5 5 - 5 5 - 5! . 3! .');
  s.guitar(R, [9, 13], '8! . . . . . 8 8 10! . . . . . - -');
  s.guitar(R, [14], '3! . . . . . 3 3 1! . . . . . 1 1');
  s.guitar(R, [15], '0! . . . . . . . - - - - - - - -');
  const b1 = '0 . - 0 - 0 3 . 5 . 3 . 0 0 - -';
  const b2 = '0 . - 0 - 0 3 . 6 5 . 3 . - -2 .';
  s.bassline(26, [0, 2, 4, 6, 10], b1).bassline(26, [1, 5, 11], b2);
  s.bassline(26, [3], '0 . - 0 - 0 3 . 5 . 6 . 5 . 3 .').bassline(26, [7, 15], '0 . . . . . - - - - - - - - - -');
  s.bassline(26, [8, 12], '5 . . 5 . . 5 5 - 5 5 - 5 . 3 .').bassline(26, [9, 13], '8 . . 8 . . 8 8 10 . . 10 . . 10 .');
  s.bassline(26, [14], '3 . . 3 . . 3 3 1 . . 1 . . 1 1');
  s.drums(range(0, 6), {
    kick: 'X.....x.x..x....',
    snare: '....X.......X...',
    ghost: '.......o.o.....-',
    hat: 'x.o.x.o.x.o.x.o.',
    stomp: 'x.......x.......',
  });
  s.drums([8, 9, 10, 11, 12, 13, 14], {
    kick: 'X..x..x.x.x..x..',
    snare: '....X.......X...',
    ghost: '.......-.-......',
    ride: 'x.o.x.o.x.o.x.o.',
    tamb: '....x.......x...',
    clap: '....x.......x...',
  });
  s.drums([8, 12], { crash: 'x...............' }).drums([0], { crash: 'o...............' });
  s.drums([3, 11], { snare: '..............xx', tomL: '............x...' });
  s.drums([7], { kick: 'X...............', snare: '........x.x.....', tomH: '...........xx...', tomM: '.............x..', tomL: '..............xx' });
  s.drums([15], { kick: 'X.......x.......', stomp: '....x...........', snare: '..........x..x..', tomM: '...........x....', tomL: '............x.xx' });
  s.lead(1, '- - - - - - - - 65/69 . . . 67 . 65 .');
  s.lead(3, '- - - - 60/62 . . . 65 . 67 . 68/69 . . .');
  s.lead(5, '- - - - - - - - 72/74 . . . 72 . 69 .', { pass: 1 });
  s.lead(7, '- - 60/62 . . . 65 . 62 . . . . . . .');
  s.lead(8, '69/71 . . . . . . . 70 . 67 . 65 . 67 .', { pass: 1 });
  s.lead(9, '67/70 . . . . . . . 67/72 . . . . . . .', { pass: 1 });
  s.lead(11, '- - - - - - - - 72 . 69 . 68 67 65 .');
  s.lead(12, '65/67 . . . . . 65 . 62 . . . 65 . 67 .');
  s.lead(13, '67/70 . . . 72 . 70 . 67/74 . . . . . . .', { pass: 1 });
  s.lead(14, '72 . . . 69 . . . 70 . . . 68 . . .');
  s.lead(15, '62/69 . . . . . 67 . 62 . . . . . - -');
  return s;
}

/** "Belly of the Pipe" — low-C phrygian sludge; the bass leads and the guitars only lurk. */
function sewers(): Score {
  const s = new Score('sewers', 88, 16, 0.14);
  const g1 = '0 . . 0 - - 1 . 0 . . - - 3 1 .';
  const g2 = '0 . . 0 - - 1 . 0 . . . 6 . 5 .';
  const g3 = '0 . . 0 - - 3 . 1 . . . -2 . 0 .';
  s.bassline(24, [0, 2, 4, 6], g1, 'fuzz', { g: 0.6 }).bassline(24, [1, 5], g2, 'fuzz', { g: 0.6 });
  s.bassline(24, [3, 7], g3, 'fuzz', { g: 0.6 });
  s.bassline(24, [8, 12], '0 . . . . . . . 1 . . . . . 0 .', 'fuzz', { g: 0.56 });
  s.bassline(24, [9, 13], '3 . . . . . . . 1 . . . . . - -', 'fuzz', { g: 0.56 });
  s.bassline(24, [10, 14], '0 . . . . . . . 6 . . . 5 . . .', 'fuzz', { g: 0.56 });
  s.bassline(24, [11], '3 . . . 1 . . . 0 . . . . . . .', 'fuzz', { g: 0.56 });
  s.bassline(24, [15], '0 . . . . . . . - - - - - - - -', 'fuzz', { g: 0.5 });
  s.drums([...range(0, 2), ...range(4, 6)], {
    kick: 'X..x......x.....',
    snare: '........X.......',
    ghost: '.....-.....o..-.',
    hat: 'x...o...x...o...',
  });
  s.drums([3, 7], { kick: 'X..x......x.....', snare: '........X.......', hat: 'x...o...x.......', tomL: '.............x.x', tomM: '............x...' });
  s.drums([8, 9, 10, 12, 13, 14], { kick: 'X.....x...x.....', snare: '........X.......', ride: 'x...x...x...x...', clank: '......o.........' });
  s.drums([11], { kick: 'X.......x.......', snare: '............x.xx', tomL: '........x.x.....' });
  s.drums([15], { boom: 'x...............', rim: '........o.......' });
  s.drums([8], { crash: 'x...............' });
  // Sparse distorted stabs, then slow doom chords in the B section.
  s.guitar(36, [1, 5], '- - - - - - - - - - - - 6! . 5! .', { g: 0.24, slap: 0.3 });
  s.guitar(36, [3, 7], '- - - - - - 3! . 1! . . . - - 0 0', { g: 0.24, slap: 0.3 });
  s.guitar(36, [8, 12], '0! . . . . . . . 1! . . . . . 0 0', { g: 0.22, drive: 14 });
  s.guitar(36, [9, 13], '3! . . . . . . . 1! . . . . . - -', { g: 0.22, drive: 14 });
  s.guitar(36, [10, 14], '0! . . . . . . . 6! . . . 5! . . .', { g: 0.22, drive: 14 });
  // Pipes dripping in the dark.
  for (const [bar, step, m] of [[0, 10, 79], [2, 3, 75], [4, 14, 80], [6, 6, 75], [9, 11, 79], [13, 7, 73], [15, 6, 75], [15, 12, 67]] as const) {
    s.hit(bar, step, bell(m), { g: 0.07, pan: (step - 8) / 14, space: 0.7, slap: 0.6 });
  }
  s.pad(0, 4, [36, 43, 48], { g: 0.13, cutoff: 320 }).pad(4, 4, [36, 43, 49], { g: 0.13, cutoff: 320 });
  s.pad(8, 4, [36, 48, 51], { g: 0.12, cutoff: 380 }).pad(12, 4, [36, 48, 54], { g: 0.12, cutoff: 380 });
  s.pick([2], '- - - - 48 . 49 . 51 . . . 49 . 48 .', twang, { g: 0.16, pan: 0.3, slap: 0.4, pass: 1 });
  s.pick([6], '- - - - 55 . 54 . 51 . . . 49 . 48 .', twang, { g: 0.16, pan: 0.3, slap: 0.4 });
  s.pick([11], '60 . . . 58 . 55 . 54 . 55 . 51 . 48 .', twang, { g: 0.18, pan: 0.3, slap: 0.4 });
  return s;
}

/** "Car Crusher" — stamping-press grunge with the yard itself on percussion. */
function scrapyard(): Score {
  const s = new Score('scrapyard', 126, 16, 0.06);
  const R = 40;
  s.guitar(R, [0, 2, 4, 6], '0 0 - 0 0 - 0 0 - 0 3! . 0 0 1! .');
  s.guitar(R, [1, 5], '0 0 - 0 0 - 0 0 - 0 5! . 6! . 3! .');
  s.guitar(R, [3], '0 0 - 0 0 - 0 0 3! . 1! . -2! . 1! .').guitar(R, [7], '0! . . . - - 0 0 - - 0 0 - - - -');
  s.guitar(R, [8, 12], '0! . . . . . . . . . 0 0 3! . . .').guitar(R, [9, 13], '5! . . . . . . . . . 5 5 3! . . .');
  s.guitar(R, [10], '8! . . . . . . . 7! . . . . . 7 7').guitar(R, [11], '3! . . . . . . . 1! . . . . . - -');
  s.guitar(R, [14], '8! . . . 7! . . . 3! . . . 1! . . .').guitar(R, [15], '0 0 0 - 0 0 0 - 0 - 0 - 0! . - -');
  const run = '0 0 - 0 0 - 0 0 - 0 3 . 0 0 1 .';
  s.bassline(28, [0, 2, 4, 6], run, 'fuzz').bassline(28, [1, 5], '0 0 - 0 0 - 0 0 - 0 5 . 6 . 3 .', 'fuzz');
  s.bassline(28, [3], '0 0 - 0 0 - 0 0 3 . 1 . -2 . 1 .', 'fuzz').bassline(28, [7], '0 . . . - - 0 0 - - 0 0 - - - -', 'fuzz');
  s.bassline(28, [8, 12], '0 . 0 . . . 0 . 0 . 0 . 3 . . .', 'fuzz').bassline(28, [9, 13], '5 . 5 . . . 5 . 5 . 5 . 3 . . .', 'fuzz');
  s.bassline(28, [10], '8 . 8 . . . 8 . 7 . 7 . . . 7 .', 'fuzz').bassline(28, [11], '3 . 3 . . . 3 . 1 . . . . . - -', 'fuzz');
  s.bassline(28, [14], '8 . . . 7 . . . 3 . . . 1 . . .', 'fuzz').bassline(28, [15], '0 0 0 - 0 0 0 - 0 - 0 - 0 . - -', 'fuzz');
  s.drums([...range(0, 6)], {
    kick: 'X..x..x.X..x..x.',
    snare: '....X.......X...',
    ghost: '.-.....-.-.....-',
    hat: 'x.o.x.o.x.o.x.o.',
    anvil: '..........x...o.',
    clank: '......x.......o.',
  });
  s.drums([7], { kick: 'X.....x...x.....', snare: 'X...........xxxx', anvil: '....x...x.......', tomL: '............x.x.' });
  s.drums([8, 9, 10, 12, 13, 14], { kick: 'X.....x...x.....', snare: '........X.......', ohat: 'x...x...x...x...', anvil: '....x.......x...', clank: '..o...o...o...o.' });
  s.drums([11], { kick: 'X.......X.......', snare: '........X...x.xx', clank: '..o...o.........', tomM: '............xx..', tomL: '..............xx' });
  s.drums([15], { kick: 'xxx.xxx.x.x.X...', anvil: 'x...x...x.x.X...', snare: '............X...' });
  s.drums([0, 8, 12], { crash: 'x...............' });
  s.lead(8, '- - - - 67/69 . . . 67 . 64 . 62 . 64 .').lead(9, '- - - - 69/71 . . . 69 . 67 . 64 . . .');
  s.lead(10, '72 . . . . . 71 . 67/71 . . . . . . .').lead(11, '67 . . . 65 . . . 64 . . . . . . .');
  s.lead(12, '- - 64/76 . . . 74 . 71 . 69 . 67 . 69 .', { pass: 1 }).lead(13, '69/74 . . . 71 . 69 . 67 . . . 64 . . .', { pass: 1 });
  s.hit(7, 4, feedback(76), { g: 0.1, dur: 1.4 }).hit(15, 12, feedback(64), { g: 0.1, dur: 1 });
  return s;
}

/** "Glass Lung" — echoing chimes over a slow breathing bass. Nothing above A5, ever. */
function caves(): Score {
  const s = new Score('caves', 92, 16, 0.04, 1.15);
  const arpA = '0 . . 2 . . 4 . 3 . . 5 . . 4 .';
  const arpB = '0 . . 3 . . 5 . . . 4 . 2 . . .';
  const ch: Record<string, Shape> = {
    fsm: [42, 54, 57, 61, 64, 68],
    d: [38, 54, 57, 61, 64, 69],
    bm: [47, 54, 57, 62, 64, 66],
    e: [40, 52, 56, 59, 66, 68],
    a: [45, 52, 57, 59, 64, 69],
    cs: [37, 49, 56, 59, 64, 68],
  };
  const o = { inst: clean, g: 0.32, space: 0.55, slap: 0.55 };
  s.arp(0, ch.fsm!, arpA, o).arp(1, ch.fsm!, arpB, o).arp(2, ch.d!, arpA, o).arp(3, ch.e!, arpB, o);
  s.arp(4, ch.fsm!, arpA, o).arp(5, ch.a!, arpA, o).arp(6, ch.bm!, arpA, o).arp(7, ch.cs!, '0 . . 2 . . 4 . 3 . . . . . - -', o);
  const slow = '0 . . . 3 . . . . . 5 . . . . .';
  s.arp(8, ch.d!, slow, o).arp(9, ch.d!, '- - - - 4 . . . . . 3 . . . . .', o).arp(10, ch.a!, slow, o).arp(11, ch.e!, slow, o);
  s.arp(12, ch.bm!, slow, o).arp(13, ch.d!, slow, o).arp(14, ch.cs!, slow, o).arp(15, ch.cs!, '- - - - 2 . . . . . - - - - - -', o);
  const pulse = '0 . - 0 - - 0 . - - 0 . - - 0 .';
  const t = (root: number, bars: number[]) => s.bassline(root, bars, pulse, 'sub', { g: 0.5 });
  t(30, [0, 1, 4]), t(26, [2]), t(28, [3]), t(33, [5]), t(35, [6]), t(25, [7]);
  const long = '0 . . . . . . . - - 0 . . . . .';
  const u = (root: number, bars: number[]) => s.bassline(root, bars, long, 'sub', { g: 0.48 });
  u(26, [8, 9, 13]), u(33, [10]), u(28, [11]), u(35, [12]), u(25, [14]);
  s.bassline(25, [15], '0 . . . . . . . - - - - - - - -', 'sub', { g: 0.45 });
  s.drums([...range(0, 6)], { kick: 'x.....o...x.....', rim: '........x.......', shaker: '..o...o...o...o.' }, 0.75);
  s.drums([7], { kick: 'x...............', rim: '........x..o....', tomL: '............o.x.' }, 0.75);
  s.drums([8, 10, 12, 14], { boom: 'x...............', rim: '..........o.....' }, 0.6);
  s.drums([11, 13], { shaker: '..o...o...o...o.', tomL: '..............o.' }, 0.7);
  s.pad(0, 4, [54, 57, 61], { g: 0.14, cutoff: 600 }).pad(4, 4, [52, 57, 61], { g: 0.14, cutoff: 600 });
  s.pad(8, 4, [50, 57, 61, 66], { g: 0.2, cutoff: 700 }).pad(12, 4, [47, 54, 61, 64], { g: 0.2, cutoff: 650 });
  s.pick([8], '- - - - - - - - 73 . . . 69 . . .', bell, { g: 0.1, space: 0.7, slap: 0.6 });
  s.pick([10], '76 . . . . . 73 . . . 69 . . . . .', bell, { g: 0.1, space: 0.7, slap: 0.6, pass: 1 });
  s.pick([12], '- - - - 78 . . . 76 . . . 73 . . .', bell, { g: 0.1, space: 0.7, slap: 0.6 });
  s.pick([14], '68 . . . . . 71 . . . . . 73 . . .', bell, { g: 0.1, space: 0.7, slap: 0.6, pass: 1 });
  return s;
}

/** "Snowblind" — post-rock: one frozen guitar, then the avalanche. */
function frozen(): Score {
  const s = new Score('frozen', 84, 16, 0, 1.1);
  const o = { inst: clean, g: 0.34, space: 0.5, slap: 0.35 };
  const bm: Shape = [47, 54, 59, 62, 66, 69];
  const gM: Shape = [43, 50, 55, 59, 66, 71];
  const d: Shape = [38, 50, 57, 62, 64, 66];
  const a: Shape = [45, 52, 57, 59, 64, 69];
  const em: Shape = [40, 52, 59, 64, 66, 67];
  const drift = '0 . . . 2 . 3 . 4 . . . 3 . . .';
  const fall = '0 . . . 4 . . . 3 . 2 . . . . .';
  s.arp(0, bm, drift, o).arp(1, bm, fall, o).arp(2, gM, drift, o).arp(3, d, fall, o);
  s.arp(4, bm, drift, o).arp(5, a, drift, o).arp(6, em, drift, o).arp(7, gM, '0 . . . 4 . . . 5 . . . - - - -', o);
  for (const [bar, sh] of [[8, bm], [9, gM], [10, d], [11, a], [12, bm], [13, gM], [14, em]] as const) {
    s.arp(bar, sh, '0 . 3 . 4 . 3 . 5 . 3 . 4 . 3 .', { ...o, g: 0.26 });
  }
  s.arp(15, bm, '0 . . . . . . . 4 . . . . . . .', o);
  const pulse = '0 . . . 0 . . . 0 . . . 0 . 0 .';
  const sb = (root: number, bars: number[], g: number) => s.synthBassline(root, bars, pulse, { g });
  sb(35, [2, 4], 0.26), sb(31, [7], 0.26), sb(38, [3], 0.26), sb(33, [5], 0.26), sb(40, [6], 0.26);
  sb(35, [8, 12], 0.34), sb(31, [9, 13], 0.34), sb(38, [10], 0.34), sb(33, [11], 0.34), sb(40, [14], 0.34);
  s.guitar(35, [8, 12], '0! . . . . . . . . . . . . . . .', { g: 0.22, space: 0.35, drive: 7 });
  s.guitar(31, [9, 13], '0! . . . . . . . . . . . . . . .', { g: 0.22, space: 0.35, drive: 7 });
  s.guitar(38, [10], '0! . . . . . . . . . . . . . . .', { g: 0.22, space: 0.35, drive: 7 });
  s.guitar(33, [11], '0! . . . . . . . . . . . . . . .', { g: 0.22, space: 0.35, drive: 7 });
  s.guitar(40, [14], '0! . . . . . . . 2! . . . . . . .', { g: 0.22, space: 0.35, drive: 7 });
  s.drums([2, 3], { kick: 'o...............', rim: '........o.......' }, 0.8);
  s.drums([4, 5, 6], { kick: 'x.........x.....', rim: '........x.......', hat: 'o...o...o...o...' }, 0.8);
  s.drums([7], { kick: 'x...............', tomL: '........o.o.x.x.', snare: '............-ox.' });
  s.drums([8, 9, 10, 11, 12, 13], { kick: 'X.....x...x.....', snare: '........X.......', ride: 'x...x...x...x...', ghost: '..............-.' }, 0.9);
  s.drums([14], { kick: 'X.......x.......', snare: '........X.x.xxxx', tomL: '........x.x.x.x.' }, 0.9);
  s.drums([8, 12], { crash: 'X...............' }).drums([15], { boom: 'X...............', crash: 'o...............' });
  s.lead(8, '66 . . . . . . . 69 . . . . . . .', { g: 0.13, space: 0.6 });
  s.lead(9, '69/71 . . . . . . . . . 69 . 66 . . .', { g: 0.13, space: 0.6 });
  s.lead(10, '66 . . . . . 64 . 62 . . . . . . .', { g: 0.13, space: 0.6 });
  s.lead(11, '61/64 . . . . . . . . . . . - - - -', { g: 0.13, space: 0.6 });
  s.lead(12, '71/74 . . . . . . . 73 . . . 69 . . .', { g: 0.13, space: 0.6, pass: 1 });
  s.lead(13, '69/71 . . . . . . . 66 . . . . . . .', { g: 0.13, space: 0.6, pass: 1 });
  s.pad(0, 4, [59, 62, 66], { g: 0.14, cutoff: 900 }).pad(4, 4, [57, 62, 66], { g: 0.14, cutoff: 900 });
  s.pad(8, 4, [59, 62, 66, 69], { g: 0.18, cutoff: 1100 }).pad(12, 4, [59, 62, 64, 67], { g: 0.18, cutoff: 1100 });
  s.pick([1], '- - - - - - - - - - 78 . . . 74 .', bell, { g: 0.08, space: 0.8 });
  s.pick([5], '- - - - 76 . . . - - - - 73 . . .', bell, { g: 0.08, space: 0.8 });
  s.pick([15], '- - - - 78 . . . 74 . . . 71 . . .', bell, { g: 0.08, space: 0.8 });
  return s;
}

/** "Subject 41" — sequenced bass under fluorescent light; something is breathing in the vents. */
function labs(): Score {
  const s = new Score('labs', 116, 16, 0, 1.15);
  const p1 = '0 - 0 12 - 0 10 - 0 - 0 12 3 - 2 -';
  const p2 = '0 - 0 12 - 0 10 - 0 - 0 7 6 - 3 -';
  s.synthBassline(36, [0, 2, 4, 6], p1).synthBassline(36, [1, 5], p2);
  s.synthBassline(36, [3, 7], '0 - 0 12 - 0 10 - -1 - -1 11 2 - -1 -');
  s.synthBassline(32, [8, 12], p1, { open: 1 }).synthBassline(34, [9, 13], p1, { open: 1 });
  s.synthBassline(36, [10], p2, { open: 1 }).synthBassline(39, [11], p1, { open: 1 });
  s.synthBassline(29, [14], '0 0 0 0 12 0 0 0 0 0 12 0 0 0 12 0', { open: 1 });
  s.synthBassline(31, [15], '0 - - - 0 - - - 0 - 0 - - - - -', { open: 1 });
  s.bassline(24, [0, 2, 4, 6], '0 . . . . . . . 0 . . . 3 . . .', 'fuzz', { g: 0.3 });
  s.bassline(24, [1, 3, 5, 7], '0 . . . . . . . 0 . . . -1 . . .', 'fuzz', { g: 0.3 });
  s.bassline(32, [8, 12], '0 . . . . . . . 0 . . . . . . .', 'fuzz', { g: 0.32 });
  s.bassline(34, [9, 13], '0 . . . . . . . 0 . . . . . . .', 'fuzz', { g: 0.32 });
  s.bassline(36, [10], '0 . . . . . . . 0 . . . . . . .', 'fuzz', { g: 0.32 });
  s.bassline(39, [11], '0 . . . . . . . 0 . . . . . . .', 'fuzz', { g: 0.32 });
  s.bassline(29, [14], '0 . . . . . . . 0 . . . . . . .', 'fuzz', { g: 0.32 });
  s.drums([2, 3], { kick: 'x.......x.......', tick: 'x.x.x.x.x.x.x.xx' });
  s.drums([4, 5, 6], { kick: 'X..x..x.X.....x.', clap: '....x.......x...', snare: '....o.......o...', tick: 'x-x-x-x-x-x-x-xx', hat: '..o...o...o...o.' });
  s.drums([7], { kick: 'X..x..x.........', clap: '....x...........', clank: '........x..x..x.' });
  s.drums([8, 9, 10, 11, 12, 13], { kick: 'X..x..x.X.x...x.', snare: '....X.......X...', hat: 'x.o.x.o.x.o.x.o.', clank: '..........o.....', ohat: '......o.........' });
  s.drums([14], { kick: 'X...X...X...X...', snare: 'o.o.o.o.x.x.xxxx', tomL: '............x.x.' });
  s.drums([15], { boom: 'X...............', tick: '........x...x.xx' }).drums([8, 12], { crash: 'x...............' });
  s.guitar(36, [8, 12], '-4 -4 - -4 - - -4! . - - -4 -4 - - - -', { g: 0.32 });
  s.guitar(36, [9, 13], '-2 -2 - -2 - - -2! . - - -2 -2 - - - -', { g: 0.32 });
  s.guitar(36, [10], '0 0 - 0 - - 0! . - - 0 0 3! . 2! .', { g: 0.32 });
  s.guitar(36, [11], '3 3 - 3 - - 3! . - - 3 3 2! . -1! .', { g: 0.32 });
  s.pad(0, 4, [48, 55, 60, 63], { g: 0.16, cutoff: 520 }).pad(4, 4, [48, 54, 60, 63], { g: 0.16, cutoff: 620 });
  s.pad(8, 4, [51, 56, 60, 67], { g: 0.16, cutoff: 900 }).pad(12, 4, [53, 56, 60, 65], { g: 0.16, cutoff: 900 });
  s.hit(1, 8, swell(60), { g: 0.16, pan: -0.5 }).hit(3, 4, swell(63), { g: 0.16, pan: 0.5 });
  s.hit(6, 12, swell(59, 3.2), { g: 0.2 }).hit(11, 8, swell(62), { g: 0.14, pan: -0.5 }).hit(14, 4, swell(67), { g: 0.16 });
  s.pick([0, 2], '- - - - - - 72 . - - - - 71 . - -', bell, { g: 0.07, pan: 0.4, space: 0.6, slap: 0.6 });
  s.pick([5], '- - 75 . - - 74 . - - - - 71 . - -', bell, { g: 0.07, pan: -0.4, space: 0.6, slap: 0.6 });
  s.pick([9, 13], '- - - - 67 . . . 70 . . . 72 . . .', clean, { g: 0.16, space: 0.6, slap: 0.6, pass: 1 });
  return s;
}

/** "Long Live Nobody" — the march up to the Throne. */
function palace(): Score {
  const s = new Score('palace', 120, 16);
  const R = 38;
  s.guitar(R, [0, 4], '0! . . 0 0 0 - 0 0! . . 0 0 0 - 0').guitar(R, [1, 5], '8! . . 8 8 8 - 8 8! . . 8 8 8 - 8');
  s.guitar(R, [2, 6], '10! . . 10 10 10 - 10 10! . . 10 10 10 - 10').guitar(R, [3], '7! . . 7 7 7 - 7 7! . 8! . 7! . 6! .');
  s.guitar(R, [7], '7! . . . . . . . - - 7 7 7! . - -');
  s.guitar(R, [8, 12], '0! . . . . . . . 3! . . . . . 3 3').guitar(R, [9, 13], '5! . . . . . . . 8! . . . . . 7 7');
  s.guitar(R, [10], '0! . . . . . . . 10! . . . . . 10 10').guitar(R, [11], '8! . . . . . . . 7! . . . . . 7 7');
  s.guitar(R, [14], '8! . . . 10! . . . 7! . . . 7! . . .').guitar(R, [15], '0! . . . . . . . - - - - 0 0 0 0');
  const eighths = (n: number) => `${n} . ${n} . ${n} . ${n} . ${n} . ${n} . ${n} . ${n} .`;
  s.bassline(26, [0, 4], eighths(0), 'fuzz').bassline(26, [1, 5], eighths(8), 'fuzz').bassline(26, [2, 6], eighths(10), 'fuzz');
  s.bassline(26, [3], '7 . 7 . 7 . 7 . 7 . 8 . 7 . 6 .', 'fuzz').bassline(26, [7], '7 . . . . . . . - - 7 7 7 . - -', 'fuzz');
  s.bassline(26, [8, 12], '0 . 0 . 0 . 0 . 3 . 3 . 3 . 3 .', 'fuzz').bassline(26, [9, 13], '5 . 5 . 5 . 5 . 8 . 8 . 7 . 7 .', 'fuzz');
  s.bassline(26, [10], '0 . 0 . 0 . 0 . 10 . 10 . 10 . 10 .', 'fuzz').bassline(26, [11], '8 . 8 . 8 . 8 . 7 . 7 . 7 . 7 .', 'fuzz');
  s.bassline(26, [14], '8 . . . 10 . . . 7 . . . 7 . . .', 'fuzz').bassline(26, [15], '0 . . . . . . . - - - - 0 0 0 0', 'fuzz');
  s.drums([0, 1, 2, 4, 5, 6], { kick: 'X..x..x.X..x..x.', snare: '....X.......X...', hat: 'x.o.x.o.x.o.x.o.', ghost: '.......-.-......', tomL: '..............-.' });
  s.drums([3], { kick: 'X..x..x.X.......', snare: '....X.......X.xx', tomM: '..........x.....', tomL: '...........x....' });
  s.drums([7], { kick: 'X.......X.......', snare: '............X...', tomH: '........x.......', tomM: '.........xx.....', tomL: '...........xx.xx' });
  s.drums([8, 9, 10, 12, 13], { kick: 'X...x.x.X...x.x.', snare: '....X.......X...', ride: 'x.x.x.x.x.x.x.x.', tamb: '....x.......x...' });
  s.drums([11], { kick: 'X...x.x.X...x.x.', snare: '....X.......x.xx', ride: 'x.x.x.x.x.......', tomL: '............xx..' });
  s.drums([14], { kick: 'X...X...X...X...', snare: 'x...x...x.x.xxxx' }).drums([15], { boom: 'X...............', kick: '............xxxx', snare: '............oxxX' });
  s.drums([0, 4, 8, 12, 15], { crash: 'X...............' });
  s.pad(0, 4, [50, 57, 62, 65], { g: 0.16, cutoff: 900 }).pad(8, 4, [50, 57, 62, 69], { g: 0.2, cutoff: 1100 }).pad(12, 3, [53, 58, 62, 69], { g: 0.2, cutoff: 1100 });
  s.lead(8, '62/65 . . . 64 . 62 . 69 . . . . . 67 .', { g: 0.2 }).lead(9, '67 . . . 69 . 70 . 69 . . . 65 . . .', { g: 0.2 });
  s.lead(10, '65/69 . . . 70 . 69 . 72 . . . . . 70 .', { g: 0.2 }).lead(11, '70 . . . 69 . 67 . 64 . . . 61 . . .', { g: 0.2 });
  s.lead(12, '62/69 . . . 65 . 69 . 74 . . . . . 72 .', { g: 0.2, pass: 1 }).lead(13, '70 . . . 69 . 67 . 69 . . . . . . .', { g: 0.2, pass: 1 });
  s.lead(14, '70 . . . 72 . . . 73 . . . 76 . . .', { g: 0.2, pass: 1 });
  s.lead(5, '- - - - 62 . 65 . 70 . . . 69 . 65 .', { g: 0.17, pass: 1 });
  return s;
}

/** "Big Bandit" — galloping spaghetti-western showdown. */
function boss1(): Score {
  const s = new Score('boss1', 138, 16, 0.05);
  const R = 40;
  const gal = (n: number) => `${n} . ${n} ${n} ${n} . ${n} ${n} ${n} . ${n} ${n}`;
  s.guitar(R, [0, 2, 4, 6], `${gal(0)} 3! . 5! .`).guitar(R, [1, 5], `${gal(0)} 6! . 5! .`).guitar(R, [3], `${gal(0)} 3! . 2! .`);
  s.guitar(R, [7], '0! . . . - - - - 0! . . . - - 2! .');
  s.guitar(R, [8, 12], '8! . . . . . 8 8 8 . 8 8 8 . 8 8').guitar(R, [9, 13], '10! . . . . . 10 10 10 . 10 10 10 . 10 10');
  s.guitar(R, [10], `0! . . . . . 0 0 0 . 0 0 3! . 5! .`).guitar(R, [11], '7! . . . . . 7 7 7! . . . 6! . . .');
  s.guitar(R, [14], '5! . . . . . . . 7! . . . . . . .').guitar(R, [15], '0 0 0 - 0 0 0 - 0! . . . - - - -');
  const b = (n: number) => `${n} . ${n} ${n} ${n} . ${n} ${n} ${n} . ${n} ${n} ${n} . ${n} .`;
  s.bassline(28, [0, 1, 2, 3, 4, 5, 6, 10], b(0), 'fuzz').bassline(28, [8, 12], b(8), 'fuzz').bassline(28, [9, 13], b(10), 'fuzz');
  s.bassline(28, [11], b(7), 'fuzz').bassline(28, [7], '0 . . . - - - - 0 . . . - - 2 .', 'fuzz').bassline(28, [14], '5 . 5 . 5 . 5 . 7 . 7 . 7 . 7 .', 'fuzz');
  s.bassline(28, [15], '0 0 0 - 0 0 0 - 0 . . . - - - -', 'fuzz');
  s.drums([...range(0, 6), 8, 9, 10, 12, 13], { kick: 'X.xxx.xxX.xxx.xx', snare: '....X.......X...', hat: 'x...x...x...x...', tamb: '..o...o...o...o.' });
  s.drums([7], { kick: 'X.......X.......', stomp: 'x.......x.......', snare: '.............xxx', tomL: '............x...' });
  s.drums([11, 14], { kick: 'X...X...X...X...', snare: '....X...x.x.xxxx', tomM: '........x.x.....', tomL: '............x.x.' });
  s.drums([15], { kick: 'xxx.xxx.X.......', snare: 'xxx.xxx.X.......', crash: '........X.......', tomL: '............xxxx' });
  s.drums([0, 4, 8, 12], { crash: 'X...............' });
  const tw = { g: 0.24, pan: -0.1, slap: 0.4, space: 0.35 };
  s.pick([0, 4], '- - - - 64 . . 67 . . 71 . 69 . 67 .', twang, tw).pick([1], '64 . . . . . . . 62 . . . 59 . . .', twang, tw);
  s.pick([2], '- - - - 64 . . 67 . . 71 . 74 . 71 .', twang, tw).pick([3, 6], '69 . . 70 . . 69 . 67 . . . 66 . . .', twang, tw);
  s.pick([5], '76 . . . . . 74 . 71 . . . 67 . . .', twang, tw).pick([7], '64 . . . . . . . 63 . . . . . . .', twang, tw);
  s.lead(8, '72 . . . 71 . 72 . 67 . . . . . . .').lead(9, '74 . . . 72 . 74 . 69 . . . . . . .');
  s.lead(10, '71/76 . . . . . 74 . 71 . . . 69 . 67 .').lead(11, '71 . . . . . . . 70 . . . . . . .');
  s.lead(12, '67/72 . . . 74 . 76 . 72 . . . . . . .', { pass: 1 }).lead(13, '74 . . . 76 . 74 . 69 . . . . . . .', { pass: 1 });
  s.lead(14, '69 . . . 72 . . . 71 . . . 75 . . .');
  return s;
}

/** "Big Dog" — half-time sludge that hits like a dropped engine block. */
function boss2(): Score {
  const s = new Score('boss2', 112, 16);
  const R = 37;
  s.guitar(R, [0, 2, 4, 6], '0! . . . 0 0 - 0 1! . . . 0 0 - 0', { drive: 15 }).guitar(R, [1, 5], '0! . . . 0 0 - 0 6! . 5! . 3! . 1! .', { drive: 15 });
  s.guitar(R, [3], '0! . . . 0 0 - 0 3! . 1! . 0 0 -2! .', { drive: 15 }).guitar(R, [7], '0! . . . . . . . - - - - 0 0 0 0', { drive: 15 });
  s.guitar(R, [8, 12], '0 0 0 - 0 0 0 - 0 0 0 - 1! . . .', { drive: 14 }).guitar(R, [9, 13], '0 0 0 - 0 0 0 - 3! . . . 1! . . .', { drive: 14 });
  s.guitar(R, [10, 14], '5 5 5 - 5 5 5 - 5 5 5 - 6! . . .', { drive: 14 }).guitar(R, [11], '3! . . . . . . . 1! . . . . . . .', { drive: 15 });
  s.guitar(R, [15], '0! . - - 0! . - - 0! . - - 0 0 0 0', { drive: 15 });
  s.bassline(25, [0, 2, 4, 6], '0 . . . 0 0 - 0 1 . . . 0 0 - 0', 'fuzz').bassline(25, [1, 5], '0 . . . 0 0 - 0 6 . 5 . 3 . 1 .', 'fuzz');
  s.bassline(25, [3], '0 . . . 0 0 - 0 3 . 1 . 0 0 -2 .', 'fuzz').bassline(25, [7], '0 . . . . . . . - - - - 0 0 0 0', 'fuzz');
  s.bassline(25, [8, 12], '0 0 0 - 0 0 0 - 0 0 0 - 1 . . .', 'fuzz').bassline(25, [9, 13], '0 0 0 - 0 0 0 - 3 . . . 1 . . .', 'fuzz');
  s.bassline(25, [10, 14], '5 5 5 - 5 5 5 - 5 5 5 - 6 . . .', 'fuzz').bassline(25, [11], '3 . . . . . . . 1 . . . . . . .', 'fuzz');
  s.bassline(25, [15], '0 . - - 0 . - - 0 . - - 0 0 0 0', 'fuzz');
  s.drums([0, 1, 2, 3, 4, 5, 6], { kick: 'X...xx.xx...xx.x', snare: '........X.......', ohat: 'x...x...x...x...', anvil: '....x.......x...' });
  s.drums([7], { kick: 'X...........xxxx', anvil: '....x...x.......', snare: '............xxxX' });
  s.drums([8, 9, 10, 12, 13, 14], { kick: 'xxx.xxx.xxx.x...', snare: '....X.......X...', hat: 'x.x.x.x.x.x.x.x.', clank: '...x...x...x....' });
  s.drums([11], { kick: 'X.......X.......', snare: '....x.......x.xx', tomM: '..........xx....', tomL: '.............x.x' });
  s.drums([15], { kick: 'X...X...X...xxxx', anvil: 'X...X...X.......', snare: 'X...X...X...xxxx' });
  s.drums([0, 4, 8, 12], { crash: 'X...............' });
  s.hit(3, 8, feedback(73), { g: 0.12, dur: 2 }).hit(7, 2, feedback(68), { g: 0.14, dur: 2 });
  s.lead(8, '- - - - - - - - - - - - 61/62 . . .', { g: 0.2 }).lead(9, '- - - - - - - - 64 . . . 62 . . .', { g: 0.2 });
  s.lead(10, '66 . . . . . . . 68 . . . 67 . . .', { g: 0.2 }).lead(11, '61/64 . . . . . . . 62 . . . . . . .', { g: 0.2 });
  s.lead(12, '61/73 . . . . . 71 . 68 . . . 67 . . .', { g: 0.2, pass: 1 }).lead(14, '66/73 . . . 74 . 73 . 68 . . . 67 . . .', { g: 0.2, pass: 1 });
  return s;
}

/** "Lil' Hunter" — amphetamine surf-punk. */
function boss3(): Score {
  const s = new Score('boss3', 152, 16);
  const R = 38;
  const eighth = (a: number, b = a) => `${a}! . ${a} . ${a}! . ${a} . ${b}! . ${b} . ${b}! . ${b} .`;
  s.guitar(R, [0, 2, 4, 6], eighth(0)).guitar(R, [1, 5], eighth(8, 10)).guitar(R, [3], eighth(3, 1)).guitar(R, [7], '7! . . . 7! . . . 7! . 7! . 7! . - -');
  s.guitar(R, [8, 12], eighth(5)).guitar(R, [9, 13], eighth(0)).guitar(R, [10], eighth(8)).guitar(R, [11], eighth(10, 7));
  s.guitar(R, [14], eighth(8, 10)).guitar(R, [15], '0! . - - 0! . - - 0! . . . - - - -');
  const b = (x: number, y = x) => `${x} . ${x} . ${x} . ${x} . ${y} . ${y} . ${y} . ${y} .`;
  s.bassline(26, [0, 2, 4, 6, 9, 13], b(0), 'fuzz').bassline(26, [1, 5, 14], b(8, 10), 'fuzz').bassline(26, [3], b(3, 1), 'fuzz');
  s.bassline(26, [7], '7 . . . 7 . . . 7 . 7 . 7 . - -', 'fuzz').bassline(26, [8, 12], b(5), 'fuzz').bassline(26, [10], b(8), 'fuzz').bassline(26, [11], b(10, 7), 'fuzz');
  s.bassline(26, [15], '0 . - - 0 . - - 0 . . . - - - -', 'fuzz');
  s.drums([...range(0, 6)], { kick: 'X...x.x...x.x...', snare: '....X...o...X.o.', hat: 'x.x.x.x.x.x.x.x.' });
  s.drums([8, 9, 10, 12, 13, 14], { kick: 'X..x..x.X..x..x.', snare: '..X...X...X...X.', ride: 'x.x.x.x.x.x.x.x.' });
  s.drums([7, 11], { kick: 'X...X...X...X...', snare: 'x...x...xxxxxxxx', tomH: '........x.......', tomM: '..........x.....', tomL: '............x.x.' });
  s.drums([15], { kick: 'X...X...X.......', snare: 'X...X...X.......', tomL: '...........xxxxx', crash: '........X.......' });
  s.drums([0, 4, 8, 12], { crash: 'X...............' });
  const tw = { g: 0.23, slap: 0.45, space: 0.4, pan: 0.1 };
  s.pick([0, 4], '62 62 62 62 65 65 65 65 69 69 69 69 68 68 68 68', twang, tw).pick([1, 5], '70 . 69 . 67 . 65 . 64 . 65 . 67 . 64 .', twang, tw);
  s.pick([2], '62 62 62 62 65 65 65 65 69 69 69 69 74 74 74 74', twang, tw).pick([3], '72 . 70 . 69 . 65 . 63 . . . 62 . . .', twang, tw);
  s.pick([6], '74 . 73 . 74 . 69 . 65 . 69 . 62 . . .', twang, tw).pick([7], '61 . . . 64 . . . 67 . . . 73 . . .', twang, tw);
  s.lead(8, '74 . . . . . 70 . 67 . . . . . . .').lead(9, '72/74 . . . . . 69 . 65 . . . . . . .').lead(10, '70 . . . 72 . 74 . 77 . . . 74 . . .');
  s.lead(11, '72 . . . 76 . . . 73 . . . . . . .').lead(12, '74 . 72 . 70 . 67 . 70 . . . 72 . . .', { pass: 1 }).lead(13, '69/74 . . . . . 77 . 76 . 74 . 72 . 69 .', { pass: 1 });
  s.lead(14, '70 . . . 74 . . . 72 . . . 76 . . .', { pass: 1 });
  return s;
}

/** "The Throne" — B harmonic-minor coronation; drums like a cathedral falling down. */
function boss4(): Score {
  const s = new Score('boss4', 124, 16);
  const R = 35;
  s.guitar(R, [0, 4], '0! . . . 0 0 0 0 0! . . . 0 0 0 0').guitar(R, [1, 5], '8! . . . 8 8 8 8 8! . . . 8 8 8 8');
  s.guitar(R, [2, 6], '5! . . . 5 5 5 5 5! . . . 5 5 5 5').guitar(R, [3], '7! . . . 7 7 7 7 7! . . . 11! . . .').guitar(R, [7], '7! . . . . . . . 11! . . . - - - -');
  s.guitar(R, [8, 12], '0 0 0 0 0! . 3! . 0 0 0 0 5! . 3! .').guitar(R, [9, 13], '8 8 8 8 8! . 7! . 8 8 8 8 10! . 8! .');
  s.guitar(R, [10], '3 3 3 3 3! . 2! . 3 3 3 3 5! . 3! .').guitar(R, [11], '7 7 7 7 7! . 8! . 7! . . . 11! . . .');
  s.guitar(R, [14], '5! . . . 8! . . . 7! . . . 11! . . .').guitar(R, [15], '0! . . . . . . . . . . . - - - -');
  const b = (n: number) => `${n} . ${n} . ${n} . ${n} . ${n} . ${n} . ${n} . ${n} .`;
  s.bassline(23, [0, 4, 8, 12], b(0), 'fuzz', { g: 0.54 }).bassline(23, [1, 5, 9, 13], b(8), 'fuzz', { g: 0.54 }).bassline(23, [2, 6], b(5), 'fuzz', { g: 0.54 });
  s.bassline(23, [3, 11], b(7), 'fuzz', { g: 0.54 }).bassline(23, [7], '7 . . . . . . . 11 . . . - - - -', 'fuzz', { g: 0.54 }).bassline(23, [10], b(3), 'fuzz', { g: 0.54 });
  s.bassline(23, [14], '5 . . . 8 . . . 7 . . . 11 . . .', 'fuzz', { g: 0.54 }).bassline(23, [15], '0 . . . . . . . . . . . - - - -', 'fuzz', { g: 0.54 });
  s.drums([0, 1, 2, 4, 5, 6], { kick: 'X...x.x.X...x.x.', snare: '........X.......', tomL: '..x...x.....x.xx', tomM: '...x.......x....', ride: 'x...x...x...x...' });
  s.drums([3, 7], { kick: 'X.......X.......', snare: '....x...x.x.xxxx', tomH: '..........x.....', tomM: '...........x....', tomL: '............xxxx' });
  s.drums([8, 9, 10, 12, 13], { kick: 'xxxxx.x.xxxxx.x.', snare: '....X.......X...', hat: 'x.x.x.x.x.x.x.x.' });
  s.drums([11, 14], { kick: 'X...X...X...X...', snare: 'x...x...x.x.xxxx', tomL: '........x.x.x.x.' });
  s.drums([15], { boom: 'X.......o.......', crash: 'X...............' }).drums([0, 4, 8, 12], { crash: 'X...............', boom: 'x...............' });
  s.pad(0, 4, [47, 54, 59, 62], { g: 0.22, cutoff: 1100 }).pad(4, 4, [47, 55, 59, 66], { g: 0.22, cutoff: 1100 });
  s.pad(8, 4, [50, 54, 59, 66], { g: 0.18, cutoff: 1200 }).pad(12, 4, [50, 55, 58, 64], { g: 0.2, cutoff: 1200 });
  s.lead(0, '66 . . . . . . . 67 . 66 . 62 . 64 .').lead(1, '59/67 . . . . . . . 66 . . . 64 . . .').lead(2, '64 . . . . . . . 67 . 66 . 64 . 62 .').lead(3, '61/66 . . . . . . . 70 . . . . . . .');
  s.lead(4, '66/71 . . . . . . . 73 . 71 . 70 . 71 .', { pass: 1 }).lead(5, '74 . . . . . . . 71 . . . 67 . . .', { pass: 1 }).lead(6, '67 . . . . . 71 . 76 . . . 74 . 73 .', { pass: 1 });
  s.lead(12, '71 . 70 . 71 . 74 . 73 . 71 . 70 . 67 .').lead(13, '67/74 . . . . . 73 . 71 . . . . . . .').lead(14, '76 . . . 74 . . . 73 . . . 70 . . .');
  return s;
}

/** "Throne II / Captain" — synth-metal, machine-gun sequencer against live drums. */
function boss5(): Score {
  const s = new Score('boss5', 146, 16);
  const R = 37;
  s.guitar(R, [0, 2, 4, 6], '0 0 0 0 - 0 0 0 3! . 0 0 5! . 3! .').guitar(R, [1, 5], '0 0 0 0 - 0 0 0 8! . 7! . 5! . 3! .');
  s.guitar(R, [3], '0 0 0 0 - 0 0 0 3! . . . 2! . . .').guitar(R, [7], '0! . - - 0! . - - 0! . - - 0 0 0 0');
  s.guitar(R, [8, 12], '8! . . . . . . . 8 8 8 8 8 8 8 8').guitar(R, [9, 13], '10! . . . . . . . 10 10 10 10 10 10 10 10');
  s.guitar(R, [10], '0! . . . . . . . 0 0 0 0 3! . . .').guitar(R, [11], '7! . . . . . . . 7 7 7 7 6! . . .');
  s.guitar(R, [14], '5! . . . 5! . . . 7! . . . 7! . . .').guitar(R, [15], '0! . . . . . . . - - - - - - - -');
  const q = (n: number) => `${n} ${n} ${n + 12} ${n} ${n} ${n + 12} ${n} ${n} ${n + 10} ${n} ${n} ${n + 12} ${n} ${n} ${n + 7} ${n}`;
  s.synthBassline(37, [0, 1, 2, 3, 4, 5, 6, 10], q(0), { open: 1, g: 0.3 }).synthBassline(33, [8, 12], q(0), { open: 1, g: 0.32 }).synthBassline(35, [9, 13], q(0), { open: 1, g: 0.32 });
  s.synthBassline(32, [11], q(0), { open: 1, g: 0.32 }).synthBassline(30, [14], q(0), { open: 1, g: 0.32 }).synthBassline(37, [15], '0 - - - - - - - 0 - - - 0 - 0 -', { g: 0.3 });
  const b = (n: number) => `${n} . ${n} . ${n} . ${n} . ${n} . ${n} . ${n} . ${n} .`;
  s.bassline(25, [0, 1, 2, 3, 4, 5, 6, 10], b(0), 'fuzz', { g: 0.44 }).bassline(25, [8, 12], b(8), 'fuzz', { g: 0.44 }).bassline(25, [9, 13], b(10), 'fuzz', { g: 0.44 });
  s.bassline(25, [11], b(7), 'fuzz', { g: 0.44 }).bassline(25, [14], '5 . 5 . 5 . 5 . 7 . 7 . 7 . 7 .', 'fuzz', { g: 0.44 }).bassline(25, [15], '0 . . . . . . . - - - - - - - -', 'fuzz', { g: 0.44 });
  s.drums([...range(0, 6)], { kick: 'xxxx.xxxX.xx..x.', snare: '....X.......X...', hat: 'x.x.x.x.x.x.x.x.', anvil: '..........o.....' });
  s.drums([8, 9, 10, 12, 13], { kick: 'X.x.X.x.X.x.X.x.', snare: '....X.......X...', ride: 'x...x...x...x...', ohat: '..o...o...o...o.' });
  s.drums([7], { kick: 'X...X...X...xxxx', snare: 'X...X...X...xxxx', clank: 'x...x...x.......' });
  s.drums([11, 14], { kick: 'X...X...X...X...', snare: 'x.x.x.x.xxxxxxxx', tomL: '........x...x.x.' });
  s.drums([15], { boom: 'X...............', tick: '........x...x.xx', crash: 'X...............' }).drums([0, 4, 8, 12], { crash: 'X...............' });
  s.pad(0, 4, [49, 56, 61, 64], { g: 0.16, cutoff: 1100 }).pad(8, 4, [49, 57, 61, 64], { g: 0.2, cutoff: 1400 }).pad(12, 3, [49, 57, 59, 66], { g: 0.2, cutoff: 1400 });
  s.lead(8, '73 . . . . . . . 71 . 73 . 76 . . .', { g: 0.2 }).lead(9, '71/75 . . . . . . . 73 . 71 . 66 . . .', { g: 0.2 }).lead(10, '68 . . . . . 71 . 73 . . . 71 . 68 .', { g: 0.2 }).lead(11, '63/68 . . . . . . . 67 . . . . . . .', { g: 0.2 });
  s.lead(12, '69/76 . . . . . 78 . 76 . 73 . 71 . 73 .', { g: 0.2, pass: 1 }).lead(13, '75 . . . . . 76 . 75 . 71 . 66 . . .', { g: 0.2, pass: 1 }).lead(14, '69 . . . 73 . . . 72 . . . 75 . . .', { g: 0.2 });
  s.hit(6, 0, swell(61), { g: 0.16 }).hit(13, 8, swell(64), { g: 0.16 }).hit(15, 8, swell(61, 1.4), { g: 0.16 });
  return s;
}

/** Ears ringing, dust settling. */
function bossDead(): Score {
  const s = new Score('boss_dead', 70, 8, 0, 1.2);
  const o = { inst: clean, g: 0.36, space: 0.6, slap: 0.4 };
  s.arp(0, [38, 50, 57, 62, 64], '0 . . . . . 3 . . . 4 . . . . .', o).arp(1, [38, 50, 57, 62, 64], '- - - - 2 . . . . . - - - - - -', o);
  s.arp(2, [34, 53, 58, 62, 65], '0 . . . . . 3 . . . 4 . . . . .', o).arp(4, [43, 50, 58, 62, 69], '0 . . . . . 3 . . . 4 . . . 2 .', o);
  s.arp(6, [38, 50, 57, 62, 64], '0 . . . . . 2 . 3 . . . . . . .', o);
  s.bassline(26, [0, 6], '0 . . . . . . . . . . . . . . .', 'sub', { g: 0.4 }).bassline(26, [2], '8 . . . . . . . . . . . . . . .', 'sub', { g: 0.4 }).bassline(26, [4], '5 . . . . . . . . . . . . . . .', 'sub', { g: 0.4 });
  s.drums([0, 4], { boom: 'x...............' }, 0.6);
  s.pad(0, 4, [50, 57, 62], { g: 0.16, cutoff: 600 }).pad(4, 3, [50, 58, 62], { g: 0.16, cutoff: 600 });
  s.hit(3, 0, feedback(69), { g: 0.06, space: 0.8 });
  return s;
}

/** "Coyote Food" — one slide guitar for the dead. */
function gameOver(): Score {
  const s = new Score('game_over', 66, 8, 0.1, 1.3);
  const roll = '0 . . . 2 . 3 . . . 4 . . . - -';
  s.arp(0, Dm, roll).arp(1, Dm, '0 . . . 2 . . . . . . . - - - -').arp(2, Gm, roll).arp(3, Dm, '0 . . . 3 . . . . . . . - - - -');
  s.arp(4, Bb, roll).arp(5, A7, roll).strum(6, Dm, 'd . . . . . . . . . . . . . . .').arp(7, Dm, '0 . . . . . . . - - - - - - - -', { g: 0.26 });
  s.lead(0, '- - - - - - - - 65/69 . . . . . . .', { g: 0.16 }).lead(1, '68 . 67 . 65 . . . 60/62 . . . . . . .', { g: 0.16 });
  s.lead(3, '- - - - 67/70 . . . 69 . 67 . 65 . . .', { g: 0.16 }).lead(5, '60/64 . . . . . . . 61 . . . . . . .', { g: 0.16 }).lead(6, '60/62 . . . . . . . . . . . - - - -', { g: 0.14 });
  s.bassline(26, [0, 3, 6], '0 . . . . . . . . . . . - - - -', 'round', { g: 0.34 }).bassline(26, [2], '5 . . . . . . . . . . . - - - -', 'round', { g: 0.34 });
  s.bassline(26, [4], '8 . . . . . . . . . . . - - - -', 'round', { g: 0.34 }).bassline(26, [5], '7 . . . . . . . . . . . - - - -', 'round', { g: 0.34 });
  s.drums([0, 2, 4, 6], { stomp: 'x...............', rim: '........-.......' }, 0.5);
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

const compiled = new Map<SynthMusicThemeId, CompiledTheme>();

export function getMusicTheme(id: SynthMusicThemeId): CompiledTheme {
  let theme = compiled.get(id);
  if (!theme) {
    theme = BUILDERS[id]().compile();
    compiled.set(id, theme);
  }
  return theme;
}

export const MUSIC_THEME_IDS = Object.keys(BUILDERS) as SynthMusicThemeId[];
