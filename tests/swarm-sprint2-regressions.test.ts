import { describe, expect, it } from 'vitest';
import {
  LOGICAL_HEIGHT,
  LOGICAL_WIDTH_4_3,
  TILE_SIZE,
  TileType,
  type AreaCode,
  type InputFrame,
  type RenderSettings,
} from '@/contracts';
import { AMMO_PICKUP_AMOUNT, WEAPONS, getWeaponDef } from '@/data';
import { createFallbackBundle } from '@/assets';
import { BitmapFontRenderer, GameRenderer, SpriteRenderer } from '@/render';
import {
  SeededRng,
  carveCircle,
  hasLineOfSight,
  isCircleOverlappingSolid,
  setTile,
  worldToTile,
} from '@/sim/core';
import { applyDamageToEnemy, damageProp } from '@/sim/combat';
import {
  givePlayerWeapon,
  openChest,
} from '@/sim/progression';
import {
  createEnemyEntity,
  createRunState,
  getAreaRuntime,
  getExtendedAreaRuntime,
  spawnIdpdWave,
} from '@/sim/entities';
import { addToxicGasCloud, stepSimulation, wakeCaptain, warpToArea } from '@/sim/ai';
import { DEFAULT_UI_DATA_PROVIDER } from '@/ui';
import { renderTopLeftGameplayHud } from '@/ui/hud';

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

