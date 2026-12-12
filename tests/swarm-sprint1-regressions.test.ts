import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AMBIENCE_VOLUME,
  DEFAULT_MUSIC_VOLUME,
  DEFAULT_SFX_VOLUME,
  LOGICAL_HEIGHT,
  LOGICAL_WIDTH_4_3,
  TILE_SIZE,
  TileType,
  type InputFrame,
  type SimState,
} from '@/contracts';
import { createFallbackBundle } from '@/assets';
import { AudioEngine, DEFAULT_AUDIO_SETTINGS } from '@/audio';
import {
  SeededRng,
  allocEntityId,
  getTile,
  hasLineOfSight,
  isWorldSolid,
  stepPickups,
  stepPortal,
} from '@/sim/core';
import {
  applyDamageToEnemy,
  damageProp,
  getPendingUnlocks,
  spawnPickup,
} from '@/sim/combat';
import {
  PORTAL_WARP_TICKS,
  applyMutationSelection,
  checkPortalTrigger,
  givePlayerWeapon,
  grantMutationById,
} from '@/sim/progression';
import {
  createEnemyEntity,
  createRunState,
  getAreaRuntime,
  getExtendedAreaRuntime,
  populateAreaEntities,
} from '@/sim/entities';
import { stepSimulation, warpToArea } from '@/sim/ai';
import {
  DEFAULT_UI_DATA_PROVIDER,
  MenuSystem,
  createDefaultSaveData,
} from '@/ui';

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

