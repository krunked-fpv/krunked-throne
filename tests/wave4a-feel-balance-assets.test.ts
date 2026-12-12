import { describe, expect, it, vi } from 'vitest';
import {
  TILE_SIZE,
  TileType,
  type InputFrame,
  type RenderSettings,
  type TargetFps,
} from '@/contracts';
import { ENEMIES, WEAPONS } from '@/data';
import { createFallbackBundle } from '@/assets';
import { GameApp, computeRenderSlotTolerance } from '@/app/game-app';
import { CAMERA_FOLLOW_RATE, CameraController, GameRenderer, isSmoothMotionEnabled } from '@/render';
import { stepSimulation, warpToArea } from '@/sim/ai';
import { ENEMY_AGGRO_MEMORY_TICKS } from '@/sim/ai/enemies';
import { applyDamageToEnemy, spawnEnemyProjectile, spawnExplosion, spawnPickup } from '@/sim/combat';
import {
  PLAYER_GROUND_ACCEL,
  PLAYER_GROUND_FRICTION,
  PLAYER_STOP_SPEED_SQ,
  stepPlayerAndCombat,
} from '@/sim/combat/player';
import { createEnemyEntity, createRunState, getEnemyMemory } from '@/sim/entities';
import { SeededRng, setTile, worldToTile } from '@/sim/core';
import { givePlayerWeapon } from '@/sim/progression';
import { cycleTargetFps, formatTargetFpsLabel, validateSaveData } from '@/ui';

function makeInput(overrides: Partial<InputFrame> = {}): InputFrame {
  return {
    moveX: 0,
    moveY: 0,
    aimWorldX: 0,
    aimWorldY: 0,
    fireHeld: false,
    firePressed: false,
    activeHeld: false,
    activePressed: false,
    swapPressed: false,
    pickupPressed: false,
    pausePressed: false,
    ...overrides,
  };
}

function clearFloorBox(
  state: ReturnType<typeof createRunState>,
  halfW: number,
  halfH: number,
): void {
  const { tx, ty } = worldToTile(state.player.x, state.player.y, TILE_SIZE);
  for (let dy = -halfH; dy <= halfH; dy++) {
    for (let dx = -halfW; dx <= halfW; dx++) {
      setTile(state.map, tx + dx, ty + dy, TileType.Floor);
    }
  }
}

