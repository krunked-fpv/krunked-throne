import type {
  BiomeId,
  CasingEntity,
  EnemyEntity,
  InputFrame,
  MutantId,
  PickupEntity,
  PropKind,
  SimState,
  WeaponDef,
  WeaponSlotState,
  WorldMap,
} from '@/contracts';
import { AMMO_PICKUP_AMOUNT, MUTANTS, getWeaponDef } from '@/data';
import {
  SeededRng,
  allocEntityId,
  carveCircle,
  circleOverlap,
  clearPortalCarryover,
  emitEvent,
  findNearestFloor,
  hasLineOfSight,
  isCircleOverlappingSolid,
  isWorldSolid,
  moveCircleWithSlide,
  type SolidBox,
} from '@/sim/core';
import {
  addRads,
  createWeaponSlot,
  givePlayerWeapon,
  interactProtoChest,
  openChest,
  rollGunGunWeapon,
  triggerCribExitPortal,
} from '@/sim/progression/progression';
import {
  MINI_AMMO_PACK_SIZE,
  NON_MELEE_AMMO_TYPES,
  addAmmoToPool,
  applyDamageToEnemy,
  applyDamageToPlayer,
  getPlayerMoveSpeed,
  hasMutation,
  hasUltra,
  healPlayer,
  recordUnlock,
  spawnCasing,
  spawnExplosion,
  spawnFriendlyUnit,
  spawnFrogToxicGas,
  spawnPickup,
} from './helpers';
import { stepProjectiles } from './projectiles';

// Cylindrical/round solid props resolved via circle-vs-circle corner-gliding so players
// never dead-stop on phantom square corners while keeping props solid cover against fire.
const ROUND_SOLID_PROP_KINDS: ReadonlySet<PropKind> = new Set<PropKind>([
  'barrel',
  'toxic_barrel',
  'gold_barrel',
  'sewer_pipe',
  'pillar',
  'cactus',
  'tires',
  'torch',
  'water_plant',
  'water_mine',
  'snowman',
  'fire_trap',
  'vault_statue',
  'proto_statue',
]);

// Crisp retail-parity 30 Hz player traction constants (2 moving brake ticks -> full stop on tick 3, 1.82 px slide)
export const PLAYER_GROUND_ACCEL = 0.9;
export const PLAYER_GROUND_FRICTION = 0.34;
export const PLAYER_STICKY_ACCEL = 0.76;
export const PLAYER_STICKY_FRICTION = 0.3;
export const PLAYER_ICE_ACCEL = 0.3;
export const PLAYER_ICE_FRICTION = 0.85;
export const PLAYER_STOP_SPEED_SQ = 0.16;

// Tracks bonus free burst ticks per weapon slot (Y.V. Pop Pop/Brrrap stagger & Back 2 Bizniz)
const slotFreeBurstShots = new WeakMap<WeaponSlotState, number>();
const slotBurstInterval = new WeakMap<WeaponSlotState, number>();
const slotBurstJitter = new WeakMap<WeaponSlotState, number>();

// Per-enemy 4-tick Gamma Guts contact cooldown (never skipped due to bullet hurtFlashTicks!)
const gammaGutsLastTick = new WeakMap<EnemyEntity, number>();

interface PendingPortalBlast {
  x: number;
  y: number;
  radius: number;
  damage: number;
  delayTicks: number;
  hasTB: boolean;
  isFirst: boolean;
}

// Tracks Rogue's rolling delayed Portal Strike carpet per active map
const pendingPortalStrikes = new WeakMap<
  SimState,
  { mapRef: WorldMap; blasts: PendingPortalBlast[] }
>();

// Bug #1 Fix: tracks cursor drag strictly relative to Rogue + hold duration before allowing inside safeStandoff!
interface RogueAimState {
  startRelX: number;
  startRelY: number;
  holdTicks: number;
  dragged: boolean;
}
const rogueAimState = new WeakMap<SimState, RogueAimState>();

// Tracks Frog's persistent movement direction (CAN'T STAND STILL passive, bounces off walls!)
const frogMoveDir = new WeakMap<SimState, { x: number; y: number }>();

function getPendingPortalBlasts(state: SimState): PendingPortalBlast[] {
  let rec = pendingPortalStrikes.get(state);
  if (!rec || rec.mapRef !== state.map) {
    rec = { mapRef: state.map, blasts: [] };
    pendingPortalStrikes.set(state, rec);
  }
  return rec.blasts;
}

function queueRoguePortalStrike(
  state: SimState,
  startX: number,
  startY: number,
  angle: number,
  hasTB: boolean,
): void {
  const player = state.player;
  const superStrike = hasUltra(player, 'rogue_a');
  const blastCount = superStrike ? 6 : hasTB ? 5 : 4;
  const blastRadius = superStrike ? 46 : hasTB ? 38 : 30;
  const blastDamage = superStrike ? 54 : hasTB ? 42 : 34;

  const ts = state.map.tileSize || 16;
  const minX = ts * 2.5;
  const minY = ts * 2.5;
  const maxX = state.map.width * ts - ts * 2.5;
  const maxY = state.map.height * ts - ts * 2.5;

  const blasts = getPendingPortalBlasts(state);
  for (let b = 0; b < blastCount; b++) {
    const bx = Math.max(minX, Math.min(maxX, startX + Math.cos(angle) * (b * 24)));
    const by = Math.max(minY, Math.min(maxY, startY + Math.sin(angle) * (b * 24)));
    blasts.push({
      x: bx,
      y: by,
      radius: blastRadius,
      damage: blastDamage,
      delayTicks: 15 + b * 4,
      hasTB,
      isFirst: b === 0,
    });
  }

  emitEvent(state, {
    type: 'sfx',
    sound: 'sndPortalStrikeLoop',
    x: startX,
    y: startY,
  });
}

function stepPendingPortalStrikes(state: SimState, rng: SeededRng): void {
  const blasts = getPendingPortalBlasts(state);
  if (blasts.length === 0) return;

  for (let i = blasts.length - 1; i >= 0; i--) {
    const b = blasts[i]!;
    b.delayTicks -= 1;
    if (b.delayTicks > 0) {
      if (b.delayTicks % 2 === 0) {
        emitEvent(state, {
          type: 'particle',
          kind: 'portal_swirl',
          x: b.x,
          y: b.y,
          vx: 0,
          vy: 0,
          color: '#4ca6ff',
          size: Math.max(4, Math.round(b.radius * 0.2)),
          life: 6,
        });
      }
      continue;
    }
    blasts.splice(i, 1);
    spawnExplosion(state, b.x, b.y, b.radius, b.damage, 'player', rng, {
      carveWalls: true,
      clearsProjectiles: true,
      isRogue: true,
      selfDamage: true,
      cause: 'PORTAL STRIKE',
      killerSprite: 'sprRogueExplosion',
      sound: b.isFirst ? (b.hasTB ? 'sndPortalStrikeFireButt' : 'sndPortalStrikeFire') : '',
    });
  }
}

function casingKindForWeapon(wep: WeaponDef): CasingEntity['kind'] | null {
  // Only ballistic/explosive firearms eject casings (never melee, bolts, discs, flames, or energy!)
  if (
    wep.projectileKind === 'melee_slash' ||
    wep.projectileKind === 'bolt' ||
    wep.projectileKind === 'splinter' ||
    wep.projectileKind === 'toxic_bolt' ||
    wep.projectileKind === 'seeking_bolt' ||
    wep.projectileKind === 'disc' ||
    wep.projectileKind === 'laser' ||
    wep.projectileKind === 'plasma' ||
    wep.projectileKind === 'lightning' ||
    wep.projectileKind === 'flame'
  ) {
    return null;
  }
  switch (wep.ammoType) {
    case 'bullet':
      return 'bullet';
    case 'shell':
      return 'shell';
    case 'explosive':
      return 'debris';
    default:
      return null;
  }
}

function swapSoundForWeapon(wep: WeaponDef, cursed?: boolean): string {
  if (cursed || wep.cursed) return 'sndSwapCursed';
  if (wep.golden) return 'sndSwapGold';
  const id = wep.id;
  if (id === 'electric_guitar') return 'sndSwapElectricGuitar';
  if (id === 'guitar') return 'sndSwapGuitar';
  if (id === 'dragon') return 'sndSwapDragon';
  if (id === 'jackhammer' || id.includes('minigun') || id.includes('gatling')) return 'sndSwapMotorized';
  if (wep.projectileKind === 'flame' || id.includes('flame') || id.includes('flare')) return 'sndSwapFlame';
  if (wep.ammoType === 'bolt') return 'sndSwapBow';
  if (wep.ammoType === 'explosive') return 'sndSwapExplosive';
  if (wep.ammoType === 'energy') return 'sndSwapEnergy';
  if (wep.ammoType === 'shell') return 'sndSwapShotgun';
  if (wep.ammoType === 'melee') {
    if (
      id.includes('hammer') ||
      id.includes('shovel') ||
      id.includes('wrench') ||
      id.includes('screwdriver')
    ) {
      return 'sndSwapHammer';
    }
    return 'sndSwapSword';
  }
  if (wep.auto || wep.burstCount > 1 || id.includes('rifle') || id.includes('machinegun') || id.includes('smg')) {
    return 'sndSwapMachinegun';
  }
  return 'sndSwapPistol';
}

function reloadCompleteSoundForWeapon(wep: WeaponDef, hasLaserBrain: boolean): string | null {
  if (wep.projectileKind === 'melee_slash') return null;
  if (wep.ammoType === 'shell') return 'sndShotReload';
  if (wep.ammoType === 'bolt') return 'sndCrossReload';
  if (wep.ammoType === 'explosive') return 'sndNadeReload';
  if (wep.projectileKind === 'plasma') return hasLaserBrain ? 'sndPlasmaReloadUpg' : 'sndPlasmaReload';
  if (wep.projectileKind === 'lightning') return 'sndLightningReload';
  return null;
}

function footstepSoundForBiome(biome: BiomeId, mutant: MutantId, tick: number): string {
  const variant = 1 + (Math.floor(tick / 9) % 6);
  if (biome === 'sewers' || biome === 'pizza_sewers' || biome === 'oasis' || biome === 'jungle') {
    return `sndFootSlime${variant}`;
  }
  const mat =
    mutant === 'robot' || mutant === 'crystal'
      ? 'Met'
      : mutant === 'plant'
        ? 'Pla'
        : mutant === 'yv' || mutant === 'steroids' || mutant === 'rebel' || mutant === 'rogue'
          ? 'Sho'
          : 'Org';
  const surface =
    biome === 'scrapyard' || biome === 'labs' || biome === 'hq'
      ? 'Metal'
      : biome === 'desert' || biome === 'campfire' || biome === 'frozen_city'
        ? 'Sand'
        : 'Rock';
  return `sndFoot${mat}${surface}${variant}`;
}

function computeEffectiveReload(state: SimState, baseReload: number): number {
  const player = state.player;
  let mult = 1.0;

  // Y.V. passive: +20% fire rate; Ima Gun God (yv_a): additional +40%
  if (player.mutant === 'yv') {
    mult *= 0.8;
    if (hasUltra(player, 'yv_a')) {
      mult *= 0.6;
    }
  }

  // Stress: Wiki §4.2 exact formula reload *= (0.2 + 0.8 * (hp / maxHp))
  if (hasMutation(player, 'stress') && player.maxHp > 0) {
    const hpRatio = Math.max(0, Math.min(1, player.hp / player.maxHp));
    mult *= 0.2 + 0.8 * hpRatio;
  }

  return Math.max(1, Math.round(baseReload * mult));
}

function computeSpreadRad(state: SimState, spreadDeg: number): number {
  let deg = spreadDeg;
  if (state.player.mutant === 'steroids') deg *= 1.55;
  if (state.player.mutant === 'skeleton') deg *= 1.5;
  if (hasMutation(state.player, 'eagle_eyes')) deg *= 0.35;
  return (deg * Math.PI) / 180;
}