function createMockCanvasCtx(width = LOGICAL_WIDTH_4_3, height = LOGICAL_HEIGHT): CanvasRenderingContext2D {
  const noop = () => {};
  return new Proxy({} as Record<string, unknown>, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (prop === 'canvas') return { width, height };
      if (prop === 'measureText') return () => ({ width: 24 });
      return noop;
    },
    set(target, prop: string, val: unknown) {
      target[prop] = val;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

describe('Playtest Swarm Sprint 1 — P0/P1 & Backlog Regressions', () => {
  it('P0 [seeds 92011, 950302, 950401]: cursed_ammo expiry & portal car blasts route through canonical damage pipeline (Chicken Headless)', () => {
    // 1. Cursed ammo expiry at 1 HP triggers Chicken Headless instead of instant game_over
    const st1 = createRunState({ mutant: 'chicken', seed: 92011 });
    st1.enemies = [];
    st1.player.hp = 1;
    st1.player.iframes = 0;
    spawnPickup(st1, 'cursed_ammo', st1.player.x + 12, st1.player.y, {
      ammoType: 'bullet',
      value: 18,
      cursed: true,
      lifeTicks: 1,
      vx: 0,
      vy: 0,
    });
    stepPickups(st1);
    expect(st1.player.alive).toBe(true);
    expect(st1.phase).toBe('playing');
    expect(st1.player.headlessTicks).toBeGreaterThan(0);

    // 2. Full stepSimulation path (seed 950302)
    const st1b = createRunState({ mutant: 'chicken', seed: 950302 });
    st1b.enemies = [];
    st1b.player.hp = 1;
    st1b.player.iframes = 0;
    spawnPickup(st1b, 'cursed_ammo', st1b.player.x + 20, st1b.player.y, {
      ammoType: 'bullet',
      value: 18,
      cursed: true,
      lifeTicks: 1,
      vx: 0,
      vy: 0,
    });
    stepSimulation(st1b, makeInput({ aimWorldX: st1b.player.x + 40, aimWorldY: st1b.player.y }));
    expect(st1b.player.alive).toBe(true);
    expect(st1b.phase).toBe('playing');
    expect(st1b.player.headlessTicks).toBeGreaterThan(0);

    // 3. Portal-detonated car blast at 1 HP triggers Chicken Headless instead of instant game_over (seed 950401)
    const st2 = createRunState({ mutant: 'chicken', seed: 950401 });
    st2.enemies = [];
    st2.player.hp = 1;
    st2.player.iframes = 0;
    st2.props.push({
      id: allocEntityId(st2),
      kind: 'car',
      x: st2.player.x + 28,
      y: st2.player.y,
      radius: 11,
      hp: 30,
      maxHp: 30,
      solid: true,
      opened: false,
      hurtFlashTicks: 0,
      sprite: 'sprCarIdle',
    });
    st2.portal = {
      active: true,
      x: st2.player.x + 44,
      y: st2.player.y,
      radius: 18,
      timer: 0,
      targetArea: '1-2',
      nextLoop: 0,
      entered: false,
      enterTicks: 0,
      carved: false,
    };
    stepPortal(st2);
    expect(st2.player.alive).toBe(true);
    expect(st2.phase).toBe('playing');
    expect(st2.player.headlessTicks).toBeGreaterThan(0);
  });

  it('P0 [seed 950301]: cursed_ammo killing a boss triggers applyDamageToEnemy + handleBossDeath + drops + portal', () => {
    const st = createRunState({ mutant: 'fish', seed: 950301 });
    st.player.godMode = true;
    warpToArea(st, '1-3', 0);
    const boss = st.enemies.find((e) => e.bossId === 'big_bandit')!;
    expect(boss).toBeDefined();
    st.enemies = [boss];
    st.boss!.introTicks = 0;
    boss.invulnerable = false;
    boss.hp = 2;
    st.pickups = [];
    st.corpses = [];

    spawnPickup(st, 'cursed_ammo', boss.x + 4, boss.y, {
      ammoType: 'bullet',
      value: 18,
      cursed: true,
      lifeTicks: 1,
      vx: 0,
      vy: 0,
    });

    for (let t = 0; t < 45; t++) {
      stepSimulation(st, makeInput({ aimWorldX: st.player.x + 20, aimWorldY: st.player.y }));
    }

    expect(st.boss?.defeated).toBe(true);
    expect(st.stats.bossesDefeated).toContain('big_bandit');
    expect(st.corpses.length + st.decals.filter((d) => d.kind === 'corpse').length).toBeGreaterThan(0);
    expect(st.stats.radsCollected + st.pickups.filter((p) => p.kind === 'rad' || p.kind === 'big_rad').length).toBeGreaterThan(0);
    expect(st.portal.active).toBe(true);
  });

  it('P0 [seed 950801]: Crown Vault pedestal (proto_statue) and 7-3 broken Throne are genuinely indestructible', () => {
    const vault = createRunState({ mutant: 'fish', seed: 950801 });
    warpToArea(vault, 'vault', 0);
    const ped = vault.props.find((p) => p.kind === 'proto_statue')!;
    expect(ped).toBeDefined();
    const rngV = SeededRng.fromState(vault.rngState);
    damageProp(vault, ped, ped.hp + 5000, rngV);
    expect(vault.props).toContain(ped);
    expect(ped.hp).toBe(ped.maxHp);

    // 7-3 Broken Throne prop cannot be destroyed by damageProp either
    const throneRun = createRunState({ mutant: 'fish', seed: 950802 });
    throneRun.player.godMode = true;
    warpToArea(throneRun, '7-3', 0);
    const throne = throneRun.enemies.find((e) => e.bossId === 'nuclear_throne')!;
    throneRun.boss!.introTicks = 0;
    const rngT = SeededRng.fromState(throneRun.rngState);
    applyDamageToEnemy(throneRun, throne, throne.hp + 9999, 0, -1, rngT);
    throneRun.rngState = rngT.getState();
    for (let t = 0; t < 8; t++) {
      stepSimulation(throneRun, makeInput({ aimWorldX: throneRun.player.x, aimWorldY: throneRun.player.y - 20 }));
    }
    const broken = throneRun.props.find((p) => p.sprite === 'sprThroneCorpseIdle')!;
    expect(broken).toBeDefined();
    damageProp(throneRun, broken, broken.hp + 5000, rngT);
    expect(throneRun.props).toContain(broken);
    expect(getAreaRuntime(throneRun).brokenThronePropId).toBe(broken.id);
  });

  it('P0 [seeds 92007, 950701]: Y.V. Crib [E] exit car routes through triggerCribExitPortal, preserves Loop & consumes pendingLevelUps', () => {
    const st = createRunState({ mutant: 'yv', seed: 950701 });
    st.player.godMode = true;
    st.tick = 20;
    st.player.level = 10;
    st.pendingLevelUps = 1;
    st.portal.active = true;
    st.portal.entered = true;
    st.portal.targetArea = '1-1';
    st.portal.nextLoop = 1;
    st.phase = 'portal_transition';
    st.portalTransitionTicks = PORTAL_WARP_TICKS;

    const rng = SeededRng.fromState(st.rngState);
    expect(checkPortalTrigger(st, rng, populateAreaEntities)).toBe('selection_opened');
    expect(st.phase).toBe('ultra_select');
    applyMutationSelection(st, 0, rng, populateAreaEntities);
    st.rngState = rng.getState();

    expect(st.areaCode).toBe('$$$');
    expect(st.cribReturnArea).toBe('1-1');
    expect(st.loop).toBe(1);

    // Queue an extra pending level-up (e.g., from Patience or rads) before leaving Crib
    const areasBefore = st.stats.areasCleared;
    st.pendingLevelUps = 1;
    const car = st.props.find((p) => p.kind === 'venuz_car_exit')!;
    expect(car).toBeDefined();
    st.player.x = car.x;
    st.player.y = car.y + 10;

    stepSimulation(st, makeInput({ aimWorldX: car.x, aimWorldY: car.y, pickupPressed: true }));
    expect(st.phase).toBe('mutation_select');
    expect(st.pendingMutations.length).toBeGreaterThan(0);

    // Pick the pending mutation -> completes warp cleanly to 1-1 @ Loop 1 without double-counting areasCleared
    stepSimulation(st, makeInput({ selectIndex: 0 }));
    expect(st.areaCode).toBe('1-1');
    expect(st.loop).toBe(1);
    expect(st.phase).toBe('playing');
    expect(st.cribReturnArea).toBeNull();
    expect(st.stats.areasCleared).toBe(areasBefore);
  });

  it('P1 [seed 92004]: gold_barrel and rad_maggot_canister fire destruction side-effects exactly ONCE', () => {
    // 1. Gold Barrel on 3-?
    const mansion = createRunState({ mutant: 'fish', seed: 92004 });
    mansion.player.godMode = true;
    warpToArea(mansion, '3-?', 0);
    const gb = mansion.props.find((p) => p.kind === 'gold_barrel')!;
    expect(gb).toBeDefined();
    // Move away from other explosive props so no chain explosion obscures count
    gb.x = mansion.player.x + 8;
    gb.y = mansion.player.y + 8;
    mansion.props = mansion.props.filter((p) => p === gb || Math.hypot(p.x - gb.x, p.y - gb.y) > 96);
    stepSimulation(mansion, makeInput({ aimWorldX: mansion.player.x + 20, aimWorldY: mansion.player.y }));
    mansion.events = [];
    const rng = SeededRng.fromState(mansion.rngState);
    damageProp(mansion, gb, gb.hp + 50, rng);
    mansion.rngState = rng.getState();
    stepSimulation(mansion, makeInput({ aimWorldX: mansion.player.x + 20, aimWorldY: mansion.player.y }));
    const exploParticles = mansion.events.filter((ev) => ev.type === 'particle' && ev.kind === 'explosion');
    expect(exploParticles.length).toBe(1);

    // 2. Rad Maggot Canister
    const rmcRun = createRunState({ mutant: 'fish', seed: 92004 });
    rmcRun.player.godMode = true;
    rmcRun.radCanisterSkipStreak = 1;
    warpToArea(rmcRun, '1-2', 0);
    const rmc = rmcRun.props.find((p) => p.kind === 'rad_maggot_canister')!;
    expect(rmc).toBeDefined();
    rmc.radsStored = 12;
    rmcRun.enemies = [];
    rmcRun.pickups = [];
    stepSimulation(rmcRun, makeInput({ aimWorldX: rmcRun.player.x + 20, aimWorldY: rmcRun.player.y }));
    const rng2 = SeededRng.fromState(rmcRun.rngState);
    damageProp(rmcRun, rmc, rmc.hp + 50, rng2);
    rmcRun.rngState = rng2.getState();
    const maggotsAfterDamageProp = rmcRun.enemies.filter((e) => e.defId === 'rad_maggot').length;
    const radsAfterDamageProp = rmcRun.pickups
      .filter((p) => p.kind === 'rad' || p.kind === 'big_rad')
      .reduce((s, p) => s + p.value, 0);
    stepSimulation(rmcRun, makeInput({ aimWorldX: rmcRun.player.x + 20, aimWorldY: rmcRun.player.y }));
    const maggotsAfterStep = rmcRun.enemies.filter((e) => e.defId === 'rad_maggot').length;
    const radsAfterStep = rmcRun.pickups
      .filter((p) => p.kind === 'rad' || p.kind === 'big_rad')
      .reduce((s, p) => s + p.value, 0);
    expect(maggotsAfterDamageProp).toBeGreaterThanOrEqual(4);
    expect(maggotsAfterDamageProp).toBeLessThanOrEqual(6);
    expect(maggotsAfterStep).toBe(maggotsAfterDamageProp);
    expect(radsAfterDamageProp).toBe(18);
    expect(radsAfterStep).toBe(18);
  });

  it('P1 [seed 92006]: Technomancer multi-station Scarier Face HUD & Steroids B-skin unlock wait for ALL stations', () => {
    const st = createRunState({ mutant: 'steroids', seed: 92006 });
    st.player.godMode = true;
    const rng = SeededRng.fromState(st.rngState);
    grantMutationById(st, 'scarier_face', rng);
    st.rngState = rng.getState();
    warpToArea(st, '6-1', 1);

    const stations = st.enemies.filter((e) => e.bossId === 'technomancer');
    expect(stations.length).toBe(3);
    const summedMaxHp = stations.reduce((s, e) => s + e.maxHp, 0);
    expect(st.boss?.maxHp).toBe(summedMaxHp);
    expect(st.boss?.hp).toBe(summedMaxHp);

    // Mid-fight grantMutationById('scarier_face') also preserves summed boss bar
    const stMid = createRunState({ mutant: 'steroids', seed: 92006 });
    warpToArea(stMid, '6-1', 1);
    const rngMid = SeededRng.fromState(stMid.rngState);
    grantMutationById(stMid, 'scarier_face', rngMid);
    const midStations = stMid.enemies.filter((e) => e.bossId === 'technomancer');
    expect(stMid.boss?.maxHp).toBe(midStations.reduce((s, e) => s + e.maxHp, 0));

    // Kill only 1 of 3 stations -> boss is NOT defeated and bskin_steroids is NOT unlocked yet!
    const rngKill = SeededRng.fromState(st.rngState);
    applyDamageToEnemy(st, stations[0]!, stations[0]!.hp + 999, 0, 0, rngKill);
    expect(st.boss?.defeated).toBe(false);
    expect(st.stats.bossesDefeated).not.toContain('technomancer');
    expect(getPendingUnlocks(st)).not.toContain('bskin_steroids');
    expect(st.boss?.hp).toBe(stations[1]!.hp + stations[2]!.hp);

    // Kill remaining 2 stations -> now boss IS defeated and bskin_steroids unlocks!
    applyDamageToEnemy(st, stations[1]!, stations[1]!.hp + 999, 0, 0, rngKill);
    expect(getPendingUnlocks(st)).not.toContain('bskin_steroids');
    applyDamageToEnemy(st, stations[2]!, stations[2]!.hp + 999, 0, 0, rngKill);
    expect(st.boss?.defeated).toBe(true);
    expect(st.stats.bossesDefeated).toContain('technomancer');
    expect(getPendingUnlocks(st)).toContain('bskin_steroids');
  });

  it('P1 [seed 92008]: IDPD Shielder does NOT reflect static visual laser beams into live enemy mines', () => {
    const st = createRunState({ mutant: 'fish', seed: 92008 });
    st.enemies = [];
    st.projectiles = [];
    const rng = SeededRng.fromState(st.rngState);
    const shielder = createEnemyEntity(st, 'idpd_shielder', st.player.x + 24, st.player.y, rng, {
      initialAiState: 'shield',
    });
    shielder.aiTimer = 30;
    shielder.invulnerable = true;

    // Spawn a visual 0-damage hitscan laser beam segment overlapping the Shielder
    st.projectiles.push({
      id: allocEntityId(st),
      kind: 'laser',
      team: 'player',
      x: shielder.x,
      y: shielder.y,
      prevX: shielder.x,
      prevY: shielder.y,
      vx: 0,
      vy: 0,
      angle: 0,
      radius: 3,
      damage: 0,
      lifeTicks: 4,
      maxLifeTicks: 4,
      pierce: 0,
      bounce: 0,
      explosionRadius: 0,
      sprite: 'sprLaser',
      weaponId: 'laser_pistol',
      hitIds: [],
      beamOriginX: st.player.x,
      beamOriginY: st.player.y,
    });

    stepSimulation(st, makeInput({ aimWorldX: shielder.x, aimWorldY: shielder.y }));
    const reflectedLasers = st.projectiles.filter((p) => p.kind === 'laser' && p.team === 'enemy');
    expect(reflectedLasers).toHaveLength(0);
  });

  it('P1 [seed 950601]: dead player does not move, fire weapons, or collect chests on death tick', () => {
    const st = createRunState({ mutant: 'robot', seed: 950601 });
    st.enemies = [];
    givePlayerWeapon(st, 'assault_rifle', 0, false, { cursed: true, grantBonus: false });
    givePlayerWeapon(st, 'wrench', 1, false, { cursed: false, grantBonus: false });
    st.player.activeSlot = 0;
    st.player.hp = 4;
    st.player.ammo.bullet = 50;
    const startX = st.player.x;
    const startY = st.player.y;
    const shotsBefore = st.stats.shotsFired;

    stepSimulation(
      st,
      makeInput({
        moveX: 1,
        moveY: 0,
        aimWorldX: startX + 60,
        aimWorldY: startY,
        activePressed: true,
        firePressed: true,
        fireHeld: true,
      }),
    );

    expect(st.player.alive).toBe(false);
    expect(st.phase).toBe('game_over');
    expect(st.player.x).toBe(startX);
    expect(st.player.y).toBe(startY);
    expect(st.stats.shotsFired).toBe(shotsBefore);
  });

  it('P1 [seeds 950505, 950511]: Crystal Throne Butt teleport never snaps backward to map spawn when aiming deep into solid rock', () => {
    for (const seed of [950505, 950511]) {
      const st = createRunState({ mutant: 'crystal', seed });
      st.enemies = [];
      const rng = SeededRng.fromState(st.rngState);
      grantMutationById(st, 'throne_butt', rng);
      st.rngState = rng.getState();

      // Move Crystal to a walkable tile far away from map spawn
      let farX = st.map.spawnX;
      let farY = st.map.spawnY;
      let bestDistSq = 0;
      for (let ty = 3; ty < st.map.height - 3; ty++) {
        for (let tx = 3; tx < st.map.width - 3; tx++) {
          const tile = getTile(st.map, tx, ty);
          if (tile !== TileType.Floor && tile !== TileType.FloorCracked) continue;
          const cx = (tx + 0.5) * TILE_SIZE;
          const cy = (ty + 0.5) * TILE_SIZE;
          const dSq = (cx - st.map.spawnX) ** 2 + (cy - st.map.spawnY) ** 2;
          if (dSq > bestDistSq) {
            bestDistSq = dSq;
            farX = cx;
            farY = cy;
          }
        }
      }
      st.player.x = farX;
      st.player.y = farY;
      st.player.prevX = farX;
      st.player.prevY = farY;

      // Aim outward away from spawn deep into outer solid rock
      const awayAng = Math.atan2(farY - st.map.spawnY, farX - st.map.spawnX);
      const aimX = farX + Math.cos(awayAng) * 320;
      const aimY = farY + Math.sin(awayAng) * 320;

      // Trigger shield + let it expire to execute TB teleport
      stepSimulation(st, makeInput({ aimWorldX: aimX, aimWorldY: aimY, activePressed: true, activeHeld: true }));
      for (let t = 0; t < 25 && st.player.shielding; t++) {
        stepSimulation(st, makeInput({ aimWorldX: aimX, aimWorldY: aimY, activeHeld: false }));
      }

      expect(isWorldSolid(st.map, st.player.x, st.player.y)).toBe(false);
      // Must NOT snap back to map spawn!
      const distToSpawn = Math.hypot(st.player.x - st.map.spawnX, st.player.y - st.map.spawnY);
      const origDistToSpawn = Math.hypot(farX - st.map.spawnX, farY - st.map.spawnY);
      expect(distToSpawn).toBeGreaterThan(origDistToSpawn * 0.5);
    }
  });

  it('P1 [seed 200528]: Chicken throwing a weapon while hugging a wall always drops pickup on walkable floor', () => {
    const st = createRunState({ mutant: 'chicken', seed: 200528 });
    st.enemies = [];
    warpToArea(st, '5-1', 0);
    st.enemies = [];
    givePlayerWeapon(st, 'super_disc_gun', 0, false, { grantBonus: false });
    givePlayerWeapon(st, 'revolver', 1, false, { grantBonus: false });
    st.player.activeSlot = 0;

    // Find a floor tile directly adjacent to a solid wall tile
    let hugX = st.player.x;
    let hugY = st.player.y;
    let wallAimX = st.player.x + 32;
    let wallAimY = st.player.y;
    outer: for (let ty = 3; ty < st.map.height - 3; ty++) {
      for (let tx = 3; tx < st.map.width - 3; tx++) {
        if (getTile(st.map, tx, ty) === TileType.Floor && getTile(st.map, tx + 1, ty) === TileType.Wall) {
          hugX = (tx + 1) * TILE_SIZE - st.player.radius - 0.5;
          hugY = (ty + 0.5) * TILE_SIZE;
          wallAimX = hugX + 48;
          wallAimY = hugY;
          break outer;
        }
      }
    }
    st.player.x = hugX;
    st.player.y = hugY;
    st.pickups = [];

    stepSimulation(st, makeInput({ aimWorldX: wallAimX, aimWorldY: wallAimY, activePressed: true }));
    for (let t = 0; t < 15; t++) {
      stepSimulation(st, makeInput({ aimWorldX: wallAimX, aimWorldY: wallAimY }));
    }

    const dropped = st.pickups.find((p) => p.kind === 'weapon' && p.weaponId === 'super_disc_gun');
    expect(dropped).toBeDefined();
    expect(isWorldSolid(st.map, dropped!.x, dropped!.y)).toBe(false);
  });

  it('P0/P1 [seeds 950901, 97039]: Hyper Crystal never wall-traps orbiters, active portal clears solid cover props, and flying enemy drops stay on floor', () => {
    // 1. Hyper Crystal orbiters stay on walkable floor when expanding=false
    const hc = createRunState({ mutant: 'fish', seed: 950901 });
    hc.player.godMode = true;
    warpToArea(hc, '4-1', 1);
    const boss = hc.enemies.find((e) => e.bossId === 'hyper_crystal')!;
    expect(boss).toBeDefined();
    hc.boss!.introTicks = 0;
    const ext = getExtendedAreaRuntime(hc);
    ext.hyperCrystalExpandTicks = 0;
    for (let t = 0; t < 40; t++) {
      stepSimulation(hc, makeInput({ aimWorldX: boss.x, aimWorldY: boss.y }));
      for (const orbId of ext.hyperCrystalOrbIds) {
        const orb = hc.enemies.find((e) => e.id === orbId && e.hp > 0);
        if (orb) {
          expect(isWorldSolid(hc.map, orb.x, orb.y)).toBe(false);
        }
      }
    }

    // 2. Active portal clears overlapping solid cover props (pillar / office_table) without touching chests
    const pRun = createRunState({ mutant: 'fish', seed: 97039 });
    pRun.enemies = [];
    const pillar = {
      id: allocEntityId(pRun),
      kind: 'pillar' as const,
      x: pRun.player.x + 60,
      y: pRun.player.y,
      radius: 9,
      hp: 25,
      maxHp: 25,
      solid: true,
      opened: false,
      hurtFlashTicks: 0,
      sprite: 'sprPillar',
    };
    const chest = {
      id: allocEntityId(pRun),
      kind: 'weapon_chest' as const,
      x: pRun.player.x + 64,
      y: pRun.player.y + 4,
      radius: 8,
      hp: 10,
      maxHp: 10,
      solid: false,
      opened: false,
      hurtFlashTicks: 0,
      sprite: 'sprWeaponChest',
    };
    const tube = {
      id: allocEntityId(pRun),
      kind: 'pillar' as const,
      x: pRun.player.x + 62,
      y: pRun.player.y - 4,
      radius: 8,
      hp: 16,
      maxHp: 16,
      solid: true,
      opened: false,
      hurtFlashTicks: 0,
      sprite: 'sprMutantTube',
    };
    pRun.props.push(pillar, chest, tube);
    pRun.portal = {
      active: true,
      x: pRun.player.x + 60,
      y: pRun.player.y,
      radius: 18,
      timer: 0,
      targetArea: '1-2',
      nextLoop: 0,
      entered: false,
      enterTicks: 0,
      carved: false,
    };
    stepPortal(pRun);
    expect(pRun.props).not.toContain(pillar);
    expect(pRun.props).toContain(chest);
    expect(pRun.props).toContain(tube);

    // 3. Flying enemy dying over solid wall drops corpse & rads on walkable floor
    const flyRun = createRunState({ mutant: 'fish', seed: 96001 });
    flyRun.enemies = [];
    flyRun.corpses = [];
    flyRun.pickups = [];
    const rngF = SeededRng.fromState(flyRun.rngState);
    const raven = createEnemyEntity(flyRun, 'raven', flyRun.player.x + 40, flyRun.player.y, rngF);
    // Find a solid wall tile and place elevated Raven over it
    outerWall: for (let ty = 3; ty < flyRun.map.height - 3; ty++) {
      for (let tx = 3; tx < flyRun.map.width - 3; tx++) {
        if (getTile(flyRun.map, tx, ty) === TileType.Wall) {
          raven.elevated = true;
          raven.x = (tx + 0.5) * TILE_SIZE;
          raven.y = (ty + 0.5) * TILE_SIZE;
          break outerWall;
        }
      }
    }
    applyDamageToEnemy(flyRun, raven, 999, 0, 0, rngF);
    expect(flyRun.corpses.length).toBeGreaterThan(0);
    expect(isWorldSolid(flyRun.map, flyRun.corpses[0]!.x, flyRun.corpses[0]!.y)).toBe(false);
    for (const pk of flyRun.pickups) {
      expect(isWorldSolid(flyRun.map, pk.x, pk.y)).toBe(false);
    }
  });

  it('P1 [seeds 71700, 71713, 960124, 962294]: Pizza Sewers (2-?) enforces spawn-pocket LOS fairness and 3s idle safety', () => {
    for (const seed of [71700, 71713, 960124, 962294]) {
      const st = createRunState({ mutant: 'fish', seed });
      warpToArea(st, '2-?', 0);
      expect(st.enemies.length).toBe(5); // 1 big_rat + 4 turtles
      for (const e of st.enemies) {
        const dist = Math.hypot(e.x - st.player.x, e.y - st.player.y);
        if (dist < 236) {
          expect(hasLineOfSight(st.map, st.player.x, st.player.y, e.x, e.y)).toBe(false);
        }
      }
      // Standing idle has 0 instant damage during opening 2.0s (60 ticks) and 0 deaths in 3.0s (90 ticks)
      const startHp = st.player.hp;
      for (let t = 0; t < 60; t++) {
        stepSimulation(st, makeInput({ aimWorldX: st.player.x + 20, aimWorldY: st.player.y }));
      }
      expect(st.player.hp).toBe(startHp);
      for (let t = 60; t < 90; t++) {
        stepSimulation(st, makeInput({ aimWorldX: st.player.x + 20, aimWorldY: st.player.y }));
      }
      expect(st.player.alive).toBe(true);
    }
  });

  it('Backlog #10 & #11: canonical audio defaults match 1:1 and Options sliders snap cleanly to 0% and 100% at visual ends while keeping 4px grab padding', () => {
    // Backlog #10: AudioEngine & SaveData share canonical volume defaults
    const saveDefaults = createDefaultSaveData().audio;
    expect(DEFAULT_SFX_VOLUME).toBe(0.9);
    expect(DEFAULT_MUSIC_VOLUME).toBe(0.35);
    expect(DEFAULT_AMBIENCE_VOLUME).toBe(0.5);
    expect(DEFAULT_AUDIO_SETTINGS.sfxVolume).toBe(DEFAULT_SFX_VOLUME);
    expect(DEFAULT_AUDIO_SETTINGS.musicVolume).toBe(DEFAULT_MUSIC_VOLUME);
    expect(DEFAULT_AUDIO_SETTINGS.ambienceVolume).toBe(DEFAULT_AMBIENCE_VOLUME);
    expect(saveDefaults.sfxVolume).toBe(DEFAULT_AUDIO_SETTINGS.sfxVolume);
    expect(saveDefaults.musicVolume).toBe(DEFAULT_AUDIO_SETTINGS.musicVolume);
    expect(saveDefaults.ambienceVolume).toBe(DEFAULT_AUDIO_SETTINGS.ambienceVolume);
    const engine = new AudioEngine();
    expect(engine.settings.sfxVolume).toBe(saveDefaults.sfxVolume);
    expect(engine.settings.ambienceVolume).toBe(saveDefaults.ambienceVolume);

    // Backlog #11: Slider pointer normalization strictly against [barX, barX + barW] while keeping [barX - 4, barX + barW + 4] hitbox
    const bundle = createFallbackBundle();
    const menus = new MenuSystem(bundle, DEFAULT_UI_DATA_PROVIDER);
    const save = createDefaultSaveData();
    const ctx = createMockCanvasCtx();
    const renderCtx = {
      screen: 'options' as const,
      save,
      simState: null,
      width: LOGICAL_WIDTH_4_3,
      height: LOGICAL_HEIGHT,
      timeSec: 0.5,
      returnScreenFromOptions: 'title' as const,
    };
    menus.render(ctx, renderCtx);
    const sfxReg = menus.getHitRegions().find((r) => r.id === 'opt_vol_sfx')!;
    expect(sfxReg).toBeDefined();
    expect(sfxReg.trackX).toBe(sfxReg.x + 4);
    expect(sfxReg.trackW).toBe(sfxReg.w - 8);

    const barX = sfxReg.trackX!;
    const barW = sfxReg.trackW!;
    const midY = sfxReg.y + sfxReg.h * 0.5;

    const clickSliderAt = (x: number, down: boolean): number | undefined => {
      const actions = menus.update(
        {
          navUp: false,
          navDown: false,
          navLeft: false,
          navRight: false,
          confirm: false,
          back: false,
          retry: false,
          pointer: { logicalX: x, logicalY: midY, moved: true, clicked: true, rightClicked: false, down },
        },
        renderCtx,
      );
      const upd = actions.find((a) => a.type === 'update_audio');
      return upd && upd.type === 'update_audio' ? upd.partial.sfxVolume : undefined;
    };

    // Visual left end snaps to exact 0% (both held drag AND single-frame click)
    expect(clickSliderAt(barX, true)).toBe(0);
    expect(clickSliderAt(barX, false)).toBe(0);
    // Outer 4px left grab zone still hits and clamps cleanly to 0%
    expect(clickSliderAt(barX - 4, true)).toBe(0);
    // Visual right end snaps to exact 100%
    expect(clickSliderAt(barX + barW, true)).toBe(1);
    expect(clickSliderAt(barX + barW, false)).toBe(1);
    // Outer 4px right grab zone still hits and clamps cleanly to 100%
    expect(clickSliderAt(barX + barW + 3, true)).toBe(1);
    // Exact visual midpoint snaps to 50%
    expect(clickSliderAt(barX + barW * 0.5, true)).toBe(0.5);
  });
});