describe('Wave 4A — Grounded Movement Feel, 90 FPS/Uncapped Pacing, Balance & Built-In Raster Swap', () => {
  it('stops the player crisply within 3 release ticks (< 2.0 px slide) and snaps 180-degree reversals', () => {
    expect(PLAYER_GROUND_ACCEL).toBe(0.9);
    expect(PLAYER_GROUND_FRICTION).toBe(0.34);
    expect(PLAYER_STOP_SPEED_SQ).toBe(0.16);

    const state = createRunState({ mutant: 'fish', seed: 4101 });
    state.enemies = [];
    state.props = [];
    clearFloorBox(state, 10, 6);
    const rng = SeededRng.fromState(state.rngState);

    // Tick-1 start hits 90% of base speed (3.6 / 4.0)
    stepPlayerAndCombat(state, makeInput({ moveX: 1, aimWorldX: state.player.x + 60, aimWorldY: state.player.y }), rng);
    expect(state.player.vx).toBeCloseTo(3.6, 2);

    for (let t = 0; t < 4; t++) {
      stepPlayerAndCombat(state, makeInput({ moveX: 1, aimWorldX: state.player.x + 60, aimWorldY: state.player.y }), rng);
    }
    expect(state.player.vx).toBeCloseTo(4.0, 2);

    // Release WASD -> full stop by tick 3 with total coast < 2.0 px (down from 6 ticks / 4.64 px)
    const releaseX = state.player.x;
    let ticksToStop = 0;
    for (let t = 1; t <= 6; t++) {
      stepPlayerAndCombat(state, makeInput({ aimWorldX: state.player.x + 60, aimWorldY: state.player.y }), rng);
      if (state.player.vx === 0 && state.player.vy === 0) {
        ticksToStop = t;
        break;
      }
    }
    expect(ticksToStop).toBe(3);
    expect(state.player.x - releaseX).toBeLessThan(2.0);

    // Instant 180-degree reversal snaps to >= 80% opposite speed on tick 1
    for (let t = 0; t < 5; t++) {
      stepPlayerAndCombat(state, makeInput({ moveX: 1, aimWorldX: state.player.x + 60, aimWorldY: state.player.y }), rng);
    }
    stepPlayerAndCombat(state, makeInput({ moveX: -1, aimWorldX: state.player.x - 60, aimWorldY: state.player.y }), rng);
    expect(state.player.vx).toBeLessThanOrEqual(-3.18);
  });

  it('tracks tighter with CAMERA_FOLLOW_RATE = 0.58 and settles cleanly to exact target', () => {
    expect(CAMERA_FOLLOW_RATE).toBe(0.58);
    const cam = new CameraController();
    cam.snapTo(100, 100);
    cam.update(116, 100, 116, 100, 1 / 30, { screenShakeScale: 0, pixelSnap: false });
    expect(cam.x).toBeCloseTo(100 + 16 * 0.58, 3);

    // Settles tightly below 0.1 px error in 6 ticks (~200 ms) and snaps exact once < 0.02 px
    for (let i = 0; i < 12; i++) {
      cam.update(116, 100, 116, 100, 1 / 30, { screenShakeScale: 0, pixelSnap: false });
    }
    expect(cam.x).toBe(116);
  });

  it('emits renderer-side footstep dust on launch/stop without mutating SimState.particles', () => {
    const renderer = new GameRenderer(createFallbackBundle());
    const state = createRunState({ mutant: 'fish', seed: 4102 });
    state.enemies = [];
    state.props = [];
    clearFloorBox(state, 8, 6);
    const settings: RenderSettings = {
      widescreen: false,
      targetFps: 90,
      classic30Fps: false,
      smoothInterpolation: true,
      screenShakeScale: 0,
      crosshairStyle: 0,
      showFps: false,
      pixelSnap: false,
    };
    const beforeSimParticles = state.particles.length;
    stepSimulation(state, makeInput({ moveX: 1, aimWorldX: state.player.x + 50, aimWorldY: state.player.y }));
    renderer.updatePresentation(state, state.player.x + 50, state.player.y, 1 / 90, settings, 0.5);
    const internal = renderer as unknown as { footDust: unknown[] };
    expect(internal.footDust.length).toBeGreaterThan(0);
    expect(state.particles.length).toBe(beforeSimParticles);
  });

  it('paces 90 FPS accurately across 90/120/144/240 Hz monitors, passes through Uncapped (0), and honors SMOOTH MOTION', () => {
    expect(computeRenderSlotTolerance(0)).toBe(0);
    expect(computeRenderSlotTolerance(90)).toBeCloseTo(0.001, 5);

    const mockCanvas = {
      getContext: () => ({ imageSmoothingEnabled: false }),
      style: {},
    } as unknown as HTMLCanvasElement;
    const app = new GameApp(mockCanvas) as unknown as {
      renderAccumulator: number;
      hasRenderedFirstFrame: boolean;
      consumeRenderSlot(dt: number, targetFps: TargetFps, force?: boolean): boolean;
    };

    const measureRate = (monitorHz: number, targetFps: TargetFps, seconds = 2): number => {
      app.renderAccumulator = 0;
      app.hasRenderedFirstFrame = true;
      const totalVblanks = monitorHz * seconds;
      const dt = 1 / monitorHz;
      let rendered = 0;
      for (let i = 0; i < totalVblanks; i++) {
        if (app.consumeRenderSlot(dt, targetFps, false)) rendered += 1;
      }
      return rendered / seconds;
    };

    expect(measureRate(90, 90)).toBe(90);
    expect(measureRate(120, 90)).toBe(90);
    expect(measureRate(144, 90)).toBe(90);
    expect(measureRate(240, 90)).toBe(90);
    expect(measureRate(144, 0)).toBe(144);
    expect(measureRate(240, 0)).toBe(240);

    // Bidirectional cycle and labels
    expect(cycleTargetFps(90, -1)).toBe(60);
    expect(cycleTargetFps(30, -1)).toBe(0);
    expect(formatTargetFpsLabel(90)).toBe('FPS: @g90 CRISP');
    expect(formatTargetFpsLabel(0)).toBe('FPS: @bUNCAPPED');

    // Fresh validated defaults boot in 16:9 widescreen + UNCAPPED (0) + SMOOTH MOTION ON
    const base = validateSaveData({}).render;
    expect(base.widescreen).toBe(true);
    expect(base.targetFps).toBe(0);
    expect(base.smoothInterpolation).toBe(true);
    for (const cap of [60, 90, 120, 0] as const) {
      expect(isSmoothMotionEnabled({ ...base, targetFps: cap, classic30Fps: false, smoothInterpolation: true })).toBe(true);
      expect(isSmoothMotionEnabled({ ...base, targetFps: cap, classic30Fps: false, smoothInterpolation: false })).toBe(false);
    }
  });

  it('enforces bounded enemy aggro memory, re-peek delay, single-pass wall knockback retention, and Guardian LOS firing', () => {
    expect(ENEMY_AGGRO_MEMORY_TICKS).toBe(75);
    const state = createRunState({ mutant: 'fish', seed: 4103 });
    state.player.godMode = true;
    state.enemies = [];
    state.props = [];
    clearFloorBox(state, 10, 6);
    const { tx, ty } = worldToTile(state.player.x, state.player.y, TILE_SIZE);
    // Build a vertical dividing wall between player and enemies
    for (let dy = -6; dy <= 6; dy++) {
      setTile(state.map, tx + 3, ty + dy, TileType.Wall);
    }
    const rng = SeededRng.fromState(state.rngState);
    const bandit = createEnemyEntity(state, 'bandit', state.player.x + TILE_SIZE * 5, state.player.y, rng);
    const bMem = getEnemyMemory(state, bandit);
    bMem.alerted = true;
    bMem.aggroTicks = 40;
    bMem.lastSeenX = state.player.x;
    bMem.lastSeenY = state.player.y;
    bandit.attackCooldown = 0;

    // Knock bandit into adjacent wall while out of LOS: velocity decays once (0.72), never twice (0.5184)
    bandit.x = (tx + 4) * TILE_SIZE + bandit.radius + 0.5;
    bandit.vx = -2.0;
    stepSimulation(state, makeInput());
    expect(Math.abs(bandit.vx)).toBeGreaterThan(1.3);

    // Palace Guardian behind wall (> 88 px away) does not fire blind orbs
    state.enemies = [];
    state.projectiles = [];
    const guardian = createEnemyEntity(state, 'guardian', state.player.x + TILE_SIZE * 7, state.player.y, rng);
    const gMem = getEnemyMemory(state, guardian);
    gMem.alerted = true;
    gMem.aggroTicks = 60;
    guardian.aiState = 'idle';
    guardian.aiTimer = 80;
    guardian.attackCooldown = 0;
    stepSimulation(state, makeInput());
    expect(state.projectiles.filter((p) => p.team === 'enemy')).toHaveLength(0);

    // Re-opening wall after >= 15 ticks out of sight grants a re-peek cooldown beat before firing
    state.enemies = [];
    const peeker = createEnemyEntity(state, 'bandit', state.player.x + TILE_SIZE * 5, state.player.y, rng);
    const pMem = getEnemyMemory(state, peeker);
    pMem.alerted = true;
    pMem.aggroTicks = ENEMY_AGGRO_MEMORY_TICKS - 20;
    peeker.aiState = 'idle';
    peeker.attackCooldown = 0;
    for (let dy = -6; dy <= 6; dy++) {
      setTile(state.map, tx + 3, ty + dy, TileType.Floor);
    }
    stepSimulation(state, makeInput());
    expect(peeker.attackCooldown).toBeGreaterThanOrEqual(10);
    expect(peeker.aiState).not.toBe('tell');
  });

  it('applies targeted balance fixes across enemy stats, scaling rad canisters, melee-secondary ammo affinity, and weapon outliers', () => {
    expect(ENEMIES.wolf!.maxHp).toBe(15);
    expect(ENEMIES.freak!.radDrop).toBe(2);

    // Weapon outlier parity invariants
    expect(WEAPONS.golden_wrench!.reloadTicks).toBeLessThan(WEAPONS.wrench!.reloadTicks);
    expect(WEAPONS.golden_disc_gun!.damage).toBeGreaterThan(WEAPONS.disc_gun!.damage);
    expect(WEAPONS.assault_rifle!.reloadTicks).toBe(8);
    expect(WEAPONS.pop_rifle!.burstCount).toBe(4);
    expect(WEAPONS.bouncer_shotgun!.projectilesPerShot).toBe(7);
    expect(WEAPONS.sentry_gun!.reloadTicks).toBe(10);
    expect(WEAPONS.eraser!.projectilesPerShot * WEAPONS.eraser!.damage).toBe(48);
    expect(WEAPONS.auto_grenade_shotgun!.reloadTicks).toBe(19);
    expect(WEAPONS.hyper_rifle!.reloadTicks).toBe(10);
    expect(WEAPONS.super_flak_cannon!.reloadTicks).toBe(28);
    expect(WEAPONS.cursed_hyper_rifle!.reloadTicks).toBe(9);

    // Difficulty-scaled rad canisters grow richer in deeper areas
    const early = createRunState({ mutant: 'fish', seed: 4104 });
    const earlyCan = early.props.find((p) => p.kind === 'rad_canister');
    expect(earlyCan?.radsStored).toBe(12);
    const late = createRunState({ mutant: 'fish', seed: 4104 });
    late.difficulty = 11;
    warpToArea(late, '6-1', 0);
    const lateCan = late.props.find((p) => p.kind === 'rad_canister');
    expect(lateCan?.radsStored).toBeGreaterThan(earlyCan!.radsStored!);

    // Active melee slot biases ammo drops toward secondary carried ranged weapon
    const st = createRunState({ mutant: 'fish', seed: 4105 });
    givePlayerWeapon(st, 'wrench', 0, false);
    givePlayerWeapon(st, 'crossbow', 1, false);
    st.player.activeSlot = 0;
    st.player.ammo.bolt = 1;
    const rng = new SeededRng(4105);
    let boltDrops = 0;
    let totalAmmoDrops = 0;
    for (let i = 0; i < 200; i++) {
      st.pickups = [];
      const dummy = createEnemyEntity(st, 'bandit', st.player.x + 80, st.player.y, rng);
      applyDamageToEnemy(st, dummy, 99, 0, 0, rng);
      for (const pk of st.pickups) {
        if (pk.kind === 'ammo') {
          totalAmmoDrops += 1;
          if (pk.ammoType === 'bolt') boltDrops += 1;
        }
      }
    }
    expect(totalAmmoDrops).toBeGreaterThan(15);
    expect(boltDrops / totalAmmoDrops).toBeGreaterThan(0.55);
  });

  it('re-applies overlayBuiltinRasterAtlas() when switching live back to Built-In Art', async () => {
    const origFetch = globalThis.fetch;
    const origImage = globalThis.Image;
    try {
      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        json: async () => ({
          version: 1,
          textures: [{ pageIndex: 0, file: 'builtin-atlas-0.png', width: 64, height: 64 }],
          sprites: {
            sprBanditIdle: { w: 16, h: 16, ox: 8, oy: 8, f: [[0, 0, 0, 16, 16, 0, 0, 16, 16]] },
          },
        }),
      })) as unknown as typeof fetch;

      class FakeImage {
        crossOrigin = '';
        decoding = '';
        naturalWidth = 64;
        naturalHeight = 64;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_value: string) {
          queueMicrotask(() => this.onload?.());
        }
      }
      globalThis.Image = FakeImage as unknown as typeof Image;

      const mockCanvas = {
        getContext: () => ({ imageSmoothingEnabled: false }),
        style: {},
      } as unknown as HTMLCanvasElement;
      const app = new GameApp(mockCanvas) as unknown as {
        bundle: ReturnType<typeof createFallbackBundle>;
        renderer: { setBundle: ReturnType<typeof vi.fn> };
        hud: { setBundle: ReturnType<typeof vi.fn> };
        menus: { setBundle: ReturnType<typeof vi.fn> };
        audio: { setAssetSource: ReturnType<typeof vi.fn>; routeContext: ReturnType<typeof vi.fn> };
        switchToBuiltinAssets(): Promise<void>;
      };
      app.renderer = { setBundle: vi.fn() };
      app.hud = { setBundle: vi.fn() };
      app.menus = { setBundle: vi.fn() };
      app.audio = { setAssetSource: vi.fn(), routeContext: vi.fn() };

      await app.switchToBuiltinAssets();
      expect(app.bundle.origin).toBe('fallback');
      expect(app.bundle.manifest.textures.some((t) => t.groupName === 'builtin-raster')).toBe(true);
      const rasterPage = app.bundle.manifest.textures.find((t) => t.groupName === 'builtin-raster')!;
      expect(app.bundle.getSprite('sprBanditIdle')?.frames[0]?.textureId).toBe(rasterPage.id);
    } finally {
      globalThis.fetch = origFetch;
      globalThis.Image = origImage;
    }
  });

  it('gives Proto Statues 120 HP, ignores enemy projectile/explosion damage, and stops rad suction at 30', () => {
    const state = createRunState({ mutant: 'fish', seed: 4106 });
    warpToArea(state, '3-2', 0);
    const statue = state.props.find((p) => p.kind === 'proto_statue')!;
    expect(statue).toBeDefined();
    expect(statue.maxHp).toBe(120);
    expect(statue.hp).toBe(120);

    // Enemy projectile and enemy explosion must not damage or wake the dormant statue
    state.enemies = [];
    state.pickups = [];
    const rng = new SeededRng(4106);
    spawnEnemyProjectile(state, {
      x: statue.x - 16,
      y: statue.y,
      angle: 0,
      speed: 6,
      damage: 5,
    });
    spawnExplosion(state, statue.x, statue.y, 28, 12, 'enemy', rng);
    for (let t = 0; t < 4; t++) {
      stepSimulation(state, makeInput());
    }
    expect(statue.hp).toBe(120);

    // Keep distant dummy enemy alive so no exit portal vacuums rads
    createEnemyEntity(state, 'raven', statue.x + 260, statue.y + 260, rng);
    state.player.x = statue.x - 240;
    state.player.y = statue.y - 240;
    spawnPickup(state, 'big_rad', statue.x + 60, statue.y, { value: 10 }, rng);
    for (let t = 0; t < 5; t++) {
      stepSimulation(state, makeInput());
    }
    expect(statue.radsStored ?? 0).toBe(0);

    // Once activated, stop absorbing excess rads after reaching 30
    statue.hp = statue.maxHp - 1;
    state.pickups = [];
    for (let i = 0; i < 6; i++) {
      spawnPickup(state, 'big_rad', statue.x + 10, statue.y, { value: 10 }, rng);
    }
    stepSimulation(state, makeInput());
    expect(statue.radsStored).toBe(30);
    expect(state.pickups.filter((pk) => pk.kind === 'big_rad')).toHaveLength(3);
  });
});
