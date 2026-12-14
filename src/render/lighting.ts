import type { BiomeId, SimState } from '@/contracts';
import type { CameraController } from './camera';
import { fillPixelDisc, fillPixelOval, SHARED_GLOW_CACHE, type GlowCanvas, type GlowStampCache } from './glow-cache';

type LightCanvas = HTMLCanvasElement | OffscreenCanvas;
type LightCtx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

function lerpPos(prevX: number, prevY: number, x: number, y: number, t: number, maxJump = 56): { x: number; y: number } {
  if (Math.hypot(x - prevX, y - prevY) > maxJump) {
    return { x, y };
  }
  return { x: prevX + (x - prevX) * t, y: prevY + (y - prevY) * t };
}

function createOffscreenCanvas(w: number, h: number): LightCanvas | null {
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(w, h);
  }
  return null;
}

export interface DynamicLight {
  x: number;
  y: number;
  radius: number; // Pass B outer visibility hole punched through #000000 darkness mask
  innerRadius?: number; // Pass A inner full-bright hole punched through dim veil
  intensity: number; // 0..1
  glowColor?: string;
  glowCoreColor?: string;
  glowRadius?: number;
  glowAlpha?: number;
  glowShape?: 'disc' | 'oval';
  priority?: boolean;
}

/**
 * Biomes that use Nuclear Throne's iconic 2-tier hard-edged pitch-black circular darkness veil
 * (Sewers, Pizza Sewers, Crystal Caves, Cursed Caves, Labs).
 */
const HARD_DARK_BIOMES = new Set<BiomeId>([
  'sewers',
  'pizza_sewers',
  'caves',
  'cursed_caves',
  'labs',
]);

/**
 * Subtle cohesive tint for Pass A's 1x pixel-hard mid-ring shadow veil in dark biomes
 * so each underground area carries distinct temperature while Pass B stays true #000000.
 */
const DARK_BIOME_VEIL_COLORS: Readonly<Partial<Record<BiomeId, string>>> = {
  sewers: 'rgba(4, 18, 12, 0.44)',
  pizza_sewers: 'rgba(6, 19, 12, 0.44)',
  caves: 'rgba(14, 6, 26, 0.44)',
  cursed_caves: 'rgba(20, 6, 28, 0.46)',
  labs: 'rgba(4, 16, 22, 0.45)',
};

const MAX_GLOW_PUNCHES_PER_FRAME = 40;

function resolveLaserGlowColor(
  isEnemy: boolean,
  biome: BiomeId,
  areaCode: string,
  weaponId?: string,
  isUltra?: boolean,
  sourceCause?: string,
  sourceSprite?: string,
  sprite?: string,
): string {
  if (isEnemy) {
    const cause = (sourceCause ?? '').toLowerCase();
    const srcSpr = (sourceSprite ?? '').toLowerCase();
    const spr = (sprite ?? '').toLowerCase();
    const isCursed =
      biome === 'cursed_caves' ||
      areaCode === '4-?' ||
      cause.includes('cursed') ||
      srcSpr.includes('invlasercrystal') ||
      spr.includes('invlaser') ||
      spr.includes('cursed');
    return isCursed ? '#b838ff' : '#ff3ec8';
  }
  if (weaponId === 'ion_cannon') return '#38e4ff';
  if (isUltra || weaponId === 'ultra_laser_pistol' || (weaponId?.startsWith('ultra_') ?? false)) {
    return '#38d848';
  }
  return '#ff3838';
}

/**
 * Authentic 1x pixel-grid 2-tier Nuclear Throne circular darkness pass:
 * - Only applies to dark biomes (Caves, Cursed Caves, Labs, Sewers, Pizza Sewers); bright biomes
 *   (including Palace 7-1..7-3, Desert, Oasis, Scrapyard, Frozen, Jungle) stay 100% razor-crisp with
 *   zero translucent green/milky floor discs!
 * - Pass A (Mid-Ring 42% Dim Veil): fills 1x surface with rgba(0, 0, 0, 0.42) and punches crisp
 *   pixel-hard inner full-bright holes (Player r=38 / Eyes 54 / Horror 42, crystals/torches 20,
 *   lasers/projectiles 22, portals 30, explosions 38).
 * - Pass B (Outer Pitch-Black Mask): fills 1x surface with #000000 (alpha 1.0) and punches crisp
 *   pixel-hard outer visibility holes (Player r=108 / Eyes 144 / Horror 118 / dead 58, portals 68,
 *   bosses 68, explosions 62, lasers 36, Rebel allies 54, passive crystals/torches/canisters <= 34).
 * - Inside r=38: 100% full-bright sprites; r=38..108: exact 42% shadowed tones (#8152bc -> #44315e,
 *   #12333b -> #0d1919); outside r=108: 100% pitch black #000000.
 */
export class LightingPass {
  private canvas: LightCanvas | null = null;
  private ctx: LightCtx | null = null;
  private width = 0;
  private height = 0;
  private readonly glowCache: GlowStampCache;

  constructor(glowCache: GlowStampCache = SHARED_GLOW_CACHE) {
    this.glowCache = glowCache;
  }

