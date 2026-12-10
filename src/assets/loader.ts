import type { AssetManifest, FontDef, SoundDef, SpriteDef, TexturePageDef, TpagRect } from '@/contracts';
import { createFallbackBundle, createFallbackManifest } from './fallback';
import {
  getAssetModePreference,
  loadCachedLocalBundle,
  type AssetModePreference,
} from './local-cache';

export type TextureImageSource = HTMLImageElement | HTMLCanvasElement | OffscreenCanvas;
export type AssetBundleOrigin = 'steam-server' | 'steam-local' | 'fallback';

export interface AssetBundle {
  manifest: AssetManifest;
  textures: Map<number, TextureImageSource>;
  baseUrl: string;
  sourceMode: 'steam' | 'fallback';
  origin?: AssetBundleOrigin;
  getSprite(name: string): SpriteDef | undefined;
  getTexture(textureId: number): TextureImageSource | undefined;
  getFont(name: string): FontDef | undefined;
  getSound(name: string): SoundDef | undefined;
  getAudioUrl(relPath: string): string;
  dispose?(): void;
}

export interface LoadAssetsOptions {
  modePreference?: AssetModePreference;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

/**
 * Applies canonical aliases for Steam Update 100 manifests where `data.win` omits a B-skin sprite
 * that shares its A-skin counterpart (`sprMutant9BDead` -> `sprMutant9Dead`), while preserving
 * the Built-In fallback atlas's dedicated `sprMutant9BDead`.
 */
function applySteamSpriteAliases(manifest: AssetManifest): AssetManifest {
  if (manifest.sourceMode === 'steam' && manifest.sprites) {
    if (!manifest.sprites['sprMutant9BDead'] && manifest.sprites['sprMutant9Dead']) {
      manifest.sprites['sprMutant9BDead'] = manifest.sprites['sprMutant9Dead'];
    }
  }
  return manifest;
}

function createFallbackBundleWithOrigin(): AssetBundle {
  const bundle = createFallbackBundle();
  bundle.origin = 'fallback';
  return bundle;
}

function createBundleFromManifest(
  manifest: AssetManifest,
  textures: Map<number, TextureImageSource>,
  baseUrl: string,
  origin: AssetBundleOrigin,
): AssetBundle {
  applySteamSpriteAliases(manifest);
  const cleanBase = normalizeBaseUrl(baseUrl);
  return {
    manifest,
    textures,
    baseUrl: cleanBase,
    sourceMode: manifest.sourceMode,
    origin,
    getSprite: (name: string) => manifest.sprites[name],
    getTexture: (textureId: number) => textures.get(textureId),
    getFont: (name: string) => manifest.fonts[name],
    getSound: (name: string) => manifest.sounds[name],
    getAudioUrl: (relPath: string) => {
      if (!relPath) return '';
      const trimmed = relPath.replace(/^\/+/, '');
      return cleanBase ? `${cleanBase}/${trimmed}` : trimmed;
    },
  };
}

function loadImageElement(url: string): Promise<HTMLImageElement> {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    if (typeof Image === 'undefined') {
      reject(new Error(`Image constructor unavailable while loading ${url}`));
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load texture image: ${url}`));
    img.src = url;
  });
}

const BUILTIN_RASTER_MANIFEST_URL = './art/builtin-raster-manifest.json';
const BUILTIN_RASTER_BASE_URL = './art';
const BUILTIN_RASTER_GROUP = 'builtin-raster';

interface BuiltinRasterTextureEntry {
  pageIndex: number;
  groupName?: string;
  file: string;
  width: number;
  height: number;
}

/** Compact tuple: [pageIndex, srcX, srcY, srcW, srcH, targetX, targetY, targetW, targetH] */
type BuiltinRasterFrameTuple = [number, number, number, number, number, number, number, number, number];

interface BuiltinRasterSpriteEntry {
  w: number;
  h: number;
  ox: number;
  oy: number;
  spd?: number;
  f: BuiltinRasterFrameTuple[];
}

interface BuiltinRasterManifest {
  version: number;
  format?: string;
  textures: BuiltinRasterTextureEntry[];
  sprites: Record<string, BuiltinRasterSpriteEntry>;
}

/**
 * Returns true when the active Built-In fallback bundle has the static lossless RGBA8
 * raster atlas overlay loaded and bound to live texture image sources.
 */
export function hasBuiltinRasterOverlay(bundle: AssetBundle): boolean {
  return (
    bundle.sourceMode === 'fallback' &&
    bundle.manifest.textures.some(
      (page) => page.groupName === BUILTIN_RASTER_GROUP && bundle.textures.has(page.id),
    )
  );
}

/**
 * Overlays static clean-room hi-bit RGBA8 raster atlas pages (`public/art/`) onto the
 * procedural fallback bundle in browser environments while preserving fallback fonts,
 * biome floors/walls, Steam custom pack precedence, and strict TPAG bounds checks.
 */
async function overlayBuiltinRasterAtlas(bundle: AssetBundle): Promise<AssetBundle> {
  if (typeof fetch !== 'function' || typeof Image === 'undefined') {
    return bundle;
  }

  try {
    const res = await fetch(BUILTIN_RASTER_MANIFEST_URL, { cache: 'no-cache' });
    if (!res.ok) {
      return bundle;
    }
    const overlay = (await res.json()) as BuiltinRasterManifest;
    if (
      !overlay ||
      overlay.version !== 1 ||
      !Array.isArray(overlay.textures) ||
      overlay.textures.length === 0 ||
      !overlay.sprites ||
      typeof overlay.sprites !== 'object'
    ) {
      return bundle;
    }

    const baseId =
      bundle.manifest.textures.reduce((maxId, page) => Math.max(maxId, page.id), -1) + 1;
    const pageIdByIndex = new Map<number, number>();
    const pageDimsById = new Map<number, { width: number; height: number }>();

    const loadedPages = await Promise.all(
      overlay.textures.map(async (entry) => {
        const cleanFile = entry.file.replace(/^\/+/, '');
        const img = await loadImageElement(`${BUILTIN_RASTER_BASE_URL}/${cleanFile}`);
        return { entry, cleanFile, img };
      }),
    );

    const addedTextures: TexturePageDef[] = [];
    for (let i = 0; i < loadedPages.length; i++) {
      const { entry, cleanFile, img } = loadedPages[i]!;
      const textureId = baseId + i;
      const width = img.naturalWidth || entry.width;
      const height = img.naturalHeight || entry.height;
      pageIdByIndex.set(entry.pageIndex, textureId);
      pageDimsById.set(textureId, { width, height });
      bundle.textures.set(textureId, img);
      addedTextures.push({
        id: textureId,
        groupName: BUILTIN_RASTER_GROUP,
        file: `art/${cleanFile}`,
        width,
        height,
        embedded: false,
      });
    }

    bundle.manifest.textures.push(...addedTextures);

    let nextSpriteId = bundle.manifest.spritesById.length;
    for (const [name, entry] of Object.entries(overlay.sprites)) {
      if (!entry || !Array.isArray(entry.f) || entry.f.length === 0) continue;
      const frames: TpagRect[] = [];
      let valid = true;
      for (let i = 0; i < entry.f.length; i++) {
        const tuple = entry.f[i];
        if (!tuple || tuple.length < 9) {
          valid = false;
          break;
        }
        const [pageIndex, srcX, srcY, srcW, srcH, targetX, targetY, targetW, targetH] = tuple;
        const textureId = pageIdByIndex.get(pageIndex);
        const dims = textureId !== undefined ? pageDimsById.get(textureId) : undefined;
        if (
          textureId === undefined ||
          !dims ||
          srcW <= 0 ||
          srcH <= 0 ||
          srcX < 0 ||
          srcY < 0 ||
          srcX + srcW > dims.width ||
          srcY + srcH > dims.height
        ) {
          valid = false;
          break;
        }
        frames.push({
          srcX,
          srcY,
          srcW,
          srcH,
          targetX,
          targetY,
          targetW,
          targetH,
          boundW: entry.w,
          boundH: entry.h,
          textureId,
        });
      }
      if (!valid || frames.length === 0) continue;

      const existing = bundle.manifest.sprites[name];
      const spriteId = existing ? existing.id : nextSpriteId++;
      bundle.manifest.sprites[name] = {
        id: spriteId,
        name,
        width: entry.w,
        height: entry.h,
        originX: entry.ox,
        originY: entry.oy,
        bboxLeft: 1,
        bboxRight: Math.max(1, entry.w - 2),
        bboxTop: 1,
        bboxBottom: Math.max(1, entry.h - 2),
        bboxMode: existing?.bboxMode ?? 0,
        sepMasks: existing?.sepMasks ?? 0,
        playbackSpeed: entry.spd ?? existing?.playbackSpeed ?? 12,
        playbackSpeedType: existing?.playbackSpeedType ?? 0,
        frames,
      };
      if (!existing) {
        bundle.manifest.spritesById.push(name);
      }
    }

    let totalTpags = 0;
    for (const spr of Object.values(bundle.manifest.sprites)) {
      totalTpags += spr.frames.length;
    }
    bundle.manifest.stats.spriteCount = bundle.manifest.spritesById.length;
    bundle.manifest.stats.tpagCount = totalTpags;
  } catch {
    // Gracefully retain pure procedural fallback bundle when raster overlay is unavailable
  }

  return bundle;
}

async function createFallbackBundleWithOriginAsync(): Promise<AssetBundle> {
  return overlayBuiltinRasterAtlas(createFallbackBundleWithOrigin());
}

/**
 * Browser asset loader:
 * - Honors `opts.modePreference ?? getAssetModePreference()`:
 *   - `'builtin'`: returns the procedural clean-room fallback bundle overlaid with static `./art/` raster atlases in browser environments.
 *   - `'local'` / `'auto'`: checks the browser's IndexedDB local Steam cache first (`origin: 'steam-local'`),
 *     then tries fetching `${baseUrl}/manifest.json` (`origin: 'steam-server'`), seamlessly falling back
 *     to the clean-room AssetBundle (plus static `./art/` raster overlay) on 404 or error.
 */
export async function loadAssets(
  baseUrl = '/nt-assets',
  opts?: LoadAssetsOptions,
): Promise<AssetBundle> {
  const preference: AssetModePreference = opts?.modePreference ?? getAssetModePreference();
  if (preference === 'builtin') {
    return createFallbackBundleWithOriginAsync();
  }

  // Prefer user's locally cached Steam assets from IndexedDB when available
  const cachedLocal = await loadCachedLocalBundle();
  if (cachedLocal) {
    return cachedLocal;
  }

  const cleanBase = normalizeBaseUrl(baseUrl);
  if (typeof fetch !== 'function') {
    return createFallbackBundleWithOrigin();
  }

  try {
    const res = await fetch(`${cleanBase}/manifest.json`, { cache: 'no-cache' });
    if (res.status === 204 || !res.ok) {
      return createFallbackBundleWithOriginAsync();
    }
    const rawText = await res.text();
    if (!rawText || !rawText.trim()) {
      return createFallbackBundleWithOriginAsync();
    }
    const manifest = JSON.parse(rawText) as AssetManifest & { available?: boolean };
    if (
      !manifest ||
      typeof manifest !== 'object' ||
      manifest.available === false ||
      !Array.isArray(manifest.textures) ||
      !manifest.sprites
    ) {
      return createFallbackBundleWithOriginAsync();
    }

    const externalPages = manifest.textures.filter((page) => !page.embedded && Boolean(page.file));
    const textures = new Map<number, TextureImageSource>();

    if (externalPages.length > 0 && typeof Image !== 'undefined') {
      const loaded = await Promise.all(
        externalPages.map(async (page) => {
          const url = `${cleanBase}/${page.file.replace(/^\/+/, '')}`;
          const img = await loadImageElement(url);
          return { id: page.id, img };
        }),
      );
      for (const item of loaded) {
        textures.set(item.id, item.img);
      }
    }

    const origin: AssetBundleOrigin = manifest.sourceMode === 'steam' ? 'steam-server' : 'fallback';
    const bundle = createBundleFromManifest(manifest, textures, cleanBase, origin);
    return origin === 'fallback' ? overlayBuiltinRasterAtlas(bundle) : bundle;
  } catch {
    return createFallbackBundleWithOriginAsync();
  }
}

/**
 * Node asset manifest loader for scripts, tests, and verification gates.
 * Reads `${rootDir}/.nt-assets/manifest.json` (or `${rootDir}/manifest.json`),
 * falling back to `createFallbackManifest()` if not present.
 * Uses Vite-ignored dynamic Node imports so browser bundles remain 100% DOM-safe.
 */
export async function loadManifestNode(rootDir?: string): Promise<AssetManifest> {
  if (typeof process === 'undefined' || !process.versions?.node) {
    return createFallbackManifest();
  }

  try {
    const fsModName = 'node:fs/promises';
    const pathModName = 'node:path';
    const fs = (await import(/* @vite-ignore */ fsModName)) as typeof import('node:fs/promises');
    const path = (await import(/* @vite-ignore */ pathModName)) as typeof import('node:path');

    const base = rootDir ? path.resolve(rootDir) : process.cwd();
    const candidates = [
      path.join(base, '.nt-assets', 'manifest.json'),
      path.join(base, 'manifest.json'),
    ];

    for (const candidate of candidates) {
      try {
        const raw = await fs.readFile(candidate, 'utf8');
        const parsed = JSON.parse(raw) as AssetManifest;
        if (parsed && typeof parsed === 'object' && parsed.sprites && Array.isArray(parsed.textures)) {
          return applySteamSpriteAliases(parsed);
        }
      } catch {
        // Try next candidate
      }
    }
  } catch {
    // Fall through to procedural fallback manifest
  }

  return createFallbackManifest();
}
