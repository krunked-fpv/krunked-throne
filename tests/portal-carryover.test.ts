import { describe, expect, it } from 'vitest';
import {
  PORTAL_CARRYOVER_MAX_PICKUPS,
  PORTAL_CARRYOVER_MAX_WEAPONS,
  PORTAL_CARRYOVER_PICKUP_GRACE_TICKS,
  PORTAL_CARRYOVER_WEAPON_GRACE_TICKS,
  PORTAL_PULL_TICKS,
  PORTAL_WARP_BEAT_TICKS,
  PORTAL_WARP_TICKS,
  TILE_SIZE,
  TileType,
  type AreaCode,
  type InputFrame,
  type SimState,
} from '@/contracts';
import {
  SeededRng,
  allocEntityId,
  hashSimState,
  isCircleOverlappingSolid,
  isWorldSolid,
  setTile,
  worldToTile,
} from '@/sim/core';
import { applyDamageToPlayer, spawnPickup } from '@/sim/combat';
import { createRunState } from '@/sim/entities';
import { stepSimulation, warpToArea } from '@/sim/ai';
import { computePortalGeneratingPercent, formatPortalAreaCallout } from '@/ui';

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

function clearChamber(state: SimState, cx = state.player.x, cy = state.player.y, radiusTiles = 5): void {
  const { tx: ptx, ty: pty } = worldToTile(cx, cy, state.map.tileSize);
  for (let ty = pty - radiusTiles; ty <= pty + radiusTiles; ty++) {
    for (let tx = ptx - radiusTiles; tx <= ptx + radiusTiles; tx++) {
      setTile(state.map, tx, ty, TileType.Floor);
    }
  }
}

function openPortalAt(
  state: SimState,
  x: number,
  y: number,
  targetArea: AreaCode,
  nextLoop = state.loop,
): void {
  state.enemies = [];
  state.boss = null;
  state.portal.active = true;
  state.portal.x = x;
  state.portal.y = y;
  state.portal.radius = 18;
  state.portal.timer = 0;
  state.portal.entered = false;
  state.portal.enterTicks = 0;
  state.portal.carved = false;
  state.portal.targetArea = targetArea;
  state.portal.nextLoop = nextLoop;
}

function assertAllPickupsWalkableAndFinite(state: SimState, minTiles = 0.85, maxTiles = 2.65): void {
  const ts = state.map.tileSize || TILE_SIZE;
  for (const pk of state.pickups) {
    expect(Number.isFinite(pk.x)).toBe(true);
    expect(Number.isFinite(pk.y)).toBe(true);
    expect(Number.isFinite(pk.vx)).toBe(true);
    expect(Number.isFinite(pk.vy)).toBe(true);
    expect(isWorldSolid(state.map, pk.x, pk.y)).toBe(false);
    expect(isCircleOverlappingSolid(state.map, pk.x, pk.y, 3.5)).toBe(false);
    const dist = Math.hypot(pk.x - state.map.spawnX, pk.y - state.map.spawnY);
    expect(dist).toBeGreaterThanOrEqual(ts * minTiles);
    expect(dist).toBeLessThanOrEqual(ts * maxTiles);
  }
}

