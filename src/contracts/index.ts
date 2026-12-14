/**
 * Canonical shared TypeScript contracts for Krunked Throne.
 * Owned by @architect (see ARCHITECTURE.md & SPEC.md).
 * All modules import shared types from this file to guarantee zero interface drift.
 */

export const SIM_HZ = 30;
export const SIM_DT = 1 / SIM_HZ;
export const TILE_SIZE = 16;
export const LOGICAL_WIDTH_4_3 = 320;
export const LOGICAL_WIDTH_16_9 = 426;
export const LOGICAL_HEIGHT = 240;
export const PLAYER_IFRAMES = 9;
export const PORTAL_PULL_TICKS = 42;
export const PORTAL_WARP_BEAT_TICKS = 26;
export const PORTAL_WARP_TICKS = PORTAL_PULL_TICKS + PORTAL_WARP_BEAT_TICKS;
export const PORTAL_CARRYOVER_MAX_WEAPONS = 10;
export const PORTAL_CARRYOVER_MAX_PICKUPS = 24;
export const PORTAL_CARRYOVER_SUCTION_RADIUS = 128;
export const PORTAL_CHEST_PULL_RADIUS = 44;
export const PORTAL_CARRYOVER_WEAPON_GRACE_TICKS = 12;
export const PORTAL_CARRYOVER_PICKUP_GRACE_TICKS = 12;

// ============================================================================
// 1. ASSET MANIFEST & ORACLE CONTRACTS (@extractor -> @renderer, @audio, @gameplay)
// ============================================================================

export interface TpagRect {
  srcX: number;
  srcY: number;
  srcW: number;
  srcH: number;
  targetX: number;
  targetY: number;
  targetW: number;
  targetH: number;
  boundW: number;
  boundH: number;
  textureId: number;
}

export interface TexturePageDef {
  id: number;
  groupName: string;
  file: string;
  width: number;
  height: number;
  embedded: boolean;
}

export interface SpriteDef {
  id: number;
  name: string;
  width: number;
  height: number;
  originX: number;
  originY: number;
  bboxLeft: number;
  bboxRight: number;
  bboxTop: number;
  bboxBottom: number;
  bboxMode: number;
  sepMasks: number;
  playbackSpeed: number;
  playbackSpeedType: number;
  frames: TpagRect[];
}

export type SoundSourceType = 'audo-wav' | 'audo-ogg' | 'external-ogg' | 'fallback-synth';

export interface SoundDef {
  id: number;
  name: string;
  flags: number;
  file: string;
  volume: number;
  pitch: number;
  groupId: number;
  audioId: number;
  sourceType: SoundSourceType;
  path: string;
}

export interface FontGlyph {
  charCode: number;
  x: number;
  y: number;
  w: number;
  h: number;
  shift: number;
  offset: number;
}

export interface FontDef {
  id: number;
  name: string;
  displayName: string;
  tpag: TpagRect;
  scaleX: number;
  scaleY: number;
  lineHeight: number;
  ascender: number;
  glyphs: Record<number, FontGlyph>;
}

export interface ObjectDef {
  id: number;
  name: string;
  spriteId: number;
  spriteName: string | null;
  visible: boolean;
  solid: boolean;
  depth: number;
  persistent: boolean;
  parentId: number;
  textureMaskId: number;
}

export interface AssetManifestStats {
  spriteCount: number;
  tpagCount: number;
  objectCount: number;
  soundCount: number;
  audoCount: number;
  fontCount: number;
  looseOggCount: number;
}

export interface AssetManifest {
  version: number;
  generatedAt: string;
  sourceMode: 'steam' | 'fallback';
  textures: TexturePageDef[];
  sprites: Record<string, SpriteDef>;
  spritesById: string[];
  sounds: Record<string, SoundDef>;
  soundsById: string[];
  music: Record<string, string>;
  ambience: Record<string, string>;
  looseSounds: Record<string, string>;
  fonts: Record<string, FontDef>;
  objects: Record<string, ObjectDef>;
  shaders: string[];
  lang: Record<string, Record<string, string>>;
  stats: AssetManifestStats;
}

export interface OracleObjectEntry {
  name: string;
  parent: string | null;
  category: string;
  spriteName: string | null;
  depth: number | null;
  variables: string[];
  notes: string;
}

export interface OracleData {
  generatedAt: string;
  objectCount: number;
  objects: Record<string, OracleObjectEntry>;
  scripts: string[];
}

// ============================================================================
// 2. GAMEPLAY IDENTIFIERS & STATIC REGISTRIES (@gameplay)
// ============================================================================

export type MutantId =
  | 'fish'
  | 'crystal'
  | 'eyes'
  | 'melting'
  | 'plant'
  | 'yv'
  | 'steroids'
  | 'robot'
  | 'chicken'
  | 'rebel'
  | 'horror'
  | 'rogue'
  | 'skeleton'
  | 'frog';

export type AmmoType = 'melee' | 'bullet' | 'shell' | 'bolt' | 'explosive' | 'energy';

