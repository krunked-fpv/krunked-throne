import {
  DEFAULT_AMBIENCE_VOLUME,
  DEFAULT_MUSIC_MODE,
  DEFAULT_MUSIC_VOLUME,
  DEFAULT_SFX_VOLUME,
  DEFAULT_TARGET_FPS,
  DEFAULT_WIDESCREEN,
  type AreaCode,
  type AudioSettings,
  type ControlSettings,
  type CrownId,
  type KeyBindings,
  type MusicMode,
  type MutantId,
  type MutantSaveProgress,
  type RenderSettings,
  type SaveData,
  type TargetFps,
  type TouchControlsMode,
} from '@/contracts';
import {
  DEFAULT_CONTROL_SETTINGS,
  DEFAULT_KEYBINDINGS,
  MAX_GAMEPAD_DEADZONE,
  MIN_GAMEPAD_DEADZONE,
} from '@/input';
import { ALL_AREA_CODES, ALL_CROWN_IDS, ALL_MUTANT_IDS } from './data-provider';

export const SAVE_STORAGE_KEY = 'krunked_throne_save_v1';
export const LEGACY_SAVE_STORAGE_KEY = 'nt_cleanroom_save_v1';
export const SAVE_SCHEMA_VERSION = 1;
export {
  DEFAULT_AMBIENCE_VOLUME,
  DEFAULT_MUSIC_MODE,
  DEFAULT_MUSIC_VOLUME,
  DEFAULT_SFX_VOLUME,
  DEFAULT_TARGET_FPS,
  DEFAULT_WIDESCREEN,
};
/** Original 65% music default (pre-Sprint 1). Untouched saves migrate straight to DEFAULT_MUSIC_VOLUME. */
export const LEGACY_DEFAULT_MUSIC_VOLUME = 0.65;
/** The 10% music default that shipped with the old soundtrack. Untouched saves migrate to 35%. */
export const PREVIOUS_DEFAULT_MUSIC_VOLUME = 0.1;
/** Previous Built-In musicMode default before atmospheric wasteland ambience became the out-of-the-box default. */
export const LEGACY_DEFAULT_MUSIC_MODE: MusicMode = 'full';
export const LEGACY_DEFAULT_WIDESCREEN = false;
export const LEGACY_DEFAULT_TARGET_FPS: TargetFps = 120;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

