import { describe, expect, it } from 'vitest';
import { LOGICAL_HEIGHT, LOGICAL_WIDTH_4_3, type AssetManifest, type MusicMode } from '@/contracts';
import { createFallbackBundle } from '@/assets';
import {
  AudioEngine,
  MASTER_CEILING,
  SFX_RECIPES,
  buildMasterSafetyCurve,
  classifySound,
  resolveSfxRecipeId,
  resolveWeaponVoice,
  renderSfx,
} from '@/audio';
import { MOTIF_INSTRUMENTS, MUSIC_THEME_IDS, getMusicTheme } from '@/audio/analog-themes';
import { ANALOG_INSTRUMENTS, INSTRUMENT_BUS, playAnalogNote, type AnalogInstrument } from '@/audio/analog-voices';
import {
  MUSIC_LIMIT_CEILING,
  MUSIC_TONE_LOWPASS_HZ,
  SynthMusicSequencer,
  TAPE_WOW_HZ,
  buildMusicLimiterCurve,
} from '@/audio/synth-music';
import { existsSync } from 'node:fs';
import { peakOf } from '@/audio/dsp';
import { WEAPONS } from '@/data';
import type { MenuInputSnapshot } from '@/input';
import {
  DEFAULT_UI_DATA_PROVIDER,
  MenuSystem,
  SAVE_STORAGE_KEY,
  SaveManager,
  createDefaultSaveData,
  validateSaveData,
  type StorageLike,
} from '@/ui';

// ---------------------------------------------------------------------------
// Spectro-temporal fingerprinting: what a sound *is*, independent of loudness.
// ---------------------------------------------------------------------------

const SR = 22050;
const BANDS = [20, 90, 180, 350, 700, 1400, 2800, 5600, 11000];
const SLICES = [0, 0.03, 0.08, 0.18, 0.4, 0.8];