  getGlowStamp(color: string, radius: number): GlowCanvas | null {
    return this.glowCache.getGlowStamp(color, radius);
  }

  private ensureSurface(w: number, h: number): LightCtx | null {
    if (this.canvas && this.ctx && this.width === w && this.height === h) {
      return this.ctx;
    }
    this.width = w;
    this.height = h;
    this.canvas = createOffscreenCanvas(w, h);
    this.ctx = this.canvas ? (this.canvas.getContext('2d') as LightCtx | null) : null;
    if (this.ctx) {
      this.ctx.imageSmoothingEnabled = false;
    }
    return this.ctx;
  }

  private drawPixelDiscCached(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    cx: number,
    cy: number,
    radius: number,
    color: string,
  ): void {
    const r = Math.max(1, Math.round(radius));
    const stamp = r <= 180 ? this.glowCache.getExactDiscStamp(color, r) : null;
    if (stamp) {
      const size = r * 2 + 1;
      ctx.drawImage(stamp, 0, 0, size, size, Math.round(cx) - r, Math.round(cy) - r, size, size);
      return;
    }
    ctx.fillStyle = color;
    fillPixelDisc(ctx, cx, cy, r);
  }

  /**
   * Collects active world-space lights from SimState (exported for inspection/testing).
   */
  collectLights(
    state: SimState,
    playerX: number,
    playerY: number,
    interpAlpha: number = 1,
    extraLights?: readonly DynamicLight[],
  ): DynamicLight[] {
    return this.collectLightsInternal(state, playerX, playerY, interpAlpha, extraLights, false);
  }

