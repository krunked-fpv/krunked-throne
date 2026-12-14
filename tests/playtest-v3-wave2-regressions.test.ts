import { describe, expect, it } from 'vitest';
import {
  TILE_SIZE,
  TileType,
  type BiomeId,
  type RenderSettings,
  type WorldMap,
} from '@/contracts';
import { createFallbackBundle } from '@/assets';
import { createGameDataProvider } from '@/app/data-adapter';
import { SECRET_WARPS } from '@/app/debug-overlay';
import { BIOME_ROOF_COLORS, fillBiomeRoofRect } from '@/render/floor-buffer';
import { GameRenderer } from '@/render/renderer';
import { warpToArea } from '@/sim/ai';
import { computeWallAutotile } from '@/sim/collision/grid';
import { hashSimState, isCircleOverlappingSolid } from '@/sim/core';
import {
  createRunState,
  getMinPropSeparation,
  getPropVisualHalfExtents,
  hasPropVisualWallClearance,
} from '@/sim/entities';

const TEST_RENDER_SETTINGS: RenderSettings = {
  widescreen: true,
  targetFps: 30,
  classic30Fps: true,
  smoothInterpolation: false,
  screenShakeScale: 0,
  crosshairStyle: 0,
  showFps: false,
  pixelSnap: true,
};

function makeBoxRoomMap(width: number, height: number, biome: BiomeId, areaCode: WorldMap['areaCode'], darkness = 0): WorldMap {
  const tiles = new Uint8Array(width * height);
  const floorVariants = new Uint8Array(width * height);
  const wallMask = new Uint8Array(width * height);
  tiles.fill(TileType.Wall);

  for (let ty = 2; ty <= height - 3; ty++) {
    for (let tx = 2; tx <= width - 3; tx++) {
      tiles[ty * width + tx] = TileType.Floor;
    }
  }

  const map: WorldMap = {
    width,
    height,
    tileSize: TILE_SIZE,
    tiles,
    floorVariants,
    wallMask,
    spawnX: Math.floor(width / 2) * TILE_SIZE + 8,
    spawnY: Math.floor(height / 2) * TILE_SIZE + 8,
    biome,
    areaCode,
    loop: 0,
    darkness,
    walkableCount: (width - 4) * (height - 4),
  };
  computeWallAutotile(map);
  return map;
}

interface ClipSpy {
  ctx: CanvasRenderingContext2D;
  clipBatches: Array<Array<{ x: number; y: number; w: number; h: number }>>;
}

function createSpyCtx(): ClipSpy {
  const noop = (): void => {};
  const grad = { addColorStop: noop };
  const clipBatches: Array<Array<{ x: number; y: number; w: number; h: number }>> = [];
  let pendingRects: Array<{ x: number; y: number; w: number; h: number }> = [];

  const ctx = {
    canvas: { width: 426, height: 240 },
    imageSmoothingEnabled: false,
    globalCompositeOperation: 'source-over',
    globalAlpha: 1,
    fillStyle: '#000000',
    strokeStyle: '#000000',
    lineWidth: 1,
    font: '8px monospace',
    textAlign: 'left',
    textBaseline: 'top',
    save: noop,
    restore: noop,
    setTransform: noop,
    translate: noop,
    rotate: noop,
    scale: noop,
    beginPath: () => {
      pendingRects = [];
    },
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    arc: noop,
    ellipse: noop,
    rect: (x: number, y: number, w: number, h: number) => {
      pendingRects.push({ x, y, w, h });
    },
    fill: noop,
    stroke: noop,
    fillRect: noop,
    strokeRect: noop,
    clearRect: noop,
    clip: () => {
      clipBatches.push([...pendingRects]);
    },
    setLineDash: noop,
    createLinearGradient: () => grad,
    createRadialGradient: () => grad,
    drawImage: noop,
    fillText: noop,
    measureText: (t: string) => ({ width: t.length * 6 }),
  } as unknown as CanvasRenderingContext2D;

  return { ctx, clipBatches };
}

function createPixelGridCtx(w: number, h: number): {
  ctx: CanvasRenderingContext2D;
  pixels: string[];
} {
  const pixels = new Array<string>(w * h).fill('');
  const gridCtx = {
    fillStyle: '#000000',
    fillRect(x: number, y: number, rw: number, rh: number) {
      const x0 = Math.max(0, Math.floor(x));
      const y0 = Math.max(0, Math.floor(y));
      const x1 = Math.min(w, Math.floor(x + rw));
      const y1 = Math.min(h, Math.floor(y + rh));
      const col = String(gridCtx.fillStyle).toLowerCase();
      for (let py = y0; py < y1; py++) {
        const row = py * w;
        for (let px = x0; px < x1; px++) {
          pixels[row + px] = col;
        }
      }
    },
  };
  return { ctx: gridCtx as unknown as CanvasRenderingContext2D, pixels };
}