function bandPowers(x: Float32Array, from: number, to: number, sr: number): number[] {
  const N = 512;
  const e = new Array<number>(BANDS.length - 1).fill(1e-9);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  for (let off = Math.floor(from * sr); off < Math.min(x.length, Math.floor(to * sr)); off += N / 2) {
    for (let i = 0; i < N; i++) {
      re[i] = (x[off + i] ?? 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
      im[i] = 0;
    }
    for (let i = 1, j = 0; i < N; i++) {
      let b = N >> 1;
      for (; j & b; b >>= 1) j ^= b;
      j ^= b;
      if (i < j) [re[i], re[j]] = [re[j]!, re[i]!];
    }
    for (let len = 2; len <= N; len <<= 1) {
      for (let k = 0; k < len / 2; k++) {
        const c = Math.cos((-2 * Math.PI * k) / len);
        const s = Math.sin((-2 * Math.PI * k) / len);
        for (let a = k; a < N; a += len) {
          const b = a + len / 2;
          const tr = re[b]! * c - im[b]! * s;
          const ti = re[b]! * s + im[b]! * c;
          re[b] = re[a]! - tr;
          im[b] = im[a]! - ti;
          re[a]! += tr;
          im[a]! += ti;
        }
      }
    }
    for (let k = 1; k < N / 2; k++) {
      const hz = (k * sr) / N;
      const q = BANDS.findIndex((lo, i) => hz >= lo && hz < (BANDS[i + 1] ?? 0));
      if (q >= 0) e[q]! += re[k]! ** 2 + im[k]! ** 2;
    }
  }
  return e;
}

function fingerprint(x: Float32Array): number[] {
  const e = SLICES.slice(1).flatMap((to, i) => bandPowers(x, SLICES[i]!, to, SR));
  const total = e.reduce((a, b) => a + b, 0);
  return e.map((v) => Math.max(-45, 10 * Math.log10(v / total)));
}

/** RMS difference in dB across all time/frequency cells. The pre-4B synth scored 0.1-0.5 within a class. */
function distance(a: number[], b: number[]): number {
  return Math.sqrt(a.reduce((s, v, i) => s + (v - b[i]!) ** 2, 0) / a.length);
}

const recipeFor = (key: string): string | null => resolveSfxRecipeId(key, classifySound(key));
const weaponVoice = (id: string): string => {
  const w = WEAPONS[id]!;
  return recipeFor(resolveWeaponVoice(w.id, w.fireSound))!;
};
const prints = new Map<string, number[]>();
const printOf = (recipe: string): number[] => {
  let p = prints.get(recipe);
  if (!p) prints.set(recipe, (p = fingerprint(renderSfx(recipe, SR))));
  return p;
};

/** Fraction of energy between two frequencies over the whole cue. */
function share(recipe: string, lo: number, hi: number): number {
  const p = bandPowers(renderSfx(recipe, SR), 0, 2, SR);
  const total = p.reduce((a, b) => a + b, 0);
  return p.reduce((s, v, i) => (BANDS[i]! >= lo && BANDS[i + 1]! <= hi ? s + v : s), 0) / total;
}

/** Share of energy landing in the first 12 ms: gunpowder cracks are front-loaded, flames are not. */
function crack(recipe: string): number {
  const x = renderSfx(recipe, SR);
  let head = 0;
  let all = 0;
  for (let i = 0; i < x.length; i++) {
    all += x[i]! ** 2;
    if (i < SR * 0.012) head += x[i]! ** 2;
  }
  return head / all;
}

describe('wave4b: distinct weapon SFX recipes', () => {
  const weapons = Object.values(WEAPONS);
  const fireSounds = [...new Set(weapons.map((w) => w.fireSound))];

  it('gives every weapon fireSound its own recipe (no kind-level collapse)', () => {
    const ids = fireSounds.map((k) => {
      const id = recipeFor(k);
      expect(id, `no recipe for ${k}`).not.toBeNull();
      expect(SFX_RECIPES[id!], k).toBeDefined();
      return id!;
    });
    expect(new Set(ids).size).toBe(fireSounds.length);
  });

  it('renders finite, full-scale-safe, non-silent audio for every recipe', () => {
    for (const id of Object.keys(SFX_RECIPES)) {
      const x = renderSfx(id, 11025);
      expect(x.every(Number.isFinite), id).toBe(true);
      const peak = peakOf(x);
      expect(peak, id).toBeGreaterThan(0.05);
      expect(peak, id).toBeLessThanOrEqual(1);
    }
  });

  it('sounds audibly different between weapons in and across every ammo class', () => {
    const classes: Record<string, string[]> = {
      Bullet: ['revolver', 'smg', 'machinegun', 'assault_rifle', 'minigun', 'heavy_revolver', 'pop_gun', 'bouncer_smg', 'disc_gun'],
      Shell: ['shotgun', 'double_shotgun', 'sawed_off_shotgun', 'slugger', 'super_slugger', 'flak_cannon', 'flame_shotgun', 'eraser'],
      Bolt: ['crossbow', 'heavy_crossbow', 'super_crossbow', 'splinter_gun', 'seeker_shotgun', 'toxic_bow'],
      Explosive: ['grenade_launcher', 'bazooka', 'nuke_launcher', 'toxic_launcher', 'blood_launcher', 'sticky_launcher'],
      Energy: ['laser_pistol', 'laser_rifle', 'laser_minigun', 'laser_cannon', 'plasma_gun', 'plasma_cannon', 'lightning_pistol', 'lightning_rifle'],
      Melee: ['screwdriver', 'sledgehammer', 'shovel', 'energy_sword', 'energy_hammer', 'lightning_hammer'],
    };
    const all: { id: string; cls: string; p: number[] }[] = [];
    for (const [cls, ids] of Object.entries(classes)) {
      const known = ids.filter((id) => id in WEAPONS);
      expect(known.length, `${cls} sample size`).toBeGreaterThanOrEqual(5);
      for (const id of known) all.push({ id, cls, p: printOf(weaponVoice(id)) });
    }
    const dists: number[] = [];
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++) {
        const d = distance(all[i]!.p, all[j]!.p);
        dists.push(d);
        expect(d, `${all[i]!.id} vs ${all[j]!.id}`).toBeGreaterThan(3);
      }
    }
    dists.sort((a, b) => a - b);
    expect(dists[dists.length >> 1]!).toBeGreaterThan(8);
  });

  it('gives weapons that share one fireSound id in data their own voices', () => {
    for (const group of [
      ['smg', 'machinegun', 'assault_rifle'],
      ['laser_pistol', 'laser_rifle', 'laser_minigun'],
    ]) {
      const sounds = group.map((id) => WEAPONS[id]!.fireSound);
      expect(new Set(sounds).size).toBeLessThan(group.length);
      expect(new Set(group.map(weaponVoice)).size).toBe(group.length);
    }
  });

  it('honours the family physics: sub-boom shells, crack-free flames, gunpowder-free bolts', () => {
    const pistol = weaponVoice('revolver');
    const shotgun = weaponVoice('shotgun');
    const crossbow = weaponVoice('crossbow');
    const flame = weaponVoice('flamethrower');
    expect(share(shotgun, 20, 180)).toBeGreaterThan(share(pistol, 20, 180));
    expect(crack(flame)).toBeLessThan(crack(pistol) * 0.35);
    expect(distance(printOf(crossbow), printOf(pistol))).toBeGreaterThan(6);
    expect(distance(printOf(flame), printOf(pistol))).toBeGreaterThan(8);
  });

  it('micro-varies each shot without changing the gun', () => {
    for (const id of ['revolver', 'shotgun', 'crossbow', 'plasma_gun']) {
      const voice = weaponVoice(id);
      const a = renderSfx(voice, SR, 0);
      const b = renderSfx(voice, SR, 1);
      expect(a).not.toEqual(b);
      expect(distance(fingerprint(a), fingerprint(b)), id).toBeLessThan(4);
    }
  });
});