export type MutationId =
  | 'rhino_skin'
  | 'extra_feet'
  | 'plutonium_hunger'
  | 'rabbit_paw'
  | 'throne_butt'
  | 'lucky_shot'
  | 'bloodlust'
  | 'gamma_guts'
  | 'second_stomach'
  | 'back_muscle'
  | 'scarier_face'
  | 'euphoria'
  | 'long_arms'
  | 'boiling_veins'
  | 'shotgun_shoulders'
  | 'recycle_gland'
  | 'laser_brain'
  | 'last_wish'
  | 'eagle_eyes'
  | 'impact_wrists'
  | 'bolt_marrow'
  | 'stress'
  | 'trigger_fingers'
  | 'sharp_teeth'
  | 'patience'
  | 'hammerhead'
  | 'strong_spirit'
  | 'open_mind'
  | 'heavy_heart';

export type UltraId = `${MutantId}_a` | `${MutantId}_b` | 'horror_c';

export type CrownId =
  | 'none'
  | 'death'
  | 'life'
  | 'haste'
  | 'guns'
  | 'hatred'
  | 'blood'
  | 'destiny'
  | 'love'
  | 'risk'
  | 'curses'
  | 'luck'
  | 'protection';

export type BiomeId =
  | 'desert'
  | 'sewers'
  | 'scrapyard'
  | 'caves'
  | 'frozen_city'
  | 'labs'
  | 'palace'
  | 'campfire'
  | 'vault'
  | 'oasis'
  | 'pizza_sewers'
  | 'mansion'
  | 'cursed_caves'
  | 'jungle'
  | 'hq'
  | 'crib';

export type AreaCode =
  | '1-1'
  | '1-2'
  | '1-3'
  | '2-1'
  | '3-1'
  | '3-2'
  | '3-3'
  | '4-1'
  | '5-1'
  | '5-2'
  | '5-3'
  | '6-1'
  | '7-1'
  | '7-2'
  | '7-3'
  | '0-1'
  | '1-?'
  | '2-?'
  | '3-?'
  | '4-?'
  | '5-?'
  | 'vault'
  | 'hq-1'
  | 'hq-2'
  | 'hq-3'
  | '$$$';

export type BossId =
  | 'big_bandit'
  | 'big_dog'
  | 'lil_hunter'
  | 'nuclear_throne'
  | 'throne_ii'
  | 'mom'
  | 'hyper_crystal'
  | 'technomancer'
  | 'captain';

export type EnemyId =
  | 'bandit'
  | 'maggot'
  | 'maggot_nest'
  | 'big_maggot'
  | 'scorpion'
  | 'gold_scorpion'
  | 'rat'
  | 'big_rat'
  | 'green_rat'
  | 'gator'
  | 'buff_gator'
  | 'ballguy'
  | 'toxic_ballguy'
  | 'raven'
  | 'sniper'
  | 'salamander'
  | 'assassin'
  | 'fireballer'
  | 'super_fireballer'
  | 'spider'
  | 'cursed_spider'
  | 'laser_crystal'
  | 'cursed_laser_crystal'
  | 'lightning_crystal'
  | 'snowbot'
  | 'snow_bandit'
  | 'wolf'
  | 'snow_tank'
  | 'gold_snow_tank'
  | 'freak'
  | 'rhino_freak'
  | 'explo_freak'
  | 'necromancer'
  | 'turret'
  | 'guardian'
  | 'explo_guardian'
  | 'guardian_dog'
  | 'crown_guardian'
  | 'molefish'
  | 'molesarge'
  | 'jock'
  | 'bonefish'
  | 'crab'
  | 'turtle'
  | 'jungle_bandit'
  | 'jungle_assassin'
  | 'jungle_fly'
  | 'idpd_grunt'
  | 'idpd_inspector'
  | 'idpd_shielder'
  | 'idpd_van'
  | 'elite_grunt'
  | 'elite_inspector'
  | 'elite_shielder'
  | 'idpd_freak'
  | 'mimic'
  | 'weapon_mimic'
  | 'health_mimic'
  | 'rad_maggot'
  | 'fire_trap'
  | 'enemy_horror'
  | 'rebel_ally'
  | 'plant_sapling'
  | BossId;

export type ProjectileKind =
  | 'bullet'
  | 'heavy_bullet'
  | 'shell'
  | 'slug'
  | 'flak'
  | 'flame'
  | 'bolt'
  | 'splinter'
  | 'toxic_bolt'
  | 'seeking_bolt'
  | 'disc'
  | 'grenade'
  | 'cluster_grenade'
  | 'rocket'
  | 'nuke'
  | 'blood_grenade'
  | 'laser'
  | 'plasma'
  | 'lightning'
  | 'rad_beam'
  | 'melee_slash'
  | 'thrown_weapon'
  | 'enemy_bullet'
  | 'enemy_flame'
  | 'enemy_laser'
  | 'enemy_plasma'
  | 'idpd_bullet'
  | 'boss_orb'
  | 'boss_missile'
  | 'snare';

export interface WeaponDef {
  id: string;
  numericId: number;
  name: string;
  ammoType: AmmoType;
  ammoCost: number;
  tier: number;
  reloadTicks: number;
  spreadDeg: number;
  kick: number;
  shake: number;
  burstCount: number;
  burstIntervalTicks: number;
  projectilesPerShot: number;
  damage: number;
  projectileSpeed: number;
  projectileKind: ProjectileKind;
  projectileLifeTicks: number;
  pierce: number;
  bounce: number;
  explosionRadius: number;
  meleeReach: number;
  meleeArcDeg: number;
  deflectsProjectiles: boolean;
  destroysProjectiles: boolean;
  auto: boolean;
  golden?: boolean;
  cursed?: boolean;
  ultra?: boolean;
  specialOnly?: boolean;
  hardModeOnly?: boolean;
  radCost?: number;
  sprite: string;
  projectileSprite?: string;
  fireSound: string;
  tip?: string;
}

