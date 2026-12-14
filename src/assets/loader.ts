import type { AssetManifest, FontDef, SoundDef, SpriteDef, TexturePageDef, TpagRect } from '@/contracts';
import { createFallbackBundle, createFallbackManifest } from './fallback';
import {
  getAssetModePreference,
  loadCachedLocalBundle,
  type AssetModePreference,
} from './local-cache';

export type TextureImageSource = HTMLImageElement | HTMLCanvasElement | OffscreenCanvas | ImageBitmap;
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

const BUILTIN_MUSIC_MANIFEST_URL = './music/manifest.json';
const CLEANROOM_MUSIC_BASENAME_RE = /^kt-[a-z0-9-]+\.ogg$/i;

export const BUILTIN_MUSIC_SLOTS = [
  'campfire',
  'desert',
  'sewers',
  'scrapyard',
  'caves',
  'frozen',
  'labs',
  'palace',
  'boss1',
  'boss2',
  'boss3',
  'boss4',
  'boss4b',
  'boss5',
  'boss_dead',
  'game_over',
] as const;

export type BuiltinMusicSlot = (typeof BUILTIN_MUSIC_SLOTS)[number];

export interface BuiltinMusicManifest {
  version: number;
  tracks: Partial<Record<BuiltinMusicSlot, string>>;
}

const BUILTIN_MUSIC_SLOT_SET = new Set<string>(BUILTIN_MUSIC_SLOTS);

export const BUILTIN_MUSIC_SLOT_KEYS: Readonly<Record<BuiltinMusicSlot, readonly string[]>> = {
  campfire: ['musThemeA', 'mus/ThemeA', 'mus/ThemeB', 'musThemeB', 'musCredits', 'mus/Credits'],
  desert: ['mus/1', 'mus1', 'mus/1b', 'mus1b', 'mus/101', 'mus101'],
  sewers: ['mus/2', 'mus2', 'mus/102', 'mus102'],
  scrapyard: ['mus/3', 'mus3', 'mus/3b', 'mus3b', 'mus/103', 'mus103', 'mus/107', 'mus107'],
  caves: ['mus/4', 'mus4', 'mus/100', 'mus100', 'mus/100b', 'mus100b', 'mus/104', 'mus104'],
  frozen: ['mus/5', 'mus5', 'mus/5b', 'mus5b', 'mus/105', 'mus105'],
  labs: ['mus/6', 'mus6'],
  palace: ['mus/7', 'mus7', 'mus/7b', 'mus7b', 'mus/106', 'mus106', 'mus/106b', 'mus106b'],
  boss1: ['mus/Boss1', 'musBoss1'],
  boss2: ['mus/Boss2', 'musBoss2'],
  boss3: ['mus/Boss3', 'musBoss3', 'mus/Boss6', 'musBoss6', 'mus/Boss6B', 'musBoss6B'],
  boss4: ['mus/Boss4A', 'mus/Boss4', 'musBoss4A', 'musBoss4', 'mus/Boss7', 'musBoss7'],
  boss4b: ['mus/Boss4B', 'musBoss4B'],
  boss5: ['mus/Boss5', 'musBoss5', 'mus/Boss8', 'musBoss8'],
  boss_dead: ['mus/BossDead', 'musBossDead', 'mus/Boss4Silence', 'musBoss4Silence'],
  game_over: ['musGameOver', 'mus/GameOver', 'musDead'],
};

function normalizeBuiltinMusicTrackPath(rawFile: unknown): string | null {
  if (typeof rawFile !== 'string') return null;
  const trimmed = rawFile.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const basename = trimmed.startsWith('music/') ? trimmed.slice('music/'.length) : trimmed;
  if (!CLEANROOM_MUSIC_BASENAME_RE.test(basename)) {
    return null;
  }
  return `music/${basename}`;
}

/**
 * Returns true when a manifest declares at least one file-backed music track
 * (either from a Steam custom pack or clean-room `public/music/manifest.json`).
 */
