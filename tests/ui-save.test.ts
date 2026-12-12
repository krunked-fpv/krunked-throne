import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MUSIC_MODE,
  DEFAULT_MUSIC_VOLUME,
  DEFAULT_TARGET_FPS,
  DEFAULT_WIDESCREEN,
  LOGICAL_HEIGHT,
  LOGICAL_WIDTH_16_9,
  LOGICAL_WIDTH_4_3,
  SIM_DT,
  type KeyBindings,
  type TargetFps,
} from '@/contracts';
import { createFallbackBundle } from '@/assets';
import { AudioEngine, DEFAULT_AUDIO_SETTINGS } from '@/audio';
import {
  CAMERA_KICK_DECAY,
  CAMERA_MAX_LOOKAHEAD,
  CAMERA_MAX_SHAKE_PX,
  CameraController,
} from '@/render';
import { InputManager, clientToLogicalCanvas, type MenuInputSnapshot } from '@/input';
import {
  ALL_MUTANT_IDS,
  DEFAULT_UI_DATA_PROVIDER,
  LEGACY_DEFAULT_MUSIC_MODE,
  LEGACY_DEFAULT_MUSIC_VOLUME,
  LEGACY_DEFAULT_TARGET_FPS,
  LEGACY_DEFAULT_WIDESCREEN,
  LEGACY_SAVE_STORAGE_KEY,
  MenuSystem,
  PREVIOUS_DEFAULT_MUSIC_VOLUME,
  SAVE_STORAGE_KEY,
  SaveManager,
  createDefaultSaveData,
  cycleTargetFps,
  deduplicateKeybinds,
  formatTargetFpsLabel,
  resolveKeybindUpdate,
  validateSaveData,
  type StorageLike,
} from '@/ui';