class InMemoryStorage implements StorageLike {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

const MUTANT_SET = new Set<string>(ALL_MUTANT_IDS);
const CROWN_SET = new Set<string>(ALL_CROWN_IDS);
const AREA_SET = new Set<string>(ALL_AREA_CODES);

const AREA_RANK: Record<AreaCode, number> = {
  '1-1': 1,
  '1-2': 2,
  '1-3': 3,
  '1-?': 3.5,
  '2-1': 4,
  '2-?': 4.5,
  '3-1': 5,
  '3-2': 6,
  '3-3': 7,
  '3-?': 7.5,
  '4-1': 8,
  '4-?': 8.5,
  '5-1': 9,
  '5-2': 10,
  '5-3': 11,
  '5-?': 11.5,
  '$$$': 10.5,
  '6-1': 12,
  '7-1': 13,
  '7-2': 14,
  '7-3': 15,
  '0-1': 16,
  vault: 8.2,
  'hq-1': 17,
  'hq-2': 18,
  'hq-3': 19,
};

function compareProgress(
  loopA: number,
  areaA: AreaCode,
  loopB: number,
  areaB: AreaCode,
): number {
  if (loopA !== loopB) return loopA - loopB;
  return (AREA_RANK[areaA] ?? 0) - (AREA_RANK[areaB] ?? 0);
}

function clamp01(val: unknown, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(0, Math.min(1, val));
}

function nonNegInt(val: unknown, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(0, Math.floor(val));
}

function boolVal(val: unknown, fallback: boolean): boolean {
  return typeof val === 'boolean' ? val : fallback;
}

function keyCodeVal(val: unknown, fallback: string): string {
  if (typeof val === 'string' && val.trim().length > 0 && val.length <= 32) {
    return val.trim();
  }
  return fallback;
}

const KEYBIND_FIELDS: readonly (keyof KeyBindings)[] = [
  'up',
  'down',
  'left',
  'right',
  'swap',
  'pickup',
  'pause',
  'activeAlt',
];

/**
 * Guarantees every action in KeyBindings maps to a distinct key code.
 * If an untrusted/loaded save binds two actions to the same key, reassigns the
 * duplicate to an unused default key so directional/action inputs never cancel out.
 */
export function deduplicateKeybinds(binds: KeyBindings): KeyBindings {
  const out: KeyBindings = { ...binds };
  const used = new Set<string>();
  const defaultPool = KEYBIND_FIELDS.map((f) => DEFAULT_KEYBINDINGS[f]);

  for (const field of KEYBIND_FIELDS) {
    const code = out[field];
    if (!used.has(code)) {
      used.add(code);
      continue;
    }
    const fallback =
      defaultPool.find((candidate) => !used.has(candidate)) ??
      `${DEFAULT_KEYBINDINGS[field]}_${field}`;
    out[field] = fallback;
    used.add(fallback);
  }
  return out;
}

/**
 * Applies partial KeyBindings updates with automatic conflict swapping:
 * rebinding an action to a key already bound to another action cleanly swaps
 * the two bindings so two actions never collide on the same key.
 */
export function resolveKeybindUpdate(
  current: KeyBindings,
  partial: Partial<KeyBindings>,
): KeyBindings {
  const next: KeyBindings = { ...current };
  for (const field of KEYBIND_FIELDS) {
    if (partial[field] === undefined) continue;
    const desired = keyCodeVal(partial[field], next[field]);
    const previous = next[field];
    if (desired === previous) continue;

    // Swap with any conflicting action that already owns `desired`
    for (const other of KEYBIND_FIELDS) {
      if (other !== field && next[other] === desired) {
        next[other] = previous;
        break;
      }
    }
    next[field] = desired;
  }
  return deduplicateKeybinds(next);
}

function isMutantId(v: unknown): v is MutantId {
  return typeof v === 'string' && MUTANT_SET.has(v);
}

function isCrownId(v: unknown): v is CrownId {
  return typeof v === 'string' && CROWN_SET.has(v);
}

function isAreaCode(v: unknown): v is AreaCode {
  return typeof v === 'string' && AREA_SET.has(v);
}

function isTargetFps(v: unknown): v is TargetFps {
  return v === 30 || v === 60 || v === 90 || v === 120 || v === 0;
}

function normalizeTargetFps(v: unknown): TargetFps | null {
  if (isTargetFps(v)) return v;
  if (typeof v === 'string' && v.trim().toLowerCase() === 'uncapped') return 0;
  return null;
}

export const MUSIC_MODES: readonly MusicMode[] = ['full', 'ambience', 'off'];

function isMusicMode(v: unknown): v is MusicMode {
  return (MUSIC_MODES as readonly unknown[]).includes(v);
}

function isTouchControlsMode(v: unknown): v is TouchControlsMode {
  return v === 'auto' || v === 'off';
}

function clampDeadzone(val: unknown, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  const clamped = Math.max(MIN_GAMEPAD_DEADZONE, Math.min(MAX_GAMEPAD_DEADZONE, val));
  return Math.round(clamped * 100) / 100;
}

export function createDefaultMutantProgress(id: MutantId): MutantSaveProgress {
  return {
    unlocked: id !== 'skeleton' && id !== 'frog',
    bSkinUnlocked: false,
    goldenWeapon: id === 'yv' ? 'golden_revolver' : null,
    crownsUnlocked: ['none'],
    bestArea: '1-1',
    bestLoop: 0,
    bestKills: 0,
    runs: 0,
  };
}

export function createDefaultSaveData(): SaveData {
  const mutants = {} as Record<MutantId, MutantSaveProgress>;
  for (const id of ALL_MUTANT_IDS) {
    mutants[id] = createDefaultMutantProgress(id);
  }

  return {
    version: SAVE_SCHEMA_VERSION,
    musicVolumeDefaultMigrated: true,
    musicVolume35Migrated: true,
    builtinAmbienceDefaultMigrated: true,
    renderDefaults16x9UncappedMigrated: true,
    selectedMutant: 'fish',
    selectedSkins: {},
    selectedCrown: 'none',
    useGoldenWeapon: false,
    unlockAll: false,
    hardModeUnlocked: false,
    hardModeEnabled: false,
    protoChestWeaponId: null,
    frogUnlocked: false,
    skeletonUnlocked: false,
    audio: {
      masterVolume: 0.8,
      sfxVolume: DEFAULT_SFX_VOLUME,
      musicVolume: DEFAULT_MUSIC_VOLUME,
      ambienceVolume: DEFAULT_AMBIENCE_VOLUME,
      muted: false,
      musicMode: DEFAULT_MUSIC_MODE,
    },
    render: {
      widescreen: DEFAULT_WIDESCREEN,
      targetFps: DEFAULT_TARGET_FPS,
      classic30Fps: false,
      smoothInterpolation: true,
      screenShakeScale: 1,
      crosshairStyle: 0,
      showFps: false,
      pixelSnap: false,
    },
    keybinds: { ...DEFAULT_KEYBINDINGS },
    controls: { ...DEFAULT_CONTROL_SETTINGS },
    mutants,
    totalRuns: 0,
    totalKills: 0,
    totalDeaths: 0,
    bestKills: 0,
    bestArea: '1-1',
    bestLoop: 0,
  };
}

/**
 * Validates and sanitizes an untrusted JSON object into a complete, schema-valid SaveData.
 * Safely migrates older v1 saves (12-mutant schema) to the full 14-mutant Wave 2 schema.
 */
export function validateSaveData(raw: unknown): SaveData {
  const def = createDefaultSaveData();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return def;
  }
  const obj = raw as Record<string, unknown>;