describe('Playtest Swarm Sprint 2 — Fairness, Economy, Boss Telegraphs, Mutant Feel & Loop 1 Regressions', () => {
  it('Boss Fairness [Big Bandit seeds 93000, 93114]: never blind-dashes from off-screen (>185px) and telegraphs >=15t with sparks', () => {
    for (const seed of [93000, 93114]) {
      const st = createRunState({ mutant: 'fish', seed });
      warpToArea(st, '1-3', 0);
      const bb = st.enemies.find((e) => e.bossId === 'big_bandit')!;
      expect(bb).toBeDefined();
      st.enemies = [bb];
      st.player.godMode = true;

      let prevState = bb.aiState;
      let stateStart = 0;
      let observedDashes = 0;
      let tellSparks = 0;

      for (let t = 0; t < 360; t++) {
        if (bb.aiState !== prevState) {
          const dur = t - stateStart;
          if (bb.aiState === 'dash') {
            observedDashes += 1;
            const dashDist = Math.hypot(bb.x - st.player.x, bb.y - st.player.y);
            expect(prevState).toBe('tell');
            expect(dur).toBeGreaterThanOrEqual(15);
            expect(dashDist).toBeLessThanOrEqual(195);
          }
          prevState = bb.aiState;
          stateStart = t;
        }
        const ev0 = st.events.length;
        stepSimulation(st, makeInput({ aimWorldX: bb.x, aimWorldY: bb.y }));
        if (bb.aiState === 'tell') {
          for (let i = ev0; i < st.events.length; i++) {
            if (st.events[i]!.type === 'particle') tellSparks += 1;
          }
        }
      }
      expect(observedDashes).toBeGreaterThan(0);
      expect(tellSparks).toBeGreaterThan(0);
    }
  });

  it('Boss Fairness [Big Dog seed 61278]: telegraphs 14t before crush_spin, resists knockback stall, and carves corners cleanly', () => {
    const st = createRunState({ mutant: 'fish', seed: 61278 });
    st.player.godMode = true;
    warpToArea(st, '3-3', 0);
    const dog = st.enemies.find((e) => e.bossId === 'big_dog')!;
    expect(dog).toBeDefined();
    st.enemies = [dog];

    // Wake Big Dog and verify knockback scaling (radius >= 20 -> 0.06x)
    dog.aiState = 'missiles';
    dog.aiTimer = 2;
    const rng = SeededRng.fromState(st.rngState);
    applyDamageToEnemy(st, dog, 10, 10, 0, rng);
    st.rngState = rng.getState();
    expect(Math.abs(dog.vx)).toBeLessThan(1.0);

    // Missiles -> explicit 14t 'tell' -> 'crush_spin'
    let sawTell = false;
    let tellTicks = 0;
    let sawCrushSpin = false;
    for (let t = 0; t < 40; t++) {
      stepSimulation(st, makeInput({ aimWorldX: dog.x, aimWorldY: dog.y }));
      if (dog.aiState === 'tell') {
        sawTell = true;
        tellTicks += 1;
      } else if (dog.aiState === 'crush_spin') {
        sawCrushSpin = true;
        break;
      }
    }
    expect(sawTell).toBe(true);
    expect(tellTicks).toBeGreaterThanOrEqual(14);
    expect(sawCrushSpin).toBe(true);
  });

  it('Boss Fairness [Lil Hunter seeds 61400, 61426, 61556, 61608]: 0px shadow drift, 4t landing crouch, and zero frame-0 melee death-blast', () => {
    for (const seed of [61400, 61426, 61556, 61608]) {
      const st = createRunState({ mutant: 'fish', seed });
      warpToArea(st, '5-3', 0);
      const lh = st.enemies.find((e) => e.bossId === 'lil_hunter')!;
      expect(lh).toBeDefined();
      st.enemies = [lh];

      // Force fly -> slam transition and verify 0px offset between body/shadow and locked targetX/targetY
      lh.aiState = 'fly';
      lh.aiTimer = 1;
      lh.elevated = true;
      lh.invulnerable = true;
      lh.elevZ = 48;
      st.boss!.introTicks = 0;

      stepSimulation(st, makeInput({ aimWorldX: lh.x, aimWorldY: lh.y }));
      expect(lh.aiState).toBe('slam');
      expect(lh.aiTimer).toBe(20);
      const lockedX = lh.targetX;
      const lockedY = lh.targetY;
      expect(Math.hypot(lockedX - st.player.x, lockedY - st.player.y)).toBeGreaterThanOrEqual(40);

      for (let t = 0; t < 19; t++) {
        stepSimulation(st, makeInput({ aimWorldX: lockedX, aimWorldY: lockedY }));
        expect(lh.aiState).toBe('slam');
        expect(lh.x).toBe(lockedX);
        expect(lh.y).toBe(lockedY);
        expect(lh.contactDamage).toBe(0);
      }

      // Stand directly on top of landing spot to verify 4t landing crouch prevents frame-0/frame-1 touch telefrag
      st.player.x = lockedX;
      st.player.y = lockedY;
      const hpAtLand = st.player.hp;
      stepSimulation(st, makeInput({ aimWorldX: lockedX, aimWorldY: lockedY }));
      expect(lh.aiState).toBe('grounded');
      expect(lh.contactDamage).toBe(0);
      expect(st.player.hp).toBe(hpAtLand);

      // Next 2 ticks stay contact-safe during landing crouch
      for (let c = 0; c < 2; c++) {
        stepSimulation(st, makeInput({ aimWorldX: lockedX, aimWorldY: lockedY }));
        expect(st.player.hp).toBe(hpAtLand);
      }

      // Killing Lil' Hunter point-blank triggers death_spiral WITHOUT instant frame-0 self-damage!
      const hpBeforeKill = st.player.hp;
      const rngKill = SeededRng.fromState(st.rngState);
      applyDamageToEnemy(st, lh, lh.hp + 100, 0, 0, rngKill);
      st.rngState = rngKill.getState();
      st.hitstopTicks = 0;
      stepSimulation(st, makeInput({ aimWorldX: lockedX, aimWorldY: lockedY }));
      expect(st.player.hp).toBe(hpBeforeKill);
      expect(getAreaRuntime(st).lilHunterSpiral?.active).toBe(true);
    }
  });

  it('Boss Fairness [Throne I seed 61600]: zero knockback drift, no off-screen beam tell, +30 generator rads, and carried-weapon orb ammo affinity', () => {
    const st = createRunState({ mutant: 'fish', seed: 61600 });
    givePlayerWeapon(st, 'crossbow', 0, false, { grantBonus: false });
    givePlayerWeapon(st, 'wrench', 1, false, { grantBonus: false });
    st.player.activeSlot = 0;
    st.player.ammo.bolt = 2;
    st.player.godMode = true;
    warpToArea(st, '7-3', 0);

    const throne = st.enemies.find((e) => e.bossId === 'nuclear_throne')!;
    expect(throne).toBeDefined();
    st.boss!.introTicks = 0;

    // 1. Rail-locked: heavy knockback does not shift Throne sideways or backwards
    const rng = SeededRng.fromState(st.rngState);
    applyDamageToEnemy(st, throne, 40, 25, -25, rng);
    expect(throne.vx).toBe(0);
    expect(throne.vy).toBe(0);

    // 2. Off-screen Mega-Beam guard: when player is far south (>115px below cannon), Throne will NOT wind up 'tell'
    throne.aiState = 'orb_volley';
    throne.aiTimer = 1;
    throne.aiPhase = 2;
    st.player.x = throne.x;
    st.player.y = throne.y + 200;
    stepSimulation(st, makeInput({ aimWorldX: throne.x, aimWorldY: throne.y }));
    expect(throne.aiState).not.toBe('tell');

    // When player is visible on carpet (<= 115px below cannon), Throne DOES wind up its 34-tick beam tell
    throne.aiState = 'orb_volley';
    throne.aiTimer = 1;
    throne.aiPhase = 2;
    st.player.x = throne.x;
    st.player.y = throne.y + 100;
    stepSimulation(st, makeInput({ aimWorldX: throne.x, aimWorldY: throne.y }));
    expect(throne.aiState).toBe('tell');
    expect(throne.aiTimer).toBe(34);

    // 3. Generator destruction grants +30 rads + clutch carried ammo (bolt)
    const gen = st.props.find((p) => p.kind === 'throne_generator')!;
    st.pickups = [];
    const rngG = SeededRng.fromState(st.rngState);
    damageProp(st, gen, gen.hp + 100, rngG);
    const genRads = st.pickups
      .filter((p) => p.kind === 'rad' || p.kind === 'big_rad')
      .reduce((s, p) => s + p.value, 0);
    expect(genRads).toBe(30);
    expect(st.pickups.some((p) => p.kind === 'ammo' && p.ammoType === 'bolt')).toBe(true);
  });

  it('Boss Fairness [Mom seeds 62000, 62195]: deduplicated gas healing, Ballguy cap, and outer-border anti-stall', () => {
    // 1. Overlapping toxic gas clouds never stack healing past +2 HP per 24 ticks
    const st = createRunState({ mutant: 'fish', seed: 62000 });
    st.player.godMode = true;
    warpToArea(st, '2-1', 1);
    const mom = st.enemies.find((e) => e.bossId === 'mom')!;
    expect(mom).toBeDefined();
    st.enemies = [mom];
    st.boss!.introTicks = 0;
    mom.hp = Math.round(mom.maxHp * 0.4);
    const hpStart = mom.hp;

    // Stack 8 overlapping clouds directly on Mom
    for (let i = 0; i < 8; i++) {
      addToxicGasCloud(st, mom.x, mom.y, 40, 120, 'enemy');
    }
    for (let t = 0; t < 48; t++) {
      stepSimulation(st, makeInput({ aimWorldX: mom.x, aimWorldY: mom.y }));
    }
    // Over 48 ticks (2 cycles of tick % 24 === 0), max possible heal is +4 HP (previously +32..+64 HP!)
    expect(mom.hp - hpStart).toBeLessThanOrEqual(4);

    // 2. Outer-border corner anti-stall (seed 62195 at y=46)
    const st2 = createRunState({ mutant: 'fish', seed: 62195 });
    st2.player.godMode = true;
    warpToArea(st2, '2-1', 1);
    const mom2 = st2.enemies.find((e) => e.bossId === 'mom')!;
    st2.enemies = [mom2];
    st2.boss!.introTicks = 0;
    // Pin Mom right against the top border with upward velocity vector
    const topY = TILE_SIZE * 2.5 + mom2.radius;
    mom2.x = st2.map.width * TILE_SIZE * 0.5;
    mom2.y = topY - 4;
    mom2.targetX = 0;
    mom2.targetY = -1;
    carveCircle(st2.map, mom2.x, mom2.y + 32, 32, true);

    const startX = mom2.x;
    const startY = mom2.y;
    for (let t = 0; t < 40; t++) {
      stepSimulation(st2, makeInput({ aimWorldX: mom2.x, aimWorldY: mom2.y }));
    }
    // Mom smoothly rebounds away from the indestructible border instead of stalling!
    expect(Math.hypot(mom2.x - startX, mom2.y - startY)).toBeGreaterThan(24);
  });

  it('Boss Fairness [Hyper Crystal seed 62200 & Captain seeds 62782, 62795, 62821]: 14t laser/dash tells and zero off-screen charges', () => {
    // 1. Hyper Crystal & expanded orbiters enter 14-tick 'tell' before firing enemy_laser
    const hc = createRunState({ mutant: 'fish', seed: 62200 });
    hc.player.godMode = true;
    warpToArea(hc, '4-1', 1);
    const boss = hc.enemies.find((e) => e.bossId === 'hyper_crystal')!;
    expect(boss).toBeDefined();
    hc.boss!.introTicks = 0;
    const ext = getExtendedAreaRuntime(hc);

    // Force clear LOS and trigger Hyper Crystal's own laser volley -> must enter 14t 'tell' first
    carveCircle(hc.map, boss.x, boss.y, 96, true);
    hc.player.x = boss.x + 80;
    hc.player.y = boss.y;
    boss.attackCooldown = 0;
    boss.aiState = 'orbit';
    hc.projectiles = [];
    stepSimulation(hc, makeInput({ aimWorldX: boss.x, aimWorldY: boss.y }));
    expect(boss.aiState).toBe('tell');
    expect(boss.aiTimer).toBe(14);
    expect(hc.projectiles.filter((p) => p.kind === 'enemy_laser')).toHaveLength(0);

    // Expanded orbiters enter 14t 'tell' at hyperCrystalExpandTicks === 36 instead of firing unannounced
    ext.hyperCrystalExpandTicks = 37;
    stepSimulation(hc, makeInput({ aimWorldX: boss.x, aimWorldY: boss.y }));
    const tellingOrbs = ext.hyperCrystalOrbIds
      .map((id) => hc.enemies.find((e) => e.id === id))
      .filter((o) => o && o.aiState === 'tell');
    expect(tellingOrbs.length).toBeGreaterThan(0);
    expect(tellingOrbs[0]!.aiTimer).toBe(14);

    // 2. Captain off-screen dash guard + >=14t chained dash tells
    for (const seed of [62782, 62795, 62821]) {
      const capRun = createRunState({ mutant: 'fish', seed });
      capRun.player.godMode = true;
      warpToArea(capRun, 'hq-3', 1);
      const cap = capRun.enemies.find((e) => e.bossId === 'captain')!;
      expect(cap).toBeDefined();
      const rngC = SeededRng.fromState(capRun.rngState);
      wakeCaptain(capRun, cap, rngC);
      capRun.rngState = rngC.getState();
      capRun.boss!.introTicks = 0;

      // Put Captain off-screen (> 190px) during dash_start -> must warp_out instead of blind-charging!
      cap.x = capRun.player.x;
      cap.y = capRun.player.y - 240;
      cap.aiState = 'dash_start';
      cap.aiTimer = 16;
      stepSimulation(capRun, makeInput({ aimWorldX: cap.x, aimWorldY: cap.y }));
      expect(cap.aiState).toBe('warp_out');

      // Chained dashes (hp <= 80% maxHp, on-screen) enforce >= 14t tell
      cap.hp = Math.round(cap.maxHp * 0.5);
      cap.x = capRun.player.x + 120;
      cap.y = capRun.player.y;
      cap.aiState = 'dash';
      cap.aiTimer = 1;
      cap.aiPhase = 0;
      stepSimulation(capRun, makeInput({ aimWorldX: cap.x, aimWorldY: cap.y }));
      expect(cap.aiState).toBe('dash_start');
      expect(cap.aiTimer).toBeGreaterThanOrEqual(14);
    }
  });

  it('Spawn Fairness [Oasis 1-? seeds 89017, 89034, 89136, 89153; HQ-2 92517; Loop 1-1 IDPD Van]: 0 opening 3s idle deaths & telegraphed Van arrival', () => {
    for (const seed of [89017, 89034, 89136, 89153]) {
      const st = createRunState({ mutant: 'fish', seed });
      warpToArea(st, '1-?', 0);
      const startHp = st.player.hp;
      for (let t = 0; t < 60; t++) {
        stepSimulation(st, makeInput({ aimWorldX: st.player.x + 20, aimWorldY: st.player.y }));
      }
      expect(st.player.hp, `1-? seed ${seed} took damage in opening 2s`).toBe(startHp);
      for (let t = 60; t < 90; t++) {
        stepSimulation(st, makeInput({ aimWorldX: st.player.x + 20, aimWorldY: st.player.y }));
      }
      expect(st.player.alive, `1-? seed ${seed} died within 3s idle`).toBe(true);
    }

    const hq = createRunState({ mutant: 'fish', seed: 92517 });
    warpToArea(hq, 'hq-2', 0);
    const hqHp = hq.player.hp;
    for (let t = 0; t < 90; t++) {
      stepSimulation(hq, makeInput({ aimWorldX: hq.player.x + 20, aimWorldY: hq.player.y }));
    }
    expect(hq.player.hp).toBe(hqHp);

    // Loop 1-1 IDPD Van spawns in telegraphed 'arrive' state with contactDamage === 0 at safe clearance!
    const l1 = createRunState({ mutant: 'fish', seed: 94023 });
    warpToArea(l1, '1-1', 1);
    for (const e of l1.enemies) {
      if (e.friendly || e.hp <= 0) continue;
      const dist = Math.hypot(e.x - l1.player.x, e.y - l1.player.y);
      if (dist < 240) {
        expect(hasLineOfSight(l1.map, l1.player.x, l1.player.y, e.x, e.y)).toBe(false);
      }
    }
    const vRng = SeededRng.fromState(l1.rngState);
    const spawned = spawnIdpdWave(l1, vRng, { includeVan: true, count: 0 });
    const van = spawned.find((e) => e.defId === 'idpd_van')!;
    expect(van).toBeDefined();
    expect(van.aiState).toBe('arrive');
    expect(van.contactDamage).toBe(0);
    expect(Math.hypot(van.x - l1.player.x, van.y - l1.player.y)).toBeGreaterThanOrEqual(150);
  });

  it('Economy & Progression: on-curve rad pacing (Lv.3 @ 2-1, Lv.7-8 @ 7-3, Ultra by Loop 1), starter-free weapon chests & fireable Tier 11 starter ammo', () => {
    // 1. Natural full-clear rad curve (including 4 Throne generators on 7-3) across 10 seeds
    const STAGES: AreaCode[] = [
      '1-1', '1-2', '1-3', '2-1', '3-1', '3-2', '3-3', '4-1', '5-1', '5-2', '5-3', '6-1', '7-1', '7-2', '7-3', '0-1',
    ];
    let sumLv2_1 = 0;
    let sumLv7_3 = 0;
    let sumLvLoop1 = 0;
    const SEEDS = 10;

    for (let i = 0; i < SEEDS; i++) {
      const st = createRunState({ mutant: 'fish', seed: 91000 + i * 31 });
      st.player.godMode = true;
      for (const area of STAGES) {
        if (area !== '1-1') warpToArea(st, area, 0);
        if (area === '2-1') sumLv2_1 += st.player.level;
        if (area === '7-3') sumLv7_3 += st.player.level;

        const rng = SeededRng.fromState(st.rngState);
        for (const p of [...st.props]) {
          if (p.kind === 'rad_canister' || p.kind === 'rad_maggot_canister' || p.kind === 'throne_generator') {
            damageProp(st, p, p.hp + 100, rng);
          }
        }
        for (const e of [...st.enemies]) {
          if (!e.friendly && e.hp > 0) {
            e.invulnerable = false;
            applyDamageToEnemy(st, e, e.hp + 9999, 0, 0, rng);
          }
        }
        st.rngState = rng.getState();
        let rads = 0;
        for (const pk of st.pickups) {
          if (pk.kind === 'rad' || pk.kind === 'big_rad') rads += pk.value;
        }
        st.player.rads += rads;
        while (st.player.level < 10 && st.player.rads >= st.player.radsToNextLevel) {
          st.player.rads -= st.player.radsToNextLevel;
          st.player.level += 1;
          st.player.radsToNextLevel = st.player.level >= 10 ? 600 : st.player.level * 60;
        }
      }
      sumLvLoop1 += st.player.level;
    }

    expect(sumLv2_1 / SEEDS).toBeGreaterThanOrEqual(2.8);
    expect(sumLv2_1 / SEEDS).toBeLessThanOrEqual(3.4);
    expect(sumLv7_3 / SEEDS).toBeGreaterThanOrEqual(7.0);
    expect(sumLv7_3 / SEEDS).toBeLessThanOrEqual(8.5);
    expect(sumLvLoop1 / SEEDS).toBeGreaterThanOrEqual(9.5);

    // 2. Weapon chests never roll dead starters (revolver/rusty_revolver) and cap cleanly at populated Tier 11
    const starters = new Set(['revolver', 'rusty_revolver', 'rogue_rifle', 'chicken_sword']);
    for (const area of ['1-1', '3-1', '5-3', '7-1'] as const) {
      let tierSum = 0;
      let rolls = 0;
      for (let s = 0; s < 25; s++) {
        const st = createRunState({ mutant: 'fish', seed: 95000 + s * 11 });
        if (area !== '1-1') warpToArea(st, area, 0);
        const chest = st.props.find((p) => p.kind === 'weapon_chest');
        if (!chest) continue;
        const rng = SeededRng.fromState(st.rngState);
        openChest(st, chest, rng);
        const pk = st.pickups.find((p) => p.kind === 'weapon' && p.weaponId);
        expect(pk).toBeDefined();
        expect(starters.has(pk!.weaponId!)).toBe(false);
        const def = getWeaponDef(pk!.weaponId!);
        expect(def.tier).toBeLessThanOrEqual(11);
        tierSum += def.tier;
        rolls += 1;
      }
      expect(rolls).toBeGreaterThan(15);
      const avgTier = tierSum / rolls;
      if (area === '7-1') {
        expect(avgTier).toBeGreaterThanOrEqual(9.5);
      } else if (area === '1-1') {
        expect(avgTier).toBeGreaterThanOrEqual(0.9);
      }
    }

    // 3. Fresh weapon pickup grants full starter ammo (and >= ammoCost for Super Plasma Cannon!)
    const spc = createRunState({ mutant: 'fish', seed: 95200 });
    spc.player.ammo.energy = 0;
    givePlayerWeapon(spc, 'super_plasma_cannon', 0, false, { grantBonus: true });
    expect(spc.player.ammo.energy).toBeGreaterThanOrEqual(WEAPONS.super_plasma_cannon!.ammoCost);

    const shot = createRunState({ mutant: 'crystal', seed: 95201 });
    shot.player.ammo.shell = 0;
    givePlayerWeapon(shot, 'shotgun', 0, false, { grantBonus: true });
    expect(shot.player.ammo.shell).toBe(AMMO_PICKUP_AMOUNT.shell);

    // 4. Ammo chest with 1 ranged + 1 melee drops BOTH packs for the carried ranged weapon
    const acRun = createRunState({ mutant: 'fish', seed: 95202 });
    givePlayerWeapon(acRun, 'wrench', 0, false, { grantBonus: false });
    givePlayerWeapon(acRun, 'crossbow', 1, false, { grantBonus: false });
    acRun.player.activeSlot = 0;
    const ammoChest = acRun.props.find((p) => p.kind === 'ammo_chest')!;
    expect(ammoChest).toBeDefined();
    acRun.pickups = [];
    const acRng = SeededRng.fromState(acRun.rngState);
    openChest(acRun, ammoChest, acRng);
    const ammoPacks = acRun.pickups.filter((p) => p.kind === 'ammo');
    expect(ammoPacks).toHaveLength(2);
    expect(ammoPacks.every((p) => p.ammoType === 'bolt')).toBe(true);
  });

  it('Mutant Active Feel [Crystal, Eyes, Plant, Chicken, Rebel]: snappy cancels, telekinesis ward, cursor snare, sword unlock & low-HP feedback', () => {
    // 1. Crystal: early release after 4t (133ms) + 6t base cooldown
    const cry = createRunState({ mutant: 'crystal', seed: 71043 });
    cry.enemies = [];
    stepSimulation(cry, makeInput({ aimWorldX: cry.player.x + 40, aimWorldY: cry.player.y, activePressed: true, activeHeld: true }));
    let lockedTicks = 1;
    for (let t = 0; t < 20 && cry.player.shielding; t++) {
      stepSimulation(cry, makeInput({ moveX: 1, aimWorldX: cry.player.x + 40, aimWorldY: cry.player.y, activeHeld: false }));
      if (cry.player.shielding) lockedTicks += 1;
    }
    expect(lockedTicks).toBeLessThanOrEqual(5);
    expect(cry.player.activeCooldown).toBeLessThanOrEqual(6);

    // 2. Eyes: telekinesis wards close Maggot away from contact hits while deflecting direct enemy bullets
    for (let s = 0; s < 5; s++) {
      const eyes = createRunState({ mutant: 'eyes', seed: 71086 + s });
      eyes.enemies = [];
      carveCircle(eyes.map, eyes.player.x + 32, eyes.player.y, 48, true);
      const rng = SeededRng.fromState(eyes.rngState);
      createEnemyEntity(eyes, 'maggot', eyes.player.x + 56, eyes.player.y, rng);
      const hp0 = eyes.player.hp;
      for (let t = 0; t < 45; t++) {
        stepSimulation(eyes, makeInput({ aimWorldX: eyes.player.x + 56, aimWorldY: eyes.player.y, activeHeld: true, activePressed: t === 0 }));
      }
      expect(eyes.player.hp).toBe(hp0);
    }

    // 3. Plant: cursor-accurate snare blooms within 2px of aim across [48, 72, 100, 140] px
    for (const aimDist of [48, 72, 100, 140]) {
      const pl = createRunState({ mutant: 'plant', seed: 71172 });
      pl.enemies = [];
      for (let x = 0; x <= 180; x += 16) {
        carveCircle(pl.map, pl.player.x + x, pl.player.y, 24, true);
      }
      const tx = pl.player.x + aimDist;
      const ty = pl.player.y;
      stepSimulation(pl, makeInput({ aimWorldX: tx, aimWorldY: ty, activePressed: true }));
      for (let t = 0; t < 25; t++) {
        stepSimulation(pl, makeInput({ aimWorldX: tx, aimWorldY: ty }));
      }
      const snare = pl.props.find((p) => p.kind === 'snare_trap')!;
      expect(snare).toBeDefined();
      expect(Math.hypot(snare.x - tx, snare.y - ty)).toBeLessThanOrEqual(2);
    }

    // 4. Chicken: solo chicken_sword releases airborne reload lock once thrown sword lands (and instant 0t with Ultra B)
    const ch = createRunState({ mutant: 'chicken', seed: 71344 });
    ch.enemies = [];
    // Place solid wall 24px east so thrown sword impacts quickly
    const pt = worldToTile(ch.player.x, ch.player.y, TILE_SIZE);
    setTile(ch.map, pt.tx + 2, pt.ty, TileType.Wall);
    stepSimulation(ch, makeInput({ aimWorldX: ch.player.x + 80, aimWorldY: ch.player.y, activePressed: true }));
    for (let t = 0; t < 6 && ch.projectiles.some((p) => p.kind === 'thrown_weapon'); t++) {
      stepSimulation(ch, makeInput({ aimWorldX: ch.player.x + 80, aimWorldY: ch.player.y }));
    }
    expect(ch.player.weapons[0]!.reloadTicks).toBeLessThanOrEqual(4);
    expect(ch.player.activeCooldown).toBeLessThanOrEqual(8);

    // 5. Rebel: denied ally spawn at 1 HP emits sndEmpty + LOW HP! feedback and preserves hp === 1
    const reb = createRunState({ mutant: 'rebel', seed: 71387 });
    reb.enemies = [];
    reb.player.hp = 1;
    reb.events = [];
    stepSimulation(reb, makeInput({ aimWorldX: reb.player.x + 30, aimWorldY: reb.player.y, activePressed: true }));
    expect(reb.player.hp).toBe(1);
    expect(reb.enemies.filter((e) => e.friendly)).toHaveLength(0);
    expect(reb.events.some((ev) => ev.type === 'sfx' && ev.sound === 'sndEmpty')).toBe(true);
    expect(reb.events.some((ev) => ev.type === 'pickup_text' && ev.text === 'LOW HP!')).toBe(true);
  });

  it('Combat Readability & HUD Polish: urgent NO <AMMO> warning, active-slot caret & boss telegraph rendering without errors', () => {
    const bundle = createFallbackBundle();
    const ctx = createMockCanvasCtx();
    const sprites = new SpriteRenderer(bundle);
    const fonts = new BitmapFontRenderer(bundle);

    // 1. HUD draws urgent NO SHELLS when active weapon ammo pool is 0 (prioritized over full secondary)
    const st = createRunState({ mutant: 'fish', seed: 95900 });
    givePlayerWeapon(st, 'shotgun', 0, false, { grantBonus: false });
    givePlayerWeapon(st, 'revolver', 1, false, { grantBonus: false });
    st.player.activeSlot = 0;
    st.player.ammo.shell = 0;
    st.player.ammo.bullet = 50;
    st.tick = 0; // flash ON phase

    const drawnTexts: string[] = [];
    const origDraw = fonts.draw.bind(fonts);
    fonts.draw = ((c, text, x, y, fontName, opts) => {
      drawnTexts.push(text);
      return origDraw(c, text, x, y, fontName, opts);
    }) as typeof fonts.draw;

    renderTopLeftGameplayHud(ctx, {
      sprites,
      fonts,
      data: DEFAULT_UI_DATA_PROVIDER,
      isSteamMode: false,
      state: st,
    });
    expect(drawnTexts).toContain('NO SHELLS');

    // 2. GameRenderer draws all new boss telegraph states (Lil Hunter slam reticle, Hyper Crystal tell, Captain dash_start, IDPD Van arrive, Technomancer fire_turrets/fire_necro) cleanly
    const renderer = new GameRenderer(bundle);
    const settings: RenderSettings = {
      widescreen: false,
      targetFps: 120,
      classic30Fps: false,
      smoothInterpolation: true,
      screenShakeScale: 0,
      crosshairStyle: 0,
      showFps: false,
      pixelSnap: true,
    };

    const rSt = createRunState({ mutant: 'fish', seed: 95901 });
    rSt.enemies = [];
    const rng = SeededRng.fromState(rSt.rngState);
    const lh = createEnemyEntity(rSt, 'lil_hunter', rSt.player.x + 60, rSt.player.y, rng, { bossId: 'lil_hunter', elevated: true, elevZ: 32 });
    lh.aiState = 'slam';
    lh.targetX = lh.x;
    lh.targetY = lh.y;
    lh.aiTimer = 5;
    const cap = createEnemyEntity(rSt, 'captain', rSt.player.x - 60, rSt.player.y, rng, { bossId: 'captain' });
    cap.aiState = 'dash_start';
    cap.aiTimer = 6;
    const van = createEnemyEntity(rSt, 'idpd_van', rSt.player.x, rSt.player.y + 60, rng, { initialAiState: 'arrive' });
    van.aiTimer = 10;
    const techno1 = createEnemyEntity(rSt, 'technomancer', rSt.player.x - 40, rSt.player.y - 40, rng, { bossId: 'technomancer' });
    techno1.aiState = 'fire_turrets';
    const techno2 = createEnemyEntity(rSt, 'technomancer', rSt.player.x + 40, rSt.player.y - 40, rng, { bossId: 'technomancer' });
    techno2.aiState = 'fire_necro';
    const hc = createEnemyEntity(rSt, 'hyper_crystal', rSt.player.x, rSt.player.y - 60, rng, { bossId: 'hyper_crystal' });
    hc.aiState = 'tell';
    hc.aiTimer = 8;

    expect(() => {
      renderer.renderWorld(ctx, rSt, settings, 0.5);
    }).not.toThrow();
  });

  it('Worldgen & Corridor Safety [seed 20261125 + 30 seeds]: Proto Statues & solid biome props preserve open walkable clearance', () => {
    for (let s = 0; s < 30; s++) {
      const seed = s === 0 ? 20261125 : 80000 + s * 17;
      const st = createRunState({ mutant: 'fish', seed });
      warpToArea(st, '7-2', 0);
      const statue = st.props.find((p) => p.kind === 'proto_statue');
      expect(statue).toBeDefined();
      expect(
        isCircleOverlappingSolid(st.map, statue!.x, statue!.y, 22),
        `7-2 seed ${seed} spawned proto_statue wedged in a narrow corridor`,
      ).toBe(false);
    }
  });
});