// ---------------------------------------------------------------------------
// Soundtrack
// ---------------------------------------------------------------------------

describe('wave4b: dark-analog soundtrack arrangements', () => {
  type Ev = ReturnType<typeof getMusicTheme>['events'][number][number];
  const sig = (e: Ev): string => `${e.inst}:${e.notes.join('.')}`;
  const sounding = (e: Ev, pass: 0 | 1): boolean => e.pass === undefined || e.pass === pass;

  it('compiles every theme into a spacious, human, two-section analog arrangement', () => {
    expect(MUSIC_THEME_IDS).toHaveLength(15);
    const signatures = new Set<string>();
    for (const id of MUSIC_THEME_IDS) {
      const t = getMusicTheme(id);
      expect(t.steps, id).toBe(t.bars * 16);
      expect(t.bars, id).toBeGreaterThanOrEqual(8);
      for (const e of t.events.flat()) {
        expect(ANALOG_INSTRUMENTS, id).toContain(e.inst);
        expect(e.notes.length, id).toBeGreaterThan(0);
        expect(e.notes.every(Number.isFinite), id).toBe(true);
        expect(e.dur, id).toBeGreaterThan(0);
        expect(e.gain, id).toBeGreaterThan(0);
        expect(e.gain, id).toBeLessThan(1.2);
      }
      // A/B form: the second half brings harmony or colours the first half never plays.
      const half = (from: number, to: number) => new Set(t.events.slice(from * 16, to * 16).flatMap((s) => s.map(sig)));
      const a = half(0, t.bars / 2);
      expect([...half(t.bars / 2, t.bars)].filter((k) => !a.has(k)).length, `${id} B section`).toBeGreaterThanOrEqual(2);
      // Space: the music actually breathes; the mood pieces mostly breathe.
      const empty = t.events.filter((s) => s.length === 0).length / t.steps;
      expect(empty, `${id} rests`).toBeGreaterThan(0.06);
      if (['campfire', 'caves', 'boss_dead', 'game_over'].includes(id)) expect(empty, `${id} space`).toBeGreaterThan(0.35);
      // Human pocket.
      const evs = t.events.flat();
      expect(new Set(evs.map((e) => e.offset.toFixed(5))).size, id).toBeGreaterThan(evs.length / 3);
      expect(Math.max(...evs.map((e) => Math.abs(e.offset)))).toBeLessThan(0.03);
      signatures.add(evs.map(sig).join('|'));
    }
    expect(signatures.size).toBe(15);
  });

  it('bans the 1995 fake-guitar band: no plucked strings, amp sims, rock leads, tom fills or busy melodies', () => {
    for (const banned of ['guitar', 'power', 'chug', 'strum', 'acoustic', 'lead', 'twang', 'feedback', 'scratch', 'tomH', 'tomM', 'tomL', 'crash']) {
      expect(ANALOG_INSTRUMENTS as readonly string[]).not.toContain(banned);
    }
    expect(existsSync('src/audio/music-instruments.ts')).toBe(false);
    expect(existsSync('src/audio/music-themes.ts')).toBe(false);
    // Motifs are a handful of notes per bar at most, and at least half of every pass has none at all.
    for (const id of MUSIC_THEME_IDS) {
      const t = getMusicTheme(id);
      for (const pass of [0, 1] as const) {
        const perBar = Array.from({ length: t.bars }, (_, bar) =>
          t.events
            .slice(bar * 16, bar * 16 + 16)
            .flat()
            .filter((e) => MOTIF_INSTRUMENTS.includes(e.inst) && sounding(e, pass)).length,
        );
        expect(Math.max(...perBar), `${id} pass ${pass}`).toBeLessThanOrEqual(4);
        expect(perBar.filter((n) => n === 0).length / t.bars, `${id} pass ${pass}`).toBeGreaterThanOrEqual(0.5);
      }
    }
  });

  it('hits the brief: biome tempos, a D minor 9 dusk title, mystical caves, and fuller, faster boss drive', () => {
    const bpm = Object.fromEntries(MUSIC_THEME_IDS.map((id) => [id, getMusicTheme(id).bpm]));
    expect(bpm).toMatchObject({ desert: 104, sewers: 90, scrapyard: 116, frozen: 98, labs: 108 });
    for (const id of ['boss1', 'boss2', 'boss3', 'boss4', 'boss5']) {
      expect(bpm[id], id).toBeGreaterThanOrEqual(128);
      expect(bpm[id], id).toBeLessThanOrEqual(138);
    }
    // Title / campfire: Dm9 pad + Rhodes on the downbeat over a low D sub, no drums in the first half.
    const camp = getMusicTheme('campfire');
    const first = camp.events[0]!;
    expect(first.find((e) => e.inst === 'pad')?.notes).toEqual([53, 57, 60, 64]);
    expect(first.find((e) => e.inst === 'rhodes')?.notes).toEqual([53, 57, 60, 64]);
    expect(first.find((e) => e.inst === 'sub')?.notes).toEqual([38]);
    expect(camp.events.slice(0, 8 * 16).flat().filter((e) => INSTRUMENT_BUS[e.inst] === 'drums')).toHaveLength(0);
    // Caves: nothing above A5, chimes drenched in delay over a sub drone.
    const caves = getMusicTheme('caves').events.flat();
    expect(Math.max(...caves.flatMap((e) => e.notes))).toBeLessThanOrEqual(81);
    const bells = caves.filter((e) => e.inst === 'bell');
    expect(bells.reduce((s, e) => s + e.dly, 0) / bells.length).toBeGreaterThanOrEqual(0.4);
    expect(caves.some((e) => e.inst === 'drone' && Math.min(...e.notes) <= 40)).toBe(true);
    // Bosses drive harder: far denser than the campfire, with chord hits and a snarling bass.
    const density = (id: 'campfire' | 'boss1' | 'boss5') => {
      const t = getMusicTheme(id);
      return (t.events.flat().length / t.steps) * ((t.bpm * 4) / 60);
    };
    expect(density('boss1')).toBeGreaterThan(density('campfire') * 4);
    expect(density('boss5')).toBeGreaterThan(density('campfire') * 4);
    for (const id of ['boss1', 'boss2', 'boss3', 'boss4', 'boss5'] as const) {
      const evs = getMusicTheme(id).events.flat();
      expect(evs.some((e) => e.inst === 'brass'), id).toBe(true);
      expect(Math.max(...evs.filter((e) => e.inst === 'bass').map((e) => e.tone)), id).toBeGreaterThan(0.55);
    }
  });
});