  const audioRaw = (obj.audio && typeof obj.audio === 'object' ? obj.audio : {}) as Record<
    string,
    unknown
  >;
  const renderRaw = (obj.render && typeof obj.render === 'object' ? obj.render : {}) as Record<
    string,
    unknown
  >;
  const kbRaw = (obj.keybinds && typeof obj.keybinds === 'object' ? obj.keybinds : {}) as Record<
    string,
    unknown
  >;
  const ctrlRaw = (
    obj.controls && typeof obj.controls === 'object' ? obj.controls : {}
  ) as Record<string, unknown>;
  const skinsRaw = (
    obj.selectedSkins && typeof obj.selectedSkins === 'object' ? obj.selectedSkins : {}
  ) as Record<string, unknown>;
  const mutantsRaw = (
    obj.mutants && typeof obj.mutants === 'object' ? obj.mutants : {}
  ) as Record<string, unknown>;

  const unlockAll = boolVal(obj.unlockAll, def.unlockAll);
  let frogUnlocked = boolVal(obj.frogUnlocked, def.frogUnlocked);
  let skeletonUnlocked = boolVal(obj.skeletonUnlocked, def.skeletonUnlocked);
  const hardModeUnlocked = boolVal(obj.hardModeUnlocked, def.hardModeUnlocked);
  const hardModeEnabled = boolVal(obj.hardModeEnabled, def.hardModeEnabled);
  const protoChestWeaponId =
    typeof obj.protoChestWeaponId === 'string' && obj.protoChestWeaponId.trim().length > 0
      ? obj.protoChestWeaponId.trim()
      : null;

  const selectedSkins: Partial<Record<MutantId, 'a' | 'b'>> = {};
  for (const id of ALL_MUTANT_IDS) {
    const s = skinsRaw[id];
    if (s === 'a' || s === 'b') {
      selectedSkins[id] = s;
    }
  }

  const mutants = {} as Record<MutantId, MutantSaveProgress>;
  for (const id of ALL_MUTANT_IDS) {
    const mDef = createDefaultMutantProgress(id);
    const mRaw = mutantsRaw[id];
    if (!mRaw || typeof mRaw !== 'object' || Array.isArray(mRaw)) {
      mutants[id] = {
        ...mDef,
        unlocked:
          id === 'frog'
            ? frogUnlocked
            : id === 'skeleton'
              ? skeletonUnlocked
              : mDef.unlocked,
      };
      continue;
    }
    const mr = mRaw as Record<string, unknown>;
    const rawCrowns = Array.isArray(mr.crownsUnlocked)
      ? mr.crownsUnlocked.filter(isCrownId)
      : mDef.crownsUnlocked;
    const crownSet = new Set<CrownId>(['none', ...rawCrowns]);

    const unlocked =
      id === 'frog'
        ? boolVal(mr.unlocked, false) || frogUnlocked
        : id === 'skeleton'
          ? boolVal(mr.unlocked, false) || skeletonUnlocked
          : true; // Core 12 mutants remain unlocked for full-roster play

    if (id === 'frog' && unlocked) frogUnlocked = true;
    if (id === 'skeleton' && unlocked) skeletonUnlocked = true;

    mutants[id] = {
      unlocked,
      bSkinUnlocked:
        id === 'skeleton' || id === 'frog'
          ? false
          : boolVal(mr.bSkinUnlocked, mDef.bSkinUnlocked),
      goldenWeapon:
        typeof mr.goldenWeapon === 'string' && mr.goldenWeapon.length > 0
          ? mr.goldenWeapon
          : mr.goldenWeapon === null
            ? null
            : mDef.goldenWeapon,
      crownsUnlocked: Array.from(crownSet),
      bestArea: isAreaCode(mr.bestArea) ? mr.bestArea : mDef.bestArea,
      bestLoop: nonNegInt(mr.bestLoop, mDef.bestLoop),
      bestKills: nonNegInt(mr.bestKills, mDef.bestKills),
      runs: nonNegInt(mr.runs, mDef.runs),
    };
  }