class MockStorage implements StorageLike {
  readonly store = new Map<string, string>();
  getItem(key: string): string | null {
    return this.store.has(key) ? this.store.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
}

describe('ui-save: SaveManager Persistence & Corruption Recovery', () => {
  it('persists full save round-trip, tracks runs/bests, recovers corrupted JSON, and sanitizes invalid fields', () => {
    const def = createDefaultSaveData();
    expect(Object.keys(def.mutants)).toHaveLength(14);
    expect(def.unlockAll).toBe(false);
    expect(def.hardModeUnlocked).toBe(false);
    expect(def.hardModeEnabled).toBe(false);
    expect(def.protoChestWeaponId).toBeNull();
    expect(def.frogUnlocked).toBe(false);
    expect(def.skeletonUnlocked).toBe(false);
    for (const id of ALL_MUTANT_IDS) {
      expect(def.mutants[id].unlocked).toBe(id !== 'skeleton' && id !== 'frog');
      expect(def.mutants[id].bSkinUnlocked).toBe(false);
      expect(def.mutants[id].crownsUnlocked).toEqual(['none']);
    }

    const storage = new MockStorage();
    const sm1 = new SaveManager(storage);
    sm1.setSelectedMutant('melting');
    // B-skin starts locked until unlocked (or unlockAll === true)
    expect(sm1.isBSkinUnlocked('melting')).toBe(false);
    expect(sm1.toggleSelectedSkin('melting')).toBe('a');
    sm1.unlockBSkin('melting');
    expect(sm1.isBSkinUnlocked('melting')).toBe(true);
    sm1.setSelectedSkin('melting', 'b');
    sm1.setSelectedCrown('blood');
    sm1.setUseGoldenWeapon(true);
    sm1.setProtoChestWeapon('super_plasma_cannon');
    sm1.updateAudio({ masterVolume: 0.55, musicVolume: 0.25, muted: true });
    sm1.updateRender({
      widescreen: true,
      classic30Fps: true,
      screenShakeScale: 0.4,
      crosshairStyle: 5,
      showFps: true,
    });
    sm1.updateKeybinds({ up: 'KeyI', swap: 'KeyF' });
    sm1.updateControls({
      gamepadAimAssist: false,
      gamepadRumble: false,
      gamepadDeadzone: 0.24,
      touchMode: 'off',
    });
    sm1.recordRunStart('melting');
    sm1.recordRunEnd({
      mutant: 'melting',
      areaCode: '5-3',
      loop: 1,
      kills: 412,
      victory: true,
      bSkinUnlocked: true,
      crown: 'blood',
      goldenWeapon: 'golden_wrench',
    });

    expect(storage.getItem(SAVE_STORAGE_KEY)).toBeTruthy();

    // Reload from same storage
    const sm2 = new SaveManager(storage);
    expect(sm2.wasRecoveredFromCorruption()).toBe(false);
    const loaded = sm2.getData();
    expect(loaded.selectedMutant).toBe('melting');
    expect(sm2.getSelectedSkin('melting')).toBe('b');
    expect(sm2.isCrownUnlocked('melting', 'blood')).toBe(true);
    expect(sm2.isCrownUnlocked('fish', 'blood')).toBe(false);
    expect(sm2.getProtoChestWeapon()).toBe('super_plasma_cannon');
    expect(loaded.selectedCrown).toBe('blood');
    expect(loaded.useGoldenWeapon).toBe(true);
    expect(loaded.audio.masterVolume).toBe(0.55);
    expect(loaded.audio.musicVolume).toBe(0.25);
    expect(loaded.audio.muted).toBe(true);
    expect(loaded.render.widescreen).toBe(true);
    expect(loaded.render.crosshairStyle).toBe(5);
    expect(loaded.keybinds.up).toBe('KeyI');
    expect(loaded.keybinds.swap).toBe('KeyF');
    expect(loaded.controls).toEqual({
      gamepadAimAssist: false,
      gamepadRumble: false,
      gamepadDeadzone: 0.24,
      touchMode: 'off',
    });
    expect(loaded.totalRuns).toBe(1);
    expect(loaded.totalKills).toBe(412);
    expect(loaded.bestArea).toBe('5-3');
    expect(loaded.bestLoop).toBe(1);
    expect(loaded.mutants.melting.goldenWeapon).toBe('golden_wrench');

    // unlockAll helper overrides mutant/B-skin/crown/hardMode gates cleanly without mutating earned progress
    expect(sm2.isMutantUnlocked('frog')).toBe(false);
    expect(sm2.isMutantUnlocked('skeleton')).toBe(false);
    expect(sm2.isHardModeUnlocked()).toBe(false);
    sm2.setUnlockAll(true);
    expect(sm2.isMutantUnlocked('frog')).toBe(true);
    expect(sm2.isMutantUnlocked('skeleton')).toBe(true);
    expect(sm2.isBSkinUnlocked('fish')).toBe(true);
    expect(sm2.isCrownUnlocked('fish', 'blood')).toBe(true);
    expect(sm2.isHardModeUnlocked()).toBe(true);
    sm2.setUnlockAll(false);
    sm2.unlockFrog();
    sm2.unlockSkeleton();
    sm2.recordRunEnd({ mutant: 'fish', areaCode: '1-1', loop: 2, kills: 10 });
    expect(sm2.isMutantUnlocked('frog')).toBe(true);
    expect(sm2.isMutantUnlocked('skeleton')).toBe(true);
    expect(sm2.isHardModeUnlocked()).toBe(true);
    sm2.setHardModeEnabled(true);
    expect(sm2.isHardModeActive()).toBe(true);

    // Corrupted JSON recovery
    storage.setItem(SAVE_STORAGE_KEY, '{not_valid_json!!!');
    const smCorrupt = new SaveManager(storage);
    expect(smCorrupt.wasRecoveredFromCorruption()).toBe(true);
    expect(smCorrupt.getData().selectedMutant).toBe('fish');
    expect(Object.keys(smCorrupt.getData().mutants)).toHaveLength(14);

    // Schema sanitization
    const sanitized = validateSaveData({
      selectedMutant: 'bogus_mutant',
      selectedCrown: 'bogus_crown',
      audio: { masterVolume: 99, sfxVolume: -5, musicVolume: Number.NaN },
      render: { crosshairStyle: 999, screenShakeScale: -10 },
      controls: {
        gamepadAimAssist: 'yes',
        gamepadRumble: 123,
        gamepadDeadzone: 0.99,
        touchMode: 'always_on',
      },
      totalKills: -42,
      mutants: { fish: { unlocked: false, bestKills: 77, bestArea: '7-3', bestLoop: 2 } },
    });
    expect(sanitized.selectedMutant).toBe('fish');
    expect(sanitized.selectedCrown).toBe('none');
    expect(sanitized.audio.masterVolume).toBe(1);
    expect(sanitized.audio.sfxVolume).toBe(0);
    expect(sanitized.audio.musicVolume).toBe(def.audio.musicVolume);
    expect(sanitized.render.crosshairStyle).toBe(8);
    expect(sanitized.render.screenShakeScale).toBe(0);
    expect(sanitized.controls).toEqual({
      gamepadAimAssist: true,
      gamepadRumble: true,
      gamepadDeadzone: 0.35,
      touchMode: 'auto',
    });
    expect(sanitized.totalKills).toBe(0);
    expect(sanitized.mutants.fish.unlocked).toBe(true);
    expect(sanitized.mutants.fish.bestKills).toBe(77);

    // Default headless Node storage fallback
    const smNode = new SaveManager();
    smNode.setSelectedMutant('yv');
    expect(smNode.getData().selectedMutant).toBe('yv');
  });

  it('uses krunked_throne_save_v1 storage key and defaults to 16:9 widescreen & UNCAPPED (0) FPS', () => {
    expect(SAVE_STORAGE_KEY).toBe('krunked_throne_save_v1');
    expect(LEGACY_SAVE_STORAGE_KEY).toBe('nt_cleanroom_save_v1');
    expect(DEFAULT_WIDESCREEN).toBe(true);
    expect(DEFAULT_TARGET_FPS).toBe(0);

    const def = createDefaultSaveData();
    expect(def.renderDefaults16x9UncappedMigrated).toBe(true);
    expect(def.render.widescreen).toBe(true);
    expect(def.render.targetFps).toBe(0);
    expect(def.render.classic30Fps).toBe(false);
    expect(def.render.smoothInterpolation).toBe(true);

    const storage = new MockStorage();
    const sm = new SaveManager(storage);
    expect(sm.getData().render.widescreen).toBe(true);
    expect(sm.getData().render.targetFps).toBe(0);
    expect(sm.getData().render.classic30Fps).toBe(false);
    expect(sm.wasRecoveredFromCorruption()).toBe(false);
  });

  it('migrates legacy 4:3 + 120 FPS defaults once to 16:9 + UNCAPPED while preserving explicit user choices', () => {
    // 1. Pre-migration save sitting on untouched legacy defaults (4:3, 120 FPS) upgrades cleanly & persists flag
    const legacyDefaultStorage = new MockStorage();
    legacyDefaultStorage.setItem(
      SAVE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        musicVolumeDefaultMigrated: true,
        render: {
          widescreen: LEGACY_DEFAULT_WIDESCREEN,
          targetFps: LEGACY_DEFAULT_TARGET_FPS,
          classic30Fps: false,
          smoothInterpolation: true,
          screenShakeScale: 1,
          crosshairStyle: 0,
          showFps: false,
          pixelSnap: false,
        },
      }),
    );
    const smMigrated = new SaveManager(legacyDefaultStorage);
    expect(smMigrated.getData().render.widescreen).toBe(true);
    expect(smMigrated.getData().render.targetFps).toBe(0);
    expect(smMigrated.getData().render.classic30Fps).toBe(false);
    expect(smMigrated.getData().render.smoothInterpolation).toBe(true);
    expect(smMigrated.getData().renderDefaults16x9UncappedMigrated).toBe(true);

    const persisted = JSON.parse(legacyDefaultStorage.getItem(SAVE_STORAGE_KEY)!);
    expect(persisted.render.widescreen).toBe(true);
    expect(persisted.render.targetFps).toBe(0);
    expect(persisted.renderDefaults16x9UncappedMigrated).toBe(true);

    // 2. Post-migration explicit choices of 4:3 (widescreen: false) and 120 FPS are preserved across reloads
    smMigrated.updateRender({ widescreen: false, targetFps: 120 });
    const reloadedManual = new SaveManager(legacyDefaultStorage);
    expect(reloadedManual.getData().render.widescreen).toBe(false);
    expect(reloadedManual.getData().render.targetFps).toBe(120);

    // 3. Pre-migration explicit non-default FPS choices (30 / 60 / 90) are preserved untouched
    for (const explicitFps of [30, 60, 90] as const) {
      const storage = new MockStorage();
      storage.setItem(
        SAVE_STORAGE_KEY,
        JSON.stringify({
          version: 1,
          render: { widescreen: true, targetFps: explicitFps, classic30Fps: explicitFps === 30 },
        }),
      );
      const sm = new SaveManager(storage);
      expect(sm.getData().render.targetFps).toBe(explicitFps);
      expect(sm.getData().render.widescreen).toBe(true);
      expect(sm.getData().render.classic30Fps).toBe(explicitFps === 30);
    }
  });