function spawnWeaponShot(
  state: SimState,
  slotState: WeaponSlotState,
  wep: WeaponDef,
  aimAngle: number,
  rng: SeededRng,
): void {
  const player = state.player;
  const spreadRad = computeSpreadRad(state, wep.spreadDeg);
  const hasLaserBrain = hasMutation(player, 'laser_brain');
  const hasLongArms = hasMutation(player, 'long_arms');
  const hasShotgunShoulders = hasMutation(player, 'shotgun_shoulders');

  const isEnergy =
    wep.ammoType === 'energy' ||
    wep.projectileKind === 'laser' ||
    wep.projectileKind === 'plasma' ||
    wep.projectileKind === 'lightning';
  const damageMult = isEnergy && hasLaserBrain ? 1.35 : 1.0;

  // Gun Gun: spends 40 energy and shoots a random weapon pickup at difficulty + 10 (Skeleton B-skin unlock!)
  if (wep.id === 'gun_gun') {
    const rolled = rollGunGunWeapon(state, rng);
    const rolledDef = getWeaponDef(rolled.weaponId);
    const dropPos = findNearestFloor(
      state.map,
      player.x + Math.cos(aimAngle) * 14,
      player.y + Math.sin(aimAngle) * 14,
      6,
    );
    spawnPickup(
      state,
      'weapon',
      dropPos.x,
      dropPos.y,
      {
        weaponId: rolledDef.id,
        cursed: rolled.cursed,
        value: 1,
        vx: Math.cos(aimAngle) * 5.2,
        vy: Math.sin(aimAngle) * 5.2,
      },
      rng,
    );
    if (player.mutant === 'skeleton') {
      recordUnlock(state, 'bskin_skeleton');
    }
    emitEvent(state, {
      type: 'particle',
      kind: 'spark',
      x: player.x + Math.cos(aimAngle) * 10,
      y: player.y + Math.sin(aimAngle) * 10,
      vx: Math.cos(aimAngle) * 1.5,
      vy: Math.sin(aimAngle) * 1.5,
      color: '#ffe066',
      size: 14,
      life: 8,
      sprite: 'sprGunGunFire',
    });
    slotState.kickOffset = Math.min(8, wep.kick * 1.4);
    slotState.lastFiredTick = state.tick;
    state.stats.shotsFired += 1;
    emitEvent(state, { type: 'sfx', sound: wep.fireSound, x: player.x, y: player.y, pitchJitter: 0.08 });
    emitEvent(state, {
      type: 'shake',
      trauma: wep.shake,
      dirX: -Math.cos(aimAngle),
      dirY: -Math.sin(aimAngle),
      kick: wep.kick,
    });
    return;
  }

  const count = Math.max(1, wep.projectilesPerShot);

  for (let p = 0; p < count; p++) {
    const offset =
      count > 1 && spreadRad > 0
        ? (p / (count - 1) - 0.5) * spreadRad + rng.range(-spreadRad * 0.15, spreadRad * 0.15)
        : rng.range(-spreadRad * 0.5, spreadRad * 0.5);
    const angle = aimAngle + offset;

    if (wep.projectileKind === 'melee_slash') {
      // Alternate independent melee swing side per weapon slot (Steroids dual-melee parity!)
      slotState.meleeSwingSide = slotState.meleeSwingSide === -1 ? 1 : -1;
      const reach = Math.round(wep.meleeReach * (hasLongArms ? 1.45 : 1.0));
      // Shovel fans 3 arcs; Ultra Shovel fans 5 arcs + digs walls; Jackhammer digs walls
      const fanOffsets =
        wep.id === 'ultra_shovel'
          ? [-0.52, -0.26, 0, 0.26, 0.52]
          : wep.id === 'shovel'
            ? [-0.36, 0, 0.36]
            : [0];
      const arcPerSlash =
        wep.id === 'ultra_shovel' ? 80 : wep.id === 'shovel' ? 95 : wep.meleeArcDeg;
      // Share ONE hitIds array across all fan arcs so Shovel/Ultra Shovel hit each enemy 1x (never 3x/5x!)
      const sharedHitIds: number[] = [];

      // Black Sword deals 80 dmg while Chicken is headless (12 dmg normally!)
      const meleeBaseDamage =
        wep.id === 'black_sword' && player.mutant === 'chicken' && player.headlessTicks > 0
          ? 80
          : wep.damage;

      for (let f = 0; f < fanOffsets.length; f++) {
        const slashAng = angle + fanOffsets[f]!;
        state.projectiles.push({
          id: allocEntityId(state),
          kind: 'melee_slash',
          team: 'player',
          x: player.x + Math.cos(slashAng) * (reach * 0.45),
          y: player.y + Math.sin(slashAng) * (reach * 0.45),
          prevX: player.x,
          prevY: player.y,
          vx: 0,
          vy: 0,
          angle: slashAng,
          radius: reach * 0.5,
          damage: Math.round(meleeBaseDamage * damageMult),
          lifeTicks: wep.projectileLifeTicks,
          maxLifeTicks: wep.projectileLifeTicks,
          pierce: 99,
          bounce: 0,
          explosionRadius: 0,
          sprite: wep.projectileSprite ?? 'sprSlash',
          weaponId: wep.id,
          hitIds: sharedHitIds,
          deflectsProjectiles: wep.deflectsProjectiles,
          destroysProjectiles: wep.destroysProjectiles,
          meleeReach: reach,
          meleeArcDeg: arcPerSlash,
          isUltra: wep.ultra,
        });
      }

      if (wep.id === 'ultra_shovel') {
        carveCircle(
          state.map,
          player.x + Math.cos(angle) * 24,
          player.y + Math.sin(angle) * 24,
          24,
          true,
        );
      } else if (wep.id === 'jackhammer') {
        carveCircle(
          state.map,
          player.x + Math.cos(angle) * 16,
          player.y + Math.sin(angle) * 16,
          12,
          true,
        );
      } else if (wep.id === 'lightning_hammer' || wep.id === 'electric_guitar') {
        const arcCount = hasLaserBrain ? 3 : 2;
        for (let a = 0; a < arcCount; a++) {
          const arcAng = angle + (a - (arcCount - 1) * 0.5) * 0.24 + rng.range(-0.08, 0.08);
          state.projectiles.push({
            id: allocEntityId(state),
            kind: 'lightning',
            team: 'player',
            x: player.x + Math.cos(arcAng) * (player.radius + 6),
            y: player.y + Math.sin(arcAng) * (player.radius + 6),
            prevX: player.x,
            prevY: player.y,
            vx: Math.cos(arcAng) * 24,
            vy: Math.sin(arcAng) * 24,
            angle: arcAng,
            radius: 3.5,
            damage: Math.round(10 * damageMult),
            lifeTicks: hasLaserBrain ? 10 : 7,
            maxLifeTicks: hasLaserBrain ? 10 : 7,
            pierce: hasLaserBrain ? 2 : 1,
            bounce: 0,
            explosionRadius: 0,
            sprite: 'sprLightning',
            weaponId: wep.id,
            hitIds: [],
            canHitPlayer: false,
          });
        }
      }
      continue;
    }

    const speedJitter = wep.projectileKind === 'shell' || wep.projectileKind === 'flame' ? rng.range(0.88, 1.12) : 1.0;
    const spd = wep.projectileSpeed * speedJitter;
    const spawnDist = player.radius + 3;
    const sx = player.x + Math.cos(angle) * spawnDist;
    const sy = player.y + Math.sin(angle) * spawnDist;

    const extraBounce = hasShotgunShoulders
      ? wep.projectileKind === 'shell'
        ? 2
        : wep.projectileKind === 'slug'
          ? 1
          : 0
      : 0;
    const extraLife = hasShotgunShoulders && (wep.projectileKind === 'shell' || wep.projectileKind === 'slug')
      ? wep.projectileKind === 'shell'
        ? 10
        : 8
      : isEnergy && hasLaserBrain
        ? 4
        : 0;
    const extraPierce = isEnergy && hasLaserBrain ? 1 : 0;

    state.projectiles.push({
      id: allocEntityId(state),
      kind: wep.projectileKind,
      team: 'player',
      x: sx,
      y: sy,
      prevX: player.x,
      prevY: player.y,
      vx: Math.cos(angle) * spd,
      vy: Math.sin(angle) * spd,
      angle,
      radius:
        wep.projectileKind === 'plasma' || wep.projectileKind === 'nuke'
          ? 6
          : wep.projectileKind === 'heavy_bullet' || wep.projectileKind === 'slug' || wep.projectileKind === 'disc'
            ? 4.5
            : 3,
      damage: Math.round(wep.damage * damageMult),
      lifeTicks: wep.projectileLifeTicks + extraLife,
      maxLifeTicks: wep.projectileLifeTicks + extraLife,
      pierce: wep.pierce + extraPierce,
      bounce: wep.bounce + extraBounce,
      explosionRadius: wep.explosionRadius,
      sprite: wep.projectileSprite ?? 'sprBullet1',
      weaponId: wep.id,
      hitIds: [],
      canHitPlayer: false,
      isUltra: wep.ultra,
    });
  }

  // Eject brass/shell casing (ballistic/explosive firearms only — never melee, bolts, discs, or energy!)
  const cKind = casingKindForWeapon(wep);
  if (cKind) {
    spawnCasing(state, player.x, player.y, aimAngle, cKind, rng);
  }

  slotState.kickOffset = Math.min(8, wep.kick * 1.4);
  slotState.lastFiredTick = state.tick;
  state.stats.shotsFired += 1;

  emitEvent(state, {
    type: 'sfx',
    sound: wep.fireSound,
    x: player.x,
    y: player.y,
    pitchJitter: 0.08,
  });
  emitEvent(state, {
    type: 'shake',
    trauma: wep.shake,
    dirX: -Math.cos(aimAngle),
    dirY: -Math.sin(aimAngle),
    kick: wep.kick,
  });
}

function tryFireWeaponSlot(
  state: SimState,
  slotIndex: 0 | 1,
  aimAngle: number,
  isTriggerEdge: boolean,
  rng: SeededRng,
  shotMultiplier: number = 1,
  reloadMultiplier: number = 1,
  paidShots: number = shotMultiplier,
  ignoreCost: boolean = false,
): boolean {
  const player = state.player;
  const slotState = player.weapons[slotIndex];
  if (!slotState) return false;
  if (slotState.reloadTicks > 0 || slotState.burstRemaining > 0) return false;

  const wep = getWeaponDef(slotState.weaponId);
  const autoAllowed = wep.auto || player.mutant === 'steroids';
  if (!autoAllowed && !isTriggerEdge && shotMultiplier === 1) return false;

  const freeAmmo = ignoreCost || player.gunWarrantTicks > 0;
  const perShotAmmoCost = freeAmmo ? 0 : wep.ammoCost;
  const perShotRadCost = freeAmmo ? 0 : (wep.radCost ?? 0);

  // Require at least 1 shot's worth of ammo/rads (allows Y.V. Pop Pop partial fire on low ammo!)
  if (wep.ammoType !== 'melee' && player.ammo[wep.ammoType] < perShotAmmoCost) {
    if (isTriggerEdge) {
      emitEvent(state, { type: 'sfx', sound: 'sndEmpty', x: player.x, y: player.y });
      emitEvent(state, { type: 'ammo_empty', x: player.x, y: player.y, ammoType: wep.ammoType });
    }
    return false;
  }
  if (perShotRadCost > 0 && player.rads < perShotRadCost) {
    if (isTriggerEdge) {
      emitEvent(state, { type: 'sfx', sound: 'sndUltraEmpty', x: player.x, y: player.y });
    }
    return false;
  }

  let actualShotsToFireNow: number;
  let ammoToDeduct: number;
  let radsToDeduct: number;

  if (wep.burstCount > 1) {
    // Burst weapons consume ammo per burst shot (shot 1 now, remainder during burst ticks)
    actualShotsToFireNow = 1;
    ammoToDeduct = wep.ammoType !== 'melee' ? perShotAmmoCost : 0;
    radsToDeduct = perShotRadCost;
  } else {
    const bonusFreeShots = Math.max(0, shotMultiplier - paidShots);
    if (freeAmmo || (wep.ammoType === 'melee' && perShotRadCost === 0)) {
      actualShotsToFireNow = shotMultiplier;
      ammoToDeduct = 0;
      radsToDeduct = 0;
    } else {
      const maxAmmoPaid =
        wep.ammoType !== 'melee' && perShotAmmoCost > 0
          ? Math.floor(player.ammo[wep.ammoType] / perShotAmmoCost)
          : paidShots;
      const maxRadPaid =
        perShotRadCost > 0 ? Math.floor(player.rads / perShotRadCost) : paidShots;
      const actualPaid = Math.min(paidShots, maxAmmoPaid, maxRadPaid);
      actualShotsToFireNow = Math.min(shotMultiplier, actualPaid + bonusFreeShots);
      ammoToDeduct = wep.ammoType !== 'melee' ? actualPaid * perShotAmmoCost : 0;
      radsToDeduct = actualPaid * perShotRadCost;
    }
  }

  if (wep.ammoType !== 'melee' && ammoToDeduct > 0) {
    player.ammo[wep.ammoType] = Math.max(0, player.ammo[wep.ammoType] - ammoToDeduct);
  }
  if (radsToDeduct > 0) {
    player.rads = Math.max(0, player.rads - radsToDeduct);
  }

  // Steroids Throne Butt: modest ammo conservation for the OTHER slot (never infinite net-positive ammo!)
  if (player.mutant === 'steroids' && hasMutation(player, 'throne_butt') && wep.ammoType !== 'melee') {
    const otherSlot = player.weapons[slotIndex === 0 ? 1 : 0];
    if (otherSlot) {
      const otherWep = getWeaponDef(otherSlot.weaponId);
      const dualActive = otherSlot.reloadTicks > 0 || otherSlot.burstRemaining > 0;
      const procChance = dualActive ? 0.22 : 0.12;
      if (otherWep.ammoType !== 'melee' && rng.chance(procChance)) {
        const refund = otherWep.ammoType === 'bullet' ? 2 : 1;
        addAmmoToPool(state, otherWep.ammoType, refund);
      }
    }
  }

  // Fire initial shot immediately; stagger Y.V. Pop Pop/Brrrap follow-up shots by 1 tick for authentic cadence!
  spawnWeaponShot(state, slotState, wep, aimAngle, rng);

  const effectiveReload = Math.max(1, Math.round(computeEffectiveReload(state, wep.reloadTicks) * reloadMultiplier));
  slotState.reloadTicks = effectiveReload;
  slotState.maxReloadTicks = effectiveReload;

  if (wep.burstCount > 1) {
    slotState.burstRemaining = wep.burstCount * shotMultiplier - 1;
    slotState.burstTimer = Math.max(1, wep.burstIntervalTicks);
    const freeBonusBursts = ignoreCost
      ? slotState.burstRemaining
      : Math.max(0, shotMultiplier - paidShots) * wep.burstCount;
    slotFreeBurstShots.set(slotState, freeBonusBursts);
    slotBurstInterval.set(slotState, Math.max(1, wep.burstIntervalTicks));
    slotBurstJitter.set(slotState, 0);
  } else if (actualShotsToFireNow > 1) {
    const followUps = actualShotsToFireNow - 1;
    slotState.burstRemaining = followUps;
    slotState.burstTimer = 1;
    slotFreeBurstShots.set(slotState, followUps);
    slotBurstInterval.set(slotState, 1);
    slotBurstJitter.set(slotState, 0.06);
  } else {
    slotFreeBurstShots.set(slotState, 0);
    slotBurstInterval.delete(slotState);
    slotBurstJitter.delete(slotState);
  }

  return true;
}