  private collectLightsInternal(
    state: SimState,
    playerX: number,
    playerY: number,
    interpAlpha: number = 1,
    extraLights?: readonly DynamicLight[],
    glowOnly: boolean = false,
  ): DynamicLight[] {
    const lights: DynamicLight[] = [];
    const alpha = Math.max(0, Math.min(1, interpAlpha));

    if (!glowOnly) {
      // 1. Player 2-tier visibility circles:
      //    Outer visibility: 108 (Eyes: 144, Horror: 118, dead: 58)
      //    Inner full-bright: 38 (Eyes: 54, Horror: 42, dead: 20)
      const isEyes = state.player.mutant === 'eyes';
      const isHorror = state.player.mutant === 'horror';
      const playerOuter = state.player.alive ? (isEyes ? 144 : isHorror ? 118 : 108) : 58;
      const playerInner = state.player.alive ? (isEyes ? 54 : isHorror ? 42 : 38) : 20;
      lights.push({
        x: playerX,
        y: playerY,
        radius: playerOuter,
        innerRadius: playerInner,
        intensity: 1,
      });
    }

    // 2. Glowing projectiles (lasers, plasma, flames, lightning, rad beam, boss orbs, rockets)
    for (let i = 0; i < state.projectiles.length; i++) {
      const p = state.projectiles[i]!;
      const pos = lerpPos(p.prevX, p.prevY, p.x, p.y, alpha, 96);
      const px = pos.x;
      const py = pos.y;
      const flicker = ((state.tick + i * 3) & 3) === 0 ? 1 : ((state.tick + i * 3) & 3) === 2 ? -1 : 0;
      switch (p.kind) {
        case 'laser':
        case 'enemy_laser': {
          const laserGlow = resolveLaserGlowColor(
            p.kind === 'enemy_laser' || p.team === 'enemy',
            state.map.biome,
            state.map.areaCode,
            p.weaponId,
            p.isUltra,
            p.sourceCause,
            p.sourceSprite,
            p.sprite,
          );
          lights.push({
            x: px,
            y: py,
            radius: 36,
            innerRadius: 22,
            intensity: 1,
            glowColor: laserGlow,
            glowCoreColor: '#ffd6d6',
            glowRadius: 15,
            glowAlpha: 0.16,
            priority: true,
          });
          if (p.beamOriginX !== undefined && p.beamOriginY !== undefined) {
            lights.push({
              x: (p.beamOriginX + px) * 0.5,
              y: (p.beamOriginY + py) * 0.5,
              radius: 34,
              innerRadius: 18,
              intensity: 1,
              glowColor: laserGlow,
              glowRadius: 12,
              glowAlpha: 0.11,
              priority: true,
            });
          }
          break;
        }
        case 'plasma':
        case 'enemy_plasma':
          lights.push({
            x: px,
            y: py,
            radius: p.sprite === 'sprNothingBeam' ? 48 : 36,
            innerRadius: 22,
            intensity: 1,
            glowColor: '#42ff78',
            glowCoreColor: '#caffd8',
            glowRadius: p.sprite === 'sprNothingBeam' ? 22 : 15 + flicker,
            glowAlpha: p.sprite === 'sprNothingBeam' ? 0.17 : 0.15,
            priority: true,
          });
          break;
        case 'flame':
        case 'enemy_flame':
          lights.push({
            x: px,
            y: py,
            radius: 32,
            innerRadius: 18,
            intensity: 1,
            glowColor: '#ff8424',
            glowRadius: 13 + flicker,
            glowAlpha: 0.14,
            priority: true,
          });
          break;
        case 'lightning':
          lights.push({
            x: px,
            y: py,
            radius: 36,
            innerRadius: 22,
            intensity: 1,
            glowColor: '#56e4ff',
            glowCoreColor: '#d8fbff',
            glowRadius: 16 + flicker,
            glowAlpha: 0.17,
            priority: true,
          });
          break;
        case 'rad_beam': {
          const isHorrorB = p.team === 'player' && state.player.mutant === 'horror' && state.player.skin === 'b';
          lights.push({
            x: px,
            y: py,
            radius: Math.min(44, 30 + Math.round(p.radius * 1.5)),
            innerRadius: 22,
            intensity: 1,
            glowColor: isHorrorB ? '#c252ff' : '#46ff78',
            glowRadius: Math.min(20, 12 + Math.round(p.radius)),
            glowAlpha: 0.14,
            priority: true,
          });
          break;
        }
        case 'boss_orb':
          lights.push({
            x: px,
            y: py,
            radius: p.sprite === 'sprLastBall' ? 44 : 36,
            innerRadius: p.sprite === 'sprLastBall' ? 24 : 22,
            intensity: 1,
            glowColor: p.sprite === 'sprLastBall' ? '#48b8ff' : '#58ff84',
            glowRadius: p.sprite === 'sprLastBall' ? 19 : 16,
            glowAlpha: 0.14,
            priority: true,
          });
          break;
        case 'rocket':
        case 'nuke':
        case 'boss_missile':
          lights.push({
            x: px,
            y: py,
            radius: 30,
            innerRadius: 16,
            intensity: 1,
            glowColor: '#ff9630',
            glowRadius: 11 + flicker,
            glowAlpha: 0.13,
            priority: true,
          });
          break;
        default:
          if (p.sprite === 'sprLastBall') {
            lights.push({
              x: px,
              y: py,
              radius: 44,
              innerRadius: 24,
              intensity: 1,
              glowColor: '#48b8ff',
              glowRadius: 19,
              glowAlpha: 0.14,
              priority: true,
            });
          } else if (p.sprite === 'sprTrapFire') {
            lights.push({
              x: px,
              y: py,
              radius: 32,
              innerRadius: 18,
              intensity: 1,
              glowColor: '#ff7e22',
              glowCoreColor: '#ffe07a',
              glowRadius: 14 + flicker,
              glowAlpha: 0.16,
              priority: true,
            });
          } else if (p.sprite === 'sprFrogQueenBall') {
            lights.push({
              x: px,
              y: py,
              radius: 34,
              innerRadius: 18,
              intensity: 1,
              glowColor: '#6cff5c',
              glowRadius: 14,
              glowAlpha: 0.13,
            });
          }
          break;
      }
    }

    // 3. Props: tight small visibility circles for passive landmarks & glowing setpieces
    for (let i = 0; i < state.props.length; i++) {
      const prop = state.props[i]!;
      if (prop.kind === 'rad_canister' && !prop.opened) {
        const pulse = Math.round(Math.sin(state.tick * 0.16 + prop.id));
        lights.push({
          x: prop.x,
          y: prop.y,
          radius: 34,
          innerRadius: 20,
          intensity: 1,
          glowColor: '#48ff76',
          glowRadius: 16 + pulse,
          glowAlpha: 0.11,
        });
      } else if (prop.kind === 'rad_maggot_canister' && !prop.opened) {
        lights.push({
          x: prop.x,
          y: prop.y,
          radius: 38,
          innerRadius: 22,
          intensity: 1,
          glowColor: '#58ff68',
          glowRadius: 18,
          glowAlpha: 0.12,
        });
      } else if (prop.kind === 'idpd_canister' && !prop.opened) {
        lights.push({
          x: prop.x,
          y: prop.y,
          radius: 32,
          innerRadius: 18,
          intensity: 1,
          glowColor: '#4cb8ff',
          glowRadius: 14,
          glowAlpha: 0.1,
        });
      } else if (prop.kind === 'throne_generator' && prop.hp > 0) {
        const pulse = Math.round(Math.sin(state.tick * 0.18 + prop.id));
        lights.push({
          x: prop.x,
          y: prop.y,
          radius: 34,
          innerRadius: 20,
          intensity: 1,
          glowColor: '#48ff7c',
          glowRadius: 18 + pulse,
          glowAlpha: 0.12,
        });
      } else if (prop.kind === 'small_generator' && prop.hp > 0) {
        lights.push({
          x: prop.x,
          y: prop.y,
          radius: 36,
          innerRadius: 20,
          intensity: 1,
          glowColor: '#48ff7c',
          glowRadius: 17,
          glowAlpha: 0.11,
        });
      } else if (prop.kind === 'proto_statue') {
        const charging = prop.hp < prop.maxHp || (prop.radsStored ?? 0) > 0;
        lights.push({
          x: prop.x,
          y: prop.y,
          radius: charging ? 48 : 34,
          innerRadius: charging ? 24 : 20,
          intensity: 1,
        });
      } else if (prop.kind === 'proto_chest') {
        lights.push({ x: prop.x, y: prop.y, radius: 34, innerRadius: 20, intensity: 1 });
      } else if (prop.kind === 'snare_trap') {
        lights.push({
          x: prop.x,
          y: prop.y,
          radius: 34,
          innerRadius: 20,
          intensity: 1,
        });
      } else if (prop.kind === 'necro_revive_area') {
        lights.push({ x: prop.x, y: prop.y, radius: 48, innerRadius: 28, intensity: 1 });
      } else if (prop.kind === 'torch' && prop.hp > 0) {
        const flick = Math.round(Math.sin(state.tick * 0.37 + prop.id * 1.9) * 2);
        lights.push({
          x: prop.x,
          y: prop.y - 3,
          radius: 42,
          innerRadius: 24,
          intensity: 1,
          glowColor: '#ff9632',
          glowCoreColor: '#ffe082',
          glowRadius: 19 + flick,
          glowAlpha: 0.14,
        });
      } else if (prop.kind === 'chandelier' && prop.hp > 0) {
        const flick = Math.round(Math.sin(state.tick * 0.33 + prop.id * 1.3));
        lights.push({
          x: prop.x,
          y: prop.y - 4,
          radius: 44,
          innerRadius: 24,
          intensity: 1,
          glowColor: '#ffa23e',
          glowRadius: 20 + flick,
          glowAlpha: 0.13,
        });
      } else if (prop.kind === 'frog_egg' && prop.hp > 0) {
        lights.push({ x: prop.x, y: prop.y, radius: 32, innerRadius: 18, intensity: 1 });
      } else if (prop.kind === 'fire_trap' && prop.hp > 0) {
        const flick = Math.round(Math.sin(state.tick * 0.42 + prop.id * 2.1) * 1.5);
        lights.push({
          x: prop.x,
          y: prop.y,
          radius: 32,
          innerRadius: 18,
          intensity: 1,
          glowColor: '#ff7420',
          glowRadius: 15 + flick,
          glowAlpha: 0.13,
        });
      } else if (prop.kind === 'big_tv' && prop.hp > 0) {
        lights.push({ x: prop.x, y: prop.y, radius: 52, innerRadius: 28, intensity: 1 });
      } else if (prop.kind === 'venuz_tv' && prop.hp > 0) {
        lights.push({ x: prop.x, y: prop.y - 12, radius: 64, innerRadius: 34, intensity: 1 });
      } else if ((prop.kind === 'giant_weapon_chest' || prop.kind === 'giant_ammo_chest') && !prop.opened) {
        lights.push({ x: prop.x, y: prop.y, radius: 46, innerRadius: 24, intensity: 1 });
      } else if ((prop.kind === 'terminal' || prop.kind === 'server') && prop.hp > 0) {
        lights.push({ x: prop.x, y: prop.y - 2, radius: 28, innerRadius: 16, intensity: 1 });
      } else if (prop.sprite) {
        const spr = prop.sprite;
        if (
          spr === 'sprStreetLight' ||
          spr === 'sprTorch' ||
          spr === 'sprWallTorch' ||
          spr === 'sprChandelier' ||
          spr.startsWith('sprCrystalProp') ||
          spr === 'sprMutantTube' ||
          spr === 'sprTube' ||
          spr === 'sprSmallGenerator' ||
          spr === 'sprRadChestMaggot'
        ) {
          const isCrystal = spr.startsWith('sprCrystalProp');
          const isFlame = spr === 'sprTorch' || spr === 'sprWallTorch' || spr === 'sprChandelier';
          const isTube = spr === 'sprMutantTube' || spr === 'sprTube';
          const shimmer = Math.round(Math.sin(state.tick * 0.24 + prop.id * 1.7) * 2);
          lights.push({
            x: prop.x,
            y: prop.y - 3,
            radius: 34,
            innerRadius: 20,
            intensity: 1,
            glowColor: isCrystal
              ? (state.map.biome === 'caves' && (prop.id & 1) === 1 ? '#5eeaff' : '#c86cff')
              : isFlame
                ? '#ff9834'
                : isTube
                  ? '#4cff9e'
                  : undefined,
            glowRadius: isCrystal || isFlame || isTube ? 17 + shimmer : undefined,
            glowAlpha: isCrystal ? 0.14 : isFlame ? 0.13 : isTube ? 0.11 : undefined,
          });
        } else if (spr === 'sprReviveArea' || spr === 'sprNecroReviveArea' || spr === 'sprPopoReviveArea') {
          lights.push({ x: prop.x, y: prop.y, radius: 48, innerRadius: 28, intensity: 1 });
        } else if (spr === 'sprFrogEgg' || spr === 'sprTrap') {
          lights.push({ x: prop.x, y: prop.y, radius: 32, innerRadius: 18, intensity: 1 });
        } else if (spr === 'sprBigTVOn' || spr === 'sprBigTVTurnOn' || spr === 'sprVenuzTV') {
          lights.push({ x: prop.x, y: prop.y, radius: 52, innerRadius: 28, intensity: 1 });
        } else if (spr === 'sprGiantWepChest' || spr === 'sprGiantAmmoChest') {
          lights.push({ x: prop.x, y: prop.y, radius: 46, innerRadius: 24, intensity: 1 });
        } else if (
          spr === 'sprPalacePillar' ||
          spr === 'sprNuclearPillar' ||
          spr === 'sprSodaMachine' ||
          spr === 'sprIceFlower' ||
          spr === 'sprIceFlowerIdle' ||
          spr === 'sprServer' ||
          spr === 'sprTerminal' ||
          spr === 'sprProtoChest'
        ) {
          lights.push({ x: prop.x, y: prop.y - 3, radius: 28, innerRadius: 16, intensity: 1 });
        } else if (spr === 'sprCampfire') {
          const flick = Math.round(Math.sin(state.tick * 0.4 + prop.id) * 3 + Math.cos(state.tick * 0.63) * 1.5);
          lights.push({
            x: prop.x,
            y: prop.y + 1,
            radius: 68,
            innerRadius: 34,
            intensity: 1,
            glowColor: '#ff902c',
            glowCoreColor: '#ffe282',
            glowRadius: 48 + flick,
            glowAlpha: 0.22,
            glowShape: 'oval',
            priority: true,
          });
        }
      }
    }

    // 4. Rad & Cursed pickups (darkness holes only — no glow punches on bright biomes)
    if (!glowOnly) {
      for (let i = 0; i < state.pickups.length; i++) {
        const pk = state.pickups[i]!;
        if (pk.kind === 'rad' || pk.kind === 'big_rad') {
          const pkPos = lerpPos(pk.prevX ?? pk.x, pk.prevY ?? pk.y, pk.x, pk.y, alpha, 56);
          lights.push({
            x: pkPos.x,
            y: pkPos.y,
            radius: pk.kind === 'big_rad' ? 22 : 14,
            innerRadius: pk.kind === 'big_rad' ? 10 : 0,
            intensity: 1,
          });
        } else if (pk.kind === 'cursed_ammo') {
          const pkPos = lerpPos(pk.prevX ?? pk.x, pk.prevY ?? pk.y, pk.x, pk.y, alpha, 56);
          lights.push({
            x: pkPos.x,
            y: pkPos.y,
            radius: 26,
            innerRadius: 14,
            intensity: 1,
          });
        } else if (pk.cursed) {
          const pkPos = lerpPos(pk.prevX ?? pk.x, pk.prevY ?? pk.y, pk.x, pk.y, alpha, 56);
          lights.push({
            x: pkPos.x,
            y: pkPos.y,
            radius: 22,
            innerRadius: 10,
            intensity: 1,
          });
        }
      }
    }

    // 5. Active portal vortex
    if (state.portal.active) {
      const wave = Math.sin(state.tick * 0.25);
      const pulse = Math.round(68 + wave * 3);
      const target = state.portal.targetArea;
      const portalGlow =
        target === 'vault'
          ? '#4cff88'
          : target === '$$$'
            ? '#ffd84a'
            : target === '1-?' || target === 'hq-1' || target === 'hq-2' || target === 'hq-3'
              ? '#4cb8ff'
              : '#b85eff';
      const portalCore =
        target === 'vault'
          ? '#b8ffd0'
          : target === '$$$'
            ? '#fff2a8'
            : target === '1-?' || target === 'hq-1' || target === 'hq-2' || target === 'hq-3'
              ? '#b4e8ff'
              : '#6cff9a';
      lights.push({
        x: state.portal.x,
        y: state.portal.y,
        radius: pulse,
        innerRadius: 30,
        intensity: 1,
        glowColor: portalGlow,
        glowCoreColor: portalCore,
        glowRadius: Math.round(28 + wave * 3),
        glowAlpha: 0.16,
        priority: true,
      });
    }

    // 6. Bosses, Rebel allies, Plant saplings, & luminous enemies
    for (let i = 0; i < state.enemies.length; i++) {
      const e = state.enemies[i]!;
      const ePos = lerpPos(e.prevX, e.prevY, e.x, e.y, alpha, 56);
      const ex = ePos.x;
      const ey = ePos.y;
      if (e.defId === 'hyper_crystal' || e.bossId === 'hyper_crystal') {
        lights.push({
          x: ex,
          y: ey,
          radius: 78,
          innerRadius: 36,
          intensity: 1,
          glowColor: '#cc68ff',
          glowCoreColor: '#88f2ff',
          glowRadius: 24,
          glowAlpha: 0.15,
        });
      } else if (e.defId === 'captain' || e.bossId === 'captain') {
        lights.push({
          x: ex,
          y: ey,
          radius: 72,
          innerRadius: 34,
          intensity: 1,
        });
      } else if (e.isBoss) {
        lights.push({
          x: ex,
          y: ey,
          radius: 68,
          innerRadius: 30,
          intensity: 1,
        });
      } else if (e.friendly) {
        const isSapling = e.defId === 'plant_sapling' || e.defId === 'sapling';
        lights.push({
          x: ex,
          y: ey,
          radius: isSapling ? 32 : 54,
          innerRadius: isSapling ? 14 : 20,
          intensity: 1,
        });
      } else if (e.defId === 'enemy_horror') {
        lights.push({
          x: ex,
          y: ey,
          radius: 56,
          innerRadius: 28,
          intensity: 1,
        });
      } else if (e.defId === 'cursed_laser_crystal') {
        lights.push({
          x: ex,
          y: ey,
          radius: 38,
          innerRadius: 22,
          intensity: 1,
          glowColor: '#b848ff',
          glowRadius: 16,
          glowAlpha: 0.13,
        });
      } else if (
        e.defId === 'laser_crystal' ||
        e.defId === 'lightning_crystal' ||
        e.defId === 'guardian' ||
        e.defId === 'explo_guardian' ||
        e.defId === 'fireballer' ||
        e.defId === 'super_fireballer'
      ) {
        const enemyGlow =
          e.defId === 'lightning_crystal'
            ? '#5ce4ff'
            : e.defId === 'laser_crystal'
              ? '#ff52d4'
              : e.defId === 'guardian' || e.defId === 'explo_guardian'
                ? '#4eff82'
                : '#ff8a28';
        lights.push({
          x: ex,
          y: ey,
          radius: 34,
          innerRadius: 20,
          intensity: 1,
          glowColor: enemyGlow,
          glowRadius: 15,
          glowAlpha: 0.12,
        });
      } else if (e.defId === 'fire_trap') {
        const flick = ((state.tick + e.id) & 2) === 0 ? 1 : -1;
        lights.push({
          x: ex,
          y: ey,
          radius: 32,
          innerRadius: 18,
          intensity: 1,
          glowColor: '#ff7420',
          glowRadius: 14 + flick,
          glowAlpha: 0.13,
        });
      } else if (e.defId === 'cursed_spider') {
        lights.push({
          x: ex,
          y: ey,
          radius: 26,
          innerRadius: 14,
          intensity: 1,
        });
      } else if (e.defId === 'rad_maggot') {
        lights.push({
          x: ex,
          y: ey,
          radius: 20,
          innerRadius: 10,
          intensity: 1,
        });
      }
    }

    // 7. Explosions & glowing combat particles
    for (let i = 0; i < state.particles.length; i++) {
      const pt = state.particles[i]!;
      if (
        pt.kind === 'explosion' ||
        pt.kind === 'popo_explo' ||
        pt.kind === 'gamma_blast' ||
        pt.kind === 'portal_clear' ||
        pt.kind === 'fire' ||
        pt.kind === 'trap_fire' ||
        pt.kind === 'plasma' ||
        pt.kind === 'muzzle' ||
        pt.kind === 'laser_hit' ||
        pt.kind === 'frog_heal'
      ) {
        const lifeFrac = pt.maxLifeTicks > 0 ? pt.lifeTicks / pt.maxLifeTicks : 0.5;
        const isBlast =
          pt.kind === 'explosion' ||
          pt.kind === 'popo_explo' ||
          pt.kind === 'gamma_blast' ||
          pt.kind === 'portal_clear';
        const outerR = isBlast
          ? Math.round(Math.min(62, Math.max(30, pt.size * 2.2) * (0.65 + 0.35 * lifeFrac)))
          : Math.round(Math.min(36, Math.max(18, pt.size * 1.8) * (0.65 + 0.35 * lifeFrac)));
        const innerR = isBlast
          ? Math.round(Math.min(38, Math.max(18, pt.size * 1.4) * (0.65 + 0.35 * lifeFrac)))
          : Math.round(Math.min(22, Math.max(10, pt.size * 1.0) * (0.65 + 0.35 * lifeFrac)));
        const ptGlowColor =
          pt.kind === 'popo_explo'
            ? '#5ec8ff'
            : pt.kind === 'gamma_blast' || pt.kind === 'frog_heal' || pt.kind === 'plasma'
              ? '#4eff7a'
              : pt.kind === 'portal_clear'
                ? '#c872ff'
                : pt.kind === 'laser_hit'
                  ? '#ff5858'
                  : pt.kind === 'muzzle'
                    ? '#ffb848'
                    : lifeFrac > 0.62
                      ? '#ffd468'
                      : '#ff7e24';
        lights.push({
          x: pt.x,
          y: pt.y,
          radius: outerR,
          innerRadius: innerR,
          intensity: 1,
          glowColor: ptGlowColor,
          glowCoreColor: isBlast && lifeFrac > 0.5 ? '#fff6d6' : undefined,
          glowRadius: isBlast
            ? Math.round(Math.min(30, outerR * 0.5))
            : Math.round(Math.min(18, outerR * 0.45)),
          glowAlpha: isBlast ? 0.12 + 0.12 * lifeFrac : 0.08 + 0.1 * lifeFrac,
          priority: true,
        });
      }
    }

    // 8. Transient render-side blast & muzzle flash lights
    if (extraLights) {
      for (let i = 0; i < extraLights.length; i++) {
        lights.push(extraLights[i]!);
      }
    }

    return lights;
  }

