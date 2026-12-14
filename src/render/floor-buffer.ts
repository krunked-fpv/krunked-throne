import {
  TILE_SIZE,
  TileType,
  type AreaDef,
  type BiomeId,
  type FloorDecal,
  type SpriteDef,
  type WorldMap,
} from '@/contracts';
import type { AssetBundle } from '@/assets';
import {
  BIOME_FALLBACK_PALETTES,
  BIOME_SPRITE_NUMBER,
  type UiDataProvider,
  DEFAULT_UI_DATA_PROVIDER,
} from '@/ui/data-provider';
import { fillPixelOval } from './glow-cache';
import { SpriteRenderer } from './sprites';

type FloorCanvas = HTMLCanvasElement | OffscreenCanvas;
type FloorCtx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/**
 * Exact video-matched solid continuous wall-top roof fill colors for Built-In Art mode.
 * Caves (#7a4eb4) & Labs (#12333b) match raw unshadowed wall colors and dim cleanly to
 * #44315e / #0d1919 under the 42% 2-tier darkness veil.
 */
export const BIOME_ROOF_COLORS: Readonly<Record<BiomeId, string>> = {
  desert: '#786147',
  oasis: '#58afa9',
  sewers: '#2c3729',
  pizza_sewers: '#303b2d',
  scrapyard: '#4e5560',
  mansion: '#726658',
  caves: '#7a4eb4',
  cursed_caves: '#643a98',
  frozen_city: '#627182',
  jungle: '#387022',
  labs: '#12333b',
  palace: '#582226',
  campfire: '#6c5a43',
  vault: '#35444f',
  hq: '#9aa6b4',
  crib: '#64406e',
};

const BUILTIN_ROOF_STRATA: Readonly<Partial<Record<BiomeId, { dark: string; light: string; fleck?: string; bandH: number }>>> = {
  desert: { dark: '#6e5840', light: '#80684d', fleck: '#634f39', bandH: 18 },
  campfire: { dark: '#62523c', light: '#756249', fleck: '#564734', bandH: 18 },
  sewers: { dark: '#263023', light: '#333f2f', fleck: '#3a4f32', bandH: 14 },
  pizza_sewers: { dark: '#2a3427', light: '#364333', fleck: '#424b33', bandH: 14 },
  scrapyard: { dark: '#454c56', light: '#575f6b', fleck: '#6a4b39', bandH: 16 },
  mansion: { dark: '#685d50', light: '#7c7061', bandH: 16 },
  caves: { dark: '#7046a6', light: '#8458be', fleck: '#5e398e', bandH: 14 },
  cursed_caves: { dark: '#5a338a', light: '#6f43a5', bandH: 14 },
  frozen_city: { dark: '#586778', light: '#6c7c8e', fleck: '#77889c', bandH: 18 },
  jungle: { dark: '#30611d', light: '#417d28', fleck: '#4b8b2e', bandH: 12 },
  palace: { dark: '#4e1e22', light: '#62272c', bandH: 14 },
  vault: { dark: '#2e3c46', light: '#3d4d59', bandH: 18 },
  hq: { dark: '#909caa', light: '#a4b0be', bandH: 18 },
  crib: { dark: '#593863', light: '#6f487a', bandH: 16 },
};

/**
 * Exact pixel-sampled Steam Pack `sprWall*Top` roof fill colors so Steam perimeter walls
 * melt into the continuous outer roof mass with ZERO rectangular halo seams!
 */
export const STEAM_BIOME_ROOF_COLORS: Readonly<Record<BiomeId, string>> = {
  desert: '#af8f6a',
  oasis: '#51d1c8',
  sewers: '#4c5946',
  pizza_sewers: '#4c5946',
  scrapyard: '#8a969e',
  mansion: '#8a7e6e',
  caves: '#8152bc',
  cursed_caves: '#c8781e',
  frozen_city: '#b4bdc5',
  jungle: '#2a900c',
  labs: '#12333b',
  palace: '#703232',
  campfire: '#9a8262',
  vault: '#485864',
  hq: '#b8c2cc',
  crib: '#84786a',
};

export function getBiomeRoofColor(biome: BiomeId, isSteam: boolean = false): string {
  const table = isSteam ? STEAM_BIOME_ROOF_COLORS : BIOME_ROOF_COLORS;
  return table[biome] ?? table.desert;
}

function posMod(v: number, m: number): number {
  const r = v % m;
  return r < 0 ? r + m : r;
}

/**
 * Paints a seamless, world-aligned solid biome wall-top roof rectangle on the 1x pixel grid.
 * - Oasis: subtle diagonal lighter water-sheen stripes across roof mass matching 05_oasis.png.
 * - Labs: crisp subtle 16px faint teal grid lines (`#1d464f`, dimming to `#142829` in 2-tier dark) matching 14_labs_6_1.png.
 * - All other biomes: pure exact solid roof color extending seamlessly to screen edges.
 */