function handleMutantActive(
  state: SimState,
  input: InputFrame,
  aimAngle: number,
  rng: SeededRng,
): void {
  const player = state.player;
  const hasTB = hasMutation(player, 'throne_butt');

  if (player.activeCooldown > 0) player.activeCooldown -= 1;

  // Reset continuous flags before re-evaluating
  player.telekinesisActive = false;
  player.frogRooted = false;

  switch (player.mutant) {
    case 'fish': {
      if (hasTB && input.activeHeld) {
        // Water Boost: continuous thrust along movement (or aim) direction with water spray
        const mvLen = Math.hypot(input.moveX, input.moveY);
        const dirX = mvLen > 0.05 ? input.moveX / mvLen : Math.cos(aimAngle);
        const dirY = mvLen > 0.05 ? input.moveY / mvLen : Math.sin(aimAngle);
        player.rolling = true;
        player.rollDirX = dirX;
        player.rollDirY = dirY;
        player.activeTimer = 2;
        if (state.tick % 2 === 0) {
          emitEvent(state, {
            type: 'particle',
            kind: 'water',
            x: player.x - dirX * 5,
            y: player.y - dirY * 5,
            vx: -dirX * 1.8 + rng.range(-0.8, 0.8),
            vy: -dirY * 1.8 + rng.range(-0.8, 0.8),
            color: '#66d4ff',
            size: 3,
            life: 8,
          });
        }
        if (state.tick % 4 === 0) {
          emitEvent(state, { type: 'sfx', sound: 'sndFishTB', x: player.x, y: player.y, pitchJitter: 0.12 });
        }
      } else if (input.activePressed && !player.rolling && player.activeCooldown <= 0) {
        // Classic Combat Roll (10 ticks)
        const mvLen = Math.hypot(input.moveX, input.moveY);
        player.rolling = true;
        player.rollDirX = mvLen > 0.05 ? input.moveX / mvLen : Math.cos(aimAngle);
        player.rollDirY = mvLen > 0.05 ? input.moveY / mvLen : Math.sin(aimAngle);
        player.activeTimer = 10;
        player.activeCooldown = 12;
        emitEvent(state, { type: 'sfx', sound: 'sndRoll', x: player.x, y: player.y });
      }
      break;
    }

    case 'crystal': {
      if (input.activePressed && !player.shielding && player.activeCooldown <= 0) {
        player.shielding = true;
        player.activeTimer = hasTB ? 20 : 32;
        emitEvent(state, { type: 'sfx', sound: 'sndCrystalShield', x: player.x, y: player.y });
      } else if (player.shielding && !input.activeHeld && player.activeTimer <= (hasTB ? 16 : 28)) {
        // Allow crisp early release after 4 ticks (133ms) instead of clunky 9-tick lock-in
        player.activeTimer = 0;
      }

      if (player.shielding) {
        player.activeTimer -= 1;
        // Juggernaut (crystal_b): crush active grounded enemies on contact while moving slowly
        if (hasUltra(player, 'crystal_b') && state.tick % 5 === 0) {
          for (let i = state.enemies.length - 1; i >= 0; i--) {
            const e = state.enemies[i]!;
            if (
              !e.friendly &&
              e.hp > 0 &&
              !e.elevated &&
              !e.invulnerable &&
              e.aiState !== 'disguised' &&
              circleOverlap(player.x, player.y, player.radius + 5, e.x, e.y, e.radius)
            ) {
              applyDamageToEnemy(state, e, 6, (e.x - player.x) * 0.4, (e.y - player.y) * 0.4, rng);
              emitEvent(state, { type: 'sfx', sound: 'sndCrystalJuggernaut', x: e.x, y: e.y, pitchJitter: 0.1 });
            }
          }
        }
        if (player.activeTimer <= 0) {
          player.shielding = false;
          // Apply cooldown AFTER shield finishes (prevents infinite shield spam while keeping base shield snappy!)
          player.activeCooldown = hasTB ? 10 : 6;
          // Crystal Throne Butt: Teleport toward cursor (clamped to max 220px) with exit iframes!
          // Never snaps backward to map spawn when aiming deep into solid rock.
          if (hasTB) {
            const ox = player.x;
            const oy = player.y;
            const tdx = input.aimWorldX - ox;
            const tdy = input.aimWorldY - oy;
            const tDist = Math.hypot(tdx, tdy);
            const maxRange = 220;
            const clampedDist = Math.min(tDist, maxRange);
            const targetX = tDist > maxRange ? ox + (tdx / tDist) * maxRange : input.aimWorldX;
            const targetY = tDist > maxRange ? oy + (tdy / tDist) * maxRange : input.aimWorldY;

            let dest: { x: number; y: number } = { x: ox, y: oy };
            if (!isWorldSolid(state.map, targetX, targetY)) {
              dest = { x: targetX, y: targetY };
            } else {
              // Short 3-tile local snap lets players blink slightly past thin walls without ever falling back to map spawn
              const near = findNearestFloor(state.map, targetX, targetY, 3);
              const nearWithinLocal =
                !isWorldSolid(state.map, near.x, near.y) &&
                Math.hypot(near.x - targetX, near.y - targetY) <= 56;
              if (nearWithinLocal) {
                dest = near;
              } else if (tDist > 1e-4 && clampedDist > 4) {
                const nx = tdx / tDist;
                const ny = tdy / tDist;
                for (let d = clampedDist - 8; d >= 0; d -= 8) {
                  const cx = ox + nx * d;
                  const cy = oy + ny * d;
                  if (!isWorldSolid(state.map, cx, cy)) {
                    dest = { x: cx, y: cy };
                    break;
                  }
                }
              }
            }

            const safe = moveCircleWithSlide(state.map, dest.x, dest.y, 0, 0, player.radius);
            const finalX = isWorldSolid(state.map, safe.x, safe.y) ? dest.x : safe.x;
            const finalY = isWorldSolid(state.map, safe.x, safe.y) ? dest.y : safe.y;
            player.x = finalX;
            player.y = finalY;
            player.prevX = finalX;
            player.prevY = finalY;
            player.iframes = Math.max(player.iframes, 8);
            for (let k = 0; k < 6; k++) {
              const ang = (k / 6) * Math.PI * 2;
              emitEvent(state, {
                type: 'particle',
                kind: 'crystal',
                x: ox,
                y: oy,
                vx: Math.cos(ang) * 2.5,
                vy: Math.sin(ang) * 2.5,
                color: '#d966ff',
                size: 3,
                life: 10,
              });
              emitEvent(state, {
                type: 'particle',
                kind: 'crystal',
                x: finalX,
                y: finalY,
                vx: Math.cos(ang) * 2.5,
                vy: Math.sin(ang) * 2.5,
                color: '#e599ff',
                size: 3,
                life: 10,
              });
            }
            emitEvent(state, { type: 'sfx', sound: 'sndCrystalTB', x: finalX, y: finalY });
          }
        }
      }
      break;
    }

    case 'eyes': {
      if (input.activeHeld || input.activePressed) {
        player.telekinesisActive = true;
        const radius = hasTB ? 210 : 155;
        const radiusSq = radius * radius;
        const force = hasTB ? 1.7 : 1.1;

        // Telekinesis pulls enemies smoothly into firing/melee range while holding a crisp personal-space ward
        // so holding RMB never magnetically drags contact-damage swarmers straight into Eyes's face!
        for (let i = state.enemies.length - 1; i >= 0; i--) {
          const e = state.enemies[i]!;
          if (e.friendly || e.hp <= 0 || e.elevated || e.aiState === 'sleep' || e.aiState === 'disguised') continue;
          const dx = player.x - e.x;
          const dy = player.y - e.y;
          const dSq = dx * dx + dy * dy;
          if (dSq > 1e-4 && dSq <= radiusSq) {
            const d = Math.sqrt(dSq);
            const bossScale = e.isBoss ? 0.35 : 1.0;
            const holdDist = player.radius + e.radius + 14;
            if (d > holdDist) {
              const pullMag = Math.min(force * bossScale, d - holdDist);
              const res = moveCircleWithSlide(
                state.map,
                e.x,
                e.y,
                (dx / d) * pullMag,
                (dy / d) * pullMag,
                e.radius,
              );
              e.x = res.x;
              e.y = res.y;
            } else if (!e.isBoss && d < holdDist) {
              // Psychic ward gently cushions close swarmers at the perimeter without teleporting them away from bullets
              const wardMag = Math.min(hasTB ? 2.2 : 1.65, holdDist - d);
              const res = moveCircleWithSlide(
                state.map,
                e.x,
                e.y,
                -(dx / d) * wardMag,
                -(dy / d) * wardMag,
                e.radius,
              );
              e.x = res.x;
              e.y = res.y;
            }
          }
        }

        // Push reflectable enemy projectiles away from Eyes (capped speed, skip beams/melee!)
        for (let i = 0; i < state.projectiles.length; i++) {
          const pr = state.projectiles[i]!;
          if (pr.team !== 'enemy' || pr.kind === 'melee_slash' || pr.kind === 'enemy_laser') continue;
          const dx = pr.x - player.x;
          const dy = pr.y - player.y;
          const dSq = dx * dx + dy * dy;
          if (dSq > 1e-4 && dSq <= radiusSq) {
            const d = Math.sqrt(dSq);
            const push = hasTB ? 1.5 : 0.95;
            pr.vx += (dx / d) * push;
            pr.vy += (dy / d) * push;
            const spdSq = pr.vx * pr.vx + pr.vy * pr.vy;
            if (spdSq > 14 * 14) {
              const s = 14 / Math.sqrt(spdSq);
              pr.vx *= s;
              pr.vy *= s;
            }
            pr.angle = Math.atan2(pr.vy, pr.vx);
          }
        }

        if (state.tick % 10 === 0) {
          emitEvent(state, {
            type: 'sfx',
            sound: hasTB ? 'sndEyesLoopUpg' : 'sndEyesLoop',
            x: player.x,
            y: player.y,
          });
        }
      } else if (hasUltra(player, 'eyes_b')) {
        // Eyes Ultra B (Monster Style): passively push nearby enemies AWAY when NOT using Telekinesis!
        const repelRadius = 96;
        const repelSq = repelRadius * repelRadius;
        for (let i = state.enemies.length - 1; i >= 0; i--) {
          const e = state.enemies[i]!;
          if (e.friendly || e.hp <= 0 || e.elevated || e.aiState === 'sleep' || e.aiState === 'disguised') continue;
          const dx = e.x - player.x;
          const dy = e.y - player.y;
          const dSq = dx * dx + dy * dy;
          if (dSq > 1e-4 && dSq <= repelSq) {
            const d = Math.sqrt(dSq);
            const push = 1.65 * (e.isBoss ? 0.4 : 1.0);
            const res = moveCircleWithSlide(
              state.map,
              e.x,
              e.y,
              (dx / d) * push,
              (dy / d) * push,
              e.radius,
            );
            e.x = res.x;
            e.y = res.y;
            if (res.hitWall && state.tick % 8 === 0) {
              applyDamageToEnemy(state, e, 2, (dx / d) * 2.5, (dy / d) * 2.5, rng);
            }
          }
        }
      }
      break;
    }

    case 'melting': {
      if (input.activePressed && player.activeCooldown <= 0) {
        const range = hasTB ? 320 : 260;
        const rangeSq = range * range;
        const blastRad = hasTB ? 42 : 28;
        const blastDmg = hasTB ? 28 : 18;
        let detonated = 0;

        for (let i = state.corpses.length - 1; i >= 0; i--) {
          const c = state.corpses[i]!;
          if (!c.explodable) continue;
          const dx = c.x - player.x;
          const dy = c.y - player.y;
          if (dx * dx + dy * dy <= rangeSq) {
            state.corpses.splice(i, 1);
            detonated += 1;
            spawnExplosion(state, c.x, c.y, blastRad, blastDmg, 'player', rng, {
              carveWalls: false,
              clearsProjectiles: true,
              isBlood: true,
              selfDamage: false,
              sound: hasTB ? 'sndCorpseExploUpg' : 'sndCorpseExplo',
            });
            // Melting Throne Butt: massive multi-blast secondary blood explosions!
            if (hasTB) {
              for (let sub = 0; sub < 2; sub++) {
                const subAng = rng.range(0, Math.PI * 2);
                const subDist = rng.range(14, 26);
                spawnExplosion(
                  state,
                  c.x + Math.cos(subAng) * subDist,
                  c.y + Math.sin(subAng) * subDist,
                  28,
                  16,
                  'player',
                  rng,
                  {
                    carveWalls: false,
                    clearsProjectiles: true,
                    isBlood: true,
                    selfDamage: false,
                    sound: '',
                  },
                );
              }
            }
          }
        }

        // Melting Ultra A (Brain Capacity): detonate living enemies at or below 5 HP (no leftover corpse!)
        if (hasUltra(player, 'melting_a')) {
          const snap = [...state.enemies];
          for (let i = 0; i < snap.length; i++) {
            const e = snap[i]!;
            if (e.friendly || e.hp <= 0 || e.hp > 5 || e.isBoss || e.aiState === 'disguised') continue;
            const dx = e.x - player.x;
            const dy = e.y - player.y;
            if (dx * dx + dy * dy <= rangeSq) {
              detonated += 1;
              applyDamageToEnemy(state, e, 99, 0, 0, rng, {
                isExplosion: true,
                isHeavy: true,
                suppressCorpse: true,
              });
              spawnExplosion(state, e.x, e.y, blastRad, blastDmg, 'player', rng, {
                carveWalls: false,
                clearsProjectiles: true,
                isBlood: true,
                selfDamage: false,
                sound: hasTB ? 'sndCorpseExploUpg' : 'sndCorpseExplo',
              });
            }
          }
        }

        player.activeCooldown = 6;
        if (detonated === 0) {
          emitEvent(state, { type: 'sfx', sound: 'sndCorpseExploDead', x: player.x, y: player.y });
        }
      }
      break;
    }

    case 'plant': {
      if (input.activePressed && player.activeCooldown <= 0) {
        // Cursor-accurate snare placement (blooms right where aimed within [16..256px], or earlier on enemy/wall hit!)
        const spawnDist = 8;
        const cursorDist = Math.hypot(input.aimWorldX - player.x, input.aimWorldY - player.y);
        const targetDist = Math.max(16, Math.min(256, cursorDist));
        const travelDist = Math.max(4, targetDist - spawnDist);
        const travelTicks = Math.max(1, Math.min(16, Math.ceil(travelDist / 16)));
        const spd = travelDist / travelTicks;
        state.projectiles.push({
          id: allocEntityId(state),
          kind: 'snare',
          team: 'player',
          x: player.x + Math.cos(aimAngle) * spawnDist,
          y: player.y + Math.sin(aimAngle) * spawnDist,
          prevX: player.x,
          prevY: player.y,
          vx: Math.cos(aimAngle) * spd,
          vy: Math.sin(aimAngle) * spd,
          angle: aimAngle,
          radius: 5,
          damage: 2,
          lifeTicks: travelTicks,
          maxLifeTicks: travelTicks,
          pierce: 0,
          bounce: 0,
          explosionRadius: 0,
          sprite: 'sprTangleSeed',
          hitIds: [],
        });
        player.activeCooldown = 12;
        emitEvent(state, {
          type: 'sfx',
          sound: hasTB ? 'sndPlantFireTB' : 'sndPlantFire',
          x: player.x,
          y: player.y,
        });
      }
      break;
    }

    case 'yv': {
      const activeSlotObj = player.weapons[player.activeSlot];
      const activeWepDef = activeSlotObj ? getWeaponDef(activeSlotObj.weaponId) : null;
      if (input.activePressed || (input.activeHeld && activeWepDef?.auto)) {
        const baseShots = hasTB ? 4 : 2;
        const hasB2B = hasUltra(player, 'yv_b');
        const totalShots = baseShots + (hasB2B ? 1 : 0);
        const reloadMult = hasTB ? 3.0 : 2.0;
        const fired = tryFireWeaponSlot(
          state,
          player.activeSlot,
          aimAngle,
          input.activePressed,
          rng,
          totalShots,
          reloadMult,
          baseShots,
        );
        if (fired) {
          emitEvent(state, {
            type: 'sfx',
            sound: hasTB ? 'sndPopPopUpg' : 'sndPopPop',
            x: player.x,
            y: player.y,
          });
        }
      }
      break;
    }

    case 'steroids': {
      if (input.activeHeld || input.activePressed) {
        const secondarySlot: 0 | 1 = player.activeSlot === 0 ? 1 : 0;
        if (player.weapons[secondarySlot]) {
          tryFireWeaponSlot(state, secondarySlot, aimAngle, input.activePressed, rng);
        }
      }
      break;
    }

    case 'robot': {
      if (input.activePressed && player.activeCooldown <= 0) {
        const activeSlot = player.activeSlot;
        const otherSlot: 0 | 1 = activeSlot === 0 ? 1 : 0;
        const curWep = player.weapons[activeSlot];
        const surviving = player.weapons[otherSlot];
        // Robot cannot eat his last remaining weapon (NT parity — prevents infinite HP/ammo/chest exploit!)
        if (!surviving) {
          emitEvent(state, { type: 'sfx', sound: 'sndEmpty', x: player.x, y: player.y });
          break;
        }
        const isHyperWeapon =
          curWep !== null &&
          (curWep.weaponId === 'hyper_rifle' ||
            curWep.weaponId === 'hyper_slugger' ||
            curWep.weaponId === 'hyper_launcher');
        if (curWep && curWep.cursed) {
          if (isHyperWeapon) {
            recordUnlock(state, 'bskin_robot');
          }
          // Authentic NT: Robot CAN eat a cursed weapon, taking 7 HP CURSE damage & consuming it!
          player.weapons[0] = surviving;
          player.weapons[1] = null;
          player.activeSlot = 0;
          emitEvent(state, { type: 'sfx', sound: 'sndSwapCursed', x: player.x, y: player.y });
          emitEvent(state, {
            type: 'sfx',
            sound: hasTB ? 'sndRobotEatUpg' : 'sndRobotEat',
            x: player.x,
            y: player.y,
          });
          emitEvent(state, {
            type: 'pickup_text',
            x: player.x,
            y: player.y - 12,
            text: 'CURSED!',
            color: '#cc55ff',
          });
          applyDamageToPlayer(state, 7, 'CURSE', 'sprCursedChest', rng, {
            ignoreIframes: true,
            bypassShield: true,
          });
          player.activeCooldown = 14;
        } else if (curWep) {
          if (isHyperWeapon) {
            recordUnlock(state, 'bskin_robot');
          }
          player.weapons[0] = surviving;
          player.weapons[1] = null;
          player.activeSlot = 0;

          const hpGain = hasTB ? 4 : 2;
          if (player.hp < player.maxHp) {
            healPlayer(state, hpGain);
          } else {
            const ammoType = rng.pick(NON_MELEE_AMMO_TYPES);
            const gained = addAmmoToPool(state, ammoType, AMMO_PICKUP_AMOUNT[ammoType] * (hasTB ? 2 : 1));
            emitEvent(state, {
              type: 'pickup_text',
              x: player.x,
              y: player.y - 12,
              text: gained > 0 ? `+${gained} ${ammoType.toUpperCase()}` : `${ammoType.toUpperCase()} FULL`,
              color: '#ffe066',
            });
          }
          emitEvent(state, {
            type: 'sfx',
            sound: hasTB ? 'sndRobotEatUpg' : 'sndRobotEat',
            x: player.x,
            y: player.y,
          });

          // Robot Ultra B (Regurgitate): 35% chance to drop a bonus chest on valid walkable floor
          if (hasUltra(player, 'robot_b') && rng.chance(0.35)) {
            const isWep = state.crown !== 'love' && rng.chance(0.45);
            const chestPos = findNearestFloor(
              state.map,
              player.x + Math.cos(aimAngle) * 14,
              player.y + Math.sin(aimAngle) * 14,
              8,
            );
            state.props.push({
              id: allocEntityId(state),
              kind: isWep ? 'weapon_chest' : 'ammo_chest',
              x: chestPos.x,
              y: chestPos.y,
              radius: 8,
              hp: 10,
              maxHp: 10,
              solid: false,
              opened: false,
              hurtFlashTicks: 0,
              sprite: isWep ? 'sprWeaponChest' : 'sprAmmoChest',
              openSprite: isWep ? 'sprWeaponChestOpen' : 'sprAmmoChestOpen',
            });
          }
          player.activeCooldown = 14;
        }
      }
      break;
    }

    case 'chicken': {
      if (input.activePressed && player.activeCooldown <= 0) {
        const activeSlot = player.activeSlot;
        const otherSlot: 0 | 1 = activeSlot === 0 ? 1 : 0;
        const cur = player.weapons[activeSlot];
        if (cur) {
          // Authentic NT: Chicken CAN throw cursed weapons, cleansing their curse!
          const wasCursed = Boolean(cur.cursed);
          const wepDef = getWeaponDef(cur.weaponId);
          const surviving = player.weapons[otherSlot];
          const throwingLastSword = !surviving && cur.weaponId === 'chicken_sword';
          // Prevent infinite solo chicken_sword dupe/spam while a thrown sword is already in flight!
          if (
            throwingLastSword &&
            state.projectiles.some((p) => p.kind === 'thrown_weapon' && p.weaponId === 'chicken_sword')
          ) {
            emitEvent(state, { type: 'sfx', sound: 'sndEmpty', x: player.x, y: player.y });
            break;
          }
          // Track Chicken dropping/throwing Chicken Sword on L0 1-1 for L1 1-1 Black Sword unlock!
          if (state.loop === 0 && state.areaCode === '1-1' && cur.weaponId === 'chicken_sword') {
            state.chickenDroppedSwordOn1_1 = true;
          }
          const levelScaledDmg = Math.max(20, 14 + player.level * 4 + wepDef.tier * 2);

          const throwSpawnX = player.x + Math.cos(aimAngle) * 10;
          const throwSpawnY = player.y + Math.sin(aimAngle) * 10;
          const spawnInWall = isWorldSolid(state.map, throwSpawnX, throwSpawnY);

          state.projectiles.push({
            id: allocEntityId(state),
            kind: 'thrown_weapon',
            team: 'player',
            x: spawnInWall ? player.x : throwSpawnX,
            y: spawnInWall ? player.y : throwSpawnY,
            prevX: player.x,
            prevY: player.y,
            vx: Math.cos(aimAngle) * 16,
            vy: Math.sin(aimAngle) * 16,
            angle: aimAngle,
            radius: 7,
            damage: levelScaledDmg,
            lifeTicks: 28,
            maxLifeTicks: 28,
            pierce: hasTB ? 5 : 0,
            bounce: hasTB ? 2 : 0,
            explosionRadius: 0,
            sprite: wepDef.sprite,
            weaponId: wepDef.id,
            hitIds: [],
          });

          if (wasCursed) {
            emitEvent(state, { type: 'sfx', sound: 'sndSwapCursed', x: player.x, y: player.y });
          }

          if (surviving) {
            player.weapons[0] = surviving;
            player.weapons[1] = null;
            player.activeSlot = 0;
          } else {
            const backup = createWeaponSlot('chicken_sword');
            if (throwingLastSword) {
              // Lock swing/re-throw while solo thrown sword is airborne
              backup.reloadTicks = 28;
              backup.maxReloadTicks = 28;
            }
            player.weapons[0] = backup;
            player.weapons[1] = null;
            player.activeSlot = 0;
          }
          player.activeCooldown = throwingLastSword ? 30 : 10;
          emitEvent(state, { type: 'sfx', sound: 'sndChickenThrow', x: player.x, y: player.y });
        }
      }
      break;
    }

    case 'rebel': {
      if (input.activePressed && player.activeCooldown <= 0) {
        let liveAllies = 0;
        for (let i = 0; i < state.enemies.length; i++) {
          const e = state.enemies[i]!;
          if (e.friendly && e.defId === 'rebel_ally' && e.hp > 0) liveAllies += 1;
        }
        player.allyCount = liveAllies;

        const hpCost = liveAllies === 0 ? 1 : 2;
        if (player.hp > hpCost) {
          player.hp -= hpCost;
          const spawnCount = hasUltra(player, 'rebel_b') ? 2 : 1;
          for (let k = 0; k < spawnCount; k++) {
            const offsetAng = aimAngle + (k - (spawnCount - 1) * 0.5) * 0.6;
            spawnFriendlyUnit(
              state,
              'rebel_ally',
              player.x + Math.cos(offsetAng) * 14,
              player.y + Math.sin(offsetAng) * 14,
            );
            player.allyCount += 1;
          }
          // Heal all existing allies when spawning a new one
          for (let i = 0; i < state.enemies.length; i++) {
            const e = state.enemies[i]!;
            if (e.friendly && e.defId === 'rebel_ally') {
              e.hp = e.maxHp;
            }
          }
          player.activeCooldown = 10;
          emitEvent(state, {
            type: 'sfx',
            sound: spawnCount > 1 ? 'sndSpawnSuperAlly' : 'sndSpawnAlly',
            x: player.x,
            y: player.y,
          });
        } else {
          // Clear audio/visual feedback when Rebel cannot spare HP to summon an ally (never silently swallow RMB!)
          player.activeCooldown = 6;
          emitEvent(state, { type: 'sfx', sound: 'sndEmpty', x: player.x, y: player.y });
          emitEvent(state, {
            type: 'pickup_text',
            x: player.x,
            y: player.y - 12,
            text: 'LOW HP!',
            color: '#ff5252',
          });
        }
      }
      break;
    }

    case 'horror': {
      let firingBeam = false;
      if (input.activeHeld || input.activePressed) {
        if (player.rads > 0) {
          firingBeam = true;
          const prevBeamTicks = player.radBeamTicks;
          player.radBeamTicks += hasTB ? 2 : 1;
          if (state.tick % 2 === 0) {
            player.rads = Math.max(0, player.rads - 1);
          }
          const ramp = Math.min(3, Math.floor(player.radBeamTicks / 24));
          const spread = rng.range(-0.12, 0.12);
          const ang = aimAngle + spread;
          const spd = 15;
          state.projectiles.push({
            id: allocEntityId(state),
            kind: 'rad_beam',
            team: 'player',
            x: player.x + Math.cos(ang) * 10,
            y: player.y + Math.sin(ang) * 10,
            prevX: player.x,
            prevY: player.y,
            vx: Math.cos(ang) * spd,
            vy: Math.sin(ang) * spd,
            angle: ang,
            radius: 5 + ramp,
            damage: 2 + ramp,
            lifeTicks: 18,
            maxLifeTicks: 18,
            pierce: 2,
            bounce: 0,
            explosionRadius: 0,
            sprite: player.skin === 'b' ? 'sprHorrorBBullet' : 'sprHorrorBullet',
            hitIds: [],
          });
          // Throne Butt: threshold crossing guarantees healing every 60 ramp ticks even if radBeamTicks starts odd!
          if (
            hasTB &&
            Math.floor(player.radBeamTicks / 60) > Math.floor(prevBeamTicks / 60) &&
            player.hp < player.maxHp
          ) {
            healPlayer(state, 1);
          }
          if (state.tick % 6 === 0) {
            emitEvent(state, {
              type: 'sfx',
              sound: hasTB ? 'sndHorrorLoopTB' : 'sndHorrorLoop',
              x: player.x,
              y: player.y,
            });
          }
        } else if (input.activePressed) {
          emitEvent(state, { type: 'sfx', sound: 'sndHorrorEmpty', x: player.x, y: player.y });
        }
      } else {
        player.radBeamTicks = Math.max(0, player.radBeamTicks - 2);
      }
      player.radBeamActive = firingBeam;
      break;
    }

    case 'rogue': {
      // Bug #1 Fix: track cursor drag strictly relative to Rogue (`(aimWorld - player) - (startAim - startPlayer)`)
      // AND require holdTicks >= 4 before allowing manual drag inside safeStandoff!
      const superStrike = hasUltra(player, 'rogue_a');
      const blastRadius = superStrike ? 46 : hasTB ? 38 : 30;

      if (player.portalStrikeAim?.active) {
        const aim = player.portalStrikeAim;
        const rec = rogueAimState.get(state) ?? {
          startRelX: aim.x - player.x,
          startRelY: aim.y - player.y,
          holdTicks: 1,
          dragged: false,
        };
        const relDragDx = (input.aimWorldX - player.x) - rec.startRelX;
        const relDragDy = (input.aimWorldY - player.y) - rec.startRelY;
        const relDragDistSq = relDragDx * relDragDx + relDragDy * relDragDy;
        if (input.activeHeld) {
          rec.holdTicks += 1;
          if (relDragDistSq >= 64) {
            aim.angle = Math.atan2(relDragDy, relDragDx);
            rec.dragged = true;
          } else {
            const pDx = aim.x - player.x;
            const pDy = aim.y - player.y;
            if (pDx * pDx + pDy * pDy > 1) {
              aim.angle = Math.atan2(pDy, pDx);
            }
          }
          rogueAimState.set(state, rec);
        } else {
          // Released RMB -> launch rolling delayed carpet along dragged vector (or past safe standoff if un-dragged/quick-tap)!
          const deliberateDrag = rec.holdTicks >= 4 && (rec.dragged || relDragDistSq >= 64);
          rogueAimState.delete(state);
          player.portalStrikeAim = null;
          if (player.portalStrikes > 0) {
            player.portalStrikes -= 1;
            player.activeCooldown = 16;
            let startX = aim.x;
            let startY = aim.y;
            let launchAngle = deliberateDrag && relDragDistSq >= 64 ? Math.atan2(relDragDy, relDragDx) : aim.angle;
            if (!deliberateDrag) {
              const safeStandoff = blastRadius + player.radius + 14;
              const relDx = aim.x - player.x;
              const relDy = aim.y - player.y;
              const relDist = Math.hypot(relDx, relDy);
              if (relDist < safeStandoff) {
                if (relDist > 1) {
                  launchAngle = Math.atan2(relDy, relDx);
                }
                startX = player.x + Math.cos(launchAngle) * safeStandoff;
                startY = player.y + Math.sin(launchAngle) * safeStandoff;
              }
            }
            queueRoguePortalStrike(state, startX, startY, launchAngle, hasTB);
          }
        }
      } else if (input.activePressed && player.activeCooldown <= 0) {
        if (player.portalStrikes > 0) {
          if (input.activeHeld) {
            // Enter hold-to-drag aiming mode anchored at cursor (clamped to 180px, zero instant self-detonation!)
            const cursorDist = Math.hypot(input.aimWorldX - player.x, input.aimWorldY - player.y);
            const anchorX =
              cursorDist > 180
                ? player.x + ((input.aimWorldX - player.x) / cursorDist) * 180
                : input.aimWorldX;
            const anchorY =
              cursorDist > 180
                ? player.y + ((input.aimWorldY - player.y) / cursorDist) * 180
                : input.aimWorldY;
            player.portalStrikeAim = {
              x: anchorX,
              y: anchorY,
              angle: aimAngle,
              active: true,
            };
            rogueAimState.set(state, {
              startRelX: input.aimWorldX - player.x,
              startRelY: input.aimWorldY - player.y,
              holdTicks: 1,
              dragged: false,
            });
            emitEvent(state, { type: 'sfx', sound: 'sndRogueAim', x: player.x, y: player.y });
          } else {
            // Single-tick quick tap: launch delayed rolling blasts forward past safe standoff!
            player.portalStrikes -= 1;
            player.activeCooldown = 16;
            const cursorDist = Math.hypot(input.aimWorldX - player.x, input.aimWorldY - player.y);
            const safeStandoff = blastRadius + player.radius + 14;
            const launchDist = Math.max(safeStandoff, Math.min(140, cursorDist));
            const startX = player.x + Math.cos(aimAngle) * launchDist;
            const startY = player.y + Math.sin(aimAngle) * launchDist;
            queueRoguePortalStrike(state, startX, startY, aimAngle, hasTB);
          }
        } else {
          emitEvent(state, { type: 'sfx', sound: 'sndPortalStrikeEmpty', x: player.x, y: player.y });
        }
      }
      break;
    }

    case 'skeleton': {
      // Blood Gamble: fire active weapon for 0 ammo/rads with clamp(ammoCost / miniPackSize, 0, 1) HP risk!
      const activeSlotObj = player.weapons[player.activeSlot];
      const activeWepDef = activeSlotObj ? getWeaponDef(activeSlotObj.weaponId) : null;
      if (activeSlotObj && activeWepDef && (input.activePressed || (input.activeHeld && activeWepDef.auto))) {
        const fired = tryFireWeaponSlot(
          state,
          player.activeSlot,
          aimAngle,
          input.activePressed,
          rng,
          1,
          1,
          1,
          true,
        );
        if (fired) {
          // Skeleton Ultra B (DAMNATION): Blood Gamble shots cut current reload timer by 80%!
          if (hasUltra(player, 'skeleton_b')) {
            activeSlotObj.reloadTicks = Math.max(1, Math.round(activeSlotObj.reloadTicks * 0.2));
            activeSlotObj.maxReloadTicks = activeSlotObj.reloadTicks;
          }
          const miniPack = MINI_AMMO_PACK_SIZE[activeWepDef.ammoType] || 0;
          let selfDmgRisk = miniPack > 0 ? Math.max(0, Math.min(1, activeWepDef.ammoCost / miniPack)) : 0;
          if ((activeWepDef.radCost ?? 0) > 0) {
            selfDmgRisk = Math.max(selfDmgRisk, Math.min(1, (activeWepDef.radCost ?? 0) / 10));
          }
          if (hasTB) {
            selfDmgRisk *= 0.5;
          }
          emitEvent(state, { type: 'sfx', sound: 'sndMutant14Turn', x: player.x, y: player.y, volume: 0.7 });
          if (selfDmgRisk > 0 && rng.chance(selfDmgRisk)) {
            // Throne Butt also grants an extra chance to avoid taking HP loss on proc!
            if (!hasTB || !rng.chance(0.35)) {
              applyDamageToPlayer(state, 1, 'BLOOD GAMBLE', 'sprMutant14Idle', rng, {
                ignoreIframes: true,
                bypassShield: true,
              });
              emitEvent(state, { type: 'sfx', sound: 'sndBloodHurt', x: player.x, y: player.y });
            }
          }
        }
      }
      break;
    }

    case 'frog': {
      // Hold RMB: root Frog in place and emit growing Toxic Gas Cloud (2 dmg/tick; TB 2x speed/cadence; frog_b dense bursts!)
      if (input.activeHeld || input.activePressed) {
        player.frogRooted = true;
        const dense = hasUltra(player, 'frog_b');
        const cadence = hasTB ? 2 : 4;
        if (input.activePressed) {
          emitEvent(state, { type: 'sfx', sound: 'sndFrogStart', x: player.x, y: player.y });
        }
        if (input.activePressed || state.tick % cadence === 0) {
          spawnFrogToxicGas(state, player.x, player.y, rng, {
            count: dense ? (hasTB ? 5 : 4) : hasTB ? 3 : 2,
            emitSound: state.tick % 8 === 0,
          });
        }
      }
      break;
    }
  }
}