export interface UltraDef {
  id: UltraId;
  mutant: MutantId;
  slot: 'a' | 'b' | 'c';
  name: string;
  description: string;
  iconIndex: number;
  sprite: string;
}

export interface MutantDef {
  id: MutantId;
  raceIndex: number;
  name: string;
  maxHp: number;
  moveSpeed: number;
  startingWeapon: string;
  secondaryWeapon?: string;
  passiveName: string;
  passiveDesc: string;
  activeName: string;
  activeDesc: string;
  throneButtDesc: string;
  ultras: [UltraDef, UltraDef] | [UltraDef, UltraDef, UltraDef];
  sprites: {
    idle: string;
    walk: string;
    hurt: string;
    dead: string;
    sit: string;
    goSit: string;
    bIdle?: string;
    bWalk?: string;
    bHurt?: string;
    bDead?: string;
    bSit?: string;
    portrait: string;
    bPortrait?: string;
    charSelect: string;
  };
  sounds: {
    hurt: string;
    dead: string;
    confirm: string;
    active?: string;
  };
}

export interface MutationDef {
  id: MutationId;
  skillIndex: number;
  name: string;
  description: string;
  tip: string;
  sprite: string;
  iconFrame: number;
  hudSprite: string;
}

export interface CrownDef {
  id: CrownId;
  crownIndex: number;
  name: string;
  description: string;
  tip: string;
  spriteIdle: string;
  spriteWalk: string;
}

export interface EnemyDef {
  id: EnemyId;
  name: string;
  biomes: BiomeId[];
  maxHp: number;
  moveSpeed: number;
  contactDamage: number;
  radius: number;
  radDrop: number;
  aiArchetype:
    | 'bandit'
    | 'maggot'
    | 'maggot_nest'
    | 'scorpion'
    | 'rat'
    | 'big_rat'
    | 'gator'
    | 'ballguy'
    | 'raven'
    | 'sniper'
    | 'salamander'
    | 'assassin'
    | 'spider'
    | 'laser_crystal'
    | 'snowbot'
    | 'wolf'
    | 'snow_tank'
    | 'freak'
    | 'rhino_freak'
    | 'explo_freak'
    | 'necromancer'
    | 'turret'
    | 'guardian'
    | 'explo_guardian'
    | 'guardian_dog'
    | 'idpd_grunt'
    | 'idpd_inspector'
    | 'idpd_shielder'
    | 'idpd_van'
    | 'idpd_freak'
    | 'bonefish'
    | 'crab'
    | 'jungle_fly'
    | 'jock'
    | 'enemy_horror'
    | 'fire_trap'
    | 'mimic'
    | 'boss';
  sprites: {
    idle: string;
    walk: string;
    hurt: string;
    dead: string;
    gun?: string;
    fire?: string;
    tell?: string;
  };
  sounds: {
    hurt: string;
    dead: string;
    fire?: string;
  };
  loopOnly?: boolean;
  isIdpd?: boolean;
  isBoss?: boolean;
}

export interface AreaDef {
  code: AreaCode;
  biome: BiomeId;
  name: string;
  nextArea: AreaCode;
  bossId?: BossId;
  darkness: number; // 0 = bright, 0..1 ambient shadow strength
  floorSprite: string;
  floorExploSprite: string;
  wallTopSprite: string;
  wallBotSprite: string;
  wallOutSprite: string;
  wallTransSprite?: string;
  musicTrack: string;
  musicTrackB?: string;
  ambienceTrack: string;
  bossMusicTrack?: string;
  targetFloors: number;
  walkerCount: number;
  enemyBudgetBase: number;
  weaponTierBase: number;
}

// ============================================================================
// 3. SIMULATION WORLD & ENTITY CONTRACTS (@simcore <-> @gameplay <-> @renderer)
// ============================================================================

export const enum TileType {
  Void = 0,
  Floor = 1,
  Wall = 2,
  FloorCracked = 3,
  Carpet = 4,
}

export interface WorldMap {
  width: number;
  height: number;
  tileSize: number;
  tiles: Uint8Array;
  floorVariants: Uint8Array;
  wallMask: Uint8Array; // bit0=N, bit1=E, bit2=S, bit3=W solid neighbors; bit4=hasFloorBelow (2.5D front face)
  spawnX: number;
  spawnY: number;
  biome: BiomeId;
  areaCode: AreaCode;
  loop: number;
  darkness: number;
  walkableCount: number;
}

export interface InputFrame {
  moveX: number; // -1..1
  moveY: number; // -1..1
  aimWorldX: number;
  aimWorldY: number;
  fireHeld: boolean;
  firePressed: boolean;
  activeHeld: boolean;
  activePressed: boolean;
  swapPressed: boolean;
  pickupPressed: boolean;
  pausePressed: boolean;
  selectIndex?: number; // for mutation/ultra pick
}