  it('cycles and updates targetFps across 30/60/90/120/uncapped with synced classic30Fps and storage round-trip', () => {
    const storage = new MockStorage();
    const sm = new SaveManager(storage);

    expect(formatTargetFpsLabel(30)).toContain('30');
    expect(formatTargetFpsLabel(60)).toContain('60');
    expect(formatTargetFpsLabel(90)).toContain('90');
    expect(formatTargetFpsLabel(120)).toContain('120');
    expect(formatTargetFpsLabel(0)).toContain('UNCAPPED');

    // Full cycle starting from default 0 (UNCAPPED): 0 -> 30 -> 60 -> 90 -> 120 -> 0
    const expectedSequence: TargetFps[] = [30, 60, 90, 120, 0];
    let current = sm.getData().render.targetFps;
    expect(current).toBe(0);

    for (const expectedFps of expectedSequence) {
      current = cycleTargetFps(current);
      expect(current).toBe(expectedFps);

      const updated = sm.updateRender({ targetFps: current });
      expect(updated.targetFps).toBe(expectedFps);
      expect(updated.classic30Fps).toBe(expectedFps === 30);

      // Verify persisted JSON under krunked_throne_save_v1 and fresh SaveManager round-trip
      const raw = storage.getItem(SAVE_STORAGE_KEY);
      expect(raw).toBeTruthy();
      const reloaded = new SaveManager(storage);
      expect(reloaded.wasRecoveredFromCorruption()).toBe(false);
      expect(reloaded.getData().render.targetFps).toBe(expectedFps);
      expect(reloaded.getData().render.classic30Fps).toBe(expectedFps === 30);
    }

    // Legacy classic30Fps toggle still stays synced with targetFps (returns to default 0 UNCAPPED)
    sm.updateRender({ classic30Fps: true });
    expect(sm.getData().render.targetFps).toBe(30);
    expect(sm.getData().render.classic30Fps).toBe(true);

    sm.updateRender({ classic30Fps: false });
    expect(sm.getData().render.targetFps).toBe(0);
    expect(sm.getData().render.classic30Fps).toBe(false);

    // String 'uncapped' migrates to 0, and invalid targetFps values in untrusted payloads sanitize cleanly
    expect(validateSaveData({ render: { targetFps: 90 } }).render).toMatchObject({
      targetFps: 90,
      classic30Fps: false,
    });
    expect(validateSaveData({ render: { targetFps: 'uncapped' } }).render).toMatchObject({
      targetFps: 0,
      classic30Fps: false,
    });
    expect(validateSaveData({ render: { targetFps: 75 } }).render).toMatchObject({
      targetFps: 0,
      classic30Fps: false,
    });
    expect(
      validateSaveData({ render: { targetFps: 144, classic30Fps: true } }).render,
    ).toMatchObject({
      targetFps: 30,
      classic30Fps: true,
    });
  });

