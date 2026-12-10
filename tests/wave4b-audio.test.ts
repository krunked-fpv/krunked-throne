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
import { MUSIC_THEME_IDS, getMusicTheme } from '@/audio/music-themes';
import { chug, power, strum } from '@/audio/music-instruments';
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

describe('wave4b: wasteland soundtrack arrangements', () => {
  it('compiles every theme into a human, multi-section arrangement', () => {
    expect(MUSIC_THEME_IDS).toHaveLength(15);
    const signatures = new Set<string>();
    for (const id of MUSIC_THEME_IDS) {
      const t = getMusicTheme(id);
      expect(t.steps, id).toBe(t.bars * 16);
      expect(t.bars, id).toBeGreaterThanOrEqual(8);
      const voices = (from: number, to: number) =>
        new Set(t.events.slice(from * 16, to * 16).flatMap((s) => s.map((e) => e.voice.key)));
      // A/B form: the second half introduces instruments the first half never plays.
      const a = voices(0, t.bars / 2);
      const b = [...voices(t.bars / 2, t.bars)].filter((k) => !a.has(k));
      expect(b.length, `${id} B section`).toBeGreaterThanOrEqual(3);
      // Rests: the band actually stops somewhere, and not every 16th is filled.
      const empty = t.events.filter((s) => s.length === 0).length;
      expect(empty / t.steps, `${id} rests`).toBeGreaterThan(0.06);
      // Human pocket.
      const evs = t.events.flat();
      expect(new Set(evs.map((e) => e.offset.toFixed(5))).size, id).toBeGreaterThan(evs.length / 3);
      expect(Math.max(...evs.map((e) => Math.abs(e.offset)))).toBeLessThan(0.03);
      signatures.add(t.voices.map((v) => v.key).join());
    }
    expect(signatures.size).toBe(15);
  });

  it('keeps caves mystical (nothing above A5) and bosses faster and fuller than the campfire', () => {
    const midi = (key: string): number => Number(/^(?:cl|bl):(\d+)$/.exec(key)?.[1] ?? 0);
    expect(Math.max(...getMusicTheme('caves').voices.map((v) => midi(v.key)))).toBeLessThanOrEqual(81);
    const density = (id: 'campfire' | 'boss1' | 'boss5') => {
      const t = getMusicTheme(id);
      return (t.events.flat().length / t.steps) * ((t.bpm * 4) / 60);
    };
    expect(density('boss1')).toBeGreaterThan(density('campfire') * 4);
    expect(density('boss5')).toBeGreaterThan(density('campfire') * 4);
  });

  it('voices guitars like an amp: cab roll-off above 4 kHz, palm mutes decay, double-tracks differ', () => {
    const chord = power(40);
    const x = chord.render();
    expect(x.every(Number.isFinite)).toBe(true);
    const p = bandPowers(x, 0.1, 1, chord.sr);
    const total = p.reduce((s, v) => s + v, 0);
    expect((p[6]! + p[7]!) / total).toBeLessThan(0.12); // > 2.8 kHz: no buzzer fizz
    expect((p[3]! + p[4]! + p[5]!) / total).toBeGreaterThan(0.2); // 350 Hz–2.8 kHz growl
    expect(power(40, 1).render()).not.toEqual(x);
    const mute = chug(40).render();
    const rms = (b: Float32Array, a: number, z: number) =>
      Math.sqrt(b.slice(a, z).reduce((s, v) => s + v * v, 0) / (z - a));
    expect(rms(mute, 6400, 8000)).toBeLessThan(rms(mute, 320, 1920) * 0.35);
    expect(strum([40, 47, 52, 56, 59, 64], 'D').render()).not.toEqual(strum([40, 47, 52, 56, 59, 64], 'U').render());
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

  it('defaults to FULL OST and persists each mode across reloads', () => {
    expect(createDefaultSaveData().audio.musicMode).toBe('full');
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
    expect(migrated).toMatchObject({ musicMode: 'full', musicVolume: 0.31, sfxVolume: 0.42 });
    for (const bad of ['loud', 7, null, {}, []]) {
      old.audio.musicMode = bad;
      expect(validateSaveData(old).audio.musicMode).toBe('full');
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

  it('gates the procedural sequencer: FULL = both, AMBIENCE = bed only, OFF = neither', () => {
    const engine = new AudioEngine({ context: mockContext(), manifest: fallbackManifest });
    const seq = (engine as unknown as { synthSequencer: { isPlayingMusic(): boolean; isPlayingAmbience(): boolean } }).synthSequencer;
    const state = () => [seq.isPlayingMusic(), seq.isPlayingAmbience()];
    engine.playMusic('mus/1');
    engine.playAmbience('amb/1');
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