describe('Playtest Suite V3 Wave 2 Regressions', () => {
  it('P1 [zone-mid 4-1, zone-late 6-1, zone-secrets 2-?]: renders biome ambient particles strictly BEFORE lighting.render() so sparkles, lab sparks, and sewer drips never bleed into pitch-black darkness void', () => {
    const bundle = createFallbackBundle();
    const data = createGameDataProvider();

    const darkCases: ReadonlyArray<{ area: WorldMap['areaCode']; biome: BiomeId; darkness: number }> = [
      { area: '4-1', biome: 'caves', darkness: 0.5 },
      { area: '4-?', biome: 'cursed_caves', darkness: 0.58 },
      { area: '6-1', biome: 'labs', darkness: 0.6 },
      { area: '2-1', biome: 'sewers', darkness: 0.55 },
      { area: '2-?', biome: 'pizza_sewers', darkness: 0.45 },
    ];

    for (const tc of darkCases) {
      const renderer = new GameRenderer(bundle, data);
      const state = createRunState({ mutant: 'fish', seed: 4101 });
      state.areaCode = tc.area;
      state.biome = tc.biome;
      state.map = makeBoxRoomMap(16, 14, tc.biome, tc.area, tc.darkness);
      state.enemies = [];
      state.props = [];
      state.player.x = state.map.spawnX;
      state.player.y = state.map.spawnY;
      state.player.prevX = state.player.x;
      state.player.prevY = state.player.y;

      const callOrder: string[] = [];
      const rendererAny = renderer as unknown as {
        renderBiomeAmbientParticles: (...args: unknown[]) => void;
        lighting: { render: (...args: unknown[]) => void };
      };
      const origAmbient = rendererAny.renderBiomeAmbientParticles.bind(renderer);
      const origLighting = rendererAny.lighting.render.bind(rendererAny.lighting);
      rendererAny.renderBiomeAmbientParticles = (...args: unknown[]) => {
        callOrder.push('ambient');
        origAmbient(...args);
      };
      rendererAny.lighting.render = (...args: unknown[]) => {
        callOrder.push('lighting');
        origLighting(...args);
      };

      const { ctx } = createSpyCtx();
      renderer.renderWorld(ctx, state, TEST_RENDER_SETTINGS, 1);

      expect(callOrder, `${tc.area} (${tc.biome}) pass order`).toEqual(['ambient', 'lighting']);
    }
  });

  it('P1 [zone-late 5-1 seed=5102, zone-secrets 1-? Oasis]: draws settled corpses BEFORE vertical wall roofs AND clips both settled & sliding corpses strictly to walkable floor tiles', () => {
    const bundle = createFallbackBundle();
    const data = createGameDataProvider();

    const cases: ReadonlyArray<{
      label: string;
      seed: number;
      area: WorldMap['areaCode'];
      biome: BiomeId;
      corpseSprite: string;
      wallTopSprite: string;
      size: number;
    }> = [
      {
        label: '5-1 Frozen City Wolf corpse (seed=5102)',
        seed: 5102,
        area: '5-1',
        biome: 'frozen_city',
        corpseSprite: 'sprWolfDead',
        wallTopSprite: 'sprWall5Top',
        size: 10,
      },
      {
        label: '1-? Oasis Crab corpse',
        seed: 1011,
        area: '1-?',
        biome: 'oasis',
        corpseSprite: 'sprCrabDead',
        wallTopSprite: 'sprWall101Top',
        size: 14,
      },
    ];

    for (const tc of cases) {
      for (const baked of [true, false]) {
        const renderer = new GameRenderer(bundle, data);
        const map = makeBoxRoomMap(14, 12, tc.biome, tc.area, 0);
        // Walkable room: tx in [2..11], ty in [2..9]; East vertical wall column is tx = 12 (x = 192)
        const state = createRunState({ mutant: 'fish', seed: tc.seed });
        state.areaCode = tc.area;
        state.biome = tc.biome;
        state.map = map;
        state.enemies = [];
        state.props = [];
        state.player.x = 7 * TILE_SIZE + 8;
        state.player.y = 5 * TILE_SIZE + 8;
        state.player.prevX = state.player.x;
        state.player.prevY = state.player.y;

        // Place wide corpse flush against the east vertical wall tx=12 (x=192)
        const corpseX = 12 * TILE_SIZE - 4;
        const corpseY = 5 * TILE_SIZE + 8;
        state.corpses = [
          {
            id: 901,
            x: corpseX,
            y: corpseY,
            prevX: corpseX,
            prevY: corpseY,
            vx: 0,
            vy: 0,
            facing: 1,
            sprite: tc.corpseSprite,
            frame: 5,
            size: tc.size,
            explodable: true,
            baked,
          },
        ];

        const spriteEvents: Array<{ sprite: string; x: number; y: number; order: number }> = [];
        const sprites = (renderer as unknown as { sprites: { draw: (...args: unknown[]) => boolean } }).sprites;
        const origDraw = sprites.draw.bind(sprites);
        sprites.draw = (...args: unknown[]): boolean => {
          spriteEvents.push({
            sprite: String(args[1] ?? ''),
            x: Number(args[2] ?? 0),
            y: Number(args[3] ?? 0),
            order: spriteEvents.length,
          });
          return origDraw(...args);
        };

        const spy = createSpyCtx();
        renderer.renderWorld(spy.ctx, state, TEST_RENDER_SETTINGS, 1);

        const corpseDraw = spriteEvents.find((e) => e.sprite === tc.corpseSprite);
        expect(corpseDraw, `${tc.label} baked=${baked}: corpse drawn`).toBeDefined();

        // 1. Walkable-tile clip rect batch MUST exclude solid east wall tile column tx=12 (x=192)
        expect(spy.clipBatches.length, `${tc.label} baked=${baked}: clipped to walkable tiles`).toBeGreaterThan(0);
        for (const batch of spy.clipBatches) {
          for (const r of batch) {
            const tx = Math.round(r.x / TILE_SIZE);
            const ty = Math.round(r.y / TILE_SIZE);
            expect(
              map.tiles[ty * map.width + tx],
              `${tc.label} baked=${baked}: clip rect (${tx},${ty}) must be walkable floor`,
            ).toBe(TileType.Floor);
          }
        }

        // 2. Settled (baked) corpses MUST ALSO draw strictly BEFORE adjacent east vertical wall roof tiles
        if (baked) {
          const adjacentEastWalls = spriteEvents.filter(
            (e) =>
              e.sprite === tc.wallTopSprite &&
              Math.round(e.x) === 12 * TILE_SIZE &&
              Math.round(e.y) >= 4 * TILE_SIZE - 8 &&
              Math.round(e.y) <= 6 * TILE_SIZE - 8,
          );
          expect(adjacentEastWalls.length, `${tc.label}: east wall roofs rendered`).toBeGreaterThan(0);
          for (const wEv of adjacentEastWalls) {
            expect(
              corpseDraw!.order,
              `${tc.label}: settled corpse must draw BEFORE east vertical wall (${wEv.x},${wEv.y})`,
            ).toBeLessThan(wEv.order);
          }
        }
      }
    }
  });

  it('P1 [zone-late 5-2 seed=41311, zone-endgame-loop 7-2 seeds=41128/40610]: keeps proto_statue and biome props cleanly separated with zero overlaps or wall clipping', () => {
    const exactSeeds: ReadonlyArray<{ area: '5-2' | '7-2'; seed: number }> = [
      { area: '5-2', seed: 41311 },
      { area: '7-2', seed: 41128 },
      { area: '7-2', seed: 40610 },
    ];

    for (const tc of exactSeeds) {
      const state = createRunState({ mutant: 'fish', seed: tc.seed });
      warpToArea(state, tc.area, 0);
      const statue = state.props.find((p) => p.kind === 'proto_statue');
      expect(statue, `${tc.area} seed=${tc.seed}: proto_statue spawned`).toBeDefined();
      expect(isCircleOverlappingSolid(state.map, statue!.x, statue!.y, 22)).toBe(false);

      for (const p of state.props) {
        if (p.id === statue!.id) continue;
        const dist = Math.hypot(p.x - statue!.x, p.y - statue!.y);
        const minReq = getMinPropSeparation('proto_statue', statue!.radius, p.kind, p.radius, 0);
        expect(
          dist,
          `${tc.area} seed=${tc.seed}: proto_statue <-> ${p.kind}(${p.sprite}) dist=${dist.toFixed(1)}px`,
        ).toBeGreaterThanOrEqual(minReq - 0.01);
        expect(dist).toBeGreaterThanOrEqual(36 - 0.01);
      }
    }

    // 60-seed sweep across all 4 proto_statue areas + 3-3 Big Dog arena barrels
    const statueAreas: ReadonlyArray<{ area: '1-2' | '3-2' | '5-2' | '7-2'; loop: number }> = [
      { area: '1-2', loop: 1 },
      { area: '3-2', loop: 0 },
      { area: '5-2', loop: 0 },
      { area: '7-2', loop: 0 },
    ];
    for (const { area, loop } of statueAreas) {
      for (let i = 0; i < 60; i++) {
        const seed = 41000 + i * 19;
        const state = createRunState({ mutant: 'fish', seed });
        warpToArea(state, area, loop);
        const statue = state.props.find((p) => p.kind === 'proto_statue');
        expect(statue, `${area} L${loop} seed=${seed}: proto_statue present`).toBeDefined();
        expect(isCircleOverlappingSolid(state.map, statue!.x, statue!.y, 22)).toBe(false);
        for (const p of state.props) {
          if (p.id === statue!.id) continue;
          const dist = Math.hypot(p.x - statue!.x, p.y - statue!.y);
          const minReq = getMinPropSeparation('proto_statue', statue!.radius, p.kind, p.radius, 0);
          expect(
            dist,
            `${area} L${loop} seed=${seed}: proto_statue <-> ${p.kind}(${p.sprite})`,
          ).toBeGreaterThanOrEqual(minReq - 0.01);
        }
      }
    }

    // Big Dog 3-3 tactical barrels stay clear of walls and neighboring props
    for (let seed = 5100; seed < 5125; seed++) {
      const state = createRunState({ mutant: 'fish', seed });
      warpToArea(state, '3-3', 0);
      for (const p of state.props) {
        if (p.kind !== 'barrel') continue;
        const { halfW, halfH } = getPropVisualHalfExtents(p.kind, p.radius);
        expect(
          hasPropVisualWallClearance(state.map, p.x, p.y, halfW, halfH),
          `3-3 seed=${seed}: barrel clears 2.5D walls`,
        ).toBe(true);
      }
    }

    // Deterministic simulation hash preserved on exact repro seeds
    const runA = createRunState({ mutant: 'fish', seed: 41311 });
    warpToArea(runA, '5-2', 0);
    const runB = createRunState({ mutant: 'fish', seed: 41311 });
    warpToArea(runB, '5-2', 0);
    expect(hashSimState(runA)).toBe(hashSimState(runB));
  });

  it('P1 [zone-secrets 5-? Jungle, 3-? Mansion, 1-? Oasis, HQ, Vault, Pizza Sewers]: renders bit-exact seamless wall roofs across -8 overhang tile seams with textured Jungle canopy', () => {
    const seamlessBiomes: readonly BiomeId[] = [
      'jungle',
      'mansion',
      'oasis',
      'hq',
      'vault',
      'pizza_sewers',
      'sewers',
      'crib',
    ];

    // 1. Full 64x64 roof render MUST match tiled 16x16 sub-rects (including y = py - 8 overhang offsets) bit-for-bit!
    for (const biome of seamlessBiomes) {
      const full = createPixelGridCtx(64, 64);
      fillBiomeRoofRect(full.ctx, biome, 0, 0, 64, 64, 0, 0, false);

      const tiled = createPixelGridCtx(64, 64);
      // Tile in 16x16 strips offset at y = 8, 24, 40 (exact renderWallRow topY = ty * 16 - 8 alignment!)
      for (let ty = 0; ty < 64; ty += 16) {
        const wy = ty === 0 ? 0 : ty - 8;
        const wh = ty === 0 ? 8 : 16;
        for (let tx = 0; tx < 64; tx += 16) {
          fillBiomeRoofRect(tiled.ctx, biome, tx, wy, 16, wh, tx, wy, false);
        }
      }
      // Fill final 8px strip at bottom (y=56..64)
      for (let tx = 0; tx < 64; tx += 16) {
        fillBiomeRoofRect(tiled.ctx, biome, tx, 56, 16, 8, tx, 56, false);
      }

      expect(tiled.pixels, `${biome}: bit-exact seamless tiling across -8 overhang edges`).toEqual(full.pixels);

      if (biome === 'jungle') {
        // Jungle outer roof must be a textured multi-tone leafy canopy (never a flat single-color green void!)
        const uniqueColors = new Set(full.pixels);
        expect(uniqueColors.size).toBeGreaterThanOrEqual(4);
        expect(uniqueColors.has(BIOME_ROOF_COLORS.jungle.toLowerCase())).toBe(true);
      }
    }

    // 2. Secret biome sprWall*Top overlays exist cleanly in Built-In fallback bundle
    const bundle = createFallbackBundle();
    for (const sprName of [
      'sprWall100Top',
      'sprWall101Top',
      'sprWall102Top',
      'sprWall103Top',
      'sprWall105Top',
      'sprWall106Top',
      'sprWall107Top',
    ]) {
      expect(bundle.manifest.sprites[sprName], `${sprName} registered`).toBeDefined();
    }
  });

  it('P2 [zone-secrets]: F9 Playtest Drawer HQ warp sets loop=1 so IDPD HQ launches in Loop 1', () => {
    const hqWarp = SECRET_WARPS.find((w) => w.area === 'hq-1');
    expect(hqWarp).toBeDefined();
    expect(hqWarp!.loop).toBe(1);
  });
});