  const crosshairRaw =
    typeof renderRaw.crosshairStyle === 'number' && Number.isFinite(renderRaw.crosshairStyle)
      ? Math.max(0, Math.min(8, Math.floor(renderRaw.crosshairStyle)))
      : def.render.crosshairStyle;

  const renderDefaultsMigrated = obj.renderDefaults16x9UncappedMigrated === true;
  const parsedTargetFps = normalizeTargetFps(renderRaw.targetFps);
  const rawTargetFps: TargetFps =
    parsedTargetFps !== null
      ? parsedTargetFps
      : typeof renderRaw.classic30Fps === 'boolean'
        ? (renderRaw.classic30Fps ? 30 : def.render.targetFps)
        : def.render.targetFps;
  // One-time migration: pre-migration saves still sitting on the previous 120 FPS default move to UNCAPPED (0),
  // while explicit non-default caps (30 / 60 / 90) or 120 explicitly chosen post-migration are preserved.
  const targetFps: TargetFps =
    !renderDefaultsMigrated && parsedTargetFps === LEGACY_DEFAULT_TARGET_FPS
      ? def.render.targetFps
      : rawTargetFps;

  const rawWidescreen = boolVal(renderRaw.widescreen, def.render.widescreen);
  // One-time migration: pre-migration saves still sitting on the previous 4:3 (false) default move to 16:9 (true),
  // while manually re-selecting 4:3 post-migration is preserved across reloads.
  const widescreen =
    !renderDefaultsMigrated && renderRaw.widescreen === LEGACY_DEFAULT_WIDESCREEN
      ? def.render.widescreen
      : rawWidescreen;

  const smoothInterpolation =
    renderRaw.smoothInterpolation !== undefined
      ? boolVal(renderRaw.smoothInterpolation, def.render.smoothInterpolation !== false)
      : true;
  const pixelSnap =
    renderRaw.smoothInterpolation !== undefined
      ? boolVal(renderRaw.pixelSnap, !smoothInterpolation)
      : false;

  const musicVolumeDefaultMigrated = obj.musicVolumeDefaultMigrated === true;
  const musicVolume35Migrated = obj.musicVolume35Migrated === true;
  const rawMusicVolume = clamp01(audioRaw.musicVolume, def.audio.musicVolume);
  // One-time migrations: saves still sitting on an old untouched default (the original 65%, or the
  // 10% that shipped with the old soundtrack) move to today's 35% default. Explicit overrides,
  // including 0% muted and any value chosen after its migration ran, are preserved exactly.
  const onLegacyDefault =
    !musicVolumeDefaultMigrated && audioRaw.musicVolume === LEGACY_DEFAULT_MUSIC_VOLUME;
  const onPreviousDefault =
    !musicVolume35Migrated && audioRaw.musicVolume === PREVIOUS_DEFAULT_MUSIC_VOLUME;
  const musicVolume = onLegacyDefault || onPreviousDefault ? def.audio.musicVolume : rawMusicVolume;

  const builtinAmbienceDefaultMigrated = obj.builtinAmbienceDefaultMigrated === true;
  const validMusicMode: MusicMode | null = isMusicMode(audioRaw.musicMode)
    ? audioRaw.musicMode
    : null;
  const rawMusicMode: MusicMode = validMusicMode ?? def.audio.musicMode;
  // One-time migration: pre-migration saves sitting on the untouched 'full' default upgrade to
  // 'ambience' (wasteland ambience out of the box), while preserving explicit 'off' / 'ambience'
  // and any post-migration toggle back to 'full'.
  const onLegacyMusicModeDefault =
    !builtinAmbienceDefaultMigrated && validMusicMode === LEGACY_DEFAULT_MUSIC_MODE;
  const musicMode: MusicMode = onLegacyMusicModeDefault ? def.audio.musicMode : rawMusicMode;
  const musicModeExplicit =
    obj.musicModeExplicit === true ||
    (!builtinAmbienceDefaultMigrated &&
      validMusicMode !== null &&
      validMusicMode !== LEGACY_DEFAULT_MUSIC_MODE) ||
    (builtinAmbienceDefaultMigrated &&
      validMusicMode !== null &&
      validMusicMode !== DEFAULT_MUSIC_MODE);