  it('migrates seamlessly from legacy nt_cleanroom_save_v1 key with classic30Fps: true -> targetFps: 30', () => {
    const storage = new MockStorage();
    storage.setItem(
      'nt_cleanroom_save_v1',
      JSON.stringify({
        version: 1,
        selectedMutant: 'robot',
        selectedCrown: 'haste',
        render: {
          widescreen: true,
          classic30Fps: true,
          screenShakeScale: 0.75,
          crosshairStyle: 3,
          showFps: true,
          pixelSnap: true,
        },
        totalRuns: 7,
        totalKills: 512,
        bestKills: 180,
        bestArea: '7-3',
        bestLoop: 1,
      }),
    );

    const sm = new SaveManager(storage);
    expect(sm.wasRecoveredFromCorruption()).toBe(false);
    const migrated = sm.getData();
    expect(migrated.selectedMutant).toBe('robot');
    expect(migrated.selectedCrown).toBe('haste');
    expect(migrated.render.widescreen).toBe(true);
    expect(migrated.render.targetFps).toBe(30);
    expect(migrated.render.classic30Fps).toBe(true);
    expect(migrated.bestArea).toBe('7-3');
    expect(migrated.bestLoop).toBe(1);
    expect(migrated.totalKills).toBe(512);

    // Subsequent saves write to krunked_throne_save_v1 and take precedence over legacy storage
    sm.updateRender({ targetFps: 60 });
    expect(storage.getItem(SAVE_STORAGE_KEY)).toBeTruthy();

    const reloaded = new SaveManager(storage);
    expect(reloaded.getData().render.targetFps).toBe(60);
    expect(reloaded.getData().render.classic30Fps).toBe(false);
    expect(reloaded.getData().selectedMutant).toBe('robot');

    // Legacy key with classic30Fps: false upgrades to canonical default targetFps: 0 (UNCAPPED) & widescreen: true
    const storageUncapped = new MockStorage();
    storageUncapped.setItem(
      LEGACY_SAVE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        render: { classic30Fps: false },
      }),
    );
    const smUncapped = new SaveManager(storageUncapped);
    expect(smUncapped.wasRecoveredFromCorruption()).toBe(false);
    expect(smUncapped.getData().render.targetFps).toBe(0);
    expect(smUncapped.getData().render.widescreen).toBe(true);
    expect(smUncapped.getData().render.classic30Fps).toBe(false);