export interface WeaponSlotState {
  weaponId: string;
  reloadTicks: number;
  maxReloadTicks: number;
  burstRemaining: number;
  burstTimer: number;
  kickOffset: number;
  cursed?: boolean;
  lastFiredTick?: number;
  meleeSwingSide?: 1 | -1;
}

export type WeaponInstance = WeaponSlotState;

export interface PlayerState {
  id: number;
  mutant: MutantId;
  skin: 'a' | 'b';
  x: number;
  y: number;
  prevX: number;
  prevY: number;
  vx: number;
  vy: number;
  radius: number;
  aimAngle: number;
  facing: 1 | -1;
  hp: number;
  maxHp: number;
  iframes: number;
  hurtFlashTicks: number;
  rads: number;
  level: number;
  radsToNextLevel: number;
  mutations: MutationId[];
  ultra: UltraId | null;
  strongSpiritReady: boolean;
  strongSpiritRecharging: boolean;
  ammo: Record<AmmoType, number>;
  ammoMax: Record<AmmoType, number>;
  weapons: [WeaponSlotState, WeaponSlotState | null];
  activeSlot: 0 | 1;
  activeCooldown: number;
  activeTimer: number;
  shielding: boolean;
  rolling: boolean;
  rollDirX: number;
  rollDirY: number;
  telekinesisActive: boolean;
  radBeamTicks: number;
  radBeamActive?: boolean;
  headlessTicks: number;
  headlessDeaths: number;
  gunWarrantTicks: number;
  portalStrikes: number;
  portalStrikeAim?: { x: number; y: number; angle: number; active: boolean } | null;
  hammerheadTicks: number;
  hammerheadWallTicks: number;
  allyCount: number;
  animFrame: number;
  godMode: boolean;
  alive: boolean;
  lastDamageCause: string;
  lastKillerSprite: string;
  frogRooted?: boolean;
  skeletonTransformed?: boolean;
}

export interface EnemyEntity {
  id: number;
  defId: string;
  bossId?: BossId;
  x: number;
  y: number;
  prevX: number;
  prevY: number;
  vx: number;
  vy: number;
  radius: number;
  hp: number;
  maxHp: number;
  facing: 1 | -1;
  aimAngle: number;
  hurtFlashTicks: number;
  snaredTicks: number;
  aiState: string;
  aiTimer: number;
  aiPhase: number;
  attackCooldown: number;
  targetX: number;
  targetY: number;
  animFrame: number;
  contactDamage: number;
  radDrop: number;
  friendly?: boolean;
  isBoss?: boolean;
  invulnerable?: boolean;
  elevated?: boolean; // e.g., Lil' Hunter airborne / Raven flying
  elevZ?: number;
}

export interface ProjectileEntity {
  id: number;
  kind: ProjectileKind;
  team: 'player' | 'enemy';
  x: number;
  y: number;
  prevX: number;
  prevY: number;
  vx: number;
  vy: number;
  angle: number;
  radius: number;
  damage: number;
  lifeTicks: number;
  maxLifeTicks: number;
  pierce: number;
  bounce: number;
  explosionRadius: number;
  sprite: string;
  weaponId?: string;
  hitIds: number[];
  deflectsProjectiles?: boolean;
  destroysProjectiles?: boolean;
  meleeArcDeg?: number;
  meleeReach?: number;
  canHitPlayer?: boolean;
  isUltra?: boolean;
  sourceCause?: string;
  sourceSprite?: string;
  beamOriginX?: number;
  beamOriginY?: number;
}

export type PickupKind = 'rad' | 'big_rad' | 'ammo' | 'cursed_ammo' | 'hp' | 'weapon' | 'portal_strike';

export interface PickupEntity {
  id: number;
  kind: PickupKind;
  x: number;
  y: number;
  prevX?: number;
  prevY?: number;
  vx: number;
  vy: number;
  value: number;
  ammoType?: AmmoType;
  weaponId?: string;
  cursed?: boolean;
  golden?: boolean;
  lifeTicks: number;
  animFrame: number;
  /** Brief arrival grace ticks (e.g. 12t on portal-carried weapons) preventing accidental frame-1 overwrite/pickup. */
  pickupGraceTicks?: number;
}

export interface PortalCarryoverWeapon {
  weaponId: string;
  cursed?: boolean;
  golden?: boolean;
  /** Preserves fresh drop (1) vs player-dropped (0) so carried weapons cannot farm infinite ammo/HP. */
  value: number;
}

export interface PortalCarryoverPickup {
  kind: Exclude<PickupKind, 'weapon'>;
  value: number;
  ammoType?: AmmoType;
  cursed?: boolean;
}

export interface PortalCarryoverState {
  weapons: PortalCarryoverWeapon[];
  pickups: PortalCarryoverPickup[];
}