// ---------------------------------------------------------------------------
// Analog voices & tape master on a recording Web Audio mock
// ---------------------------------------------------------------------------

type RecEvent = [kind: string, value: number, time: number, tau?: number];
interface RecParam {
  value: number;
  events: RecEvent[];
  inputs: RecNode[];
}
interface RecNode {
  kind: string;
  type?: string;
  params: Record<string, RecParam>;
  outs: unknown[];
  inputs: RecNode[];
  started?: number;
  stopped?: number;
}

function recordingContext() {
  const nodes: RecNode[] = [];
  const mkParam = (): RecParam => {
    const p: RecParam & Record<string, unknown> = { value: 0, events: [], inputs: [] };
    p.setValueAtTime = (v: number, t: number) => (p.events.push(['set', v, t]), (p.value = v));
    p.linearRampToValueAtTime = (v: number, t: number) => p.events.push(['lin', v, t]);
    p.exponentialRampToValueAtTime = (v: number, t: number) => p.events.push(['exp', v, t]);
    p.setTargetAtTime = (v: number, t: number, tau: number) => p.events.push(['target', v, t, tau]);
    p.cancelScheduledValues = () => {};
    return p;
  };
  const mkNode = (kind: string, paramNames: string[]) => {
    const n: RecNode & Record<string, unknown> = { kind, params: {}, outs: [], inputs: [] };
    for (const name of paramNames) n[name] = n.params[name] = mkParam();
    n.connect = (dest: { inputs?: RecNode[] }) => {
      n.outs.push(dest);
      dest.inputs?.push(n);
      return dest;
    };
    n.disconnect = () => {};
    n.start = (t = 0) => (n.started = t);
    n.stop = (t = 0) => (n.stopped = t);
    nodes.push(n);
    return n;
  };
  const ctx = {
    state: 'running',
    currentTime: 0,
    sampleRate: 22050,
    destination: mkNode('destination', []),
    createBuffer(ch: number, len: number, sr: number) {
      const data = Array.from({ length: ch }, () => new Float32Array(len));
      return { length: len, sampleRate: sr, duration: len / sr, numberOfChannels: ch, getChannelData: (i: number) => data[i] };
    },
    createGain: () => mkNode('gain', ['gain']),
    createOscillator: () => mkNode('osc', ['frequency', 'detune']),
    createBiquadFilter: () => mkNode('biquad', ['frequency', 'Q', 'gain']),
    createBufferSource: () => mkNode('buffer', ['playbackRate']),
    createStereoPanner: () => mkNode('pan', ['pan']),
    createDelay: () => mkNode('delay', ['delayTime']),
    createConvolver: () => mkNode('convolver', []),
    createDynamicsCompressor: () => mkNode('compressor', ['threshold', 'knee', 'ratio', 'attack', 'release']),
    createWaveShaper: () => mkNode('shaper', []),
  };
  return { ctx: ctx as unknown as AudioContext, nodes };
}