    // Older 12-mutant save migrates cleanly to 14-mutant schema without losing earned progress
    const migratedV1 = validateSaveData({
      version: 1,
      selectedMutant: 'yv',
      mutants: {
        yv: {
          unlocked: true,
          bSkinUnlocked: true,
          crownsUnlocked: ['none', 'destiny'],
          bestKills: 300,
        },
      },
    });
    expect(Object.keys(migratedV1.mutants)).toHaveLength(14);
    expect(migratedV1.mutants.yv.bSkinUnlocked).toBe(true);
    expect(migratedV1.mutants.yv.crownsUnlocked).toEqual(['none', 'destiny']);
    expect(migratedV1.mutants.fish.bSkinUnlocked).toBe(false);
    expect(migratedV1.mutants.skeleton.unlocked).toBe(false);
    expect(migratedV1.mutants.frog.unlocked).toBe(false);
    expect(migratedV1.unlockAll).toBe(false);
    expect(migratedV1.hardModeUnlocked).toBe(false);
    expect(migratedV1.protoChestWeaponId).toBeNull();
  });

  it('swaps conflicting keybinds cleanly in SaveManager and deduplicates loaded saves', () => {
    const storage = new MockStorage();
    const sm = new SaveManager(storage);

    // Default: up=KeyW, down=KeyS -> rebinding up to KeyS must swap down to KeyW!
    const swapped = sm.rebindKey('up', 'KeyS');
    expect(swapped.up).toBe('KeyS');
    expect(swapped.down).toBe('KeyW');
    expect(new Set(Object.values(swapped)).size).toBe(8);

    // Rebinding swap to KeyE (currently pickup) swaps pickup to KeyQ
    const swapped2 = sm.updateKeybinds({ swap: 'KeyE' });
    expect(swapped2.swap).toBe('KeyE');
    expect(swapped2.pickup).toBe('KeyQ');
    expect(new Set(Object.values(swapped2)).size).toBe(8);

    // Pure helper handles simultaneous conflicting partial cleanly
    const resolved = resolveKeybindUpdate(swapped2, { left: 'KeyD' });
    expect(resolved.left).toBe('KeyD');
    expect(resolved.right).toBe('KeyA');
    expect(new Set(Object.values(resolved)).size).toBe(8);

    // Corrupted/hand-edited save with duplicate keys is deduplicated on validateSaveData
    const sanitized = validateSaveData({
      keybinds: { up: 'KeyS', down: 'KeyS', left: 'KeyS', right: 'KeyD' },
    });
    expect(new Set(Object.values(sanitized.keybinds)).size).toBe(8);
    expect(sanitized.keybinds.up).toBe('KeyS');
    expect(sanitized.keybinds.down).not.toBe('KeyS');
    expect(sanitized.keybinds.left).not.toBe('KeyS');

    // Direct deduplicateKeybinds guarantees uniqueness
    const dedup = deduplicateKeybinds({
      up: 'KeyX',
      down: 'KeyX',
      left: 'KeyX',
      right: 'KeyX',
      swap: 'KeyQ',
      pickup: 'KeyE',
      pause: 'Escape',
      activeAlt: 'Space',
    });
    expect(new Set(Object.values(dedup)).size).toBe(8);
  });

  it('defaults musicVolume to 0.35 (35%), migrates legacy 0.65 once, preserves explicit overrides, and steps 0%..100% cleanly', () => {
    expect(DEFAULT_MUSIC_VOLUME).toBe(0.35);
    expect(createDefaultSaveData().audio.musicVolume).toBe(0.35);
    expect(createDefaultSaveData().musicVolumeDefaultMigrated).toBe(true);
    expect(createDefaultSaveData().musicVolume35Migrated).toBe(true);
    expect(DEFAULT_AUDIO_SETTINGS.musicVolume).toBe(0.35);
    expect(new AudioEngine().settings.musicVolume).toBe(0.35);

    // Pre-migration save still on legacy 0.65 default migrates once to 0.35 and persists the flags
    const legacyDefaultStorage = new MockStorage();
    legacyDefaultStorage.setItem(
      SAVE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        audio: {
          masterVolume: 0.8,
          sfxVolume: 0.9,
          musicVolume: LEGACY_DEFAULT_MUSIC_VOLUME,
          ambienceVolume: 0.5,
          muted: false,
          musicMode: 'full',
        },
      }),
    );
    const smMigrated = new SaveManager(legacyDefaultStorage);
    expect(smMigrated.getData().audio.musicVolume).toBe(0.35);
    expect(smMigrated.getData().musicVolumeDefaultMigrated).toBe(true);
    const persisted = JSON.parse(legacyDefaultStorage.getItem(SAVE_STORAGE_KEY)!);
    expect(persisted.audio.musicVolume).toBe(0.35);
    expect(persisted.musicVolumeDefaultMigrated).toBe(true);
    expect(persisted.musicVolume35Migrated).toBe(true);

    // Explicitly choosing 0.65 (65%) AFTER migration is preserved across reloads
    smMigrated.updateAudio({ musicVolume: 0.65 });
    expect(new SaveManager(legacyDefaultStorage).getData().audio.musicVolume).toBe(0.65);

    // Pre-migration explicit overrides (muted 0, custom 0.25, full 1.0) are untouched
    for (const customVolume of [0, 0.25, 0.7, 1]) {
      const storage = new MockStorage();
      storage.setItem(
        SAVE_STORAGE_KEY,
        JSON.stringify({ version: 1, audio: { musicVolume: customVolume } }),
      );
      expect(new SaveManager(storage).getData().audio.musicVolume).toBe(customVolume);
    }

    // Legacy storage key at 0.65 also migrates to 0.35 on read without eagerly writing primary key
    const legacyKeyStorage = new MockStorage();
    legacyKeyStorage.setItem(
      LEGACY_SAVE_STORAGE_KEY,
      JSON.stringify({ version: 1, audio: { musicVolume: LEGACY_DEFAULT_MUSIC_VOLUME } }),
    );
    expect(new SaveManager(legacyKeyStorage).getData().audio.musicVolume).toBe(0.35);
    expect(legacyKeyStorage.getItem(SAVE_STORAGE_KEY)).toBeNull();

    // Options -> MUSIC VOL displays 35% at default and steps cleanly down to 0% and up to 100%
    const drawnTexts: string[] = [];
    const ctx = new Proxy({} as Record<string, unknown>, {
      get: (t, p: string) =>
        t[p] ??
        (p === 'fillText'
          ? (text: string) => drawnTexts.push(text)
          : p === 'measureText'
            ? () => ({ width: 10 })
            : p === 'canvas'
              ? { width: LOGICAL_WIDTH_4_3, height: LOGICAL_HEIGHT }
              : () => undefined),
      set: (t, p: string, v) => ((t[p] = v), true),
    }) as unknown as CanvasRenderingContext2D;
    const menus = new MenuSystem(createFallbackBundle(), DEFAULT_UI_DATA_PROVIDER);
    const save = createDefaultSaveData();
    const optCtx = {
      screen: 'options' as const,
      save,
      simState: null,
      width: LOGICAL_WIDTH_4_3,
      height: LOGICAL_HEIGHT,
      timeSec: 0,
      returnScreenFromOptions: 'title' as const,
    };
    menus.render(ctx, optCtx);
    expect(drawnTexts).toContain('35%');

    const press = (p: Partial<MenuInputSnapshot>) =>
      menus.update({ pointer: { x: -1, y: -1 }, ...p } as unknown as MenuInputSnapshot, optCtx);
    for (let i = 0; i < 8; i++) press({ navDown: true });
    expect(menus.getFocusedIndex()).toBe(8);

    const applyStep = (dir: 'left' | 'right') => {
      const actions = press(dir === 'left' ? { navLeft: true } : { navRight: true });
      const act = actions.find((a) => a.type === 'update_audio' && a.partial.musicVolume !== undefined);
      expect(act).toBeDefined();
      if (act && act.type === 'update_audio' && act.partial.musicVolume !== undefined) {
        save.audio.musicVolume = act.partial.musicVolume;
      }
      return save.audio.musicVolume;
    };

    for (const expected of [0.3, 0.25, 0.2, 0.15, 0.1, 0.05, 0, 0]) {
      expect(applyStep('left')).toBe(expected);
    }

    for (let step = 1; step <= 20; step++) {
      expect(applyStep('right')).toBe(Math.round(step * 5) / 100);
    }
    expect(save.audio.musicVolume).toBe(1);
    expect(applyStep('right')).toBe(1);
  });

  it('raises untouched 0.10 music saves to 0.35 exactly once, preserving 0% / custom volumes and the render migration', () => {
    expect(PREVIOUS_DEFAULT_MUSIC_VOLUME).toBe(0.1);

    // A save written by the previous build: 10% default, the 65% migration flag already set.
    const prevStorage = new MockStorage();
    prevStorage.setItem(
      SAVE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        musicVolumeDefaultMigrated: true,
        renderDefaults16x9UncappedMigrated: true,
        audio: { masterVolume: 0.8, sfxVolume: 0.9, musicVolume: 0.1, ambienceVolume: 0.5, muted: false, musicMode: 'ambience' },
        render: { widescreen: false, targetFps: 60, classic30Fps: false },
      }),
    );
    const sm = new SaveManager(prevStorage);
    expect(sm.getData().audio.musicVolume).toBe(0.35);
    expect(sm.getData().musicVolume35Migrated).toBe(true);
    // Everything else about the save is untouched: MUSIC MODE, other volumes, post-migration render picks.
    expect(sm.getData().audio).toMatchObject({ sfxVolume: 0.9, ambienceVolume: 0.5, musicMode: 'ambience' });
    expect(sm.getData().render.widescreen).toBe(false);
    expect(sm.getData().render.targetFps).toBe(60);
    const persisted = JSON.parse(prevStorage.getItem(SAVE_STORAGE_KEY)!);
    expect(persisted.audio.musicVolume).toBe(0.35);
    expect(persisted.musicVolume35Migrated).toBe(true);

    // Once migrated, deliberately choosing 10% again sticks across reloads.
    sm.updateAudio({ musicVolume: 0.1 });
    expect(new SaveManager(prevStorage).getData().audio.musicVolume).toBe(0.1);

    // 0% (muted) and every custom value are preserved, with or without the earlier flag.
    for (const custom of [0, 0.05, 0.15, 0.3, 0.65, 1]) {
      const storage = new MockStorage();
      storage.setItem(
        SAVE_STORAGE_KEY,
        JSON.stringify({ version: 1, musicVolumeDefaultMigrated: true, audio: { musicVolume: custom } }),
      );
      expect(new SaveManager(storage).getData().audio.musicVolume, `custom ${custom}`).toBe(custom);
    }
    expect(validateSaveData({ audio: { musicVolume: 0, muted: true } }).audio).toMatchObject({ musicVolume: 0, muted: true });

    // A very old save (no flags, on 10%) also lands on 35%, and the 16:9 / uncapped render migration
    // still runs alongside it.
    const ancient = validateSaveData({ version: 1, audio: { musicVolume: 0.1 }, render: { widescreen: false, targetFps: 120 } });
    expect(ancient.audio.musicVolume).toBe(0.35);
    expect(ancient.render.widescreen).toBe(true);
    expect(ancient.render.targetFps).toBe(0);

    // Saves already carrying the new flag are never touched again, and missing volumes fall back to 35%.
    expect(validateSaveData({ musicVolume35Migrated: true, audio: { musicVolume: 0.1 } }).audio.musicVolume).toBe(0.1);
    expect(validateSaveData({ audio: {} }).audio.musicVolume).toBe(0.35);
  });

  it('defaults Built-In musicMode to ambience, migrates untouched full saves once, and preserves off and post-migration full toggles', () => {
    expect(DEFAULT_MUSIC_MODE).toBe('ambience');
    expect(LEGACY_DEFAULT_MUSIC_MODE).toBe('full');
    expect(createDefaultSaveData().audio.musicMode).toBe('ambience');
    expect(createDefaultSaveData().builtinAmbienceDefaultMigrated).toBe(true);
    expect(DEFAULT_AUDIO_SETTINGS.musicMode).toBe('ambience');
    expect(new AudioEngine().settings.musicMode).toBe('ambience');

    // 1. Pre-migration save still on untouched legacy 'full' default upgrades once to 'ambience' and persists flag
    const legacyFullStorage = new MockStorage();
    legacyFullStorage.setItem(
      SAVE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        musicVolumeDefaultMigrated: true,
        musicVolume35Migrated: true,
        renderDefaults16x9UncappedMigrated: true,
        audio: {
          masterVolume: 0.8,
          sfxVolume: 0.9,
          musicVolume: 0.35,
          ambienceVolume: 0.5,
          muted: false,
          musicMode: 'full',
        },
      }),
    );
    const smMigrated = new SaveManager(legacyFullStorage);
    expect(smMigrated.getData().audio.musicMode).toBe('ambience');
    expect(smMigrated.getData().builtinAmbienceDefaultMigrated).toBe(true);
    expect(smMigrated.getData().musicModeExplicit).toBeUndefined();
    const persisted = JSON.parse(legacyFullStorage.getItem(SAVE_STORAGE_KEY)!);
    expect(persisted.audio.musicMode).toBe('ambience');
    expect(persisted.builtinAmbienceDefaultMigrated).toBe(true);

    // Untouched migrated profile can auto-enable 'full' when Steam pack or public/music/ tracks load
    smMigrated.setAutoMusicMode('full');
    expect(smMigrated.getData().audio.musicMode).toBe('full');
    smMigrated.setAutoMusicMode('ambience');
    expect(smMigrated.getData().audio.musicMode).toBe('ambience');

    // 2. Post-migration explicit user toggle back to 'full' persists across reloads and is never downgraded
    smMigrated.updateAudio({ musicMode: 'full' });
    expect(smMigrated.getData().musicModeExplicit).toBe(true);
    const reloadedFull = new SaveManager(legacyFullStorage);
    expect(reloadedFull.getData().audio.musicMode).toBe('full');
    expect(reloadedFull.getData().builtinAmbienceDefaultMigrated).toBe(true);
    expect(reloadedFull.getData().musicModeExplicit).toBe(true);
    // Auto-mode never overrides an explicit user choice
    reloadedFull.setAutoMusicMode('ambience');
    expect(reloadedFull.getData().audio.musicMode).toBe('full');

    // 3. Pre-migration explicit 'off' is preserved untouched (and never overridden by auto-mode)
    const offStorage = new MockStorage();
    offStorage.setItem(
      SAVE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        audio: { musicMode: 'off', sfxVolume: 0.77 },
      }),
    );
    const smOff = new SaveManager(offStorage);
    expect(smOff.getData().audio.musicMode).toBe('off');
    expect(smOff.getData().audio.sfxVolume).toBe(0.77);
    expect(smOff.getData().builtinAmbienceDefaultMigrated).toBe(true);
    expect(smOff.getData().musicModeExplicit).toBe(true);
    smOff.setAutoMusicMode('full');
    expect(smOff.getData().audio.musicMode).toBe('off');

    // 4. Pre-migration save carrying builtinAmbienceDefaultMigrated: true with 'full' keeps 'full'
    expect(
      validateSaveData({
        builtinAmbienceDefaultMigrated: true,
        audio: { musicMode: 'full' },
      }).audio.musicMode,
    ).toBe('full');

    // 5. Missing or garbage musicMode sanitizes cleanly to 'ambience'
    expect(validateSaveData({ audio: {} }).audio.musicMode).toBe('ambience');
    expect(validateSaveData({ audio: { musicMode: 'bogus' } }).audio.musicMode).toBe('ambience');
  });
});