  /**
   * Renders compact 1x pixel-stepped additive light punches (zero blurry radial gradients)
   * for active combat flashes, beams, plasma, lightning, crystals, portals, fire traps, and campfires.
   */
  private renderGlowPunches(
    mainCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    lights: readonly DynamicLight[],
    viewLeft: number,
    viewTop: number,
    w: number,
    h: number,
    alphaScale: number,
    isHardDark: boolean,
  ): void {
    if (lights.length === 0 || alphaScale <= 0) return;

    // Fast pre-scan: avoid save()/restore() and globalCompositeOperation='lighter' switch when 0 glows are visible
    let hasVisibleGlow = false;
    for (let i = 0; i < lights.length; i++) {
      const l = lights[i]!;
      if (!l.glowColor || !l.glowRadius || !l.glowAlpha) continue;
      const gr = Math.round(l.glowRadius);
      if (gr < 3) continue;
      const scrX = Math.round(l.x - viewLeft);
      const scrY = Math.round(l.y - viewTop);
      if (scrX + gr < 0 || scrX - gr > w || scrY + gr < 0 || scrY - gr > h) continue;
      const biomeGain = isHardDark ? 1.0 : l.glowShape === 'oval' ? 1.0 : 0.72;
      if (Math.min(0.24, l.glowAlpha * alphaScale * biomeGain) >= 0.025) {
        hasVisibleGlow = true;
        break;
      }
    }
    if (!hasVisibleGlow) return;

    let drawn = 0;
    const drawOne = (l: DynamicLight): void => {
      if (drawn >= MAX_GLOW_PUNCHES_PER_FRAME) return;
      if (!l.glowColor || !l.glowRadius || !l.glowAlpha) return;
      const gr = Math.round(l.glowRadius);
      if (gr < 3) return;
      const scrX = Math.round(l.x - viewLeft);
      const scrY = Math.round(l.y - viewTop);
      if (scrX + gr < 0 || scrX - gr > w || scrY + gr < 0 || scrY - gr > h) return;

      // Slightly tighter brightness in sunlit bright biomes so floors stay razor-crisp and never milky
      const biomeGain = isHardDark ? 1.0 : l.glowShape === 'oval' ? 1.0 : 0.72;
      const baseAlpha = Math.min(0.24, l.glowAlpha * alphaScale * biomeGain);
      if (baseAlpha < 0.025) return;

      const isOval = l.glowShape === 'oval';
      const innerR = Math.max(2, Math.round(gr * 0.58));
      mainCtx.globalAlpha = baseAlpha * 0.46;
      if (isOval) {
        mainCtx.fillStyle = l.glowColor;
        fillPixelOval(mainCtx, scrX, scrY, gr, Math.max(2, Math.round(gr * 0.68)));
      } else {
        this.drawPixelDiscCached(mainCtx, scrX, scrY, gr, l.glowColor);
      }

      mainCtx.globalAlpha = baseAlpha * 0.68;
      if (isOval) {
        mainCtx.fillStyle = l.glowColor;
        fillPixelOval(mainCtx, scrX, scrY, innerR, Math.max(2, Math.round(innerR * 0.68)));
      } else {
        this.drawPixelDiscCached(mainCtx, scrX, scrY, innerR, l.glowColor);
      }

      if (l.glowCoreColor && gr >= 8) {
        const coreR = Math.max(2, Math.round(gr * 0.3));
        mainCtx.globalAlpha = Math.min(0.24, baseAlpha * 0.78);
        if (isOval) {
          mainCtx.fillStyle = l.glowCoreColor;
          fillPixelOval(mainCtx, scrX, scrY, coreR, Math.max(2, Math.round(coreR * 0.65)));
        } else {
          this.drawPixelDiscCached(mainCtx, scrX, scrY, coreR, l.glowCoreColor);
        }
      }
      drawn += 1;
    };

    mainCtx.save();
    mainCtx.imageSmoothingEnabled = false;
    mainCtx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < lights.length && drawn < MAX_GLOW_PUNCHES_PER_FRAME; i++) {
      const l = lights[i]!;
      if (l.priority) drawOne(l);
    }
    for (let i = 0; i < lights.length && drawn < MAX_GLOW_PUNCHES_PER_FRAME; i++) {
      const l = lights[i]!;
      if (!l.priority) drawOne(l);
    }
    mainCtx.globalCompositeOperation = 'source-over';
    mainCtx.globalAlpha = 1;
    mainCtx.restore();
  }

  /**
   * Renders crisp 1x pixel-stepped colored dynamic glow punches and, in dark biomes,
   * Nuclear Throne's true 2-tier 1x pixel-hard circular darkness:
   * - Glow pass: compact 2-step pixel-hard additive pools clipped naturally beneath the dark veil.
   * - Pass A: biome-tinted dim veil (~42-46%) with crisp full-bright inner circles punched out.
   * - Pass B: 100% pitch-black (`#000000`) mask with crisp outer visibility circles punched out.
   * - Campfire biome: cozy stepped dusk edge veil framing the flickering warm campfire pool.
   */
  render(
    mainCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    state: SimState,
    camera: CameraController,
    playerX: number,
    playerY: number,
    interpAlpha: number = 1,
    extraLights?: readonly DynamicLight[],
    viewOverride?: { left: number; top: number },
    isSteam: boolean = false,
  ): void {
    const darkness = Math.max(0, Math.min(1, state.map.darkness));
    const isHardDark =
      darkness >= 0.35 || (darkness > 0.01 && HARD_DARK_BIOMES.has(state.map.biome));
    const isCampfire = state.map.biome === 'campfire';

    const w = camera.viewportWidth;
    const h = camera.viewportHeight;
    const view = viewOverride ?? camera.getViewOrigin();
    const hasPotentialGlow =
      isCampfire ||
      (extraLights !== undefined && extraLights.length > 0) ||
      state.portal.active ||
      state.projectiles.length > 0 ||
      state.particles.length > 0 ||
      state.props.length > 0 ||
      state.enemies.length > 0;
    if (!isHardDark && !hasPotentialGlow) return;

    const lights = this.collectLightsInternal(
      state,
      playerX,
      playerY,
      interpAlpha,
      extraLights,
      !isHardDark,
    );
    this.renderGlowPunches(mainCtx, lights, view.left, view.top, w, h, isSteam ? 0.65 : 1, isHardDark);

    if (isCampfire && !isHardDark) {
      mainCtx.save();
      mainCtx.imageSmoothingEnabled = false;
      const bands: ReadonlyArray<[number, number]> = [
        [26, 0.14],
        [14, 0.22],
        [6, 0.3],
      ];
      for (let i = 0; i < bands.length; i++) {
        const [t, a] = bands[i]!;
        mainCtx.fillStyle = `rgba(14, 8, 16, ${a})`;
        mainCtx.fillRect(0, 0, w, t);
        mainCtx.fillRect(0, h - t, w, t);
        mainCtx.fillRect(0, t, t, h - t * 2);
        mainCtx.fillRect(w - t, t, t, h - t * 2);
      }
      mainCtx.restore();
      return;
    }

    if (!isHardDark) return;

    const surfW = w + 2;
    const surfH = h + 2;
    const anchorX = Math.floor(view.left) - 1;
    const anchorY = Math.floor(view.top) - 1;
    const blitX = anchorX - view.left;
    const blitY = anchorY - view.top;
    const lctx = this.ensureSurface(surfW, surfH);
    if (!lctx || !this.canvas) return;

    lctx.save();
    if (typeof lctx.setTransform === 'function') {
      lctx.setTransform(1, 0, 0, 1, 0, 0);
    }
    lctx.imageSmoothingEnabled = false;
    mainCtx.imageSmoothingEnabled = false;

    // ------------------------------------------------------------------------
    // PASS A: Mid-Ring Dim Veil with crisp pixel-hard inner full-bright holes
    // ------------------------------------------------------------------------
    lctx.globalCompositeOperation = 'source-over';
    lctx.globalAlpha = 1;
    lctx.clearRect(0, 0, surfW, surfH);
    lctx.fillStyle = DARK_BIOME_VEIL_COLORS[state.map.biome] ?? 'rgba(0, 0, 0, 0.42)';
    lctx.fillRect(0, 0, surfW, surfH);

    lctx.globalCompositeOperation = 'destination-out';
    lctx.fillStyle = '#000000';
    lctx.globalAlpha = 1;
    for (let i = 0; i < lights.length; i++) {
      const l = lights[i]!;
      const r = Math.round(l.innerRadius ?? 0);
      if (r <= 0) continue;
      const scrX = Math.round(l.x - anchorX);
      const scrY = Math.round(l.y - anchorY);
      if (scrX + r < 0 || scrX - r > surfW || scrY + r < 0 || scrY - r > surfH) continue;
      this.drawPixelDiscCached(lctx, scrX, scrY, r, '#000000');
    }
    mainCtx.drawImage(this.canvas, 0, 0, surfW, surfH, blitX, blitY, surfW, surfH);

    // ------------------------------------------------------------------------
    // PASS B: Outer 100% Pitch-Black (#000000) Mask with crisp outer visibility holes
    // ------------------------------------------------------------------------
    lctx.globalCompositeOperation = 'source-over';
    lctx.globalAlpha = 1;
    lctx.clearRect(0, 0, surfW, surfH);
    lctx.fillStyle = '#000000';
    lctx.fillRect(0, 0, surfW, surfH);

    lctx.globalCompositeOperation = 'destination-out';
    lctx.fillStyle = '#000000';
    lctx.globalAlpha = 1;
    for (let i = 0; i < lights.length; i++) {
      const l = lights[i]!;
      const r = Math.round(l.radius);
      if (r <= 0) continue;
      const scrX = Math.round(l.x - anchorX);
      const scrY = Math.round(l.y - anchorY);
      if (scrX + r < 0 || scrX - r > surfW || scrY + r < 0 || scrY - r > surfH) continue;
      this.drawPixelDiscCached(lctx, scrX, scrY, r, '#000000');
    }
    lctx.globalCompositeOperation = 'source-over';
    lctx.restore();

    mainCtx.drawImage(this.canvas, 0, 0, surfW, surfH, blitX, blitY, surfW, surfH);
  }
}