  return {
    version: SAVE_SCHEMA_VERSION,
    musicVolumeDefaultMigrated: true,
    musicVolume35Migrated: true,
    builtinAmbienceDefaultMigrated: true,
    ...(musicModeExplicit ? { musicModeExplicit: true } : {}),
    renderDefaults16x9UncappedMigrated: true,
    selectedMutant: isMutantId(obj.selectedMutant) ? obj.selectedMutant : def.selectedMutant,
    selectedSkins,
    selectedCrown: isCrownId(obj.selectedCrown) ? obj.selectedCrown : def.selectedCrown,
    useGoldenWeapon: boolVal(obj.useGoldenWeapon, def.useGoldenWeapon),
    unlockAll,
    hardModeUnlocked,
    hardModeEnabled,
    protoChestWeaponId,
    frogUnlocked,
    skeletonUnlocked,
    audio: {
      masterVolume: clamp01(audioRaw.masterVolume, def.audio.masterVolume),
      sfxVolume: clamp01(audioRaw.sfxVolume, def.audio.sfxVolume),
      musicVolume,
      ambienceVolume: clamp01(audioRaw.ambienceVolume, def.audio.ambienceVolume),
      muted: boolVal(audioRaw.muted, def.audio.muted),
      musicMode,
    },
    render: {
      widescreen,
      targetFps,
      classic30Fps: targetFps === 30,
      smoothInterpolation,
      screenShakeScale: clamp01(renderRaw.screenShakeScale, def.render.screenShakeScale),
      crosshairStyle: crosshairRaw,
      showFps: boolVal(renderRaw.showFps, def.render.showFps),
      pixelSnap,
    },
    keybinds: deduplicateKeybinds({
      up: keyCodeVal(kbRaw.up, def.keybinds.up),
      down: keyCodeVal(kbRaw.down, def.keybinds.down),
      left: keyCodeVal(kbRaw.left, def.keybinds.left),
      right: keyCodeVal(kbRaw.right, def.keybinds.right),
      swap: keyCodeVal(kbRaw.swap, def.keybinds.swap),
      pickup: keyCodeVal(kbRaw.pickup, def.keybinds.pickup),
      pause: keyCodeVal(kbRaw.pause, def.keybinds.pause),
      activeAlt: keyCodeVal(kbRaw.activeAlt, def.keybinds.activeAlt),
    }),
    controls: {
      gamepadAimAssist: boolVal(ctrlRaw.gamepadAimAssist, def.controls.gamepadAimAssist),
      gamepadRumble: boolVal(ctrlRaw.gamepadRumble, def.controls.gamepadRumble),
      gamepadDeadzone: clampDeadzone(ctrlRaw.gamepadDeadzone, def.controls.gamepadDeadzone),
      touchMode: isTouchControlsMode(ctrlRaw.touchMode)
        ? ctrlRaw.touchMode
        : def.controls.touchMode,
    },
    mutants,
    totalRuns: nonNegInt(obj.totalRuns, def.totalRuns),
    totalKills: nonNegInt(obj.totalKills, def.totalKills),
    totalDeaths: nonNegInt(obj.totalDeaths, def.totalDeaths),
    bestKills: nonNegInt(obj.bestKills, def.bestKills),
    bestArea: isAreaCode(obj.bestArea) ? obj.bestArea : def.bestArea,
    bestLoop: nonNegInt(obj.bestLoop, def.bestLoop),
  };
}

export interface RunSummaryInput {
  mutant: MutantId;
  areaCode: AreaCode;
  loop: number;
  kills: number;
  victory?: boolean;
  bSkinUnlocked?: boolean;
  crown?: CrownId;
  goldenWeapon?: string | null;
}

function resolveDefaultStorage(): StorageLike {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      const ls = globalThis.localStorage;
      const probe = '__nt_storage_probe__';
      ls.setItem(probe, '1');
      ls.removeItem(probe);
      return ls;
    }
  } catch {
    // Fall back to safe in-memory store (Node or sandboxed browser)
  }
  return new InMemoryStorage();
}

/**
 * Manages Krunked Throne SaveData persistence in localStorage ('krunked_throne_save_v1',
 * with seamless read fallback from legacy 'nt_cleanroom_save_v1') with strict schema
 * validation, corrupted JSON recovery, progress tracking across all 12 mutants, and
 * safe in-memory fallback in Node.
 */
export class SaveManager {
  private readonly storage: StorageLike;
  private readonly key: string;
  private data: SaveData;
  private recoveredFromCorruption = false;

  constructor(storage?: StorageLike, key: string = SAVE_STORAGE_KEY) {
    this.storage = storage ?? resolveDefaultStorage();
    this.key = key;
    this.data = this.load();
  }

  wasRecoveredFromCorruption(): boolean {
    return this.recoveredFromCorruption;
  }