describe('ui-save: CameraController Look-Ahead, Kick & Inverse Transform', () => {
  it('clamps look-ahead to <= 48px, decays kick by 0.72/tick, scales shake, and inverts transforms exactly', () => {
    const cam = new CameraController();
    cam.setViewport(LOGICAL_WIDTH_4_3, LOGICAL_HEIGHT);
    cam.snapTo(200, 150);

    const nearLead = CameraController.computeLookAhead(200, 150, 240, 150);
    expect(nearLead.x).toBeCloseTo(10, 5);
    expect(nearLead.y).toBeCloseTo(0, 5);

    const farCardinal = CameraController.computeLookAhead(200, 150, 1200, 150);
    expect(farCardinal.x).toBeCloseTo(CAMERA_MAX_LOOKAHEAD, 5);

    const farDiag = CameraController.computeLookAhead(200, 150, 900, -750);
    expect(Math.hypot(farDiag.x, farDiag.y)).toBeCloseTo(CAMERA_MAX_LOOKAHEAD, 4);

    // Recoil kick decay (* 0.72 per 30 Hz tick)
    cam.addShake(0, -1, 0, 10);
    expect(cam.kickX).toBeCloseTo(-10, 5);
    cam.update(200, 150, 200, 150, SIM_DT, { screenShakeScale: 1, pixelSnap: true });
    expect(cam.kickX).toBeCloseTo(-10 * CAMERA_KICK_DECAY, 4);

    // Trauma-squared shake & screenShakeScale=0 suppression
    cam.snapTo(200, 150);
    cam.addShake(0.8);
    cam.update(200, 150, 260, 180, SIM_DT, { screenShakeScale: 1, pixelSnap: false });
    const shakeMag = Math.hypot(cam.shakeOffsetX, cam.shakeOffsetY);
    expect(shakeMag).toBeGreaterThan(0);
    expect(shakeMag).toBeLessThanOrEqual(0.8 * 0.8 * CAMERA_MAX_SHAKE_PX * Math.SQRT2 + 0.01);

    cam.snapTo(200, 150);
    cam.addShake(0.9);
    cam.update(200, 150, 260, 180, SIM_DT, { screenShakeScale: 0, pixelSnap: true });
    expect(cam.shakeOffsetX).toBe(0);
    expect(cam.shakeOffsetY).toBe(0);

    // Exact inverse worldToScreen <-> screenToWorld across 4:3 and 16:9
    const modes: Array<[number, number, boolean]> = [
      [LOGICAL_WIDTH_4_3, LOGICAL_HEIGHT, true],
      [LOGICAL_WIDTH_16_9, LOGICAL_HEIGHT, true],
      [LOGICAL_WIDTH_16_9, LOGICAL_HEIGHT, false],
    ];
    for (const [vw, vh, snap] of modes) {
      cam.setViewport(vw, vh);
      cam.addShake(0.6, 0.6, 0.8, 7);
      cam.update(312.4, 245.7, 500, 100, SIM_DT, { screenShakeScale: 1, pixelSnap: snap });
      for (const pt of [
        { x: 0, y: 0 },
        { x: 200, y: 150 },
        { x: 357.5, y: 211.25 },
      ]) {
        const scr = cam.worldToScreen(pt.x, pt.y);
        const back = cam.screenToWorld(scr.x, scr.y);
        expect(back.x).toBeCloseTo(pt.x, 8);
        expect(back.y).toBeCloseTo(pt.y, 8);
      }
    }
  });
});

