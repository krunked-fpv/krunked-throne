import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MUSIC_MODE,
  LOGICAL_HEIGHT,
  LOGICAL_WIDTH_16_9,
  PORTAL_PULL_TICKS,
  type PlaytestTelemetry,
  type SimState,
} from '@/contracts';
import { buildKrunkedQaState, createReadOnlyQaBridge } from '@/app/qa-telemetry';
import { createRunState } from '@/sim/entities';
import type { HitRegion } from '@/ui/menus';

function makeTelemetry(state: SimState | null, screen: PlaytestTelemetry['screen'] = 'playing'): PlaytestTelemetry {
  return {
    fps: 120,
    targetFps: 0,
    simHz: 30,
    tick: state?.tick ?? 0,
    screen,
    phase: state?.phase ?? 'playing',
    areaCode: state?.areaCode ?? '1-1',
    biome: state?.biome ?? 'desert',
    loop: state?.loop ?? 0,
    mutant: state?.player.mutant ?? 'fish',
    hp: state?.player.hp ?? 8,
    maxHp: state?.player.maxHp ?? 8,
    rads: state?.player.rads ?? 0,
    level: state?.player.level ?? 1,
    kills: state?.stats.kills ?? 0,
    enemiesAlive: state ? state.enemies.filter((e) => !e.friendly && e.hp > 0).length : 0,
    projectilesActive: state?.projectiles.length ?? 0,
    pickupsCount: state?.pickups.length ?? 0,
    corpsesCount: state?.corpses.length ?? 0,
    casingsCount: state?.casings.length ?? 0,
    portalActive: state?.portal.active ?? false,
    portalX: state?.portal.x ?? 0,
    portalY: state?.portal.y ?? 0,
    playerX: state?.player.x ?? 0,
    playerY: state?.player.y ?? 0,
    bossId: state?.boss && !state.boss.defeated ? state.boss.bossId : null,
    bossHp: state?.boss?.hp ?? 0,
    bossMaxHp: state?.boss?.maxHp ?? 0,
    weapons: state
      ? [state.player.weapons[0].weaponId, state.player.weapons[1]?.weaponId ?? null]
      : ['revolver', null],
    activeSlot: state?.player.activeSlot ?? 0,
    ammo: state
      ? { ...state.player.ammo }
      : { melee: 0, bullet: 0, shell: 0, bolt: 0, explosive: 0, energy: 0 },
    mutations: state ? [...state.player.mutations] : [],
    ultra: state?.player.ultra ?? null,
    pendingMutations: state ? [...state.pendingMutations] : [],
    assetMode: 'fallback',
    loadedSpriteCount: 1221,
    loadedSoundCount: 177,
    canvasWidth: LOGICAL_WIDTH_16_9,
    canvasHeight: LOGICAL_HEIGHT,
    consoleErrors: [],
    inputMode: 'kbm',
    seed: state?.seed ?? 1337,
    godMode: state?.player.godMode ?? false,
    playtestDrawerOpen: false,
    touchOverlayVisible: false,
  };
}