describe('portal transition timing & suction carryover', () => {
  it('completes the extended 68-tick portal transition cleanly with zero softlocks or input lockups', () => {
    expect(PORTAL_PULL_TICKS).toBeGreaterThanOrEqual(38);
    expect(PORTAL_PULL_TICKS).toBeLessThanOrEqual(48);
    expect(PORTAL_WARP_BEAT_TICKS).toBeGreaterThanOrEqual(24);
    expect(PORTAL_WARP_BEAT_TICKS).toBeLessThanOrEqual(30);
    expect(PORTAL_WARP_TICKS).toBe(PORTAL_PULL_TICKS + PORTAL_WARP_BEAT_TICKS);

    const state = createRunState({ mutant: 'fish', seed: 20260401 });
    state.player.godMode = true;
    clearChamber(state);
    openPortalAt(state, state.player.x, state.player.y, '2-1', 0);

    // Tick 1 captures the player into portal_transition
    stepSimulation(state, makeInput());
    expect(state.phase).toBe('portal_transition');
    expect(state.portal.entered).toBe(true);
    expect(state.portalTransitionTicks).toBe(1);

    // Stay smoothly in portal_transition across the full pull-in + warp beat
    for (let t = 2; t < PORTAL_WARP_TICKS; t++) {
      stepSimulation(state, makeInput({ moveX: 1, fireHeld: true }));
      expect(state.phase).toBe('portal_transition');
      expect(state.areaCode).toBe('1-1');
    }
    expect(state.portalTransitionTicks).toBe(PORTAL_WARP_TICKS - 1);

    // Final warp tick loads destination area cleanly and returns control to 'playing'
    stepSimulation(state, makeInput());
    expect(state.phase).toBe('playing');
    expect(state.areaCode).toBe('2-1');
    expect(state.portal.active).toBe(false);
    expect(state.portal.entered).toBe(false);
    expect(state.portalTransitionTicks).toBe(0);

    // Verify zero input lockup: player can immediately move & aim on the next floor
    clearChamber(state);
    const xBefore = state.player.x;
    for (let i = 0; i < 6; i++) {
      stepSimulation(state, makeInput({ moveX: 1, aimWorldX: state.player.x + 48, aimWorldY: state.player.y }));
    }
    expect(state.player.x).toBeGreaterThan(xBefore + 4);
    expect(Number.isFinite(state.player.x)).toBe(true);
    expect(Number.isFinite(state.player.y)).toBe(true);

    // Verify warp beat HUD helpers match destination area titles and 0..100% ramp
    expect(computePortalGeneratingPercent(0)).toBe(0);
    expect(computePortalGeneratingPercent(PORTAL_PULL_TICKS - 1)).toBe(0);
    expect(computePortalGeneratingPercent(PORTAL_PULL_TICKS)).toBe(0);
    expect(computePortalGeneratingPercent(PORTAL_PULL_TICKS + Math.floor(PORTAL_WARP_BEAT_TICKS / 2))).toBe(50);
    expect(computePortalGeneratingPercent(PORTAL_WARP_TICKS)).toBe(100);
    expect(formatPortalAreaCallout('2-1', 'Sewers', 0)).toBe('2-1 SEWERS');
    expect(formatPortalAreaCallout('3-1', 'Scrapyard', 0)).toBe('3-1 SCRAPYARD');
    expect(formatPortalAreaCallout('1-1', 'Desert', 1)).toBe('L1 1-1 DESERT');
  });

  it('carries dropped weapons (normal/cursed/golden), ammo, medkits, and rads onto walkable tiles with scatter & 12-tick weapon/pickup grace', () => {
    const state = createRunState({ mutant: 'fish', seed: 912345 });
    state.player.godMode = true;
    clearChamber(state);

    const px = state.player.x;
    const py = state.player.y;
    openPortalAt(state, px, py, '1-2', 0);

    // Drop a variety of loose items inside the portal suction zone (outside player touch range so player doesn't eat them)
    spawnPickup(state, 'weapon', px + 44, py - 8, {
      weaponId: 'shotgun',
      value: 1, // fresh weapon drop (grants bonus ammo on pickup)
    });
    spawnPickup(state, 'weapon', px - 46, py + 6, {
      weaponId: 'laser_pistol',
      cursed: true,
      value: 0, // player-dropped weapon (no extra ammo)
    });
    spawnPickup(state, 'weapon', px + 14, py + 48, {
      weaponId: 'golden_wrench',
      golden: true,
      value: 1,
    });
    spawnPickup(state, 'ammo', px - 42, py - 24, { ammoType: 'shell', value: 12 });
    spawnPickup(state, 'cursed_ammo', px + 48, py + 24, { ammoType: 'energy', value: 14 });
    spawnPickup(state, 'hp', px - 18, py - 48, { value: 2 });
    spawnPickup(state, 'rad', px + 52, py - 34, { value: 1 });
    spawnPickup(state, 'big_rad', px - 54, py + 28, { value: 10 });

    // Enter portal & complete transition
    for (let t = 0; t < PORTAL_WARP_TICKS + 2 && state.areaCode === '1-1'; t++) {
      stepSimulation(state, makeInput());
    }

    expect(state.areaCode).toBe('1-2');
    expect(state.phase).toBe('playing');
    expect(state.portalCarryover?.weapons ?? []).toHaveLength(0);
    expect(state.portalCarryover?.pickups ?? []).toHaveLength(0);

    // Verify every carried item arrived intact!
    const weapons = state.pickups.filter((pk) => pk.kind === 'weapon');
    const shotgun = weapons.find((w) => w.weaponId === 'shotgun');
    const cursedLaser = weapons.find((w) => w.weaponId === 'laser_pistol');
    const goldenWrench = weapons.find((w) => w.weaponId === 'golden_wrench');
    expect(shotgun).toBeDefined();
    expect(shotgun?.value).toBe(1);
    expect(shotgun?.cursed).toBeFalsy();
    expect(cursedLaser).toBeDefined();
    expect(cursedLaser?.cursed).toBe(true);
    expect(cursedLaser?.value).toBe(0);
    expect(goldenWrench).toBeDefined();
    expect(goldenWrench?.golden).toBe(true);

    const shellsAmmo = state.pickups.find((pk) => pk.kind === 'ammo' && pk.ammoType === 'shell');
    const cursedAmmo = state.pickups.find((pk) => pk.kind === 'cursed_ammo' && pk.ammoType === 'energy');
    const medkit = state.pickups.find((pk) => pk.kind === 'hp');
    const smallRad = state.pickups.find((pk) => pk.kind === 'rad');
    const bigRad = state.pickups.find((pk) => pk.kind === 'big_rad');
    expect(shellsAmmo?.value).toBe(12);
    expect(cursedAmmo?.value).toBe(14);
    expect(medkit?.value).toBe(2);
    expect(smallRad?.value).toBe(1);
    expect(bigRad?.value).toBe(10);

    // Every arrived item must spawn on guaranteed walkable floor within 1–2.5 tiles and have outward scatter + 12-tick grace!
    expect(PORTAL_CARRYOVER_WEAPON_GRACE_TICKS).toBe(12);
    expect(PORTAL_CARRYOVER_PICKUP_GRACE_TICKS).toBe(12);
    assertAllPickupsWalkableAndFinite(state, 0.9, 2.55);
    for (const w of weapons) {
      expect(w.pickupGraceTicks).toBe(PORTAL_CARRYOVER_WEAPON_GRACE_TICKS);
      expect(Math.hypot(w.vx, w.vy)).toBeGreaterThan(0.2);
    }
    for (const pk of state.pickups) {
      if (pk.kind !== 'weapon') {
        expect(pk.pickupGraceTicks).toBe(PORTAL_CARRYOVER_PICKUP_GRACE_TICKS);
        expect(Math.hypot(pk.vx, pk.vy)).toBeGreaterThan(0.2);
      }
    }

    // Record initial positions to verify outward pop-out scatter & 12-tick pickup grace for BOTH weapons and non-weapon pickups
    const initialShotgunPos = { x: shotgun!.x, y: shotgun!.y };
    const heldBefore = state.player.weapons[0]!.weaponId;
    state.player.hp = Math.max(1, state.player.maxHp - 4);
    const hpBeforeGrace = state.player.hp;
    const shellsBeforeGrace = state.player.ammo.shell;
    const radsBeforeGrace = state.player.rads;

    // Move player directly onto the carried shotgun, ammo, medkit, and rad during all 12 grace ticks:
    // MUST NOT overwrite held gun and MUST NOT prematurely auto-collect ammo, medkits, or rads!
    for (let t = 0; t < PORTAL_CARRYOVER_WEAPON_GRACE_TICKS; t++) {
      // Keep non-weapon pickups overlapping the player during grace to prove grace blocks collection for all 12 ticks
      shellsAmmo!.x = shotgun!.x;
      shellsAmmo!.y = shotgun!.y;
      medkit!.x = shotgun!.x;
      medkit!.y = shotgun!.y;
      smallRad!.x = shotgun!.x;
      smallRad!.y = shotgun!.y;
      state.player.x = shotgun!.x;
      state.player.y = shotgun!.y;
      stepSimulation(state, makeInput({ pickupPressed: true }));
      expect(state.player.weapons[0]!.weaponId).toBe(heldBefore);
      expect(state.player.weapons[1]).toBeNull();
      expect(state.player.ammo.shell).toBe(shellsBeforeGrace);
      expect(state.player.hp).toBe(hpBeforeGrace);
      expect(state.player.rads).toBe(radsBeforeGrace);
      expect(state.pickups).toContain(shellsAmmo);
      expect(state.pickups).toContain(medkit);
      expect(state.pickups).toContain(smallRad);
    }
    expect(shotgun!.pickupGraceTicks).toBe(0);
    expect(shellsAmmo!.pickupGraceTicks).toBe(0);
    expect(medkit!.pickupGraceTicks).toBe(0);
    expect(smallRad!.pickupGraceTicks).toBe(0);

    // Verify scatter moved the weapon onto walkable floor (never inside walls)
    const movedDist = Math.hypot(shotgun!.x - initialShotgunPos.x, shotgun!.y - initialShotgunPos.y);
    expect(movedDist).toBeGreaterThan(2);
    expect(isWorldSolid(state.map, shotgun!.x, shotgun!.y)).toBe(false);

    // On tick 13 (after 12-tick grace expires), overlapping collects ammo/medkit/rad and pressing [E] picks up the shotgun!
    shellsAmmo!.x = shotgun!.x;
    shellsAmmo!.y = shotgun!.y;
    medkit!.x = shotgun!.x;
    medkit!.y = shotgun!.y;
    smallRad!.x = shotgun!.x;
    smallRad!.y = shotgun!.y;
    state.player.x = shotgun!.x;
    state.player.y = shotgun!.y;
    stepSimulation(state, makeInput({ pickupPressed: true }));
    expect(state.player.weapons[1]?.weaponId ?? state.player.weapons[0]?.weaponId).toBe('shotgun');
    expect(state.player.ammo.shell).toBeGreaterThan(shellsBeforeGrace);
    expect(state.player.hp).toBeGreaterThan(hpBeforeGrace);
    expect(state.player.rads).toBeGreaterThan(radsBeforeGrace);
  });

  it('pops unopened chests pulled into the portal core into carryover without vacuuming distant rad canisters, and enforces safety caps', () => {
    const state = createRunState({ mutant: 'fish', seed: 551122 });
    state.player.godMode = true;
    clearChamber(state);
    state.props = [];

    const px = state.player.x;
    const py = state.player.y;
    openPortalAt(state, px, py, '1-2', 0);

    // Chests placed within chest-pull range so the vortex drags them into the portal core
    state.props.push(
      {
        id: allocEntityId(state),
        kind: 'weapon_chest',
        x: px + 26,
        y: py,
        radius: 8,
        hp: 10,
        maxHp: 10,
        solid: false,
        opened: false,
        hurtFlashTicks: 0,
        sprite: 'sprWeaponChest',
        openSprite: 'sprWeaponChestOpen',
      },
      {
        id: allocEntityId(state),
        kind: 'ammo_chest',
        x: px - 26,
        y: py,
        radius: 8,
        hp: 10,
        maxHp: 10,
        solid: false,
        opened: false,
        hurtFlashTicks: 0,
        sprite: 'sprAmmoChest',
        openSprite: 'sprAmmoChestOpen',
      },
      // Rad canister already overlapping the portal core -> pops rads into carryover
      {
        id: allocEntityId(state),
        kind: 'rad_canister',
        x: px + 8,
        y: py,
        radius: 8,
        hp: 10,
        maxHp: 10,
        solid: false,
        opened: false,
        hurtFlashTicks: 0,
        sprite: 'sprRadChest',
        openSprite: 'sprRadChestOpen',
      },
      // Distant untouched rad canister -> MUST stay intact for Horror radCanisterSkipStreak parity!
      {
        id: allocEntityId(state),
        kind: 'rad_canister',
        x: px + 60,
        y: py,
        radius: 8,
        hp: 10,
        maxHp: 10,
        solid: false,
        opened: false,
        hurtFlashTicks: 0,
        sprite: 'sprRadChest',
        openSprite: 'sprRadChestOpen',
      },
    );

    for (let t = 0; t < PORTAL_WARP_TICKS + 2 && state.areaCode === '1-1'; t++) {
      stepSimulation(state, makeInput());
    }

    expect(state.areaCode).toBe('1-2');
    expect(state.radCanisterSkipStreak).toBe(1);
    const arrivedWeapons = state.pickups.filter((pk) => pk.kind === 'weapon');
    const arrivedAmmo = state.pickups.filter((pk) => pk.kind === 'ammo');
    const arrivedRads = state.pickups.filter((pk) => pk.kind === 'rad' || pk.kind === 'big_rad');
    expect(arrivedWeapons.length).toBeGreaterThanOrEqual(1);
    expect(arrivedAmmo.length).toBeGreaterThanOrEqual(1);
    expect(arrivedRads.length).toBeGreaterThanOrEqual(1);
    assertAllPickupsWalkableAndFinite(state, 0.9, 2.6);

    // Safety cap stress test (Loop 3 flood: 16 weapons + 40 pickups -> capped cleanly at 10 weapons + 24 pickups!)
    const floodState = createRunState({ mutant: 'fish', seed: 778899 });
    floodState.player.godMode = true;
    clearChamber(floodState);
    const fx = floodState.player.x;
    const fy = floodState.player.y;
    openPortalAt(floodState, fx, fy, '1-2', 3);

    for (let i = 0; i < 16; i++) {
      const ang = (i / 16) * Math.PI * 2;
      spawnPickup(floodState, 'weapon', fx + Math.cos(ang) * 42, fy + Math.sin(ang) * 42, {
        weaponId: i % 2 === 0 ? 'shotgun' : 'assault_rifle',
      });
    }
    for (let i = 0; i < 40; i++) {
      const ang = (i / 40) * Math.PI * 2;
      spawnPickup(floodState, i < 10 ? 'ammo' : 'rad', fx + Math.cos(ang) * 56, fy + Math.sin(ang) * 56, {
        ammoType: 'bullet',
        value: i < 10 ? 16 : 2,
      });
    }

    for (let t = 0; t < PORTAL_WARP_TICKS + 2 && floodState.areaCode === '1-1'; t++) {
      stepSimulation(floodState, makeInput());
    }

    expect(floodState.areaCode).toBe('1-2');
    expect(floodState.loop).toBe(3);
    const cappedWeapons = floodState.pickups.filter((pk) => pk.kind === 'weapon');
    const cappedPickups = floodState.pickups.filter((pk) => pk.kind !== 'weapon');
    expect(cappedWeapons.length).toBe(PORTAL_CARRYOVER_MAX_WEAPONS);
    expect(cappedPickups.length).toBe(PORTAL_CARRYOVER_MAX_PICKUPS);
    assertAllPickupsWalkableAndFinite(floodState, 0.85, 2.65);
  });

  it('carries items across secret areas, Loop transitions, and mutation picks, stays deterministic, and resets on New Run / Game Over / F9 debug warp', () => {
    const runCarryoverTransition = (targetArea: AreaCode, nextLoop: number, seed: number): SimState => {
      const st = createRunState({ mutant: 'fish', seed });
      st.player.godMode = true;
      clearChamber(st);
      const x = st.player.x;
      const y = st.player.y;
      openPortalAt(st, x, y, targetArea, nextLoop);
      spawnPickup(st, 'weapon', x + 40, y, { weaponId: 'crossbow', value: 1 });
      spawnPickup(st, 'hp', x - 40, y, { value: 2 });
      spawnPickup(st, 'ammo', x, y + 42, { ammoType: 'bolt', value: 6 });

      for (let t = 0; t < PORTAL_WARP_TICKS + 4 && st.areaCode === '1-1'; t++) {
        stepSimulation(st, makeInput());
      }
      return st;
    };

    // 1. Secret area (1-? Oasis) + determinism verification
    const secretA = runCarryoverTransition('1-?', 0, 314159);
    const secretB = runCarryoverTransition('1-?', 0, 314159);
    expect(secretA.areaCode).toBe('1-?');
    expect(secretA.pickups.some((pk) => pk.kind === 'weapon' && pk.weaponId === 'crossbow')).toBe(true);
    expect(secretA.pickups.some((pk) => pk.kind === 'hp' && pk.value === 2)).toBe(true);
    expect(secretA.pickups.some((pk) => pk.kind === 'ammo' && pk.ammoType === 'bolt')).toBe(true);
    assertAllPickupsWalkableAndFinite(secretA, 0.85, 2.65);
    expect(hashSimState(secretA)).toBe(hashSimState(secretB));

    // 2. Crown Vault secret area
    const vaultState = runCarryoverTransition('vault', 0, 271828);
    expect(vaultState.areaCode).toBe('vault');
    expect(vaultState.pickups.some((pk) => pk.kind === 'weapon' && pk.weaponId === 'crossbow')).toBe(true);
    assertAllPickupsWalkableAndFinite(vaultState, 0.85, 2.65);

    // 3. Loop transition (0-1 -> 1-1 @ Loop 1) + survives intermediate mutation_select!
    const loopState = createRunState({ mutant: 'fish', seed: 161803 });
    warpToArea(loopState, '0-1', 0);
    loopState.player.godMode = true;
    loopState.pendingLevelUps = 1;
    clearChamber(loopState);
    openPortalAt(loopState, loopState.player.x, loopState.player.y, '1-1', 1);
    spawnPickup(loopState, 'weapon', loopState.player.x + 38, loopState.player.y, {
      weaponId: 'plasma_cannon',
      value: 1,
    });
    spawnPickup(loopState, 'big_rad', loopState.player.x - 38, loopState.player.y, { value: 10 });

    for (
      let t = 0;
      t < PORTAL_WARP_TICKS + 4 && (loopState.phase === 'playing' || loopState.phase === 'portal_transition');
      t++
    ) {
      stepSimulation(loopState, makeInput());
    }
    expect(loopState.phase).toBe('mutation_select');
    expect(loopState.portalCarryover?.weapons.some((w) => w.weaponId === 'plasma_cannon')).toBe(true);

    // Selecting a mutation finishes the loop warp and spits out the carried items in L1 1-1!
    stepSimulation(loopState, makeInput({ selectIndex: 0 }));
    expect(loopState.phase).toBe('playing');
    expect(loopState.areaCode).toBe('1-1');
    expect(loopState.loop).toBe(1);
    expect(loopState.pickups.some((pk) => pk.kind === 'weapon' && pk.weaponId === 'plasma_cannon')).toBe(true);
    expect(loopState.pickups.some((pk) => pk.kind === 'big_rad' && pk.value === 10)).toBe(true);
    assertAllPickupsWalkableAndFinite(loopState, 0.85, 2.65);

    // 4. Clean reset on Game Over
    const deathState = createRunState({ mutant: 'fish', seed: 424242 });
    clearChamber(deathState);
    openPortalAt(deathState, deathState.player.x, deathState.player.y, '1-2', 0);
    spawnPickup(deathState, 'weapon', deathState.player.x + 12, deathState.player.y, { weaponId: 'shotgun' });
    for (let t = 0; t < 10; t++) {
      stepSimulation(deathState, makeInput());
    }
    expect((deathState.portalCarryover?.weapons.length ?? 0)).toBeGreaterThanOrEqual(1);
    applyDamageToPlayer(
      deathState,
      999,
      'BANDIT',
      'sprBanditIdle',
      SeededRng.fromState(deathState.rngState),
    );
    expect(deathState.phase).toBe('game_over');
    expect(deathState.portalCarryover?.weapons ?? []).toHaveLength(0);
    expect(deathState.portalCarryover?.pickups ?? []).toHaveLength(0);

    // 5. Clean reset on fresh New Run
    const freshRun = createRunState({ mutant: 'fish', seed: 424242 });
    expect(freshRun.portalCarryover?.weapons ?? []).toHaveLength(0);
    expect(freshRun.portalCarryover?.pickups ?? []).toHaveLength(0);
    expect(freshRun.pickups).toHaveLength(0);

    // 6. F9 debug warpToArea stays immediate (0 warp ticks) and clears stale carryover!
    const debugWarpState = createRunState({ mutant: 'fish', seed: 808080 });
    clearChamber(debugWarpState);
    openPortalAt(debugWarpState, debugWarpState.player.x, debugWarpState.player.y, '1-2', 0);
    spawnPickup(debugWarpState, 'weapon', debugWarpState.player.x + 10, debugWarpState.player.y, {
      weaponId: 'shotgun',
    });
    for (let t = 0; t < 10; t++) {
      stepSimulation(debugWarpState, makeInput());
    }
    expect((debugWarpState.portalCarryover?.weapons.length ?? 0)).toBeGreaterThanOrEqual(1);
    warpToArea(debugWarpState, '3-1', 0);
    expect(debugWarpState.areaCode).toBe('3-1');
    expect(debugWarpState.phase).toBe('playing');
    expect(debugWarpState.portalTransitionTicks).toBe(0);
    expect(debugWarpState.portalCarryover?.weapons ?? []).toHaveLength(0);
    expect(debugWarpState.pickups.some((pk) => pk.kind === 'weapon' && pk.weaponId === 'shotgun')).toBe(false);
  });
});