describe('ui-save: InputManager Keybinds, Coordinate Mapping & Latches', () => {
  it('respects custom keybinds, normalizes diagonals, maps client->world, and clears edge latches', () => {
    const customBinds: KeyBindings = {
      up: 'KeyI',
      down: 'KeyK',
      left: 'KeyJ',
      right: 'KeyL',
      swap: 'KeyF',
      pickup: 'KeyG',
      pause: 'KeyH',
      activeAlt: 'ShiftLeft',
    };

    const cam = new CameraController();
    cam.setViewport(LOGICAL_WIDTH_4_3, LOGICAL_HEIGHT);
    cam.snapTo(160, 120); // view origin = (0, 0)

    const input = new InputManager(customBinds);
    input.setLogicalSize(LOGICAL_WIDTH_4_3, LOGICAL_HEIGHT);

    const mapped = clientToLogicalCanvas(
      100 + 320,
      50 + 240,
      { left: 100, top: 50, width: 640, height: 480 },
      LOGICAL_WIDTH_4_3,
      LOGICAL_HEIGHT,
    );
    expect(mapped).toEqual({ x: 160, y: 120 });

    input.simulateMouseMoveClient(100 + 480, 50 + 120, { left: 100, top: 50, width: 640, height: 480 });
    input.simulateKeyDown('KeyI');
    input.simulateKeyDown('KeyL');
    input.simulateKeyDown('KeyF');
    input.simulateKeyDown('KeyG');
    input.simulateKeyDown('KeyH');
    input.simulateKeyDown('ShiftLeft');
    input.simulateKeyDown('Digit3');
    input.simulateKeyDown('KeyR');
    input.simulateMouseButton(0, true);

    // Tick 1: all edge latches fire
    const f1 = input.consumeSimInput(cam);
    expect(f1.moveX).toBeGreaterThan(0);
    expect(f1.moveY).toBeLessThan(0);
    expect(Math.hypot(f1.moveX, f1.moveY)).toBeCloseTo(1, 5);
    expect(f1.aimWorldX).toBe(240);
    expect(f1.aimWorldY).toBe(60);
    expect(f1.fireHeld).toBe(true);
    expect(f1.firePressed).toBe(true);
    expect(f1.activeHeld).toBe(true);
    expect(f1.activePressed).toBe(true);
    expect(f1.swapPressed).toBe(true);
    expect(f1.pickupPressed).toBe(true);
    expect(f1.pausePressed).toBe(true);
    expect(f1.selectIndex).toBe(2);
    expect(input.consumeRetryPressed()).toBe(true);
    expect(input.consumeRetryPressed()).toBe(false);

    // Tick 2: held flags stay true while edge latches clear
    const f2 = input.consumeSimInput(cam);
    expect(f2.fireHeld).toBe(true);
    expect(f2.activeHeld).toBe(true);
    expect(f2.firePressed).toBe(false);
    expect(f2.activePressed).toBe(false);
    expect(f2.swapPressed).toBe(false);
    expect(f2.pickupPressed).toBe(false);
    expect(f2.pausePressed).toBe(false);
    expect(f2.selectIndex).toBeUndefined();

    // Wheel triggers swap latch & key capture captures next key
    input.simulateMouseButton(0, false);
    input.simulateKeyUp('ShiftLeft');
    input.simulateKeyUp('KeyI');
    input.simulateKeyUp('KeyL');
    input.simulateWheel(120);
    const f3 = input.consumeSimInput(cam);
    expect(f3.swapPressed).toBe(true);
    expect(f3.fireHeld).toBe(false);

    input.beginKeyCapture();
    expect(input.isCapturingKey()).toBe(true);
    input.simulateKeyDown('KeyZ');
    expect(input.isCapturingKey()).toBe(false);
    const menuSnap = input.consumeMenuInput();
    expect(menuSnap.capturedKeyCode).toBe('KeyZ');
  });
});