function stepSnareTrapsAndFriendlies(state: SimState, rng: SeededRng): void {
  const player = state.player;
  const plantTB = player.mutant === 'plant' && hasMutation(player, 'throne_butt');

  // 1. Snare traps root nearby hostile enemies and execute <33% HP with Plant TB
  for (let i = state.props.length - 1; i >= 0; i--) {
    const prop = state.props[i]!;
    if (prop.kind !== 'snare_trap') continue;
    if (prop.lifeTicks !== undefined) {
      prop.lifeTicks -= 1;
      if (prop.lifeTicks <= 0) {
        state.props.splice(i, 1);
        continue;
      }
    }
    const rSq = prop.radius * prop.radius;
    const snap = [...state.enemies];
    for (let j = 0; j < snap.length; j++) {
      const e = snap[j]!;
      if (e.friendly || e.hp <= 0 || e.invulnerable || e.aiState === 'sleep' || e.aiState === 'disguised') continue;
      const dx = e.x - prop.x;
      const dy = e.y - prop.y;
      if (dx * dx + dy * dy <= rSq) {
        e.snaredTicks = Math.max(e.snaredTicks, 8);
        e.vx *= 0.2;
        e.vy *= 0.2;
        // Plant Throne Butt executes ALL snared enemies (including bosses!) at <= 33% HP!
        if (plantTB && e.hp <= e.maxHp * 0.33) {
          applyDamageToEnemy(state, e, e.hp + 10, 0, 0, rng, { isCrit: true });
          emitEvent(state, { type: 'sfx', sound: 'sndPlantTBKill', x: e.x, y: e.y });
        }
      }
    }
  }

  // 2. Friendly units (Rebel Allies & Plant Killer Saplings)
  const rebelTB = player.mutant === 'rebel' && hasMutation(player, 'throne_butt');
  for (let i = state.enemies.length - 1; i >= 0; i--) {
    const u = state.enemies[i]!;
    if (!u.friendly || u.hp <= 0) continue;
    u.prevX = u.x;
    u.prevY = u.y;
    u.animFrame = (u.animFrame + 0.25) % 8;
    if (u.hurtFlashTicks > 0) u.hurtFlashTicks -= 1;
    if (u.attackCooldown > 0) u.attackCooldown -= 1;

    // Find nearest hostile enemy
    let target = null;
    let bestSq = 220 * 220;
    for (let j = 0; j < state.enemies.length; j++) {
      const e = state.enemies[j]!;
      if (e.friendly || e.hp <= 0) continue;
      const dx = e.x - u.x;
      const dy = e.y - u.y;
      const dSq = dx * dx + dy * dy;
      if (dSq < bestSq) {
        bestSq = dSq;
        target = e;
      }
    }

    if (u.defId === 'plant_sapling') {
      // Sapling charges nearest hostile enemy
      if (target) {
        const dx = target.x - u.x;
        const dy = target.y - u.y;
        const dist = Math.hypot(dx, dy) || 1;
        const mv = moveCircleWithSlide(state.map, u.x, u.y, (dx / dist) * 2.8, (dy / dist) * 2.8, u.radius);
        u.x = mv.x;
        u.y = mv.y;
        u.facing = dx >= 0 ? 1 : -1;
        if (dist <= u.radius + target.radius + 4 && u.attackCooldown <= 0) {
          applyDamageToEnemy(state, target, 4, (dx / dist) * 2, (dy / dist) * 2, rng);
          u.attackCooldown = 10;
        }
      }
      // Sapling decays slowly over time
      if (state.tick % 45 === 0) {
        u.hp -= 1;
        if (u.hp <= 0) state.enemies.splice(i, 1);
      }
    } else if (u.defId === 'rebel_ally') {
      // Follow player gently, separate from sibling allies (no 1-pixel stacking!), and seek LOS to enemies!
      let steerX = 0;
      let steerY = 0;

      // 1. Separation force from other Rebel Allies
      for (let j = 0; j < state.enemies.length; j++) {
        const other = state.enemies[j]!;
        if (other === u || !other.friendly || other.defId !== 'rebel_ally' || other.hp <= 0) continue;
        const sdx = u.x - other.x;
        const sdy = u.y - other.y;
        const sDistSq = sdx * sdx + sdy * sdy;
        if (sDistSq < 20 * 20) {
          if (sDistSq < 0.01) {
            const tieAng = ((u.id * 2.39996) % (Math.PI * 2));
            steerX += Math.cos(tieAng) * 1.4;
            steerY += Math.sin(tieAng) * 1.4;
          } else {
            const sDist = Math.sqrt(sDistSq);
            const push = ((20 - sDist) / 20) * 1.5;
            steerX += (sdx / sDist) * push;
            steerY += (sdy / sDist) * push;
          }
        }
      }

      // 2. Follow player if far away, OR seek LOS to nearby enemy when player stands still
      const pdx = player.x - u.x;
      const pdy = player.y - u.y;
      const pDist = Math.hypot(pdx, pdy);
      const hasTargetLos = target ? hasLineOfSight(state.map, u.x, u.y, target.x, target.y) : false;

      if (pDist > 42) {
        steerX += (pdx / pDist) * 2.0;
        steerY += (pdy / pDist) * 2.0;
      } else if (target && !hasTargetLos && pDist < 110) {
        const tdx = target.x - u.x;
        const tdy = target.y - u.y;
        const tDist = Math.hypot(tdx, tdy) || 1;
        // Strafe-advance around corners to open LOS
        const flankSign = (u.id & 1) === 0 ? 1 : -1;
        const txDir = tdx / tDist;
        const tyDir = tdy / tDist;
        steerX += (txDir * 0.72 - tyDir * 0.45 * flankSign) * 1.8;
        steerY += (tyDir * 0.72 + txDir * 0.45 * flankSign) * 1.8;
      }

      const steerLen = Math.hypot(steerX, steerY);
      if (steerLen > 0.08) {
        const stepSpd = Math.min(2.2, steerLen);
        const mv = moveCircleWithSlide(
          state.map,
          u.x,
          u.y,
          (steerX / steerLen) * stepSpd,
          (steerY / steerLen) * stepSpd,
          u.radius,
        );
        u.x = mv.x;
        u.y = mv.y;
      }

      if (target) {
        const dx = target.x - u.x;
        const dy = target.y - u.y;
        u.aimAngle = Math.atan2(dy, dx);
        u.facing = dx >= 0 ? 1 : -1;
        if (u.attackCooldown <= 0 && hasLineOfSight(state.map, u.x, u.y, target.x, target.y)) {
          const ang = u.aimAngle + rng.range(-0.08, 0.08);
          state.projectiles.push({
            id: allocEntityId(state),
            kind: 'bullet',
            team: 'player',
            x: u.x + Math.cos(ang) * 8,
            y: u.y + Math.sin(ang) * 8,
            prevX: u.x,
            prevY: u.y,
            vx: Math.cos(ang) * 14,
            vy: Math.sin(ang) * 14,
            angle: ang,
            radius: 3,
            damage: 3,
            lifeTicks: 50,
            maxLifeTicks: 50,
            pierce: 0,
            bounce: 0,
            explosionRadius: 0,
            sprite: 'sprAllyBullet',
            weaponId: 'rebel_ally_bullet',
            hitIds: [],
          });
          u.attackCooldown = rebelTB ? 6 : 12;
          emitEvent(state, { type: 'sfx', sound: 'sndPistol', x: u.x, y: u.y, pitchJitter: 0.15, volume: 0.6 });
        }
      }
      // Rebel Allies slowly lose HP over time (NT parity!)
      if (state.tick % 60 === 0) {
        u.hp -= 1;
        if (u.hp <= 0) {
          state.enemies.splice(i, 1);
          player.allyCount = Math.max(0, player.allyCount - 1);
        }
      }
    }
  }
}