export type PropKind =
  | 'weapon_chest'
  | 'big_weapon_chest'
  | 'ammo_chest'
  | 'rad_canister'
  | 'idpd_canister'
  | 'car'
  | 'barrel'
  | 'toxic_barrel'
  | 'proto_statue'
  | 'throne_generator'
  | 'cactus'
  | 'bone_pile'
  | 'pillar'
  | 'snare_trap'
  | 'venuz_tv'
  | 'venuz_couch'
  | 'yung_cuz'
  | 'giant_weapon_chest'
  | 'giant_ammo_chest'
  | 'venuz_car_exit'
  | 'captain_desk'
  | 'big_tv'
  | 'last_chair'
  | 'messenger'
  | 'office_table'
  | 'terminal'
  | 'small_generator'
  | 'server'
  | 'frog_egg'
  | 'fire_trap'
  | 'water_mine'
  | 'water_plant'
  | 'gold_barrel'
  | 'chandelier'
  | 'snowman'
  | 'cocoon'
  | 'jungle_bush'
  | 'sewer_pipe'
  | 'torch'
  | 'tires'
  | 'throne_statue'
  | 'vault_statue'
  | 'rad_maggot_canister'
  | 'pizza_chest'
  | 'necro_revive_area'
  | 'proto_chest'
  | 'health_chest';

export interface PropEntity {
  id: number;
  kind: PropKind;
  x: number;
  y: number;
  radius: number;
  hp: number;
  maxHp: number;
  solid: boolean;
  opened: boolean;
  hurtFlashTicks: number;
  sprite: string;
  openSprite?: string;
  mimic?: boolean;
  radsStored?: number;
  lifeTicks?: number;
  flipX?: boolean;
  cursed?: boolean;
  interactPrompt?: string;
}

export interface CorpseEntity {
  id: number;
  x: number;
  y: number;
  prevX?: number;
  prevY?: number;
  vx: number;
  vy: number;
  facing: 1 | -1;
  sprite: string;
  frame: number;
  baked: boolean;
  explodable: boolean;
  size: number;
}

export interface CasingEntity {
  id: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  angle: number;
  vAngle: number;
  kind: 'bullet' | 'shell' | 'bolt' | 'energy' | 'debris';
  baked: boolean;
}

export interface FloorDecal {
  kind: 'blood' | 'scorch' | 'rubble' | 'acid' | 'corpse' | 'casing' | 'footstep';
  x: number;
  y: number;
  angle: number;
  scale: number;
  color: string;
  sprite?: string;
  frame?: number;
  facing?: 1 | -1;
}

export interface ParticleEntity {
  id: number;
  kind: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  lifeTicks: number;
  maxLifeTicks: number;
  size: number;
  color: string;
  sprite?: string;
  alpha: number;
}

export interface PortalState {
  active: boolean;
  x: number;
  y: number;
  radius: number;
  timer: number;
  targetArea: AreaCode;
  nextLoop: number;
  entered: boolean;
  enterTicks: number;
  carved: boolean;
}

export interface BossState {
  bossId: BossId;
  entityId: number;
  name: string;
  subtitle: string;
  hp: number;
  maxHp: number;
  introTicks: number;
  defeated: boolean;
}

export type SimEvent =
  | { type: 'sfx'; sound: string; x: number; y: number; pitchJitter?: number; volume?: number }
  | { type: 'music'; track: string; ambience?: string; boss?: boolean }
  | { type: 'shake'; trauma: number; dirX?: number; dirY?: number; kick?: number }
  | { type: 'hitstop'; ticks: number }
  | { type: 'decal'; decal: FloorDecal }
  | { type: 'particle'; kind: string; x: number; y: number; vx: number; vy: number; color: string; size?: number; life: number; sprite?: string }
  | { type: 'damage_number'; x: number; y: number; amount: number; crit?: boolean; heal?: boolean }
  | { type: 'portal_open'; x: number; y: number; targetArea: AreaCode }
  | { type: 'area_change'; areaCode: AreaCode; biome: BiomeId; loop: number }
  | { type: 'boss_intro'; bossId: BossId; name: string; subtitle: string }
  | { type: 'level_up'; level: number; isUltra: boolean }
  | { type: 'pickup_text'; x: number; y: number; text: string; color: string }
  | { type: 'player_died'; cause: string; killerSprite: string; areaCode: AreaCode; loop: number; kills: number }
  | { type: 'enemy_alert'; entityId: number; x: number; y: number; defId: string }
  | { type: 'hit_confirm'; x: number; y: number; damage: number; killed: boolean; crit?: boolean; melee?: boolean }
  | { type: 'corpse_impact'; x: number; y: number; speed: number; targetId?: number; killed?: boolean }
  | { type: 'melee_deflect'; x: number; y: number; angle: number }
  | { type: 'ammo_empty'; x: number; y: number; ammoType: AmmoType };

export type SimPhase =
  | 'playing'
  | 'mutation_select'
  | 'ultra_select'
  | 'portal_transition'
  | 'game_over'
  | 'victory_throne';

export interface RunStats {
  kills: number;
  shotsFired: number;
  damageDealt: number;
  damageTaken: number;
  radsCollected: number;
  bossesDefeated: BossId[];
  areasCleared: number;
  timeTicks: number;
}