describe('Read-only window.__KRUNKED_QA__ telemetry bridge', () => {
  it('exposes strictly read-only getState() with zero cheat or mutation methods', () => {
    const state = createRunState({ mutant: 'fish', seed: 4242 });
    const regions: HitRegion[] = [
      { id: 'play', x: 100, y: 120, w: 80, h: 20, onActivate: () => null },
    ];
    let screen: PlaytestTelemetry['screen'] = 'title';

    const bridge = createReadOnlyQaBridge(() => ({
      telemetry: makeTelemetry(state, screen),
      simState: state,
      lastRunSeed: 4242,
      musicMode: DEFAULT_MUSIC_MODE,
      widescreen: true,
      camera: {
        x: state.player.x,
        y: state.player.y,
        viewLeft: state.player.x - LOGICAL_WIDTH_16_9 / 2,
        viewTop: state.player.y - LOGICAL_HEIGHT / 2,
        logicalWidth: LOGICAL_WIDTH_16_9,
        logicalHeight: LOGICAL_HEIGHT,
      },
      hitRegions: regions,
    }));

    expect(Object.isFrozen(bridge)).toBe(true);
    const fnKeys = Object.keys(bridge).filter(
      (k) => typeof (bridge as unknown as Record<string, unknown>)[k] === 'function',
    );
    expect(fnKeys).toEqual(['getState']);

    // Title screen includes interactiveButtons
    const titleSnap = bridge.getState();
    expect(Object.isFrozen(titleSnap)).toBe(true);
    expect(Object.isFrozen(titleSnap.player)).toBe(true);
    expect(Object.isFrozen(titleSnap.enemies)).toBe(true);
    expect(titleSnap.screen).toBe('title');
    expect(titleSnap.godMode).toBe(false);
    expect(titleSnap.interactiveButtons.length).toBe(1);
    expect(titleSnap.interactiveButtons[0]?.id).toBe('play');
    expect(titleSnap.interactiveButtons[0]?.centerX).toBe(140);

    // Playing screen hides menu hit regions and exposes live gameplay entities
    screen = 'playing';
    const playSnap = bridge.getState();
    expect(playSnap.screen).toBe('playing');
    expect(playSnap.area).toBe('1-1');
    expect(playSnap.loop).toBe(0);
    expect(playSnap.seed).toBe(4242);
    expect(playSnap.mode).toBe('fallback');
    expect(playSnap.musicMode).toBe('ambience');
    expect(playSnap.interactiveButtons).toEqual([]);
    expect(playSnap.player.hp).toBe(state.player.hp);
    expect(playSnap.player.maxHp).toBe(state.player.maxHp);
    expect(playSnap.player.weapons[0]).toBe(state.player.weapons[0].weaponId);
    expect(playSnap.player.activeReady).toBe(true);
    expect(playSnap.enemies.length).toBeGreaterThan(0);
    expect(playSnap.chests.length).toBeGreaterThan(0);
    expect(playSnap.portal.phase).toBe('closed');

    // Legacy top-level read-only getters still match
    expect(bridge.screen).toBe('playing');
    expect(bridge.area).toBe('1-1');
    expect(bridge.seed).toBe(4242);
    expect(bridge.hp).toBe(state.player.hp);
    expect(bridge.enemiesAlive).toBe(playSnap.enemies.filter((e) => !e.friendly).length);
  });

  it('tracks portal phases (closed -> open -> pulling -> warping) and clearance rays', () => {
    const state = createRunState({ mutant: 'crystal', seed: 9001 });
    const snapshot = () =>
      buildKrunkedQaState({
        telemetry: makeTelemetry(state, 'playing'),
        simState: state,
        lastRunSeed: 9001,
        musicMode: 'ambience',
        widescreen: true,
        camera: {
          x: state.player.x,
          y: state.player.y,
          viewLeft: state.player.x - 213,
          viewTop: state.player.y - 120,
          logicalWidth: LOGICAL_WIDTH_16_9,
          logicalHeight: LOGICAL_HEIGHT,
        },
        hitRegions: [],
      });

    expect(snapshot().portal.phase).toBe('closed');
    // Player spawns on walkable floor so at least one clearance ray is > 0
    const clr = snapshot().player.clearance;
    expect(Math.max(clr.n, clr.e, clr.s, clr.w, clr.ne, clr.se, clr.sw, clr.nw)).toBeGreaterThan(0);

    state.portal.active = true;
    expect(snapshot().portal.phase).toBe('open');

    state.phase = 'portal_transition';
    state.portal.entered = true;
    state.portal.enterTicks = 10;
    state.portalTransitionTicks = 50;
    expect(snapshot().portal.phase).toBe('pulling');

    state.portal.enterTicks = PORTAL_PULL_TICKS;
    expect(snapshot().portal.phase).toBe('warping');
  });
});
