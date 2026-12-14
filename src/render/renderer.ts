import {
  LOGICAL_HEIGHT,
  LOGICAL_WIDTH_16_9,
  LOGICAL_WIDTH_4_3,
  PORTAL_PULL_TICKS,
  TILE_SIZE,
  TileType,
  type AmmoType,
  type BiomeId,
  type CasingEntity,
  type CorpseEntity,
  type EnemyEntity,
  type GamepadFamily,
  type PickupEntity,
  type PlayerState,
  type ProjectileEntity,
  type PropEntity,
  type RenderMotionSample,
  type RenderPhaseTimings,
  type RenderSettings,
  type SimEvent,
  type SimState,
  type WorldMap,
} from '@/contracts';
import { type AssetBundle } from '@/assets';
import { detectMobileOrTouchEnvironment, getGamepadGlyphs } from '@/input';
import {
  BIOME_FALLBACK_PALETTES,
  BIOME_SPRITE_NUMBER,
  DEFAULT_UI_DATA_PROVIDER,
  resolveEnemySpritePrefix,
  resolveWeaponLabel,
  resolveWeaponSpriteName,
  type UiDataProvider,
} from '@/ui/data-provider';
import { BitmapFontRenderer, stripMarkup } from './bitmap-font';
import { CameraController } from './camera';
import { FloorBuffer, clipCtxToWalkableTiles, fillBiomeRoofRect, getBiomeRoofColor } from './floor-buffer';
import {
  SHARED_GLOW_CACHE,
  fillPixelDisc,
  fillPixelOval,
  type GlowCanvas,
  type GlowStampCache,
} from './glow-cache';
import { LightingPass, type DynamicLight } from './lighting';
import { SpriteRenderer } from './sprites';

export type RenderInputDeviceMode = 'kbm' | 'gamepad' | 'touch';

type ExtendedSimEvent =
  | SimEvent
  | { type: 'enemy_alert'; entityId: number; x: number; y: number; defId: string }
  | { type: 'hit_confirm'; x: number; y: number; damage: number; killed: boolean; crit?: boolean; melee?: boolean }
  | { type: 'corpse_impact'; x: number; y: number; speed: number; targetId?: number; killed?: boolean }
  | { type: 'melee_deflect'; x: number; y: number; angle: number }
  | { type: 'ammo_empty'; x: number; y: number; ammoType: AmmoType };

interface FloatingText {
  x: number;
  y: number;
  vy: number;
  text: string;
  color: string;
  life: number;
  maxLife: number;
  font: string;
}

interface TransientParticle {
  kind: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  color: string;
  size: number;
  life: number;
  maxLife: number;
  sprite?: string;
}

interface SmokePuff {
  x: number;
  y: number;
  vx: number;
  vy: number;
  startR: number;
  endR: number;
  color: string;
  life: number;
  maxLife: number;
}

interface TransientFlashLight {
  x: number;
  y: number;
  radius: number;
  glowColor: string;
  coreColor?: string;
  life: number;
  maxLife: number;
}

interface ScorchEmber {
  x: number;
  y: number;
  radius: number;
  outerColor: string;
  hotColor: string;
  life: number;
  maxLife: number;
  seed: number;
}

interface EnemyFxState {
  lastAiState: string;
  alertTicks: number;
  alertMaxTicks: number;
  lastHurtTicks: number;
  joltTicks: number;
  seenTick: number;
}

interface MuzzleFlash {
  x: number;
  y: number;
  angle: number;
  radius: number;
  color: string;
  coreColor: string;
  life: number;
  maxLife: number;
}

interface ShockwaveRing {
  x: number;
  y: number;
  startR: number;
  endR: number;
  color: string;
  glowColor: string;
  life: number;
  maxLife: number;
  isExplosion?: boolean;
}

interface ImpactStar {
  x: number;
  y: number;
  radius: number;
  angle: number;
  color: string;
  life: number;
  maxLife: number;
}

interface DashGhost {
  x: number;
  y: number;
  sprite: string;
  frame: number;
  flipX: boolean;
  tint: string;
  life: number;
  maxLife: number;
}

interface DrawableEntity {
  sortY: number;
  draw: () => void;
}

export interface LaserColorContext {
  kind?: string;
  team?: 'player' | 'enemy';
  weaponId?: string;
  isUltra?: boolean;
  sourceCause?: string;
  sourceSprite?: string;
  sprite?: string;
  biome?: BiomeId;
  areaCode?: string;
}

/**
 * Resolves authentic Nuclear Throne laser beam & laser muzzle flash colors:
 * - Enemy lasers: '#ff3ec8' pink-magenta, or '#b838ff' purple in 4-? Cursed Caves / Cursed Crystals
 * - Ion Cannon: '#38e4ff' electric cyan
 * - Ultra Laser Pistol / Ultra lasers: '#38d848' radioactive neon green
 * - Standard player lasers (Laser Pistol/Rifle/Minigun/Cannon, Golden Laser Pistol, energy_*): '#ff3838' crimson red
 */
export function resolveLaserColor(ctx: LaserColorContext): string {
  const isEnemy = ctx.kind === 'enemy_laser' || ctx.team === 'enemy';
  if (isEnemy) {
    const cause = (ctx.sourceCause ?? '').toLowerCase();
    const srcSpr = (ctx.sourceSprite ?? '').toLowerCase();
    const spr = (ctx.sprite ?? '').toLowerCase();
    const isCursed =
      ctx.biome === 'cursed_caves' ||
      ctx.areaCode === '4-?' ||
      cause.includes('cursed') ||
      srcSpr.includes('invlasercrystal') ||
      spr.includes('invlaser') ||
      spr.includes('cursed');
    return isCursed ? '#b838ff' : '#ff3ec8';
  }
  const wid = ctx.weaponId ?? '';
  if (wid === 'ion_cannon') {
    return '#38e4ff';
  }
  if (ctx.isUltra || wid === 'ultra_laser_pistol' || wid.startsWith('ultra_')) {
    return '#38d848';
  }
  return '#ff3838';
}

export const BIOME_TOP_DECAL_SPRITES: Readonly<Partial<Record<BiomeId, string>>> = {
  caves: 'sprTopDecalCave',
  cursed_caves: 'sprTopDecalInvCave',
  frozen_city: 'sprTopDecalCity',
  jungle: 'sprTopDecalJungle',
  pizza_sewers: 'sprTopDecalPizzaSewers',
  scrapyard: 'sprTopDecalScrapyard',
  sewers: 'sprTopDecalSewers',
};

export function resolveBiomeTopDecalSprite(biome: BiomeId): string | undefined {
  return BIOME_TOP_DECAL_SPRITES[biome];
}

function isFloorFlatProp(prop: PropEntity): boolean {
  return (
    prop.kind === 'snare_trap' ||
    prop.kind === 'necro_revive_area' ||
    prop.sprite === 'sprVenuzCarpet' ||
    prop.sprite === 'sprPizzaSewerDecal' ||
    prop.sprite === 'sprTrapScorchMark'
  );
}

function propCullMargin(prop: PropEntity): number {
  switch (prop.kind) {
    case 'venuz_tv':
      return 150;
    case 'captain_desk':
    case 'big_tv':
      return 96;
    case 'venuz_couch':
      return 80;
    case 'giant_weapon_chest':
    case 'giant_ammo_chest':
    case 'throne_statue':
    case 'vault_statue':
      return 72;
    default:
      return Math.max(64, prop.radius + 32);
  }
}

function propDepthSortY(prop: PropEntity): number {
  switch (prop.kind) {
    case 'big_tv':
      return prop.y - 8;
    case 'venuz_tv':
    case 'last_chair':
      return prop.y - 2;
    case 'yung_cuz':
      return prop.y + 1;
    default:
      return prop.y;
  }
}

const PASSIVE_AI_STATES = new Set(['idle', 'wander', 'sleep', 'feign', 'disguised', 'idle_desk', 'sit', 'empty', 'inactive']);
const ACTIVE_AI_STATES = new Set([
  'alert',
  'chase',
  'strafe',
  'tell',
  'aim',
  'charge',
  'windup',
  'fire',
  'dash',
  'spin_fire',
  'swoop',
  'ambush',
  'lunge',
]);
const TELEGRAPH_AI_STATES = new Set(['tell', 'aim', 'charge', 'windup', 'dash_start', 'arrive']);

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Returns true when sub-tick interpolated motion and sub-texel presentation are active.
 * Always disabled in Classic 30 FPS mode or when the user disables Smooth Interpolation.
 */
export function isSmoothMotionEnabled(settings: RenderSettings): boolean {
  const isClassic30 = settings.targetFps === 30 || settings.classic30Fps;
  if (isClassic30) return false;
  return settings.smoothInterpolation !== undefined
    ? settings.smoothInterpolation
    : !settings.pixelSnap;
}

/**
 * Horizontally clamps the center X coordinate of a world-space centered label so its
 * full width stays within `[viewLeft + margin, viewLeft + viewW - margin]`.
 */
export function clampCenteredLabelX(
  centerX: number,
  textW: number,
  viewLeft: number,
  viewW: number,
  margin: number = 4,
): number {
  const safeW = Math.max(0, textW);
  if (safeW + margin * 2 >= viewW) {
    return viewLeft + viewW * 0.5;
  }
  const halfW = safeW * 0.5;
  const minCenter = viewLeft + margin + halfW;
  const maxCenter = viewLeft + viewW - margin - halfW;
  return Math.max(minCenter, Math.min(maxCenter, centerX));
}

/**
 * Clamps a world-space overlay Y coordinate strictly inside the vertical viewport band
 * `[viewTop + topInset, viewTop + viewH - bottomInset]` so floating pickup callouts and
 * `[E]` interaction pills never clip beneath the top HUD or past the bottom viewport edge.
 */
export function clampWorldOverlayY(
  rawY: number,
  viewTop: number,
  viewH: number,
  topInset: number = 42,
  bottomInset: number = 14,
): number {
  const minY = viewTop + topInset;
  const maxY = viewTop + Math.max(topInset, viewH - bottomInset);
  return Math.max(minY, Math.min(maxY, rawY));
}

/**
 * Teleport-safe 2D interpolation: prevents 1-frame streak artifacts when an entity
 * spawns from an uninitialized origin or teleports (e.g., Crystal Throne Butt,
 * Guardian blink, area warp, or portal snap).
 */
export function lerpPosSafe(
  prevX: number,
  prevY: number,
  x: number,
  y: number,
  t: number,
  maxJump: number = 56,
): { x: number; y: number } {
  if (!Number.isFinite(prevX) || !Number.isFinite(prevY)) {
    return { x, y };
  }
  if (prevX === 0 && prevY === 0 && Math.hypot(x, y) > 16) {
    return { x, y };
  }
  if (Math.hypot(x - prevX, y - prevY) > maxJump) {
    return { x, y };
  }
  return {
    x: prevX + (x - prevX) * t,
    y: prevY + (y - prevY) * t,
  };
}

function wrapMod(val: number, period: number): number {
  const m = val % period;
  return m < 0 ? m + period : m;
}

function isWalkable(tile: number): boolean {
  return tile === TileType.Floor || tile === TileType.FloorCracked || tile === TileType.Carpet;
}

/**
 * Aim-angle sine threshold below which held weapons render behind the mutant's
 * head/shoulders so barrels peek cleanly over the shoulder instead of cutting
 * across the eyes, while preserving a stable horizontal band in front.
 */
export const HELD_WEAPON_BEHIND_SIN_THRESHOLD = -0.15;

export interface HeldWeaponAnchor {
  x: number;
  y: number;
  behindBody: boolean;
}

/**
 * Computes the world-space held-weapon grip anchor and front/behind body draw order
 * across all 360° aim angles for both single-wielding mutants and dual-wielding Steroids.
 * Keeps weapon butts anchored naturally at the mutant's flank/shoulder while pushing the
 * orbit outward enough that receivers/barrels clear the face and torso across all angles.
 */
export function computeHeldWeaponAnchor(
  player: Pick<PlayerState, 'mutant' | 'weapons' | 'aimAngle' | 'facing'>,
  px: number,
  py: number,
  isOffhand: boolean,
  kick: number,
  aimAngle: number = player.aimAngle,
  facing: 1 | -1 = player.facing,
): HeldWeaponAnchor {
  const cos = Math.cos(aimAngle);
  const sin = Math.sin(aimAngle);
  const handSide = isOffhand ? -facing : facing;
  // Cap visual pullback so heavy-weapon kick (up to 8px in sim) stays punchy without punching into the face
  const visualKick = Math.min(3.5, Math.max(0, kick) * 0.55);
  const isDualWielding =
    player.mutant === 'steroids' && player.weapons[0] !== null && player.weapons[1] !== null;

  if (isDualWielding) {
    const perpX = -sin;
    const perpY = cos;
    const lateralSign = (isOffhand ? -1 : 1) * facing;
    const x = px + cos * (7 - visualKick) + perpX * lateralSign * 4.5;
    const y = py + 2.5 + sin * (6 - visualKick) + perpY * lateralSign * 4.5;
    // Far-side upper offhand layers behind Steroids' head/shoulder when aiming horizontally
    const behindBody = sin < HELD_WEAPON_BEHIND_SIN_THRESHOLD || (isOffhand && y < py);
    return { x, y, behindBody };
  }

  const x = px + handSide * 4 + cos * (4.5 - visualKick);
  const y = py + 2.5 + sin * (5.5 - visualKick);
  const behindBody = sin < HELD_WEAPON_BEHIND_SIN_THRESHOLD;
  return { x, y, behindBody };
}

/**
 * Vertical offset from entity center (`entity.y`) to its ground-contact occlusion line
 * used when testing whether a south wall cap lies strictly below an entity's feet.
 */
export const SOUTH_WALL_OCCLUSION_FOOT_OFFSET = 3.5;

/**
 * Returns true ONLY for non-walkable wall tiles that act as south wall overhang caps:
 * - Direct south caps with walkable floor immediately to their NORTH (`(tx, ty - 1)`), or
 * - Enclosed SW/SE inner-corner caps (solid on BOTH west and east so no entity can stand
 *   horizontally beside them, bordering a direct south cap on the same row).
 * Pure east/west vertical walls, north walls with solid roof above, T-junction side walls,
 * and interior wall masses return false and draw in Layer 2 before entities.
 */
export function isSouthOccludingWallTile(map: WorldMap, tx: number, ty: number): boolean {
  if (tx < 0 || ty <= 0 || tx >= map.width || ty >= map.height) return false;
  const idx = ty * map.width + tx;
  if (isWalkable(map.tiles[idx]!)) return false;

  const northRow = (ty - 1) * map.width;
  if (isWalkable(map.tiles[northRow + tx]!)) return true;

  const row = ty * map.width;
  const westSolid = tx === 0 || !isWalkable(map.tiles[row + (tx - 1)]!);
  const eastSolid = tx === map.width - 1 || !isWalkable(map.tiles[row + (tx + 1)]!);
  if (westSolid && eastSolid) {
    const nwFloor = tx > 0 && isWalkable(map.tiles[northRow + (tx - 1)]!);
    const neFloor = tx + 1 < map.width && isWalkable(map.tiles[northRow + (tx + 1)]!);
    if (nwFloor || neFloor) return true;
  }

  return false;
}

/**
 * True 2.5D wall-cap occlusion predicate: a wall tile at `(tx, ty)` may draw over an entity
 * ONLY when it is a south wall cap (walkable floor to its north) AND its top footprint edge
 * (`ty * tileSize`) lies strictly below the entity's feet (`wallTopY > entityFootY`).
 */
export function shouldWallTileOccludeEntity(
  map: WorldMap,
  tx: number,
  ty: number,
  entityFootY: number,
): boolean {
  if (!isSouthOccludingWallTile(map, tx, ty)) return false;
  const ts = map.tileSize || TILE_SIZE;
  return ty * ts > entityFootY;
}

function raycastWallDistance(
  map: WorldMap,
  startX: number,
  startY: number,
  angle: number,
  maxDist: number,
): number {
  const ts = map.tileSize || TILE_SIZE;
  const dx = Math.cos(angle);
  const dy = Math.sin(angle);
  const step = 4;
  for (let d = 8; d <= maxDist; d += step) {
    const wx = startX + dx * d;
    const wy = startY + dy * d;
    const tx = Math.floor(wx / ts);
    const ty = Math.floor(wy / ts);
    if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) {
      return d;
    }
    const tile = map.tiles[ty * map.width + tx]!;
    if (!isWalkable(tile)) {
      return d;
    }
  }
  return maxDist;
}

function hasNearbyFloor(map: WorldMap, tx: number, ty: number): boolean {
  const minY = Math.max(0, ty - 1);
  const maxY = Math.min(map.height - 1, ty + 1);
  const minX = Math.max(0, tx - 1);
  const maxX = Math.min(map.width - 1, tx + 1);
  for (let y = minY; y <= maxY; y++) {
    const row = y * map.width;
    for (let x = minX; x <= maxX; x++) {
      if (isWalkable(map.tiles[row + x]!)) return true;
    }
  }
  return false;
}

/**
 * Classifies every non-walkable tile in the map into:
 *   0 = outer map background void (connected to map border, away from floor)
 *   1 = perimeter wall adjacent to walkable floor (8-neighborhood)
 *   2 = enclosed interior wall island or thin wall mass between rooms (gets solid wall-top fill!)
 */
function buildWallRenderMask(map: WorldMap): Uint8Array {
  const w = map.width;
  const h = map.height;
  const total = w * h;
  const mask = new Uint8Array(total);
  const outer = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  // Pass 1: mark perimeter walls adjacent to floor FIRST so outer-void BFS cannot leak through
  // perimeter wall bridges into enclosed 1x2 pockets inside connected sewer/cave islands!
  for (let ty = 0; ty < h; ty++) {
    const row = ty * w;
    for (let tx = 0; tx < w; tx++) {
      const idx = row + tx;
      if (isWalkable(map.tiles[idx]!)) continue;
      if (hasNearbyFloor(map, tx, ty)) {
        mask[idx] = 1;
      }
    }
  }

  // Seed border non-walkable, non-perimeter tiles for outer-void BFS
  for (let tx = 0; tx < w; tx++) {
    const topIdx = tx;
    if (!isWalkable(map.tiles[topIdx]!) && mask[topIdx] === 0) {
      outer[topIdx] = 1;
      queue[tail++] = topIdx;
    }
    const botIdx = (h - 1) * w + tx;
    if (h > 1 && !isWalkable(map.tiles[botIdx]!) && mask[botIdx] === 0) {
      outer[botIdx] = 1;
      queue[tail++] = botIdx;
    }
  }
  for (let ty = 1; ty < h - 1; ty++) {
    const leftIdx = ty * w;
    if (!isWalkable(map.tiles[leftIdx]!) && mask[leftIdx] === 0) {
      outer[leftIdx] = 1;
      queue[tail++] = leftIdx;
    }
    const rightIdx = ty * w + (w - 1);
    if (w > 1 && !isWalkable(map.tiles[rightIdx]!) && mask[rightIdx] === 0) {
      outer[rightIdx] = 1;
      queue[tail++] = rightIdx;
    }
  }

  // Flood-fill outer background strictly through non-perimeter non-walkable tiles (mask === 0)
  while (head < tail) {
    const idx = queue[head++]!;
    const cx = idx % w;
    const cy = (idx - cx) / w;
    if (cx > 0) {
      const n = idx - 1;
      if (!outer[n] && !isWalkable(map.tiles[n]!) && mask[n] === 0) {
        outer[n] = 1;
        queue[tail++] = n;
      }
    }
    if (cx + 1 < w) {
      const n = idx + 1;
      if (!outer[n] && !isWalkable(map.tiles[n]!) && mask[n] === 0) {
        outer[n] = 1;
        queue[tail++] = n;
      }
    }
    if (cy > 0) {
      const n = idx - w;
      if (!outer[n] && !isWalkable(map.tiles[n]!) && mask[n] === 0) {
        outer[n] = 1;
        queue[tail++] = n;
      }
    }
    if (cy + 1 < h) {
      const n = idx + w;
      if (!outer[n] && !isWalkable(map.tiles[n]!) && mask[n] === 0) {
        outer[n] = 1;
        queue[tail++] = n;
      }
    }
  }

  // Pass 2: mark enclosed interior wall islands & thin dividing walls between rooms as solid fill (2)
  const hasFloorAt = (x: number, y: number): boolean =>
    x >= 0 && y >= 0 && x < w && y < h && isWalkable(map.tiles[y * w + x]!);

  for (let ty = 1; ty < h - 1; ty++) {
    const row = ty * w;
    for (let tx = 1; tx < w - 1; tx++) {
      const idx = row + tx;
      if (isWalkable(map.tiles[idx]!) || mask[idx] === 1) continue;
      if (!outer[idx]) {
        // Completely enclosed inside a wall island -> NEVER punch a black void hole!
        mask[idx] = 2;
        continue;
      }
      // Also fill thin 3-tile dividing walls & peninsulas separating two walkable areas
      const floorWest = hasFloorAt(tx - 2, ty) || hasFloorAt(tx - 2, ty - 1) || hasFloorAt(tx - 2, ty + 1);
      const floorEast = hasFloorAt(tx + 2, ty) || hasFloorAt(tx + 2, ty - 1) || hasFloorAt(tx + 2, ty + 1);
      const floorNorth = hasFloorAt(tx, ty - 2) || hasFloorAt(tx - 1, ty - 2) || hasFloorAt(tx + 1, ty - 2);
      const floorSouth = hasFloorAt(tx, ty + 2) || hasFloorAt(tx - 1, ty + 2) || hasFloorAt(tx + 1, ty + 2);
      if ((floorWest && floorEast) || (floorNorth && floorSouth)) {
        mask[idx] = 2;
        continue;
      }
      let perimNeighbors = 0;
      if (mask[idx - 1] === 1) perimNeighbors += 1;
      if (mask[idx + 1] === 1) perimNeighbors += 1;
      if (mask[idx - w] === 1) perimNeighbors += 1;
      if (mask[idx + w] === 1) perimNeighbors += 1;
      if (perimNeighbors >= 3) {
        mask[idx] = 2;
      }
    }
  }

  return mask;
}

/**
 * Crisp integer-pixel circle outline (midpoint algorithm) — replaces smooth anti-aliased ctx.arc rings.
 */
function drawPixelRing(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  thick: number = 1,
  dashedPeriod: number = 0,
  dashPhase: number = 0,
): void {
  const icx = Math.round(cx);
  const icy = Math.round(cy);
  const r = Math.max(1, Math.round(radius));
  const s = thick >= 2 ? 2 : 1;
  let x = r;
  let y = 0;
  let err = 1 - r;
  let step = 0;
  while (x >= y) {
    if (dashedPeriod <= 0 || ((step + dashPhase) % dashedPeriod) < Math.ceil(dashedPeriod * 0.55)) {
      ctx.fillRect(icx + x, icy + y, s, s);
      ctx.fillRect(icx + y, icy + x, s, s);
      ctx.fillRect(icx - y, icy + x, s, s);
      ctx.fillRect(icx - x, icy + y, s, s);
      ctx.fillRect(icx - x, icy - y, s, s);
      ctx.fillRect(icx - y, icy - x, s, s);
      ctx.fillRect(icx + y, icy - x, s, s);
      ctx.fillRect(icx + x, icy - y, s, s);
    }
    step += 1;
    y += 1;
    if (err < 0) {
      err += 2 * y + 1;
    } else {
      x -= 1;
      err += 2 * (y - x + 1);
    }
  }
}

/**
 * Crisp integer-pixel filled disc (scanline spans) for pixel-art smoke puffs and blast cores.
 */
function drawPixelDisc(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
): void {
  const icx = Math.round(cx);
  const icy = Math.round(cy);
  const r = Math.max(1, Math.round(radius));
  for (let dy = -r; dy <= r; dy++) {
    const span = Math.floor(Math.sqrt(Math.max(0, r * r - dy * dy)) + 0.35);
    ctx.fillRect(icx - span, icy + dy, span * 2 + 1, 1);
  }
}

/**
 * Draws an irregular, crisp pixel-stepped smoke/fire puff cluster using notched square bricks
 * and offset satellite embers so blasts dissipate cleanly without flat grey billiard-ball circles.
 */
function drawPixelPuffCluster(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  outerCol: string,
  midCol: string,
  hiCol: string | null,
  seed: number,
): void {
  const r = Math.max(1, Math.round(radius));
  const ix = Math.round(cx);
  const iy = Math.round(cy);
  if (r <= 1) {
    ctx.fillStyle = midCol;
    ctx.fillRect(ix, iy, 2, 2);
    return;
  }
  const snap = r >= 5 ? 2 : 1;
  const qx = Math.round(ix / snap) * snap;
  const qy = Math.round(iy / snap) * snap;
  const core = Math.max(2, Math.round(r * 1.45));
  const half = Math.floor(core * 0.5);
  const jx = (seed & 1) === 0 ? 1 : -1;
  const jy = (seed & 2) === 0 ? -1 : 1;

  // Outer stepped cross-diamond silhouette (organic broken square clusters, zero hard uniform circle)
  ctx.fillStyle = outerCol;
  ctx.fillRect(qx - half, qy - half + 1, core, Math.max(1, core - 2));
  ctx.fillRect(qx - half + 1, qy - half, Math.max(1, core - 2), core);
  if (r >= 3) {
    const sub = Math.max(2, Math.round(r * 0.85));
    ctx.fillRect(qx - half - 1 + jx, qy + jy, sub, Math.max(2, sub - 1));
    ctx.fillRect(qx + half - sub + 1, qy - half + 1 - jy, sub, Math.max(2, sub - 1));
  }

  // Warm/lit inner cluster shifted subtly upward-left for readable volume
  const inSize = Math.max(1, core - 2);
  const inHalf = Math.floor(inSize * 0.5);
  ctx.fillStyle = midCol;
  ctx.fillRect(qx - inHalf, qy - inHalf, inSize, inSize);
  if (hiCol && r >= 3) {
    const hiSize = Math.max(1, Math.floor(r * 0.55));
    ctx.fillStyle = hiCol;
    ctx.fillRect(qx - inHalf, qy - inHalf, hiSize, Math.max(1, hiSize - (r >= 5 ? 1 : 0)));
  }
  // Sparse detached 1px drifting soot/spark fleck on larger clusters
  if (r >= 4) {
    ctx.fillStyle = hiCol ?? outerCol;
    ctx.fillRect(qx + jx * (half + 2), qy + jy * half, 1, 1);
  }
}

/**
 * Draws a crisp pixel-stepped straight line (Bresenham) with optional pixel width.
 */
function drawPixelLine(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  size: number = 1,
): void {
  let ix0 = Math.round(x0);
  let iy0 = Math.round(y0);
  const ix1 = Math.round(x1);
  const iy1 = Math.round(y1);
  const dx = Math.abs(ix1 - ix0);
  const dy = Math.abs(iy1 - iy0);
  const sx = ix0 < ix1 ? 1 : -1;
  const sy = iy0 < iy1 ? 1 : -1;
  let err = dx - dy;
  const isize = Math.max(1, Math.round(size));
  const half = isize > 1 ? Math.floor(isize / 2) : 0;
  let guard = 0;
  while (guard++ < 1024) {
    ctx.fillRect(ix0 - half, iy0 - half, isize, isize);
    if (ix0 === ix1 && iy0 === iy1) break;
    const e2 = err * 2;
    if (e2 > -dy) {
      err -= dy;
      ix0 += sx;
    }
    if (e2 < dx) {
      err += dx;
      iy0 += sy;
    }
  }
}

function normalizeOpaqueGlowColor(color: string): string {
  const trimmed = color.trim();
  if (trimmed.startsWith('rgba(') && trimmed.endsWith(')')) {
    const parts = trimmed.slice(5, -1).split(',');
    if (parts.length >= 3) {
      return `rgb(${parts[0]!.trim()}, ${parts[1]!.trim()}, ${parts[2]!.trim()})`;
    }
  }
  return trimmed;
}

function resolveScorchEmberColors(color?: string): { outer: string; hot: string } {
  const lower = (color ?? '').toLowerCase();
  if (lower === '#55ff66') return { outer: '#28c952', hot: '#c8ffba' };
  if (lower === '#4ca6ff') return { outer: '#2c84f0', hot: '#b8f0ff' };
  if (lower === '#cc2222') return { outer: '#b82030', hot: '#ff9aa4' };
  return { outer: '#e85a14', hot: '#ffe078' };
}

const BUILTIN_WALL_SHADOWS: Readonly<Partial<Record<BiomeId, { near: string; far: string }>>> = {
  desert: { near: 'rgba(30, 15, 6, 0.45)', far: 'rgba(30, 15, 6, 0.22)' },
  campfire: { near: 'rgba(20, 10, 6, 0.46)', far: 'rgba(20, 10, 6, 0.24)' },
  sewers: { near: 'rgba(6, 20, 14, 0.45)', far: 'rgba(6, 20, 14, 0.22)' },
  pizza_sewers: { near: 'rgba(8, 22, 14, 0.44)', far: 'rgba(8, 22, 14, 0.22)' },
  scrapyard: { near: 'rgba(12, 16, 22, 0.44)', far: 'rgba(12, 16, 22, 0.22)' },
  caves: { near: 'rgba(18, 8, 30, 0.45)', far: 'rgba(18, 8, 30, 0.22)' },
  cursed_caves: { near: 'rgba(24, 8, 32, 0.46)', far: 'rgba(24, 8, 32, 0.23)' },
  frozen_city: { near: 'rgba(18, 36, 68, 0.42)', far: 'rgba(18, 36, 68, 0.21)' },
  labs: { near: 'rgba(4, 16, 22, 0.46)', far: 'rgba(4, 16, 22, 0.23)' },
  palace: { near: 'rgba(18, 6, 14, 0.46)', far: 'rgba(18, 6, 14, 0.23)' },
};

/**
 * Main Krunked Throne Canvas 2D pixel renderer.
 * Supports 320x240 (4:3) and 426x240 (16:9 widescreen), pixel-crisp rendering,
 * 30 / 60 / 120 FPS interpolation, cached offscreen radial glow stamps,
 * persistent FloorBuffer, 2.5D autotiled walls, strict Y-sorting, weapon aim-order
 * layering, combat juice FX, biome ambient particles, darkness/glow pass, and crosshair.
 */
function createWallLayerCanvas(w: number, h: number): HTMLCanvasElement | null {
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }
  return null;
}

/**
 * Computes the integer backing-canvas pixel scale (`1..4` desktop, capped `<= 2` on coarse-pointer
 * touch devices) with fractional-DPR hysteresis so mobile viewports (e.g. DPR 2.625) never thrash
 * canvas reallocations or allocate huge 3x/4x Canvas2D backing stores when GPU pixelated scaling is free.
 */
export function computeBackingRenderScale(
  finalScale: number,
  dpr: number,
  smoothMotion: boolean,
  isCoarseMobile: boolean,
  prevScale?: number,
): number {
  if (!smoothMotion) return 1;
  const clampedDpr = Math.max(1, Math.min(2, Number.isFinite(dpr) && dpr > 0 ? dpr : 1));
  const maxScale = isCoarseMobile ? 2 : 4;
  const physicalScale = Math.max(1, finalScale * clampedDpr);
  if (
    prevScale !== undefined &&
    Number.isInteger(prevScale) &&
    prevScale >= 1 &&
    prevScale <= maxScale &&
    Math.abs(physicalScale - prevScale) < 0.58
  ) {
    return prevScale;
  }
  const rounded = Math.round(physicalScale);
  const candidate =
    Math.abs(physicalScale - rounded) < 0.02
      ? Math.max(1, Math.min(maxScale, rounded))
      : Math.max(2, Math.min(maxScale, rounded));
  return Math.max(1, Math.min(maxScale, candidate));
}

export class GameRenderer {
  private bundle: AssetBundle;
  private data: UiDataProvider;
  private sprites: SpriteRenderer;
  private fonts: BitmapFontRenderer;
  private floorBuffer: FloorBuffer;
  private camera: CameraController;
  private lighting: LightingPass;
  private glowCache: GlowStampCache;

  private lastMapRef: WorldMap | null = null;
  private lastAreaKey = '';
  private wallRenderMask: Uint8Array | null = null;
  private wallBaseCanvas: HTMLCanvasElement | null = null;
  private wallBaseCtx: CanvasRenderingContext2D | null = null;
  private wallBaseDirty = true;
  private readonly wallBasePad = 16;
  private floatingTexts: FloatingText[] = [];
  private transientParticles: TransientParticle[] = [];
  private smokePuffs: SmokePuff[] = [];
  private flashLights: TransientFlashLight[] = [];
  private scorchEmbers: ScorchEmber[] = [];
  private extraLightScratch: DynamicLight[] = [];
  private enemyFx = new Map<number, EnemyFxState>();
  private muzzleFlashes: MuzzleFlash[] = [];
  private shockwaves: ShockwaveRing[] = [];
  private impactStars: ImpactStar[] = [];
  private dashGhosts: DashGhost[] = [];
  private footDust: Array<{
    x: number;
    y: number;
    vx: number;
    vy: number;
    color: string;
    size: 1 | 2;
    life: number;
    maxLife: number;
  }> = [];
  private lastFootstepDustTick = -1;
  private prevFootVx = 0;
  private prevFootVy = 0;
  private footStepSide: 1 | -1 = 1;
  private lastDashGhostTick = -10;
  private lastShotsFired = 0;
  private lastSlotFiredTick: [number, number] = [-1, -1];
  private lastHurtFlashTicks = 0;
  private screenHurtFlashTicks = 0;
  private screenBlastFlashTicks = 0;
  private crosshairHitTicks = 0;
  private crosshairHitCrit = false;
  private crosshairRecoil = 0;
  private lastEmptyTextSec = -10;
  private lastSkidTick = -1;
  private lastBeamScorchTick = -10;
  private lastCursedSmokeTick = -1;
  private lowAmmoWarnedPools = new Set<AmmoType>();
  private fxSeq = 1;
  private meleeSwingSide: 1 | -1 = 1;
  private meleeSwingSides: [1 | -1, 1 | -1] = [1, -1];
  private meleeSwingAnim = 0;
  private meleeSwingAnims: [number, number] = [0, 0];
  private wasShielding = false;
  private shieldDisappearTicks = 0;
  private wasInPortalTransition = false;
  private arrivalPortalTicks = 0;
  private arrivalPortalMaxTicks = 16;
  private arrivalPortalX = 0;
  private arrivalPortalY = 0;
  private arrivalPortalColorA = '#ebd0ff';
  private arrivalPortalColorB = '#b86bff';
  private logicalWidth = LOGICAL_WIDTH_16_9;
  private logicalHeight = LOGICAL_HEIGHT;
  private renderScale = 1;
  private renderTimeSec = 0;

  // Render-rate aim target updated every rAF between 30 Hz sim ticks
  private presentationAimWorldX = 0;
  private presentationAimWorldY = 0;
  private hasPresentationAim = false;

  // Pre-tick interpolation snapshots captured outside SimState (keeps src/sim/ 100% untouched)
  private snapshotTick = -1;
  private snapshotAreaKey = '';
  private prevPlayerSnap: { id: number; x: number; y: number } | null = null;
  private prevWeaponKickSnap: [number, number] = [0, 0];
  private prevPickupSnaps = new Map<number, { x: number; y: number }>();
  private prevCasingSnaps = new Map<number, { x: number; y: number; z: number; angle: number }>();
  private prevParticleSnaps = new Map<number, { x: number; y: number }>();
  private lastRenderSample: RenderMotionSample | null = null;

  constructor(bundle: AssetBundle, data: UiDataProvider = DEFAULT_UI_DATA_PROVIDER) {
    this.bundle = bundle;
    this.data = data;
    this.glowCache = SHARED_GLOW_CACHE;
    this.sprites = new SpriteRenderer(bundle);
    this.fonts = new BitmapFontRenderer(bundle);
    this.floorBuffer = new FloorBuffer(bundle, data);
    this.camera = new CameraController();
    this.lighting = new LightingPass(this.glowCache);
  }

  getGlowStamp(color: string, radius: number): GlowCanvas | null {
    return this.glowCache.getGlowStamp(color, radius);
  }

  setBundle(bundle: AssetBundle): void {
    this.bundle = bundle;
    this.sprites.setBundle(bundle);
    this.fonts.setBundle(bundle);
    this.floorBuffer.setBundle(bundle);
    this.lastMapRef = null;
    this.wallBaseDirty = true;
  }

  setDataProvider(data: UiDataProvider): void {
    this.data = data;
    this.floorBuffer.setDataProvider(data);
    this.wallBaseDirty = true;
  }

  getBundle(): AssetBundle {
    return this.bundle;
  }

  getCamera(): CameraController {
    return this.camera;
  }

  getFloorBuffer(): FloorBuffer {
    return this.floorBuffer;
  }

  getSpriteRenderer(): SpriteRenderer {
    return this.sprites;
  }

  getFontRenderer(): BitmapFontRenderer {
    return this.fonts;
  }

  getLogicalSize(): { width: number; height: number } {
    return { width: this.logicalWidth, height: this.logicalHeight };
  }

  getRenderScale(): number {
    return this.renderScale;
  }

  getLastRenderSample(): RenderMotionSample | null {
    return this.lastRenderSample;
  }

  /**
   * Snapshots entity coordinates immediately prior to a 30 Hz simulation tick so casings,
   * sim-owned particles, weapon recoil kick, and portal-transition pulling interpolate smoothly
   * at 60/120+ Hz without mutating SimState or affecting simulation determinism.
   */
  captureTickSnapshot(state: SimState): void {
    this.snapshotTick = state.tick;
    this.snapshotAreaKey = `${state.areaCode}:${state.loop}:${state.map.width}x${state.map.height}`;
    this.prevPlayerSnap = { id: state.player.id, x: state.player.x, y: state.player.y };
    this.prevWeaponKickSnap[0] = state.player.weapons[0]?.kickOffset ?? 0;
    this.prevWeaponKickSnap[1] = state.player.weapons[1]?.kickOffset ?? 0;

    this.prevPickupSnaps.clear();
    for (let i = 0; i < state.pickups.length; i++) {
      const pk = state.pickups[i]!;
      this.prevPickupSnaps.set(pk.id, { x: pk.x, y: pk.y });
    }
    this.prevCasingSnaps.clear();
    for (let i = 0; i < state.casings.length; i++) {
      const c = state.casings[i]!;
      if (!c.baked) {
        this.prevCasingSnaps.set(c.id, { x: c.x, y: c.y, z: c.z, angle: c.angle });
      }
    }
    this.prevParticleSnaps.clear();
    for (let i = 0; i < state.particles.length; i++) {
      const pt = state.particles[i]!;
      this.prevParticleSnaps.set(pt.id, { x: pt.x, y: pt.y });
    }
  }

  /**
   * Clears pre-tick interpolation snapshots after warps, area transitions, or run restarts.
   */
  clearTickSnapshot(): void {
    this.snapshotTick = -1;
    this.snapshotAreaKey = '';
    this.prevPlayerSnap = null;
    this.prevWeaponKickSnap[0] = 0;
    this.prevWeaponKickSnap[1] = 0;
    this.prevPickupSnaps.clear();
    this.prevCasingSnaps.clear();
    this.prevParticleSnaps.clear();
    this.hasPresentationAim = false;
  }

  private hasMatchingSnapshot(state: SimState): boolean {
    if (this.snapshotTick !== state.tick - 1) return false;
    const key = `${state.areaCode}:${state.loop}:${state.map.width}x${state.map.height}`;
    return key === this.snapshotAreaKey;
  }

  getInterpolatedPlayerPos(state: SimState, alpha: number): { x: number; y: number } {
    const p = state.player;
    if (
      state.phase === 'portal_transition' &&
      this.hasMatchingSnapshot(state) &&
      this.prevPlayerSnap &&
      this.prevPlayerSnap.id === p.id
    ) {
      return lerpPosSafe(this.prevPlayerSnap.x, this.prevPlayerSnap.y, p.x, p.y, alpha, 56);
    }
    return lerpPosSafe(p.prevX, p.prevY, p.x, p.y, alpha, 56);
  }

  private getInterpolatedPickupPos(state: SimState, pk: PickupEntity, alpha: number): { x: number; y: number } {
    if (state.phase === 'portal_transition' && this.hasMatchingSnapshot(state)) {
      const prev = this.prevPickupSnaps.get(pk.id);
      if (prev) {
        return lerpPosSafe(prev.x, prev.y, pk.x, pk.y, alpha, 56);
      }
      return { x: pk.x, y: pk.y };
    }
    return lerpPosSafe(pk.prevX ?? pk.x, pk.prevY ?? pk.y, pk.x, pk.y, alpha, 56);
  }

  private getInterpolatedCasingPose(
    state: SimState,
    casing: CasingEntity,
    alpha: number,
  ): { x: number; y: number; z: number; angle: number } {
    if (alpha < 1 && this.hasMatchingSnapshot(state)) {
      const prev = this.prevCasingSnaps.get(casing.id);
      if (prev && Math.hypot(casing.x - prev.x, casing.y - prev.y) <= 48) {
        return {
          x: lerp(prev.x, casing.x, alpha),
          y: lerp(prev.y, casing.y, alpha),
          z: lerp(prev.z, casing.z, alpha),
          angle: lerp(prev.angle, casing.angle, alpha),
        };
      }
    }
    return { x: casing.x, y: casing.y, z: casing.z, angle: casing.angle };
  }

  private getInterpolatedParticlePos(
    state: SimState,
    pt: { id: number; x: number; y: number },
    alpha: number,
  ): { x: number; y: number } {
    if (alpha < 1 && this.hasMatchingSnapshot(state)) {
      const prev = this.prevParticleSnaps.get(pt.id);
      if (prev) {
        return lerpPosSafe(prev.x, prev.y, pt.x, pt.y, alpha, 48);
      }
    }
    return { x: pt.x, y: pt.y };
  }

  private getInterpolatedWeaponKick(state: SimState, slotIdx: 0 | 1, alpha: number): number {
    const kick = state.player.weapons[slotIdx]?.kickOffset ?? 0;
    if (alpha < 1 && this.hasMatchingSnapshot(state)) {
      const prevKick = this.prevWeaponKickSnap[slotIdx];
      if (prevKick > kick) {
        return lerp(prevKick, kick, alpha);
      }
    }
    return kick;
  }

  private snapCoord(value: number, worldSnap: boolean, scale: number): number {
    if (worldSnap) return Math.round(value);
    if (scale > 1) return Math.round(value * scale) / scale;
    return value;
  }

  /**
   * Configures backing canvas pixel dimensions and CSS presentation.
   * When smooth sub-tick interpolation is active in a browser viewport, scales the backing
   * canvas by an integer `renderScale` (1x..4x) matched to the display zoom with
   * `imageSmoothingEnabled = false` so every 1x tile and sprite stays strictly locked to the
   * exact same chunky pixel grid (zero mixels, zero tile seams) while panning smoothly at 120 Hz.
   */
  applyCanvasSize(
    canvas: HTMLCanvasElement,
    settings: RenderSettings,
    availableSize?: { width: number; height: number },
  ): void {
    const targetW = settings.widescreen ? LOGICAL_WIDTH_16_9 : LOGICAL_WIDTH_4_3;
    const targetH = LOGICAL_HEIGHT;
    const smoothMotion = isSmoothMotionEnabled(settings);
    this.logicalWidth = targetW;
    this.logicalHeight = targetH;

    let finalScale = 1;
    let nextRenderScale = 1;
    if (typeof window !== 'undefined') {
      const vw = Math.max(1, availableSize?.width ?? window.innerWidth);
      const vh = Math.max(1, availableSize?.height ?? window.innerHeight);
      const scale = Math.min(vw / targetW, vh / targetH);
      // Use exact integer scale when filling >=80% of screen, else crisp aspect-fit
      const intScale = Math.floor(scale);
      finalScale =
        intScale >= 1 && (intScale * targetW >= vw * 0.8 || intScale * targetH >= vh * 0.8)
          ? intScale
          : scale;
      if (smoothMotion) {
        const isCoarseMobile = detectMobileOrTouchEnvironment();
        nextRenderScale = computeBackingRenderScale(
          finalScale,
          window.devicePixelRatio || 1,
          true,
          isCoarseMobile,
          this.renderScale,
        );
      }
      const cssW = Math.max(1, Math.floor(targetW * finalScale));
      const cssH = Math.max(1, Math.floor(targetH * finalScale));
      const cssWStr = `${cssW}px`;
      const cssHStr = `${cssH}px`;
      if (canvas.style.width !== cssWStr) canvas.style.width = cssWStr;
      if (canvas.style.height !== cssHStr) canvas.style.height = cssHStr;
    }

    this.renderScale = nextRenderScale;
    const backingW = targetW * this.renderScale;
    const backingH = targetH * this.renderScale;
    if (canvas.width !== backingW) canvas.width = backingW;
    if (canvas.height !== backingH) canvas.height = backingH;
    if (canvas.style && canvas.style.imageRendering !== 'pixelated') {
      canvas.style.imageRendering = 'pixelated';
    }

    this.camera.setViewport(targetW, targetH);
    this.camera.pixelSnap = !smoothMotion;
  }

  /**
   * Resets transient level-scoped FX and snaps camera cleanly on area change / warp / restart.
   */
  private resetLevelFx(state?: SimState): void {
    this.floatingTexts = [];
    this.transientParticles = [];
    this.smokePuffs = [];
    this.flashLights = [];
    this.scorchEmbers = [];
    this.enemyFx.clear();
    this.muzzleFlashes = [];
    this.shockwaves = [];
    this.footDust = [];
    this.lastFootstepDustTick = -1;
    this.prevFootVx = 0;
    this.prevFootVy = 0;
    this.impactStars = [];
    this.dashGhosts = [];
    this.lastDashGhostTick = -10;
    this.lowAmmoWarnedPools.clear();
    this.screenHurtFlashTicks = 0;
    this.screenBlastFlashTicks = 0;
    this.clearTickSnapshot();
    this.crosshairHitTicks = 0;
    this.crosshairRecoil = 0;
    this.meleeSwingAnim = 0;
    this.meleeSwingAnims = [0, 0];
    this.lastSlotFiredTick = [-1, -1];
    this.wasShielding = false;
    this.shieldDisappearTicks = 0;
    this.lastSkidTick = -1;
    this.lastBeamScorchTick = -10;
    this.lastCursedSmokeTick = -1;
    this.wallRenderMask = null;
    this.camera.clearFocusBias();
    if (state) {
      this.lastShotsFired = state.stats.shotsFired;
      this.lastHurtFlashTicks = state.player.hurtFlashTicks;
      this.camera.snapTo(state.player.x, state.player.y);
    }
  }

  /**
   * Forces a complete rebuild of the persistent floor buffer on next render.
   */
  invalidateFloor(): void {
    this.lastMapRef = null;
    this.wallRenderMask = null;
  }

  private pushFloatingText(
    x: number,
    y: number,
    text: string,
    color: string,
    life: number,
    font: string,
    vy: number = -0.5,
  ): void {
    // Collapse identical rapid callouts nearby (e.g., repeated LOW AMMO / EMPTY! / pickup labels)
    for (let i = 0; i < this.floatingTexts.length; i++) {
      const existing = this.floatingTexts[i]!;
      if (existing.text === text && Math.abs(existing.x - x) < 36 && Math.abs(existing.y - y) < 28) {
        existing.life = Math.max(existing.life, life);
        existing.maxLife = Math.max(existing.maxLife, life);
        existing.x = x;
        existing.y = Math.min(existing.y, y);
        return;
      }
    }

    // Measure approximate horizontal footprint so labels never collide horizontally OR vertically
    const charW = font === 'fntM1' ? 6 : 4.5;
    const halfW = Math.max(12, text.length * charW * 0.5);
    let spawnX = x;
    let spawnY = y;
    let stackAttempts = 0;
    let shifted = true;
    while (shifted && stackAttempts < 8) {
      shifted = false;
      for (let i = 0; i < this.floatingTexts.length; i++) {
        const other = this.floatingTexts[i]!;
        const otherHalfW = Math.max(12, other.text.length * (other.font === 'fntM1' ? 6 : 4.5) * 0.5);
        const minHorizGap = halfW + otherHalfW + 4;
        if (Math.abs(other.x - spawnX) < minHorizGap && Math.abs(other.y - spawnY) < 10) {
          spawnY = Math.min(spawnY, other.y - 10);
          if (stackAttempts >= 4) {
            spawnX += (stackAttempts % 2 === 0 ? 1 : -1) * 16;
          }
          shifted = true;
        }
      }
      stackAttempts += 1;
    }

    this.floatingTexts.push({
      x: spawnX,
      y: spawnY,
      vy,
      text,
      color,
      life,
      maxLife: life,
      font,
    });
    if (this.floatingTexts.length > 20) {
      this.floatingTexts.shift();
    }
  }

  private nextFxHash(): number {
    this.fxSeq = (Math.imul(this.fxSeq, 1664525) + 1013904223) >>> 0;
    return this.fxSeq / 4294967296;
  }

  private spawnSparkBurst(
    x: number,
    y: number,
    count: number,
    color: string,
    speedMin: number,
    speedMax: number,
    life: number,
    baseAngle?: number,
    spreadArc: number = Math.PI * 2,
    size: number = 2,
  ): void {
    if (this.transientParticles.length > 220) return;
    for (let i = 0; i < count; i++) {
      const ang =
        baseAngle !== undefined
          ? baseAngle + (this.nextFxHash() - 0.5) * spreadArc
          : (i / Math.max(1, count)) * Math.PI * 2 + (this.nextFxHash() - 0.5) * 0.5;
      const spd = speedMin + this.nextFxHash() * (speedMax - speedMin);
      this.transientParticles.push({
        kind: 'spark',
        x,
        y,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        color,
        size: i === 0 ? size : Math.max(1, size - 0.5),
        life,
        maxLife: life,
      });
    }
  }

  private spawnSmokeBurst(
    x: number,
    y: number,
    count: number,
    baseRadius: number,
    tintColor: string = '#3a3238',
  ): void {
    if (this.smokePuffs.length > 96) return;
    for (let i = 0; i < count; i++) {
      const ang = (i / Math.max(1, count)) * Math.PI * 2 + (this.nextFxHash() - 0.5) * 0.6;
      const spd = 0.65 + this.nextFxHash() * 1.9;
      const r0 = Math.max(2.5, baseRadius * (0.14 + this.nextFxHash() * 0.1));
      const r1 = r0 + 3 + this.nextFxHash() * 4.5;
      const life = 11 + Math.floor(this.nextFxHash() * 8);
      this.smokePuffs.push({
        x: x + Math.cos(ang) * 3,
        y: y + Math.sin(ang) * 3,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd - 0.25,
        startR: r0,
        endR: r1,
        color: i % 3 === 0 ? '#574c52' : tintColor,
        life,
        maxLife: life,
      });
    }
  }

  private spawnFlashLight(
    x: number,
    y: number,
    radius: number,
    glowColor: string,
    life: number,
    coreColor?: string,
  ): void {
    if (this.flashLights.length > 24) {
      this.flashLights.shift();
    }
    this.flashLights.push({
      x,
      y,
      radius,
      glowColor: normalizeOpaqueGlowColor(glowColor),
      coreColor,
      life,
      maxLife: life,
    });
  }

  private spawnScorchEmber(x: number, y: number, radius: number, color?: string): void {
    for (let i = 0; i < this.scorchEmbers.length; i++) {
      const existing = this.scorchEmbers[i]!;
      if (Math.hypot(existing.x - x, existing.y - y) < 6) {
        existing.radius = Math.max(existing.radius, radius);
        existing.life = existing.maxLife;
        return;
      }
    }
    if (this.scorchEmbers.length >= 28) {
      this.scorchEmbers.shift();
    }
    const palette = resolveScorchEmberColors(color);
    this.scorchEmbers.push({
      x,
      y,
      radius: Math.max(5, Math.min(18, Math.round(radius))),
      outerColor: palette.outer,
      hotColor: palette.hot,
      life: 40,
      maxLife: 40,
      seed: Math.floor(this.nextFxHash() * 1024),
    });
  }

  private spawnImpactStar(x: number, y: number, radius: number, color: string): void {
    if (this.impactStars.length > 24) this.impactStars.shift();
    this.impactStars.push({
      x,
      y,
      radius,
      angle: this.nextFxHash() * Math.PI * 2,
      color,
      life: 3.4,
      maxLife: 3.4,
    });
  }

  private triggerEmptyCallout(x: number, y: number): void {
    if (this.renderTimeSec - this.lastEmptyTextSec < 0.45) return;
    this.lastEmptyTextSec = this.renderTimeSec;
    this.pushFloatingText(x, y - 14, 'EMPTY!', '#ff4d57', 22, 'fntSmall', -0.42);
  }

  /**
   * Consumes simulation events emitted during the latest 30 Hz step.
   */
  consumeEvents(events: readonly SimEvent[], state?: SimState): void {
    for (let i = 0; i < events.length; i++) {
      const ev = events[i] as ExtendedSimEvent;
      switch (ev.type) {
        case 'decal':
          // Corpses remain live-rendered from state.corpses so Melting explosions and
          // Necromancer revives never leave permanent ghost corpses baked onto the floor!
          if (ev.decal.kind !== 'corpse') {
            this.floorBuffer.bakeDecal(ev.decal);
            if (ev.decal.kind === 'scorch' && (ev.decal.scale <= 0 || ev.decal.scale >= 0.85)) {
              this.spawnScorchEmber(ev.decal.x, ev.decal.y, Math.max(6, Math.round(8.5 * (ev.decal.scale || 1))), ev.decal.color);
            }
          }
          break;

        case 'shake':
          this.camera.addShake(ev.trauma, ev.dirX, ev.dirY, ev.kick);
          break;

        case 'damage_number': {
          // Authentic Nuclear Throne never renders floating RPG damage numbers over enemies
          // (feedback is crisp pure-white hurt flashes, sparks, hitstop, and blood); keep +HP heals only!
          const roundedAmt = Math.round(ev.amount);
          if (ev.heal) {
            this.pushFloatingText(
              ev.x,
              ev.y - 6,
              `+${roundedAmt}`,
              '#52e864',
              20,
              'fntSmall',
              -0.5,
            );
          } else if (roundedAmt > 0 && roundedAmt <= 999) {
            this.crosshairHitTicks = Math.max(this.crosshairHitTicks, ev.crit ? 5.5 : 3.5);
            if (ev.crit) this.crosshairHitCrit = true;
            this.spawnSparkBurst(
              ev.x,
              ev.y + 2,
              ev.crit ? 6 : 3,
              ev.crit ? '#ffe866' : '#fff5e0',
              1.4,
              3.4,
              6,
            );
            this.spawnImpactStar(ev.x, ev.y + 2, ev.crit ? 9 : 6, ev.crit ? '#ffe866' : '#ffffff');
            if (ev.crit) {
              this.spawnFlashLight(ev.x, ev.y + 2, 22, '#ffe470', 2.2);
            }
          }
          break;
        }

        case 'pickup_text':
          this.pushFloatingText(
            ev.x,
            ev.y - 10,
            ev.text,
            ev.color || '#ffe047',
            26,
            'fntSmall',
            -0.44,
          );
          break;

        case 'level_up': {
          const px = state?.player.x ?? this.camera.x;
          const py = state?.player.y ?? this.camera.y;
          const label = ev.isUltra ? 'ULTRA MUTATION!' : 'LEVEL UP!';
          const col = ev.isUltra ? '#ffe047' : '#6bff7c';
          // Collapse rapid multi-level rad bursts into ONE clean callout instead of 7 stacked lines
          const existingLevel = this.floatingTexts.find(
            (ft) => ft.text === 'LEVEL UP!' || ft.text === 'ULTRA MUTATION!',
          );
          if (existingLevel) {
            existingLevel.x = px;
            existingLevel.y = py - 16;
            existingLevel.life = 36;
            existingLevel.maxLife = 36;
            if (ev.isUltra) {
              existingLevel.text = 'ULTRA MUTATION!';
              existingLevel.color = '#ffe047';
            }
          } else {
            this.pushFloatingText(px, py - 21, label, col, 36, 'fntM1', -0.45);
          }
          this.shockwaves.push({
            x: px,
            y: py,
            startR: 4,
            endR: ev.isUltra ? 42 : 30,
            color: ev.isUltra ? '#ffe047' : '#5eff78',
            glowColor: ev.isUltra ? 'rgba(255, 224, 71, 0.9)' : 'rgba(90, 255, 130, 0.9)',
            life: 13,
            maxLife: 13,
          });
          this.spawnSparkBurst(px, py, 8, ev.isUltra ? '#fff080' : '#96ff9e', 1.6, 3.8, 12);
          break;
        }

        case 'enemy_alert': {
          const existing = this.enemyFx.get(ev.entityId);
          if (existing) {
            existing.alertTicks = 18;
            existing.alertMaxTicks = 18;
          } else {
            this.enemyFx.set(ev.entityId, {
              lastAiState: 'alert',
              alertTicks: 18,
              alertMaxTicks: 18,
              lastHurtTicks: 0,
              joltTicks: 0,
              seenTick: state?.tick ?? 0,
            });
          }
          break;
        }

        case 'hit_confirm': {
          this.crosshairHitTicks = Math.max(this.crosshairHitTicks, ev.killed ? 6 : 4);
          if (ev.crit || ev.killed) this.crosshairHitCrit = true;
          const sparkCol = ev.crit || ev.killed ? '#ffe866' : ev.melee ? '#a6f4ff' : '#ffffff';
          this.spawnSparkBurst(ev.x, ev.y, ev.killed ? 7 : 3, sparkCol, 1.8, 4.2, ev.killed ? 8 : 5);
          this.spawnImpactStar(ev.x, ev.y, ev.killed ? 11 : ev.crit ? 9 : 6.5, sparkCol);
          if (ev.killed) {
            this.spawnSparkBurst(ev.x, ev.y, 5, '#d61e2e', 1.2, 3.6, 10);
          }
          if (ev.crit || ev.killed) {
            this.spawnFlashLight(ev.x, ev.y, ev.killed ? 26 : 20, '#ffe470', 2.4);
          }
          break;
        }

        case 'corpse_impact': {
          this.shockwaves.push({
            x: ev.x,
            y: ev.y,
            startR: 3,
            endR: ev.killed ? 20 : 14,
            color: ev.killed ? '#ff6b52' : '#e8c4a0',
            glowColor: 'rgba(255, 110, 75, 0.45)',
            life: 7,
            maxLife: 7,
          });
          this.spawnSparkBurst(ev.x, ev.y, ev.killed ? 7 : 4, '#b81d2b', 1.5, 4.0, 9);
          this.spawnSmokeBurst(ev.x, ev.y, 3, 12, '#6e5c52');
          break;
        }

        case 'melee_deflect': {
          this.shockwaves.push({
            x: ev.x,
            y: ev.y,
            startR: 3,
            endR: 16,
            color: '#9cf5ff',
            glowColor: 'rgba(130, 240, 255, 0.72)',
            life: 7,
            maxLife: 7,
          });
          this.spawnSparkBurst(ev.x, ev.y, 6, '#e0fbff', 2.2, 4.8, 7, ev.angle, 1.3);
          this.spawnFlashLight(ev.x, ev.y, 36, 'rgba(135, 240, 255, 0.6)', 4);
          break;
        }

        case 'ammo_empty': {
          this.triggerEmptyCallout(ev.x, ev.y);
          break;
        }

        case 'sfx': {
          const lower = ev.sound.toLowerCase();
          if (lower === 'sndempty' || lower === 'sndultraempty' || lower === 'sndhorrorempty') {
            this.triggerEmptyCallout(ev.x, ev.y);
          } else if (lower === 'sndmeleeflip' || lower === 'sndcrystalricochet') {
            this.shockwaves.push({
              x: ev.x,
              y: ev.y,
              startR: 2,
              endR: 14,
              color: '#9cf5ff',
              glowColor: 'rgba(130, 240, 255, 0.65)',
              life: 6,
              maxLife: 6,
            });
            this.spawnSparkBurst(ev.x, ev.y, 5, '#ffffff', 2.0, 4.2, 6);
          }
          break;
        }

        case 'portal_open': {
          const isVaultPortal = ev.targetArea === 'vault';
          const isBluePortal =
            ev.targetArea === '1-?' ||
            ev.targetArea === 'hq-1' ||
            ev.targetArea === 'hq-2' ||
            ev.targetArea === 'hq-3';
          const isCribPortal = ev.targetArea === '$$$';
          const ringColor = isVaultPortal
            ? '#52f088'
            : isBluePortal
              ? '#52b8ff'
              : isCribPortal
                ? '#ffe047'
                : '#c870ff';
          this.transientParticles.push({
            kind: 'portal_clear',
            x: ev.x,
            y: ev.y,
            vx: 0,
            vy: 0,
            color: ringColor,
            size: 32,
            life: 12,
            maxLife: 12,
            sprite: 'sprPortalClear',
          });
          this.shockwaves.push({
            x: ev.x,
            y: ev.y,
            startR: 6,
            endR: 40,
            color: ringColor,
            glowColor: ringColor,
            life: 12,
            maxLife: 12,
          });
          this.spawnFlashLight(ev.x, ev.y, 56, ringColor, 8);
          break;
        }

        case 'particle': {
          const resolvedSprite =
            ev.sprite ??
            (ev.kind === 'gamma_blast'
              ? 'sprGammaBlast'
              : ev.kind === 'portal_clear'
                ? 'sprPortalClear'
                : ev.kind === 'popo_explo'
                  ? 'sprPopoExplo'
                  : ev.kind === 'frog_gas' || ev.kind === 'toxic_gas'
                    ? 'sprFrogGas'
                    : ev.kind === 'frog_heal'
                      ? 'sprFrogHeal'
                      : ev.kind === 'trap_fire'
                        ? 'sprTrapFire'
                        : undefined);
          this.transientParticles.push({
            kind: ev.kind,
            x: ev.x,
            y: ev.y,
            vx: ev.vx,
            vy: ev.vy,
            color: ev.color,
            size: ev.size ?? 2,
            life: Math.max(1, ev.life),
            maxLife: Math.max(1, ev.life),
            sprite: resolvedSprite,
          });
          if (ev.kind === 'gamma_blast' || resolvedSprite === 'sprGammaBlast') {
            this.shockwaves.push({
              x: ev.x,
              y: ev.y,
              startR: 8,
              endR: Math.max(36, ev.size ?? 48),
              color: '#58ff68',
              glowColor: 'rgba(88, 255, 104, 0.72)',
              life: 9,
              maxLife: 9,
            });
            this.spawnFlashLight(ev.x, ev.y, 56, 'rgba(88, 255, 104, 0.65)', 6);
          } else if (ev.kind === 'portal_clear' || resolvedSprite === 'sprPortalClear') {
            this.shockwaves.push({
              x: ev.x,
              y: ev.y,
              startR: 6,
              endR: Math.max(32, ev.size ?? 38),
              color: ev.color || '#c870ff',
              glowColor: 'rgba(196, 112, 255, 0.72)',
              life: 11,
              maxLife: 11,
            });
            this.spawnFlashLight(ev.x, ev.y, 54, 'rgba(196, 112, 255, 0.6)', 7);
          } else if (ev.kind === 'popo_explo' || resolvedSprite === 'sprPopoExplo') {
            const popoR = Math.max(36, (ev.size ?? 36) * 1.25);
            this.shockwaves.push({
              x: ev.x,
              y: ev.y,
              startR: 6,
              endR: popoR,
              color: '#4ca6ff',
              glowColor: 'rgba(85, 185, 255, 0.72)',
              life: 11,
              maxLife: 11,
              isExplosion: true,
            });
            this.spawnSmokeBurst(ev.x, ev.y, 5, Math.min(34, popoR * 0.8), '#26344a');
            this.spawnFlashLight(ev.x, ev.y, 64, '#5ec2ff', 7, '#e2f8ff');
            this.spawnScorchEmber(ev.x, ev.y, Math.min(16, popoR * 0.36), '#4ca6ff');
            this.screenBlastFlashTicks = Math.max(this.screenBlastFlashTicks, 1.8);
          } else if (ev.kind === 'explosion') {
            const baseRadius = Math.max(22, (ev.size ?? 24) * 1.38);
            const ringColor = ev.color || '#ffba4d';
            const lowerCol = ringColor.toLowerCase();
            const glowColor =
              lowerCol === '#cc2222'
                ? 'rgba(255, 72, 82, 0.62)'
                : lowerCol === '#4ca6ff'
                  ? 'rgba(85, 185, 255, 0.65)'
                  : lowerCol === '#55ff66'
                    ? 'rgba(85, 255, 115, 0.65)'
                    : 'rgba(255, 175, 65, 0.72)';
            this.shockwaves.push({
              x: ev.x,
              y: ev.y,
              startR: 4,
              endR: baseRadius,
              color: ringColor,
              glowColor,
              life: 11,
              maxLife: 11,
              isExplosion: true,
            });
            const smokeTint =
              lowerCol === '#cc2222'
                ? '#3d2228'
                : lowerCol === '#55ff66'
                  ? '#2c3d30'
                  : lowerCol === '#4ca6ff'
                    ? '#293242'
                    : '#3a363c';
            this.spawnSmokeBurst(ev.x, ev.y, 6, Math.min(36, baseRadius * 0.85), smokeTint);
            const blastCore =
              lowerCol === '#cc2222'
                ? '#ffd2d6'
                : lowerCol === '#55ff66'
                  ? '#e2ffd8'
                  : lowerCol === '#4ca6ff'
                    ? '#e2f8ff'
                    : '#fff7d8';
            this.spawnFlashLight(ev.x, ev.y, Math.min(68, baseRadius * 1.28), glowColor, 6.5, blastCore);
            this.spawnScorchEmber(ev.x, ev.y, Math.min(16, baseRadius * 0.36), ringColor);
            this.screenBlastFlashTicks = Math.max(this.screenBlastFlashTicks, baseRadius >= 46 ? 2.5 : 1.4);
          } else if (ev.kind === 'wall_spark') {
            // Wall-chip masonry dust + bright spark fan bouncing off the impact normal
            const normAng = Math.atan2(ev.vy, ev.vx);
            this.spawnSparkBurst(ev.x, ev.y, 4, '#fff2c2', 1.4, 3.6, 6, normAng, 1.5, 2);
            this.spawnSparkBurst(ev.x, ev.y, 2, '#62544a', 0.9, 2.2, 8, normAng, 1.8, 1.5);
            this.spawnImpactStar(ev.x, ev.y, 3.5, '#fff4cc');
            this.spawnSmokeBurst(ev.x, ev.y, 2, 8, '#7a6d62');
          } else if (ev.kind === 'muzzle') {
            this.muzzleFlashes.push({
              x: ev.x,
              y: ev.y,
              angle: Math.atan2(ev.vy, ev.vx),
              radius: Math.max(8, Math.min(13, (ev.size ?? 5) * 1.45)),
              color: 'rgba(255, 195, 75, 0.9)',
              coreColor: '#fff7d6',
              life: 2.6,
              maxLife: 2.6,
            });
            this.spawnFlashLight(ev.x, ev.y, 26, '#ffb846', 2.6, '#fff7d6');
          }
          break;
        }

        case 'area_change': {
          const fromPortal = this.wasInPortalTransition && Boolean(state && state.tick > 0);
          this.wasInPortalTransition = false;
          this.lastMapRef = null;
          this.resetLevelFx(state);
          if (fromPortal && state) {
            this.arrivalPortalTicks = this.arrivalPortalMaxTicks;
            this.arrivalPortalX = state.map.spawnX;
            this.arrivalPortalY = state.map.spawnY;
          } else {
            this.arrivalPortalTicks = 0;
          }
          break;
        }

        default:
          break;
      }
    }

    // Trigger crisp muzzle flash, melee swing flip, crosshair recoil & low-ammo alert for BOTH slots
    // (supports Steroids simultaneous offhand firing via slot.lastFiredTick!)
    if (state) {
      let triggeredBySlotTick = false;
      for (let s = 0; s < 2; s++) {
        const slotIndex = s as 0 | 1;
        if (state.tick < this.lastSlotFiredTick[slotIndex]) {
          this.lastSlotFiredTick[slotIndex] = -1;
        }
        const slot = state.player.weapons[slotIndex];
        if (
          slot &&
          slot.lastFiredTick !== undefined &&
          slot.lastFiredTick === state.tick &&
          this.lastSlotFiredTick[slotIndex] !== state.tick
        ) {
          this.lastSlotFiredTick[slotIndex] = state.tick;
          triggeredBySlotTick = true;
          this.spawnPlayerMuzzleFlashForSlot(state, slotIndex);
          this.crosshairRecoil = Math.min(4.2, this.crosshairRecoil + 1.8);
          this.checkLowAmmoCalloutForSlot(state, slotIndex);
        }
      }

      if (state.stats.shotsFired < this.lastShotsFired) {
        this.lastShotsFired = state.stats.shotsFired;
      } else if (state.stats.shotsFired > this.lastShotsFired) {
        this.lastShotsFired = state.stats.shotsFired;
        if (!triggeredBySlotTick) {
          this.spawnPlayerMuzzleFlashForSlot(state, state.player.activeSlot);
          this.crosshairRecoil = Math.min(4.2, this.crosshairRecoil + 2.0);
          this.checkLowAmmoCalloutForSlot(state, state.player.activeSlot);
        }
      }
    }
  }

  private checkLowAmmoCalloutForSlot(state: SimState, slotIndex: 0 | 1): void {
    const player = state.player;
    if (!player.alive || player.gunWarrantTicks > 0) return;
    const slot = player.weapons[slotIndex];
    if (!slot) return;
    const wep = this.data.getWeapon(slot.weaponId);
    if (!wep || wep.ammoType === 'melee') return;
    const pool = wep.ammoType;
    const count = player.ammo[pool] ?? 0;
    const max = Math.max(1, player.ammoMax[pool] ?? 1);
    const frac = count / max;
    if (count > 0 && frac <= 0.15) {
      if (!this.lowAmmoWarnedPools.has(pool)) {
        this.lowAmmoWarnedPools.add(pool);
        this.pushFloatingText(player.x, player.y - 14, 'LOW AMMO', '#ffb838', 28, 'fntSmall', -0.45);
      }
    } else if (frac > 0.25) {
      this.lowAmmoWarnedPools.delete(pool);
    }
  }

  private computeHeldWeaponAnchor(
    player: PlayerState,
    px: number,
    py: number,
    isOffhand: boolean,
    kick: number,
    aimAngle: number = player.aimAngle,
    facing: 1 | -1 = player.facing,
  ): HeldWeaponAnchor {
    return computeHeldWeaponAnchor(player, px, py, isOffhand, kick, aimAngle, facing);
  }

  private spawnPlayerMuzzleFlashForSlot(state: SimState, slotIndex: 0 | 1): void {
    const player = state.player;
    if (!player.alive) return;
    const slot = player.weapons[slotIndex];
    if (!slot) return;
    const wep = this.data.getWeapon(slot.weaponId);
    if (wep?.ammoType === 'melee' || wep?.projectileKind === 'melee_slash') {
      // Authentic Nuclear Throne melee swing alternation (independent per hand for Steroids!)
      const nextSide: 1 | -1 = slot.meleeSwingSide ?? (this.meleeSwingSides[slotIndex] === 1 ? -1 : 1);
      this.meleeSwingSides[slotIndex] = nextSide;
      this.meleeSwingAnims[slotIndex] = 1;
      if (slotIndex === player.activeSlot) {
        this.meleeSwingSide = nextSide;
        this.meleeSwingAnim = 1;
      }
      return;
    }

    const isOffhand = player.mutant === 'steroids' && slotIndex !== player.activeSlot;
    const anchor = this.computeHeldWeaponAnchor(player, player.x, player.y, isOffhand, 0);
    const ang = player.aimAngle;
    const dist = 10;
    const mx = anchor.x + Math.cos(ang) * dist;
    const my = anchor.y + Math.sin(ang) * dist;

    let color = 'rgba(255, 200, 75, 0.9)';
    let coreColor = '#fff7d4';
    let radius = 10;

    const kind = wep?.projectileKind;
    if (kind === 'plasma' || kind === 'rad_beam') {
      if (kind === 'rad_beam' && player.mutant === 'horror' && player.skin === 'b') {
        color = 'rgba(184, 56, 255, 0.92)';
        coreColor = '#f5d0ff';
      } else {
        color = 'rgba(90, 255, 130, 0.9)';
        coreColor = '#e2ffe8';
      }
      radius = 12;
    } else if (kind === 'laser') {
      color = resolveLaserColor({
        kind: 'laser',
        team: 'player',
        weaponId: slot.weaponId,
        isUltra: wep?.ultra,
        biome: state.biome,
        areaCode: state.areaCode,
      });
      coreColor = '#ffffff';
      radius = slot.weaponId === 'laser_cannon' || slot.weaponId === 'ion_cannon' ? 13 : 10;
    } else if (kind === 'lightning') {
      color = 'rgba(110, 225, 255, 0.9)';
      coreColor = '#e8fbff';
      radius = 11;
    } else if (kind === 'idpd_bullet') {
      color = 'rgba(85, 185, 255, 0.9)';
      coreColor = '#dff4ff';
      radius = 10;
    } else if (kind === 'bolt' || kind === 'seeking_bolt' || kind === 'toxic_bolt' || kind === 'splinter') {
      color = 'rgba(130, 255, 145, 0.85)';
      coreColor = '#eaffea';
      radius = 9;
    } else if (kind === 'shell' || kind === 'slug' || kind === 'flak') {
      color = 'rgba(255, 175, 55, 0.92)';
      coreColor = '#fff6cf';
      radius = 13;
    } else if (kind === 'rocket' || kind === 'nuke' || kind === 'grenade' || kind === 'cluster_grenade') {
      color = 'rgba(255, 140, 45, 0.92)';
      coreColor = '#fff0cc';
      radius = 14;
    }

    this.muzzleFlashes.push({
      x: mx,
      y: my,
      angle: ang,
      radius,
      color,
      coreColor,
      life: 2.6,
      maxLife: 2.6,
    });
    // Cast a punchy dynamic muzzle light across dark and lit arenas without washing out pixel art
    this.spawnFlashLight(mx, my, Math.max(28, radius * 2.5), color, 2.8, coreColor);
  }

  /**
   * Advances render-side FX (floating numbers, transient particles, smoke puffs,
   * flash lights, enemy alert/jolt states, muzzle flashes, shockwaves) and camera tracking.
   */
  updatePresentation(
    state: SimState,
    aimWorldX: number,
    aimWorldY: number,
    dtSeconds: number,
    settings: RenderSettings,
    interpAlpha: number = 1,
  ): void {
    this.renderTimeSec += dtSeconds;
    const ticks = Math.max(0, dtSeconds * 30);
    const isClassic30 = settings.targetFps === 30 || settings.classic30Fps;
    const smoothMotion = isSmoothMotionEnabled(settings);
    const alpha = isClassic30 ? 1 : Math.max(0, Math.min(1, interpAlpha));
    if (Number.isFinite(aimWorldX) && Number.isFinite(aimWorldY)) {
      this.presentationAimWorldX = aimWorldX;
      this.presentationAimWorldY = aimWorldY;
      this.hasPresentationAim = true;
    }

    // Track portal transition camera focus & arrival portal ring decay
    if (this.arrivalPortalTicks > 0) {
      this.arrivalPortalTicks = Math.max(0, this.arrivalPortalTicks - ticks);
    }

    if (state.phase === 'portal_transition' && state.portal.active && state.portal.entered) {
      this.wasInPortalTransition = true;
      const target = state.portal.targetArea;
      if (target === 'vault') {
        this.arrivalPortalColorA = '#b8ffd0';
        this.arrivalPortalColorB = '#47f084';
      } else if (target === '$$$') {
        this.arrivalPortalColorA = '#fff5a8';
        this.arrivalPortalColorB = '#f5c838';
      } else if (target === '1-?' || target === 'hq-1' || target === 'hq-2' || target === 'hq-3') {
        this.arrivalPortalColorA = '#bae8ff';
        this.arrivalPortalColorB = '#38c8ff';
      } else {
        this.arrivalPortalColorA = '#ebd0ff';
        this.arrivalPortalColorB = '#b86bff';
      }
      const ticksIn = Math.max(state.portal.enterTicks || 0, state.portalTransitionTicks || 0);
      const focusFrac = Math.min(1, ticksIn / 14);
      this.camera.setFocusBias(state.portal.x, state.portal.y, 0.65 * focusFrac);
    } else if (state.boss && !state.boss.defeated && state.boss.introTicks > 10) {
      // Subtle Boss Intro camera focus beat (pans gently ~30% toward boss, then glides back)
      let bossEnt: EnemyEntity | undefined;
      for (let i = 0; i < state.enemies.length; i++) {
        if (state.enemies[i]!.id === state.boss.entityId) {
          bossEnt = state.enemies[i]!;
          break;
        }
      }
      if (bossEnt) {
        const bPos = lerpPosSafe(bossEnt.prevX, bossEnt.prevY, bossEnt.x, bossEnt.y, alpha, 56);
        const focusFrac = Math.min(1, (state.boss.introTicks - 10) / 28);
        this.camera.setFocusBias(bPos.x, bPos.y, 0.3 * focusFrac);
      } else {
        this.camera.clearFocusBias();
      }
    } else {
      this.camera.clearFocusBias();
    }

    // Smooth camera tracking using teleport-safe interpolated player position at 60/120 FPS
    const camPlayerPos = this.getInterpolatedPlayerPos(state, alpha);
    this.camera.update(camPlayerPos.x, camPlayerPos.y, aimWorldX, aimWorldY, dtSeconds, {
      screenShakeScale: settings.screenShakeScale,
      pixelSnap: !smoothMotion,
    });

    // Decay melee swing snap interpolation (per hand for Steroids!)
    if (this.meleeSwingAnim > 0) {
      this.meleeSwingAnim = Math.max(0, this.meleeSwingAnim - ticks * 0.24);
    }
    if (this.meleeSwingAnims[0] > 0) {
      this.meleeSwingAnims[0] = Math.max(0, this.meleeSwingAnims[0] - ticks * 0.24);
    }
    if (this.meleeSwingAnims[1] > 0) {
      this.meleeSwingAnims[1] = Math.max(0, this.meleeSwingAnims[1] - ticks * 0.24);
    }

    // Track Crystal Shield release transition for sprShieldDisappear animation
    const nowShielding = state.player.shielding && state.player.alive;
    if (this.wasShielding && !nowShielding && state.player.alive) {
      this.shieldDisappearTicks = 8;
    }
    this.wasShielding = nowShielding;
    if (this.shieldDisappearTicks > 0) {
      this.shieldDisappearTicks = Math.max(0, this.shieldDisappearTicks - ticks);
    }

    // Detect fresh player hurt onset for brief screen-edge damage border flash
    if (state.player.hurtFlashTicks > this.lastHurtFlashTicks) {
      this.screenHurtFlashTicks = 3.2;
    }
    this.lastHurtFlashTicks = state.player.hurtFlashTicks;

    // Decay screen & crosshair juice timers
    if (this.screenHurtFlashTicks > 0) this.screenHurtFlashTicks = Math.max(0, this.screenHurtFlashTicks - ticks);
    if (this.screenBlastFlashTicks > 0) this.screenBlastFlashTicks = Math.max(0, this.screenBlastFlashTicks - ticks);
    if (this.crosshairHitTicks > 0) {
      this.crosshairHitTicks = Math.max(0, this.crosshairHitTicks - ticks);
      if (this.crosshairHitTicks <= 0) this.crosshairHitCrit = false;
    }
    if (this.crosshairRecoil > 0) {
      this.crosshairRecoil *= Math.pow(0.74, ticks);
      if (this.crosshairRecoil < 0.08) this.crosshairRecoil = 0;
    }

    // Sync per-enemy alert (!) and impact jolt FX states
    const curTick = state.tick;
    for (let i = 0; i < state.enemies.length; i++) {
      const e = state.enemies[i]!;
      let fx = this.enemyFx.get(e.id);
      if (!fx) {
        const startsAlert = e.aiState === 'alert';
        fx = {
          lastAiState: e.aiState,
          alertTicks: startsAlert ? 18 : 0,
          alertMaxTicks: 18,
          lastHurtTicks: e.hurtFlashTicks,
          joltTicks: 0,
          seenTick: curTick,
        };
        this.enemyFx.set(e.id, fx);
      } else {
        if (
          !e.friendly &&
          PASSIVE_AI_STATES.has(fx.lastAiState) &&
          ACTIVE_AI_STATES.has(e.aiState)
        ) {
          fx.alertTicks = 18;
          fx.alertMaxTicks = 18;
        }
        if (e.hurtFlashTicks > fx.lastHurtTicks) {
          fx.joltTicks = 5;
        }
        fx.lastAiState = e.aiState;
        fx.lastHurtTicks = e.hurtFlashTicks;
        fx.seenTick = curTick;
      }
      if (fx.alertTicks > 0) fx.alertTicks = Math.max(0, fx.alertTicks - ticks);
      if (fx.joltTicks > 0) fx.joltTicks = Math.max(0, fx.joltTicks - ticks);
    }
    // Prune dead/despawned enemy FX entries periodically
    if (this.enemyFx.size > state.enemies.length + 12) {
      for (const [id, fx] of this.enemyFx) {
        if (fx.seenTick !== curTick) {
          this.enemyFx.delete(id);
        }
      }
    }

    // Stamp directional floor skid marks & dust specks under fast-flying corpses (once per sim tick)
    if (curTick !== this.lastSkidTick) {
      this.lastSkidTick = curTick;
      for (let i = 0; i < state.corpses.length; i++) {
        const c = state.corpses[i]!;
        if (c.baked) continue;
        const spdSq = c.vx * c.vx + c.vy * c.vy;
        if (spdSq > 3.2) {
          this.floorBuffer.bakeSkidMark(c.x, c.y + 2, c.vx, c.vy);
          if ((curTick + c.id) % 2 === 0 && this.transientParticles.length < 200) {
            this.transientParticles.push({
              kind: 'blood_drop',
              x: c.x,
              y: c.y + 1,
              vx: -c.vx * 0.2 + (this.nextFxHash() - 0.5) * 1.1,
              vy: -c.vy * 0.2 + (this.nextFxHash() - 0.5) * 1.1,
              color: '#a81c28',
              size: 2,
              life: 7,
              maxLife: 7,
            });
          }
        }
      }
    }

    // Drift subtle purple cursed smoke particles from cursed pickups, held cursed weapons, chests & cursed foes
    if (curTick !== this.lastCursedSmokeTick && curTick % 4 === 0 && this.transientParticles.length < 190) {
      this.lastCursedSmokeTick = curTick;
      const emitCursedPuff = (cx: number, cy: number): void => {
        if (this.transientParticles.length >= 200) return;
        this.transientParticles.push({
          kind: 'cursed_smoke',
          x: cx + (this.nextFxHash() - 0.5) * 6,
          y: cy + (this.nextFxHash() - 0.5) * 4,
          vx: (this.nextFxHash() - 0.5) * 0.45,
          vy: -0.45 - this.nextFxHash() * 0.45,
          color: this.nextFxHash() > 0.45 ? '#b838ff' : '#6c24a8',
          size: 2.5 + this.nextFxHash() * 1.5,
          life: 11 + Math.floor(this.nextFxHash() * 6),
          maxLife: 16,
        });
      };
      if (state.player.alive) {
        const activeSlot = state.player.weapons[state.player.activeSlot];
        if (activeSlot?.cursed) {
          const anchor = this.computeHeldWeaponAnchor(state.player, state.player.x, state.player.y, false, 0);
          emitCursedPuff(anchor.x + Math.cos(state.player.aimAngle) * 6, anchor.y + Math.sin(state.player.aimAngle) * 6);
        }
        if (state.player.mutant === 'steroids') {
          const offIdx = state.player.activeSlot === 0 ? 1 : 0;
          const offSlot = state.player.weapons[offIdx];
          if (offSlot?.cursed) {
            const anchor = this.computeHeldWeaponAnchor(state.player, state.player.x, state.player.y, true, 0);
            emitCursedPuff(anchor.x + Math.cos(state.player.aimAngle) * 6, anchor.y + Math.sin(state.player.aimAngle) * 6);
          }
        }
      }
      for (let i = 0; i < state.pickups.length; i++) {
        const pk = state.pickups[i]!;
        if ((pk.cursed || pk.kind === 'cursed_ammo') && ((curTick >> 2) + pk.id) % 2 === 0) {
          emitCursedPuff(pk.x, pk.y - 2);
        }
      }
      for (let i = 0; i < state.props.length; i++) {
        const prop = state.props[i]!;
        if (prop.cursed && !prop.opened && ((curTick >> 2) + prop.id) % 3 === 0) {
          emitCursedPuff(prop.x, prop.y - 4);
        }
      }
      for (let i = 0; i < state.enemies.length; i++) {
        const e = state.enemies[i]!;
        if (
          (e.defId === 'cursed_spider' || e.defId === 'cursed_laser_crystal') &&
          ((curTick >> 2) + e.id) % 3 === 0
        ) {
          emitCursedPuff(e.x, e.y - 4);
        }
      }
    }

    // Emit crisp world-anchored 1x floor footstep dust flecks on stride, start launch, brake, and reversal (renderer-only, zero SimState mutation)
    if (curTick !== this.lastFootstepDustTick) {
      this.lastFootstepDustTick = curTick;
      const pl = state.player;
      if (pl.alive && !pl.shielding && state.phase === 'playing') {
        const vx = pl.vx;
        const vy = pl.vy;
        const spd = Math.hypot(vx, vy);
        const prevSpd = Math.hypot(this.prevFootVx, this.prevFootVy);
        const launched = prevSpd < 0.5 && spd >= 1.8;
        const braked = prevSpd >= 2.2 && spd < 1.5;
        const reversed = prevSpd >= 1.8 && spd >= 1.8 && vx * this.prevFootVx + vy * this.prevFootVy < -1.5;
        const stride = !pl.rolling && spd >= 1.8 && curTick % 6 === 0;
        const rollKick = pl.rolling && curTick % 3 === 0;
        if (launched || braked || reversed || stride || rollKick) {
          const dustColor = this.getBiomeFootDustColor(state.biome);
          const refVx = braked ? this.prevFootVx : vx;
          const refVy = braked ? this.prevFootVy : vy;
          const refLen = Math.hypot(refVx, refVy) || 1;
          const nx = refVx / refLen;
          const ny = refVy / refLen;
          const px = -ny;
          const py = nx;
          const count = braked || reversed || launched ? 2 : 1;
          for (let i = 0; i < count; i++) {
            if (this.footDust.length >= 36) this.footDust.shift();
            const side = count === 2 ? (i === 0 ? -1 : 1) : this.footStepSide;
            if (count === 1) this.footStepSide = this.footStepSide === 1 ? -1 : 1;
            const spread = (this.nextFxHash() - 0.5) * 0.45;
            const kickBack = braked ? 0.38 : reversed ? -0.35 : -0.26;
            const life = braked || reversed ? 7 : 6;
            this.footDust.push({
              x: pl.x - nx * 2.2 + px * side * 2.2 + (this.nextFxHash() - 0.5) * 1.2,
              y: pl.y + 4.8 - ny * 1.4 + py * side * 1.2,
              vx: nx * refLen * kickBack + px * side * (0.28 + spread),
              vy: ny * refLen * kickBack + py * side * (0.18 + spread) - 0.08,
              color: dustColor,
              size: (braked || reversed || rollKick) && i === 0 ? 2 : 1,
              life,
              maxLife: life,
            });
          }
        }
        this.prevFootVx = vx;
        this.prevFootVy = vy;
      } else {
        this.prevFootVx = 0;
        this.prevFootVy = 0;
      }
    }

    // Advance ground-anchored player footstep dust flecks
    for (let i = this.footDust.length - 1; i >= 0; i--) {
      const d = this.footDust[i]!;
      d.x += d.vx * ticks;
      d.y += d.vy * ticks;
      const damp = Math.pow(0.76, ticks);
      d.vx *= damp;
      d.vy *= damp;
      d.life -= ticks;
      if (d.life <= 0) {
        this.footDust.splice(i, 1);
      }
    }

    // Update floating texts
    for (let i = this.floatingTexts.length - 1; i >= 0; i--) {
      const ft = this.floatingTexts[i]!;
      ft.y += ft.vy * ticks;
      ft.life -= ticks;
      if (ft.life <= 0) {
        this.floatingTexts.splice(i, 1);
      }
    }

    // Update transient event-spawned particles
    for (let i = this.transientParticles.length - 1; i >= 0; i--) {
      const pt = this.transientParticles[i]!;
      pt.x += pt.vx * ticks;
      pt.y += pt.vy * ticks;
      pt.vx *= Math.pow(0.88, ticks);
      pt.vy *= Math.pow(0.88, ticks);
      pt.life -= ticks;
      if (pt.life <= 0) {
        this.transientParticles.splice(i, 1);
      }
    }

    // Update billowing explosion smoke puffs
    for (let i = this.smokePuffs.length - 1; i >= 0; i--) {
      const sp = this.smokePuffs[i]!;
      sp.x += sp.vx * ticks;
      sp.y += sp.vy * ticks;
      sp.vx *= Math.pow(0.86, ticks);
      sp.vy *= Math.pow(0.86, ticks);
      sp.life -= ticks;
      if (sp.life <= 0) {
        this.smokePuffs.splice(i, 1);
      }
    }

    // Update transient dynamic flash lights
    for (let i = this.flashLights.length - 1; i >= 0; i--) {
      const fl = this.flashLights[i]!;
      fl.life -= ticks;
      if (fl.life <= 0) {
        this.flashLights.splice(i, 1);
      }
    }

    // Update cooling hot-ember rings overlaid briefly onto fresh explosion scorch decals
    for (let i = this.scorchEmbers.length - 1; i >= 0; i--) {
      const em = this.scorchEmbers[i]!;
      em.life -= ticks;
      if (em.life <= 0) {
        this.scorchEmbers.splice(i, 1);
      }
    }

    // Update muzzle flashes
    for (let i = this.muzzleFlashes.length - 1; i >= 0; i--) {
      const mf = this.muzzleFlashes[i]!;
      mf.life -= ticks;
      if (mf.life <= 0) {
        this.muzzleFlashes.splice(i, 1);
      }
    }

    // Update explosion shockwave rings
    for (let i = this.shockwaves.length - 1; i >= 0; i--) {
      const sw = this.shockwaves[i]!;
      sw.life -= ticks;
      if (sw.life <= 0) {
        this.shockwaves.splice(i, 1);
      }
    }

    // Update Odinfall-style comic hit impact stars
    for (let i = this.impactStars.length - 1; i >= 0; i--) {
      const st = this.impactStars[i]!;
      st.life -= ticks;
      if (st.life <= 0) {
        this.impactStars.splice(i, 1);
      }
    }

    // Update dash / roll pixel-art afterimage ghosts
    for (let i = this.dashGhosts.length - 1; i >= 0; i--) {
      const dg = this.dashGhosts[i]!;
      dg.life -= ticks;
      if (dg.life <= 0) {
        this.dashGhosts.splice(i, 1);
      }
    }
  }

  /**
   * Renders the full 7-layer Krunked Throne gameplay world onto ctx.
   */
  renderWorld(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
    settings: RenderSettings,
    interpAlpha: number = 1,
    cursorScreen?: { x: number; y: number },
    inputMode: RenderInputDeviceMode = 'kbm',
    gamepadFamily: GamepadFamily = 'generic',
    suppressWorldOverlays: boolean = false,
    phaseTimings?: RenderPhaseTimings,
  ): void {
    const perfNow = phaseTimings && typeof performance !== 'undefined' ? () => performance.now() : null;
    const tFlrStart = perfNow ? perfNow() : 0;
    const w = settings.widescreen ? LOGICAL_WIDTH_16_9 : LOGICAL_WIDTH_4_3;
    const h = LOGICAL_HEIGHT;
    this.logicalWidth = w;
    this.logicalHeight = h;
    const smoothMotion = isSmoothMotionEnabled(settings);
    const worldSnap = !smoothMotion;
    const ctxCanvas = (ctx as { canvas?: { width?: number } }).canvas;
    const inferredScale =
      ctxCanvas && typeof ctxCanvas.width === 'number' && w > 0 ? ctxCanvas.width / w : this.renderScale;
    const activeScale =
      smoothMotion && Number.isFinite(inferredScale) && inferredScale >= 1
        ? Math.round(inferredScale)
        : 1;
    this.camera.setViewport(w, h);
    this.camera.pixelSnap = worldSnap;

    ctx.imageSmoothingEnabled = false;

    const isClassic30 = settings.targetFps === 30 || settings.classic30Fps;
    const alpha = isClassic30 ? 1 : Math.max(0, Math.min(1, interpAlpha));
    const map = state.map;
    const areaDef = this.data.getArea(state.areaCode) ?? this.data.getAreaByBiome(state.biome);
    const pal = BIOME_FALLBACK_PALETTES[state.biome] ?? BIOME_FALLBACK_PALETTES.desert;

    // Ensure persistent FloorBuffer matches current level & sync any carved walls
    const areaKey = `${state.areaCode}:${state.loop}:${map.width}x${map.height}`;
    const mapChanged = this.lastMapRef !== map || this.lastAreaKey !== areaKey;
    let wallMaskNeedsRebuild = this.wallRenderMask === null || this.wallRenderMask.length !== map.width * map.height;
    if (mapChanged || state.floorClearTrigger) {
      if (mapChanged && this.lastMapRef !== null) {
        // Clear stale particles/floating texts & snap camera if level swapped outside consumeEvents
        this.resetLevelFx(state);
      }
      this.floorBuffer.rebuild(map, areaDef);
      // Bake any pre-existing non-corpse decals already stored on state.decals
      for (let i = 0; i < state.decals.length; i++) {
        const decal = state.decals[i]!;
        if (decal.kind !== 'corpse') {
          this.floorBuffer.bakeDecal(decal);
        }
      }
      this.lastMapRef = map;
      this.lastAreaKey = areaKey;
      wallMaskNeedsRebuild = true;
    } else {
      const changed = this.floorBuffer.syncMapChanges(map, areaDef);
      if (changed > 0) wallMaskNeedsRebuild = true;
    }
    if (wallMaskNeedsRebuild) {
      this.wallRenderMask = buildWallRenderMask(map);
      this.wallBaseDirty = true;
    }

    const view = this.camera.getViewOrigin();
    const stableView = this.camera.getStableViewOrigin();
    const viewLeft = this.snapCoord(view.left, worldSnap, activeScale);
    const viewTop = this.snapCoord(view.top, worldSnap, activeScale);
    const isSteam = this.bundle.sourceMode === 'steam';

    const floorCanvas = this.floorBuffer.getCanvas();
    const floorScale = floorCanvas ? this.floorBuffer.getPixelScale() : 1;
    const logicalFloorW = floorCanvas ? Math.floor(floorCanvas.width / floorScale) : 0;
    const logicalFloorH = floorCanvas ? Math.floor(floorCanvas.height / floorScale) : 0;
    const floorCoversViewport =
      floorCanvas !== null &&
      viewLeft >= 0 &&
      viewTop >= 0 &&
      Math.ceil(viewLeft + w) + 1 <= logicalFloorW &&
      Math.ceil(viewTop + h) + 1 <= logicalFloorH;

    // Continuous solid biome wall-top roof background clear (skipped when opaque FloorBuffer covers 100% of viewport)
    if (!floorCoversViewport) {
      fillBiomeRoofRect(ctx, state.biome, viewLeft, viewTop, w + 2, h + 2, -1, -1, isSteam);
    }

    // Teleport-safe interpolated player coords (handles portal_transition pull smoothly too)
    const playerPos = this.getInterpolatedPlayerPos(state, alpha);
    const playerX = this.snapCoord(playerPos.x, worldSnap, activeScale);
    const playerY = this.snapCoord(playerPos.y, worldSnap, activeScale);

    // Render-rate player aim angle (tracks pointer/gamepad at full monitor refresh instead of stepping at 30 Hz)
    let liveAimAngle: number | undefined;
    if (state.player.alive && state.phase === 'playing' && !isClassic30) {
      if (cursorScreen && inputMode === 'kbm') {
        const aimWx = stableView.left + cursorScreen.x;
        const aimWy = stableView.top + cursorScreen.y;
        const adx = aimWx - playerPos.x;
        const ady = aimWy - playerPos.y;
        if (adx * adx + ady * ady > 0.25) {
          liveAimAngle = Math.atan2(ady, adx);
        }
      } else if (this.hasPresentationAim) {
        const adx = this.presentationAimWorldX - playerPos.x;
        const ady = this.presentationAimWorldY - playerPos.y;
        if (adx * adx + ady * ady > 0.25) {
          liveAimAngle = Math.atan2(ady, adx);
        }
      }
    }

    // ------------------------------------------------------------------------
    // LAYER 1: Persistent 1x Native FloorBuffer (exact integer backing-pixel offset -> zero seams)
    // ------------------------------------------------------------------------
    if (floorCanvas) {
      const srcX = Math.max(0, Math.floor(viewLeft));
      const srcY = Math.max(0, Math.floor(viewTop));
      const srcRight = Math.min(logicalFloorW, Math.ceil(viewLeft + w) + 1);
      const srcBot = Math.min(logicalFloorH, Math.ceil(viewTop + h) + 1);
      const srcW = srcRight - srcX;
      const srcH = srcBot - srcY;
      if (srcW > 0 && srcH > 0) {
        const dstX = this.snapCoord(srcX - viewLeft, worldSnap, activeScale);
        const dstY = this.snapCoord(srcY - viewTop, worldSnap, activeScale);
        ctx.drawImage(
          floorCanvas,
          srcX * floorScale,
          srcY * floorScale,
          srcW * floorScale,
          srcH * floorScale,
          dstX,
          dstY,
          srcW,
          srcH,
        );
      }
    }

    // World-space transform for layers 2-5
    ctx.save();
    ctx.translate(-viewLeft, -viewTop);

    // ------------------------------------------------------------------------
    // LAYER 2: 7-3 Throne Carpet & Y.V.'s Crib/Mansion Rug + Settled Live Corpses (clipped BEFORE walls!) + Wall Base AO & Outer Outlines
    // ------------------------------------------------------------------------
    this.renderThroneHallCarpet(ctx, state, true);
    this.renderVenuzCarpet(ctx, state, true);
    for (let i = 0; i < state.corpses.length; i++) {
      const corpse = state.corpses[i]!;
      if (!corpse.baked) continue;
      if (this.isOutsideView(corpse.x, corpse.y, Math.max(32, corpse.size * 2), viewLeft, viewTop, w, h)) continue;
      this.renderCorpse(ctx, map, corpse, worldSnap, alpha, activeScale);
    }
    const wallRange = this.renderWallBases(ctx, map, viewLeft, viewTop, w, h, pal, areaDef);
    const tEntStart = perfNow ? perfNow() : 0;
    if (phaseTimings && perfNow) {
      phaseTimings.flrMs = tEntStart - tFlrStart;
    }

    // ------------------------------------------------------------------------
    // LAYER 3: Floor Hazards (Revive Areas, Trap Scorch), Throne Telegraph, Snares, Shadows, Pickups, Portal
    // ------------------------------------------------------------------------
    this.renderScorchEmbers(ctx, state, viewLeft, viewTop, w, h);
    this.renderFloorHazards(ctx, state, viewLeft, viewTop, w, h, true);
    this.renderThroneBeamTelegraph(ctx, state, alpha);
    this.renderSnareTraps(ctx, state, viewLeft, viewTop, w, h, worldSnap, alpha);
    this.renderPortalStrikeAim(ctx, state, worldSnap);
    this.renderGroundShadows(ctx, state, playerX, playerY, alpha, worldSnap, activeScale);
    this.renderFootDust(ctx, viewLeft, viewTop, w, h);
    this.renderPickups(ctx, state, state.pickups, state.tick, worldSnap, alpha, activeScale);
    if (state.portal.active) {
      this.renderPortal(ctx, state, true);
    } else if (this.arrivalPortalTicks > 0) {
      this.renderArrivalPortal(ctx, state);
    }

    // ------------------------------------------------------------------------
    // LAYER 4: True 2.5D Y-Sorted Entities & Interleaved Wall Overhang Caps (row ty * ts)
    // ------------------------------------------------------------------------
    const drawList: DrawableEntity[] = [];

    for (let i = 0; i < state.props.length; i++) {
      const prop = state.props[i]!;
      if (isFloorFlatProp(prop)) continue; // Rendered flat on floor in Layer 2/3
      if (this.isOutsideView(prop.x, prop.y, propCullMargin(prop), viewLeft, viewTop, w, h)) continue;
      drawList.push({
        sortY: propDepthSortY(prop),
        draw: () => this.renderProp(ctx, prop, state.tick, true, map),
      });
    }

    for (let i = 0; i < state.corpses.length; i++) {
      const corpse = state.corpses[i]!;
      if (corpse.baked) continue;
      const cPos = lerpPosSafe(corpse.prevX ?? corpse.x, corpse.prevY ?? corpse.y, corpse.x, corpse.y, alpha, 56);
      if (this.isOutsideView(cPos.x, cPos.y, Math.max(32, corpse.size * 2), viewLeft, viewTop, w, h)) continue;
      drawList.push({
        sortY: cPos.y - 2,
        draw: () => this.renderCorpse(ctx, map, corpse, worldSnap, alpha, activeScale),
      });
    }

    for (let i = 0; i < state.casings.length; i++) {
      const casing = state.casings[i]!;
      if (casing.baked) continue;
      const pose = this.getInterpolatedCasingPose(state, casing, alpha);
      if (this.isOutsideView(pose.x, pose.y, 16, viewLeft, viewTop, w, h)) continue;
      const cx = this.snapCoord(pose.x, worldSnap, activeScale);
      const cy = this.snapCoord(pose.y, worldSnap, activeScale);
      const cz = pose.z;
      const cAngle = pose.angle;
      drawList.push({
        sortY: pose.y - 1,
        draw: () => this.renderCasing(ctx, casing, worldSnap, cx, cy, cz, cAngle),
      });
    }

    // Player
    drawList.push({
      sortY: playerY,
      draw: () => this.renderPlayer(ctx, state, playerX, playerY, worldSnap, alpha, liveAimAngle, activeScale),
    });

    // Enemies & Bosses
    for (let i = 0; i < state.enemies.length; i++) {
      const enemy = state.enemies[i]!;
      // Keep Lil' Hunter strictly off-screen while awaiting delayed drop-in so he never hovers frozen over roof tiles
      if (enemy.bossId === 'lil_hunter' && enemy.aiState === 'await_drop') continue;
      const ePos = lerpPosSafe(enemy.prevX, enemy.prevY, enemy.x, enemy.y, alpha, 56);
      const ex = this.snapCoord(ePos.x, worldSnap, activeScale);
      const ey = this.snapCoord(ePos.y, worldSnap, activeScale);
      if (this.isOutsideView(ex, ey, enemy.isBoss ? 140 : 36, viewLeft, viewTop, w, h)) continue;
      drawList.push({
        sortY: ey,
        draw: () => this.renderEnemy(ctx, enemy, ex, ey, state.tick, worldSnap, map, alpha),
      });
    }

    // Interleave ONLY true south-wall overhang caps (tiles with walkable floor directly north)
    // at world Y = ty * ts - SOUTH_WALL_OCCLUSION_FOOT_OFFSET (wallTopY > entityFootY).
    // Pure east/west vertical walls, north walls, and interior wall masses already drew in Layer 2
    // so hugging an east or west wall NEVER slices a vertical strip off entities or held weapons!
    const ts = map.tileSize || TILE_SIZE;
    const wMask = this.wallRenderMask;
    for (let ty = wallRange.minTy; ty <= wallRange.maxTy; ty++) {
      const rowOffset = ty * map.width;
      let hasSouthCapWall = false;
      for (let tx = wallRange.minTx; tx <= wallRange.maxTx; tx++) {
        const idx = rowOffset + tx;
        const wallKind = wMask ? wMask[idx]! : !isWalkable(map.tiles[idx]!) && hasNearbyFloor(map, tx, ty) ? 1 : 0;
        if (wallKind > 0 && isSouthOccludingWallTile(map, tx, ty)) {
          hasSouthCapWall = true;
          break;
        }
      }
      if (!hasSouthCapWall) continue;
      const rowY = ty;
      drawList.push({
        sortY: rowY * ts - SOUTH_WALL_OCCLUSION_FOOT_OFFSET,
        draw: () =>
          this.renderWallRow(
            ctx,
            map,
            rowY,
            wallRange.minTx,
            wallRange.maxTx,
            wallRange.wallTopSpr,
            wallRange.wallBotSpr,
            pal,
            'south-cap',
          ),
      });
    }

    drawList.sort((a, b) => a.sortY - b.sortY);
    for (let i = 0; i < drawList.length; i++) {
      drawList[i]!.draw();
    }

    // ------------------------------------------------------------------------
    // LAYER 5: Cohesive Throne Mega-Beam, Projectiles + Trails, Smoke, Muzzles, Shockwaves, Particles, Text
    // ------------------------------------------------------------------------
    this.renderThroneMegaBeamColumn(ctx, state, worldSnap, alpha);

    const sampledProjectiles: Array<{ id: number; x: number; y: number }> = [];
    for (let i = 0; i < state.projectiles.length; i++) {
      const proj = state.projectiles[i]!;
      // Throne Mega-Beam segments are rendered together as ONE cohesive multi-layer column above
      if (proj.sprite === 'sprNothingBeam') continue;
      const pPos =
        proj.kind === 'melee_slash'
          ? { x: proj.x, y: proj.y }
          : lerpPosSafe(proj.prevX, proj.prevY, proj.x, proj.y, alpha, 110);
      const px = this.snapCoord(pPos.x, worldSnap, activeScale);
      const py = this.snapCoord(pPos.y, worldSnap, activeScale);
      if (proj.kind !== 'melee_slash' && sampledProjectiles.length < 8) {
        sampledProjectiles.push({ id: proj.id, x: px, y: py });
      }
      const isUnifiedBeam =
        (proj.kind === 'laser' || proj.kind === 'enemy_laser') &&
        proj.beamOriginX !== undefined &&
        proj.beamOriginY !== undefined;
      if (isUnifiedBeam) {
        const minBx = Math.min(proj.beamOriginX!, px);
        const maxBx = Math.max(proj.beamOriginX!, px);
        const minBy = Math.min(proj.beamOriginY!, py);
        const maxBy = Math.max(proj.beamOriginY!, py);
        if (
          maxBx + 16 < viewLeft ||
          minBx - 16 > viewLeft + w ||
          maxBy + 16 < viewTop ||
          minBy - 16 > viewTop + h
        ) {
          continue;
        }
      } else if (this.isOutsideView(px, py, 64, viewLeft, viewTop, w, h)) {
        continue;
      }
      this.renderProjectile(ctx, state, proj, px, py, state.tick, worldSnap, alpha);
    }

    this.renderSmokePuffs(ctx);
    this.renderMuzzleFlashes(ctx);
    this.renderShockwaves(ctx);
    this.renderImpactStars(ctx);
    this.renderParticles(ctx, state, worldSnap, alpha, activeScale);
    if (!suppressWorldOverlays) {
      const crossWorldX = cursorScreen ? viewLeft + cursorScreen.x : playerX + Math.cos(liveAimAngle ?? state.player.aimAngle) * 32;
      const crossWorldY = cursorScreen ? viewTop + cursorScreen.y : playerY + Math.sin(liveAimAngle ?? state.player.aimAngle) * 32;
      this.renderFloatingTexts(ctx, state, viewLeft, viewTop, w, h, crossWorldX, crossWorldY);

      // Nearby weapon & interactable prop prompts in world space (adaptive KBM/gamepad/touch, viewport-clamped)
      this.renderNearbyWeaponPrompt(ctx, state, playerX, playerY, inputMode, viewLeft, viewTop, w, h, gamepadFamily);
      this.renderNearbyPropPrompt(ctx, state, playerX, playerY, inputMode, viewLeft, viewTop, w, h, gamepadFamily);
    }

    ctx.restore();
    const tLgtStart = perfNow ? perfNow() : 0;
    if (phaseTimings && perfNow) {
      phaseTimings.entMs = tLgtStart - tEntStart;
    }

    // ------------------------------------------------------------------------
    // LAYER 6: Darkness & Dynamic Glow Lighting Pass + Biome Ambient + Screen FX
    // ------------------------------------------------------------------------
    this.extraLightScratch.length = 0;
    for (let i = 0; i < this.flashLights.length; i++) {
      const fl = this.flashLights[i]!;
      const frac = Math.max(0, Math.min(1, fl.life / Math.max(0.1, fl.maxLife)));
      const easeOut = 1 - (1 - frac) * (1 - frac);
      this.extraLightScratch.push({
        x: fl.x,
        y: fl.y,
        radius: Math.round(Math.min(62, fl.radius * (0.55 + 0.45 * frac))),
        innerRadius: Math.round(Math.min(36, fl.radius * 0.55 * (0.55 + 0.45 * frac))),
        intensity: 1,
        glowColor: fl.glowColor,
        glowCoreColor: frac > 0.45 ? fl.coreColor : undefined,
        glowRadius: Math.round(Math.min(34, Math.max(10, fl.radius * 0.48 * (0.62 + 0.38 * easeOut)))),
        glowAlpha: Math.min(0.24, (fl.radius >= 50 ? 0.24 : 0.19) * easeOut),
        priority: true,
      });
    }
    this.renderBiomeAmbientParticles(ctx, state.map, viewLeft, viewTop, w, h);
    this.renderBiomeAtmosphereGrade(ctx, state.biome, w, h, isSteam);
    this.lighting.render(
      ctx,
      state,
      this.camera,
      playerX,
      playerY,
      alpha,
      this.extraLightScratch,
      {
        left: viewLeft,
        top: viewTop,
      },
      isSteam,
    );
    this.renderScreenEffects(ctx, state, w, h);
    if (phaseTimings && perfNow) {
      phaseTimings.lgtMs = perfNow() - tLgtStart;
    }

    // ------------------------------------------------------------------------
    // LAYER 7: Crosshair (sprCrosshair for KBM/Gamepad, subtle translucent aim reticle for Touch)
    // ------------------------------------------------------------------------
    const crossScreenX = cursorScreen ? this.snapCoord(cursorScreen.x, worldSnap, activeScale) : 0;
    const crossScreenY = cursorScreen ? this.snapCoord(cursorScreen.y, worldSnap, activeScale) : 0;
    if (cursorScreen) {
      if (inputMode === 'touch') {
        this.renderTouchAimReticle(ctx, crossScreenX, crossScreenY, worldSnap);
      } else {
        this.renderCrosshair(ctx, crossScreenX, crossScreenY, settings.crosshairStyle, worldSnap);
      }
    }

    this.lastRenderSample = {
      tick: state.tick,
      alpha,
      renderScale: activeScale,
      smoothMotion,
      viewLeft,
      viewTop,
      cameraX: this.camera.x,
      cameraY: this.camera.y,
      playerX,
      playerY,
      playerAimAngle: liveAimAngle ?? state.player.aimAngle,
      crosshairX: crossScreenX,
      crosshairY: crossScreenY,
      projectiles: sampledProjectiles,
    };
  }

  private isOutsideView(
    x: number,
    y: number,
    margin: number,
    viewLeft: number,
    viewTop: number,
    w: number,
    h: number,
  ): boolean {
    return (
      x + margin < viewLeft ||
      x - margin > viewLeft + w ||
      y + margin < viewTop ||
      y - margin > viewTop + h
    );
  }

  private renderWallBases(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    map: WorldMap,
    viewLeft: number,
    viewTop: number,
    viewW: number,
    viewH: number,
    pal: { wallTop: string; wallBot: string; wallEdge: string; voidBg: string },
    areaDef?: { wallTopSprite: string; wallBotSprite: string; wallOutSprite: string },
  ): {
    minTx: number;
    maxTx: number;
    minTy: number;
    maxTy: number;
    wallTopSpr: string;
    wallBotSpr: string;
  } {
    const ts = map.tileSize || TILE_SIZE;
    const minTx = Math.max(0, Math.floor(viewLeft / ts) - 1);
    const maxTx = Math.min(map.width - 1, Math.ceil((viewLeft + viewW) / ts) + 1);
    const minTy = Math.max(0, Math.floor(viewTop / ts) - 1);
    const maxTy = Math.min(map.height - 1, Math.ceil((viewTop + viewH) / ts) + 2);

    const num = BIOME_SPRITE_NUMBER[map.biome] ?? 1;
    const wallTopSpr = areaDef?.wallTopSprite ?? `sprWall${num}Top`;
    const wallBotSpr = areaDef?.wallBotSprite ?? `sprWall${num}Bot`;
    const wallOutSpr = areaDef?.wallOutSprite ?? `sprWall${num}Out`;

    // Persistent 1x offscreen cache for static Layer 2 walls (rebuilt only on map change / wall break / bundle swap)
    const pad = this.wallBasePad;
    const targetW = map.width * ts + pad * 2;
    const targetH = map.height * ts + pad * 2;
    if (
      !this.wallBaseCanvas ||
      this.wallBaseCanvas.width !== targetW ||
      this.wallBaseCanvas.height !== targetH
    ) {
      this.wallBaseCanvas = createWallLayerCanvas(targetW, targetH);
      this.wallBaseCtx = this.wallBaseCanvas ? this.wallBaseCanvas.getContext('2d') : null;
      this.wallBaseDirty = true;
    }

    if (this.wallBaseCanvas && this.wallBaseCtx) {
      if (this.wallBaseDirty) {
        const wctx = this.wallBaseCtx;
        if (typeof wctx.setTransform === 'function') {
          wctx.setTransform(1, 0, 0, 1, 0, 0);
        }
        wctx.imageSmoothingEnabled = false;
        wctx.clearRect(0, 0, targetW, targetH);
        wctx.save();
        wctx.translate(pad, pad);
        this.renderWallBasesDirect(
          wctx,
          map,
          0,
          0,
          map.width - 1,
          map.height - 1,
          wallTopSpr,
          wallBotSpr,
          wallOutSpr,
          pal,
        );
        wctx.restore();
        this.wallBaseDirty = false;
      }

      const srcX = Math.max(0, Math.floor(viewLeft) - 1 + pad);
      const srcY = Math.max(0, Math.floor(viewTop) - 1 + pad);
      const srcRight = Math.min(targetW, Math.ceil(viewLeft + viewW) + 2 + pad);
      const srcBot = Math.min(targetH, Math.ceil(viewTop + viewH) + 2 + pad);
      const srcW = srcRight - srcX;
      const srcH = srcBot - srcY;
      if (srcW > 0 && srcH > 0) {
        ctx.drawImage(this.wallBaseCanvas, srcX, srcY, srcW, srcH, srcX - pad, srcY - pad, srcW, srcH);
      }
      return { minTx, maxTx, minTy, maxTy, wallTopSpr, wallBotSpr };
    }

    this.renderWallBasesDirect(ctx, map, minTx, minTy, maxTx, maxTy, wallTopSpr, wallBotSpr, wallOutSpr, pal);
    return { minTx, maxTx, minTy, maxTy, wallTopSpr, wallBotSpr };
  }

  private renderWallBasesDirect(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    map: WorldMap,
    minTx: number,
    minTy: number,
    maxTx: number,
    maxTy: number,
    wallTopSpr: string,
    wallBotSpr: string,
    wallOutSpr: string,
    pal: { wallTop: string; wallBot: string; wallEdge: string; voidBg: string },
  ): void {
    const ts = map.tileSize || TILE_SIZE;
    const wMask = this.wallRenderMask;

    // Pass 2a: Grounded 5px south drop shadow cast onto walkable floor below south wall faces
    const isSteamWalls = this.bundle.sourceMode === 'steam';
    if (isSteamWalls) {
      ctx.fillStyle = 'rgba(0, 0, 0, 0.28)';
      for (let ty = minTy; ty <= maxTy; ty++) {
        const row = ty * map.width;
        for (let tx = minTx; tx <= maxTx; tx++) {
          if ((map.wallMask[row + tx]! & 16) !== 0) {
            ctx.fillRect(tx * ts, (ty + 1) * ts, ts, 5);
          }
        }
      }
    } else {
      const wallShadow = BUILTIN_WALL_SHADOWS[map.biome] ?? {
        near: 'rgba(10, 6, 14, 0.40)',
        far: 'rgba(10, 6, 14, 0.20)',
      };
      for (let ty = minTy; ty <= maxTy; ty++) {
        const row = ty * map.width;
        const baseY = (ty + 1) * ts;
        for (let tx = minTx; tx <= maxTx; tx++) {
          if ((map.wallMask[row + tx]! & 16) !== 0) {
            ctx.fillStyle = wallShadow.near;
            ctx.fillRect(tx * ts, baseY, ts, 3);
            ctx.fillStyle = wallShadow.far;
            ctx.fillRect(tx * ts, baseY + 3, ts, 2);
          }
        }
      }
    }

    // Pass 2b: Organic jagged wall edges (`sprWall*Out`, e.g. 24x32, orig=(4,12)) on ALL exposed perimeter wall tiles.
    // Ignore compact 18x18 1-frame fallback contour placeholders so Built-In Art preserves clean roofs until raster PNGs ship.
    const outDef = this.sprites.getSprite(wallOutSpr);
    const hasOrganicWallOut =
      this.sprites.hasSprite(wallOutSpr) &&
      outDef !== undefined &&
      (outDef.width > ts + 2 || outDef.height > ts + 2 || outDef.originY >= 8);
    if (hasOrganicWallOut) {
      // Oversized sprWall*Out carries originY >= 8 (already baked with -8 roof overhang); offset -8 otherwise
      const outOffsetY = outDef.originY >= 8 ? 0 : -8;
      for (let ty = minTy; ty <= maxTy; ty++) {
        const row = ty * map.width;
        for (let tx = minTx; tx <= maxTx; tx++) {
          const idx = row + tx;
          if (wMask ? wMask[idx] !== 1 : isWalkable(map.tiles[idx]!) || !hasNearbyFloor(map, tx, ty)) {
            continue;
          }
          const variant = map.floorVariants[idx] ?? ((tx * 5 + ty * 11) & 7);
          this.sprites.draw(ctx, wallOutSpr, tx * ts, ty * ts + outOffsetY, { frame: variant, pixelSnap: true });
        }
      }
      // Repaint outer roof tiles (`wMask === 0`) bordering perimeter walls at `topY = ty * ts - 8` so outer edges are 100% seamless
      if (wMask) {
        const rMinTy = Math.max(0, minTy - 1);
        const rMaxTy = Math.min(map.height - 1, maxTy + 1);
        const rMinTx = Math.max(0, minTx - 1);
        const rMaxTx = Math.min(map.width - 1, maxTx + 1);
        const mw = map.width;
        const mh = map.height;
        for (let ty = rMinTy; ty <= rMaxTy; ty++) {
          const row = ty * mw;
          const topY = ty * ts - 8;
          for (let tx = rMinTx; tx <= rMaxTx; tx++) {
            const idx = row + tx;
            if (wMask[idx] !== 0 || isWalkable(map.tiles[idx]!)) continue;
            let nearPerim = false;
            for (let oy = -1; oy <= 1 && !nearPerim; oy++) {
              const ny = ty + oy;
              if (ny < 0 || ny >= mh) continue;
              const nRow = ny * mw;
              for (let ox = -1; ox <= 1; ox++) {
                const nx = tx + ox;
                if (nx >= 0 && nx < mw && wMask[nRow + nx] === 1) {
                  nearPerim = true;
                  break;
                }
              }
            }
            if (nearPerim) {
              fillBiomeRoofRect(
                ctx,
                map.biome,
                tx * ts,
                topY,
                ts,
                ts,
                tx * ts,
                topY,
                this.bundle.sourceMode === 'steam',
              );
            }
          }
        }
      }
    }

    // Pass 2c: Non-south-occluding walls (north wall faces/roofs, east/west vertical wall borders,
    // and interior wall islands) draw BEFORE entities so hugging vertical walls NEVER clips sprites!
    for (let ty = minTy; ty <= maxTy; ty++) {
      this.renderWallRow(ctx, map, ty, minTx, maxTx, wallTopSpr, wallBotSpr, pal, 'base');
    }
  }

  /**
   * Renders a single horizontal row of 2.5D walls (front faces + ONE roof cap at py - 8 per wall tile,
   * backed by the biome's exact solid roof color so transparent Steam edge pixels melt seamlessly
   * into the continuous outer roof mass with ZERO dark seams and ZERO black void holes).
   * - `pass === 'base'`: renders non-south-occluding tiles (north walls, east/west vertical walls,
   *   and interior wall islands) in Layer 2 BEFORE entities so vertical walls never slice sprites.
   * - `pass === 'south-cap'`: renders ONLY south wall overhang caps (walkable floor to their north)
   *   interleaved with Layer 4 entities at `sortY = ty * ts - SOUTH_WALL_OCCLUSION_FOOT_OFFSET`.
   */
  private renderWallRow(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    map: WorldMap,
    ty: number,
    minTx: number,
    maxTx: number,
    wallTopSpr: string,
    wallBotSpr: string,
    pal: { wallTop: string; wallBot: string; wallEdge: string; voidBg: string },
    pass: 'base' | 'south-cap',
  ): void {
    const ts = map.tileSize || TILE_SIZE;
    const overhang = 8;
    const row = ty * map.width;
    const py = ty * ts;
    const topY = py - overhang;
    const wMask = this.wallRenderMask;
    const isSteam = this.bundle.sourceMode === 'steam';
    const roofColor = getBiomeRoofColor(map.biome, isSteam);
    const matchesPass = (tx: number, rowY: number): boolean => {
      const isSouthCap = isSouthOccludingWallTile(map, tx, rowY);
      return pass === 'south-cap' ? isSouthCap : !isSouthCap;
    };

    // 1. 2.5D south front faces (sprWall*Bot) for south-facing tiles belonging to this pass
    for (let tx = minTx; tx <= maxTx; tx++) {
      const idx = row + tx;
      const mask = map.wallMask[idx]!;
      if ((mask & 16) === 0 || !matchesPass(tx, ty)) continue;
      const px = tx * ts;
      const variant = map.floorVariants[idx] ?? ((tx * 3 + ty * 7) & 3);
      const drew = this.sprites.draw(ctx, wallBotSpr, px, py, { frame: variant, pixelSnap: true });
      if (!drew) {
        ctx.fillStyle = pal.wallBot;
        ctx.fillRect(px, py, ts, ts);
        ctx.fillStyle = roofColor;
        ctx.fillRect(px + 1, py + 5, 6, 4);
        ctx.fillRect(px + 9, py + 10, 6, 4);
        ctx.fillStyle = '#0e0a12';
        ctx.fillRect(px, py + ts - 2, ts, 2);
      }
    }

    // 2. Single 2.5D wall roof cap (solid biome roof fill + sprWall*Top at py - 8) for both perimeter walls (1)
    //    AND enclosed interior wall islands (2) — ZERO dark seams, ZERO black holes!
    for (let tx = minTx; tx <= maxTx; tx++) {
      const idx = row + tx;
      const wallKind = wMask ? wMask[idx]! : !isWalkable(map.tiles[idx]!) && hasNearbyFloor(map, tx, ty) ? 1 : 0;
      if (wallKind === 0 || !matchesPass(tx, ty)) continue;

      const px = tx * ts;
      const mask = map.wallMask[idx]!;
      const variant = map.floorVariants[idx] ?? ((tx * 5 + ty * 11) & 7);

      // Paint exact solid biome roof color directly underneath sprWall*Top so transparent Steam/Built-In
      // edge pixels melt seamlessly into the continuous roof mass with ZERO seams!
      fillBiomeRoofRect(ctx, map.biome, px, topY, ts, ts, px, topY, isSteam);

      const drewTop = this.sprites.draw(ctx, wallTopSpr, px, topY, {
        frame: variant,
        pixelSnap: true,
      });

      // Built-In mode crisp beveled sunlit top-rim highlights & grounded south cliff undercut
      if (wallKind === 1 && (!isSteam || !drewTop)) {
        const northOpen = (mask & 1) === 0;
        const eastOpen = (mask & 2) === 0;
        const southOpen = (mask & 4) === 0 || (mask & 16) !== 0;
        const westOpen = (mask & 8) === 0;
        const notch = (tx * 7 + ty * 13) & 3;

        if (northOpen) {
          ctx.fillStyle = 'rgba(255, 250, 232, 0.28)';
          ctx.fillRect(px, topY, ts, 1);
          ctx.fillStyle = 'rgba(255, 250, 232, 0.14)';
          ctx.fillRect(px + 2 + notch * 2, topY + 1, 6, 1);
        }
        if (westOpen) {
          ctx.fillStyle = 'rgba(255, 250, 235, 0.22)';
          ctx.fillRect(px, topY, 1, ts);
        }
        if (eastOpen) {
          ctx.fillStyle = 'rgba(10, 6, 14, 0.34)';
          ctx.fillRect(px + ts - 1, topY, 1, ts);
        }
        if (southOpen && (mask & 16) !== 0) {
          ctx.fillStyle = 'rgba(255, 248, 224, 0.32)';
          ctx.fillRect(px, topY + ts - 2, ts, 1);
          ctx.fillStyle = 'rgba(10, 6, 14, 0.50)';
          ctx.fillRect(px, topY + ts - 1, ts, 1);
          ctx.fillStyle = roofColor;
          ctx.fillRect(px + 3 + notch * 3, topY + ts - 1, 2, 1);
        }
      }
    }

    // 3. Subtle biome roof decals (sprTopDecalCave/InvCave/City/Jungle/PizzaSewers/Scrapyard/Sewers)
    //    on intact 2x2 wall-top islands.
    //    - In 'base' pass: stamp 2x2 blocks whose top row (ty - 1) has NO south-cap tiles (all 4 tiles already drawn).
    //    - In 'south-cap' pass: stamp 2x2 blocks whose top row IS `ty` (odd south row = ty + 1, already drawn in 'base')
    //      whenever at least one upper tile is a south cap, preserving exact 2.5D layering with zero clipping!
    const topDecalSpr = resolveBiomeTopDecalSprite(map.biome);
    const decalOddTy = pass === 'base' ? ty : ty + 1;
    const canStampDecalRow =
      pass === 'base'
        ? (decalOddTy & 1) === 1 && decalOddTy > 0
        : (decalOddTy & 1) === 1 && decalOddTy < map.height;
    if (topDecalSpr && canStampDecalRow && this.sprites.hasSprite(topDecalSpr)) {
      const decalDef = this.sprites.getSprite(topDecalSpr)!;
      const mw = map.width;
      const startTx = Math.max(0, minTx & ~1);
      const endTx = Math.min(mw - 2, maxTx);
      const topRowY = decalOddTy - 1;
      const topRowOff = topRowY * mw;
      const botRowOff = decalOddTy * mw;
      for (let tx = startTx; tx <= endTx; tx += 2) {
        const i00 = topRowOff + tx;
        const i10 = topRowOff + tx + 1;
        const i01 = botRowOff + tx;
        const i11 = botRowOff + tx + 1;
        if (
          isWalkable(map.tiles[i00]!) ||
          isWalkable(map.tiles[i10]!) ||
          isWalkable(map.tiles[i01]!) ||
          isWalkable(map.tiles[i11]!)
        ) {
          continue;
        }
        const hasUpperSouthCap =
          isSouthOccludingWallTile(map, tx, topRowY) || isSouthOccludingWallTile(map, tx + 1, topRowY);
        if (pass === 'base' ? hasUpperSouthCap : !hasUpperSouthCap) {
          continue;
        }
        const hasWallIsland = wMask
          ? wMask[i00]! > 0 || wMask[i10]! > 0 || wMask[i01]! > 0 || wMask[i11]! > 0
          : true;
        if (!hasWallIsland) continue;

        let h = Math.imul((tx >> 1) + 19, 374761393) ^ Math.imul((decalOddTy >> 1) + 53, 668265263);
        h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
        if (h % 7 !== 0) continue;

        const cx = (tx + 1) * ts;
        const cy = decalOddTy * ts - overhang;
        const drawX = cx - decalDef.width * 0.5 + decalDef.originX;
        const drawY = cy - decalDef.height * 0.5 + decalDef.originY;
        const frame = (h >>> 4) % Math.max(1, decalDef.frames.length);
        this.sprites.draw(ctx, topDecalSpr, drawX, drawY, {
          frame,
          alpha: 0.82,
          pixelSnap: true,
        });
      }
    }
  }

  private getBiomeFootDustColor(biome: BiomeId): string {
    switch (biome) {
      case 'desert':
      case 'oasis':
        return '#d6b888';
      case 'sewers':
      case 'pizza_sewers':
        return '#78946e';
      case 'scrapyard':
        return '#b08b6a';
      case 'caves':
      case 'cursed_caves':
        return '#a38bc0';
      case 'frozen_city':
        return '#dceeff';
      case 'labs':
        return '#8aa0a6';
      case 'palace':
      case 'vault':
        return '#cbb886';
      case 'jungle':
        return '#869a60';
      case 'hq':
        return '#9eb4cc';
      case 'mansion':
      case 'crib':
        return '#d4bf8a';
      default:
        return '#bfa380';
    }
  }

  private renderFootDust(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    viewLeft: number,
    viewTop: number,
    w: number,
    h: number,
  ): void {
    if (this.footDust.length === 0) return;
    ctx.save();
    for (let i = 0; i < this.footDust.length; i++) {
      const d = this.footDust[i]!;
      if (this.isOutsideView(d.x, d.y, 4, viewLeft, viewTop, w, h)) continue;
      const t = Math.max(0, Math.min(1, d.life / d.maxLife));
      ctx.globalAlpha = t * 0.58;
      ctx.fillStyle = d.color;
      // Snapped to native 1x logical world grid so puffs anchor cleanly to floor texels with zero mixels
      const sz = d.size === 2 && t > 0.45 ? 2 : 1;
      ctx.fillRect(Math.round(d.x), Math.round(d.y), sz, 1);
      if (sz === 2) {
        ctx.fillRect(Math.round(d.x), Math.round(d.y) + 1, 1, 1);
      }
    }
    ctx.restore();
  }

  private renderGroundShadows(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
    playerX: number,
    playerY: number,
    alpha: number,
    pixelSnap: boolean = true,
    activeScale: number = 1,
  ): void {
    ctx.save();
    // Authentic Nuclear Throne crisp flat centered 1x-pixel oval contact shadows directly beneath entities
    ctx.fillStyle = 'rgba(0, 0, 0, 0.40)';
    const drawOvalAt = (cx: number, cy: number, rx: number, ry: number): void => {
      if (pixelSnap) {
        fillPixelOval(ctx, Math.round(cx), Math.round(cy), rx, ry);
      } else {
        ctx.save();
        ctx.translate(cx, cy);
        fillPixelOval(ctx, 0, 0, rx, ry);
        ctx.restore();
      }
    };

    // Player shadow: crisp grounded footprint with subtle dark boot-sole anchor (narrows slightly mid-roll)
    if (state.player.alive) {
      const shadowY = this.snapCoord(playerY + 5, pixelSnap, activeScale);
      const rolling = state.player.rolling;
      ctx.fillStyle = rolling ? 'rgba(0, 0, 0, 0.34)' : 'rgba(0, 0, 0, 0.44)';
      drawOvalAt(playerX, shadowY, rolling ? 5 : 6, rolling ? 2 : 3);
      if (!rolling) {
        ctx.fillStyle = 'rgba(0, 0, 0, 0.24)';
        drawOvalAt(playerX, shadowY, 4, 1);
      }
      ctx.fillStyle = 'rgba(0, 0, 0, 0.40)';
    }

    // Enemy & Boss centered contact shadows
    for (let i = 0; i < state.enemies.length; i++) {
      const e = state.enemies[i]!;
      if (e.bossId === 'nuclear_throne') continue;
      if (e.bossId === 'lil_hunter' && e.aiState === 'await_drop') continue;
      const ePos = lerpPosSafe(e.prevX, e.prevY, e.x, e.y, alpha, 56);
      const ex = this.snapCoord(ePos.x, pixelSnap, activeScale);
      const ey = this.snapCoord(ePos.y, pixelSnap, activeScale);
      const elev = e.elevated ? Math.max(0, e.elevZ ?? 14) : 0;
      const elevScale = Math.max(0.45, 1 - elev * 0.015);
      const rx = Math.max(4, Math.round(e.radius * 0.92 * elevScale));
      const ry = Math.max(2, Math.round(e.radius * 0.44 * elevScale));
      drawOvalAt(ex, ey + Math.min(9, Math.round(e.radius * 0.6)), rx, ry);

      if (e.bossId === 'lil_hunter' && e.elevated) {
        const isDiving = e.aiState === 'slam' || e.aiState === 'arrive_slam';
        const tx = isDiving && e.targetX ? this.snapCoord(e.targetX, pixelSnap, activeScale) : ex;
        const ty = isDiving && e.targetY ? this.snapCoord(e.targetY, pixelSnap, activeScale) : ey;
        ctx.save();
        if (isDiving) {
          // Crisp contracting 1x crimson landing reticle locked 100% to touchdown spot (0px drift!)
          const progress = Math.max(0, Math.min(1, 1 - elev / 64));
          const outerR = Math.max(9, Math.round(20 - progress * 10));
          const urgent = e.aiTimer <= 6;
          ctx.translate(tx, ty + 4);
          ctx.fillStyle = urgent && (state.tick & 1) === 0 ? '#ffe066' : 'rgba(255, 62, 72, 0.92)';
          drawPixelRing(ctx, 0, 0, outerR, 1, 0, 0);
          ctx.fillStyle = 'rgba(255, 160, 120, 0.85)';
          drawPixelRing(ctx, 0, 0, Math.max(4, outerR - 4), 1, 4, Math.floor(this.renderTimeSec * 14));
          // 1px crosshair impact ticks at center
          ctx.fillStyle = urgent ? '#ffffff' : '#ff4852';
          ctx.fillRect(-3, 0, 7, 1);
          ctx.fillRect(0, -3, 1, 7);
        } else {
          const ringPulse = Math.round(10 + Math.sin(this.renderTimeSec * 22) * 3);
          ctx.fillStyle = 'rgba(255, 72, 82, 0.85)';
          ctx.translate(tx, ty + 4);
          drawPixelRing(ctx, 0, 0, ringPulse, 1, 4, Math.floor(this.renderTimeSec * 12));
        }
        ctx.restore();
        ctx.fillStyle = 'rgba(0, 0, 0, 0.40)';
      }
    }

    // Prop centered contact shadows (tailored footprints for large Crib/HQ/Vault/Palace setpieces!)
    for (let i = 0; i < state.props.length; i++) {
      const p = state.props[i]!;
      if (isFloorFlatProp(p) || !p.sprite) continue;
      let rx = Math.max(5, Math.round(p.radius * 0.92));
      let ry = Math.max(2, Math.round(p.radius * 0.42));
      let oy = 4;
      switch (p.kind) {
        case 'venuz_tv':
          rx = 94;
          ry = 4;
          oy = 2;
          break;
        case 'venuz_couch':
          rx = 44;
          ry = 10;
          oy = 14;
          break;
        case 'yung_cuz':
          rx = 7;
          ry = 3;
          oy = 6;
          break;
        case 'giant_weapon_chest':
        case 'giant_ammo_chest':
          rx = 26;
          ry = 9;
          oy = 16;
          break;
        case 'venuz_car_exit':
          rx = 15;
          ry = 6;
          oy = 7;
          break;
        case 'captain_desk':
          rx = 56;
          ry = 12;
          oy = 16;
          break;
        case 'big_tv':
          rx = 48;
          ry = 4;
          oy = 44;
          break;
        case 'last_chair':
          rx = 9;
          ry = 4;
          oy = 6;
          break;
        case 'messenger':
          rx = 6;
          ry = 3;
          oy = 6;
          break;
        case 'throne_statue':
        case 'vault_statue':
          rx = 11;
          ry = 5;
          oy = 14;
          break;
        case 'proto_chest':
          rx = 10;
          ry = 4;
          oy = 6;
          break;
        case 'frog_egg':
          rx = 16;
          ry = 6;
          oy = 12;
          break;
        case 'chandelier':
          rx = 10;
          ry = 4;
          oy = 12;
          break;
        case 'small_generator':
        case 'office_table':
          rx = 13;
          ry = 5;
          oy = 7;
          break;
        case 'server':
        case 'terminal':
          rx = 9;
          ry = 4;
          oy = 6;
          break;
        default:
          break;
      }
      fillPixelOval(ctx, Math.round(p.x), Math.round(p.y + oy), rx, ry);
    }

    // Pickup centered contact shadows
    for (let i = 0; i < state.pickups.length; i++) {
      const pk = state.pickups[i]!;
      const pkPos = lerpPosSafe(pk.prevX ?? pk.x, pk.prevY ?? pk.y, pk.x, pk.y, alpha, 56);
      const rx = pk.kind === 'weapon' ? 5 : pk.kind === 'big_rad' ? 4 : 3;
      const ry = 2;
      fillPixelOval(ctx, Math.round(pkPos.x), Math.round(pkPos.y + 4), rx, ry);
    }

    // Airborne bouncing brass casing shadows
    for (let i = 0; i < state.casings.length; i++) {
      const c = state.casings[i]!;
      if (c.baked || c.z <= 0.35) continue;
      ctx.fillRect(Math.round(c.x - 1), Math.round(c.y + 1), 2, 1);
    }

    ctx.restore();
  }

  /**
   * Renders Plant Snare traps scaled accurately for Trapper (plant_a) with thorny perimeter rings
   * and animated vine tethers pulling toward every snared enemy!
   */
  private renderSnareTraps(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
    viewLeft: number,
    viewTop: number,
    w: number,
    h: number,
    pixelSnap: boolean,
    alpha: number,
  ): void {
    const tangleSpr =
      state.player.skin === 'b' && this.sprites.hasSprite('sprTangleB') ? 'sprTangleB' : 'sprTangle';
    const hasTangle = this.sprites.hasSprite(tangleSpr);

    for (let i = 0; i < state.props.length; i++) {
      const prop = state.props[i]!;
      if (prop.kind !== 'snare_trap') continue;
      const r = Math.max(16, Math.round(prop.radius));
      if (this.isOutsideView(prop.x, prop.y, r + 24, viewLeft, viewTop, w, h)) continue;

      const cx = Math.round(prop.x);
      const cy = Math.round(prop.y);
      const frame = Math.min(5, Math.floor((state.tick + prop.id) * 0.2) % 6);

      ctx.save();
      // Subtle grounded bramble floor shadow + crisp pixel-stepped thorny perimeter matching exact radius (including Trapper r=76!)
      ctx.fillStyle = 'rgba(18, 46, 22, 0.34)';
      drawPixelDisc(ctx, cx, cy, Math.max(8, r - 2));
      ctx.fillStyle = '#143318';
      drawPixelRing(ctx, cx, cy, r + 1, 1);
      ctx.fillStyle = '#4ee85e';
      drawPixelRing(ctx, cx, cy, r, 1, 5, Math.floor(state.tick * 0.25) & 7);

      // Thorny bramble spoke roots radiating from center across the snare radius
      const spokes = r >= 54 ? 8 : 5;
      for (let s = 0; s < spokes; s++) {
        const ang = (s / spokes) * Math.PI * 2 + (prop.id % 7) * 0.4;
        const ex = cx + Math.cos(ang) * (r - 2);
        const ey = cy + Math.sin(ang) * (r - 2);
        ctx.fillStyle = '#1b4720';
        drawPixelLine(ctx, cx, cy, ex, ey, 2);
        ctx.fillStyle = '#3dc74f';
        drawPixelLine(ctx, cx, cy, ex, ey, 1);
      }

      // Draw central sprTangle (and satellite integer-scale sprTangle clusters when Trapper widens radius!)
      if (hasTangle) {
        this.sprites.draw(ctx, tangleSpr, cx, cy, { frame, pixelSnap });
        if (r > 44) {
          const satCount = 5;
          const satDist = r * 0.54;
          for (let k = 0; k < satCount; k++) {
            const ang = (k / satCount) * Math.PI * 2 + 0.35;
            this.sprites.draw(
              ctx,
              tangleSpr,
              cx + Math.cos(ang) * satDist,
              cy + Math.sin(ang) * satDist,
              { frame: (frame + k) % 6, alpha: 0.85, pixelSnap },
            );
          }
        }
      }

      // Animated thorny vine tethers binding every snared enemy inside/near this trap
      const tetherRangeSq = (r + 22) * (r + 22);
      for (let j = 0; j < state.enemies.length; j++) {
        const e = state.enemies[j]!;
        if (e.friendly || e.hp <= 0 || e.snaredTicks <= 0) continue;
        const ePos = lerpPosSafe(e.prevX, e.prevY, e.x, e.y, alpha, 56);
        const dx = ePos.x - cx;
        const dy = ePos.y - cy;
        if (dx * dx + dy * dy > tetherRangeSq) continue;
        const dist = Math.hypot(dx, dy);
        if (dist < 2) continue;
        const perpX = -dy / dist;
        const perpY = dx / dist;
        const wave = Math.sin(this.renderTimeSec * 14 + e.id) * 4;
        const midX = (cx + ePos.x) * 0.5 + perpX * wave;
        const midY = (cy + ePos.y) * 0.5 + perpY * wave;
        ctx.fillStyle = '#143818';
        drawPixelLine(ctx, cx, cy, midX, midY, 3);
        drawPixelLine(ctx, midX, midY, ePos.x, ePos.y + 2, 3);
        ctx.fillStyle = '#5eff72';
        drawPixelLine(ctx, cx, cy, midX, midY, 1);
        drawPixelLine(ctx, midX, midY, ePos.x, ePos.y + 2, 1);
      }
      ctx.restore();
    }
  }

  /**
   * Renders Rogue's hold-to-drag Portal Strike targeting reticle (sprRogueStrike / pixel bombing strip).
   */
  private renderPortalStrikeAim(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
    pixelSnap: boolean,
  ): void {
    const aim = state.player.portalStrikeAim;
    if (!aim || !aim.active || !state.player.alive) return;

    const hasTB = state.player.mutations.includes('throne_butt');
    const superStrike = state.player.ultra === 'rogue_a';
    const strikeSpr =
      (hasTB || superStrike) && this.sprites.hasSprite('sprRogueStrikeTB')
        ? 'sprRogueStrikeTB'
        : 'sprRogueStrike';

    ctx.save();
    const blastCount = superStrike ? 6 : hasTB ? 5 : 4;
    const blastR = superStrike ? 38 : hasTB ? 32 : 26;
    const cosA = Math.cos(aim.angle);
    const sinA = Math.sin(aim.angle);
    const dashPhase = Math.floor(this.renderTimeSec * 16) & 7;

    // Crisp blue-cyan portal strike impact preview rings along the drag vector
    const ringR = Math.round(blastR * 0.72);
    for (let b = 0; b < blastCount; b++) {
      const bx = aim.x + cosA * (b * 24);
      const by = aim.y + sinA * (b * 24);
      ctx.fillStyle = 'rgba(42, 140, 255, 0.16)';
      drawPixelDisc(ctx, bx, by, Math.round(blastR * 0.65));
      ctx.fillStyle = b === 0 ? '#a8e6ff' : '#4fb4ff';
      drawPixelRing(ctx, bx, by, ringR, 1, 5, dashPhase + b);
    }

    // Centerline & Steam sprRogueStrike scaled 1:1 to exact Portal Strike blast span (zero overhang behind Rogue!)
    const midX = aim.x + cosA * ((blastCount - 1) * 12);
    const midY = aim.y + sinA * ((blastCount - 1) * 12);
    const strikeDef = this.sprites.getSprite(strikeSpr);
    const actualSpan = (blastCount - 1) * 24 + ringR * 2;
    const strikeScaleX = strikeDef && strikeDef.width > 0 ? Math.max(0.4, Math.min(1, actualSpan / strikeDef.width)) : 1;
    const strikeScaleY = strikeDef && strikeDef.height > 0 ? Math.max(0.5, Math.min(1, (ringR * 2) / strikeDef.height)) : 1;
    const drewStrike = this.sprites.draw(ctx, strikeSpr, midX, midY, {
      frame: Math.floor(state.tick * 0.35),
      rotation: aim.angle,
      scaleX: strikeScaleX,
      scaleY: strikeScaleY,
      alpha: 0.9,
      pixelSnap,
    });
    if (!drewStrike) {
      const endX = aim.x + cosA * ((blastCount - 1) * 24);
      const endY = aim.y + sinA * ((blastCount - 1) * 24);
      ctx.fillStyle = '#0c1c36';
      drawPixelLine(ctx, aim.x, aim.y, endX, endY, 3);
      ctx.fillStyle = '#70d4ff';
      drawPixelLine(ctx, aim.x, aim.y, endX, endY, 1);
      // Origin crosshair pin
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(Math.round(aim.x) - 3, Math.round(aim.y), 7, 1);
      ctx.fillRect(Math.round(aim.x), Math.round(aim.y) - 3, 1, 7);
    }
    ctx.restore();
  }

  private renderPickups(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
    pickups: readonly PickupEntity[],
    tick: number,
    pixelSnap: boolean,
    alpha: number = 1,
    activeScale: number = 1,
  ): void {
    for (let i = 0; i < pickups.length; i++) {
      const pk = pickups[i]!;
      const isCursedAmmo = pk.kind === 'cursed_ammo';
      const cursedAmmoExpiring = isCursedAmmo && pk.lifeTicks > 0 && pk.lifeTicks < 60;
      const cursedAmmoUrgent = isCursedAmmo && pk.lifeTicks > 0 && pk.lifeTicks < 25;
      const cursedBlinkOn = cursedAmmoExpiring
        ? Math.floor(pk.lifeTicks / (cursedAmmoUrgent ? 2 : 4)) % 2 === 0
        : false;

      // Standard pickups blink out cleanly when close to expiring; cursed_ammo stays visible with urgent warning flash!
      if (!isCursedAmmo && pk.lifeTicks > 0 && pk.lifeTicks < 60 && Math.floor(pk.lifeTicks / 4) % 2 === 0) {
        continue;
      }
      const rawPkPos = this.getInterpolatedPickupPos(state, pk, alpha);
      const bob = Math.sin((tick + (pixelSnap ? 0 : alpha) + pk.id * 7) * 0.22) * 1.4;
      const pkPos = { x: this.snapCoord(rawPkPos.x, pixelSnap, activeScale), y: rawPkPos.y };
      const py = this.snapCoord(pkPos.y + bob, pixelSnap, activeScale);
      let spr = 'sprRad';
      if (pk.kind === 'big_rad') spr = this.sprites.hasSprite('sprBigRad') ? 'sprBigRad' : 'sprRadBig';
      else if (pk.kind === 'ammo') spr = 'sprAmmo';
      else if (isCursedAmmo) spr = 'sprCursedAmmo';
      else if (pk.kind === 'hp') spr = 'sprHP';
      else if (pk.kind === 'portal_strike') {
        spr = this.sprites.hasSprite('sprRogueAmmo')
          ? 'sprRogueAmmo'
          : this.sprites.hasSprite('sprRogueAmmoHUD')
            ? 'sprRogueAmmoHUD'
            : 'sprAmmo';
      } else if (pk.kind === 'weapon' && pk.weaponId) {
        spr = resolveWeaponSpriteName(pk.weaponId, this.data);
      }

      // Pulsing purple aura & imminent-explosion blinking warning ring around cursed_ammo
      if (isCursedAmmo) {
        ctx.save();
        const pulseR = Math.round(6 + Math.sin(tick * 0.42 + pk.id) * 1.5);
        ctx.fillStyle = cursedBlinkOn ? 'rgba(255, 56, 104, 0.42)' : 'rgba(184, 56, 255, 0.28)';
        drawPixelDisc(ctx, pkPos.x, py, pulseR);
        ctx.fillStyle = cursedBlinkOn ? '#ff3868' : '#d878ff';
        drawPixelRing(ctx, pkPos.x, py, cursedAmmoExpiring ? pulseR + 2 : pulseR, 1, cursedAmmoExpiring ? 3 : 0, tick & 7);
        ctx.restore();
      }

      const drew = this.sprites.draw(ctx, spr, pkPos.x, py, {
        frame: Math.floor(isCursedAmmo ? tick * 0.35 + pk.id : pk.animFrame || tick * 0.2),
        flashWhite: cursedBlinkOn,
        pixelSnap,
      });

      if (!drew) {
        const x = Math.round(pkPos.x);
        const y = Math.round(py);
        ctx.fillStyle = '#120e16';
        ctx.fillRect(x - 4, y - 4, 8, 8);
        ctx.fillStyle = cursedBlinkOn
          ? '#ffffff'
          : isCursedAmmo
            ? '#b838ff'
            : pk.kind === 'hp'
              ? '#ff3b4a'
              : pk.kind === 'ammo'
                ? '#f5c742'
                : pk.kind === 'weapon'
                  ? '#c7d2e0'
                  : pk.kind === 'portal_strike'
                    ? '#52a8ff'
                    : '#59ff66';
        ctx.fillRect(x - 3, y - 3, 6, 6);
        if (isCursedAmmo) {
          ctx.fillStyle = '#ffa8ff';
          ctx.fillRect(x - 1, y - 1, 2, 2);
        }
      }

      // Crisp 1x arrival shimmer glint on carried-over items popping out of the arrival portal
      if ((pk.pickupGraceTicks ?? 0) > 0 && Math.floor(tick / 2) % 2 === 0) {
        ctx.save();
        const gx = Math.round(pkPos.x);
        const gy = Math.round(py);
        ctx.fillStyle = '#f2dcff';
        ctx.fillRect(gx - 2, gy - 6, 5, 1);
        ctx.fillRect(gx, gy - 8, 1, 5);
        ctx.restore();
      }

      // Drifting purple cursed smoke wisps rising from cursed weapons & cursed ammo pickups
      if (pk.cursed || isCursedAmmo) {
        ctx.save();
        for (let s = 0; s < 3; s++) {
          const phase = wrapMod(this.renderTimeSec * 1.55 + pk.id * 0.31 + s * 0.33, 1);
          const sx = Math.round(pkPos.x + Math.sin(phase * 5.2 + pk.id + s * 2.1) * (3 + phase * 2));
          const sy = Math.round(py - 2 - phase * 10);
          const r = phase < 0.6 ? 2 : 1;
          ctx.globalAlpha = (1 - phase) * 0.82;
          ctx.fillStyle = s === 0 ? '#e888ff' : s === 1 ? '#b838ff' : '#581a88';
          drawPixelDisc(ctx, sx, sy, r);
        }
        ctx.restore();
      }
    }
  }

  private renderPortal(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
    pixelSnap: boolean,
  ): void {
    const portal = state.portal;
    const px = Math.round(portal.x);
    const py = Math.round(portal.y);
    const target = portal.targetArea;

    // Distinct secret portal visual identity:
    // - '1-?' Oasis: Ocean Blue tint
    // - 'vault' Crown Vault: Emerald Green (sprProtoPortal)
    // - 'hq-1'..'hq-3' IDPD HQ: Police Blue (sprPopoPortal / sprIDPDPortalStart)
    // - '$$$' Y.V.'s Crib: Luxury Gold shimmer
    // - Default: Classic Wasteland Purple (sprPortal)
    const isVault = target === 'vault';
    const isOasis = target === '1-?';
    const isHq = target === 'hq-1' || target === 'hq-2' || target === 'hq-3';
    const isCrib = target === '$$$';

    const outerGlowCol = isVault
      ? 'rgba(60, 235, 118, 0.48)'
      : isCrib
        ? 'rgba(245, 200, 56, 0.52)'
        : isOasis
          ? 'rgba(46, 175, 255, 0.48)'
          : isHq
            ? 'rgba(65, 145, 255, 0.50)'
            : 'rgba(170, 75, 245, 0.48)';
    const coreGlowCol = isVault
      ? 'rgba(210, 255, 225, 0.62)'
      : isCrib
        ? 'rgba(255, 248, 196, 0.68)'
        : isOasis || isHq
          ? 'rgba(205, 242, 255, 0.62)'
          : 'rgba(245, 220, 255, 0.62)';
    const ringColA = isVault ? '#b8ffd0' : isCrib ? '#fff5a8' : isOasis || isHq ? '#bae8ff' : '#ebd0ff';
    const ringColB = isVault ? '#47f084' : isCrib ? '#f5c838' : isOasis ? '#38c8ff' : isHq ? '#4f9eff' : '#b86bff';
    const shardColA = isVault ? '#9effbc' : isCrib ? '#ffe878' : isOasis || isHq ? '#9ee2ff' : '#e8b5ff';
    const shardColB = isVault ? '#38d974' : isCrib ? '#e8a828' : isOasis ? '#30b8ff' : isHq ? '#4a88ff' : '#78d8ff';

    // Outer swirling crisp pixel-hard vortex aura discs (zero blurry radial gradients!)
    ctx.save();
    const ticksIn = portal.entered
      ? Math.max(portal.enterTicks || 0, state.portalTransitionTicks || 0)
      : 0;
    const closingTicks = 10;
    const collapseFrac =
      portal.entered && ticksIn > PORTAL_PULL_TICKS - closingTicks
        ? Math.max(0, Math.min(1, (ticksIn - (PORTAL_PULL_TICKS - closingTicks)) / closingTicks))
        : 0;
    const pullBoost = portal.entered ? 1 + Math.min(0.35, (ticksIn / Math.max(1, PORTAL_PULL_TICKS)) * 0.35) : 1;
    const baseOuterR = Math.max(16, Math.min(24, portal.radius + Math.sin(state.tick * 0.3) * 2)) * pullBoost;
    const outerR = Math.max(3, Math.round(baseOuterR * (1 - collapseFrac * 0.78)));
    ctx.fillStyle = outerGlowCol;
    ctx.globalAlpha = 0.45 + (portal.entered ? 0.12 : 0);
    fillPixelDisc(ctx, px, py, outerR);
    ctx.fillStyle = coreGlowCol;
    ctx.globalAlpha = 0.55 + (portal.entered ? 0.18 : 0);
    fillPixelDisc(ctx, px, py, Math.max(3, Math.round(outerR * (0.45 + collapseFrac * 0.2))));
    ctx.globalAlpha = 1;

    // Crisp pixel-stepped animated suction rings (zero smooth anti-aliased ctx.arc!)
    const ringCount = portal.entered ? 4 : 3;
    const ringSpeed = portal.entered ? 2.25 : 1.45;
    for (let r = 0; r < ringCount; r++) {
      const phase = (this.renderTimeSec * ringSpeed + r / ringCount) % 1;
      const ringR = Math.max(3, Math.round(outerR * (portal.entered ? 1.85 : 1.4) * (1 - phase)));
      ctx.globalAlpha = Math.min(0.75, 0.58 * phase);
      ctx.fillStyle = r === 0 ? ringColA : ringColB;
      drawPixelRing(ctx, px, py, ringR, 1, 4, (state.tick + r * 3) & 7);
    }

    // Deterministic zero-GC spiraling suction debris & energy shards
    const t = this.renderTimeSec;
    const shardCount = portal.entered ? 18 : 12;
    const shardSpeedMult = portal.entered ? 1.55 : 1;
    for (let d = 0; d < shardCount; d++) {
      const prog = (t * (0.95 + (d % 3) * 0.25) * shardSpeedMult + d * 0.17) % 1;
      const dist = (1 - prog * prog) * (outerR * (portal.entered ? 3.1 : 2.3));
      const ang = d * 1.618 * Math.PI + prog * (portal.entered ? 6.2 : 4.4);
      const dx = Math.round(px + Math.cos(ang) * dist);
      const dy = Math.round(py + Math.sin(ang) * dist);
      const sz = d % 3 === 0 ? 2 : 1;
      ctx.fillStyle = d % 2 === 0 ? shardColA : d % 3 === 0 ? shardColB : '#4a3d47';
      ctx.globalAlpha = Math.min(1, prog * 1.6) * (1 - prog * 0.3);
      ctx.fillRect(dx, dy, sz, sz);
    }
    ctx.restore();

    const frame = Math.floor(state.tick * 0.35);
    let portalSpr = 'sprPortal';
    let tintColor: string | undefined;
    if (isVault) {
      if (this.sprites.hasSprite('sprProtoPortal')) {
        portalSpr = 'sprProtoPortal';
      } else {
        tintColor = '#48f085';
      }
    } else if (isHq) {
      if (this.sprites.hasSprite('sprPopoPortal')) {
        portalSpr = 'sprPopoPortal';
      } else if (this.sprites.hasSprite('sprIDPDPortalStart')) {
        portalSpr = 'sprIDPDPortalStart';
      } else {
        tintColor = '#52a8ff';
      }
    } else if (isCrib) {
      tintColor = '#ffe047';
    } else if (isOasis) {
      // Oasis portal uses blue-tinted portal vortex
      if (this.sprites.hasSprite('sprPopoPortal')) {
        portalSpr = 'sprPopoPortal';
      } else {
        tintColor = '#45c8ff';
      }
    }

    const drew = this.sprites.draw(ctx, portalSpr, px, py, {
      frame,
      rotation: state.tick * (portal.entered ? 0.16 : 0.08),
      scaleX: collapseFrac > 0 ? Math.max(0.2, 1 - collapseFrac * 0.8) : 1,
      scaleY: collapseFrac > 0 ? Math.max(0.2, 1 - collapseFrac * 0.8) : 1,
      tintColor,
      pixelSnap,
    });
    if (!drew) {
      const darkCore = isVault ? '#145e32' : isOasis ? '#12548a' : isHq ? '#16358c' : '#5a1e8c';
      const midCore = isVault ? '#48f085' : isOasis ? '#3ec4ff' : isHq ? '#4f9eff' : '#c46bff';
      const coreScale = Math.max(0.25, 1 - collapseFrac * 0.75);
      ctx.fillStyle = darkCore;
      drawPixelDisc(ctx, px, py, Math.max(3, Math.round(13 * coreScale)));
      ctx.fillStyle = midCore;
      drawPixelDisc(ctx, px, py, Math.max(2, Math.round(8 * coreScale)));
      ctx.fillStyle = '#ffffff';
      drawPixelDisc(ctx, px, py, Math.max(1, Math.round(4 * coreScale)));
    }
  }

  /**
   * Brief 1x closing arrival-portal ring rendered under spawn as the player and any
   * carried-over items materialize into the new area (purely cosmetic, zero control delay).
   */
  private renderArrivalPortal(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
  ): void {
    const frac = Math.max(0, Math.min(1, this.arrivalPortalTicks / Math.max(1, this.arrivalPortalMaxTicks)));
    if (frac <= 0) return;
    const ax = Math.round(this.arrivalPortalX);
    const ay = Math.round(this.arrivalPortalY);
    const outerR = Math.max(2, Math.round(22 * frac));

    ctx.save();
    ctx.fillStyle = this.arrivalPortalColorB;
    ctx.globalAlpha = 0.28 * frac;
    fillPixelDisc(ctx, ax, ay, outerR);
    ctx.fillStyle = this.arrivalPortalColorA;
    ctx.globalAlpha = 0.65 * frac;
    drawPixelRing(ctx, ax, ay, outerR, 1, 3, state.tick & 7);
    if (outerR > 7) {
      ctx.fillStyle = '#ffffff';
      ctx.globalAlpha = 0.55 * frac;
      drawPixelRing(ctx, ax, ay, Math.max(3, Math.round(outerR * 0.55)), 1, 0, 0);
    }
    const burst = 1 - frac;
    for (let d = 0; d < 8; d++) {
      const ang = d * (Math.PI / 4) + burst * 1.4;
      const dist = 5 + burst * 26;
      const sx = Math.round(ax + Math.cos(ang) * dist);
      const sy = Math.round(ay + Math.sin(ang) * dist);
      ctx.fillStyle = d % 2 === 0 ? this.arrivalPortalColorA : this.arrivalPortalColorB;
      ctx.globalAlpha = frac * 0.85;
      ctx.fillRect(sx, sy, 2, 2);
    }
    ctx.restore();
  }

  private renderProp(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    prop: PropEntity,
    tick: number,
    pixelSnap: boolean,
    map?: WorldMap,
  ): void {
    let sprName = prop.opened && prop.openSprite ? prop.openSprite : prop.sprite;
    // Skip invisible prompt-only anchor props cleanly (e.g. open IDPD Van boardAnchor with sprite: '')
    if (!sprName) return;
    // Use regal Built-In Palace/Vault columns when sprPalacePillar exists (Steam pack keeps authentic sprPillar)
    if (
      (map?.biome === 'palace' || map?.biome === 'vault') &&
      sprName === 'sprPillar' &&
      this.sprites.hasSprite('sprPalacePillar')
    ) {
      sprName = 'sprPalacePillar';
    }
    // Render authentic Cursed Chest sprite when prop.cursed is true
    if (prop.cursed) {
      if (prop.opened) {
        if (prop.kind === 'big_weapon_chest' && this.sprites.hasSprite('sprCursedChestBigOpen')) {
          sprName = 'sprCursedChestBigOpen';
        } else if (this.sprites.hasSprite('sprCursedChestOpen')) {
          sprName = 'sprCursedChestOpen';
        }
      } else {
        if (prop.kind === 'big_weapon_chest' && this.sprites.hasSprite('sprCursedChestBig')) {
          sprName = 'sprCursedChestBig';
        } else if (this.sprites.hasSprite('sprCursedChest')) {
          sprName = 'sprCursedChest';
        }
      }
    }
    // Use dedicated Steam / Built-In hurt, charge & dead sprites when present on generators, statues & setpieces
    // (Guard Vault Crown Pedestal so shooting sprCrownPedIdle never flashes sprProtoStatueHurt!)
    if (prop.kind === 'throne_generator' && prop.hurtFlashTicks > 0 && this.sprites.hasSprite('sprBigGeneratorHurt')) {
      sprName = 'sprBigGeneratorHurt';
    } else if (prop.kind === 'proto_statue' && prop.sprite !== 'sprCrownPedIdle') {
      if (prop.hurtFlashTicks > 0 && this.sprites.hasSprite('sprProtoStatueHurt')) {
        sprName = 'sprProtoStatueHurt';
      } else if ((prop.radsStored ?? 0) > 0 && this.sprites.hasSprite('sprProtoStatueCharge')) {
        sprName = 'sprProtoStatueCharge';
      }
    } else if (prop.hp <= 0 && !prop.opened) {
      const deadCand =
        prop.kind === 'captain_desk'
          ? 'sprDeskDead'
          : prop.kind === 'big_tv'
            ? 'sprBigTVDead'
            : `${sprName.replace(/Idle$/, '')}Dead`;
      if (this.sprites.hasSprite(deadCand)) {
        sprName = deadCand;
      }
    } else if (prop.hurtFlashTicks > 0 && !prop.opened) {
      const hurtCand = `${sprName.replace(/Idle$/, '')}Hurt`;
      if (this.sprites.hasSprite(hurtCand)) {
        sprName = hurtCand;
      }
    }
    if (!this.sprites.hasSprite(sprName) && sprName === 'sprPalacePillar' && this.sprites.hasSprite('sprPillar')) {
      sprName = 'sprPillar';
    }
    const sprDef = this.sprites.getSprite(sprName);

    // Honor prop.flipX (and default East 7-3 Throne Generators to face inward toward the Throne)
    const flipX =
      prop.flipX !== undefined
        ? prop.flipX
        : prop.kind === 'throne_generator' && map !== undefined
          ? prop.x > (map.width * (map.tileSize || TILE_SIZE)) * 0.5
          : false;

    // NT sprBigGenerator is 96x96 with origin (32, 32) at top-left of its 32x32 base (not center 48, 48).
    // When flipped horizontally, base spans [-32, 0] instead of [0, +32], so mirror X offset to +16!
    const genAlignOffset =
      sprDef &&
      sprName.startsWith('sprBigGenerator') &&
      sprDef.width >= 64 &&
      sprDef.originX === 32 &&
      sprDef.originY === 32
        ? -16
        : 0;
    const genAlignX = flipX ? -genAlignOffset : genAlignOffset;
    const genAlignY = genAlignOffset;

    // Chest & canister frame cadence fix (P0):
    // Steam 7-frame chests use f0=idle, f1=100% PURE WHITE hurt flash, f2..f6=periodic diagonal glint.
    // Hold idle on f0, play brief glint f2..f6 once every ~5s, reserve f1 STRICTLY for hurtFlashTicks > 0!
    const isGlintChest =
      !prop.opened &&
      sprDef !== undefined &&
      sprDef.frames.length >= 7 &&
      sprName !== 'sprProtoChest' &&
      sprName !== 'sprRadChestMaggot' &&
      (prop.kind === 'weapon_chest' ||
        prop.kind === 'big_weapon_chest' ||
        prop.kind === 'giant_weapon_chest' ||
        prop.kind === 'giant_ammo_chest' ||
        prop.kind === 'ammo_chest' ||
        prop.kind === 'health_chest' ||
        prop.kind === 'pizza_chest' ||
        prop.kind === 'rad_canister' ||
        prop.kind === 'idpd_canister' ||
        sprName.includes('Chest'));

    let propFrame = 0;
    let useSyntheticFlash = prop.hurtFlashTicks >= 2;
    if (isGlintChest) {
      if (prop.hurtFlashTicks > 0) {
        propFrame = 1; // Authentic pure-white flash frame
        useSyntheticFlash = !this.sprites.hasSprite(sprName);
      } else {
        const glintCycle = (tick + prop.id * 41) % 156; // 5.2s period at 30 Hz
        if (glintCycle < 10) {
          const maxGlintFrames = Math.max(1, sprDef.frames.length - 2);
          propFrame = 2 + Math.min(maxGlintFrames - 1, Math.floor(glintCycle / 2));
        } else {
          propFrame = 0;
        }
        useSyntheticFlash = false;
      }
    } else if (sprDef && sprDef.frames.length > 1) {
      if (sprName.endsWith('Hurt')) {
        propFrame = prop.hurtFlashTicks >= 3 ? 0 : 1;
        useSyntheticFlash = !this.sprites.hasSprite(sprName);
      } else {
        propFrame = Math.floor(tick * 0.15);
      }
    }

    const joltX = prop.hurtFlashTicks > 0 ? ((prop.hurtFlashTicks & 1) === 0 ? 1 : -1) : 0;
    const drew = this.sprites.draw(ctx, sprName, prop.x + joltX + genAlignX, prop.y + genAlignY, {
      frame: propFrame,
      flipX,
      flashWhite: useSyntheticFlash,
      scaleX: 1,
      scaleY: 1,
      pixelSnap,
    });

    // Live holographic CRT scanline sweep overlay on HQ-3 Big TV monitor when powered on
    if (drew && prop.kind === 'big_tv' && sprName === 'sprBigTVOn' && this.sprites.hasSprite('sprBigTVLines')) {
      this.sprites.draw(ctx, 'sprBigTVLines', prop.x + joltX, prop.y, {
        frame: 0,
        alpha: 0.42 + 0.14 * Math.sin(tick * 0.25),
        pixelSnap,
      });
    }

    if (!drew) {
      const x = Math.round(prop.x);
      const y = Math.round(prop.y);
      const r = Math.max(5, Math.round(prop.radius));
      ctx.fillStyle = '#141018';
      ctx.fillRect(x - r, y - r, r * 2, r * 2);
      ctx.fillStyle =
        prop.hurtFlashTicks > 0
          ? '#ffffff'
          : prop.cursed
            ? '#a338e8'
            : prop.kind === 'rad_canister' || prop.kind === 'rad_maggot_canister'
              ? '#52e864'
              : prop.kind === 'weapon_chest' ||
                  prop.kind === 'big_weapon_chest' ||
                  prop.kind === 'giant_weapon_chest'
                ? '#c43b3b'
                : prop.kind === 'ammo_chest' ||
                    prop.kind === 'giant_ammo_chest' ||
                    prop.kind === 'venuz_car_exit' ||
                    prop.kind === 'gold_barrel'
                  ? '#e6b834'
                  : prop.kind === 'throne_generator' || prop.kind === 'small_generator'
                    ? '#47d970'
                    : prop.kind === 'captain_desk' || prop.kind === 'big_tv'
                      ? '#3874c8'
                      : prop.kind === 'venuz_tv' || prop.kind === 'venuz_couch'
                        ? '#8c2848'
                        : prop.kind === 'toxic_barrel' || prop.kind === 'frog_egg'
                          ? '#4ab347'
                          : '#7d6e65';
      ctx.fillRect(x - r + 1, y - r + 1, r * 2 - 2, r * 2 - 2);
    }

    // Subtle purple cursed aura sparkles around unopened cursed chests
    if (prop.cursed && !prop.opened) {
      ctx.save();
      for (let s = 0; s < 3; s++) {
        const ang = this.renderTimeSec * 2.8 + prop.id + s * 2.09;
        const sx = Math.round(prop.x + Math.cos(ang) * 9);
        const sy = Math.round(prop.y - 2 + Math.sin(ang * 1.3) * 6);
        ctx.fillStyle = s === 0 ? '#f0a8ff' : '#b842ff';
        ctx.fillRect(sx, sy, 2, 2);
      }
      ctx.restore();
    }

    // Proto Statue active charge ring when damaged or storing rads
    if (prop.kind === 'proto_statue' && (prop.hp < prop.maxHp || (prop.radsStored ?? 0) > 0) && prop.hp < 99999) {
      ctx.save();
      const pulseR = Math.round(14 + Math.sin(this.renderTimeSec * 10) * 3);
      ctx.fillStyle = 'rgba(85, 255, 130, 0.72)';
      drawPixelRing(ctx, prop.x, prop.y, pulseR, 1, 4, tick & 7);
      ctx.restore();
    }
  }

  private renderCorpse(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    map: WorldMap,
    corpse: CorpseEntity,
    pixelSnap: boolean,
    alpha: number = 1,
    activeScale: number = 1,
  ): void {
    const rawPos = lerpPosSafe(corpse.prevX ?? corpse.x, corpse.prevY ?? corpse.y, corpse.x, corpse.y, alpha, 56);
    const cx = this.snapCoord(rawPos.x, pixelSnap, activeScale);
    const cy = this.snapCoord(rawPos.y, pixelSnap, activeScale);
    const ts = map.tileSize || TILE_SIZE;
    const sprDef = this.sprites.getSprite(corpse.sprite);
    const halfLeft = sprDef
      ? corpse.facing === -1
        ? sprDef.width - sprDef.originX
        : sprDef.originX
      : 16;
    const halfRight = sprDef
      ? corpse.facing === -1
        ? sprDef.originX
        : sprDef.width - sprDef.originX
      : 16;
    const halfTop = sprDef ? sprDef.originY : 16;
    const halfBot = sprDef ? sprDef.height - sprDef.originY : 16;

    ctx.save();
    if (
      clipCtxToWalkableTiles(
        ctx,
        map.tiles,
        map.width,
        map.height,
        ts,
        cx - halfLeft,
        cy - halfTop,
        cx + halfRight,
        cy + halfBot,
      )
    ) {
      const drew = this.sprites.draw(ctx, corpse.sprite, cx, cy, {
        frame: corpse.frame,
        flipX: corpse.facing === -1,
        pixelSnap,
      });
      if (!drew) {
        ctx.fillStyle = '#241418';
        ctx.fillRect(cx - 6, cy - 3, 12, 6);
        ctx.fillStyle = '#8f292e';
        ctx.fillRect(cx - 5, cy - 2, 10, 4);
      }
    }
    ctx.restore();
  }

  private renderCasing(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    casing: CasingEntity,
    pixelSnap: boolean,
    cx: number = casing.x,
    cy: number = casing.y,
    cz: number = casing.z,
    angle: number = casing.angle,
  ): void {
    const drawY = cy - Math.max(0, cz);
    const glintPeak = cz > 0.35 && Math.abs(Math.sin(angle * 2)) > 0.78;
    const glintColor =
      casing.kind === 'energy'
        ? '#dcffff'
        : casing.kind === 'bolt'
          ? '#e8ffea'
          : '#fffbe0';
    const spr =
      casing.kind === 'shell'
        ? 'sprShotShell'
        : casing.kind === 'bullet'
          ? 'sprBulletShell'
          : '';
    if (spr && this.sprites.draw(ctx, spr, cx, drawY, { rotation: angle, pixelSnap })) {
      if (glintPeak) {
        const gx = Math.round(cx + Math.cos(angle) * (casing.kind === 'shell' ? 1 : 0));
        const gy = Math.round(drawY - 1);
        ctx.fillStyle = glintColor;
        ctx.fillRect(gx, gy, cz >= 2.2 ? 2 : 1, 1);
        if (cz >= 2.6 && Math.abs(Math.sin(angle * 2)) > 0.93) {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(gx, gy - 1, 1, 3);
        }
      }
      return;
    }
    ctx.save();
    ctx.translate(pixelSnap ? Math.round(cx) : cx, pixelSnap ? Math.round(drawY) : drawY);
    ctx.rotate(angle);
    ctx.fillStyle = '#140e0c';
    ctx.fillRect(-2, -1, 5, 3);
    ctx.fillStyle =
      casing.kind === 'shell'
        ? '#d94538'
        : casing.kind === 'energy'
          ? '#52c8ff'
          : casing.kind === 'bolt'
            ? '#70e075'
            : '#e8c44a';
    ctx.fillRect(-1, 0, 3, 1);
    if (casing.kind === 'shell') {
      ctx.fillStyle = '#f2cc4b';
      ctx.fillRect(1, 0, 1, 1);
    }
    if (glintPeak) {
      ctx.fillStyle = glintColor;
      ctx.fillRect(casing.kind === 'shell' ? 1 : -1, -1, 1, 1);
    }
    ctx.restore();
  }

  private renderPlayer(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
    px: number,
    py: number,
    pixelSnap: boolean,
    alpha: number = 1,
    liveAimAngle?: number,
    activeScale: number = 1,
  ): void {
    const player = state.player;
    const mutantDef = this.data.getMutant(player.mutant);
    const useB = player.skin === 'b';
    const moving = Math.hypot(player.vx, player.vy) > 0.3;

    // Pick character sprite (respecting Chicken headless sprites & B-skin with safe fallback)
    let charSprite = mutantDef.sprites.idle;
    let usingHeadlessSprite = false;
    if (!player.alive) {
      charSprite = (useB && mutantDef.sprites.bDead) || mutantDef.sprites.dead;
    } else if (player.mutant === 'chicken' && player.headlessTicks > 0) {
      const headlessCand =
        player.hurtFlashTicks > 0
          ? 'sprMutant9HeadlessHurt'
          : moving
            ? 'sprMutant9HeadlessWalk'
            : 'sprMutant9HeadlessIdle';
      if (this.sprites.hasSprite(headlessCand)) {
        charSprite = headlessCand;
        usingHeadlessSprite = true;
      } else {
        charSprite =
          player.hurtFlashTicks > 0
            ? (useB && mutantDef.sprites.bHurt) || mutantDef.sprites.hurt
            : moving
              ? (useB && mutantDef.sprites.bWalk) || mutantDef.sprites.walk
              : (useB && mutantDef.sprites.bIdle) || mutantDef.sprites.idle;
      }
    } else if (player.hurtFlashTicks > 0) {
      charSprite = (useB && mutantDef.sprites.bHurt) || mutantDef.sprites.hurt;
    } else if (moving) {
      charSprite = (useB && mutantDef.sprites.bWalk) || mutantDef.sprites.walk;
    } else {
      charSprite = (useB && mutantDef.sprites.bIdle) || mutantDef.sprites.idle;
    }
    if (!this.sprites.hasSprite(charSprite)) {
      charSprite = !player.alive
        ? mutantDef.sprites.dead
        : moving
          ? mutantDef.sprites.walk
          : mutantDef.sprites.idle;
    }

    // Active Eyes Telekinesis full-radius inward psychic waves + Monster Style passive repel ring
    if (player.alive && player.mutant === 'eyes') {
      if (player.telekinesisActive) {
        ctx.save();
        const hasTB = player.mutations.includes('throne_butt');
        const tkRadius = hasTB ? 200 : 155;
        // Faint dashed perimeter marking true pull/push reach
        ctx.fillStyle = 'rgba(95, 185, 255, 0.24)';
        drawPixelRing(ctx, px, py, tkRadius, 1, 8, Math.floor(this.renderTimeSec * 12) & 7);
        // 3 concentric inward-pulling pixel-stepped waves spanning the full telekinesis radius
        for (let wIdx = 0; wIdx < 3; wIdx++) {
          const phase = wrapMod(this.renderTimeSec * 1.45 + wIdx / 3, 1);
          const waveR = Math.max(10, Math.round(tkRadius * (1 - phase)));
          ctx.fillStyle = wIdx === 0 ? 'rgba(155, 225, 255, 0.44)' : 'rgba(95, 185, 255, 0.34)';
          ctx.globalAlpha = Math.sin(phase * Math.PI) * 0.85;
          drawPixelRing(ctx, px, py, waveR, 1, 5, (state.tick + wIdx * 2) & 7);
        }
        // Inward-streaming psychic distortion flecks
        for (let f = 0; f < 10; f++) {
          const prog = wrapMod(this.renderTimeSec * (1.2 + (f % 3) * 0.3) + f * 0.19, 1);
          const dist = tkRadius * (1 - prog);
          const ang = f * 0.628 + prog * 1.1;
          ctx.globalAlpha = Math.sin(prog * Math.PI) * 0.7;
          ctx.fillStyle = f % 2 === 0 ? '#a8e4ff' : '#8598ff';
          ctx.fillRect(Math.round(px + Math.cos(ang) * dist), Math.round(py + Math.sin(ang) * dist), 2, 1);
        }
        // Projectile Style (Ultra A) hold aura
        if (player.ultra === 'eyes_a') {
          ctx.globalAlpha = 0.38;
          ctx.fillStyle = '#c496ff';
          drawPixelRing(ctx, px, py, 36, 1, 4, state.tick & 7);
        }
        ctx.restore();
      } else if (player.ultra === 'eyes_b') {
        // Monster Style (Ultra B): passive outward psychic enemy-repel rings
        ctx.save();
        for (let rIdx = 0; rIdx < 2; rIdx++) {
          const phase = wrapMod(this.renderTimeSec * 0.95 + rIdx * 0.5, 1);
          const repelR = Math.round(14 + phase * 62);
          ctx.globalAlpha = (1 - phase) * 0.36;
          ctx.fillStyle = rIdx === 0 ? '#b894ff' : '#7ac8ff';
          drawPixelRing(ctx, px, py, repelR, 1, 6, state.tick & 7);
        }
        ctx.restore();
      }
    }

    // Strong Spirit white halo floating cleanly ABOVE player's head (matching 17_throne_hall & 18_throne_idle!)
    if (player.strongSpiritReady && player.alive) {
      const haloDef = this.sprites.getSprite('sprStrongSpirit');
      // Steam sprStrongSpirit has oy=26 (ring at localY=-15..-10); Built-In has oy=10 (ring at localY=-8..-4).
      const haloOffsetY = haloDef && haloDef.originY >= 20 ? 3 : 10;
      const drewHalo = this.sprites.draw(ctx, 'sprStrongSpirit', px, py - haloOffsetY, {
        frame: Math.floor(state.tick * 0.25),
        alpha: 0.9,
        pixelSnap,
      });
      if (!drewHalo) {
        ctx.save();
        ctx.fillStyle = '#ffffff';
        drawPixelRing(ctx, px, py - 13, 5, 1);
        ctx.restore();
      }
    }

    // Render-rate aiming direction & facing: weapon rotates smoothly at monitor refresh without waiting for 30 Hz tick
    const renderAimAngle = liveAimAngle ?? player.aimAngle;
    const renderFacing: 1 | -1 =
      liveAimAngle !== undefined && Math.abs(Math.cos(liveAimAngle)) > 1e-4
        ? Math.cos(liveAimAngle) < 0
          ? -1
          : 1
        : player.facing;
    const activeSlotIdx = player.activeSlot;
    const offhandSlotIdx: 0 | 1 = activeSlotIdx === 0 ? 1 : 0;
    const activeWeaponSlot = player.weapons[activeSlotIdx];
    const offhandSlot = player.mutant === 'steroids' ? player.weapons[offhandSlotIdx] : null;

    const drawHeldWeapon = (
      slot: PlayerState['weapons'][0] | null,
      slotIdx: 0 | 1,
      isOffhand: boolean,
      targetBehindBody: boolean,
    ): void => {
      if (!slot || !player.alive) return;
      const wepDef = this.data.getWeapon(slot.weaponId);
      const isMelee = wepDef?.ammoType === 'melee' || wepDef?.projectileKind === 'melee_slash';
      const wepSpr = resolveWeaponSpriteName(slot.weaponId, this.data);
      const kick = this.getInterpolatedWeaponKick(state, slotIdx, alpha);
      const flipY = Math.cos(renderAimAngle) < 0;

      // Authentic Nuclear Throne weapon holding with outward orbit clearance and separated Steroids dual-wield anchors:
      // - Melee weapons rest cocked at ±1.48 rad and snap across independently per hand!
      // - Ranged weapons kick cleanly along recoil vector with upward barrel tilt without clipping into the face.
      const baseAnchor = this.computeHeldWeaponAnchor(
        player,
        px,
        py,
        isOffhand,
        isMelee ? 0 : kick,
        renderAimAngle,
        renderFacing,
      );
      if (baseAnchor.behindBody !== targetBehindBody) return;

      let drawAngle = renderAimAngle;
      let anchorX = baseAnchor.x;
      let anchorY = baseAnchor.y;
      let wepFlipY = flipY;
      if (isMelee) {
        const side: 1 | -1 = slot.meleeSwingSide ?? this.meleeSwingSides[slotIdx];
        const swingAnim = this.meleeSwingAnims[slotIdx];
        const swingSweep = (1 - swingAnim * 1.15) * 1.48 * side;
        drawAngle = renderAimAngle + swingSweep;
        anchorX = baseAnchor.x + Math.cos(renderAimAngle) * (swingAnim * 3);
        anchorY = baseAnchor.y + Math.sin(renderAimAngle) * (swingAnim * 3);
        wepFlipY = side < 0;
      } else {
        // Snappy upward recoil flip on firing (classic Vlambeer gun feel!)
        const recoilTilt = kick > 0 ? (flipY ? 1 : -1) * Math.min(0.28, kick * 0.032) : 0;
        drawAngle = renderAimAngle + recoilTilt;
      }
      anchorX = this.snapCoord(anchorX, pixelSnap, activeScale);
      anchorY = this.snapCoord(anchorY, pixelSnap, activeScale);

      const drewWep = this.sprites.draw(ctx, wepSpr, anchorX, anchorY, {
        frame: 0,
        rotation: drawAngle,
        flipY: wepFlipY,
        scaleX: 1,
        scaleY: 1,
        pixelSnap,
      });
      if (!drewWep) {
        ctx.save();
        ctx.translate(pixelSnap ? Math.round(anchorX) : anchorX, pixelSnap ? Math.round(anchorY) : anchorY);
        ctx.rotate(drawAngle);
        ctx.fillStyle = '#141018';
        ctx.fillRect(0, -2, 11, 5);
        ctx.fillStyle = '#c8d0db';
        ctx.fillRect(1, -1, 9, 3);
        ctx.restore();
      }

      // Brief crisp 1x directional recoil/breech glint flash immediately on ranged kick
      if (!isMelee && kick >= 1.6) {
        const upSign = flipY ? 1 : -1;
        const cosD = Math.cos(drawAngle);
        const sinD = Math.sin(drawAngle);
        const perpX = -sinD * upSign;
        const perpY = cosD * upSign;
        const gx = Math.round(anchorX + cosD * 5 + perpX * 2);
        const gy = Math.round(anchorY + sinD * 5 + perpY * 2);
        ctx.save();
        ctx.fillStyle = kick >= 2.8 ? '#ffffff' : '#fff2b0';
        ctx.fillRect(gx, gy, 1, 1);
        ctx.fillRect(Math.round(gx - cosD * 2), Math.round(gy - sinD * 2), 1, 1);
        ctx.restore();
      }

      // Drifting purple cursed smoke wisps / golden weapon glint cues on equipped weapon
      if (slot.cursed) {
        ctx.save();
        for (let s = 0; s < 3; s++) {
          const phase = wrapMod(this.renderTimeSec * 1.8 + slotIdx * 0.41 + s * 0.33, 1);
          const bx = anchorX + Math.cos(drawAngle) * (4 + s * 2);
          const by = anchorY + Math.sin(drawAngle) * (4 + s * 2);
          const sx = Math.round(bx + Math.sin(phase * 6 + s * 2.1) * 2.5);
          const sy = Math.round(by - 1 - phase * 9);
          ctx.globalAlpha = (1 - phase) * 0.85;
          ctx.fillStyle = s === 0 ? '#f0a8ff' : s === 1 ? '#b838ff' : '#581a88';
          drawPixelDisc(ctx, sx, sy, phase < 0.55 ? 2 : 1);
        }
        ctx.restore();
      } else if (wepDef?.golden && Math.floor(this.renderTimeSec * 6) % 3 === 0) {
        ctx.save();
        ctx.fillStyle = '#fff5a8';
        ctx.globalAlpha = 0.85;
        const gx = Math.round(anchorX + Math.cos(drawAngle) * 7);
        const gy = Math.round(anchorY + Math.sin(drawAngle) * 7 - 2);
        ctx.fillRect(gx - 1, gy, 3, 1);
        ctx.fillRect(gx, gy - 1, 1, 3);
        ctx.restore();
      }
    };

    // Behind-body weapon pass (upward arc sin < -0.15, plus Steroids far-side upper offhand)
    drawHeldWeapon(offhandSlot, offhandSlotIdx, true, true);
    drawHeldWeapon(activeWeaponSlot, activeSlotIdx, false, true);

    // Floating Crown behind player
    if (state.crown !== 'none' && player.alive) {
      const crownDef = this.data.getCrown(state.crown);
      const cx = this.snapCoord(px - renderFacing * 7, pixelSnap, activeScale);
      const cy = this.snapCoord(py - 8 + Math.sin((state.tick + (pixelSnap ? 0 : alpha)) * 0.2) * 1.5, pixelSnap, activeScale);
      this.sprites.draw(ctx, moving ? crownDef.spriteWalk : crownDef.spriteIdle, cx, cy, {
        frame: Math.floor(state.tick * 0.2),
        pixelSnap,
      });
    }

    // Player body: whenever a multi-frame native *Hurt sprite is loaded, let it drive hurt presentation at crisp 1.0x integer scale!
    const charDef = this.sprites.getSprite(charSprite);
    const hasNativeHurtSprite =
      charSprite.endsWith('Hurt') &&
      this.sprites.hasSprite(charSprite) &&
      charDef !== undefined &&
      charDef.frames.length >= 2;
    const blinkAlpha =
      player.iframes > 0 && player.hurtFlashTicks === 0 && Math.floor(player.iframes / 2) % 2 === 0
        ? 0.55
        : 1;
    const rollRotation = player.rolling ? (state.tick + (pixelSnap ? 0 : alpha)) * 0.65 * renderFacing : 0;
    const playerWhiteFlash = player.hurtFlashTicks >= 3 && !hasNativeHurtSprite;
    const playerScaleX = 1;
    const playerScaleY = 1;
    const playerFrame =
      hasNativeHurtSprite && player.hurtFlashTicks > 0
        ? player.hurtFlashTicks >= 4
          ? 0
          : player.hurtFlashTicks >= 2
            ? 1
            : Math.min(2, charDef.frames.length - 1)
        : Math.floor(player.animFrame);

    // Odinfall-style translucent dash/roll pixel afterimages!
    if (player.alive && player.rolling && state.tick - this.lastDashGhostTick >= 2) {
      this.lastDashGhostTick = state.tick;
      if (this.dashGhosts.length > 8) this.dashGhosts.shift();
      this.dashGhosts.push({
        x: px,
        y: py,
        sprite: charSprite,
        frame: Math.floor(player.animFrame),
        flipX: player.facing === -1,
        tint: player.mutant === 'fish' ? '#52e88a' : '#70e0ff',
        life: 6,
        maxLife: 6,
      });
    }
    for (let i = 0; i < this.dashGhosts.length; i++) {
      const dg = this.dashGhosts[i]!;
      const gAlpha = Math.max(0, (dg.life / dg.maxLife) * 0.42);
      this.sprites.draw(ctx, dg.sprite, dg.x, dg.y, {
        frame: dg.frame,
        flipX: dg.flipX,
        tintColor: dg.tint,
        alpha: gAlpha,
        pixelSnap,
      });
    }

    const drewPlayer = this.sprites.draw(ctx, charSprite, px, py, {
      frame: playerFrame,
      flipX: renderFacing === -1,
      scaleX: playerScaleX,
      scaleY: playerScaleY,
      rotation: rollRotation,
      flashWhite: playerWhiteFlash,
      alpha: blinkAlpha,
      pixelSnap,
    });

    if (!drewPlayer) {
      const x = pixelSnap ? Math.round(px) : px;
      const y = pixelSnap ? Math.round(py) : py;
      ctx.fillStyle = '#141018';
      ctx.fillRect(x - 6, y - 6, 12, 12);
      ctx.fillStyle = player.hurtFlashTicks > 0 ? '#ffffff' : '#52d67a';
      ctx.fillRect(x - 5, y - 5, 10, 10);
    }

    // Front-of-body weapon pass (horizontal, downward, and down-diagonal aim arcs)
    drawHeldWeapon(offhandSlot, offhandSlotIdx, true, false);
    drawHeldWeapon(activeWeaponSlot, activeSlotIdx, false, false);

    // Crystal Shield dome overlay (golden sprShieldB for B-skin!) & sprShieldDisappear shatter animation on release
    if (player.shielding && player.alive) {
      const isGoldenShield = player.skin === 'b';
      const shieldSpr = isGoldenShield && this.sprites.hasSprite('sprShieldB') ? 'sprShieldB' : 'sprShield';
      const drewShield = this.sprites.draw(ctx, shieldSpr, px, py, {
        frame: Math.floor(state.tick * 0.25),
        alpha: 0.88,
        pixelSnap,
      });
      if (!drewShield) {
        ctx.save();
        ctx.fillStyle = isGoldenShield ? 'rgba(245, 196, 56, 0.36)' : 'rgba(190, 90, 255, 0.34)';
        drawPixelDisc(ctx, px, py, 12);
        ctx.fillStyle = isGoldenShield ? '#ffe878' : '#f0b8ff';
        drawPixelRing(ctx, px, py, 12, 1);
        ctx.restore();
      }
    } else if (this.shieldDisappearTicks > 0 && player.alive && player.mutant === 'crystal') {
      const isGoldenShield = player.skin === 'b';
      const disSpr =
        isGoldenShield && this.sprites.hasSprite('sprShieldBDisappear')
          ? 'sprShieldBDisappear'
          : 'sprShieldDisappear';
      const disFrac = 1 - Math.max(0, Math.min(1, this.shieldDisappearTicks / 8));
      const disFrame = Math.min(5, Math.floor(disFrac * 6));
      const drewDis = this.sprites.draw(ctx, disSpr, px, py, {
        frame: disFrame,
        alpha: Math.max(0.25, 1 - disFrac * 0.65),
        pixelSnap,
      });
      if (!drewDis) {
        ctx.save();
        ctx.globalAlpha = 1 - disFrac;
        ctx.fillStyle = isGoldenShield ? '#ffe878' : '#f0b8ff';
        drawPixelRing(ctx, px, py, Math.max(4, Math.round(13 * (1 - disFrac * 0.5))), 1, 4, state.tick & 7);
        ctx.restore();
      }
    }

    // Frog rooted active toxic cloud emitter ring
    if (player.alive && player.mutant === 'frog' && player.frogRooted) {
      ctx.save();
      const pulseR = Math.round(11 + Math.sin(this.renderTimeSec * 14) * 2);
      ctx.fillStyle = 'rgba(88, 224, 56, 0.22)';
      drawPixelDisc(ctx, px, py + 2, pulseR);
      ctx.fillStyle = '#88ff64';
      drawPixelRing(ctx, px, py + 2, pulseR, 1, 4, state.tick & 7);
      ctx.restore();
    }

    // Boiling Veins active ember aura when hp <= 4 (explosion & fire immunity active!)
    if (player.alive && player.hp <= 4 && player.mutations.includes('boiling_veins')) {
      ctx.save();
      for (let e = 0; e < 4; e++) {
        const phase = wrapMod(this.renderTimeSec * 2.6 + e * 0.27, 1);
        const ex = Math.round(px + Math.sin(this.renderTimeSec * 5 + e * 1.9) * 6);
        const ey = Math.round(py + 4 - phase * 14);
        ctx.globalAlpha = (1 - phase) * 0.85;
        ctx.fillStyle = e % 2 === 0 ? '#ff8a2b' : '#ffe047';
        ctx.fillRect(ex, ey, 2, 2);
      }
      ctx.restore();
    }

    // Chicken Headless animated arterial blood spurt fountain (and collar mask if headless sprite absent)
    if (player.headlessTicks > 0 && player.alive) {
      ctx.save();
      if (!usingHeadlessSprite) {
        ctx.fillStyle = '#240b10';
        ctx.fillRect(Math.round(px - 3), Math.round(py - 9), 6, 4);
      }
      ctx.fillStyle = '#ff2a3c';
      for (let d = 0; d < 3; d++) {
        const phase = wrapMod(this.renderTimeSec * 6.5 + d * 0.33, 1);
        const dx = Math.round(px + (d - 1) * (1.8 + phase * 3.2));
        const dy = Math.round(py - 7 - Math.sin(phase * Math.PI) * 5 + phase * 3);
        ctx.globalAlpha = 1 - phase * 0.6;
        ctx.fillRect(dx, dy, 2, 2);
      }
      ctx.restore();
    }
  }

  private renderEnemy(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    enemy: EnemyEntity,
    ex: number,
    ey: number,
    tick: number,
    pixelSnap: boolean,
    map: WorldMap,
    alpha: number = 1,
  ): void {
    const def = this.data.getEnemy(enemy.defId);
    const moving = Math.hypot(enemy.vx, enemy.vy) > 0.25;
    const prefix = resolveEnemySpritePrefix(enemy.defId, enemy.bossId);
    const isLilHunterSpiral = enemy.bossId === 'lil_hunter' && enemy.aiState === 'death_spiral';

    let sprName: string;
    if (isLilHunterSpiral) {
      sprName = this.sprites.hasSprite('sprLilHunterHurt')
        ? 'sprLilHunterHurt'
        : this.sprites.hasSprite('sprLilHunterDead')
          ? 'sprLilHunterDead'
          : 'sprLilHunter';
    } else if (enemy.aiState === 'sleep' && enemy.bossId === 'nuclear_throne' && this.sprites.hasSprite('sprNothingOff')) {
      sprName = 'sprNothingOff';
    } else if (enemy.aiState === 'sleep' && enemy.bossId === 'big_dog' && this.sprites.hasSprite('sprScrapBossSleep')) {
      sprName =
        enemy.hurtFlashTicks > 0 && this.sprites.hasSprite('sprScrapBossSleepHurt')
          ? 'sprScrapBossSleepHurt'
          : 'sprScrapBossSleep';
    } else if (enemy.bossId === 'captain' && enemy.hurtFlashTicks === 0) {
      if ((enemy.aiState === 'idle_desk' || enemy.aiState === 'sit' || enemy.aiState === 'sleep') && this.sprites.hasSprite('sprLastSit')) {
        sprName = 'sprLastSit';
      } else if (enemy.aiState === 'dash_start' && this.sprites.hasSprite('sprLastDashStart')) {
        sprName = 'sprLastDashStart';
      } else if ((enemy.aiState === 'dash' || enemy.aiState === 'charge') && this.sprites.hasSprite('sprLastDash')) {
        sprName = 'sprLastDash';
      } else if (enemy.aiState === 'dash_end' && this.sprites.hasSprite('sprLastDashEnd')) {
        sprName = 'sprLastDashEnd';
      } else if ((enemy.aiState === 'spin' || enemy.aiState === 'spin_fire' || enemy.aiState === 'fire') && this.sprites.hasSprite('sprLastSpin')) {
        sprName = 'sprLastSpin';
      } else if (enemy.aiState === 'warp_out' && this.sprites.hasSprite('sprLastWarpOut')) {
        sprName = 'sprLastWarpOut';
      } else if (enemy.aiState === 'warp_in' && this.sprites.hasSprite('sprLastWarpIn')) {
        sprName = 'sprLastWarpIn';
      } else if (enemy.aiState === 'collapse' && this.sprites.hasSprite('sprLastDeathCollapse')) {
        sprName = 'sprLastDeathCollapse';
      } else if (enemy.aiState === 'death_wait' && this.sprites.hasSprite('sprLastDeathWait')) {
        sprName = 'sprLastDeathWait';
      } else {
        sprName = 'sprLastIdle';
      }
    } else if (enemy.bossId === 'technomancer' && enemy.hurtFlashTicks === 0) {
      if (enemy.aiState === 'empty' && this.sprites.hasSprite('sprTechnoMancerEmpty')) {
        sprName = 'sprTechnoMancerEmpty';
      } else if (enemy.aiState === 'inactive' && this.sprites.hasSprite('sprTechnoMancerInactive')) {
        sprName = 'sprTechnoMancerInactive';
      } else if (enemy.aiState === 'appear' && this.sprites.hasSprite('sprTechnoMancerAppear')) {
        sprName = 'sprTechnoMancerAppear';
      } else if (enemy.aiState === 'disappear' && this.sprites.hasSprite('sprTechnoMancerDisappear')) {
        sprName = 'sprTechnoMancerDisappear';
      } else if (
        (enemy.aiState === 'fire2' || enemy.aiState === 'revive' || enemy.aiState === 'fire_necro') &&
        this.sprites.hasSprite('sprTechnoMancerFire2')
      ) {
        sprName = 'sprTechnoMancerFire2';
      } else if (
        (enemy.aiState === 'fire' || enemy.aiState === 'fire_turrets') &&
        this.sprites.hasSprite('sprTechnoMancerFire1')
      ) {
        sprName = 'sprTechnoMancerFire1';
      } else if (enemy.aiState === 'tell' && this.sprites.hasSprite('sprTechnoMancerActivate')) {
        sprName = 'sprTechnoMancerActivate';
      } else {
        sprName = 'sprTechnoMancer';
      }
    } else if (enemy.defId === 'idpd_van' && enemy.aiState === 'arrive' && this.sprites.hasSprite('sprVanPortalStart')) {
      sprName = 'sprVanPortalStart';
    } else if (enemy.bossId === 'mom' && enemy.aiState === 'dying' && this.sprites.hasSprite('sprFrogQueenDying')) {
      sprName = 'sprFrogQueenDying';
    } else if (enemy.defId === 'assassin' && enemy.aiState === 'feign' && this.sprites.hasSprite('sprMeleeFake')) {
      sprName = 'sprMeleeFake';
    } else if (enemy.defId === 'big_rat' && enemy.aiState === 'rage_wait' && this.sprites.hasSprite('sprRatkingRageWait')) {
      sprName = 'sprRatkingRageWait';
    } else if (enemy.defId === 'big_rat' && enemy.aiState === 'rage_attack' && this.sprites.hasSprite('sprRatkingRageAttack')) {
      sprName = 'sprRatkingRageAttack';
    } else if (enemy.defId === 'snowbot' && enemy.aiState === 'car_lift' && this.sprites.hasSprite('sprSnowBotCarLift')) {
      sprName = 'sprSnowBotCarLift';
    } else if (enemy.defId === 'snowbot' && (enemy.aiState === 'car_walk' || enemy.aiState === 'carry_car') && this.sprites.hasSprite('sprSnowBotCarWalk')) {
      sprName = 'sprSnowBotCarWalk';
    } else if (enemy.defId === 'snowbot' && enemy.aiState === 'car_throw' && this.sprites.hasSprite('sprSnowBotCarThrow')) {
      sprName = 'sprSnowBotCarThrow';
    } else if (
      (enemy.defId === 'elite_shielder' || enemy.defId === 'idpd_shielder') &&
      (enemy.aiState === 'shield' || enemy.aiState === 'shielding')
    ) {
      const shSpr = enemy.defId === 'elite_shielder' ? 'sprEliteShielderShieldAppear' : 'sprShielderShieldAppear';
      sprName = this.sprites.hasSprite(shSpr) ? shSpr : `${prefix}Idle`;
    } else if (def) {
      if (enemy.hurtFlashTicks > 0) sprName = def.sprites.hurt;
      else if (enemy.aiState === 'fire' && def.sprites.fire) sprName = def.sprites.fire;
      else if (enemy.aiState === 'tell' && def.sprites.tell) sprName = def.sprites.tell;
      else sprName = moving ? def.sprites.walk : def.sprites.idle;
    } else {
      sprName =
        enemy.hurtFlashTicks > 0
          ? `${prefix}Hurt`
          : moving
            ? `${prefix}Walk`
            : `${prefix}Idle`;
    }
    if (enemy.bossId === 'nuclear_throne' && sprName === 'sprNothingBeam') {
      sprName = this.sprites.hasSprite('sprNothingFire') ? 'sprNothingFire' : 'sprNothingOn';
    }
    if (!this.sprites.hasSprite(sprName)) {
      sprName = `${prefix}Idle`;
    }

    const elevOffset = enemy.elevated ? Math.max(0, enemy.elevZ ?? 14) : 0;
    const drawY = ey - elevOffset;
    const fx = this.enemyFx.get(enemy.id);

    // On 7-3 Nuclear Throne hurt, flash the ENTIRE composite silhouette pure solid white (part_4.mp4 00:16-00:19)!
    // Keep 1x integer scale (zero mixel squash/stretch on 1x pixel grid).
    const enemySprDef = this.sprites.getSprite(sprName);
    const hasNativeHurt =
      (sprName.endsWith('Hurt') || sprName.endsWith('SleepHurt')) &&
      this.sprites.hasSprite(sprName) &&
      enemySprDef !== undefined &&
      enemySprDef.frames.length >= 2;
    const isThroneHurt = enemy.bossId === 'nuclear_throne' && enemy.hurtFlashTicks > 0;
    const pureWhiteFlash = isThroneHurt || (enemy.hurtFlashTicks >= 3 && !hasNativeHurt);
    const impactScaleX = 1;
    const impactScaleY = 1;
    const tremorX =
      enemy.hurtFlashTicks >= 2
        ? ((tick + enemy.id) % 2 === 0 ? 1 : -1)
        : TELEGRAPH_AI_STATES.has(enemy.aiState) && enemy.aiTimer <= 8
          ? ((tick + enemy.id) % 2 === 0 ? 1 : -1)
          : 0;

    // Composite Steam's sprNothingBack + animated sprNothingLeg + sprNothingPipes behind Nuclear Throne!
    if (enemy.bossId === 'nuclear_throne') {
      if (this.sprites.hasSprite('sprNothingBack')) {
        this.sprites.draw(ctx, 'sprNothingBack', ex + tremorX, drawY, {
          frame: 0,
          flashWhite: pureWhiteFlash,
          pixelSnap,
        });
      }
      if (this.sprites.hasSprite('sprNothingLeg') && enemy.aiState !== 'sleep') {
        const legSpeed = moving ? 0.35 : 0.12;
        const legFrameR = Math.floor(tick * legSpeed);
        const legFrameL = legFrameR + 5;
        this.sprites.draw(ctx, 'sprNothingLeg', ex - 60 + tremorX, drawY + 6, {
          frame: legFrameL,
          flipX: true,
          flashWhite: pureWhiteFlash,
          pixelSnap,
        });
        this.sprites.draw(ctx, 'sprNothingLeg', ex + 60 + tremorX, drawY + 6, {
          frame: legFrameR,
          flipX: false,
          flashWhite: pureWhiteFlash,
          pixelSnap,
        });
      }
      if (this.sprites.hasSprite('sprNothingPipes') && enemy.aiState !== 'sleep') {
        this.sprites.draw(ctx, 'sprNothingPipes', ex + tremorX, drawY, {
          frame: 0,
          flashWhite: pureWhiteFlash,
          pixelSnap,
        });
      }
    }

    // Lil' Hunter malfunctioning jetpack fiery exhaust plume behind spinning body during death_spiral!
    let bodyRotation = 0;
    if (isLilHunterSpiral) {
      bodyRotation = (tick + alpha) * 0.78;
      const spd = Math.hypot(enemy.vx, enemy.vy);
      const backX = spd > 0.1 ? -enemy.vx / spd : Math.cos(bodyRotation + Math.PI);
      const backY = spd > 0.1 ? -enemy.vy / spd : Math.sin(bodyRotation + Math.PI);
      const jetX = ex + backX * 8;
      const jetY = drawY + backY * 8;
      if (this.sprites.hasSprite('sprFireLilHunter')) {
        this.sprites.draw(ctx, 'sprFireLilHunter', jetX, jetY, {
          frame: Math.floor(tick * 0.6),
          rotation: Math.atan2(backY, backX),
          pixelSnap,
        });
      }
      ctx.save();
      // Multi-layered fiery jetpack plume & crackling ember sparks
      ctx.fillStyle = '#ff4d1a';
      drawPixelDisc(ctx, jetX + backX * 4, jetY + backY * 4, 5);
      ctx.fillStyle = '#ffae2b';
      drawPixelDisc(ctx, jetX + backX * 2, jetY + backY * 2, 3);
      ctx.fillStyle = '#fff5b8';
      ctx.fillRect(Math.round(jetX) - 1, Math.round(jetY) - 1, 3, 3);
      for (let s = 0; s < 4; s++) {
        const ang = bodyRotation * 1.4 + s * 1.57;
        const sd = 8 + ((tick + s * 3) % 6);
        ctx.fillStyle = s % 2 === 0 ? '#ffe047' : '#ff6426';
        ctx.fillRect(Math.round(ex + Math.cos(ang) * sd), Math.round(drawY + Math.sin(ang) * sd), 2, 2);
      }
      ctx.restore();
    }

    const hasEnemyGun =
      !isLilHunterSpiral && Boolean(def?.sprites.gun && this.sprites.hasSprite(def.sprites.gun));
    const enemyGunBehindBody =
      hasEnemyGun && Math.sin(enemy.aimAngle) < HELD_WEAPON_BEHIND_SIN_THRESHOLD;
    const drawEnemyGun = (): void => {
      if (!hasEnemyGun || !def?.sprites.gun) return;
      this.sprites.draw(ctx, def.sprites.gun, ex + tremorX + enemy.facing * 4, drawY + 1, {
        rotation: enemy.aimAngle,
        flipY: Math.cos(enemy.aimAngle) < 0,
        flashWhite: pureWhiteFlash,
        pixelSnap,
      });
    };

    // Upward-aimed enemy held weapons draw behind head/body (parity with player held-weapon layering)
    if (enemyGunBehindBody) {
      drawEnemyGun();
    }

    const enemyFrame =
      hasNativeHurt && enemy.hurtFlashTicks > 0
        ? enemy.hurtFlashTicks >= 3
          ? 0
          : enemy.hurtFlashTicks >= 2
            ? 1
            : Math.min(2, (enemySprDef?.frames.length ?? 1) - 1)
        : Math.floor(enemy.animFrame || tick * 0.2);

    const drew = this.sprites.draw(ctx, sprName, ex + tremorX, drawY, {
      frame: enemyFrame,
      flipX: !isLilHunterSpiral && enemy.facing === -1,
      scaleX: impactScaleX,
      scaleY: impactScaleY,
      rotation: bodyRotation,
      flashWhite: pureWhiteFlash || (isLilHunterSpiral && (tick & 3) === 0),
      pixelSnap,
    });

    if (!drew) {
      const x = Math.round(ex + tremorX);
      const y = Math.round(drawY);
      const r = Math.max(6, Math.round(enemy.radius));
      ctx.fillStyle = '#141018';
      ctx.fillRect(x - r, y - r, r * 2, r * 2);
      ctx.fillStyle = pureWhiteFlash ? '#ffffff' : enemy.friendly ? '#52e864' : enemy.isBoss ? '#d9483b' : '#c97538';
      ctx.fillRect(x - r + 1, y - r + 1, r * 2 - 2, r * 2 - 2);
      ctx.fillStyle = '#ffe659';
      ctx.fillRect(x - 3, y - 3, 2, 2);
      ctx.fillRect(x + 1, y - 3, 2, 2);
    }

    // Enemy held weapon if defined (front pass when not aiming north behind head)
    if (hasEnemyGun && !enemyGunBehindBody) {
      drawEnemyGun();
    }

    // Authentic Nuclear Throne does not draw floating '!' RPG alert popups over enemies.
    void fx;

    // Plant Snare crisp pixel-stepped vine wrap when rooted
    if (enemy.snaredTicks > 0) {
      ctx.save();
      const wrapR = Math.max(7, Math.round(enemy.radius + 1));
      ctx.fillStyle = '#143818';
      drawPixelRing(ctx, ex, ey + 2, wrapR + 1, 1);
      ctx.fillStyle = '#52e864';
      drawPixelRing(ctx, ex, ey + 2, wrapR, 1);
      // Small thorny pixel knots at left & right of rooted feet
      ctx.fillStyle = '#9dff9e';
      ctx.fillRect(Math.round(ex - wrapR), Math.round(ey + 1), 2, 2);
      ctx.fillRect(Math.round(ex + wrapR - 1), Math.round(ey + 2), 2, 2);
      ctx.restore();
    }

    // Telegraphs: Crimson/cyan/pink/purple laser sightlines + crisp pre-attack flash stars for all telegraphed attackers!
    const isSniperOrCrystal =
      enemy.defId === 'sniper' ||
      enemy.defId === 'laser_crystal' ||
      enemy.defId === 'cursed_laser_crystal' ||
      enemy.defId === 'hyper_crystal' ||
      enemy.defId === 'lightning_crystal';
    if (TELEGRAPH_AI_STATES.has(enemy.aiState)) {
      if (enemy.defId === 'idpd_van' && enemy.aiState === 'arrive') {
        // Pulsing cobalt 1x IDPD Van arrival portal ring + directional drive sightline!
        const urgent = enemy.aiTimer <= 12;
        const ringR = Math.round(16 + Math.sin(this.renderTimeSec * 24) * 3);
        const rayDist = raycastWallDistance(map, ex, drawY, enemy.aimAngle, 128);
        ctx.save();
        ctx.fillStyle = urgent && (tick & 1) === 0 ? '#d8f4ff' : '#4ca6ff';
        drawPixelRing(ctx, ex, drawY, ringR, 1, 4, Math.floor(this.renderTimeSec * 14));
        ctx.fillStyle = urgent ? '#9ce0ff' : '#4ca6ff';
        for (let d = 12; d < rayDist; d += 7) {
          const rx = Math.round(ex + Math.cos(enemy.aimAngle) * d);
          const ry = Math.round(drawY + Math.sin(enemy.aimAngle) * d);
          ctx.fillRect(rx, ry, 2, 2);
        }
        ctx.restore();
      } else if (isSniperOrCrystal) {
        const urgent = enemy.aiTimer <= 10;
        const isCursedCrystal =
          enemy.defId === 'cursed_laser_crystal' ||
          (enemy.defId === 'hyper_crystal' && (map.biome === 'cursed_caves' || map.areaCode === '4-?'));
        const lineColor =
          enemy.defId === 'lightning_crystal'
            ? (urgent ? '#c8f8ff' : '#68d8ff')
            : isCursedCrystal
              ? (urgent ? '#e898ff' : '#b838ff')
              : enemy.defId === 'laser_crystal' || enemy.defId === 'hyper_crystal'
                ? (urgent ? '#ff96e0' : '#ff3ec8')
                : (urgent ? '#ff7840' : '#e83e18');

        // Hyper Crystal draws its 4-laser fan; expanded Laser Crystal orbiters draw their 7-way laser ring!
        const rayAngles: number[] = [];
        if (enemy.defId === 'hyper_crystal') {
          for (let l = 0; l < 4; l++) {
            rayAngles.push(enemy.aimAngle + (l - 1.5) * 0.14);
          }
        } else if (
          (enemy.defId === 'laser_crystal' || enemy.defId === 'cursed_laser_crystal') &&
          map.loop >= 1 &&
          (map.areaCode === '4-1' || map.areaCode === '4-?') &&
          enemy.aiTimer <= 14
        ) {
          for (let r = 0; r < 7; r++) {
            rayAngles.push(enemy.aimAngle + (r / 7) * Math.PI * 2);
          }
        } else {
          rayAngles.push(enemy.aimAngle);
        }

        // Razor-sharp 1px Nuclear Throne sniper/crystal sightlines (zero blurry outer glow!)
        ctx.save();
        for (let rIdx = 0; rIdx < rayAngles.length; rIdx++) {
          const rAng = rayAngles[rIdx]!;
          const rayDist = raycastWallDistance(map, ex, drawY, rAng, 230);
          const endX = ex + Math.cos(rAng) * rayDist;
          const endY = drawY + Math.sin(rAng) * rayDist;
          ctx.fillStyle = lineColor;
          drawPixelLine(ctx, ex, drawY, endX, endY, 1);
          const ixEnd = Math.round(endX);
          const iyEnd = Math.round(endY);
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(ixEnd, iyEnd, 1, 1);
          if (urgent && (tick & 1) === 0) {
            ctx.fillStyle = lineColor;
            ctx.fillRect(ixEnd - 2, iyEnd, 1, 1);
            ctx.fillRect(ixEnd + 2, iyEnd, 1, 1);
            ctx.fillRect(ixEnd, iyEnd - 2, 1, 1);
            ctx.fillRect(ixEnd, iyEnd + 2, 1, 1);
          }
        }
        if (urgent && (tick & 1) === 0) {
          const ixSrc = Math.round(ex);
          const iySrc = Math.round(drawY);
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(ixSrc - 2, iySrc, 1, 1);
          ctx.fillRect(ixSrc + 2, iySrc, 1, 1);
          ctx.fillRect(ixSrc, iySrc - 2, 1, 1);
          ctx.fillRect(ixSrc, iySrc + 2, 1, 1);
        }
        ctx.restore();
      } else if (enemy.bossId !== 'nuclear_throne') {
        const pulse = 0.5 + 0.5 * Math.sin(this.renderTimeSec * 32 + enemy.id);
        const urgent = enemy.aiTimer <= 8;
        const isCaptainDash = enemy.bossId === 'captain' && enemy.aiState === 'dash_start';
        const isBigDogSpin = enemy.bossId === 'big_dog' && enemy.aiState === 'tell';
        const isCharge =
          enemy.aiState === 'charge' ||
          isCaptainDash ||
          isBigDogSpin ||
          enemy.bossId === 'big_bandit' ||
          enemy.defId === 'snowbot';
        if (isCharge) {
          const maxRay = isCaptainDash || enemy.bossId === 'big_bandit' ? 132 : 96;
          const rayDist = raycastWallDistance(map, ex, drawY, enemy.aimAngle, maxRay);
          ctx.save();
          ctx.fillStyle = isCaptainDash
            ? (urgent ? '#c8f0ff' : '#5ecbff')
            : isBigDogSpin
              ? (urgent ? '#ffe066' : '#ff9838')
              : (urgent ? '#ff9668' : '#ff5238');
          for (let d = 6; d < rayDist; d += 6) {
            const dx = Math.round(ex + Math.cos(enemy.aimAngle) * d);
            const dy = Math.round(drawY + Math.sin(enemy.aimAngle) * d);
            ctx.fillRect(dx, dy, 2, 1);
          }
          if (isBigDogSpin) {
            drawPixelRing(ctx, ex, drawY, Math.round(enemy.radius + 4 + pulse * 4), 1, 4, tick);
          }
          ctx.restore();
        }
        // Crisp 1x pre-attack telegraph glint star at weapon/muzzle tip (zero blurry glow blob!)
        const muzzleDist = Math.max(6, enemy.radius * 0.85);
        const gx = Math.round(ex + Math.cos(enemy.aimAngle) * muzzleDist);
        const gy = Math.round(drawY + Math.sin(enemy.aimAngle) * muzzleDist);
        const isVenom = enemy.defId === 'scorpion' || enemy.defId === 'gold_scorpion';
        const isGuardian = enemy.defId === 'guardian' || enemy.defId === 'explo_guardian';
        const glintCol = isCaptainDash
          ? '#7cd4ff'
          : isVenom
            ? '#8cff52'
            : isGuardian
              ? '#52ff94'
              : '#ffe047';
        const armLen = Math.round(3 + pulse * 2 + (urgent ? 1 : 0));
        ctx.save();
        ctx.fillStyle = '#0c0812';
        ctx.fillRect(gx - armLen - 1, gy - 1, armLen * 2 + 3, 3);
        ctx.fillRect(gx - 1, gy - armLen - 1, 3, armLen * 2 + 3);
        ctx.fillStyle = glintCol;
        ctx.fillRect(gx - armLen, gy, armLen * 2 + 1, 1);
        ctx.fillRect(gx, gy - armLen, 1, armLen * 2 + 1);
        if (urgent || isVenom || isCaptainDash) {
          ctx.fillRect(gx - 2, gy - 2, 1, 1);
          ctx.fillRect(gx + 2, gy - 2, 1, 1);
          ctx.fillRect(gx - 2, gy + 2, 1, 1);
          ctx.fillRect(gx + 2, gy + 2, 1, 1);
        }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(gx - 1, gy - 1, 2, 2);
        ctx.restore();
      }
    }
  }

  /**
   * Renders Steam pack's ornate `sprCarpet` (42x1000, ox=21, oy=-80) down the 7-3 Throne Hall
   * BEFORE walls, strictly clipped in Y to [minTy * ts, (maxTy + 1) * ts] so ZERO carpet bleeds
   * over the south Palace wall into the black void!
   */
  private renderThroneHallCarpet(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
    pixelSnap: boolean,
  ): void {
    const sprDef = this.sprites.getSprite('sprCarpet');
    if (state.areaCode !== '7-3' || !this.sprites.hasSprite('sprCarpet') || !sprDef || sprDef.height < 200) return;
    const map = state.map;
    const ts = map.tileSize || TILE_SIZE;
    let minTx = map.width;
    let maxTx = -1;
    let minTy = map.height;
    let maxTy = -1;
    for (let ty = 0; ty < map.height; ty++) {
      const row = ty * map.width;
      for (let tx = 0; tx < map.width; tx++) {
        if (map.tiles[row + tx] === TileType.Carpet) {
          if (tx < minTx) minTx = tx;
          if (tx > maxTx) maxTx = tx;
          if (ty < minTy) minTy = ty;
          if (ty > maxTy) maxTy = ty;
        }
      }
    }
    if (maxTx < minTx || maxTy < minTy) return;
    const centerX = ((minTx + maxTx + 1) * 0.5) * ts;
    const clipTop = minTy * ts;
    const clipBottom = (maxTy + 1) * ts;
    const clipH = clipBottom - clipTop;
    if (clipH <= 0) return;

    // sprCarpet has oy = -80 in NT data.win, so drawing at minTy * ts + oy aligns its top edge onto minTy
    const topY = clipTop + (sprDef.originY < 0 ? sprDef.originY : 0);
    ctx.save();
    ctx.beginPath();
    ctx.rect(Math.floor(centerX - 32), clipTop, 64, clipH);
    ctx.clip();
    this.sprites.draw(ctx, 'sprCarpet', centerX, topY, { frame: 0, pixelSnap });
    ctx.restore();
  }

  /**
   * Renders Y.V.'s Crib (`$$$`) & Mansion (`3-?`) luxury rug (`sprVenuzCarpet`, 164x68, orig 82,0)
   * cleanly on the Layer 2 floor pass underneath all entities and setpiece props.
   */
  private renderVenuzCarpet(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
    pixelSnap: boolean,
  ): void {
    const sprDef = this.sprites.getSprite('sprVenuzCarpet');
    if (!sprDef || !this.sprites.hasSprite('sprVenuzCarpet')) return;

    // 1. Render any explicit `sprVenuzCarpet` prop flat on Layer 2
    let drewExplicit = false;
    for (let i = 0; i < state.props.length; i++) {
      const prop = state.props[i]!;
      if (prop.sprite !== 'sprVenuzCarpet') continue;
      const drawY = prop.y - sprDef.height * 0.5 + sprDef.originY;
      this.sprites.draw(ctx, 'sprVenuzCarpet', prop.x, drawY, { frame: 0, pixelSnap });
      drewExplicit = true;
    }
    if (drewExplicit) return;

    if (state.biome !== 'crib' && state.areaCode !== '$$$' && state.biome !== 'mansion') {
      return;
    }

    const map = state.map;
    const ts = map.tileSize || TILE_SIZE;
    let minTx = map.width;
    let maxTx = -1;
    let minTy = map.height;
    let maxTy = -1;
    for (let ty = 0; ty < map.height; ty++) {
      const row = ty * map.width;
      for (let tx = 0; tx < map.width; tx++) {
        if (map.tiles[row + tx] === TileType.Carpet) {
          if (tx < minTx) minTx = tx;
          if (tx > maxTx) maxTx = tx;
          if (ty < minTy) minTy = ty;
          if (ty > maxTy) maxTy = ty;
        }
      }
    }

    let cx: number | null = null;
    let cy: number | null = null;
    if (maxTx >= minTx && maxTy >= minTy) {
      const spanTilesX = maxTx - minTx + 1;
      if (state.biome === 'crib' || state.areaCode === '$$$' || spanTilesX >= 6) {
        cx = ((minTx + maxTx + 1) * 0.5) * ts;
        cy = ((minTy + maxTy + 1) * 0.5) * ts;
      }
    } else if (state.biome === 'crib' || state.areaCode === '$$$') {
      const couch = state.props.find((p) => p.kind === 'venuz_couch');
      if (couch) {
        cx = couch.x;
        cy = couch.y + 8;
      } else {
        cx = map.spawnX;
        cy = map.spawnY - 12;
      }
    }
    if (cx === null || cy === null) return;

    const drawX = cx - sprDef.width * 0.5 + sprDef.originX;
    const drawY = cy - sprDef.height * 0.5 + sprDef.originY;
    this.sprites.draw(ctx, 'sprVenuzCarpet', drawX, drawY, { frame: 0, pixelSnap });
  }

  /**
   * Renders floor-flat hazards and summon areas UNDER all entities in Layer 3:
   * - `necro_revive_area` (`sprReviveArea` / `sprNecroReviveArea` / `sprPopoReviveArea`) pulsing hollow green/purple rune circles
   * - `sprTrapScorchMark` scorched fire lanes in front of Scrapyard `fire_trap` wall hazards
   * - Any explicit floor-flat `sprPizzaSewerDecal` / `sprTrapScorchMark` props
   */
  /**
   * Renders short-lived flickering hot-ember rings atop fresh blast scorch scars,
   * strictly clipped to walkable tiles so zero ember specks bleed onto wall roofs.
   */
  private renderScorchEmbers(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
    viewLeft: number,
    viewTop: number,
    w: number,
    h: number,
  ): void {
    if (this.scorchEmbers.length === 0) return;
    const map = state.map;
    const ts = map.tileSize || TILE_SIZE;
    for (let i = 0; i < this.scorchEmbers.length; i++) {
      const em = this.scorchEmbers[i]!;
      const frac = Math.max(0, Math.min(1, em.life / Math.max(1, em.maxLife)));
      if (frac <= 0.02) continue;
      const r = em.radius;
      const ry = Math.max(3, Math.round(r * 0.64));
      if (this.isOutsideView(em.x, em.y, r + 4, viewLeft, viewTop, w, h)) continue;
      const ix = Math.round(em.x);
      const iy = Math.round(em.y);
      ctx.save();
      if (
        clipCtxToWalkableTiles(
          ctx,
          map.tiles,
          map.width,
          map.height,
          ts,
          ix - r - 2,
          iy - ry - 2,
          ix + r + 3,
          iy + ry + 3,
        )
      ) {
        const flicker = 0.72 + 0.28 * Math.sin(this.renderTimeSec * 22 + em.seed);
        const emberAlpha = Math.min(0.85, frac * frac * 0.92 * flicker);
        ctx.fillStyle = em.outerColor;
        ctx.globalAlpha = emberAlpha;
        const count = 8;
        for (let k = 0; k < count; k++) {
          const ang = (k / count) * Math.PI * 2 + (em.seed & 7) * 0.37;
          const jitter = ((em.seed + k * 5) % 3) - 1;
          const ex = ix + Math.round(Math.cos(ang) * (r * 0.78 + jitter));
          const ey = iy + Math.round(Math.sin(ang) * (ry * 0.78));
          ctx.fillRect(ex, ey, k % 3 === 0 ? 2 : 1, 1);
        }
        if (frac > 0.35) {
          ctx.fillStyle = em.hotColor;
          ctx.globalAlpha = Math.min(0.9, (frac - 0.35) * 1.35 * flicker);
          for (let k = 0; k < 4; k++) {
            const ang = (k / 4) * Math.PI * 2 + (em.seed & 15) * 0.29 + 0.4;
            const ex = ix + Math.round(Math.cos(ang) * (r * 0.48));
            const ey = iy + Math.round(Math.sin(ang) * (ry * 0.48));
            ctx.fillRect(ex, ey, 1, 1);
          }
        }
      }
      ctx.restore();
    }
  }

  private renderFloorHazards(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
    viewLeft: number,
    viewTop: number,
    w: number,
    h: number,
    pixelSnap: boolean,
  ): void {
    const map = state.map;
    const ts = map.tileSize || TILE_SIZE;
    const hasTrapScorch = this.sprites.hasSprite('sprTrapScorchMark');

    // 1. Props: Necromancer/Technomancer/IDPD Revive Areas, Fire Trap scorch marks, & floor-flat decal props
    for (let i = 0; i < state.props.length; i++) {
      const prop = state.props[i]!;
      if (prop.kind === 'necro_revive_area') {
        const r = Math.max(18, Math.round(prop.radius || 32));
        if (this.isOutsideView(prop.x, prop.y, r + 48, viewLeft, viewTop, w, h)) continue;
        const isPopo = prop.sprite === 'sprPopoReviveArea';
        const sprCand =
          prop.sprite && this.sprites.hasSprite(prop.sprite)
            ? prop.sprite
            : r >= 24 && this.sprites.hasSprite('sprReviveArea')
              ? 'sprReviveArea'
              : this.sprites.hasSprite('sprNecroReviveArea')
                ? 'sprNecroReviveArea'
                : 'sprReviveArea';
        const pulse = 0.5 + 0.5 * Math.sin(this.renderTimeSec * 8 + prop.id);
        const outerR = Math.round(r + pulse * 2);
        const innerR = Math.max(8, Math.round(r * 0.65 - pulse * 1.5));

        ctx.save();
        // Translucent arcane ground glow + pulsing hollow neon-green & purple rune circles (critical for Skeleton unlock!)
        ctx.fillStyle = isPopo ? 'rgba(42, 128, 255, 0.16)' : 'rgba(130, 56, 224, 0.16)';
        drawPixelDisc(ctx, prop.x, prop.y, outerR);
        ctx.fillStyle = isPopo ? '#3898ff' : '#9848e8';
        drawPixelRing(ctx, prop.x, prop.y, innerR, 1, 4, Math.floor(state.tick * 0.4) & 7);
        ctx.fillStyle = isPopo ? '#8ceeff' : '#58ff68';
        drawPixelRing(ctx, prop.x, prop.y, outerR, 1, 6, Math.floor(state.tick * 0.3) & 7);
        if (pulse > 0.45) {
          ctx.fillStyle = isPopo ? '#ffffff' : '#c8ffb0';
          drawPixelRing(ctx, prop.x, prop.y, Math.max(4, outerR - 3), 1, 9, (state.tick >> 1) & 7);
        }
        ctx.restore();

        this.sprites.draw(ctx, sprCand, prop.x, prop.y, {
          frame: Math.floor((state.tick + prop.id) * 0.25),
          alpha: 0.92,
          pixelSnap,
        });
      } else if (prop.kind === 'fire_trap' && hasTrapScorch) {
        if (this.isOutsideView(prop.x, prop.y, 72, viewLeft, viewTop, w, h)) continue;
        // Prefer the true wall-backed firing lane (solid behind, >= 2 walkable tiles ahead), falling back to adjacent floor.
        const tx = Math.floor(prop.x / ts);
        const ty = Math.floor(prop.y / ts);
        const laneDirs: ReadonlyArray<[number, number]> = [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ];
        let ox = 0;
        let oy = 12;
        let matchedLane = false;
        const tileWalkable = (x: number, y: number): boolean =>
          x >= 0 && y >= 0 && x < map.width && y < map.height && isWalkable(map.tiles[y * map.width + x]!);
        for (let d = 0; d < laneDirs.length; d++) {
          const [ldx, ldy] = laneDirs[d]!;
          if (!tileWalkable(tx - ldx, ty - ldy) && tileWalkable(tx + ldx, ty + ldy) && tileWalkable(tx + ldx * 2, ty + ldy * 2)) {
            ox = ldx * 20;
            oy = ldy * 20;
            matchedLane = true;
            break;
          }
        }
        if (!matchedLane) {
          if (tileWalkable(tx + 1, ty)) {
            ox = 20;
            oy = 0;
          } else if (tileWalkable(tx - 1, ty)) {
            ox = -20;
            oy = 0;
          } else if (tileWalkable(tx, ty - 1)) {
            ox = 0;
            oy = -20;
          } else if (tileWalkable(tx, ty + 1)) {
            ox = 0;
            oy = 20;
          }
        }
        const drawX = prop.x + ox;
        const drawY = prop.y + oy;
        const scorchDef = this.sprites.getSprite('sprTrapScorchMark');
        const sLeft = scorchDef ? scorchDef.originX : 40;
        const sTop = scorchDef ? scorchDef.originY : 40;
        const sRight = scorchDef ? scorchDef.width - scorchDef.originX : 40;
        const sBot = scorchDef ? scorchDef.height - scorchDef.originY : 40;
        ctx.save();
        if (
          clipCtxToWalkableTiles(
            ctx,
            map.tiles,
            map.width,
            map.height,
            ts,
            drawX - sLeft,
            drawY - sTop,
            drawX + sRight,
            drawY + sBot,
          )
        ) {
          this.sprites.draw(ctx, 'sprTrapScorchMark', drawX, drawY, {
            frame: 0,
            alpha: 0.65,
            pixelSnap,
          });
        }
        ctx.restore();
      } else if (prop.sprite === 'sprPizzaSewerDecal' || prop.sprite === 'sprTrapScorchMark') {
        if (this.isOutsideView(prop.x, prop.y, 64, viewLeft, viewTop, w, h)) continue;
        const decDef = this.sprites.getSprite(prop.sprite);
        const dLeft = decDef ? decDef.originX : 40;
        const dTop = decDef ? decDef.originY : 40;
        const dRight = decDef ? decDef.width - decDef.originX : 40;
        const dBot = decDef ? decDef.height - decDef.originY : 40;
        ctx.save();
        if (
          clipCtxToWalkableTiles(
            ctx,
            map.tiles,
            map.width,
            map.height,
            ts,
            prop.x - dLeft,
            prop.y - dTop,
            prop.x + dRight,
            prop.y + dBot,
          )
        ) {
          this.sprites.draw(ctx, prop.sprite, prop.x, prop.y, {
            frame: 0,
            alpha: prop.sprite === 'sprTrapScorchMark' ? 0.68 : 0.92,
            pixelSnap,
          });
        }
        ctx.restore();
      }
    }

    // 2. Enemy-backed `fire_trap` entities also cast `sprTrapScorchMark` along their firing lane (strictly clipped to floor)
    if (hasTrapScorch) {
      const scorchDef = this.sprites.getSprite('sprTrapScorchMark');
      const sLeft = scorchDef ? scorchDef.originX : 40;
      const sTop = scorchDef ? scorchDef.originY : 40;
      const sRight = scorchDef ? scorchDef.width - scorchDef.originX : 40;
      const sBot = scorchDef ? scorchDef.height - scorchDef.originY : 40;
      for (let i = 0; i < state.enemies.length; i++) {
        const e = state.enemies[i]!;
        if (e.defId !== 'fire_trap') continue;
        if (this.isOutsideView(e.x, e.y, 72, viewLeft, viewTop, w, h)) continue;
        const drawX = e.x + Math.cos(e.aimAngle) * 24;
        const drawY = e.y + Math.sin(e.aimAngle) * 24;
        ctx.save();
        if (
          clipCtxToWalkableTiles(
            ctx,
            map.tiles,
            map.width,
            map.height,
            ts,
            drawX - sLeft,
            drawY - sTop,
            drawX + sRight,
            drawY + sBot,
          )
        ) {
          this.sprites.draw(ctx, 'sprTrapScorchMark', drawX, drawY, {
            frame: 0,
            alpha: 0.65,
            pixelSnap,
          });
        }
        ctx.restore();
      }
    }
  }

  /**
   * Renders the pulsing emerald warning column down the 7-3 Palace carpet during
   * the Krunked Throne's Mega-Beam telegraph ('tell'). The active firing beam itself
   * is rendered as ONE cohesive multi-layer column in Layer 5 (`renderThroneMegaBeamColumn`).
   */
  private renderThroneBeamTelegraph(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
    alpha: number,
  ): void {
    for (let i = 0; i < state.enemies.length; i++) {
      const boss = state.enemies[i]!;
      if (boss.bossId !== 'nuclear_throne' || boss.hp <= 0) continue;
      if (boss.aiState !== 'tell' && boss.aiState !== 'fire') continue;

      const bPos = lerpPosSafe(boss.prevX, boss.prevY, boss.x, boss.y, alpha, 56);
      const bx = bPos.x;
      const by = bPos.y;
      const halfW = 22;
      const startY = by + 20;
      const maxH = Math.min(340, Math.max(120, state.map.height * (state.map.tileSize || TILE_SIZE) - startY - 16));
      const pulse = 0.5 + 0.5 * Math.sin(this.renderTimeSec * 24);

      ctx.save();
      if (boss.aiState === 'tell') {
        // Authentic Nuclear Throne 7-3 charge-up (part_4 00:10-00:11): keep crimson carpet clean!
        // Draw ONLY the bright spinning neon-green & white star flare right at the Throne's cannon mouth!
        const cx = Math.round(bx);
        const cy = Math.round(startY);
        const starR = Math.round(8 + pulse * 6);
        const rot = this.renderTimeSec * 9;
        for (let k = 0; k < 4; k++) {
          const ang = rot + (k * Math.PI) / 4;
          const dx = Math.cos(ang) * starR;
          const dy = Math.sin(ang) * starR;
          ctx.fillStyle = '#38e838';
          drawPixelLine(ctx, cx - dx, cy - dy, cx + dx, cy + dy, 3);
          ctx.fillStyle = '#e8ff90';
          drawPixelLine(ctx, cx - dx * 0.7, cy - dy * 0.7, cx + dx * 0.7, cy + dy * 0.7, 1);
        }
        ctx.fillStyle = '#38e838';
        drawPixelDisc(ctx, cx, cy, Math.round(5 + pulse * 3));
        ctx.fillStyle = '#ffffff';
        drawPixelDisc(ctx, cx, cy, Math.round(2 + pulse * 2));
      } else {
        // Firing phase: tight subtle emerald wash strictly inside the red carpet beneath the 22px beam column
        ctx.fillStyle = `rgba(28, 195, 72, ${(0.16 + 0.06 * pulse).toFixed(3)})`;
        ctx.fillRect(Math.round(bx - 15), Math.round(startY), 30, Math.round(maxH));
      }
      ctx.restore();
    }
  }

  /**
   * Renders the Krunked Throne Mega-Beam as ONE cohesive continuous multi-layer energy column
   * from the Throne muzzle down through all active `sprNothingBeam` projectiles:
   * dark-emerald crackling sheath -> bright emerald -> pulsing white-hot core + animated energy rings
   * + Throne emitter flare + carpet scorch decals + outward pixel sparks (ZERO striped lanes/rungs!).
   */
  private renderThroneMegaBeamColumn(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
    pixelSnap: boolean,
    alpha: number,
  ): void {
    let minY = Infinity;
    let maxY = -Infinity;
    let sumX = 0;
    let count = 0;
    let sampleAngle = Math.PI * 0.5;
    let sampleX = 0;
    let sampleY = 0;

    for (let i = 0; i < state.projectiles.length; i++) {
      const p = state.projectiles[i]!;
      if (p.sprite !== 'sprNothingBeam') continue;
      const pos = lerpPosSafe(p.prevX, p.prevY, p.x, p.y, alpha, 110);
      if (pos.y < minY) minY = pos.y;
      if (pos.y > maxY) maxY = pos.y;
      sumX += pos.x;
      sampleX = pos.x;
      sampleY = pos.y;
      sampleAngle = p.angle;
      count += 1;
    }

    let throneBoss: EnemyEntity | null = null;
    for (let i = 0; i < state.enemies.length; i++) {
      const e = state.enemies[i]!;
      if (e.bossId === 'nuclear_throne' && e.hp > 0) {
        throneBoss = e;
        break;
      }
    }

    const throneFiring = throneBoss !== null && throneBoss.aiState === 'fire';
    if (count === 0 && !throneFiring) return;

    let beamX: number;
    let topY: number;
    let botY: number;
    if (throneBoss) {
      const bPos = lerpPosSafe(throneBoss.prevX, throneBoss.prevY, throneBoss.x, throneBoss.y, alpha, 56);
      beamX = bPos.x;
      topY = bPos.y + 22;
      botY = count > 0 ? Math.max(topY + 40, maxY + 14) : topY + 160;
    } else {
      beamX = count > 0 ? sumX / count : sampleX;
      topY = minY - 12;
      botY = maxY + 12;
    }

    const ix = Math.round(beamX);
    const iTop = Math.round(topY - 4);
    const iBot = Math.round(botY);
    const beamH = Math.max(24, iBot - iTop);
    const t = this.renderTimeSec;
    const outerHalfW = 11; // Crisp uniform 22px vertical column matching 19_throne_beam.png!
    const bandHalfW = 9;
    const coreHalfW = 7;

    ctx.save();
    // 1. Razor-clean, straight, uniform-width vertical column (~22px wide):
    //    crisp #38e838 outer green edges -> bright #e8ff90 lime-white band -> blazing #ffffff center core!
    ctx.fillStyle = '#38e838';
    ctx.fillRect(ix - outerHalfW, iTop, outerHalfW * 2, beamH);
    ctx.fillStyle = '#e8ff90';
    ctx.fillRect(ix - bandHalfW, iTop, bandHalfW * 2, beamH);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(ix - coreHalfW, iTop, coreHalfW * 2, beamH);

    // 2. Unrotated sprNothingBeam core texture clipped strictly to column width (preserves rot=0 contract!)
    const beamRot = sampleAngle - Math.PI * 0.5;
    if (this.sprites.hasSprite('sprNothingBeam')) {
      const beamFrame = Math.floor(state.tick * 0.5);
      const stampY = throneBoss ? iTop + Math.min(beamH - 12, 24) : Math.round(sampleY);
      ctx.save();
      ctx.beginPath();
      ctx.rect(ix - outerHalfW, iTop, outerHalfW * 2, beamH);
      ctx.clip();
      this.sprites.draw(ctx, 'sprNothingBeam', ix, stampY, {
        frame: beamFrame,
        rotation: beamRot,
        alpha: 0.22,
        pixelSnap,
      });
      ctx.restore();
    }

    // 3. Crisp vertical center pulse streaks & hollow neon-green energy capsules matching 19_throne_beam.png
    const pulseX = ix + (((state.tick & 1) === 0) ? -2 : 2);
    ctx.fillStyle = '#f2ffd8';
    ctx.fillRect(pulseX, iTop + 2, 1, Math.max(1, beamH - 4));
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(ix - 1, iTop + 2, 2, Math.max(1, beamH - 4));

    const capSpacing = 36;
    const capScroll = Math.floor(wrapMod(t * 240, capSpacing));
    for (let dy = capScroll; dy < beamH - 10; dy += capSpacing) {
      const cy = iTop + dy;
      const laneIdx = Math.floor(dy / capSpacing);
      const cxOff = ((laneIdx * 7 + (state.tick >> 2)) % 9) - 4;
      ctx.fillStyle = '#58f038';
      ctx.fillRect(ix + cxOff - 2, cy, 4, 8);
      ctx.fillStyle = '#e8ff90';
      ctx.fillRect(ix + cxOff - 1, cy + 1, 2, 6);
    }

    // 4. Clean flush semicircular emitter mouth cap at iTop (NEVER wider than the 22px column!)
    if (throneBoss) {
      for (let dy = -outerHalfW; dy <= 0; dy++) {
        const span = Math.floor(Math.sqrt(Math.max(0, outerHalfW * outerHalfW - dy * dy)) + 0.35);
        ctx.fillStyle = '#38e838';
        ctx.fillRect(ix - span, iTop + dy, span * 2 + 1, 1);
      }
      for (let dy = -bandHalfW; dy <= 0; dy++) {
        const span = Math.floor(Math.sqrt(Math.max(0, bandHalfW * bandHalfW - dy * dy)) + 0.35);
        ctx.fillStyle = '#e8ff90';
        ctx.fillRect(ix - span, iTop + dy + 1, span * 2 + 1, 1);
      }
      for (let dy = -coreHalfW; dy <= 0; dy++) {
        const span = Math.floor(Math.sqrt(Math.max(0, coreHalfW * coreHalfW - dy * dy)) + 0.35);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(ix - span, iTop + dy + 2, span * 2 + 1, 1);
      }
      // Small bright lime center core dot right inside the emitter mouth (matches 19_throne_beam.png!)
      ctx.fillStyle = '#b8f538';
      ctx.fillRect(ix - 2, iTop - 1, 4, 4);
    }

    // 5. Crisp compact tapered leading edge at iBot (no oversized round blob!)
    ctx.fillStyle = '#38e838';
    ctx.fillRect(ix - bandHalfW, iBot, bandHalfW * 2, 2);
    ctx.fillStyle = '#e8ff90';
    ctx.fillRect(ix - coreHalfW, iBot, coreHalfW * 2, 1);

    // 6. Small crisp floating green & white pixel sparks drifting off both beam edges
    for (let s = 0; s < 10; s++) {
      const side = (s & 1) === 0 ? -1 : 1;
      const prog = wrapMod(t * (2.2 + (s % 3) * 0.5) + s * 0.19, 1);
      const sy = iTop + ((s * 31 + state.tick * 9) % Math.max(16, beamH));
      const sx = ix + side * (outerHalfW + 1 + Math.round(prog * 8));
      ctx.fillStyle = s % 3 === 0 ? '#ffffff' : '#58f038';
      ctx.fillRect(sx, Math.round(sy), s % 2 === 0 ? 2 : 1, 2);
    }
    ctx.restore();
  }

  private renderProjectile(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
    proj: ProjectileEntity,
    px: number,
    py: number,
    tick: number,
    pixelSnap: boolean,
    alpha: number,
  ): void {
    // 1. Melee Slash arcs (compensate negative originX on sprEnergySlash/sprLightningSlash + honor slot.meleeSwingSide!)
    if (proj.kind === 'melee_slash') {
      const lifeFrac = proj.maxLifeTicks > 0 ? proj.lifeTicks / proj.maxLifeTicks : 1;
      const reach = proj.meleeReach ?? 24;
      const arcRad = ((proj.meleeArcDeg ?? 110) * Math.PI) / 180;
      const slashName = proj.sprite || 'sprSlash';
      const slashDef = this.sprites.getSprite(slashName);
      // Clamp frame strictly to 0..2 so sprLightningSlash's 4th blank frame never flashes empty
      const slashFrame = Math.min(2, Math.max(0, Math.floor((1 - lifeFrac) * 3)));

      // Match swing flip side to the wielding slot's meleeSwingSide (NOT proj.id & 1!)
      let swingSide: 1 | -1 = this.meleeSwingSide;
      if (proj.team === 'player') {
        const w0 = state.player.weapons[0];
        const w1 = state.player.weapons[1];
        const activeSlot = state.player.weapons[state.player.activeSlot];
        const w0Match = Boolean(proj.weaponId && w0?.weaponId === proj.weaponId);
        const w1Match = Boolean(proj.weaponId && w1?.weaponId === proj.weaponId);
        if (w0Match && w1Match) {
          const picked = (w1?.lastFiredTick ?? -1) > (w0?.lastFiredTick ?? -1) ? w1 : w0;
          if (picked?.meleeSwingSide !== undefined) swingSide = picked.meleeSwingSide;
        } else if (w0Match && w0?.meleeSwingSide !== undefined) {
          swingSide = w0.meleeSwingSide;
        } else if (w1Match && w1?.meleeSwingSide !== undefined) {
          swingSide = w1.meleeSwingSide;
        } else if (activeSlot?.meleeSwingSide !== undefined) {
          swingSide = activeSlot.meleeSwingSide;
        } else {
          swingSide = this.meleeSwingSides[state.player.activeSlot];
        }
      } else {
        swingSide = (proj.id & 1) === 1 ? -1 : 1;
      }
      const flipSlashY = swingSide < 0;

      ctx.save();
      ctx.globalAlpha = Math.max(0.38, lifeFrac);
      let drawX = px;
      let drawY = py;
      let slashScale = reach / 18;
      if (slashDef && slashDef.originX <= 4 && slashDef.width >= 32) {
        // Nuclear Throne Steam slash sprites (48x48, ox=0 or -8, oy=24):
        // Compensate negative originX (e.g. sprEnergySlash/sprLightningSlash ox=-8) so arc hugs blade tip!
        slashScale = Math.max(0.9, Math.min(1.25, 0.94 + Math.max(0, reach - 24) * 0.014));
        const negOriginComp = slashDef.originX < 0 ? -slashDef.originX * slashScale : 0;
        const pullback = reach * 0.52 + negOriginComp;
        drawX = px - Math.cos(proj.angle) * pullback;
        drawY = py - Math.sin(proj.angle) * pullback;
      } else if (slashDef && slashDef.width > 0) {
        slashScale = Math.max(0.85, Math.min(1.5, reach / Math.max(18, slashDef.width * 0.85)));
      }

      const drewSlash = this.sprites.draw(ctx, slashName, drawX, drawY, {
        frame: slashFrame,
        rotation: proj.angle,
        flipY: flipSlashY,
        scaleX: slashScale,
        scaleY: slashScale,
        pixelSnap,
      });
      if (!drewSlash) {
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = Math.max(2, 4 * lifeFrac);
        ctx.beginPath();
        ctx.arc(
          Math.round(px - Math.cos(proj.angle) * (reach * 0.35)),
          Math.round(py - Math.sin(proj.angle) * (reach * 0.35)),
          reach * 0.75,
          proj.angle - arcRad * 0.5,
          proj.angle + arcRad * 0.5,
        );
        ctx.stroke();
      }
      ctx.restore();
      return;
    }

    // 2. Horror Rad Beam: dynamically scaled by proj.radius; Horror B-Skin draws purple sprHorrorBBullet beam!
    if (proj.kind === 'rad_beam') {
      const radiusScale = Math.max(0.75, Math.min(1.55, proj.radius / 5.5));
      const useHorrorBBeam =
        proj.team === 'player' && state.player.mutant === 'horror' && state.player.skin === 'b';
      const beamSpr =
        useHorrorBBeam && this.sprites.hasSprite('sprHorrorBBullet')
          ? 'sprHorrorBBullet'
          : 'sprHorrorBullet';
      const wakeDark = useHorrorBBeam ? '#4a1478' : '#0e4d26';
      const wakeBright = useHorrorBBeam ? '#b838ff' : '#38d848';
      const coreDark = useHorrorBBeam ? '#2e0c4e' : '#0d361d';
      const tailLen = Math.round(12 + proj.radius * 2.2);
      const tx = px - Math.cos(proj.angle) * tailLen;
      const ty = py - Math.sin(proj.angle) * tailLen;

      ctx.save();
      // Crisp 1x integer-pixel stepped wake behind the rad projectile (purple for Horror B, emerald for Horror A / Enemy Horror)
      ctx.fillStyle = wakeDark;
      drawPixelLine(ctx, tx, ty, px, py, Math.max(3, Math.round(proj.radius * 1.3)));
      ctx.fillStyle = wakeBright;
      drawPixelLine(ctx, tx, ty, px, py, Math.max(2, Math.round(proj.radius * 0.9)));
      ctx.fillStyle = '#ffffff';
      drawPixelLine(ctx, lerp(tx, px, 0.35), lerp(ty, py, 0.35), px, py, Math.max(1, Math.round(proj.radius * 0.4)));

      const drewHorror = this.sprites.draw(ctx, beamSpr, px, py, {
        frame: Math.floor((tick + proj.id) * 0.5),
        rotation: proj.angle,
        scaleX: radiusScale,
        scaleY: radiusScale,
        pixelSnap,
      });
      if (!drewHorror) {
        const coreR = Math.max(3, Math.round(proj.radius * 0.85));
        ctx.fillStyle = coreDark;
        drawPixelDisc(ctx, px, py, coreR + 1);
        ctx.fillStyle = wakeBright;
        drawPixelDisc(ctx, px, py, coreR);
        ctx.fillStyle = '#ffffff';
        drawPixelDisc(ctx, px, py, Math.max(1, Math.round(coreR * 0.5)));
      }
      ctx.restore();
      return;
    }

    // 3. Hitscan Lasers & Lightning: Crisp 1x pixel-stepped color-accurate beam + pure-white core
    //    (red default player, cyan Ion Cannon, neon-green Ultra, pink enemy, purple Cursed Caves enemy!)
    if (proj.kind === 'laser' || proj.kind === 'enemy_laser' || proj.kind === 'lightning') {
      const lifeFrac = proj.maxLifeTicks > 0 ? Math.max(0.2, proj.lifeTicks / proj.maxLifeTicks) : 1;
      let ox: number;
      let oy: number;
      if (proj.beamOriginX !== undefined && proj.beamOriginY !== undefined) {
        ox = proj.beamOriginX;
        oy = proj.beamOriginY;
      } else {
        let tailLen = proj.kind === 'lightning' ? 24 : 26;
        if (proj.team === 'player') {
          const distFromPlayer = Math.hypot(px - state.player.x, py - state.player.y);
          tailLen = Math.max(4, Math.min(tailLen, distFromPlayer - 6));
        }
        ox = px - Math.cos(proj.angle) * tailLen;
        oy = py - Math.sin(proj.angle) * tailLen;
      }

      const isIonCannon = proj.weaponId === 'ion_cannon';
      const isHeavyLaser = proj.weaponId === 'laser_cannon' || isIonCannon;

      ctx.save();
      if (proj.kind === 'lightning') {
        const perpX = -Math.sin(proj.angle);
        const perpY = Math.cos(proj.angle);
        const j1 = Math.sin(tick * 1.7 + proj.id * 3.1) * 3.5;
        const j2 = Math.cos(tick * 2.1 + proj.id * 1.9) * 3.5;
        const m1x = lerp(ox, px, 0.35) + perpX * j1;
        const m1y = lerp(oy, py, 0.35) + perpY * j1;
        const m2x = lerp(ox, px, 0.7) + perpX * j2;
        const m2y = lerp(oy, py, 0.7) + perpY * j2;
        ctx.fillStyle = '#58d8ff';
        drawPixelLine(ctx, ox, oy, m1x, m1y, 3);
        drawPixelLine(ctx, m1x, m1y, m2x, m2y, 3);
        drawPixelLine(ctx, m2x, m2y, px, py, 3);
        ctx.fillStyle = '#ffffff';
        drawPixelLine(ctx, ox, oy, m1x, m1y, 1);
        drawPixelLine(ctx, m1x, m1y, m2x, m2y, 1);
        drawPixelLine(ctx, m2x, m2y, px, py, 1);
      } else {
        // Color-accurate outer beam + solid pure-white inner core (#ffffff)
        const outerColor = resolveLaserColor({
          kind: proj.kind,
          team: proj.team,
          weaponId: proj.weaponId,
          isUltra: proj.isUltra,
          sourceCause: proj.sourceCause,
          sourceSprite: proj.sourceSprite,
          sprite: proj.sprite,
          biome: state.biome,
          areaCode: state.areaCode,
        });
        const baseOuter = isHeavyLaser ? 8 : 6;
        const outerW = Math.max(2, Math.round(baseOuter * (0.45 + 0.55 * lifeFrac)));
        const coreW = outerW >= 5 ? Math.max(2, outerW - 2) : Math.max(1, outerW - 2);

        ctx.fillStyle = outerColor;
        drawPixelLine(ctx, ox, oy, px, py, outerW);

        ctx.fillStyle = '#ffffff';
        drawPixelLine(ctx, ox, oy, px, py, coreW);

        // Crisp muzzle origin spark
        const ix = Math.round(px);
        const iy = Math.round(py);
        ctx.fillStyle = '#ffffff';
        drawPixelDisc(ctx, Math.round(ox), Math.round(oy), Math.max(1, Math.round(2.5 * lifeFrac)));

        // Iconic pure-white crisp circular/cloud pixel impact splash at the laser terminus!
        const splashR = Math.max(2, Math.round((isHeavyLaser ? 8 : 6) * (0.35 + 0.65 * lifeFrac)));
        const h1 = ((proj.id * 37) % 5) - 2;
        const h2 = ((proj.id * 73) % 5) - 2;
        ctx.fillStyle = '#ffffff';
        drawPixelDisc(ctx, ix, iy, splashR);
        if (splashR >= 3) {
          drawPixelDisc(ctx, ix - Math.round(splashR * 0.65) + h1, iy + h2, Math.max(2, Math.round(splashR * 0.68)));
          drawPixelDisc(ctx, ix + Math.round(splashR * 0.65) - h2, iy - h1, Math.max(2, Math.round(splashR * 0.62)));
          drawPixelDisc(ctx, ix + h2, iy - Math.round(splashR * 0.55), Math.max(2, Math.round(splashR * 0.58)));
        }
        // Tiny crisp white impact flecks flaking off the cloud
        if (lifeFrac > 0.35) {
          ctx.fillRect(ix - splashR - 2, iy + h1, 2, 1);
          ctx.fillRect(ix + splashR + 1, iy - h2, 2, 1);
          ctx.fillRect(ix + h1, iy - splashR - 2, 1, 2);
        }
      }
      ctx.restore();
      return;
    }

    // 3b. Captain's glowing tracking blue plasma orb (`sprLastBall`), Scrapyard wall flames (`sprTrapFire`),
    //     and Mom / Frog drifting toxic clouds (`sprFrogGas`)
    if (proj.sprite === 'sprLastBall') {
      ctx.save();
      const pulseR = Math.round(13 + Math.sin(this.renderTimeSec * 18 + proj.id) * 2);
      ctx.fillStyle = 'rgba(40, 120, 255, 0.28)';
      drawPixelDisc(ctx, px, py, pulseR);
      ctx.fillStyle = '#78ecff';
      drawPixelRing(ctx, px, py, pulseR, 1, 4, (tick + proj.id) & 7);
      const drewBall = this.sprites.draw(ctx, 'sprLastBall', px, py, {
        frame: Math.floor((tick + proj.id) * 0.45),
        pixelSnap,
      });
      if (!drewBall) {
        ctx.fillStyle = '#2878ff';
        drawPixelDisc(ctx, px, py, 10);
        ctx.fillStyle = '#78ecff';
        drawPixelDisc(ctx, px, py, 6);
        ctx.fillStyle = '#ffffff';
        drawPixelDisc(ctx, px, py, 3);
      }
      ctx.restore();
      return;
    }

    if (proj.sprite === 'sprTrapFire') {
      ctx.save();
      const drewFlame = this.sprites.draw(ctx, 'sprTrapFire', px, py, {
        frame: Math.floor((tick + proj.id) * 0.55),
        rotation: proj.angle,
        pixelSnap,
      });
      if (!drewFlame) {
        ctx.fillStyle = '#ff6818';
        drawPixelDisc(ctx, px, py, Math.max(4, Math.round(proj.radius)));
        ctx.fillStyle = '#fff080';
        drawPixelDisc(ctx, px, py, Math.max(2, Math.round(proj.radius * 0.55)));
      }
      ctx.restore();
      return;
    }

    if (proj.sprite === 'sprFrogGas') {
      const lifeFrac = proj.maxLifeTicks > 0 ? Math.max(0.15, proj.lifeTicks / proj.maxLifeTicks) : 1;
      ctx.save();
      const gasAlpha = Math.min(0.88, lifeFrac * 1.6);
      const drewGas = this.sprites.draw(ctx, 'sprFrogGas', px, py, {
        frame: Math.floor((tick + proj.id) * 0.22),
        alpha: gasAlpha,
        pixelSnap,
      });
      if (!drewGas) {
        ctx.globalAlpha = gasAlpha;
        ctx.fillStyle = '#48c834';
        drawPixelDisc(ctx, px, py, Math.max(5, Math.round(proj.radius)));
        ctx.fillStyle = '#a8ff60';
        drawPixelDisc(ctx, px - 1, py - 1, Math.max(3, Math.round(proj.radius * 0.55)));
      }
      ctx.restore();
      return;
    }

    // 4. Crisp 1x integer-pixel motion trails for fast player kinetic/bolt/rocket rounds (ZERO blurry glow blobs!)
    const spd = Math.hypot(proj.vx, proj.vy);
    if (spd > 1.2) {
      const ageTicks = Math.max(0.35, proj.maxLifeTicks - proj.lifeTicks + alpha);
      const dirX = proj.vx / spd;
      const dirY = proj.vy / spd;

      let desiredLen = 0;
      let trailColor = '';
      let trailWidth = 1;

      switch (proj.kind) {
        case 'bullet':
        case 'heavy_bullet':
        case 'shell':
        case 'slug':
        case 'flak':
          desiredLen = Math.min(14, Math.max(5, spd * 0.85));
          trailColor = '#ffe066';
          trailWidth = proj.kind === 'heavy_bullet' || proj.kind === 'slug' ? 2 : 1;
          break;
        case 'bolt':
        case 'splinter':
        case 'toxic_bolt':
        case 'seeking_bolt':
          desiredLen = Math.min(20, Math.max(8, spd * 1.0));
          trailColor = proj.kind === 'toxic_bolt' ? '#58e868' : '#a8ff9e';
          trailWidth = 1;
          break;
        case 'idpd_bullet':
          desiredLen = Math.min(14, Math.max(6, spd * 0.9));
          trailColor = '#60b8ff';
          trailWidth = 1;
          break;
        case 'rocket':
        case 'nuke':
        case 'boss_missile':
          desiredLen = Math.min(12, Math.max(5, spd * 1.0));
          trailColor = '#ff9838';
          trailWidth = 2;
          break;
        default:
          break;
      }

      if (desiredLen > 0 && trailColor) {
        const len = Math.min(desiredLen, spd * ageTicks);
        ctx.save();
        ctx.fillStyle = trailColor;
        if (pixelSnap) {
          drawPixelLine(ctx, px - dirX * len, py - dirY * len, px, py, trailWidth);
        } else {
          ctx.translate(px, py);
          drawPixelLine(ctx, -dirX * len, -dirY * len, 0, 0, trailWidth);
        }
        ctx.restore();
      }
    }

    // 5. Spinning thrown Chicken weapons (fast tumbling rotation + crisp motion glint!)
    let spriteRotation = proj.angle;
    if (proj.kind === 'thrown_weapon') {
      const spinDir = proj.vx >= 0 ? 1 : -1;
      spriteRotation = proj.angle + (tick + alpha) * 0.72 * spinDir;
      ctx.save();
      ctx.globalAlpha = 0.45;
      ctx.fillStyle = '#ffe896';
      drawPixelRing(ctx, px, py, Math.max(5, Math.round(proj.radius + 1)), 1, 5, (tick * 2) & 7);
      ctx.restore();
    }

    // 5b. High-threat enemy projectile silhouette separation in dense bullet hell
    const isHighThreatOrb =
      proj.team === 'enemy' && (proj.kind === 'enemy_plasma' || proj.kind === 'boss_orb');
    const isScorpionOrHeavyEnemy =
      proj.team === 'enemy' &&
      proj.kind === 'enemy_bullet' &&
      (proj.sprite === 'sprScorpionBullet' || proj.radius >= 3.5);
    const hasSprite = Boolean(proj.sprite && this.sprites.hasSprite(proj.sprite));
    if (hasSprite && (isHighThreatOrb || isScorpionOrHeavyEnemy)) {
      const ix = Math.round(px);
      const iy = Math.round(py);
      const sepR = Math.max(3, Math.round(proj.radius) + 1);
      ctx.save();
      ctx.fillStyle = '#0c0612';
      ctx.globalAlpha = isHighThreatOrb ? 0.78 : 0.62;
      drawPixelRing(ctx, ix, iy, sepR, 1);
      ctx.restore();
    }

    const drew = proj.sprite
      ? this.sprites.draw(ctx, proj.sprite, px, py, {
          frame: Math.floor(tick * 0.4),
          rotation: spriteRotation,
          pixelSnap,
        })
      : false;

    if (drew && isHighThreatOrb && ((tick + proj.id) & 1) === 0) {
      const ix = Math.round(px);
      const iy = Math.round(py);
      const rimR = Math.max(4, Math.round(proj.radius) + 1);
      ctx.save();
      ctx.fillStyle = '#dcffe8';
      ctx.globalAlpha = 0.82;
      ctx.fillRect(ix - rimR, iy, 1, 1);
      ctx.fillRect(ix + rimR, iy, 1, 1);
      ctx.fillRect(ix, iy - rimR, 1, 1);
      ctx.fillRect(ix, iy + rimR, 1, 1);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(ix, iy, 1, 1);
      ctx.restore();
    }

    if (!drew) {
      const r = Math.max(2, Math.round(proj.radius));
      ctx.save();
      const x = pixelSnap ? Math.round(px) : px;
      const y = pixelSnap ? Math.round(py) : py;
      ctx.translate(x, y);
      // Crisp 1px dark outer pixel disc contour so every projectile pops on bright & dark floors alike
      ctx.fillStyle = '#0c0712';
      drawPixelDisc(ctx, 0, 0, r + 1);
      ctx.fillStyle =
        proj.team === 'enemy'
          ? '#ff3847'
          : proj.kind === 'plasma'
            ? '#47ff66'
            : proj.kind === 'idpd_bullet'
              ? '#4aa3ff'
              : proj.kind === 'bolt' || proj.kind === 'seeking_bolt'
                ? '#78ff84'
                : '#ffcf4d';
      drawPixelDisc(ctx, 0, 0, r);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(-1, -1, 2, 2);
      ctx.restore();
    }
  }

  private renderSmokePuffs(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  ): void {
    if (this.smokePuffs.length === 0) return;
    ctx.save();
    for (let i = 0; i < this.smokePuffs.length; i++) {
      const sp = this.smokePuffs[i]!;
      const t = 1 - Math.max(0, Math.min(1, sp.life / Math.max(1, sp.maxLife)));
      const peakR = Math.max(2, Math.min(5, Math.round(sp.endR * 0.56)));
      const shrink = t < 0.16 ? 0.65 + (t / 0.16) * 0.35 : Math.max(0, 1 - (t - 0.16) / 0.84);
      const r = Math.round(peakR * shrink);
      if (r < 1) continue;
      // Stepped alpha dissipation so puff clusters drift away crisply without obscuring action
      ctx.globalAlpha = t < 0.42 ? 0.82 : t < 0.72 ? 0.56 : 0.32;
      const seed = (i * 13 + Math.round(sp.startR * 7)) & 255;
      if (t < 0.28) {
        drawPixelPuffCluster(ctx, sp.x, sp.y, r, '#4d3b38', '#786058', '#d4a678', seed);
      } else {
        drawPixelPuffCluster(ctx, sp.x, sp.y, r, '#3f383e', '#625960', '#968b8e', seed);
      }
    }
    ctx.restore();
  }

  private renderImpactStars(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  ): void {
    if (this.impactStars.length === 0) return;
    ctx.save();
    ctx.globalAlpha = 1;
    for (let i = 0; i < this.impactStars.length; i++) {
      const st = this.impactStars[i]!;
      const frac = Math.max(0, Math.min(1, st.life / Math.max(0.1, st.maxLife)));
      const r = Math.max(2, Math.round(st.radius * (0.45 + 0.55 * frac)));
      const ix = Math.round(st.x);
      const iy = Math.round(st.y);

      const diagR = Math.max(1, Math.round(r * 0.56));
      for (let k = 0; k < 4; k++) {
        const a = st.angle + (k * Math.PI) / 2;
        const ex = ix + Math.cos(a) * r;
        const ey = iy + Math.sin(a) * r;
        ctx.fillStyle = '#120b18';
        drawPixelLine(ctx, ix, iy, ex, ey, 3);
      }
      for (let k = 0; k < 4; k++) {
        const a = st.angle + (k * Math.PI) / 2;
        const ex = ix + Math.cos(a) * r;
        const ey = iy + Math.sin(a) * r;
        ctx.fillStyle = st.color;
        drawPixelLine(ctx, ix, iy, ex, ey, 1);
        if (frac > 0.45 && r >= 5) {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(Math.round(ix + Math.cos(a) * (r + 2)), Math.round(iy + Math.sin(a) * (r + 2)), 1, 1);
        }
      }
      if (diagR >= 2) {
        ctx.fillStyle = frac > 0.55 ? '#ffffff' : st.color;
        for (let k = 0; k < 4; k++) {
          const da = st.angle + Math.PI / 4 + (k * Math.PI) / 2;
          drawPixelLine(ctx, ix, iy, ix + Math.cos(da) * diagR, iy + Math.sin(da) * diagR, 1);
        }
      }
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(ix - 1, iy - 1, 3, 3);
    }
    ctx.restore();
  }

  /**
   * Screen-space visceral juice:
   * - Low-HP crimson heartbeat vignette (double-beat lub-dub pulse, crisp 1x strips!)
   * - Crisp damage impact border flash
   * - Brief explosion blast sheen & portal warp edge pull
   */
  private renderScreenEffects(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
    w: number,
    h: number,
  ): void {
    const player = state.player;

    // 1. Low-HP crimson heartbeat vignette pulse (NEVER trigger for full 2/2 HP Melting!)
    const lowHp =
      player.alive &&
      player.hp > 0 &&
      player.hp < player.maxHp &&
      (player.hp <= 2 || player.hp / Math.max(1, player.maxHp) <= 0.28);
    if (lowHp) {
      // Double-beat "lub-dub" cardiac waveform (~1.35 Hz)
      const cycle = wrapMod(this.renderTimeSec * 1.35, 1);
      const beat1 = Math.exp(-Math.pow((cycle - 0.12) * 11, 2));
      const beat2 = 0.72 * Math.exp(-Math.pow((cycle - 0.28) * 12, 2));
      const pulse = 0.28 + 0.72 * Math.max(beat1, beat2);
      const severity = player.hp <= 1 ? 1.0 : 0.72;
      const edgeAlpha = 0.26 * pulse * severity;

      ctx.save();
      const layers = [
        { thick: 8, a: edgeAlpha * 0.35 },
        { thick: 4, a: edgeAlpha * 0.55 },
        { thick: 2, a: edgeAlpha * 0.95 },
      ];
      for (let i = 0; i < layers.length; i++) {
        const l = layers[i]!;
        ctx.fillStyle = `rgba(215, 20, 38, ${l.a.toFixed(3)})`;
        ctx.fillRect(0, 0, w, l.thick);
        ctx.fillRect(0, h - l.thick, w, l.thick);
        ctx.fillRect(0, l.thick, l.thick, h - l.thick * 2);
        ctx.fillRect(w - l.thick, l.thick, l.thick, h - l.thick * 2);
      }
      ctx.restore();
    }

    // 2. Crisp 2-frame player damage border flash
    if (this.screenHurtFlashTicks > 0) {
      const frac = Math.min(1, this.screenHurtFlashTicks / 3.2);
      ctx.save();
      ctx.fillStyle =
        frac > 0.65
          ? `rgba(255, 225, 225, ${(0.34 * frac).toFixed(3)})`
          : `rgba(255, 36, 52, ${(0.42 * frac).toFixed(3)})`;
      const t = 4;
      ctx.fillRect(0, 0, w, t);
      ctx.fillRect(0, h - t, w, t);
      ctx.fillRect(0, t, t, h - t * 2);
      ctx.fillRect(w - t, t, t, h - t * 2);
      ctx.restore();
    }

    // 3. Subtle blast flash sheen on huge explosions
    if (this.screenBlastFlashTicks > 0) {
      const frac = Math.min(1, this.screenBlastFlashTicks / 3);
      ctx.save();
      ctx.fillStyle = `rgba(255, 232, 175, ${(0.08 * frac).toFixed(3)})`;
      ctx.fillRect(0, 0, w, h);
      ctx.restore();
    }

    // 4. In-world portal pull-in suction edge vignette (ticksIn < PORTAL_PULL_TICKS).
    // Stays light while loose weapons/pickups/chests visibly swirl into the vortex, then tightens
    // cleanly over the final 10 ticks into the full-screen inter-world warp beat rendered by hud.ts!
    const suppressPortalBorder =
      state.phase === 'mutation_select' ||
      state.phase === 'ultra_select' ||
      state.phase === 'game_over' ||
      state.phase === 'victory_throne';
    if (state.portal.active && state.portal.entered && !suppressPortalBorder) {
      const ticksIn = Math.max(state.portal.enterTicks || 0, state.portalTransitionTicks || 0);
      if (ticksIn < PORTAL_PULL_TICKS) {
        const pullFrac = Math.min(1, Math.max(0, ticksIn) / Math.max(1, PORTAL_PULL_TICKS));
        const closingStart = PORTAL_PULL_TICKS - 10;
        const closeFrac =
          ticksIn >= closingStart
            ? Math.min(1, (ticksIn - closingStart) / 10)
            : 0;
        const border = Math.round(3 + pullFrac * 5 + closeFrac * 18);
        const target = state.portal.targetArea;
        const borderRgb =
          target === 'vault'
            ? '24, 150, 72'
            : target === '$$$'
              ? '215, 170, 38'
              : target === '1-?' || target === 'hq-1' || target === 'hq-2' || target === 'hq-3'
                ? '30, 102, 195'
                : '110, 32, 185';
        ctx.save();
        ctx.fillStyle = `rgba(${borderRgb}, ${(0.18 + pullFrac * 0.22 + closeFrac * 0.42).toFixed(3)})`;
        ctx.fillRect(0, 0, w, border);
        ctx.fillRect(0, h - border, w, border);
        ctx.fillRect(0, border, border, h - border * 2);
        ctx.fillRect(w - border, border, border, h - border * 2);
        ctx.restore();
      }
    }
  }

  private renderMuzzleFlashes(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  ): void {
    if (this.muzzleFlashes.length === 0) return;
    ctx.save();
    // Pure crisp opaque 1x pixel muzzle flash discs & spikes (ZERO blurry lighter blobs!)
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    for (let i = 0; i < this.muzzleFlashes.length; i++) {
      const mf = this.muzzleFlashes[i]!;
      const frac = Math.max(0, Math.min(1, mf.life / Math.max(0.1, mf.maxLife)));
      const cosA = Math.cos(mf.angle);
      const sinA = Math.sin(mf.angle);
      const perpX = -sinA;
      const perpY = cosA;
      const tipX = Math.round(mf.x + cosA * Math.round(3 * frac));
      const tipY = Math.round(mf.y + sinA * Math.round(3 * frac));
      const discR = Math.max(2, Math.round(Math.min(5, mf.radius * 0.4) * frac));
      const tongueLen = Math.max(3, Math.round((mf.radius * 0.68) * frac));
      const wingLen = Math.max(2, Math.round((mf.radius * 0.44) * frac));
      const backLen = Math.max(1, Math.round(2.5 * frac));

      // Crisp Vlambeer 1x pixel-stepped 4-point muzzle-flash star (forward spike + swept cross wings)
      ctx.fillStyle = frac > 0.62 ? '#ffffff' : normalizeOpaqueGlowColor(mf.color);
      drawPixelDisc(ctx, tipX, tipY, discR);
      drawPixelLine(ctx, tipX, tipY, tipX + cosA * tongueLen, tipY + sinA * tongueLen, frac > 0.45 ? 2 : 1);
      drawPixelLine(
        ctx,
        tipX - perpX * wingLen - cosA,
        tipY - perpY * wingLen - sinA,
        tipX + perpX * wingLen - cosA,
        tipY + perpY * wingLen - sinA,
        1,
      );
      drawPixelLine(ctx, tipX, tipY, tipX - cosA * backLen, tipY - sinA * backLen, 1);

      ctx.fillStyle = frac > 0.5 ? '#ffffff' : mf.coreColor;
      ctx.fillRect(tipX - 1, tipY - 1, 3, 3);
      if (frac > 0.45) {
        drawPixelLine(ctx, tipX, tipY, tipX + cosA * Math.max(2, Math.round(tongueLen * 0.62)), tipY + sinA * Math.max(2, Math.round(tongueLen * 0.62)), 1);
      }
    }
    ctx.restore();
  }

  private renderShockwaves(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  ): void {
    if (this.shockwaves.length === 0) return;
    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    for (let i = 0; i < this.shockwaves.length; i++) {
      const sw = this.shockwaves[i]!;
      const t = 1 - Math.max(0, Math.min(1, sw.life / Math.max(0.1, sw.maxLife)));
      const ease = 1 - (1 - t) * (1 - t);
      const r = Math.max(2, Math.round(sw.startR + (sw.endR - sw.startR) * ease));
      const ix = Math.round(sw.x);
      const iy = Math.round(sw.y);

      if (sw.isExplosion) {
        // Crisp pixel-stepped fiery/dust puff clusters capped cleanly so blasts pop without burying bosses
        const lowerCol = sw.color.toLowerCase();
        const isPlasma = lowerCol === '#55ff66';
        const isIdpd = lowerCol === '#4ca6ff';
        const isBlood = lowerCol === '#cc2222';
        const seed = (ix * 31 + iy * 17) & 255;
        const effR = Math.min(26, Math.max(8, sw.endR));
        const lobeCount = 6;
        const spread = Math.round(effR * (0.28 + t * 0.56));
        if (t < 0.24) {
          ctx.globalAlpha = 1;
          const flashR = Math.max(3, Math.min(11, Math.round(effR * (0.34 + t * 0.62))));
          const rimCol = isPlasma ? '#98ff98' : isIdpd ? '#9ce6ff' : isBlood ? '#ff9494' : '#ffe888';
          drawPixelPuffCluster(ctx, ix, iy, flashR, rimCol, '#ffffff', '#ffffff', seed);
          for (let k = 0; k < lobeCount; k++) {
            const ang = (k / lobeCount) * Math.PI * 2 + (seed % 7) * 0.4;
            const lx = ix + Math.cos(ang) * spread * 0.68;
            const ly = iy + Math.sin(ang) * spread * 0.68;
            drawPixelPuffCluster(ctx, lx, ly, Math.max(2, Math.round(flashR * 0.55)), rimCol, '#ffffff', null, seed + k);
          }
        } else if (t < 0.58) {
          ctx.globalAlpha = 0.94;
          const subT = (t - 0.24) / 0.34;
          const fireR = Math.max(3, Math.min(9, Math.round(effR * (0.44 - subT * 0.14))));
          const outerCol = isPlasma ? '#1f9e3e' : isIdpd ? '#1f64d6' : isBlood ? '#8f1824' : '#c83e10';
          const midCol = isPlasma ? '#66ff62' : isIdpd ? '#68ceff' : isBlood ? '#f04048' : '#ff9c22';
          const hiCol = isPlasma ? '#dcffc8' : isIdpd ? '#ddf8ff' : isBlood ? '#ffc0a8' : '#fff08a';
          const sootOuter = isPlasma ? '#1c3b26' : isIdpd ? '#1a2e4a' : '#3a2d30';
          const sootMid = isPlasma ? '#2e633c' : isIdpd ? '#2c4d78' : '#5e4948';
          for (let k = 0; k < lobeCount; k++) {
            const ang = (k / lobeCount) * Math.PI * 2 + (seed % 11) * 0.35 + 0.32;
            const sx = ix + Math.cos(ang) * spread * 0.98;
            const sy = iy + Math.sin(ang) * spread * 0.98;
            drawPixelPuffCluster(ctx, sx, sy, Math.max(2, Math.round(fireR * 0.58)), sootOuter, sootMid, outerCol, seed + k * 3);
          }
          for (let k = 0; k < lobeCount; k++) {
            const ang = (k / lobeCount) * Math.PI * 2 + (seed % 7) * 0.4;
            const fx = ix + Math.cos(ang) * spread * 0.54;
            const fy = iy + Math.sin(ang) * spread * 0.54;
            const lr = Math.max(2, Math.round(fireR * (0.64 + ((k + seed) % 3) * 0.12)));
            drawPixelPuffCluster(ctx, fx, fy, lr, outerCol, midCol, subT < 0.65 ? hiCol : null, seed + k);
          }
          if (subT < 0.48) {
            drawPixelPuffCluster(ctx, ix, iy, Math.max(2, Math.round(fireR * 0.64)), midCol, hiCol, '#ffffff', seed + 9);
          }
        } else {
          // Dispersing wispy stepped ash & glowing spark embers that leave silhouettes crisp behind them
          const subT = (t - 0.58) / 0.42;
          const smokeR = Math.min(6, Math.round(Math.max(0, effR * 0.30 * (1 - subT * 0.85))));
          const sootOuter = isPlasma ? '#1e3e29' : isIdpd ? '#1d324d' : isBlood ? '#421e24' : '#3b3034';
          const sootMid = isPlasma ? '#346944' : isIdpd ? '#345882' : isBlood ? '#6a2e36' : '#635356';
          const emberHi = isPlasma ? '#7cff70' : isIdpd ? '#7cd8ff' : isBlood ? '#ff6458' : '#ffa83a';
          ctx.globalAlpha = subT < 0.45 ? 0.68 : subT < 0.78 ? 0.44 : 0.24;
          if (smokeR >= 1) {
            for (let k = 0; k < lobeCount; k++) {
              const ang = (k / lobeCount) * Math.PI * 2 + (seed % 11) * 0.35;
              const sx = ix + Math.cos(ang) * spread * 0.96;
              const sy = iy + Math.sin(ang) * spread * 0.96 - subT * 3;
              const lr = Math.max(1, Math.round(smokeR * (0.68 + (k % 2) * 0.28)));
              drawPixelPuffCluster(ctx, sx, sy, lr, sootOuter, sootMid, subT < 0.55 ? emberHi : null, seed + k * 5);
            }
          }
        }
      } else {
        // Non-explosion utility shockwave (level-up, melee deflect, corpse impact): crisp 1px pixel ring!
        ctx.globalAlpha = 1;
        ctx.fillStyle = sw.color;
        drawPixelRing(ctx, ix, iy, r, 1, 5, Math.floor(t * 12));
        if (r > 6 && t < 0.45) {
          ctx.fillStyle = '#ffffff';
          drawPixelRing(ctx, ix, iy, Math.max(3, Math.round(r * 0.85)), 1, 8, Math.floor(t * 15));
        }
      }
    }
    ctx.restore();
  }

  /**
   * Subtle 1x pixel-stepped perimeter atmosphere grading per biome (zero blurry radial gradients,
   * leaving the center combat zone razor-crisp for figure-ground clarity).
   */
  private renderBiomeAtmosphereGrade(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    biome: BiomeId,
    w: number,
    h: number,
    isSteam: boolean,
  ): void {
    const scale = isSteam ? 0.35 : 1;
    let rgb = '';
    let baseAlpha = 0;
    let topHeat = false;

    switch (biome) {
      case 'desert':
        rgb = '255, 194, 88';
        baseAlpha = 0.055;
        topHeat = true;
        break;
      case 'sewers':
      case 'pizza_sewers':
        rgb = '12, 54, 34';
        baseAlpha = 0.14;
        break;
      case 'scrapyard':
        rgb = '32, 44, 58';
        baseAlpha = 0.13;
        break;
      case 'caves':
      case 'cursed_caves':
        rgb = biome === 'cursed_caves' ? '48, 12, 56' : '30, 12, 54';
        baseAlpha = 0.14;
        break;
      case 'frozen_city':
        rgb = '32, 72, 128';
        baseAlpha = 0.13;
        break;
      case 'labs':
        rgb = '6, 26, 36';
        baseAlpha = 0.15;
        break;
      case 'palace':
      case 'vault':
        rgb = '16, 6, 20';
        baseAlpha = 0.17;
        break;
      default:
        return;
    }

    const a0 = baseAlpha * scale;
    if (a0 < 0.01) return;
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    if (topHeat) {
      ctx.fillStyle = `rgba(${rgb}, ${(a0 * 0.45).toFixed(3)})`;
      ctx.fillRect(0, 0, w, 24);
      ctx.fillStyle = `rgba(${rgb}, ${(a0 * 0.72).toFixed(3)})`;
      ctx.fillRect(0, 0, w, 10);
      ctx.fillStyle = `rgba(218, 144, 58, ${(a0 * 0.55).toFixed(3)})`;
      ctx.fillRect(0, h - 6, w, 6);
    } else {
      if (biome === 'scrapyard' && !isSteam) {
        ctx.fillStyle = 'rgba(28, 38, 52, 0.05)';
        ctx.fillRect(0, 0, w, h);
      } else if (biome === 'palace' && !isSteam) {
        ctx.fillStyle = 'rgba(12, 4, 16, 0.06)';
        ctx.fillRect(0, 0, w, h);
      }
      const strips: ReadonlyArray<[number, number]> = [
        [16, a0 * 0.22],
        [8, a0 * 0.38],
        [3, a0 * 0.58],
      ];
      for (let i = 0; i < strips.length; i++) {
        const [thick, sa] = strips[i]!;
        ctx.fillStyle = `rgba(${rgb}, ${sa.toFixed(3)})`;
        ctx.fillRect(0, 0, w, thick);
        ctx.fillRect(0, h - thick, w, thick);
        ctx.fillRect(0, thick, thick, h - thick * 2);
        ctx.fillRect(w - thick, thick, thick, h - thick * 2);
      }
    }
    ctx.restore();
  }

  /**
   * Subtle deterministic screen-space biome ambient particles with zero per-frame allocations:
   * desert dust motes, sewer drips & floor ripples, scrapyard rain & floor splashes,
   * cave amethyst/cyan sparkles, frozen dual-depth snowflakes & ice glints, lab sparks, palace rad embers.
   */
  private renderBiomeAmbientParticles(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    map: WorldMap,
    viewLeft: number,
    viewTop: number,
    w: number,
    h: number,
  ): void {
    const biome = map.biome;
    const ts = map.tileSize || TILE_SIZE;
    const isFloorAtScreen = (sx: number, sy: number): boolean => {
      const tx = Math.floor((viewLeft + sx) / ts);
      const ty = Math.floor((viewTop + sy) / ts);
      if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
      return isWalkable(map.tiles[ty * map.width + tx]!);
    };
    const t = this.renderTimeSec;
    ctx.save();

    switch (biome) {
      case 'desert': {
        // Warm drifting dual-depth desert dust motes (sunlit foreground flecks + gentle golden haze specks)
        for (let i = 0; i < 24; i++) {
          const near = i % 3 === 0;
          const speedX = near ? 20 + (i % 4) * 5 : 11 + (i % 5) * 3;
          const speedY = near ? 4 + (i % 3) * 1.5 : 2 + (i % 3);
          const parallax = near ? 0.5 : 0.3;
          const sx = wrapMod(i * 53 + t * speedX - viewLeft * parallax, w);
          const sy = wrapMod(i * 31 + t * speedY + Math.sin(t * 1.4 + i) * 5 - viewTop * parallax, h);
          ctx.fillStyle = near ? 'rgba(255, 228, 166, 0.34)' : 'rgba(242, 202, 132, 0.24)';
          ctx.fillRect(Math.floor(sx), Math.floor(sy), i % 4 === 0 ? 2 : 1, 1);
        }
        break;
      }

      case 'oasis': {
        // Crisp 1px hollow rising underwater bubbles matching 05_oasis.png
        ctx.fillStyle = 'rgba(232, 255, 250, 0.65)';
        for (let i = 0; i < 12; i++) {
          const riseSpd = 10 + (i % 4) * 4;
          const sx = wrapMod(i * 67 + Math.sin(t * 1.8 + i) * 4 - viewLeft * 0.4, w);
          const sy = wrapMod(i * 41 - t * riseSpd - viewTop * 0.4, h);
          const r = i % 3 === 0 ? 3 : 2;
          drawPixelRing(ctx, Math.floor(sx), Math.floor(sy), r, 1);
        }
        break;
      }

      case 'scrapyard': {
        // Iconic Scrapyard crisp 1px diagonal white rain streaks (#e8eef2) + walkable-floor splash ticks
        ctx.fillStyle = '#e8eef2';
        for (let i = 0; i < 12; i++) {
          const spd = 160 + (i % 4) * 28;
          const len = 14 + (i % 4) * 3;
          const sx = wrapMod(i * 73 + 31 - t * spd - viewLeft * 0.6, w + 48) - 24;
          const sy = wrapMod(i * 47 + 19 + t * spd - viewTop * 0.6, h + 48) - 24;
          drawPixelLine(ctx, sx, sy, sx - len, sy + len, 1);
        }
        for (let i = 0; i < 14; i++) {
          const rate = 2.6 + (i % 4) * 0.45;
          const raw = t * rate + i * 0.61;
          const slot = Math.floor(raw);
          const phase = raw - slot;
          if (phase > 0.36) continue;
          const sx = wrapMod(slot * 97 + i * 59 - viewLeft, w);
          const sy = wrapMod(slot * 53 + i * 37 - viewTop, h);
          if (!isFloorAtScreen(sx, sy)) continue;
          const ix = Math.floor(sx);
          const iy = Math.floor(sy);
          ctx.fillStyle = 'rgba(222, 236, 248, 0.56)';
          if (phase < 0.16) {
            ctx.fillRect(ix - 1, iy, 3, 1);
            ctx.fillRect(ix, iy - 1, 1, 1);
          } else {
            ctx.fillRect(ix - 2, iy, 1, 1);
            ctx.fillRect(ix + 2, iy, 1, 1);
            ctx.fillRect(ix - 1, iy - 1, 1, 1);
            ctx.fillRect(ix + 1, iy - 1, 1, 1);
          }
        }
        break;
      }

      case 'sewers':
      case 'pizza_sewers': {
        // Falling sewer drips with tiny toxic-green 1x splash ripples landing on walkable floor tiles
        for (let i = 0; i < 16; i++) {
          const raw = t * (0.9 + (i % 4) * 0.22) + i * 0.37;
          const cycle = wrapMod(raw, 1.8);
          if (cycle > 1.18) continue;
          const sx = wrapMod(i * 67 + 19 - viewLeft * 0.45, w);
          if (cycle <= 1.0) {
            const sy = wrapMod(i * 41 + cycle * 95 - viewTop * 0.45, h);
            ctx.fillStyle = 'rgba(118, 224, 152, 0.32)';
            ctx.fillRect(Math.floor(sx), Math.floor(sy), 1, 3);
          } else {
            const sy = wrapMod(i * 41 + 95 - viewTop * 0.45, h);
            if (!isFloorAtScreen(sx, sy)) continue;
            const ix = Math.floor(sx);
            const iy = Math.floor(sy);
            ctx.fillStyle = 'rgba(128, 245, 162, 0.42)';
            ctx.fillRect(ix - 2, iy, 5, 1);
          }
        }
        break;
      }

      case 'caves':
      case 'cursed_caves': {
        // Twinkling amethyst & cyan crystal cave sparkles
        for (let i = 0; i < 20; i++) {
          const twinkle = Math.sin(t * (2.6 + (i % 4) * 0.8) + i * 1.7);
          if (twinkle <= 0.25) continue;
          const sx = wrapMod(i * 71 + 11 - viewLeft * 0.5, w);
          const sy = wrapMod(i * 43 + 7 - viewTop * 0.5, h);
          const baseColor =
            biome === 'cursed_caves'
              ? '235, 120, 220'
              : i % 3 === 0
                ? '112, 242, 255'
                : '212, 150, 255';
          ctx.fillStyle = `rgba(${baseColor}, ${((twinkle - 0.25) * 0.72).toFixed(3)})`;
          const ix = Math.floor(sx);
          const iy = Math.floor(sy);
          ctx.fillRect(ix, iy, 1, 1);
          if (twinkle > 0.72) {
            ctx.fillRect(ix - 1, iy, 3, 1);
            ctx.fillRect(ix, iy - 1, 1, 3);
          }
        }
        break;
      }

      case 'frozen_city': {
        // Gently drifting two-depth frozen snowflakes + crisp icy floor specular glints
        for (let i = 0; i < 28; i++) {
          const near = i % 3 === 0;
          const fallSpd = near ? 19 + (i % 4) * 5 : 11 + (i % 4) * 3;
          const driftX = near ? -11 - (i % 3) * 3 : -6 - (i % 3) * 2;
          const parallax = near ? 0.45 : 0.24;
          const sx = wrapMod(i * 47 + t * driftX + Math.sin(t * 2.0 + i) * 6 - viewLeft * parallax, w);
          const sy = wrapMod(i * 29 + t * fallSpd - viewTop * parallax, h);
          ctx.fillStyle = near ? 'rgba(244, 252, 255, 0.56)' : 'rgba(176, 222, 255, 0.36)';
          const sz = i % 5 === 0 ? 2 : 1;
          ctx.fillRect(Math.floor(sx), Math.floor(sy), sz, sz);
        }
        for (let i = 0; i < 10; i++) {
          const gleam = Math.sin(t * (2.2 + (i % 3) * 0.7) + i * 2.3);
          if (gleam <= 0.62) continue;
          const sx = wrapMod(i * 83 + 17 - viewLeft, w);
          const sy = wrapMod(i * 47 + 13 - viewTop, h);
          if (!isFloorAtScreen(sx, sy)) continue;
          ctx.fillStyle = `rgba(220, 248, 255, ${((gleam - 0.62) * 1.45).toFixed(3)})`;
          ctx.fillRect(Math.floor(sx), Math.floor(sy), 2, 1);
        }
        break;
      }

      case 'labs': {
        // Intermittent crackling lab electrical sparks
        for (let i = 0; i < 16; i++) {
          const phase = wrapMod(t * (1.8 + (i % 3) * 0.6) + i * 0.73, 2.2);
          if (phase > 0.45) continue;
          const norm = phase / 0.45;
          const sx = wrapMod(i * 79 + 23 + (i % 2 === 0 ? 1 : -1) * norm * 10 - viewLeft * 0.45, w);
          const sy = wrapMod(i * 53 + 17 + norm * norm * 16 - viewTop * 0.45, h);
          ctx.fillStyle =
            i % 3 === 0
              ? `rgba(110, 240, 255, ${(0.75 * (1 - norm)).toFixed(3)})`
              : `rgba(255, 224, 96, ${(0.72 * (1 - norm)).toFixed(3)})`;
          ctx.fillRect(Math.floor(sx), Math.floor(sy), 2, 1);
        }
        break;
      }

      case 'palace':
      case 'vault': {
        // Slowly rising glowing palace rad embers
        for (let i = 0; i < 22; i++) {
          const riseSpd = 9 + (i % 4) * 3.5;
          const sx = wrapMod(i * 59 + Math.sin(t * 1.6 + i * 1.3) * 8 - viewLeft * 0.35, w);
          const sy = wrapMod(i * 37 - t * riseSpd - viewTop * 0.35, h);
          const pulse = 0.45 + 0.55 * Math.sin(t * 4.0 + i);
          ctx.fillStyle =
            i % 4 === 0
              ? `rgba(255, 218, 92, ${(0.36 * pulse).toFixed(3)})`
              : `rgba(88, 255, 132, ${(0.42 * pulse).toFixed(3)})`;
          ctx.fillRect(Math.floor(sx), Math.floor(sy), i % 3 === 0 ? 2 : 1, 1);
        }
        break;
      }

      case 'crib': {
        // Luxury Y.V.'s Crib drifting gold sparkles & ambient dust glints
        for (let i = 0; i < 18; i++) {
          const twinkle = Math.sin(t * (2.4 + (i % 4) * 0.7) + i * 1.9);
          if (twinkle <= 0.15) continue;
          const sx = wrapMod(i * 67 + Math.sin(t * 1.1 + i) * 5 - viewLeft * 0.35, w);
          const sy = wrapMod(i * 39 - t * (5 + (i % 3) * 2) - viewTop * 0.35, h);
          const ix = Math.floor(sx);
          const iy = Math.floor(sy);
          ctx.fillStyle = `rgba(255, 224, 96, ${((twinkle - 0.15) * 0.65).toFixed(3)})`;
          ctx.fillRect(ix, iy, 1, 1);
          if (twinkle > 0.72) {
            ctx.fillRect(ix - 1, iy, 3, 1);
            ctx.fillRect(ix, iy - 1, 1, 3);
          }
        }
        break;
      }

      default: {
        // Scrapyard / Campfire / Mansion / Jungle / HQ subtle drifting embers/flecks
        ctx.fillStyle =
          biome === 'jungle'
            ? 'rgba(150, 255, 120, 0.34)'
            : biome === 'hq'
              ? 'rgba(110, 190, 255, 0.28)'
              : 'rgba(255, 178, 92, 0.30)';
        for (let i = 0; i < 16; i++) {
          const sx = wrapMod(i * 61 + t * (8 + (i % 4) * 3) - viewLeft * 0.35, w);
          const sy = wrapMod(i * 43 - t * (6 + (i % 3) * 2) - viewTop * 0.35, h);
          ctx.fillRect(Math.floor(sx), Math.floor(sy), 1, 1);
        }
        break;
      }
    }

    ctx.restore();
  }

  private drawBeamWarnParticle(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    x: number,
    y: number,
    lifeFrac: number,
  ): void {
    // Subtle crisp 1x vertical emerald/white charge sparks along the carpet (never grassy V-clumps!)
    const ix = Math.round(x);
    const iy = Math.round(y);
    ctx.save();
    ctx.globalAlpha = Math.max(0.25, lifeFrac * 0.85);
    ctx.fillStyle = '#48e858';
    ctx.fillRect(ix, iy - 2, 1, 4);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(ix, iy - 1, 1, 2);
    ctx.restore();
  }

  private drawCrispParticle(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    kind: string,
    x: number,
    y: number,
    size: number,
    color: string,
    lifeFrac: number,
    alpha: number,
    pixelSnap: boolean = true,
  ): void {
    const ix = pixelSnap ? Math.round(x) : 0;
    const iy = pixelSnap ? Math.round(y) : 0;
    ctx.save();
    if (!pixelSnap) {
      ctx.translate(x, y);
    }
    if (kind === 'explosion') {
      const seed = (ix * 17 + iy * 31) & 255;
      const baseR = Math.max(2, Math.min(7, Math.round(size * 0.48)));
      if (lifeFrac > 0.72) {
        ctx.globalAlpha = 1;
        drawPixelPuffCluster(ctx, ix, iy, baseR, '#ffe888', '#ffffff', '#ffffff', seed);
      } else if (lifeFrac > 0.40) {
        ctx.globalAlpha = 0.94;
        const r = Math.max(2, Math.round(baseR * (0.72 + lifeFrac * 0.32)));
        drawPixelPuffCluster(ctx, ix, iy, r, '#d94c14', '#ffb82e', '#fff08a', seed);
      } else {
        const r = Math.round(baseR * (lifeFrac / 0.40));
        if (r >= 1) {
          ctx.globalAlpha = lifeFrac > 0.2 ? 0.66 : 0.36;
          drawPixelPuffCluster(ctx, ix, iy, r, '#3f3438', '#68585a', '#c97a42', seed);
        }
      }
    } else if (kind === 'cursed_smoke') {
      ctx.globalAlpha = Math.max(0.15, alpha * 0.85);
      const r = Math.max(1, Math.round(Math.max(2, size * 0.55) * (0.4 + 0.6 * lifeFrac)));
      ctx.fillStyle = '#4c1878';
      drawPixelDisc(ctx, ix, iy, r);
      if (r >= 2) {
        ctx.fillStyle = color || '#b838ff';
        drawPixelDisc(ctx, ix, iy, r - 1);
      }
    } else if (kind === 'gamma_blast') {
      ctx.globalAlpha = Math.max(0.25, lifeFrac);
      const r = Math.max(8, Math.round(48 * (1 - lifeFrac * 0.7)));
      ctx.fillStyle = '#58ff68';
      drawPixelRing(ctx, ix, iy, r, 2);
      ctx.fillStyle = '#d8ff98';
      drawPixelRing(ctx, ix, iy, Math.max(4, r - 4), 1);
    } else if (kind === 'portal_clear') {
      ctx.globalAlpha = Math.max(0.25, lifeFrac);
      const r = Math.max(6, Math.round(32 * (1 - lifeFrac * 0.65)));
      ctx.fillStyle = color || '#c46bff';
      drawPixelRing(ctx, ix, iy, r, 2);
      ctx.fillStyle = '#ffffff';
      drawPixelRing(ctx, ix, iy, Math.max(3, r - 3), 1);
    } else if (kind === 'popo_explo') {
      ctx.globalAlpha = 1;
      const baseR = Math.max(4, Math.round(size * 0.6));
      if (lifeFrac > 0.68) {
        ctx.fillStyle = '#ffffff';
        drawPixelDisc(ctx, ix, iy, baseR);
      } else if (lifeFrac > 0.35) {
        ctx.fillStyle = '#2878ff';
        drawPixelDisc(ctx, ix, iy, baseR);
        ctx.fillStyle = '#80e8ff';
        drawPixelDisc(ctx, ix, iy, Math.max(2, Math.round(baseR * 0.62)));
      } else {
        const r = Math.round(baseR * (lifeFrac / 0.35));
        if (r >= 1) {
          ctx.fillStyle = '#1d2d44';
          drawPixelDisc(ctx, ix, iy, r);
        }
      }
    } else if (kind === 'frog_gas' || kind === 'toxic_gas') {
      ctx.globalAlpha = Math.max(0.18, Math.min(0.82, lifeFrac * 1.5));
      const r = Math.max(3, Math.round(Math.max(6, size) * (0.7 + 0.3 * (1 - lifeFrac))));
      ctx.fillStyle = '#48c834';
      drawPixelDisc(ctx, ix, iy, r);
      ctx.fillStyle = '#a8ff60';
      drawPixelDisc(ctx, ix - 1, iy - 1, Math.max(1, Math.round(r * 0.55)));
    } else if (kind === 'frog_heal') {
      ctx.globalAlpha = Math.max(0.25, lifeFrac);
      ctx.fillStyle = '#80ff80';
      ctx.fillRect(ix - 2, iy, 5, 1);
      ctx.fillRect(ix, iy - 2, 1, 5);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(ix, iy, 1, 1);
    } else if (kind === 'trap_fire') {
      ctx.globalAlpha = 1;
      const r = Math.max(2, Math.round(Math.max(3, size * 0.65) * lifeFrac));
      ctx.fillStyle = lifeFrac > 0.65 ? '#ffffff' : lifeFrac > 0.35 ? '#ffe848' : '#ff6818';
      drawPixelDisc(ctx, ix, iy, r);
    } else if (kind === 'smoke' || kind === 'dust') {
      const r = Math.min(4, Math.round(Math.max(1, size * 0.46) * lifeFrac));
      if (r >= 1) {
        ctx.globalAlpha = lifeFrac > 0.55 ? 0.72 : lifeFrac > 0.28 ? 0.48 : 0.26;
        const isDust = kind === 'dust';
        drawPixelPuffCluster(
          ctx,
          ix,
          iy,
          r,
          isDust ? '#6b5b49' : '#3e3840',
          isDust ? '#99846a' : '#635b64',
          isDust ? '#c9b394' : '#948b96',
          (ix + iy) & 255,
        );
      }
    } else if (kind === 'laser_hit') {
      ctx.globalAlpha = 1;
      const r = Math.max(1, Math.round(Math.max(2, size * 0.6) * lifeFrac));
      ctx.fillStyle = '#ffffff';
      drawPixelDisc(ctx, ix, iy, r);
    } else if (kind === 'fire') {
      ctx.globalAlpha = 1;
      const r = Math.max(1, Math.round(Math.max(2, size * 0.55) * lifeFrac));
      ctx.fillStyle = lifeFrac > 0.7 ? '#ffffff' : lifeFrac > 0.4 ? '#ffd838' : '#ff6818';
      drawPixelDisc(ctx, ix, iy, r);
    } else {
      ctx.globalAlpha = alpha;
      ctx.fillStyle = color || '#ffffff';
      const s = Math.max(1, Math.round(size * (0.5 + 0.5 * lifeFrac)));
      ctx.fillRect(ix - Math.floor(s / 2), iy - Math.floor(s / 2), s, s);
    }
    ctx.restore();
  }

  private resolveParticleSpriteName(kind: string, sprite?: string): string | undefined {
    if (sprite && this.sprites.hasSprite(sprite)) return sprite;
    switch (kind) {
      case 'gamma_blast':
        return this.sprites.hasSprite('sprGammaBlast') ? 'sprGammaBlast' : undefined;
      case 'portal_clear':
        return this.sprites.hasSprite('sprPortalClear') ? 'sprPortalClear' : undefined;
      case 'popo_explo':
        return this.sprites.hasSprite('sprPopoExplo') ? 'sprPopoExplo' : undefined;
      case 'frog_gas':
      case 'toxic_gas':
        return this.sprites.hasSprite('sprFrogGas') ? 'sprFrogGas' : undefined;
      case 'frog_heal':
        return this.sprites.hasSprite('sprFrogHeal') ? 'sprFrogHeal' : undefined;
      case 'trap_fire':
        return this.sprites.hasSprite('sprTrapFire') ? 'sprTrapFire' : undefined;
      default:
        return undefined;
    }
  }

  private renderParticles(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
    pixelSnap: boolean,
    interpAlpha: number = 1,
    activeScale: number = 1,
  ): void {
    // Sim-owned particles (interpolated via pre-tick snapshot map)
    for (let i = 0; i < state.particles.length; i++) {
      const p = state.particles[i]!;
      const rawPos = this.getInterpolatedParticlePos(state, p, interpAlpha);
      const px = this.snapCoord(rawPos.x, pixelSnap, activeScale);
      const py = this.snapCoord(rawPos.y, pixelSnap, activeScale);
      const lifeFrac = p.maxLifeTicks > 0 ? Math.max(0, p.lifeTicks / p.maxLifeTicks) : 1;
      const alpha = Math.max(0, Math.min(1, p.alpha * lifeFrac));
      if (p.kind === 'beam_warn') {
        this.drawBeamWarnParticle(ctx, px, py, lifeFrac);
        continue;
      }
      const sprName = this.resolveParticleSpriteName(p.kind, p.sprite);
      if (sprName) {
        const sp = this.sprites.getSprite(sprName)!;
        const frame = Math.min(sp.frames.length - 1, Math.max(0, Math.floor((1 - lifeFrac) * sp.frames.length)));
        const opaqueVfx =
          p.kind === 'explosion' ||
          p.kind === 'smoke' ||
          p.kind === 'gamma_blast' ||
          p.kind === 'portal_clear' ||
          p.kind === 'popo_explo' ||
          p.kind === 'trap_fire';
        this.sprites.draw(ctx, sprName, px, py, { frame, alpha: opaqueVfx ? 1 : alpha, pixelSnap });
      } else {
        this.drawCrispParticle(ctx, p.kind, px, py, p.size, p.color, lifeFrac, alpha, pixelSnap);
      }
    }

    // Event-spawned transient particles (integrated every presentation frame via renderDt)
    for (let i = 0; i < this.transientParticles.length; i++) {
      const p = this.transientParticles[i]!;
      const px = this.snapCoord(p.x, pixelSnap, activeScale);
      const py = this.snapCoord(p.y, pixelSnap, activeScale);
      const lifeFrac = p.maxLife > 0 ? Math.max(0, p.life / p.maxLife) : 1;
      if (p.kind === 'beam_warn') {
        this.drawBeamWarnParticle(ctx, px, py, lifeFrac);
        continue;
      }
      const sprName = this.resolveParticleSpriteName(p.kind, p.sprite);
      if (sprName) {
        const sp = this.sprites.getSprite(sprName)!;
        const frame = Math.min(sp.frames.length - 1, Math.max(0, Math.floor((1 - lifeFrac) * sp.frames.length)));
        const opaqueVfx =
          p.kind === 'explosion' ||
          p.kind === 'smoke' ||
          p.kind === 'gamma_blast' ||
          p.kind === 'portal_clear' ||
          p.kind === 'popo_explo' ||
          p.kind === 'trap_fire';
        this.sprites.draw(ctx, sprName, px, py, { frame, alpha: opaqueVfx ? 1 : lifeFrac, pixelSnap });
      } else {
        this.drawCrispParticle(ctx, p.kind, px, py, p.size, p.color, lifeFrac, lifeFrac, pixelSnap);
      }
    }
  }

  private renderFloatingTexts(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
    viewLeft: number,
    viewTop: number,
    viewW: number,
    viewH: number,
    crossWorldX?: number,
    crossWorldY?: number,
  ): void {
    // Never bleed stale combat numbers onto menu/loading screens
    if (
      state.phase === 'mutation_select' ||
      state.phase === 'ultra_select' ||
      state.phase === 'game_over' ||
      state.phase === 'victory_throne' ||
      (state.portal.active &&
        state.portal.entered &&
        Math.max(state.portal.enterTicks || 0, state.portalTransitionTicks || 0) >= PORTAL_PULL_TICKS)
    ) {
      return;
    }

    // Strictly clamp below top HUD boxes & low-ammo row (screen y >= 48 with bottom baseline)
    // and above bottom viewport edge/timer (screen y <= viewH - 14),
    // horizontally clamp measured outlined text within [viewLeft + 4, viewLeft + viewW - textW - 4],
    // dodge crosshair, and separate colliding labels cleanly.
    const minWorldY = viewTop + 48;
    const maxWorldY = viewTop + Math.max(48, viewH - 14);
    const placed: Array<{ x: number; y: number; halfW: number }> = [];

    for (let i = 0; i < this.floatingTexts.length; i++) {
      const ft = this.floatingTexts[i]!;
      const alpha = Math.min(1, (ft.life / Math.max(1, ft.maxLife)) * 1.4);
      const measuredW = this.fonts.measure(ft.text, ft.font).width;
      const outlinedW = Math.ceil(measuredW) + 3; // +2px 1px left/right outline + 1px sub-pixel round cushion
      const halfW = Math.max(10, outlinedW * 0.5);
      const drawX = clampCenteredLabelX(ft.x, outlinedW, viewLeft, viewW, 4);
      let drawY = clampWorldOverlayY(ft.y, viewTop, viewH, 48, 14);

      // Keep LOW AMMO / pickup callouts cleanly clear of the aiming reticle
      if (
        crossWorldX !== undefined &&
        crossWorldY !== undefined &&
        Math.abs(drawX - crossWorldX) < halfW + 10 &&
        Math.abs(drawY - 4 - crossWorldY) < 12
      ) {
        const aboveY = crossWorldY - 13;
        drawY = aboveY >= minWorldY ? aboveY : Math.min(maxWorldY, crossWorldY + 18);
      }

      // Separate vertically against previously placed labels (both above and clamped below HUD)
      for (let guard = 0; guard < 6; guard++) {
        let collided = false;
        for (let j = 0; j < placed.length; j++) {
          const prev = placed[j]!;
          if (Math.abs(prev.x - drawX) < prev.halfW + halfW + 5 && Math.abs(prev.y - drawY) < 11) {
            const candidateY = prev.y - 11 >= minWorldY ? prev.y - 11 : Math.min(maxWorldY, prev.y + 11);
            if (candidateY !== drawY) {
              drawY = candidateY;
              collided = true;
            }
          }
        }
        if (
          !collided &&
          crossWorldX !== undefined &&
          crossWorldY !== undefined &&
          Math.abs(drawX - crossWorldX) < halfW + 10 &&
          Math.abs(drawY - 4 - crossWorldY) < 12
        ) {
          const dodgeY = Math.min(maxWorldY, crossWorldY + 18);
          if (dodgeY !== drawY) {
            drawY = dodgeY;
            collided = true;
          }
        }
        if (!collided) break;
      }
      placed.push({ x: drawX, y: drawY, halfW });

      // Smoothly ramp the reinforced single-pass 1px black outline across late fade (zero step pop)
      // as BitmapFontRenderer's 8-way compounded edge alpha tapers toward invisibility.
      const fadeStart = 0.44;
      const fadePeak = 0.22;
      if (alpha > 0.02 && alpha < fadeStart) {
        const blendIn = Math.max(0, Math.min(1, (fadeStart - alpha) / (fadeStart - fadePeak)));
        const smoothIn = blendIn * blendIn * (3 - 2 * blendIn);
        const tailOut = Math.max(0, Math.min(1, (alpha - 0.02) / 0.08));
        const smoothOut = tailOut * tailOut * (3 - 2 * tailOut);
        const edgeAlpha = Math.min(0.3, alpha * 0.85) * smoothIn * smoothOut;
        if (edgeAlpha > 0.008) {
          const plainText = stripMarkup(ft.text);
          for (const [ox, oy] of [[-1, 0], [1, 0], [0, -1], [0, 1]] as const) {
            this.fonts.draw(ctx, plainText, drawX + ox, drawY + oy, ft.font, {
              align: 'center',
              baseline: 'bottom',
              color: '#000000',
              shadow: false,
              outline: false,
              alpha: edgeAlpha,
            });
          }
        }
      }
      this.fonts.draw(ctx, ft.text, drawX, drawY, ft.font, {
        align: 'center',
        baseline: 'bottom',
        color: ft.color,
        outline: true,
        alpha,
      });
    }
  }

  private renderNearbyWeaponPrompt(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
    playerX: number,
    playerY: number,
    inputMode: RenderInputDeviceMode = 'kbm',
    viewLeft: number = 0,
    viewTop: number = 0,
    viewW: number = this.logicalWidth,
    viewH: number = this.logicalHeight,
    gamepadFamily: GamepadFamily = 'generic',
  ): void {
    if (!state.player.alive || state.phase !== 'playing') return;
    let nearest: PickupEntity | null = null;
    let bestDistSq = 34 * 34;
    for (let i = 0; i < state.pickups.length; i++) {
      const pk = state.pickups[i]!;
      if (pk.kind !== 'weapon' || !pk.weaponId) continue;
      const dx = pk.x - playerX;
      const dy = pk.y - playerY;
      const dSq = dx * dx + dy * dy;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        nearest = pk;
      }
    }
    if (!nearest || !nearest.weaponId) return;
    const label = resolveWeaponLabel(nearest.weaponId, this.data);
    const pickupGlyph = getGamepadGlyphs(gamepadFamily).pickup;
    const promptPrefix =
      inputMode === 'gamepad'
        ? `@b[${pickupGlyph}]@w `
        : inputMode === 'touch'
          ? '@yUSE@w '
          : '@y[E]@w ';
    const fullText = `${promptPrefix}${label}`;
    const measured = this.fonts.measure(fullText, 'fntSmall');
    const pillW = measured.width + 6;
    const pillH = 9;
    // Positioned neatly BELOW the dropped weapon and clamped inside all 4 viewport margins
    const clampedCenterX = clampCenteredLabelX(nearest.x, pillW, viewLeft, viewW, 4);
    const px = Math.round(clampedCenterX - pillW * 0.5);
    const py = Math.round(clampWorldOverlayY(nearest.y + 8, viewTop, viewH, 42, pillH + 4));
    ctx.save();
    ctx.fillStyle = 'rgba(10, 8, 16, 0.88)';
    ctx.fillRect(px, py, pillW, pillH);
    const borderCol = nearest.cursed ? '#c94aff' : nearest.value > 0 ? '#ffd84a' : '#b2acc8';
    ctx.fillStyle = borderCol;
    ctx.fillRect(px, py, pillW, 1);
    ctx.fillRect(px, py + pillH - 1, pillW, 1);
    ctx.fillRect(px, py, 1, pillH);
    ctx.fillRect(px + pillW - 1, py, 1, pillH);
    ctx.restore();
    this.fonts.draw(ctx, fullText, px + pillW * 0.5, py + 2, 'fntSmall', {
      align: 'center',
      baseline: 'top',
      outline: false,
      shadow: true,
    });
  }

  /**
   * Renders a crisp persistent `[E]` world prompt pill above any nearby interactable prop
   * exposing `prop.interactPrompt` (Fixed Golden Car, Ice Flower, Crown Pedestal, Open IDPD Van, Broken Throne).
   */
  private renderNearbyPropPrompt(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
    playerX: number,
    playerY: number,
    inputMode: RenderInputDeviceMode = 'kbm',
    viewLeft: number = 0,
    viewTop: number = 0,
    viewW: number = this.logicalWidth,
    viewH: number = this.logicalHeight,
    gamepadFamily: GamepadFamily = 'generic',
  ): void {
    if (!state.player.alive || state.phase !== 'playing') return;
    let nearest: PropEntity | null = null;
    let bestDistSq = 48 * 48;
    for (let i = 0; i < state.props.length; i++) {
      const prop = state.props[i]!;
      if (!prop.interactPrompt || prop.hp <= 0) continue;
      const dx = prop.x - playerX;
      const dy = prop.y - playerY;
      const dSq = dx * dx + dy * dy;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        nearest = prop;
      }
    }
    if (!nearest || !nearest.interactPrompt) return;

    const raw = nearest.interactPrompt.trim();
    const cleaned = raw.replace(/^\[E\]\s*/i, '');
    const pickupGlyph = getGamepadGlyphs(gamepadFamily).pickup;
    const prefix =
      inputMode === 'gamepad'
        ? `@b[${pickupGlyph}]@w `
        : inputMode === 'touch'
          ? '@yUSE@w '
          : '@y[E]@w ';
    const fullText = cleaned.length > 0 ? `${prefix}${cleaned}` : `${prefix}INTERACT`;
    const measured = this.fonts.measure(fullText, 'fntSmall');
    const pillW = measured.width + 8;
    const pillH = 10;
    const bob = Math.round(Math.sin(this.renderTimeSec * 5.5) * 1.2);
    const clampedCenterX = clampCenteredLabelX(nearest.x, pillW, viewLeft, viewW, 4);
    const px = Math.round(clampedCenterX - pillW * 0.5);
    const py = Math.round(
      clampWorldOverlayY(
        nearest.y - Math.max(16, nearest.radius + 8) - pillH + bob,
        viewTop,
        viewH,
        42,
        pillH + 4,
      ),
    );

    ctx.save();
    ctx.fillStyle = 'rgba(10, 8, 16, 0.86)';
    ctx.fillRect(px, py, pillW, pillH);
    ctx.fillStyle = '#ffe047';
    ctx.fillRect(px, py, pillW, 1);
    ctx.fillRect(px, py + pillH - 1, pillW, 1);
    ctx.fillRect(px, py, 1, pillH);
    ctx.fillRect(px + pillW - 1, py, 1, pillH);
    ctx.restore();

    this.fonts.draw(ctx, fullText, px + pillW * 0.5, py + 2, 'fntSmall', {
      align: 'center',
      baseline: 'top',
      outline: false,
      shadow: true,
    });
  }

  /**
   * Sleek translucent aim reticle rendered during active touch twin-stick play so
   * mobile players see exact shot alignment without an opaque desktop cursor.
   */
  renderTouchAimReticle(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    screenX: number,
    screenY: number,
    pixelSnap: boolean = true,
  ): void {
    const sx = pixelSnap ? Math.round(screenX) : screenX;
    const sy = pixelSnap ? Math.round(screenY) : screenY;
    const r = Math.round(5 + this.crosshairRecoil * 0.45);
    const hitBoost = this.crosshairHitTicks > 0 ? 0.24 : 0;
    const baseAlpha = Math.min(0.75, 0.48 + hitBoost);

    ctx.save();
    ctx.translate(sx, sy);
    // Subtle dark outer halo for contrast on bright desert/snow floors
    ctx.globalAlpha = baseAlpha * 0.55;
    ctx.fillStyle = '#0c0814';
    drawPixelRing(ctx, 0, 0, r + 1, 1);

    // Thin 1px translucent gold-white pixel ring
    ctx.globalAlpha = baseAlpha;
    ctx.fillStyle = this.crosshairHitTicks > 0 ? '#ffe047' : '#fff3cc';
    drawPixelRing(ctx, 0, 0, r, 1);

    // Subtle short directional ticks outside the ring (N/S/E/W)
    ctx.globalAlpha = baseAlpha * 0.92;
    ctx.fillStyle = '#ffe89c';
    ctx.fillRect(0, -r - 3, 1, 2);
    ctx.fillRect(0, r + 2, 1, 2);
    ctx.fillRect(-r - 3, 0, 2, 1);
    ctx.fillRect(r + 2, 0, 2, 1);

    // Tiny center dot
    ctx.globalAlpha = Math.min(0.85, baseAlpha + 0.14);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 1, 1);

    ctx.restore();
  }

  renderCrosshair(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    screenX: number,
    screenY: number,
    crosshairStyle: number,
    pixelSnap: boolean = true,
  ): void {
    const sx = pixelSnap ? Math.round(screenX) : screenX;
    const sy = pixelSnap ? Math.round(screenY) : screenY;
    const drew = this.sprites.draw(ctx, 'sprCrosshair', sx, sy, {
      frame: Math.max(0, Math.floor(crosshairStyle)),
      scaleX: 1,
      scaleY: 1,
      pixelSnap,
    });
    if (!drew) {
      const gap = Math.round(2 + this.crosshairRecoil * 0.6);
      ctx.save();
      ctx.translate(sx, sy);
      ctx.fillStyle = '#08060c';
      ctx.fillRect(-4 - gap, -1, 5, 3);
      ctx.fillRect(gap, -1, 5, 3);
      ctx.fillRect(-1, -4 - gap, 3, 5);
      ctx.fillRect(-1, gap, 3, 5);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(-3 - gap, 0, 3, 1);
      ctx.fillRect(1 + gap, 0, 3, 1);
      ctx.fillRect(0, -3 - gap, 1, 3);
      ctx.fillRect(0, 1 + gap, 1, 3);
      ctx.fillRect(0, 0, 1, 1);
      ctx.restore();
    }

    // Crisp 1x pixel-stepped diagonal hit-confirm ticks around crosshair when shots land!
    if (this.crosshairHitTicks > 0) {
      const frac = Math.min(1, this.crosshairHitTicks / 4.5);
      const dist = Math.round(4 + (1 - frac) * 2);
      const col = this.crosshairHitCrit ? '#ffe047' : '#ffffff';
      ctx.save();
      ctx.translate(sx, sy);
      ctx.globalAlpha = 1;
      for (const [dx, dy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const) {
        ctx.fillStyle = '#0c0812';
        drawPixelLine(ctx, dx * dist, dy * dist, dx * (dist + 3), dy * (dist + 3), 3);
        ctx.fillStyle = col;
        drawPixelLine(ctx, dx * dist, dy * dist, dx * (dist + 3), dy * (dist + 3), 1);
      }
      ctx.restore();
    }
  }
}