export interface SimState {
  tick: number;
  seed: number;
  rngState: number;
  phase: SimPhase;
  areaCode: AreaCode;
  biome: BiomeId;
  loop: number;
  crown: CrownId;
  map: WorldMap;
  player: PlayerState;
  enemies: EnemyEntity[];
  projectiles: ProjectileEntity[];
  pickups: PickupEntity[];
  props: PropEntity[];
  corpses: CorpseEntity[];
  casings: CasingEntity[];
  decals: FloorDecal[];
  particles: ParticleEntity[];
  portal: PortalState;
  boss: BossState | null;
  hitstopTicks: number;
  cameraShake: number;
  cameraKickX: number;
  cameraKickY: number;
  events: SimEvent[];
  pendingMutations: MutationId[];
  pendingUltras: UltraId[];
  pendingLevelUps: number;
  chestSkipStreak: number;
  generatorsRemaining: number;
  idpdHeat: number;
  levelStartEnemyCount: number;
  levelKills: number;
  stats: RunStats;
  nextEntityId: number;
  portalTransitionTicks: number;
  floorClearTrigger: boolean;
  visitedCrib?: boolean;
  cribReturnArea?: AreaCode | null;
  radCanisterSkipStreak?: number;
  weaponChestSkipStreak?: number;
  difficulty?: number;
  hardMode?: boolean;
  vaultAmbushPending?: boolean;
  pendingPatiencePick?: boolean;
  chickenDroppedSwordOn1_1?: boolean;
  endingType?: 'throne' | 'captain';
  /** Deterministic queue of loose weapons, pickups, and chest drops sucked into the portal to spit out on arrival. */
  portalCarryover?: PortalCarryoverState;
}

// ============================================================================
// 4. AUDIO, RENDER, UI, SAVE & PLAYTEST BRIDGE CONTRACTS
// ============================================================================

export const DEFAULT_SFX_VOLUME = 0.9;
export const DEFAULT_MUSIC_VOLUME = 0.35;
export const DEFAULT_AMBIENCE_VOLUME = 0.5;

/** FULL OST = music + ambience, AMBIENCE = wind/fire/drips only, OFF = neither. SFX are unaffected. */
export type MusicMode = 'full' | 'ambience' | 'off';

/** Built-In mode defaults to atmospheric wasteland ambience until custom Steam or public/music/ tracks load. */
export const DEFAULT_MUSIC_MODE: MusicMode = 'ambience';

export interface AudioSettings {
  masterVolume: number; // 0..1
  sfxVolume: number; // 0..1
  musicVolume: number; // 0..1
  ambienceVolume: number; // 0..1
  muted: boolean;
  musicMode: MusicMode;
}

export type TargetFps = 30 | 60 | 90 | 120 | 0;

export const DEFAULT_WIDESCREEN = true;
export const DEFAULT_TARGET_FPS: TargetFps = 0;

export interface RenderSettings {
  widescreen: boolean; // true = 426x240 (16:9, default), false = 320x240 (4:3)
  targetFps: TargetFps; // 0 = uncapped (default), 30 = classic locked, 60 = smooth, 90 = crisp, 120 = ultra
  classic30Fps: boolean; // Kept synced as targetFps === 30 for backward compatibility
  smoothInterpolation?: boolean; // true = sub-tick 60/90/120/uncapped interpolation & sub-texel presentation (default ON)
  screenShakeScale: number; // 0..1
  crosshairStyle: number; // 0..6
  showFps: boolean;
  pixelSnap: boolean;
}

export interface KeyBindings {
  up: string;
  down: string;
  left: string;
  right: string;
  swap: string;
  pickup: string;
  pause: string;
  activeAlt: string;
}

export type InputDeviceMode = 'kbm' | 'gamepad' | 'touch';

export type GamepadFamily = 'xbox' | 'playstation' | 'nintendo' | 'tesla' | 'generic';

export type TouchControlsMode = 'auto' | 'off';

export interface ControlSettings {
  gamepadAimAssist: boolean; // subtle magnetic cone toward nearby LoS enemies when using gamepad
  gamepadRumble: boolean; // safe feature-detected dual-rumble haptic feedback
  gamepadDeadzone: number; // radial stick deadzone 0.08..0.35 (default 0.16)
  touchMode: TouchControlsMode; // 'auto' (strictly invisible until real touch) | 'off'
}

export interface MutantSaveProgress {
  unlocked: boolean;
  bSkinUnlocked: boolean;
  goldenWeapon: string | null;
  crownsUnlocked: CrownId[];
  bestArea: AreaCode;
  bestLoop: number;
  bestKills: number;
  runs: number;
}

export interface SaveData {
  version: number;
  /** Set once the legacy 65% default musicVolume migration (originally to 10%, now to DEFAULT_MUSIC_VOLUME) has run. */
  musicVolumeDefaultMigrated?: boolean;
  /** Set once untouched saves on the previous 10% music default have been raised to DEFAULT_MUSIC_VOLUME (35%). */
  musicVolume35Migrated?: boolean;
  /** Set once untouched saves on the previous 'full' musicMode default have moved to 'ambience'. */
  builtinAmbienceDefaultMigrated?: boolean;
  /** Set once the player explicitly picks a MUSIC MODE in Options (or already chose 'off'/'ambience' pre-migration). */
  musicModeExplicit?: boolean;
  /** Set once the legacy 4:3 / 120 FPS render default migration to 16:9 / UNCAPPED (0) has run. */
  renderDefaults16x9UncappedMigrated?: boolean;
  selectedMutant: MutantId;
  selectedSkins: Partial<Record<MutantId, 'a' | 'b'>>;
  selectedCrown: CrownId;
  useGoldenWeapon: boolean;
  audio: AudioSettings;
  render: RenderSettings;
  keybinds: KeyBindings;
  controls: ControlSettings;
  mutants: Record<MutantId, MutantSaveProgress>;
  totalRuns: number;
  totalKills: number;
  totalDeaths: number;
  bestKills: number;
  bestArea: AreaCode;
  bestLoop: number;
  unlockAll: boolean;
  hardModeUnlocked: boolean;
  hardModeEnabled: boolean;
  protoChestWeaponId: string | null;
  frogUnlocked: boolean;
  skeletonUnlocked: boolean;
}