describe('wave4b: native analog voices & tape master chain', () => {
  it('builds authentic analog voices: Moog 900->140 Hz pluck, detuned Juno stacks, sine Rhodes with tremolo, 808 sweep', () => {
    const { ctx, nodes } = recordingContext();
    const bus = ctx.createGain();
    const busses = { keys: bus, bass: bus, drums: bus, reverb: bus, delay: bus };
    const play = (inst: AnalogInstrument, notes: number[], tone = 0.2, dur = 0.3): RecNode[] => {
      const from = nodes.length;
      playAnalogNote(ctx, busses, { inst, notes, gain: 0.5, dur, pan: 0, rev: 0.2, dly: 0.1, tone }, 0);
      return nodes.slice(from);
    };

    const bass = play('bass', [38]);
    const lp = bass.find((n) => n.kind === 'biquad' && n.type === 'lowpass')!;
    expect(lp.params.frequency!.events[0]).toEqual(['set', 900, 0]);
    expect(lp.params.frequency!.events.find((e) => e[0] === 'target')![1]).toBeCloseTo(140, 6);
    expect(bass.filter((n) => n.kind === 'osc').map((n) => n.type).sort()).toEqual(['sawtooth', 'sine', 'square']);

    const pad = play('pad', [53, 57, 60, 64], 0.35, 4);
    const saws = pad.filter((n) => n.kind === 'osc');
    expect(saws).toHaveLength(8);
    expect(saws.every((n) => n.type === 'sawtooth')).toBe(true);
    const detunes = saws.map((n) => n.params.detune!.events[0]![1]);
    expect(detunes.filter((d) => d < -3)).toHaveLength(4);
    expect(detunes.filter((d) => d > 3)).toHaveLength(4);
    const pans = pad.filter((n) => n.kind === 'pan').map((n) => n.params.pan!.events[0]![1]);
    expect(Math.min(...pans)).toBeLessThan(-0.4);
    expect(Math.max(...pans)).toBeGreaterThan(0.4);
    expect(pad.some((n) => n.kind === 'gain' && n.params.gain!.events.some((e) => e[0] === 'target' && e[1] === 1 && e[3]! >= 0.3))).toBe(true);

    const rhodes = play('rhodes', [53, 57, 60]);
    const rhOsc = rhodes.filter((n) => n.kind === 'osc');
    expect(rhOsc.every((n) => n.type === 'sine')).toBe(true);
    const trem = rhodes.find((n) => n.kind === 'pan')!;
    const lfoHz = trem.params.pan!.inputs[0]!.inputs[0]!.params.frequency!.events[0]![1];
    expect(lfoHz).toBeGreaterThan(3.5);
    expect(lfoHz).toBeLessThan(5.5);

    const boom = play('boom', [36]);
    const sweep = boom.find((n) => n.kind === 'osc' && n.type === 'sine')!.params.frequency!.events;
    expect(sweep[0]![1]).toBeGreaterThan(100);
    expect(sweep.filter((e) => e[0] === 'exp').map((e) => e[1])).toContain(46);

    for (const inst of ANALOG_INSTRUMENTS) {
      const ns = play(inst, [48, 55, 60], 0.7, 0.5);
      expect(ns.some((n) => n.outs.includes(bus)), inst).toBe(true);
      const sources = ns.filter((n) => n.kind === 'osc' || n.kind === 'buffer');
      expect(sources.length, inst).toBeGreaterThan(0);
      for (const s of sources) {
        expect(s.started, inst).toBeDefined();
        expect(s.stopped!, inst).toBeGreaterThan(s.started!);
      }
    }
  });

  it('runs music through chorus, 0.25-0.45 Hz tape wow, a warm 3.4-4.8 kHz lowpass, ping-pong delay, hall, glue + soft limiter', () => {
    const { ctx, nodes } = recordingContext();
    const seq = new SynthMusicSequencer(ctx, ctx.destination as unknown as AudioNode, ctx.destination as unknown as AudioNode);
    seq.playMusic('mus/1', 0.2);
    expect(seq.getCurrentTheme()).toBe('desert');

    expect(MUSIC_TONE_LOWPASS_HZ).toBeGreaterThanOrEqual(3400);
    expect(MUSIC_TONE_LOWPASS_HZ).toBeLessThanOrEqual(4800);
    expect(nodes.some((n) => n.kind === 'biquad' && n.type === 'lowpass' && n.params.frequency!.events[0]![1] === MUSIC_TONE_LOWPASS_HZ)).toBe(true);

    expect(TAPE_WOW_HZ).toBeGreaterThanOrEqual(0.25);
    expect(TAPE_WOW_HZ).toBeLessThanOrEqual(0.45);
    const delays = nodes.filter((n) => n.kind === 'delay');
    const modulated = delays.filter((d) => d.params.delayTime!.inputs.length > 0);
    expect(modulated.length).toBeGreaterThanOrEqual(3); // L/R chorus + tape transport
    const lfoRates = modulated.flatMap((d) => d.params.delayTime!.inputs.map((g) => g.inputs[0]!.params.frequency!.events[0]![1]));
    expect(lfoRates).toContain(TAPE_WOW_HZ);

    // Ping-pong: both sides re-lock to a dotted 8th at 104 BPM.
    const dotted8th = (0.75 * 60) / 104;
    const pingPong = delays.filter((d) => d.params.delayTime!.events.some((e) => e[0] === 'target' && Math.abs(e[1] - dotted8th) < 1e-9));
    expect(pingPong).toHaveLength(2);
    for (const kind of ['convolver', 'compressor', 'shaper']) expect(nodes.some((n) => n.kind === kind), kind).toBe(true);

    // Notes were scheduled straight away, into the right busses.
    expect(nodes.filter((n) => n.kind === 'osc' && n.started !== undefined).length).toBeGreaterThan(5);

    const n = 2049;
    const curve = buildMusicLimiterCurve(n);
    for (let i = 0; i < n; i++) {
      const input = ((i * 2) / (n - 1) - 1) * 2;
      expect(Math.abs(curve[i]!)).toBeLessThanOrEqual(MUSIC_LIMIT_CEILING);
      if (Math.abs(input) <= 0.7) expect(curve[i]!).toBeCloseTo(input, 5);
      if (i > 0) expect(curve[i]!).toBeGreaterThanOrEqual(curve[i - 1]!);
    }
    expect(MUSIC_LIMIT_CEILING).toBeLessThanOrEqual(0.98);

    seq.dispose();
    expect(seq.isPlayingMusic()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Mastering + MUSIC MODE
// ---------------------------------------------------------------------------

/** Permissive Web Audio stand-in: every node accepts every call, every param records its target. */
function mockContext() {
  const param = () => ({
    value: 0,
    setValueAtTime(v: number) {
      this.value = v;
    },
    linearRampToValueAtTime() {},
    exponentialRampToValueAtTime() {},
    setTargetAtTime(v: number) {
      this.value = v;
    },
    cancelScheduledValues() {},
  });
  const params = ['gain', 'frequency', 'Q', 'detune', 'pan', 'delayTime', 'threshold', 'knee', 'ratio', 'attack', 'release', 'playbackRate'];
  const node = () => ({
    connect() {},
    disconnect() {},
    start() {},
    stop() {},
    ...Object.fromEntries(params.map((p) => [p, param()])),
  });
  return new Proxy({} as Record<string, unknown>, {
    get: (_, prop: string) => {
      if (prop === 'state') return 'running';
      if (prop === 'currentTime') return 0;
      if (prop === 'sampleRate') return 11025;
      if (prop === 'createBuffer')
        return (ch: number, len: number, sr: number) => {
          const data = Array.from({ length: ch }, () => new Float32Array(len));
          return { length: len, sampleRate: sr, duration: len / sr, numberOfChannels: ch, getChannelData: (i: number) => data[i] };
        };
      if (prop.startsWith('create')) return node;
      if (prop === 'destination') return node();
      return async () => {};
    },
  }) as unknown as AudioContext;
}

const fallbackManifest = { version: 1, sourceMode: 'fallback', sounds: {}, music: {}, ambience: {}, sprites: {} } as unknown as AssetManifest;

describe('wave4b: mastering safety', () => {
  it('never lets the master exceed its ceiling and leaves quiet material untouched', () => {
    const n = 2049;
    const curve = buildMasterSafetyCurve(n);
    for (let i = 0; i < n; i++) {
      const input = ((i * 2) / (n - 1) - 1) * 2;
      expect(Math.abs(curve[i]!)).toBeLessThanOrEqual(MASTER_CEILING);
      if (Math.abs(input) <= 0.7) expect(curve[i]!).toBeCloseTo(input, 5);
      if (i > 0) expect(curve[i]!).toBeGreaterThanOrEqual(curve[i - 1]!);
    }
  });

  it('does not drop every other shot of a 1-tick automatic weapon', () => {
    let now = 0;
    const engine = new AudioEngine({ context: mockContext(), manifest: fallbackManifest, timeProvider: () => now });
    const key = WEAPONS.minigun!.fireSound;
    let played = 0;
    for (let i = 0; i < 60; i++, now += 1000 / 30) if (engine.playSfx(key)) played++;
    expect(played).toBeGreaterThanOrEqual(57);
    engine.dispose();
  });
});

describe('wave4b: MUSIC MODE', () => {
  class MemoryStorage implements StorageLike {
    readonly store = new Map<string, string>();
    getItem(k: string) {
      return this.store.get(k) ?? null;
    }
    setItem(k: string, v: string) {
      this.store.set(k, v);
    }
    removeItem(k: string) {
      this.store.delete(k);
    }
  }

  it('defaults to AMBIENCE and persists each mode across reloads', () => {
    expect(createDefaultSaveData().audio.musicMode).toBe('ambience');
    const storage = new MemoryStorage();
    for (const mode of ['ambience', 'off', 'full'] as const) {
      new SaveManager(storage).updateAudio({ musicMode: mode });
      expect(new SaveManager(storage).getData().audio.musicMode).toBe(mode);
    }
  });

  it('migrates pre-4B saves and rejects garbage without touching other audio settings', () => {
    const old = createDefaultSaveData() as unknown as { audio: Record<string, unknown> };
    old.audio.musicVolume = 0.31;
    old.audio.sfxVolume = 0.42;
    delete old.audio.musicMode;
    const storage = new MemoryStorage();
    storage.setItem(SAVE_STORAGE_KEY, JSON.stringify(old));
    const migrated = new SaveManager(storage).getData().audio;
    expect(migrated).toMatchObject({ musicMode: 'ambience', musicVolume: 0.31, sfxVolume: 0.42 });
    for (const bad of ['loud', 7, null, {}, []]) {
      old.audio.musicMode = bad;
      expect(validateSaveData(old).audio.musicMode).toBe('ambience');
    }
  });

  it('adds one Options row at the end, leaving existing rows 0-11 in place', () => {
    const ctx = new Proxy({} as Record<string, unknown>, {
      get: (t, p: string) => t[p] ?? (p === 'measureText' ? () => ({ width: 10 }) : p === 'canvas' ? { width: 320, height: 240 } : () => undefined),
      set: (t, p: string, v) => ((t[p] = v), true),
    }) as unknown as CanvasRenderingContext2D;
    const menus = new MenuSystem(createFallbackBundle(), DEFAULT_UI_DATA_PROVIDER);
    const save = createDefaultSaveData();
    menus.render(ctx, {
      screen: 'options', save, simState: null, width: LOGICAL_WIDTH_4_3, height: LOGICAL_HEIGHT, timeSec: 0, returnScreenFromOptions: 'title',
    });
    const regions = menus.getHitRegions();
    const unlock = regions.find((r) => r.id === 'opt_unlock_all')!;
    const mode = regions.find((r) => r.id === 'opt_music_mode')!;
    expect(mode.y).toBeGreaterThanOrEqual(unlock.y + unlock.h);
    expect(mode.y + mode.h).toBeLessThan(LOGICAL_HEIGHT - 14); // clears the footer hint
    const next: Record<MusicMode, MusicMode> = { full: 'ambience', ambience: 'off', off: 'full' };
    for (const cur of Object.keys(next) as MusicMode[]) {
      save.audio.musicMode = cur;
      expect(mode.onActivate()).toEqual({ type: 'update_audio', partial: { musicMode: next[cur] } });
    }
    save.audio.musicMode = 'full';
    // Keyboard: UP wraps from the first row straight to MUSIC MODE, LEFT cycles backwards.
    const press = (p: Partial<MenuInputSnapshot>) =>
      menus.update({ pointer: { x: -1, y: -1 }, ...p } as unknown as MenuInputSnapshot, {
        screen: 'options', save, simState: null, width: LOGICAL_WIDTH_4_3, height: LOGICAL_HEIGHT, timeSec: 0, returnScreenFromOptions: 'title',
      });
    press({});
    press({ navUp: true });
    expect(press({ navLeft: true })).toContainEqual({ type: 'update_audio', partial: { musicMode: 'off' } });
  });

  it('gates the procedural sequencer: AMBIENCE default, FULL = both, AMBIENCE = bed only, OFF = neither', () => {
    const engine = new AudioEngine({ context: mockContext(), manifest: fallbackManifest });
    const seq = (engine as unknown as { synthSequencer: { isPlayingMusic(): boolean; isPlayingAmbience(): boolean } }).synthSequencer;
    const state = () => [seq.isPlayingMusic(), seq.isPlayingAmbience()];
    engine.playMusic('mus/1');
    engine.playAmbience('amb/1');
    expect(state()).toEqual([false, true]); // Built-In without custom tracks defaults to AMBIENCE
    engine.applySettings({ musicMode: 'full' });
    expect(state()).toEqual([true, true]);
    engine.applySettings({ musicMode: 'ambience' });
    expect(state()).toEqual([false, true]);
    engine.playMusic('mus/Boss1'); // biome changes while muted must not leak sound…
    expect(state()).toEqual([false, true]);
    engine.applySettings({ musicMode: 'off' });
    expect(state()).toEqual([false, false]);
    engine.applySettings({ musicMode: 'full' }); // …but the right track returns when re-enabled.
    expect(state()).toEqual([true, true]);
    expect(engine.getStats().currentMusic).toBe('mus/Boss1');
    engine.dispose();
  });
});