export function fillBiomeRoofRect(
  ctx: FloorCtx,
  biome: BiomeId,
  worldX: number,
  worldY: number,
  w: number,
  h: number,
  dstX: number = worldX,
  dstY: number = worldY,
  isSteam: boolean = false,
): void {
  const ix = Math.round(dstX);
  const iy = Math.round(dstY);
  const iw = Math.round(w);
  const ih = Math.round(h);
  if (iw <= 0 || ih <= 0) return;

  ctx.fillStyle = getBiomeRoofColor(biome, isSteam);
  ctx.fillRect(ix, iy, iw, ih);

  if (biome === 'oasis') {
    // Subtle diagonal lighter turquoise water-sheen bands (world-aligned 45deg, zero tile seams!)
    const wx0 = Math.round(worldX);
    const wy0 = Math.round(worldY);
    const period = 56;
    const bandW = 14;
    ctx.fillStyle = isSteam ? '#5fdcd4' : '#65bcb6';
    for (let dy = 0; dy < ih; dy++) {
      const wy = wy0 + dy;
      const startPhase = posMod(wx0 + wy, period);
      let dx = startPhase < bandW ? 0 : period - startPhase;
      while (dx < iw) {
        const phase = posMod(wx0 + dx + wy, period);
        const run = Math.min(bandW - phase, iw - dx);
        if (run > 0) {
          ctx.fillRect(ix + dx, iy + dy, run, 1);
        }
        dx += period - phase;
      }
    }
  } else if (biome === 'labs') {
    // Crisp subtle 16px faint teal grid lines aligned to wall-top boundaries (wx % 16 === 0, wy % 16 === 8)
    const wx0 = Math.round(worldX);
    const wy0 = Math.round(worldY);
    ctx.fillStyle = '#1d464f';
    const firstVx = posMod(-wx0, 16);
    for (let dx = firstVx; dx < iw; dx += 16) {
      ctx.fillRect(ix + dx, iy, 1, ih);
    }
    const firstHy = posMod(8 - wy0, 16);
    for (let dy = firstHy; dy < ih; dy += 16) {
      ctx.fillRect(ix, iy + dy, iw, 1);
    }
  } else if (biome === 'jungle' && !isSteam) {
    // Seamless world-aligned lush leafy canopy across the entire Jungle roof mass (zero flat-green seam!)
    const wx0 = Math.round(worldX);
    const wy0 = Math.round(worldY);
    const cellW = 12;
    const cellH = 10;
    const gx0 = Math.floor(wx0 / cellW) - 1;
    const gx1 = Math.floor((wx0 + iw - 1) / cellW) + 1;
    const gy0 = Math.floor(wy0 / cellH) - 1;
    const gy1 = Math.floor((wy0 + ih - 1) / cellH) + 1;
    const clipRect = (rx: number, ry: number, rw: number, rh: number): void => {
      const x1 = Math.max(wx0, rx);
      const y1 = Math.max(wy0, ry);
      const x2 = Math.min(wx0 + iw, rx + rw);
      const y2 = Math.min(wy0 + ih, ry + rh);
      if (x2 > x1 && y2 > y1) {
        ctx.fillRect(ix + (x1 - wx0), iy + (y1 - wy0), x2 - x1, y2 - y1);
      }
    };

    for (let gy = gy0; gy <= gy1; gy++) {
      const rowShift = (gy & 1) === 0 ? 0 : 6;
      for (let gx = gx0; gx <= gx1; gx++) {
        const hVal = tileHash(gx, gy, 105);
        const cx = gx * cellW + rowShift + ((hVal & 3) - 1);
        const cy = gy * cellH + (((hVal >>> 2) & 3) - 1);
        ctx.fillStyle = '#295718';
        clipRect(cx - 2, cy + 2, 5, 2);
        clipRect(cx + 2, cy + 1, 2, 1);
        ctx.fillStyle = '#407d27';
        clipRect(cx - 2, cy, 5, 2);
        ctx.fillStyle = '#4e8f2f';
        clipRect(cx - 1, cy - 1, 3, 2);
        if ((hVal & 3) === 0) {
          ctx.fillStyle = '#5fa436';
          clipRect(cx, cy - 1, 2, 1);
        }
      }
    }
  } else if (!isSteam) {
    // Low-contrast, world-aligned stratified stone/concrete/frost texture so Built-In roof masses
    // read rich and grounded (zero flat untextured grey/muddy voids) while staying calmer than floors.
    const strata = BUILTIN_ROOF_STRATA[biome];
    if (strata) {
      const wx0 = Math.round(worldX);
      const wy0 = Math.round(worldY);
      const cellW = 24;
      const cellH = strata.bandH;
      const gx0 = Math.floor(wx0 / cellW) - 1;
      const gx1 = Math.floor((wx0 + iw - 1) / cellW) + 1;
      const gy0 = Math.floor(wy0 / cellH) - 1;
      const gy1 = Math.floor((wy0 + ih - 1) / cellH) + 1;
      const clipRect = (rx: number, ry: number, rw: number, rh: number): void => {
        const x1 = Math.max(wx0, rx);
        const y1 = Math.max(wy0, ry);
        const x2 = Math.min(wx0 + iw, rx + rw);
        const y2 = Math.min(wy0 + ih, ry + rh);
        if (x2 > x1 && y2 > y1) {
          ctx.fillRect(ix + (x1 - wx0), iy + (y1 - wy0), x2 - x1, y2 - y1);
        }
      };

      for (let gy = gy0; gy <= gy1; gy++) {
        const baseY = gy * cellH;
        const rowShift = (tileHash(gy, 11, 97) & 15) - 7;
        for (let gx = gx0; gx <= gx1; gx++) {
          const hVal = tileHash(gx, gy, 97);
          const baseX = gx * cellW + rowShift;
          const stepY = baseY + (hVal % Math.max(4, cellH - 4));
          const spanW = 10 + ((hVal >>> 4) % 15);
          if ((hVal & 7) < 2) {
            ctx.fillStyle = strata.dark;
            clipRect(baseX, stepY, spanW, 2);
            ctx.fillStyle = strata.light;
            clipRect(baseX + 2, stepY - 1, Math.max(4, spanW - 5), 1);
          } else if ((hVal & 7) === 3) {
            ctx.fillStyle = strata.light;
            clipRect(baseX + 3, stepY, Math.max(6, spanW - 4), 1);
          }
          const sx = baseX + ((hVal >>> 8) & 15);
          const sy = baseY + ((hVal >>> 12) % Math.max(4, cellH - 2));
          if ((hVal & 15) === 9) {
            ctx.fillStyle = strata.dark;
            clipRect(sx, sy, 4, 1);
          } else if (strata.fleck && (hVal & 31) === 19) {
            ctx.fillStyle = strata.fleck;
            clipRect(sx, sy, 2, 1);
          }
        }
      }
    }
  }
}