function collectPickupsAndChests(state: SimState, input: InputFrame, rng: SeededRng): void {
  const player = state.player;
  if (!player.alive) return;

  // 0. [E] World Prop Interactions: Y.V.'s Crib exit car (`venuz_car_exit`) & Vault Proto Chest (`proto_chest`)
  let propConsumedE = false;
  if (input.pickupPressed) {
    for (let i = 0; i < state.props.length; i++) {
      const prop = state.props[i]!;
      if (prop.kind === 'venuz_car_exit' && state.areaCode === '$$$') {
        if (Math.hypot(player.x - prop.x, player.y - prop.y) <= 36) {
          triggerCribExitPortal(state, prop.x, prop.y);
          propConsumedE = true;
          break;
        }
      } else if (prop.kind === 'proto_chest') {
        if (Math.hypot(player.x - prop.x, player.y - prop.y) <= 34) {
          interactProtoChest(state, prop);
          propConsumedE = true;
          break;
        }
      }
    }
  }

  // 1. Sync Crown of Life ammo_chest sprites dynamically (Bug #11) & open unopened chests on contact
  const lifeNeedsHp = state.crown === 'life' && player.hp < player.maxHp;
  for (let i = 0; i < state.props.length; i++) {
    const prop = state.props[i]!;
    if (prop.opened || prop.mimic) continue;
    if (prop.kind === 'ammo_chest' && state.crown === 'life') {
      prop.sprite = lifeNeedsHp ? 'sprHealthChest' : 'sprAmmoChest';
      prop.openSprite = lifeNeedsHp ? 'sprHealthChestOpen' : 'sprAmmoChestOpen';
    }
    if (
      prop.kind === 'weapon_chest' ||
      prop.kind === 'big_weapon_chest' ||
      prop.kind === 'giant_weapon_chest' ||
      prop.kind === 'giant_ammo_chest' ||
      prop.kind === 'ammo_chest' ||
      prop.kind === 'health_chest' ||
      prop.kind === 'pizza_chest' ||
      prop.kind === 'idpd_canister'
    ) {
      if (circleOverlap(player.x, player.y, player.radius + 9, prop.x, prop.y, prop.radius)) {
        openChest(state, prop, rng);
      }
    }
  }

  // 2. Collect non-weapon pickups automatically; Crown of Protection heals on walking over fresh weapons; weapon pickup on E
  let nearestWep: PickupEntity | null = null;
  let nearestWepDistSq = 34 * 34;

  for (let i = state.pickups.length - 1; i >= 0; i--) {
    const pk = state.pickups[i]!;
    if ((pk.pickupGraceTicks ?? 0) > 0) continue;
    const dx = pk.x - player.x;
    const dy = pk.y - player.y;
    const dSq = dx * dx + dy * dy;

    if (pk.kind === 'weapon') {
      // Crown of Protection: walking over a fresh ground weapon heals +1 HP (+2 with Second Stomach) once!
      if (
        state.crown === 'protection' &&
        pk.value > 0 &&
        player.hp < player.maxHp &&
        dSq <= (player.radius + 10) * (player.radius + 10)
      ) {
        healPlayer(state, hasMutation(player, 'second_stomach') ? 2 : 1);
        pk.value = 0;
        emitEvent(state, { type: 'sfx', sound: 'sndHPPickup', x: pk.x, y: pk.y });
      }
      if (dSq < nearestWepDistSq) {
        nearestWepDistSq = dSq;
        nearestWep = pk;
      }
      continue;
    }

    if (dSq > (player.radius + 10) * (player.radius + 10)) continue;

    switch (pk.kind) {
      case 'rad':
      case 'big_rad':
        addRads(state, pk.value, rng);
        emitEvent(state, { type: 'sfx', sound: 'sndRadPickup', x: pk.x, y: pk.y, pitchJitter: 0.12 });
        // Frog Ultra A (DISTANCE): 25% chance for rad pickups to spawn Toxic Gas Cloud!
        if (player.mutant === 'frog' && hasUltra(player, 'frog_a') && rng.chance(0.25)) {
          spawnFrogToxicGas(state, pk.x, pk.y, rng, { count: 3 });
        }
        state.pickups.splice(i, 1);
        break;

      case 'ammo':
      case 'cursed_ammo': {
        const aType = pk.ammoType ?? rng.pick(NON_MELEE_AMMO_TYPES);
        const gained = addAmmoToPool(state, aType, pk.value);
        emitEvent(state, {
          type: 'sfx',
          sound: pk.kind === 'cursed_ammo' ? 'sndCursedPickup' : 'sndAmmoPickup',
          x: pk.x,
          y: pk.y,
          pitchJitter: 0.1,
        });
        if (gained > 0) {
          emitEvent(state, {
            type: 'pickup_text',
            x: pk.x,
            y: pk.y - 8,
            text: `+${gained} ${aType.toUpperCase()}`,
            color: pk.kind === 'cursed_ammo' ? '#d966ff' : '#ffe066',
          });
        }
        state.pickups.splice(i, 1);
        break;
      }

      case 'hp': {
        const mult = hasMutation(player, 'second_stomach') ? 2 : 1;
        const hasteBonus = state.crown === 'haste' ? 1 : 0;
        const healAmt = pk.value * mult + hasteBonus;
        if (player.hp < player.maxHp || player.headlessTicks > 0) {
          healPlayer(state, healAmt);
          emitEvent(state, {
            type: 'sfx',
            sound: healAmt >= 4 ? 'sndHPPickupBig' : 'sndHPPickup',
            x: pk.x,
            y: pk.y,
          });
          state.pickups.splice(i, 1);
        }
        break;
      }

      case 'portal_strike': {
        const cap = hasUltra(player, 'rogue_a') ? 6 : 3;
        if (player.portalStrikes < cap) {
          player.portalStrikes = Math.min(cap, player.portalStrikes + pk.value);
          emitEvent(state, { type: 'sfx', sound: 'sndRogueCanister', x: pk.x, y: pk.y });
          state.pickups.splice(i, 1);
        }
        break;
      }
    }
  }

  // Pick up nearest weapon when pressing E (pickupPressed) — resolve by reference so earlier splices never shift index!
  if (input.pickupPressed && !propConsumedE && nearestWep !== null) {
    const pk = nearestWep;
    if (
      pk.weaponId &&
      givePlayerWeapon(state, pk.weaponId, undefined, true, {
        cursed: pk.cursed,
        grantBonus: pk.value > 0,
      })
    ) {
      const wepIdx = state.pickups.indexOf(pk);
      if (wepIdx !== -1) {
        state.pickups.splice(wepIdx, 1);
      }
    }
  }
}