export type GameScreen =
  | 'title'
  | 'campfire'
  | 'playing'
  | 'paused'
  | 'mutation_select'
  | 'ultra_select'
  | 'options'
  | 'game_over'
  | 'victory';

export interface PlaytestTelemetry {
  fps: number;
  targetFps: TargetFps;
  simHz: number;
  tick: number;
  screen: GameScreen;
  phase: SimPhase;
  areaCode: AreaCode;
  biome: BiomeId;
  loop: number;
  mutant: MutantId;
  hp: number;
  maxHp: number;
  rads: number;
  level: number;
  kills: number;
  enemiesAlive: number;
  projectilesActive: number;
  pickupsCount: number;
  corpsesCount: number;
  casingsCount: number;
  portalActive: boolean;
  portalX: number;
  portalY: number;
  playerX: number;
  playerY: number;
  bossId: BossId | null;
  bossHp: number;
  bossMaxHp: number;
  weapons: [string, string | null];
  activeSlot: 0 | 1;
  ammo: Record<AmmoType, number>;
  mutations: MutationId[];
  ultra: UltraId | null;
  pendingMutations: MutationId[];
  assetMode: 'steam' | 'fallback';
  loadedSpriteCount: number;
  loadedSoundCount: number;
  canvasWidth: number;
  canvasHeight: number;
  consoleErrors: string[];
  inputMode?: InputDeviceMode;
  gamepadConnected?: boolean;
  gamepadName?: string | null;
  gamepadFamily?: GamepadFamily;
  gamepadProfile?: string | null;
  touchOverlayVisible?: boolean;
  seed?: number;
  godMode?: boolean;
  infiniteAmmo?: boolean;
  playtestDrawerOpen?: boolean;
}

export interface KrunkedQaClearance {
  readonly n: number;
  readonly ne: number;
  readonly e: number;
  readonly se: number;
  readonly s: number;
  readonly sw: number;
  readonly w: number;
  readonly nw: number;
}

export interface KrunkedQaPlayer {
  readonly x: number;
  readonly y: number;
  readonly vx: number;
  readonly vy: number;
  readonly hp: number;
  readonly maxHp: number;
  readonly aim: number;
  readonly aimAngle: number;
  readonly level: number;
  readonly rads: number;
  readonly radsToNextLevel: number;
  readonly mutant: MutantId;
  readonly skin: 'a' | 'b';
  readonly alive: boolean;
  readonly activeSlot: 0 | 1;
  readonly weapons: readonly [string, string | null];
  readonly ammo: Readonly<Record<AmmoType, number>>;
  readonly ammoMax: Readonly<Record<AmmoType, number>>;
  readonly activeReady: boolean;
  readonly activeCooldown: number;
  readonly mutations: readonly MutationId[];
  readonly ultra: UltraId | null;
  readonly clearance: Readonly<KrunkedQaClearance>;
}

export interface KrunkedQaEnemy {
  readonly id: number;
  readonly defId: string;
  readonly bossId: BossId | null;
  readonly x: number;
  readonly y: number;
  readonly vx: number;
  readonly vy: number;
  readonly hp: number;
  readonly maxHp: number;
  readonly radius: number;
  readonly aiState: string;
  readonly isBoss: boolean;
  readonly friendly: boolean;
  readonly elevated: boolean;
  readonly invulnerable: boolean;
}

export interface KrunkedQaProjectile {
  readonly id: number;
  readonly kind: ProjectileKind;
  readonly team: 'player' | 'enemy';
  readonly x: number;
  readonly y: number;
  readonly vx: number;
  readonly vy: number;
  readonly radius: number;
  readonly damage: number;
  readonly canHitPlayer: boolean;
}

export interface KrunkedQaHazard {
  readonly id: number;
  readonly kind: PropKind;
  readonly x: number;
  readonly y: number;
  readonly radius: number;
  readonly hp: number;
}

export interface KrunkedQaPickup {
  readonly id: number;
  readonly kind: PickupKind;
  readonly x: number;
  readonly y: number;
  readonly value: number;
  readonly weaponId: string | null;
  readonly ammoType: AmmoType | null;
  readonly cursed: boolean;
  readonly golden: boolean;
  readonly pickupGraceTicks: number;
}

export interface KrunkedQaChest {
  readonly id: number;
  readonly kind: PropKind;
  readonly x: number;
  readonly y: number;
  readonly radius: number;
  readonly opened: boolean;
  readonly mimic: boolean;
  readonly cursed: boolean;
}

export interface KrunkedQaObjective {
  readonly id: string;
  readonly kind: string;
  readonly x: number;
  readonly y: number;
  readonly radius: number;
  readonly active: boolean;
}

export type KrunkedQaPortalPhase = 'closed' | 'open' | 'pulling' | 'warping';

export interface KrunkedQaPortal {
  readonly active: boolean;
  readonly x: number;
  readonly y: number;
  readonly phase: KrunkedQaPortalPhase;
  readonly targetArea: AreaCode;
  readonly entered: boolean;
  readonly enterTicks: number;
  readonly transitionTicks: number;
}