function createOffscreenCanvas(w: number, h: number): FloorCanvas | null {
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

function isWalkable(tile: number): boolean {
  return tile === TileType.Floor || tile === TileType.FloorCracked || tile === TileType.Carpet;
}

/**
 * Clips a Canvas 2D context strictly to walkable floor tiles intersecting a world-space rect.
 * Returns `false` if zero walkable tiles overlap so callers can skip drawing completely.
 * Fast-paths without modifying the clip stack when all intersecting tiles are walkable.
 */
export function clipCtxToWalkableTiles(
  ctx: FloorCtx,
  tiles: Uint8Array | null,
  mapWidth: number,
  mapHeight: number,
  tileSize: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): boolean {
  if (!tiles || mapWidth <= 0 || mapHeight <= 0 || tileSize <= 0) return true;
  const rawTx0 = Math.floor(minX / tileSize);
  const rawTy0 = Math.floor(minY / tileSize);
  const rawTx1 = Math.floor(maxX / tileSize);
  const rawTy1 = Math.floor(maxY / tileSize);
  const tx0 = Math.max(0, rawTx0);
  const ty0 = Math.max(0, rawTy0);
  const tx1 = Math.min(mapWidth - 1, rawTx1);
  const ty1 = Math.min(mapHeight - 1, rawTy1);
  if (tx0 > tx1 || ty0 > ty1) return false;

  let walkable = 0;
  let blocked = rawTx0 < 0 || rawTy0 < 0 || rawTx1 >= mapWidth || rawTy1 >= mapHeight ? 1 : 0;
  for (let ty = ty0; ty <= ty1; ty++) {
    const row = ty * mapWidth;
    for (let tx = tx0; tx <= tx1; tx++) {
      if (isWalkable(tiles[row + tx]!)) {
        walkable += 1;
      } else {
        blocked += 1;
      }
    }
  }
  if (walkable === 0) return false;
  if (blocked === 0) return true;

  if (
    typeof ctx.beginPath === 'function' &&
    typeof ctx.rect === 'function' &&
    typeof ctx.clip === 'function'
  ) {
    ctx.beginPath();
    for (let ty = ty0; ty <= ty1; ty++) {
      const row = ty * mapWidth;
      const py = ty * tileSize;
      for (let tx = tx0; tx <= tx1; tx++) {
        if (isWalkable(tiles[row + tx]!)) {
          ctx.rect(tx * tileSize, py, tileSize, tileSize);
        }
      }
    }
    ctx.clip();
  }
  return true;
}

function tileHash(tx: number, ty: number, salt: number = 0): number {
  let h = Math.imul(tx + 37, 374761393) ^ Math.imul(ty + 91, 668265263) ^ Math.imul(salt + 17, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (h ^ (h >>> 16)) >>> 0;
}

function shadeHexColor(hex: string, factor: number, lift: number = 0): string | null {
  if (hex.length !== 7 || hex.charCodeAt(0) !== 35) return null;
  const parsed = Number.parseInt(hex.slice(1), 16);
  if (!Number.isFinite(parsed)) return null;
  const r = Math.max(0, Math.min(255, Math.round(((parsed >>> 16) & 0xff) * factor + lift)));
  const g = Math.max(0, Math.min(255, Math.round(((parsed >>> 8) & 0xff) * factor + lift)));
  const b = Math.max(0, Math.min(255, Math.round((parsed & 0xff) * factor + lift)));
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}

function resolveIchorShades(baseColor: string): { rim: string; highlight: string } {
  const lower = baseColor.toLowerCase();
  if (lower === '#9e1924' || lower === '#9e1925') {
    return { rim: '#38070d', highlight: '#d92b3d' };
  }
  const rim = shadeHexColor(lower, 0.36) ?? '#38070d';
  const highlight = shadeHexColor(lower, 0.64, 92) ?? '#d92b3d';
  return { rim, highlight };
}

function isIntactSlab2x2(map: WorldMap, slabTx: number, slabTy: number): boolean {
  if (slabTx < 0 || slabTy < 0 || slabTx + 1 >= map.width || slabTy + 1 >= map.height) {
    return false;
  }
  const w = map.width;
  return (
    map.tiles[slabTy * w + slabTx] === TileType.Floor &&
    map.tiles[slabTy * w + slabTx + 1] === TileType.Floor &&
    map.tiles[(slabTy + 1) * w + slabTx] === TileType.Floor &&
    map.tiles[(slabTy + 1) * w + slabTx + 1] === TileType.Floor
  );
}

function isIntactPatch3x3(map: WorldMap, cx: number, cy: number): boolean {
  if (cx < 1 || cy < 1 || cx + 1 >= map.width || cy + 1 >= map.height) {
    return false;
  }
  const w = map.width;
  for (let dy = -1; dy <= 1; dy++) {
    const row = (cy + dy) * w;
    for (let dx = -1; dx <= 1; dx++) {
      if (map.tiles[row + cx + dx] !== TileType.Floor) return false;
    }
  }
  return true;
}

/**
 * Computes the aligned 16x16 quadrant sub-rect inside a 2x2 floor slab sprite.
 * Handles Steam oversized slabs like `sprFloor1B` (36x36 with origin=(2,2) border overhang)
 * by offsetting cleanly into the centered 32x32 core so zero 2px grid seams appear!
 */
export function computeSlabSubRect(
  sprite: SpriteDef,
  frameIndex: number,
  tx: number,
  ty: number,
  ts: number = TILE_SIZE,
): { subX: number; subY: number } {
  const coreSpan = ts * 2;
  const fCount = sprite.frames.length;
  const safeIdx = fCount > 0 ? ((Math.floor(frameIndex) % fCount) + fCount) % fCount : 0;
  const rect = sprite.frames[safeIdx];
  const targetW = rect ? rect.targetW : sprite.width;
  const targetH = rect ? rect.targetH : sprite.height;
  const targetX = rect ? rect.targetX : 0;
  const targetY = rect ? rect.targetY : 0;

  let offsetX = 0;
  if (targetW > coreSpan) {
    const extraX = targetW - coreSpan;
    const relOriginX = sprite.originX - targetX;
    offsetX = relOriginX > 0 && relOriginX <= extraX ? relOriginX : Math.floor(extraX / 2);
    offsetX = Math.max(0, Math.min(extraX, offsetX));
  }

  let offsetY = 0;
  if (targetH > coreSpan) {
    const extraY = targetH - coreSpan;
    const relOriginY = sprite.originY - targetY;
    offsetY = relOriginY > 0 && relOriginY <= extraY ? relOriginY : Math.floor(extraY / 2);
    offsetY = Math.max(0, Math.min(extraY, offsetY));
  }

  return {
    subX: offsetX + (tx & 1) * ts,
    subY: offsetY + (ty & 1) * ts,
  };
}

/**
 * Smooth deterministic 2D value noise (4-tile macro cell) so Frozen City ice tiles (`sprFloor5B`)
 * form large cohesive multi-tile frozen lakes matching 13_frozen_5_3.png (~50% on 5-3, ~22% on 5-1/5-2).
 */
function frozenIceNoise(tx: number, ty: number, salt: number): number {
  const cell = 4;
  const gx = Math.floor(tx / cell);
  const gy = Math.floor(ty / cell);
  const fx = (tx - gx * cell) / cell;
  const fy = (ty - gy * cell) / cell;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);

  const v00 = (tileHash(gx, gy, salt) & 1023) / 1023;
  const v10 = (tileHash(gx + 1, gy, salt) & 1023) / 1023;
  const v01 = (tileHash(gx, gy + 1, salt) & 1023) / 1023;
  const v11 = (tileHash(gx + 1, gy + 1, salt) & 1023) / 1023;

  const top = v00 + (v10 - v00) * sx;
  const bot = v01 + (v11 - v01) * sx;
  return top + (bot - top) * sy;
}

/**
 * Persistent 1x native-pixel offscreen level floor canvas (map.width * 16 x map.height * 16).
 * - Fills non-walkable regions with exact continuous biome wall-top roof colors (zero black voids)
 * - Renders biome floor tiles (sprFloor*, sprFloor*B cohesive ice lakes / floor variety, sprDetail*,
 *   sprFloor*Explo strictly for wall blasts, crisp Palace royal crimson carpet)
 * - Permanently bakes all FloorDecals (blood, scorch, rubble, acid, settled corpses, brass casings)
 * - Incrementally refreshes newly carved floor tiles when walls are destroyed mid-level
 */
export class FloorBuffer {
  private sprites: SpriteRenderer;
  private data: UiDataProvider;
  private canvas: FloorCanvas | null = null;
  private ctx: FloorCtx | null = null;

  private mapWidth = 0;
  private mapHeight = 0;
  private tileSize = TILE_SIZE;
  private pixelScale = 1;
  private isSteam = false;
  private lastTiles: Uint8Array | null = null;
  private bakedDecalCount = 0;

  constructor(bundle: AssetBundle, data: UiDataProvider = DEFAULT_UI_DATA_PROVIDER) {
    this.sprites = new SpriteRenderer(bundle);
    this.data = data;
    this.isSteam = bundle.sourceMode === 'steam';
  }

  setBundle(bundle: AssetBundle): void {
    this.sprites.setBundle(bundle);
    this.isSteam = bundle.sourceMode === 'steam';
  }

  setDataProvider(data: UiDataProvider): void {
    this.data = data;
  }

  getCanvas(): FloorCanvas | null {
    return this.canvas;
  }

  getPixelScale(): number {
    return this.pixelScale;
  }

  getDimensions(): { width: number; height: number } {
    return {
      width: this.mapWidth * this.tileSize,
      height: this.mapHeight * this.tileSize,
    };
  }

  getBakedDecalCount(): number {
    return this.bakedDecalCount;
  }

  private resolveBiomeSprites(map: WorldMap, areaDef?: AreaDef): {
    floorSprite: string;
    floorAltSprite: string;
    floorExploSprite: string;
    detailSprite: string;
  } {
    const num = BIOME_SPRITE_NUMBER[map.biome] ?? 1;
    const area = areaDef ?? this.data.getArea(map.areaCode) ?? this.data.getAreaByBiome(map.biome);
    const floorSprite = area?.floorSprite ?? `sprFloor${num}`;
    const floorExploSprite = area?.floorExploSprite ?? `sprFloor${num}Explo`;
    return {
      floorSprite,
      floorAltSprite: `${floorSprite}B`,
      floorExploSprite,
      detailSprite: `sprDetail${num}`,
    };
  }

  /**
   * Rebuilds the entire persistent 1x floor buffer for a newly entered level.
   */
  rebuild(map: WorldMap, areaDef?: AreaDef): void {
    this.mapWidth = map.width;
    this.mapHeight = map.height;
    this.tileSize = map.tileSize || TILE_SIZE;
    this.bakedDecalCount = 0;
    this.lastTiles = new Uint8Array(map.tiles);

    const logicalW = Math.max(1, this.mapWidth * this.tileSize);
    const logicalH = Math.max(1, this.mapHeight * this.tileSize);
    const desiredScale = 1;
    const pixelW = logicalW * desiredScale;
    const pixelH = logicalH * desiredScale;

    if (!this.canvas || this.canvas.width !== pixelW || this.canvas.height !== pixelH) {
      this.canvas = createOffscreenCanvas(pixelW, pixelH);
      this.ctx = this.canvas
        ? (this.canvas.getContext('2d', { alpha: false }) as FloorCtx | null)
        : null;
    }

    this.pixelScale = 1;
    if (!this.ctx) {
      return;
    }
    if (typeof this.ctx.setTransform === 'function') {
      this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    }
    this.ctx.imageSmoothingEnabled = false;
    this.ctx.clearRect(0, 0, logicalW, logicalH);

    fillBiomeRoofRect(this.ctx, map.biome, 0, 0, logicalW, logicalH, 0, 0, this.isSteam);

    this.renderTileRange(map, 0, 0, map.width - 1, map.height - 1, areaDef);
    this.stampBiomeFloorDecals(map);
  }

  private stampBiomeFloorDecals(map: WorldMap): void {
    const ctx = this.ctx;
    if (!ctx) return;
    if (map.biome !== 'pizza_sewers' || !this.sprites.hasSprite('sprPizzaSewerDecal')) {
      return;
    }
    const ts = this.tileSize;
    let stamped = 0;
    const maxDecals = 4;
    for (let ty = 2; ty < map.height - 2 && stamped < maxDecals; ty += 3) {
      for (let tx = 2; tx < map.width - 2 && stamped < maxDecals; tx += 3) {
        if (!isIntactPatch3x3(map, tx, ty)) continue;
        const h = tileHash(tx, ty, 202);
        if (h % 5 !== 0) continue;
        this.sprites.draw(ctx, 'sprPizzaSewerDecal', tx * ts + ts * 0.5, ty * ts + ts * 0.5, {
          frame: 0,
          alpha: 0.9,
          pixelSnap: true,
        });
        stamped += 1;
      }
    }
  }

  /**
   * Incrementally scans map.tiles against the last snapshot and refreshes ONLY
   * tiles that changed (e.g. walls carved by explosions, Hammerhead, Portal, or Throne)
   * without erasing existing battle decals elsewhere on the floor.
   */
  syncMapChanges(map: WorldMap, areaDef?: AreaDef): number {
    if (
      !this.lastTiles ||
      this.mapWidth !== map.width ||
      this.mapHeight !== map.height ||
      this.tileSize !== (map.tileSize || TILE_SIZE)
    ) {
      this.rebuild(map, areaDef);
      return map.width * map.height;
    }

    let changed = 0;
    for (let ty = 0; ty < map.height; ty++) {
      const row = ty * map.width;
      for (let tx = 0; tx < map.width; tx++) {
        const idx = row + tx;
        const cur = map.tiles[idx]!;
        if (cur !== this.lastTiles[idx]) {
          this.lastTiles[idx] = cur;
          this.renderTile(map, tx, ty, areaDef);
          changed += 1;
        }
      }
    }
    return changed;
  }

  /**
   * Explicitly refreshes a rectangular tile range (inclusive) on the floor buffer.
   */
  refreshTiles(
    map: WorldMap,
    minTx: number,
    minTy: number,
    maxTx: number,
    maxTy: number,
    areaDef?: AreaDef,
  ): void {
    const x0 = Math.max(0, minTx);
    const y0 = Math.max(0, minTy);
    const x1 = Math.min(map.width - 1, maxTx);
    const y1 = Math.min(map.height - 1, maxTy);
    this.renderTileRange(map, x0, y0, x1, y1, areaDef);
    if (this.lastTiles) {
      for (let ty = y0; ty <= y1; ty++) {
        const row = ty * map.width;
        for (let tx = x0; tx <= x1; tx++) {
          this.lastTiles[row + tx] = map.tiles[row + tx]!;
        }
      }
    }
  }

  private renderTileRange(
    map: WorldMap,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    areaDef?: AreaDef,
  ): void {
    if (!this.ctx) return;
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        this.renderTile(map, tx, ty, areaDef);
      }
    }
  }

  private drawFallbackIceTile(ctx: FloorCtx, px: number, py: number, ts: number): void {
    ctx.fillStyle = '#789eb7';
    ctx.fillRect(px, py, ts, ts);
    ctx.fillStyle = '#9ac0d8';
    for (let dy = 0; dy < ts; dy++) {
      for (let dx = 0; dx < ts; dx++) {
        const band = posMod(px + dx + py + dy, 16);
        if (band < 4 || (band >= 7 && band < 9)) {
          ctx.fillRect(px + dx, py + dy, 1, 1);
        }
      }
    }
  }

  private renderTile(map: WorldMap, tx: number, ty: number, areaDef?: AreaDef): void {
    const ctx = this.ctx;
    if (!ctx) return;

    const idx = ty * map.width + tx;
    const tile = map.tiles[idx] as TileType;
    const ts = this.tileSize;
    const px = tx * ts;
    const py = ty * ts;
    const pal = BIOME_FALLBACK_PALETTES[map.biome] ?? BIOME_FALLBACK_PALETTES.desert;

    if (!isWalkable(tile)) {
      fillBiomeRoofRect(ctx, map.biome, px, py, ts, ts, px, py, this.isSteam);
      return;
    }

    const variant = map.floorVariants[idx] ?? ((tx * 7 + ty * 13) & 3);
    const { floorSprite, floorAltSprite, floorExploSprite, detailSprite } = this.resolveBiomeSprites(map, areaDef);

    // Frozen City cohesive multi-tile ice lakes (`sprFloor5B`): ~50% of 5-3, ~22% of 5-1/5-2!
    let drewIceLake = false;
    if (map.biome === 'frozen_city' && tile === TileType.Floor) {
      const salt = map.areaCode === '5-3' ? 53 : map.areaCode === '5-2' ? 52 : 51;
      const iceVal = frozenIceNoise(tx, ty, salt);
      const iceThreshold = map.areaCode === '5-3' ? 0.52 : 0.24;
      if (iceVal < iceThreshold) {
        const altDef = this.sprites.getSprite(floorAltSprite);
        if (altDef && altDef.frames.length > 0) {
          const af0 = altDef.frames[0]!;
          if (af0.targetW >= ts * 2 && af0.targetH >= ts * 2) {
            const { subX, subY } = computeSlabSubRect(altDef, 0, tx, ty, ts);
            drewIceLake = this.sprites.drawSubRect(ctx, floorAltSprite, 0, subX, subY, ts, ts, px, py, ts, ts);
          } else {
            drewIceLake = this.sprites.draw(ctx, floorAltSprite, px, py, { frame: 0, pixelSnap: true });
          }
        }
        if (!drewIceLake) {
          this.drawFallbackIceTile(ctx, px, py, ts);
          drewIceLake = true;
        }
        if (drewIceLake && !this.isSteam) {
          // Crisp world-aligned 1x icy diagonal specular sheen ticks across frozen lake patches
          const ih = tileHash(tx, ty, 59);
          if ((ih & 1) === 0) {
            const gx = px + 2 + ((ih >>> 2) % Math.max(1, ts - 6));
            const gy = py + 2 + ((ih >>> 6) % Math.max(1, ts - 6));
            ctx.save();
            ctx.fillStyle = '#dcf6ff';
            ctx.globalAlpha = 0.28;
            ctx.fillRect(gx, gy + 2, 1, 1);
            ctx.fillRect(gx + 1, gy + 1, 1, 1);
            ctx.fillRect(gx + 2, gy, 1, 1);
            if ((ih & 6) === 0) {
              ctx.globalAlpha = 0.4;
              ctx.fillRect(gx + 1, gy + 1, 1, 1);
            }
            ctx.restore();
          }
        }
      }
    }

    // Draw base biome floor tile (handles both 32x32 slabs and 16x16 tiles seamlessly)
    let drewBase = drewIceLake;
    if (!drewBase) {
      const floorDef = this.sprites.getSprite(floorSprite);
      if (floorDef && floorDef.frames.length > 0) {
        const f0 = floorDef.frames[0]!;
        if (f0.targetW >= ts * 2 && f0.targetH >= ts * 2) {
          // 32x32 floor slab: sample aligned 16x16 quadrant so adjacent tiles form cohesive slabs
          const slabTx = tx & ~1;
          const slabTy = ty & ~1;
          const slabVariant = map.floorVariants[slabTy * map.width + slabTx] ?? variant;
          const { subX, subY } = computeSlabSubRect(floorDef, slabVariant, tx, ty, ts);
          drewBase = this.sprites.drawSubRect(ctx, floorSprite, slabVariant, subX, subY, ts, ts, px, py, ts, ts);

          // Subtle intact-floor variety using sprFloor*B slabs (~14% of intact 2x2 floor blocks).
          // Skip on Palace biome (7-1, 7-2, 7-3) so Palace floors stay 100% uniform dark charcoal diamond tiles!
          // Soften Steam Pizza Sewers sprFloor102B (stark neon-yellow contrast) via lower frequency & soft alpha blend.
          if (
            drewBase &&
            map.biome !== 'frozen_city' &&
            map.biome !== 'palace' &&
            tile === TileType.Floor &&
            this.sprites.hasSprite(floorAltSprite) &&
            isIntactSlab2x2(map, slabTx, slabTy)
          ) {
            const isSteamPizza = this.isSteam && map.biome === 'pizza_sewers';
            const altPeriod = isSteamPizza ? 19 : 7;
            const sh = tileHash(slabTx >> 1, slabTy >> 1, 7);
            if (sh % altPeriod === 0) {
              const altDef = this.sprites.getSprite(floorAltSprite);
              if (
                altDef &&
                altDef.frames.length > 0 &&
                altDef.frames[0]!.targetW >= ts * 2 &&
                altDef.frames[0]!.targetH >= ts * 2
              ) {
                const altFrame = (sh >>> 4) % Math.max(1, altDef.frames.length);
                const altSub = computeSlabSubRect(altDef, altFrame, tx, ty, ts);
                if (isSteamPizza) {
                  ctx.save();
                  ctx.globalAlpha = 0.42;
                  this.sprites.drawSubRect(ctx, floorAltSprite, altFrame, altSub.subX, altSub.subY, ts, ts, px, py, ts, ts);
                  ctx.restore();
                } else {
                  this.sprites.drawSubRect(ctx, floorAltSprite, altFrame, altSub.subX, altSub.subY, ts, ts, px, py, ts, ts);
                }
              }
            }
          }
        } else {
          drewBase = this.sprites.draw(ctx, floorSprite, px, py, { frame: variant, pixelSnap: true });
        }
      }
    }

    if (!drewBase) {
      ctx.fillStyle = ((tx + ty) & 1) === 0 ? pal.floor : pal.floorAlt;
      ctx.fillRect(px, py, ts, ts);
      ctx.fillStyle = pal.floorCracked;
      const sx = (variant * 5 + tx * 3) % (ts - 3);
      const sy = (variant * 7 + ty * 5) % (ts - 3);
      ctx.fillRect(px + sx + 1, py + sy + 1, 2, 1);
    }

    // Subtle damp toxic-green sheen ticks on intact Built-In Sewers floor tiles (zero tile seam breaks)
    if (
      !this.isSteam &&
      tile === TileType.Floor &&
      (map.biome === 'sewers' || map.biome === 'pizza_sewers')
    ) {
      const sh = tileHash(tx, ty, 73);
      if (sh % 6 === 0) {
        const sx = px + 2 + ((sh >>> 3) % Math.max(1, ts - 6));
        const sy = py + 3 + ((sh >>> 7) % Math.max(1, ts - 5));
        ctx.save();
        ctx.fillStyle = '#5ee886';
        ctx.globalAlpha = 0.19;
        ctx.fillRect(sx, sy, 3 + (sh & 1), 1);
        ctx.fillStyle = '#b4ffbf';
        ctx.globalAlpha = 0.24;
        ctx.fillRect(sx + 1, sy, 1, 1);
        ctx.restore();
      }
    }

    // Sparse authentic floor micro-details (sprDetail*) strictly on non-carpet, non-7-3 intact floor tiles
    if (
      tile === TileType.Floor &&
      map.areaCode !== '7-3' &&
      !drewIceLake &&
      this.sprites.hasSprite(detailSprite)
    ) {
      const dh = tileHash(tx, ty, 31);
      if (dh % 11 === 0) {
        const ox = 4 + ((dh >>> 4) % 9);
        const oy = 4 + ((dh >>> 8) % 9);
        const dFrame = (dh >>> 12) & 15;
        this.sprites.draw(ctx, detailSprite, px + ox, py + oy, {
          frame: dFrame,
          pixelSnap: true,
        });
      }
    }

    // Cracked / blasted floor overlay (strictly for FloorCracked tiles from wall blasts)
    if (tile === TileType.FloorCracked) {
      const drewExplo = this.sprites.draw(ctx, floorExploSprite, px, py, {
        frame: variant,
        pixelSnap: true,
      });
      if (!drewExplo) {
        ctx.fillStyle = pal.floorCracked;
        ctx.fillRect(px + 2, py + 2, ts - 4, ts - 4);
        ctx.fillStyle = '#141016';
        ctx.fillRect(px + 5, py + 4, 2, 6);
        ctx.fillRect(px + 7, py + 8, 4, 2);
      }
    }

    // Palace / Vault / Crib Carpet:
    // - Skip procedural carpet on 7-3 ONLY when full-length Steam sprCarpet is loaded
    // - Skip procedural carpet on $$$ Crib when sprVenuzCarpet is loaded (drawn cleanly in Layer 2!)
    if (tile === TileType.Carpet) {
      const carpetDef = this.sprites.getSprite('sprCarpet');
      const useSteamThroneCarpet =
        map.areaCode === '7-3' &&
        this.sprites.hasSprite('sprCarpet') &&
        carpetDef !== undefined &&
        carpetDef.height >= 200;
      const useVenuzRug =
        (map.biome === 'crib' || map.areaCode === '$$$') &&
        this.sprites.hasSprite('sprVenuzCarpet');
      if (!useSteamThroneCarpet && !useVenuzRug) {
        this.drawCarpetTile(ctx, map, tx, ty, px, py, ts);
      }
    }
  }

  private drawCarpetTile(
    ctx: FloorCtx,
    map: WorldMap,
    tx: number,
    ty: number,
    px: number,
    py: number,
    ts: number,
  ): void {
    const leftCarpet = tx > 0 && map.tiles[ty * map.width + (tx - 1)] === TileType.Carpet;
    const rightCarpet = tx + 1 < map.width && map.tiles[ty * map.width + (tx + 1)] === TileType.Carpet;
    const topCarpet = ty > 0 && map.tiles[(ty - 1) * map.width + tx] === TileType.Carpet;
    const botCarpet = ty + 1 < map.height && map.tiles[(ty + 1) * map.width + tx] === TileType.Carpet;

    const isCrib = map.biome === 'crib' || map.areaCode === '$$$';
    const baseFill = isCrib ? '#6e1e38' : '#a01f31';
    const trimFill = isCrib ? '#e8bc38' : '#d8b85c';
    const innerShade = isCrib ? '#4e1228' : '#7a1524';

    // Authentic 1x Nuclear Throne royal carpet + crisp 1px gold side trim
    ctx.fillStyle = baseFill;
    ctx.fillRect(px, py, ts, ts);

    if (!leftCarpet) {
      ctx.fillStyle = trimFill;
      ctx.fillRect(px, py, 1, ts);
      ctx.fillStyle = innerShade;
      ctx.fillRect(px + 1, py, 1, ts);
    }
    if (!rightCarpet) {
      ctx.fillStyle = trimFill;
      ctx.fillRect(px + ts - 1, py, 1, ts);
      ctx.fillStyle = innerShade;
      ctx.fillRect(px + ts - 2, py, 1, ts);
    }
    if (!topCarpet) {
      ctx.fillStyle = trimFill;
      ctx.fillRect(px, py, ts, 1);
      ctx.fillStyle = innerShade;
      ctx.fillRect(px, py + 1, ts, 1);
    }
    if (!botCarpet) {
      ctx.fillStyle = trimFill;
      ctx.fillRect(px, py + ts - 1, ts, 1);
      ctx.fillStyle = innerShade;
      ctx.fillRect(px, py + ts - 2, ts, 1);
    }
  }

  private estimateDecalBounds(
    decal: FloorDecal,
    x: number,
    y: number,
    scale: number,
  ): { minX: number; minY: number; maxX: number; maxY: number } {
    let sprName: string | undefined;
    let sprScale = 1;
    let rotated = false;
    if (
      decal.sprite &&
      decal.kind !== 'corpse' &&
      decal.kind !== 'scorch' &&
      decal.kind !== 'casing' &&
      this.sprites.hasSprite(decal.sprite)
    ) {
      sprName = decal.sprite;
    } else if (decal.kind === 'corpse' && decal.sprite && this.sprites.hasSprite(decal.sprite)) {
      sprName = decal.sprite;
      sprScale = scale;
    } else if (decal.kind === 'scorch') {
      const cand = decal.sprite ?? (scale >= 1.2 ? 'sprScorch' : 'sprScorchmark');
      if (this.sprites.hasSprite(cand)) {
        sprName = cand;
      }
    } else if (decal.kind === 'casing' && decal.sprite && this.sprites.hasSprite(decal.sprite)) {
      sprName = decal.sprite;
      rotated = true;
    }

    if (sprName) {
      const def = this.sprites.getSprite(sprName);
      if (def) {
        if (rotated) {
          const rad = Math.ceil(Math.hypot(def.width, def.height) * sprScale) + 2;
          return { minX: x - rad, minY: y - rad, maxX: x + rad, maxY: y + rad };
        }
        const left = decal.facing === -1 ? def.width - def.originX : def.originX;
        const right = def.width - left;
        const top = def.originY;
        const bottom = def.height - top;
        const pad = decal.kind === 'scorch' && !this.isSteam ? 4 : 1;
        return {
          minX: x - Math.ceil(left * sprScale) - pad,
          minY: y - Math.ceil(top * sprScale) - pad,
          maxX: x + Math.ceil(right * sprScale) + pad,
          maxY: y + Math.ceil(bottom * sprScale) + pad,
        };
      }
    }

    switch (decal.kind) {
      case 'corpse':
        return { minX: x - 7, minY: y - 4, maxX: x + 7, maxY: y + 4 };
      case 'scorch': {
        const r = Math.max(4, Math.round(9 * scale)) + 4;
        return { minX: x - r, minY: y - r, maxX: x + r, maxY: y + r };
      }
      case 'blood': {
        const r = Math.max(2, Math.round(3.2 * scale)) + 13;
        return { minX: x - r, minY: y - r, maxX: x + r, maxY: y + r };
      }
      case 'acid': {
        const rx = Math.max(3, Math.round(5 * scale)) + 2;
        const ry = Math.max(2, Math.round(3.2 * scale)) + 3;
        return { minX: x - rx, minY: y - ry, maxX: x + rx, maxY: y + ry };
      }
      case 'rubble': {
        const s = Math.max(2, Math.round(3 * scale)) + 5;
        return { minX: x - s, minY: y - s, maxX: x + s, maxY: y + s };
      }
      case 'casing':
        return { minX: x - 5, minY: y - 5, maxX: x + 5, maxY: y + 5 };
      case 'footstep':
      default:
        return { minX: x - 2, minY: y - 2, maxX: x + 3, maxY: y + 2 };
    }
  }

  /**
   * Permanently bakes a battle decal (blood, scorch, rubble, acid, settled corpse, casing)
   * into the level's persistent 1x offscreen floor canvas on integer pixel coordinates,
   * strictly clipped to walkable floor tiles so decals never bleed onto wall roofs.
   */
  bakeDecal(decal: FloorDecal): void {
    this.bakedDecalCount += 1;
    const ctx = this.ctx;
    if (!ctx) return;

    const x = Math.round(decal.x);
    const y = Math.round(decal.y);
    const scale = decal.scale > 0 ? decal.scale : 1;
    const bounds = this.estimateDecalBounds(decal, x, y, scale);

    ctx.save();
    try {
      if (
        !clipCtxToWalkableTiles(
          ctx,
          this.lastTiles,
          this.mapWidth,
          this.mapHeight,
          this.tileSize,
          bounds.minX,
          bounds.minY,
          bounds.maxX,
          bounds.maxY,
        )
      ) {
        return;
      }
      this.drawDecalUnclipped(ctx, decal, x, y, scale);
    } finally {
      ctx.restore();
    }
  }

  private drawDecalUnclipped(
    ctx: FloorCtx,
    decal: FloorDecal,
    x: number,
    y: number,
    scale: number,
  ): void {

    // Explicit floor decal sprites (e.g., sprTrapScorchMark, sprPizzaSewerDecal) outside corpse/scorch/casing
    if (
      decal.sprite &&
      decal.kind !== 'corpse' &&
      decal.kind !== 'scorch' &&
      decal.kind !== 'casing' &&
      this.sprites.hasSprite(decal.sprite)
    ) {
      this.sprites.draw(ctx, decal.sprite, x, y, {
        frame: decal.frame ?? 0,
        flipX: decal.facing === -1,
        alpha: 0.9,
        pixelSnap: true,
      });
      return;
    }

    switch (decal.kind) {
      case 'corpse': {
        if (decal.sprite) {
          const drew = this.sprites.draw(ctx, decal.sprite, x, y, {
            frame: decal.frame ?? 0,
            flipX: decal.facing === -1,
            scaleX: scale,
            scaleY: scale,
            pixelSnap: true,
          });
          if (drew) return;
        }
        ctx.fillStyle = '#24171a';
        ctx.fillRect(x - 6, y - 3, 12, 6);
        ctx.fillStyle = decal.color || '#8c2828';
        ctx.fillRect(x - 5, y - 2, 10, 4);
        break;
      }

      case 'scorch': {
        const scorchSprite = decal.sprite ?? (scale >= 1.2 ? 'sprScorch' : 'sprScorchmark');
        const scorchDef = this.sprites.getSprite(scorchSprite);
        const drew = this.sprites.draw(ctx, scorchSprite, x, y, {
          frame: decal.frame ?? 0,
          scaleX: 1,
          scaleY: 1,
          alpha: 0.85,
          pixelSnap: true,
        });
        const seed = tileHash(x, y, Math.round(scale * 19) + 5);
        if (!drew) {
          const r = Math.max(4, Math.round(9 * scale));
          const ry = Math.max(2, Math.round(r * 0.64));
          ctx.save();
          ctx.globalAlpha = 0.42;
          ctx.fillStyle = '#2f272c';
          fillPixelOval(ctx, x, y, r + 2, ry + 1);
          ctx.globalAlpha = 0.8;
          ctx.fillStyle = decal.color || '#161118';
          fillPixelOval(ctx, x, y, r, ry);
          ctx.globalAlpha = 0.72;
          ctx.fillStyle = '#0a070c';
          fillPixelOval(ctx, x, y, Math.max(2, Math.round(r * 0.54)), Math.max(1, Math.round(ry * 0.52)));
          // Radial 1x blast soot spokes & fine ash flecks strictly inside estimateDecalBounds
          const rays = 6 + (seed & 1) * 2;
          ctx.fillStyle = '#1b141a';
          for (let k = 0; k < rays; k++) {
            const h = tileHash(x + k * 11, y - k * 7, seed);
            const ang = (k / rays) * Math.PI * 2 + ((h & 15) / 15 - 0.5) * 0.35;
            const d = r + 1 + (h % 3);
            const sx = x + Math.round(Math.cos(ang) * d);
            const sy = y + Math.round(Math.sin(ang) * d * 0.68);
            ctx.globalAlpha = 0.56;
            ctx.fillRect(sx, sy, (h & 3) === 0 ? 2 : 1, 1);
          }
          ctx.fillStyle = '#473c42';
          ctx.globalAlpha = 0.48;
          for (let k = 0; k < 3; k++) {
            const h = tileHash(x - k * 13, y + k * 9, seed + 3);
            const ox = (h % Math.max(3, r)) - Math.floor(r * 0.5);
            const oy = ((h >>> 5) % Math.max(3, ry)) - Math.floor(ry * 0.5);
            ctx.fillRect(x + ox, y + oy, 1, 1);
          }
          ctx.restore();
        } else if (!this.isSteam && scorchDef) {
          // Subtle charred grit ring anchoring built-in scorch sprites into the surrounding tiles
          const rx = Math.max(3, Math.floor(Math.min(scorchDef.originX, scorchDef.width - scorchDef.originX)));
          const ry = Math.max(2, Math.floor(Math.min(scorchDef.originY, scorchDef.height - scorchDef.originY)));
          ctx.save();
          for (let k = 0; k < 6; k++) {
            const h = tileHash(x + k * 9, y + k * 13, seed);
            const ang = (k / 6) * Math.PI * 2 + ((h & 7) / 7 - 0.5) * 0.45;
            const sx = x + Math.round(Math.cos(ang) * (rx + (h & 1) + 1));
            const sy = y + Math.round(Math.sin(ang) * (ry + (h & 1)));
            ctx.fillStyle = (h & 2) === 0 ? '#161118' : '#33292e';
            ctx.globalAlpha = 0.52;
            ctx.fillRect(sx, sy, (h & 4) === 0 ? 2 : 1, 1);
          }
          ctx.restore();
        }
        break;
      }

      case 'blood': {
        ctx.save();
        const baseColor = decal.color || '#9e1924';
        const shades = resolveIchorShades(baseColor);
        const r = Math.max(2, Math.round(3.2 * scale));
        const ry = Math.max(1, Math.round(r * 0.68));
        const ang = decal.angle || 0;
        const cosA = Math.cos(ang);
        const sinA = Math.sin(ang);
        const seed = tileHash(x, y, Math.round(ang * 31));
        const elongated = (seed & 3) === 0;

        // Crisp 1x integer-pixel dried rim + varied multi-lobe blood/ichor pool (zero subpixels!)
        const lobeX = x + Math.round(cosA * r * (elongated ? 1.15 : 0.75));
        const lobeY = y + Math.round(sinA * ry * (elongated ? 1.1 : 0.8));
        const lobeR = Math.max(1, Math.round(r * 0.7));
        const lobeRy = Math.max(1, Math.round(ry * 0.7));
        const sideX = x + ((seed & 3) - 1) * (elongated ? 1 : 2);
        const sideY = y + (((seed >>> 3) & 3) - 1);
        const sideR = Math.max(1, Math.round(r * 0.6));
        const sideRy = Math.max(1, Math.round(ry * 0.6));

        ctx.fillStyle = shades.rim;
        ctx.globalAlpha = 0.74;
        fillPixelOval(ctx, x, y + 1, r + 1, ry + 1);
        fillPixelOval(ctx, lobeX, lobeY + 1, lobeR + 1, lobeRy);

        ctx.fillStyle = baseColor;
        ctx.globalAlpha = 0.92;
        fillPixelOval(ctx, x, y, r, ry);
        fillPixelOval(ctx, lobeX, lobeY, lobeR, lobeRy);
        fillPixelOval(ctx, sideX, sideY, sideR, sideRy);

        // Crisp 1x integer directional splatter droplets (kept strictly within estimateDecalBounds)
        const dropCount = 5 + (seed & 1) * 2;
        for (let k = 1; k <= dropCount; k++) {
          const h = tileHash(x + k * 7, y - k * 5, seed);
          const spreadArc = elongated ? 0.75 : 1.35;
          const spread = ((h % 100) / 100 - 0.5) * spreadArc;
          const dist = Math.min(r + 10, r + Math.round(k * (elongated ? 1.65 : 1.45)));
          const dx = Math.round(Math.cos(ang + spread) * dist);
          const dy = Math.round(Math.sin(ang + spread) * dist);
          const sz = k <= 2 ? 2 : 1;
          ctx.fillStyle = k === dropCount && (h & 1) === 0 ? shades.rim : baseColor;
          ctx.fillRect(x + dx, y + dy, sz, k === 1 && elongated ? 1 : sz);
        }
        // Crisp 1px wet specular highlight speck harmonized to blood/ichor hue
        ctx.fillStyle = shades.highlight;
        ctx.globalAlpha = 0.66;
        ctx.fillRect(x - 1, y - 1, Math.max(1, Math.floor(r * 0.5)), 1);
        if (r >= 3) {
          ctx.fillRect(lobeX, lobeY - Math.max(0, lobeRy - 1), 1, 1);
        }
        ctx.restore();
        break;
      }

      case 'acid': {
        ctx.save();
        const rx = Math.max(3, Math.round(5 * scale));
        const ry = Math.max(2, Math.round(3.2 * scale));
        ctx.fillStyle = '#205918';
        ctx.globalAlpha = 0.75;
        fillPixelOval(ctx, x, y + 1, rx + 1, ry + 1);
        ctx.fillStyle = decal.color || '#57c936';
        ctx.globalAlpha = 0.82;
        fillPixelOval(ctx, x, y, rx, ry);
        ctx.fillStyle = '#b4ff66';
        ctx.globalAlpha = 0.7;
        ctx.fillRect(x - Math.max(1, Math.floor(rx * 0.4)), y - 1, Math.max(2, Math.floor(rx * 0.5)), 1);
        ctx.fillRect(x + 1, y + 1, 1, 1);
        ctx.restore();
        break;
      }

      case 'rubble': {
        ctx.save();
        const stone = decal.color || '#5e5046';
        const shadow = shadeHexColor(stone, 0.42) ?? '#241d19';
        const lit = shadeHexColor(stone, 1.0, 38) ?? '#8a7a6e';
        const s = Math.max(2, Math.round(3 * scale));
        const seed = tileHash(x, y, Math.round(scale * 13) + 17);

        // Primary beveled masonry chunk + drop shadow footing
        ctx.fillStyle = stone;
        ctx.fillRect(x - s, y - 1, s, s);
        ctx.fillStyle = lit;
        ctx.fillRect(x - s, y - 1, Math.max(1, s - 1), 1);
        ctx.fillStyle = shadow;
        ctx.fillRect(x - s, y + s - 1, s, 1);

        // Secondary angular stone fragment
        const sub = Math.max(1, s - 1);
        ctx.fillStyle = lit;
        ctx.fillRect(x + 1, y - s + 1, sub, 1);
        ctx.fillStyle = stone;
        ctx.fillRect(x + 1, y - s + 2, sub, Math.max(1, sub - 1));
        ctx.fillStyle = shadow;
        ctx.fillRect(x + 1, y - s + sub + 1, sub, 1);

        // Deterministic scattered 1x wall-chip debris flecks strictly inside estimateDecalBounds
        const maxOff = s + 3;
        for (let k = 0; k < 3; k++) {
          const h = tileHash(x + k * 13, y - k * 11, seed);
          const ox = (h % (maxOff * 2 - 1)) - (maxOff - 1);
          const oy = ((h >>> 5) % (maxOff * 2 - 1)) - (maxOff - 1);
          ctx.fillStyle = k === 0 ? lit : k === 1 ? stone : shadow;
          ctx.fillRect(x + ox, y + oy, k === 1 && (h & 1) === 0 ? 2 : 1, 1);
        }
        ctx.restore();
        break;
      }

      case 'casing': {
        if (decal.sprite) {
          const drew = this.sprites.draw(ctx, decal.sprite, x, y, {
            rotation: decal.angle,
            pixelSnap: true,
          });
          if (drew) return;
        }
        const col = (decal.color || '#e3b842').toLowerCase();
        const isShotgunShell = col === '#c83e37' || col === '#d94538';
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(decal.angle || 0);
        if (isShotgunShell) {
          ctx.fillStyle = '#120d10';
          ctx.fillRect(-3, -2, 6, 4);
          ctx.fillStyle = '#d9382e';
          ctx.fillRect(-2, -1, 3, 2);
          ctx.fillStyle = '#f2c744';
          ctx.fillRect(1, -1, 1, 2);
        } else {
          ctx.fillStyle = '#16110e';
          ctx.fillRect(-2, -1, 5, 3);
          ctx.fillStyle = decal.color || '#e6c04c';
          ctx.fillRect(-1, 0, 3, 1);
          ctx.fillStyle = '#fff5b8';
          ctx.fillRect(-1, 0, 1, 1);
        }
        ctx.restore();
        break;
      }

      case 'footstep': {
        ctx.save();
        ctx.globalAlpha = 0.28;
        ctx.fillStyle = decal.color || '#1c1512';
        ctx.fillRect(x - 1, y - 1, 3, 2);
        ctx.restore();
        break;
      }
    }
  }

  /**
   * Stamps a compact directional skid smear onto the persistent floor buffer
   * (used for high-velocity flying corpses skidding across the arena).
   */
  bakeSkidMark(x: number, y: number, vx: number, vy: number, color: string = '#6e141c'): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const spd = Math.hypot(vx, vy);
    if (spd < 0.2) return;
    const nx = vx / spd;
    const ny = vy / spd;
    const ix = Math.round(x);
    const iy = Math.round(y);
    const trailX = Math.round(ix - nx * 2);
    const trailY = Math.round(iy - ny * 2);
    ctx.save();
    if (
      clipCtxToWalkableTiles(
        ctx,
        this.lastTiles,
        this.mapWidth,
        this.mapHeight,
        this.tileSize,
        Math.min(ix - 1, trailX),
        Math.min(iy, trailY),
        Math.max(ix + 2, trailX + 2),
        Math.max(iy + 2, trailY + 1),
      )
    ) {
      ctx.globalAlpha = 0.42;
      ctx.fillStyle = color;
      ctx.fillRect(ix - 1, iy, 3, 2);
      ctx.fillRect(trailX, trailY, 2, 1);
    }
    ctx.restore();
  }
}