  load(): SaveData {
    this.recoveredFromCorruption = false;
    try {
      let raw = this.storage.getItem(this.key);
      const fromPrimaryKey = Boolean(raw);
      if (!raw && this.key === SAVE_STORAGE_KEY) {
        raw = this.storage.getItem(LEGACY_SAVE_STORAGE_KEY);
      }
      if (!raw) {
        this.data = createDefaultSaveData();
        return this.data;
      }
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.recoveredFromCorruption = true;
        this.data = createDefaultSaveData();
        this.save();
        return this.data;
      }
      const parsedObj = parsed as Record<string, unknown>;
      const parsedAudio =
        parsedObj.audio && typeof parsedObj.audio === 'object'
          ? (parsedObj.audio as Record<string, unknown>)
          : null;
      const parsedRender =
        parsedObj.render && typeof parsedObj.render === 'object'
          ? (parsedObj.render as Record<string, unknown>)
          : null;
      const shouldPersistMusicMigration =
        (parsedObj.musicVolumeDefaultMigrated !== true &&
          parsedAudio?.musicVolume === LEGACY_DEFAULT_MUSIC_VOLUME) ||
        (parsedObj.musicVolume35Migrated !== true &&
          parsedAudio?.musicVolume === PREVIOUS_DEFAULT_MUSIC_VOLUME) ||
        (parsedObj.builtinAmbienceDefaultMigrated !== true &&
          (parsedAudio?.musicMode === LEGACY_DEFAULT_MUSIC_MODE ||
            parsedAudio?.musicMode === undefined));
      const shouldPersistRenderMigration =
        parsedObj.renderDefaults16x9UncappedMigrated !== true &&
        (parsedRender?.widescreen === LEGACY_DEFAULT_WIDESCREEN ||
          parsedRender?.targetFps === LEGACY_DEFAULT_TARGET_FPS ||
          (parsedRender?.targetFps === undefined && parsedRender?.classic30Fps === false));
      const shouldPersistMigration =
        fromPrimaryKey && (shouldPersistMusicMigration || shouldPersistRenderMigration);
      this.data = validateSaveData(parsed);
      if (shouldPersistMigration) {
        this.save();
      }
      return this.data;
    } catch {
      this.recoveredFromCorruption = true;
      this.data = createDefaultSaveData();
      this.save();
      return this.data;
    }
  }

  save(): boolean {
    try {
      this.storage.setItem(this.key, JSON.stringify(this.data));
      return true;
    } catch {
      return false;
    }
  }

  getData(): SaveData {
    return this.data;
  }

  getSelectedSkin(mutant: MutantId = this.data.selectedMutant): 'a' | 'b' {
    if (!this.isBSkinUnlocked(mutant)) return 'a';
    return this.data.selectedSkins[mutant] ?? 'a';
  }

  setSelectedMutant(mutant: MutantId): void {
    this.data.selectedMutant = mutant;
    this.save();
  }

  setSelectedSkin(mutant: MutantId, skin: 'a' | 'b'): void {
    this.data.selectedSkins[mutant] = skin === 'b' && !this.isBSkinUnlocked(mutant) ? 'a' : skin;
    this.save();
  }

  toggleSelectedSkin(mutant: MutantId = this.data.selectedMutant): 'a' | 'b' {
    if (!this.isBSkinUnlocked(mutant)) {
      this.data.selectedSkins[mutant] = 'a';
      this.save();
      return 'a';
    }
    const next: 'a' | 'b' = this.getSelectedSkin(mutant) === 'a' ? 'b' : 'a';
    this.setSelectedSkin(mutant, next);
    return next;
  }

  isUnlockAll(): boolean {
    return this.data.unlockAll;
  }

  setUnlockAll(enabled: boolean): void {
    this.data.unlockAll = Boolean(enabled);
    this.save();
  }

  isMutantUnlocked(mutant: MutantId): boolean {
    if (this.data.unlockAll) return true;
    if (mutant === 'frog') return this.data.frogUnlocked || Boolean(this.data.mutants.frog?.unlocked);
    if (mutant === 'skeleton') {
      return this.data.skeletonUnlocked || Boolean(this.data.mutants.skeleton?.unlocked);
    }
    return Boolean(this.data.mutants[mutant]?.unlocked);
  }

  isBSkinUnlocked(mutant: MutantId): boolean {
    if (mutant === 'skeleton' || mutant === 'frog') return false;
    if (this.data.unlockAll) return true;
    return Boolean(this.data.mutants[mutant]?.bSkinUnlocked);
  }

  unlockBSkin(mutant: MutantId): void {
    if (mutant === 'skeleton' || mutant === 'frog') return;
    const mp = this.data.mutants[mutant];
    if (mp && !mp.bSkinUnlocked) {
      mp.bSkinUnlocked = true;
      this.save();
    }
  }

  isCrownUnlocked(mutant: MutantId, crown: CrownId): boolean {
    if (crown === 'none' || this.data.unlockAll) return true;
    return Boolean(this.data.mutants[mutant]?.crownsUnlocked.includes(crown));
  }

  getUnlockedCrowns(mutant: MutantId): readonly CrownId[] {
    if (this.data.unlockAll) return ALL_CROWN_IDS;
    return this.data.mutants[mutant]?.crownsUnlocked ?? ['none'];
  }

  unlockCrown(mutant: MutantId, crown: CrownId): void {
    const mp = this.data.mutants[mutant];
    if (mp && !mp.crownsUnlocked.includes(crown)) {
      mp.crownsUnlocked.push(crown);
      this.save();
    }
  }

  isHardModeUnlocked(): boolean {
    return this.data.unlockAll || this.data.hardModeUnlocked;
  }

  isHardModeActive(): boolean {
    return this.isHardModeUnlocked() && this.data.hardModeEnabled;
  }

  unlockHardMode(): void {
    if (!this.data.hardModeUnlocked) {
      this.data.hardModeUnlocked = true;
      this.save();
    }
  }

  setHardModeEnabled(enabled: boolean): void {
    this.data.hardModeEnabled = Boolean(enabled) && this.isHardModeUnlocked();
    this.save();
  }

  unlockFrog(): void {
    this.data.frogUnlocked = true;
    if (this.data.mutants.frog) {
      this.data.mutants.frog.unlocked = true;
    }
    this.save();
  }

  unlockSkeleton(): void {
    this.data.skeletonUnlocked = true;
    if (this.data.mutants.skeleton) {
      this.data.mutants.skeleton.unlocked = true;
    }
    this.save();
  }

  getProtoChestWeapon(): string | null {
    return this.data.protoChestWeaponId;
  }

  setProtoChestWeapon(weaponId: string | null): void {
    this.data.protoChestWeaponId = weaponId && weaponId.trim().length > 0 ? weaponId.trim() : null;
    this.save();
  }

  setSelectedCrown(crown: CrownId): void {
    this.data.selectedCrown = crown;
    this.save();
  }

  setUseGoldenWeapon(enabled: boolean): void {
    this.data.useGoldenWeapon = enabled;
    this.save();
  }

  updateAudio(partial: Partial<AudioSettings>): AudioSettings {
    const nextMusicMode = isMusicMode(partial.musicMode)
      ? partial.musicMode
      : this.data.audio.musicMode;
    if (isMusicMode(partial.musicMode)) {
      this.data.musicModeExplicit = true;
      this.data.builtinAmbienceDefaultMigrated = true;
    }
    this.data.audio = {
      masterVolume: clamp01(partial.masterVolume ?? this.data.audio.masterVolume, this.data.audio.masterVolume),
      sfxVolume: clamp01(partial.sfxVolume ?? this.data.audio.sfxVolume, this.data.audio.sfxVolume),
      musicVolume: clamp01(partial.musicVolume ?? this.data.audio.musicVolume, this.data.audio.musicVolume),
      ambienceVolume: clamp01(partial.ambienceVolume ?? this.data.audio.ambienceVolume, this.data.audio.ambienceVolume),
      muted: partial.muted !== undefined ? Boolean(partial.muted) : this.data.audio.muted,
      musicMode: nextMusicMode,
    };
    this.save();
    return this.data.audio;
  }

  /**
   * Adjusts runtime default musicMode for the active asset source (Built-In vs Steam / public/music/)
   * without marking an explicit user override or clobbering user preferences.
   */
  setAutoMusicMode(mode: MusicMode): AudioSettings {
    if (!this.data.musicModeExplicit && isMusicMode(mode)) {
      this.data.audio = {
        ...this.data.audio,
        musicMode: mode,
      };
    }
    return this.data.audio;
  }

  updateRender(partial: Partial<RenderSettings>): RenderSettings {
    const nextCrosshair =
      partial.crosshairStyle !== undefined
        ? Math.max(0, Math.min(8, Math.floor(partial.crosshairStyle)))
        : this.data.render.crosshairStyle;

    let nextTargetFps: TargetFps = this.data.render.targetFps;
    if (isTargetFps(partial.targetFps)) {
      nextTargetFps = partial.targetFps;
    } else if (partial.classic30Fps !== undefined) {
      nextTargetFps = partial.classic30Fps
        ? 30
        : this.data.render.targetFps === 30
          ? DEFAULT_TARGET_FPS
          : this.data.render.targetFps;
    }

    let nextSmooth = this.data.render.smoothInterpolation ?? !this.data.render.pixelSnap;
    let nextPixelSnap = this.data.render.pixelSnap;
    if (partial.smoothInterpolation !== undefined) {
      nextSmooth = Boolean(partial.smoothInterpolation);
      nextPixelSnap = partial.pixelSnap !== undefined ? Boolean(partial.pixelSnap) : !nextSmooth;
    } else if (partial.pixelSnap !== undefined) {
      nextPixelSnap = Boolean(partial.pixelSnap);
      nextSmooth = !nextPixelSnap;
    }

    this.data.render = {
      widescreen: partial.widescreen !== undefined ? Boolean(partial.widescreen) : this.data.render.widescreen,
      targetFps: nextTargetFps,
      classic30Fps: nextTargetFps === 30,
      smoothInterpolation: nextSmooth,
      screenShakeScale: clamp01(
        partial.screenShakeScale ?? this.data.render.screenShakeScale,
        this.data.render.screenShakeScale,
      ),
      crosshairStyle: nextCrosshair,
      showFps: partial.showFps !== undefined ? Boolean(partial.showFps) : this.data.render.showFps,
      pixelSnap: nextPixelSnap,
    };
    this.save();
    return this.data.render;
  }

  updateKeybinds(partial: Partial<KeyBindings>): KeyBindings {
    this.data.keybinds = resolveKeybindUpdate(this.data.keybinds, partial);
    this.save();
    return this.data.keybinds;
  }

  rebindKey(field: keyof KeyBindings, code: string): KeyBindings {
    return this.updateKeybinds({ [field]: code });
  }

  resetKeybinds(): KeyBindings {
    this.data.keybinds = { ...DEFAULT_KEYBINDINGS };
    this.save();
    return this.data.keybinds;
  }

  updateControls(partial: Partial<ControlSettings>): ControlSettings {
    this.data.controls = {
      gamepadAimAssist:
        partial.gamepadAimAssist !== undefined
          ? Boolean(partial.gamepadAimAssist)
          : this.data.controls.gamepadAimAssist,
      gamepadRumble:
        partial.gamepadRumble !== undefined
          ? Boolean(partial.gamepadRumble)
          : this.data.controls.gamepadRumble,
      gamepadDeadzone: clampDeadzone(
        partial.gamepadDeadzone ?? this.data.controls.gamepadDeadzone,
        this.data.controls.gamepadDeadzone,
      ),
      touchMode:
        partial.touchMode && isTouchControlsMode(partial.touchMode)
          ? partial.touchMode
          : this.data.controls.touchMode,
    };
    this.save();
    return this.data.controls;
  }

  recordRunStart(mutant: MutantId): void {
    this.data.totalRuns += 1;
    const mp = this.data.mutants[mutant];
    if (mp) {
      mp.runs += 1;
    }
    this.save();
  }

  recordRunEnd(summary: RunSummaryInput): void {
    const kills = Math.max(0, Math.floor(summary.kills));
    const loop = Math.max(0, Math.floor(summary.loop));
    this.data.totalKills += kills;
    if (!summary.victory) {
      this.data.totalDeaths += 1;
    }
    if (kills > this.data.bestKills) {
      this.data.bestKills = kills;
    }
    if (compareProgress(loop, summary.areaCode, this.data.bestLoop, this.data.bestArea) > 0) {
      this.data.bestLoop = loop;
      this.data.bestArea = summary.areaCode;
    }

    if (loop >= 2) {
      this.data.hardModeUnlocked = true;
    }

    const mp = this.data.mutants[summary.mutant];
    if (mp) {
      if (kills > mp.bestKills) mp.bestKills = kills;
      if (compareProgress(loop, summary.areaCode, mp.bestLoop, mp.bestArea) > 0) {
        mp.bestLoop = loop;
        mp.bestArea = summary.areaCode;
      }
      if (summary.bSkinUnlocked && summary.mutant !== 'skeleton' && summary.mutant !== 'frog') {
        mp.bSkinUnlocked = true;
      }
      if (summary.crown && !mp.crownsUnlocked.includes(summary.crown)) {
        mp.crownsUnlocked.push(summary.crown);
      }
      if (summary.goldenWeapon) {
        mp.goldenWeapon = summary.goldenWeapon;
      }
    }

    this.save();
  }

  resetAll(): SaveData {
    this.data = createDefaultSaveData();
    this.save();
    return this.data;
  }
}