export interface KrunkedQaBoss {
  readonly id: BossId;
  readonly name: string;
  readonly hp: number;
  readonly maxHp: number;
  readonly aiState: string | null;
  readonly introTicks: number;
  readonly defeated: boolean;
  readonly x: number | null;
  readonly y: number | null;
}

export interface KrunkedQaButton {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly trackX?: number;
  readonly trackW?: number;
}

export interface KrunkedQaCamera {
  readonly x: number;
  readonly y: number;
  readonly viewLeft: number;
  readonly viewTop: number;
  readonly logicalWidth: number;
  readonly logicalHeight: number;
}

export interface KrunkedQaState {
  readonly mode: 'steam' | 'fallback';
  readonly assetMode: 'steam' | 'fallback';
  readonly screen: GameScreen;
  readonly phase: SimPhase;
  readonly area: AreaCode;
  readonly biome: BiomeId;
  readonly loop: number;
  readonly seed: number;
  readonly tick: number;
  readonly godMode: boolean;
  readonly renderFps: number;
  readonly targetFps: TargetFps;
  readonly simHz: number;
  readonly inputMode: InputDeviceMode;
  readonly musicMode: MusicMode;
  readonly widescreen: boolean;
  readonly playtestDrawerOpen: boolean;
  readonly touchOverlayVisible: boolean;
  readonly consoleErrors: readonly string[];
  readonly stats: Readonly<RunStats>;
  readonly camera: Readonly<KrunkedQaCamera>;
  readonly player: Readonly<KrunkedQaPlayer>;
  readonly enemies: readonly Readonly<KrunkedQaEnemy>[];
  readonly projectiles: readonly Readonly<KrunkedQaProjectile>[];
  readonly hazards: readonly Readonly<KrunkedQaHazard>[];
  readonly pickups: readonly Readonly<KrunkedQaPickup>[];
  readonly chests: readonly Readonly<KrunkedQaChest>[];
  readonly objectives: readonly Readonly<KrunkedQaObjective>[];
  readonly portal: Readonly<KrunkedQaPortal>;
  readonly boss: Readonly<KrunkedQaBoss> | null;
  readonly pendingMutations: readonly MutationId[];
  readonly pendingUltras: readonly UltraId[];
  readonly interactiveButtons: readonly Readonly<KrunkedQaButton>[];
}

export interface KrunkedQaTelemetry {
  readonly screen: GameScreen;
  readonly area: AreaCode;
  readonly seed: number;
  readonly hp: number;
  readonly maxHp: number;
  readonly x: number;
  readonly y: number;
  readonly enemiesAlive: number;
  readonly renderFps: number;
  readonly targetFps: TargetFps;
  readonly inputMode: InputDeviceMode;
  readonly consoleErrors: readonly string[];
  readonly getState: () => Readonly<KrunkedQaState>;
}

export interface RenderMotionSample {
  tick: number;
  alpha: number;
  renderScale: number;
  smoothMotion: boolean;
  viewLeft: number;
  viewTop: number;
  cameraX: number;
  cameraY: number;
  playerX: number;
  playerY: number;
  playerAimAngle: number;
  crosshairX: number;
  crosshairY: number;
  projectiles: Array<{ id: number; x: number; y: number }>;
}

export interface RenderPhaseTimings {
  flrMs: number;
  entMs: number;
  lgtMs: number;
}

export interface PerfSnapshot {
  enabled: boolean;
  fps: number;
  simHz: number;
  rafAvgMs: number;
  rafP95Ms: number;
  workAvgMs: number;
  workP95Ms: number;
  simAvgMs: number;
  flrAvgMs: number;
  entAvgMs: number;
  lgtAvgMs: number;
  hudAvgMs: number;
  backingW: number;
  backingH: number;
  renderScale: number;
  dpr: number;
  resizes: number;
  resizesPerSec: number;
  atlasW: number;
  atlasH: number;
  floorW: number;
  floorH: number;
}

export interface DebugBridge {
  getTelemetry(): PlaytestTelemetry;
  getRenderSample?(): RenderMotionSample | null;
  getPerfSnapshot?(): PerfSnapshot;
  isPerfOverlayEnabled?(): boolean;
  setPerfOverlayEnabled?(enabled: boolean): void;
  getStateHash(): string;
  getScreen(): GameScreen;
  getLoadedAssets(): { mode: 'steam' | 'fallback'; sprites: number; sounds: number; fonts: number };
  startRun(mutant?: MutantId, seed?: number, crown?: CrownId): void;
  warpArea(areaCode: AreaCode, loop?: number): void;
  spawnBoss(bossId: BossId): void;
  giveWeapon(weaponId: string, slot?: 0 | 1): void;
  grantMutation(mutationId: MutationId): void;
  grantRads(amount: number): void;
  pickMutation(index: number): void;
  setGodMode(enabled: boolean): void;
  setInfiniteAmmo?(enabled: boolean): void;
  healFull?(): void;
  forceLevelUp?(): void;
  setPlaytestDrawerOpen?(open: boolean): void;
  clearEnemies(): void;
  stepTicks(count: number, input?: Partial<InputFrame>): void;
  setScreen(screen: GameScreen): void;
  saveNow(): void;
}