export function hasManifestMusicTracks(manifest?: AssetManifest): boolean {
  if (!manifest?.music) return false;
  for (const val of Object.values(manifest.music)) {
    if (typeof val === 'string' && val.trim().length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Applies a parsed clean-room `public/music/manifest.json` overlay onto a Built-In fallback bundle,
 * mapping logical slots to canonical `manifest.music` keys and wiring `./music/kt-*.ogg` URL resolution.
 */
export function applyBuiltinMusicManifest(
  bundle: AssetBundle,
  overlay: BuiltinMusicManifest,
): number {
  if (
    !overlay ||
    overlay.version !== 1 ||
    !overlay.tracks ||
    typeof overlay.tracks !== 'object' ||
    Array.isArray(overlay.tracks)
  ) {
    return 0;
  }

  let appliedSlots = 0;
  for (const [slot, rawFile] of Object.entries(overlay.tracks)) {
    if (!BUILTIN_MUSIC_SLOT_SET.has(slot)) continue;
    const relPath = normalizeBuiltinMusicTrackPath(rawFile);
    if (!relPath) continue;

    const typedSlot = slot as BuiltinMusicSlot;
    bundle.manifest.music[typedSlot] = relPath;
    for (const key of BUILTIN_MUSIC_SLOT_KEYS[typedSlot]) {
      bundle.manifest.music[key] = relPath;
    }
    appliedSlots += 1;
  }

  if (appliedSlots > 0) {
    const prevGetAudioUrl = bundle.getAudioUrl;
    bundle.getAudioUrl = (relPath: string) => {
      if (!relPath) return '';
      const clean = relPath.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
      if (clean.startsWith('music/') && CLEANROOM_MUSIC_BASENAME_RE.test(clean.slice('music/'.length))) {
        return `./${clean}`;
      }
      return prevGetAudioUrl(relPath);
    };
  }

  return appliedSlots;
}

/**
 * Optional non-blocking clean-room soundtrack overlay for Built-In mode (`public/music/manifest.json`).
 * Fails soft with zero console/404 noise when `tracks` is empty or unavailable.
 */
export async function overlayBuiltinMusicManifest(bundle: AssetBundle): Promise<AssetBundle> {
  if (typeof fetch !== 'function' || bundle.sourceMode !== 'fallback') {
    return bundle;
  }

  try {
    const res = await fetch(BUILTIN_MUSIC_MANIFEST_URL, { cache: 'no-cache' });
    if (!res.ok) {
      return bundle;
    }
    const overlay = (await res.json()) as BuiltinMusicManifest;
    applyBuiltinMusicManifest(bundle, overlay);
  } catch {
    // Gracefully keep pure ambience/procedural fallback when no drop-in soundtrack is present
  }

  return bundle;
}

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
 * Overlays static clean-room hi-bit RGBA8 raster atlas pages (`public/art/`) onto the
 * procedural fallback bundle in browser environments while preserving fallback fonts,
 * biome floors/walls, Steam custom pack precedence, and strict TPAG bounds checks.
 */
export async function overlayBuiltinRasterAtlas(bundle: AssetBundle): Promise<AssetBundle> {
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

function releaseCanvasSurface(src: TextureImageSource): void {
  if (typeof HTMLCanvasElement !== 'undefined' && src instanceof HTMLCanvasElement) {
    src.width = 0;
    src.height = 0;
  } else if (typeof OffscreenCanvas !== 'undefined' && src instanceof OffscreenCanvas) {
    src.width = 0;
    src.height = 0;
  }
}

function isMutableCanvasSource(src: TextureImageSource): src is HTMLCanvasElement | OffscreenCanvas {
  if (typeof HTMLCanvasElement !== 'undefined' && src instanceof HTMLCanvasElement) return true;
  if (typeof OffscreenCanvas !== 'undefined' && src instanceof OffscreenCanvas) return true;
  return false;
}

/**
 * Releases unreferenced procedural fallback pages and freezes active procedural `<canvas>`
 * pages into immutable `ImageBitmap` GPU textures when supported by the browser, eliminating
 * Android Chrome Skia software-canvas synchronization/upload stalls.
 */
export async function freezeFallbackTextures(bundle: AssetBundle): Promise<AssetBundle> {
  if (bundle.sourceMode !== 'fallback' || bundle.textures.size === 0) {
    return bundle;
  }

  const referencedIds = new Set<number>();
  for (const spr of Object.values(bundle.manifest.sprites)) {
    for (let i = 0; i < spr.frames.length; i++) {
      referencedIds.add(spr.frames[i]!.textureId);
    }
  }
  for (const font of Object.values(bundle.manifest.fonts)) {
    referencedIds.add(font.tpag.textureId);
  }

  const createdBitmaps: ImageBitmap[] = [];
  const canCreateBitmap = typeof createImageBitmap === 'function';

  for (const page of bundle.manifest.textures) {
    if (page.groupName !== 'fallback') continue;
    const src = bundle.textures.get(page.id);
    if (!src) continue;
    if (!referencedIds.has(page.id)) {
      releaseCanvasSurface(src);
      bundle.textures.delete(page.id);
      continue;
    }
    if (canCreateBitmap && isMutableCanvasSource(src)) {
      try {
        const bitmap = await createImageBitmap(src);
        bundle.textures.set(page.id, bitmap);
        createdBitmaps.push(bitmap);
        releaseCanvasSurface(src);
      } catch {
        // Keep original compact <=2048x2048 canvas seamlessly if createImageBitmap fails
      }
    }
  }

  if (createdBitmaps.length > 0) {
    const prevDispose = bundle.dispose;
    bundle.dispose = () => {
      for (let i = 0; i < createdBitmaps.length; i++) {
        try {
          createdBitmaps[i]!.close();
        } catch {
          // ignore
        }
      }
      prevDispose?.();
    };
  }

  return bundle;
}

async function applyBuiltinOverlays(bundle: AssetBundle): Promise<AssetBundle> {
  await Promise.all([overlayBuiltinRasterAtlas(bundle), overlayBuiltinMusicManifest(bundle)]);
  await freezeFallbackTextures(bundle);
  return bundle;
}

async function createFallbackBundleWithOriginAsync(): Promise<AssetBundle> {
  return applyBuiltinOverlays(createFallbackBundleWithOrigin());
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
    return origin === 'fallback' ? applyBuiltinOverlays(bundle) : bundle;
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