/**
 * Full 1-tick player movement, aiming, weapon firing, mutant passives/actives/ultras,
 * pickups/chests, friendly allies, and swept projectile combat resolution.
 */
export function stepPlayerAndCombat(
  state: SimState,
  input: InputFrame,
  rng: SeededRng,
): void {
  const player = state.player;

  // 1. Update player timers & headless state
  if (player.alive) {
    player.prevX = player.x;
    player.prevY = player.y;

    if (player.iframes > 0) player.iframes -= 1;
    if (player.hurtFlashTicks > 0) player.hurtFlashTicks -= 1;
    if (player.gunWarrantTicks > 0) {
      player.gunWarrantTicks -= 1;
      if (player.gunWarrantTicks === 0) {
        emitEvent(state, { type: 'sfx', sound: 'sndFishWarrantEnd', x: player.x, y: player.y });
      }
    }

    // Chicken headless countdown (dies when it reaches 0!)
    if (player.mutant === 'chicken' && player.headlessTicks > 0) {
      player.headlessTicks -= 1;
      if (player.headlessTicks > 0 && player.headlessTicks % 10 === 0) {
        emitEvent(state, {
          type: 'sfx',
          sound: 'sndChickenHeadlessLoop',
          x: player.x,
          y: player.y,
          volume: 0.7,
        });
      }
      if (player.headlessTicks <= 0) {
        player.alive = false;
        state.phase = 'game_over';
        clearPortalCarryover(state);
        if (!player.lastDamageCause) {
          player.lastDamageCause = 'BLED OUT HEADLESS';
        }
        if (!player.lastKillerSprite) {
          player.lastKillerSprite = 'sprMutant9Dead';
        }
        emitEvent(state, {
          type: 'sfx',
          sound: MUTANTS.chicken.sounds.dead,
          x: player.x,
          y: player.y,
        });
        emitEvent(state, {
          type: 'player_died',
          cause: player.lastDamageCause,
          killerSprite: player.lastKillerSprite,
          areaCode: state.areaCode,
          loop: state.loop,
          kills: state.stats.kills,
        });
        return;
      }
    }

    // Aim & facing
    const aimDx = input.aimWorldX - player.x;
    const aimDy = input.aimWorldY - player.y;
    if (aimDx * aimDx + aimDy * aimDy > 1e-4) {
      player.aimAngle = Math.atan2(aimDy, aimDx);
      player.facing = aimDx >= 0 ? 1 : -1;
    }

    // Weapon swap (Q) — 15 authentic NT weapon-class sndSwap* triggers!
    if (input.swapPressed && player.weapons[1] !== null) {
      player.activeSlot = player.activeSlot === 0 ? 1 : 0;
      const swappedSlot = player.weapons[player.activeSlot];
      const swapSound = swappedSlot
        ? swapSoundForWeapon(getWeaponDef(swappedSlot.weaponId), swappedSlot.cursed)
        : 'sndSwapPistol';
      emitEvent(state, {
        type: 'sfx',
        sound: swapSound,
        x: player.x,
        y: player.y,
      });
    }

    // Subtle purple curse sparkles when carrying any cursed weapon
    if ((player.weapons[0]?.cursed || player.weapons[1]?.cursed) && state.tick % 10 === 0) {
      emitEvent(state, {
        type: 'particle',
        kind: 'curse',
        x: player.x + rng.range(-5, 5),
        y: player.y + rng.range(-5, 5),
        vx: rng.range(-0.3, 0.3),
        vy: rng.range(-0.8, -0.3),
        color: '#c44dff',
        size: 2.5,
        life: 10,
      });
    }

    // Tick weapon reloads, reload-complete SFX, kick recovery, and active/Pop-Pop bursts on BOTH slots
    const hasLaserBrain = hasMutation(player, 'laser_brain');
    for (let s = 0; s < 2; s++) {
      const slot = player.weapons[s];
      if (!slot) continue;
      if (slot.reloadTicks > 0) {
        slot.reloadTicks -= 1;
        if (slot.reloadTicks === 0 && slot.maxReloadTicks >= 12) {
          const reloadSfx = reloadCompleteSoundForWeapon(getWeaponDef(slot.weaponId), hasLaserBrain);
          if (reloadSfx) {
            emitEvent(state, {
              type: 'sfx',
              sound: reloadSfx,
              x: player.x,
              y: player.y,
              pitchJitter: 0.06,
              volume: 0.48,
            });
          }
        }
      }
      if (slot.kickOffset > 0) {
        slot.kickOffset *= 0.7;
        if (slot.kickOffset < 0.1) slot.kickOffset = 0;
      }
      if (slot.burstRemaining > 0) {
        slot.burstTimer -= 1;
        if (slot.burstTimer <= 0) {
          const wep = getWeaponDef(slot.weaponId);
          const freeBonus = slotFreeBurstShots.get(slot) ?? 0;
          const isFreeTick = player.gunWarrantTicks > 0 || freeBonus > 0;
          const ammoCost = isFreeTick ? 0 : wep.ammoCost;
          const radCost = isFreeTick ? 0 : (wep.radCost ?? 0);
          const hasAmmo = wep.ammoType === 'melee' || player.ammo[wep.ammoType] >= ammoCost;
          const hasRads = radCost === 0 || player.rads >= radCost;

          if (!hasAmmo || !hasRads) {
            slot.burstRemaining = 0;
            slotFreeBurstShots.set(slot, 0);
          } else {
            if (freeBonus > 0 && player.gunWarrantTicks <= 0) {
              slotFreeBurstShots.set(slot, freeBonus - 1);
            }
            if (wep.ammoType !== 'melee' && ammoCost > 0) {
              player.ammo[wep.ammoType] = Math.max(0, player.ammo[wep.ammoType] - ammoCost);
            }
            if (radCost > 0) {
              player.rads = Math.max(0, player.rads - radCost);
            }
            const jitterRange = slotBurstJitter.get(slot) ?? 0;
            const jitter = jitterRange > 0 ? rng.range(-jitterRange, jitterRange) : 0;
            spawnWeaponShot(state, slot, wep, player.aimAngle + jitter, rng);
            slot.burstRemaining -= 1;
            const nextInterval = slotBurstInterval.get(slot) ?? Math.max(1, wep.burstIntervalTicks);
            slot.burstTimer = Math.max(1, nextInterval);
          }
        }
      }
    }

    // Mutant Active Abilities (RMB) + pending Rogue rolling Portal Strike carpet
    handleMutantActive(state, input, player.aimAngle, rng);
    stepPendingPortalStrikes(state, rng);

    // Halt same-tick player actions (movement, weapon fire, Gamma Guts, chest/pickup collection)
    // if the player died during their own active (Robot cursed eat, Skeleton Blood Gamble, Rogue Portal Strike)!
    if (player.alive) {
    // Movement calculation with Vlambeer-snappy accel/friction & biome terrain traction (Extra Feet immunity!)
    let moveDx = 0;
    let moveDy = 0;
    const baseSpeed = getPlayerMoveSpeed(player);
    const hasExtraFeet = hasMutation(player, 'extra_feet');

    if (player.rolling) {
      const rollSpeed = baseSpeed * 1.7;
      moveDx = player.rollDirX * rollSpeed;
      moveDy = player.rollDirY * rollSpeed;
      player.activeTimer -= 1;
      if (player.activeTimer <= 0) {
        player.rolling = false;
      }
    } else if (player.shielding && !hasUltra(player, 'crystal_b')) {
      moveDx = 0;
      moveDy = 0;
    } else if (player.mutant === 'frog') {
      // Frog Passive (CAN'T STAND STILL): continuously moves in last input direction unless rooted by Active RMB!
      if (player.frogRooted) {
        moveDx = 0;
        moveDy = 0;
      } else {
        let dir = frogMoveDir.get(state);
        if (!dir) {
          dir = { x: 1, y: 0 };
          frogMoveDir.set(state, dir);
        }
        const len = Math.hypot(input.moveX, input.moveY);
        if (len > 0.01) {
          dir.x = input.moveX / len;
          dir.y = input.moveY / len;
        }
        const isSticky =
          !hasExtraFeet &&
          (state.biome === 'caves' || state.biome === 'cursed_caves' || state.biome === 'oasis');
        const terrainSpeedMult = isSticky ? 0.84 : 1.0;
        moveDx = dir.x * baseSpeed * terrainSpeedMult;
        moveDy = dir.y * baseSpeed * terrainSpeedMult;
      }
    } else {
      const len = Math.hypot(input.moveX, input.moveY);
      const isIce = !hasExtraFeet && state.biome === 'frozen_city';
      const isSticky =
        !hasExtraFeet &&
        (state.biome === 'caves' || state.biome === 'cursed_caves' || state.biome === 'oasis');
      const accel = isIce ? PLAYER_ICE_ACCEL : isSticky ? PLAYER_STICKY_ACCEL : PLAYER_GROUND_ACCEL;
      const friction = isIce ? PLAYER_ICE_FRICTION : isSticky ? PLAYER_STICKY_FRICTION : PLAYER_GROUND_FRICTION;
      const terrainSpeedMult = isSticky ? 0.84 : 1.0;

      if (len > 0.01) {
        const clamped = Math.min(1, len);
        const speedMult = player.shielding && hasUltra(player, 'crystal_b') ? 0.45 : 1.0;
        const targetVx = (input.moveX / len) * clamped * baseSpeed * speedMult * terrainSpeedMult;
        const targetVy = (input.moveY / len) * clamped * baseSpeed * speedMult * terrainSpeedMult;
        moveDx = player.vx + (targetVx - player.vx) * accel;
        moveDy = player.vy + (targetVy - player.vy) * accel;
      } else {
        moveDx = player.vx * friction;
        moveDy = player.vy * friction;
        if (moveDx * moveDx + moveDy * moveDy < PLAYER_STOP_SPEED_SQ) {
          moveDx = 0;
          moveDy = 0;
        }
      }
    }

    if (moveDx !== 0 || moveDy !== 0) {
      // Partition solid props into flat-faced rectangular cover AABBs (cars, generators, desks)
      // and cylindrical round props (barrels, pipes, pillars) that support smooth circular corner-gliding!
      let solidPropBoxes: SolidBox[] | undefined;
      let roundSolidProps:
        | Array<{ id: number; x: number; y: number; radius: number; minDist: number; minDistSq: number }>
        | undefined;
      if (!state.portal.entered) {
        for (let i = 0; i < state.props.length; i++) {
          const prop = state.props[i]!;
          if (!prop.solid || prop.hp <= 0 || prop.opened) continue;
          if (ROUND_SOLID_PROP_KINDS.has(prop.kind)) {
            const propR = Math.max(4, prop.radius * 0.72);
            const nominalMinDist = player.radius + propR;
            const ovDx = player.x - prop.x;
            const ovDy = player.y - prop.y;
            const startDistSq = ovDx * ovDx + ovDy * ovDy;
            // Unstuck safety: if player already overlaps this round prop, skip so player can walk free
            if (startDistSq < (nominalMinDist - 0.05) * (nominalMinDist - 0.05)) {
              continue;
            }
            const nominalMinDistSq = nominalMinDist * nominalMinDist;
            const minDistSq = startDistSq < nominalMinDistSq ? startDistSq : nominalMinDistSq;
            const minDist = startDistSq < nominalMinDistSq ? Math.sqrt(startDistSq) : nominalMinDist;
            if (!roundSolidProps) roundSolidProps = [];
            roundSolidProps.push({
              id: prop.id,
              x: prop.x,
              y: prop.y,
              radius: propR,
              minDist,
              minDistSq,
            });
            continue;
          }
          const half = Math.max(4, prop.radius * 0.8);
          const bx0 = prop.x - half;
          const by0 = prop.y - half;
          const bx1 = prop.x + half;
          const by1 = prop.y + half;
          // Unstuck safety: if player already overlaps this prop, skip it so player can cleanly walk free
          const nearX = player.x < bx0 ? bx0 : player.x > bx1 ? bx1 : player.x;
          const nearY = player.y < by0 ? by0 : player.y > by1 ? by1 : player.y;
          const ovDx = player.x - nearX;
          const ovDy = player.y - nearY;
          if (ovDx * ovDx + ovDy * ovDy < player.radius * player.radius) {
            continue;
          }
          if (!solidPropBoxes) solidPropBoxes = [];
          solidPropBoxes.push({ x: bx0, y: by0, w: half * 2, h: half * 2 });
        }
      }

      let mv = moveCircleWithSlide(
        state.map,
        player.x,
        player.y,
        moveDx,
        moveDy,
        player.radius,
        solidPropBoxes,
      );

      // Resolve swept circular collision + tangent corner-glide around cylindrical props (barrels, pipes, pillars)
      // while jointly enforcing BOTH wall/box clearance AND strict round-prop non-penetration so wall clamping
      // can never push the player back inside a solid barrel and trigger next-tick overlap bypass.
      if (roundSolidProps) {
        const activeRoundProps = roundSolidProps;
        const overlapsAnyRoundProp = (x: number, y: number): boolean => {
          for (let i = 0; i < activeRoundProps.length; i++) {
            const rp = activeRoundProps[i]!;
            const dx = x - rp.x;
            const dy = y - rp.y;
            if (dx * dx + dy * dy < rp.minDistSq) {
              return true;
            }
          }
          return false;
        };

        const findEarliestRoundHit = (
          x0: number,
          y0: number,
          dx: number,
          dy: number,
        ): { t: number; prop: (typeof activeRoundProps)[number] | null } => {
          const a = dx * dx + dy * dy;
          let earliestT = 2;
          let hitProp: (typeof activeRoundProps)[number] | null = null;
          if (a > 1e-12) {
            const tangentEps = -1e-7 * Math.sqrt(a);
            for (let i = 0; i < activeRoundProps.length; i++) {
              const rp = activeRoundProps[i]!;
              const fx = x0 - rp.x;
              const fy = y0 - rp.y;
              const b = 2 * (fx * dx + fy * dy);
              // Ignore purely tangent or outward motion (including floating-point noise on tangent slides)
              if (b >= tangentEps) continue;
              const c = fx * fx + fy * fy - rp.minDistSq;
              if (c <= 1e-9) {
                if (0 < earliestT) {
                  earliestT = 0;
                  hitProp = rp;
                }
                continue;
              }
              const disc = b * b - 4 * a * c;
              if (disc < 0) continue;
              const t = (-b - Math.sqrt(disc)) / (2 * a);
              if (t >= 0 && t <= 1 && t < earliestT) {
                earliestT = t;
                hitProp = rp;
              }
            }
          }
          if (!hitProp && overlapsAnyRoundProp(x0 + dx, y0 + dy)) {
            let worstPen = -Infinity;
            for (let i = 0; i < activeRoundProps.length; i++) {
              const rp = activeRoundProps[i]!;
              const pen = rp.minDist - Math.hypot(x0 + dx - rp.x, y0 + dy - rp.y);
              if (pen > worstPen) {
                worstPen = pen;
                hitProp = rp;
              }
            }
            earliestT = 0;
          }
          return { t: earliestT, prop: hitProp };
        };

        const segmentClearsRoundProps = (
          x0: number,
          y0: number,
          x1: number,
          y1: number,
        ): boolean => {
          if (overlapsAnyRoundProp(x1, y1)) return false;
          return findEarliestRoundHit(x0, y0, x1 - x0, y1 - y0).prop === null;
        };

        const trySlideJointly = (
          fromX: number,
          fromY: number,
          sdx: number,
          sdy: number,
        ): { x: number; y: number; hitX: boolean; hitY: boolean } => {
          if (sdx === 0 && sdy === 0) {
            return { x: fromX, y: fromY, hitX: false, hitY: false };
          }
          const full = moveCircleWithSlide(
            state.map,
            fromX,
            fromY,
            sdx,
            sdy,
            player.radius,
            solidPropBoxes,
          );
          if (segmentClearsRoundProps(fromX, fromY, full.x, full.y)) {
            return { x: full.x, y: full.y, hitX: full.hitX, hitY: full.hitY };
          }
          let lo = 0;
          let hi = 1;
          let bestX = fromX;
          let bestY = fromY;
          let bestHitX = full.hitX;
          let bestHitY = full.hitY;
          for (let iter = 0; iter < 8; iter++) {
            const mid = (lo + hi) * 0.5;
            const cand = moveCircleWithSlide(
              state.map,
              fromX,
              fromY,
              sdx * mid,
              sdy * mid,
              player.radius,
              solidPropBoxes,
            );
            if (segmentClearsRoundProps(fromX, fromY, cand.x, cand.y)) {
              lo = mid;
              bestX = cand.x;
              bestY = cand.y;
              bestHitX = cand.hitX;
              bestHitY = cand.hitY;
            } else {
              hi = mid;
            }
          }
          return { x: bestX, y: bestY, hitX: bestHitX, hitY: bestHitY };
        };

        const startX = player.x;
        const startY = player.y;
        const segDx = mv.x - startX;
        const segDy = mv.y - startY;
        const firstHit = findEarliestRoundHit(startX, startY, segDx, segDy);

        if (firstHit.prop) {
          const hitRp = firstHit.prop;
          const stepLen = Math.hypot(moveDx, moveDy);
          const mdx = stepLen > 1e-6 ? moveDx / stepLen : 0;
          const mdy = stepLen > 1e-6 ? moveDy / stepLen : 0;

          // 1. Advance cleanly up to contact without penetrating walls, boxes, or any round prop
          let contactX = startX;
          let contactY = startY;
          let approachHitX = false;
          let approachHitY = false;
          if (firstHit.t > 1e-4) {
            const tSafe = Math.max(0, firstHit.t - 1e-3);
            const candX = startX + segDx * tSafe;
            const candY = startY + segDy * tSafe;
            if (
              !isCircleOverlappingSolid(state.map, candX, candY, player.radius, solidPropBoxes) &&
              segmentClearsRoundProps(startX, startY, candX, candY)
            ) {
              contactX = candX;
              contactY = candY;
              approachHitX = mv.hitX && Math.abs(moveDx) > 1e-6 && Math.abs(segDx) < Math.abs(moveDx) - 1e-4;
              approachHitY = mv.hitY && Math.abs(moveDy) > 1e-6 && Math.abs(segDy) < Math.abs(moveDy) - 1e-4;
            } else {
              const appr = trySlideJointly(startX, startY, segDx * tSafe, segDy * tSafe);
              contactX = appr.x;
              contactY = appr.y;
              approachHitX = appr.hitX;
              approachHitY = appr.hitY;
            }
          }

          // 2. Smooth tangent glide around the blocking cylindrical prop while staying outside ALL solids
          let finalX = contactX;
          let finalY = contactY;
          let slideHitX = false;
          let slideHitY = false;

          if (stepLen > 1e-4) {
            const ox = contactX - hitRp.x;
            const oy = contactY - hitRp.y;
            const oLen = Math.hypot(ox, oy);
            const rx = oLen > 1e-6 ? ox / oLen : -mdx;
            const ry = oLen > 1e-6 ? oy / oLen : -mdy;

            const intoDot = -(mdx * rx + mdy * ry);
            const cross = mdx * ry - mdy * rx;
            let side: 1 | -1;
            if (Math.abs(cross) >= 0.08) {
              side = cross > 0 ? 1 : -1;
            } else {
              // Head-on tie-break: steer toward whichever side has player-radius clearance
              const probeDist = hitRp.minDist + 2;
              const posX = hitRp.x + ry * probeDist;
              const posY = hitRp.y - rx * probeDist;
              const negX = hitRp.x - ry * probeDist;
              const negY = hitRp.y + rx * probeDist;
              const posOpen =
                !isCircleOverlappingSolid(state.map, posX, posY, player.radius, solidPropBoxes) &&
                !overlapsAnyRoundProp(posX, posY);
              const negOpen =
                !isCircleOverlappingSolid(state.map, negX, negY, player.radius, solidPropBoxes) &&
                !overlapsAnyRoundProp(negX, negY);
              if (posOpen !== negOpen) {
                side = posOpen ? 1 : -1;
              } else {
                side = (hitRp.id & 1) === 0 ? 1 : -1;
              }
            }

            const remDx = mv.x - contactX;
            const remDy = mv.y - contactY;
            const tanX = side * ry;
            const tanY = -side * rx;
            const naturalSlide = Math.max(0, remDx * tanX + remDy * tanY);
            const assistSlide = intoDot > 0.35 ? Math.min(stepLen * 0.65, 2.2) : 0;
            const slideAmt = Math.max(naturalSlide, assistSlide);

            if (slideAmt > 1e-4) {
              const primary = trySlideJointly(contactX, contactY, tanX * slideAmt, tanY * slideAmt);
              finalX = primary.x;
              finalY = primary.y;
              slideHitX = primary.hitX;
              slideHitY = primary.hitY;

              // Only try opposite tangent when genuinely near head-on so corner-assist never oscillates
              // backward into a wall-barrel wedge while still escaping head-on deadlocks beside a wall.
              if (intoDot > 0.35 && Math.abs(cross) < 0.18) {
                const primaryMovedSq =
                  (primary.x - contactX) * (primary.x - contactX) +
                  (primary.y - contactY) * (primary.y - contactY);
                const altAmt = Math.max(assistSlide, Math.min(stepLen * 0.65, 2.2));
                if (primaryMovedSq < altAmt * 0.5 * (altAmt * 0.5)) {
                  const alt = trySlideJointly(contactX, contactY, -tanX * altAmt, -tanY * altAmt);
                  const altMovedSq =
                    (alt.x - contactX) * (alt.x - contactX) +
                    (alt.y - contactY) * (alt.y - contactY);
                  if (altMovedSq > primaryMovedSq + 1e-4) {
                    finalX = alt.x;
                    finalY = alt.y;
                    slideHitX = alt.hitX;
                    slideHitY = alt.hitY;
                  }
                }
              }
            }
          }

          // Final defensive invariant: never commit a position inside any active round prop
          if (overlapsAnyRoundProp(finalX, finalY)) {
            finalX = overlapsAnyRoundProp(contactX, contactY) ? startX : contactX;
            finalY = overlapsAnyRoundProp(contactX, contactY) ? startY : contactY;
          }

          const hitXFlag = approachHitX || slideHitX;
          const hitYFlag = approachHitY || slideHitY;
          mv = {
            x: finalX,
            y: finalY,
            hitX: hitXFlag,
            hitY: hitYFlag,
            hitWall: hitXFlag || hitYFlag,
          };
        }
      }
      player.vx = mv.x - player.x;
      player.vy = mv.y - player.y;
      player.x = mv.x;
      player.y = mv.y;
      player.animFrame = (player.animFrame + 0.35) % 8;

      // Frog bounces off walls & Ultra B (INTIMACY) leaves a continuous toxic gas trail while moving!
      if (player.mutant === 'frog') {
        const dir = frogMoveDir.get(state);
        if (dir && mv.hitWall) {
          if (mv.hitX) dir.x = -dir.x;
          if (mv.hitY) dir.y = -dir.y;
          if (!mv.hitX && !mv.hitY) {
            dir.x = -dir.x;
            dir.y = -dir.y;
          }
        }
        if (hasUltra(player, 'frog_b') && state.tick % 5 === 0) {
          spawnFrogToxicGas(state, player.x, player.y, rng, {
            count: 1,
            speedMult: 0.55,
            lifeTicks: 42,
          });
        }
      }

      // Biome & mutant-specific footstep SFX while walking
      const movedSq = player.vx * player.vx + player.vy * player.vy;
      if (!player.rolling && !player.shielding && movedSq > 1.4 && state.tick % 9 === 0) {
        emitEvent(state, {
          type: 'sfx',
          sound: footstepSoundForBiome(state.biome, player.mutant, state.tick),
          x: player.x,
          y: player.y,
          pitchJitter: 0.08,
          volume: 0.3,
        });
      }

      // Hammerhead: pushing into a wall for 0.5s (15 ticks) carves through!
      if (mv.hitWall && hasMutation(player, 'hammerhead') && player.hammerheadTicks > 0) {
        player.hammerheadWallTicks += 1;
        if (player.hammerheadWallTicks >= 15) {
          const dirLen = Math.hypot(moveDx, moveDy) || 1;
          const carveX = player.x + (moveDx / dirLen) * (player.radius + 8);
          const carveY = player.y + (moveDy / dirLen) * (player.radius + 8);
          const carved = carveCircle(state.map, carveX, carveY, 15, true);
          player.hammerheadWallTicks = 0;
          if (carved > 0) {
            player.hammerheadTicks = Math.max(0, player.hammerheadTicks - carved);
            emitEvent(state, { type: 'sfx', sound: 'sndHammerHeadProc', x: carveX, y: carveY });
            emitEvent(state, { type: 'shake', trauma: 0.25 });
          }
        }
      } else {
        player.hammerheadWallTicks = 0;
      }
    } else {
      player.vx = 0;
      player.vy = 0;
      player.hammerheadWallTicks = 0;
    }

    // Primary weapon firing (LMB)
    if (!player.shielding && (input.fireHeld || input.firePressed)) {
      tryFireWeaponSlot(state, player.activeSlot, player.aimAngle, input.firePressed, rng);
    }

    // Gamma Guts: per-enemy 4-tick cadence (never skipped due to bullet hurtFlashTicks!)
    // Snapshot enemies array because GammaBlast AOE kills can splice multiple enemies in one tick!
    if (player.alive && hasMutation(player, 'gamma_guts')) {
      const gammaSnap = [...state.enemies];
      for (let i = 0; i < gammaSnap.length; i++) {
        const e = gammaSnap[i]!;
        if (
          e.friendly ||
          e.hp <= 0 ||
          e.elevated ||
          e.invulnerable ||
          e.aiState === 'sleep' ||
          e.aiState === 'disguised'
        ) {
          continue;
        }
        const lastTick = gammaGutsLastTick.get(e);
        if (lastTick !== undefined && state.tick >= lastTick && state.tick - lastTick < 4) {
          continue;
        }
        if (circleOverlap(player.x, player.y, player.radius + 2, e.x, e.y, e.radius)) {
          gammaGutsLastTick.set(e, state.tick);
          applyDamageToEnemy(state, e, 6, (e.x - player.x) * 0.4, (e.y - player.y) * 0.4, rng, {
            fromGammaGuts: true,
          });
          if (
            !e.isBoss &&
            e.hp > 0 &&
            e.hp <= 6 &&
            e.contactDamage > 0 &&
            circleOverlap(player.x, player.y, player.radius, e.x, e.y, e.radius)
          ) {
            applyDamageToEnemy(state, e, 6, (e.x - player.x) * 0.4, (e.y - player.y) * 0.4, rng, {
              fromGammaGuts: true,
            });
          }
        }
      }
    }

    // Collect pickups & open chests
    collectPickupsAndChests(state, input, rng);
    }
  } else {
    // Still resolve in-flight Rogue Portal Strikes even if Rogue died mid-call
    stepPendingPortalStrikes(state, rng);
  }

  // 2. Step snare traps & friendly allies
  stepSnareTrapsAndFriendlies(state, rng);

  // 3. Step all projectiles with swept collision (pass cursor for Nuke steering)
  stepProjectiles(state, rng, input.aimWorldX, input.aimWorldY);
}
