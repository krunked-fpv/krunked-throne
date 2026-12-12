import { describe, expect, it } from 'vitest';
import {
  TILE_SIZE,
  TileType,
  type PlayerState,
  type RenderSettings,
  type SimState,
  type WorldMap,
} from '@/contracts';
import { createFallbackBundle } from '@/assets';
import { createGameDataProvider } from '@/app/data-adapter';
import { computeWallAutotile } from '@/sim/collision/grid';
import { SeededRng } from '@/sim/core';
import { createRunState, createEnemyEntity } from '@/sim/entities';
import {
  GameRenderer,
  HELD_WEAPON_BEHIND_SIN_THRESHOLD,
  SOUTH_WALL_OCCLUSION_FOOT_OFFSET,
  computeHeldWeaponAnchor,
  isSouthOccludingWallTile,
  shouldWallTileOccludeEntity,
} from '@/render/renderer';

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

function makeBoxRoomMap(width: number, height: number): WorldMap {
  const tiles = new Uint8Array(width * height);
  const floorVariants = new Uint8Array(width * height);
  const wallMask = new Uint8Array(width * height);
  tiles.fill(TileType.Wall);

  // Carve interior room: x in [2..width-3], y in [2..height-3]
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
    biome: 'sewers',
    areaCode: '2-1',
    loop: 0,
    darkness: 0,
    walkableCount: (width - 4) * (height - 4),
  };
  computeWallAutotile(map);
  return map;
}

function makeStubPlayer(
  mutant: PlayerState['mutant'] = 'crystal',
  secondaryWeaponId: string | null = null,
): Pick<PlayerState, 'mutant' | 'weapons' | 'aimAngle' | 'facing'> {
  return {
    mutant,
    aimAngle: 0,
    facing: 1,
    weapons: [
      {
        weaponId: 'assault_rifle',
        reloadTicks: 0,
        maxReloadTicks: 10,
        burstRemaining: 0,
        burstTimer: 0,
        kickOffset: 0,
      },
      secondaryWeaponId
        ? {
            weaponId: secondaryWeaponId,
            reloadTicks: 0,
            maxReloadTicks: 10,
            burstRemaining: 0,
            burstTimer: 0,
            kickOffset: 0,
          }
        : null,
    ],
  };
}

interface SpriteDrawEvent {
  sprite: string;
  x: number;
  y: number;
  order: number;
  scaleX?: number;
  scaleY?: number;
}

function createNoopCtx(): CanvasRenderingContext2D {
  const noop = (): void => {};
  const grad = { addColorStop: noop };
  return {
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
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    arc: noop,
    ellipse: noop,
    rect: noop,
    fill: noop,
    stroke: noop,
    fillRect: noop,
    strokeRect: noop,
    clearRect: noop,
    clip: noop,
    setLineDash: noop,
    createLinearGradient: () => grad,
    createRadialGradient: () => grad,
    drawImage: noop,
    fillText: noop,
    measureText: (t: string) => ({ width: t.length * 6 }),
  } as unknown as CanvasRenderingContext2D;
}

function recordSpriteDraws(renderer: GameRenderer): SpriteDrawEvent[] {
  const events: SpriteDrawEvent[] = [];
  const sprites = (renderer as unknown as { sprites: { draw: (...args: unknown[]) => boolean } }).sprites;
  const origDraw = sprites.draw.bind(sprites);
  sprites.draw = (...args: unknown[]): boolean => {
    const sprite = String(args[1] ?? '');
    const x = Number(args[2] ?? 0);
    const y = Number(args[3] ?? 0);
    const opts = (args[4] ?? {}) as { scaleX?: number; scaleY?: number };
    events.push({
      sprite,
      x,
      y,
      order: events.length,
      scaleX: opts.scaleX,
      scaleY: opts.scaleY,
    });
    return origDraw(...args);
  };
  return events;
}

describe('Held Weapon Anchor Clearance & Layer Ordering (Backlog #13)', () => {
  it('clears mutant face/torso across cardinal and diagonal angles without floating detached', () => {
    const player = makeStubPlayer('crystal');
    const px = 100;
    const py = 100;
    const rifleBackPx = 5; // ox=5 on sprARifle / sprMinigun / sprShotgun / sprPlasmaCannon
    const revolverBackPx = 4; // ox=4 on sprRevolver

    const angles: Array<{ name: string; rad: number; facing: 1 | -1; expectBehind: boolean }> = [
      { name: 'right', rad: 0, facing: 1, expectBehind: false },
      { name: 'left', rad: Math.PI, facing: -1, expectBehind: false },
      { name: 'down', rad: Math.PI / 2, facing: 1, expectBehind: false },
      { name: 'up', rad: -Math.PI / 2, facing: 1, expectBehind: true },
      { name: 'down-right', rad: Math.PI / 4, facing: 1, expectBehind: false },
      { name: 'down-left', rad: (3 * Math.PI) / 4, facing: -1, expectBehind: false },
      { name: 'up-right', rad: -Math.PI / 4, facing: 1, expectBehind: true },
      { name: 'up-left', rad: (-3 * Math.PI) / 4, facing: -1, expectBehind: true },
    ];

    for (const { name, rad, facing, expectBehind } of angles) {
      const anchor = computeHeldWeaponAnchor(player, px, py, false, 0, rad, facing);
      expect(anchor.behindBody, `${name}: behindBody flag`).toBe(expectBehind);

      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const rifleButtX = anchor.x - cos * rifleBackPx;
      const rifleButtY = anchor.y - sin * rifleBackPx;
      const revolverButtX = anchor.x - cos * revolverBackPx;
      const revolverButtY = anchor.y - sin * revolverBackPx;

      // Anchor must stay naturally attached near the mutant silhouette (never detached 10px+ away)
      const revolverButtDist = Math.hypot(revolverButtX - px, revolverButtY - py);
      expect(revolverButtDist, `${name}: revolver butt stays attached to flank/shoulder`).toBeLessThanOrEqual(7.5);

      if (!expectBehind) {
        // Front-drawn weapons (horizontal, downward, down-diagonals):
        // Rifle butt/receiver must NEVER sit across the mutant's face/eyes (y < py - 1)
        expect(rifleButtY, `${name}: rifle butt clears face/eyes vertically`).toBeGreaterThanOrEqual(py + 1.5);

        // Anchor must have clear outward clearance from the mutant center
        const anchorDist = Math.hypot(anchor.x - px, anchor.y - py);
        expect(anchorDist, `${name}: outward grip clearance`).toBeGreaterThanOrEqual(7.5);
      } else {
        // Upward-aimed weapons drawn behind head/body:
        // Lift anchor upward so even short barrels (10px Revolver) peek cleanly above head (py - 10)
        const revolverMuzzleY = anchor.y + sin * 10;
        if (name === 'up') {
          expect(revolverMuzzleY, 'up: short weapon muzzle peeks above head').toBeLessThanOrEqual(py - 12);
        }
      }
    }
  });

  it('uses sin(aimAngle) < -0.15 threshold for upward behind-body layering without horizontal flicker', () => {
    const player = makeStubPlayer('crystal');
    expect(HELD_WEAPON_BEHIND_SIN_THRESHOLD).toBeCloseTo(-0.15, 5);

    const slightlyUp = computeHeldWeaponAnchor(player, 100, 100, false, 0, -0.08, 1); // sin ~= -0.08 > -0.15
    expect(slightlyUp.behindBody).toBe(false);

    const clearlyUp = computeHeldWeaponAnchor(player, 100, 100, false, 0, -0.25, 1); // sin ~= -0.247 < -0.15
    expect(clearlyUp.behindBody).toBe(true);
  });

  it('keeps rifle butt clear of mutant face even at peak heavy-weapon recoil (kick = 8)', () => {
    const player = makeStubPlayer('crystal');
    const px = 100;
    const py = 100;

    const recoilCases: ReadonlyArray<readonly [number, 1 | -1]> = [
      [(3 * Math.PI) / 4, -1],
      [Math.PI / 4, 1],
      [Math.PI / 2, 1],
      [0, 1],
    ];
    for (const [rad, facing] of recoilCases) {
      const anchor = computeHeldWeaponAnchor(player, px, py, false, 8, rad, facing);
      const buttY = anchor.y - Math.sin(rad) * 5;
      // Eyes sit at py - 6 .. py - 2; peak recoil must never jam the stock into the face!
      expect(buttY, `angle=${rad.toFixed(2)} recoil buttY`).toBeGreaterThanOrEqual(py - 0.5);
    }
  });

  it('separates Steroids dual-wield weapons cleanly across all angles and layers far-side offhand behind head', () => {
    const steroids = makeStubPlayer('steroids', 'minigun');
    const px = 100;
    const py = 100;

    const dualCases: ReadonlyArray<readonly [string, number, 1 | -1]> = [
      ['right', 0, 1],
      ['left', Math.PI, -1],
      ['down', Math.PI / 2, 1],
      ['up', -Math.PI / 2, 1],
      ['down-left', (3 * Math.PI) / 4, -1],
      ['down-right', Math.PI / 4, 1],
    ];
    for (const [name, rad, facing] of dualCases) {
      const main = computeHeldWeaponAnchor(steroids, px, py, false, 0, rad, facing);
      const off = computeHeldWeaponAnchor(steroids, px, py, true, 0, rad, facing);
      const sep = Math.hypot(main.x - off.x, main.y - off.y);
      expect(sep, `${name}: dual-wield separation`).toBeGreaterThanOrEqual(8.5);

      if (name === 'up') {
        expect(main.behindBody).toBe(true);
        expect(off.behindBody).toBe(true);
      } else if (name === 'right' || name === 'left') {
        expect(main.behindBody).toBe(false);
        expect(off.behindBody, `${name}: far-side offhand layers behind Steroids head`).toBe(true);
      } else {
        expect(main.behindBody).toBe(false);
        expect(off.behindBody).toBe(false);
      }
    }
  });

  it('draws held weapon BEFORE player body when aiming up and AFTER player body when aiming down-left or slightly up at strict 1x scale', () => {
    const bundle = createFallbackBundle();
    const data = createGameDataProvider();
    const renderer = new GameRenderer(bundle, data);
    const state = createRunState({ mutant: 'crystal', seed: 42 });
    state.areaCode = '2-1';
    state.biome = 'sewers';
    state.map = makeBoxRoomMap(14, 12);
    state.player.x = 112;
    state.player.y = 96;
    state.player.prevX = 112;
    state.player.prevY = 96;
    state.player.weapons[0] = {
      weaponId: 'assault_rifle',
      reloadTicks: 0,
      maxReloadTicks: 10,
      burstRemaining: 0,
      burstTimer: 0,
      kickOffset: 0,
    };

    // 1. Aiming straight up -> weapon draws BEFORE player sprite
    state.player.aimAngle = -Math.PI / 2;
    state.player.facing = 1;
    const upEvents = recordSpriteDraws(renderer);
    renderer.renderWorld(createNoopCtx(), state, TEST_RENDER_SETTINGS, 1);

    const upBody = upEvents.find((e) => e.sprite === 'sprMutant2Idle');
    const upWep = upEvents.find((e) => e.sprite === 'sprARifle');
    expect(upBody).toBeDefined();
    expect(upWep).toBeDefined();
    expect(upWep!.order).toBeLessThan(upBody!.order);
    expect(upWep!.scaleX ?? 1).toBe(1);
    expect(upWep!.scaleY ?? 1).toBe(1);

    // 2. Aiming down-left -> weapon draws AFTER player sprite
    const renderer2 = new GameRenderer(bundle, data);
    state.player.aimAngle = (3 * Math.PI) / 4;
    state.player.facing = -1;
    const dlEvents = recordSpriteDraws(renderer2);
    renderer2.renderWorld(createNoopCtx(), state, TEST_RENDER_SETTINGS, 1);

    const dlBody = dlEvents.find((e) => e.sprite === 'sprMutant2Idle');
    const dlWep = dlEvents.find((e) => e.sprite === 'sprARifle');
    expect(dlBody).toBeDefined();
    expect(dlWep).toBeDefined();
    expect(dlWep!.order).toBeGreaterThan(dlBody!.order);
    expect(dlWep!.scaleX ?? 1).toBe(1);
    expect(dlWep!.scaleY ?? 1).toBe(1);

    // 3. Aiming slightly up-right (-0.08 rad, sin > -0.15) -> weapon stays IN FRONT (no horizontal snap behind!)
    const renderer3 = new GameRenderer(bundle, data);
    state.player.aimAngle = -0.08;
    state.player.facing = 1;
    const slightUpEvents = recordSpriteDraws(renderer3);
    renderer3.renderWorld(createNoopCtx(), state, TEST_RENDER_SETTINGS, 1);

    const suBody = slightUpEvents.find((e) => e.sprite === 'sprMutant2Idle');
    const suWep = slightUpEvents.find((e) => e.sprite === 'sprARifle');
    expect(suBody).toBeDefined();
    expect(suWep).toBeDefined();
    expect(suWep!.order).toBeGreaterThan(suBody!.order);
  });

  it('draws armed enemy guns BEFORE enemy body when aiming north and AFTER enemy body when aiming horizontally or south (Backlog #14)', () => {
    const bundle = createFallbackBundle();
    // In headless Node without DOM canvas, hydrate stub texture pages so SpriteRenderer.hasSprite() matches browser behavior
    for (const page of bundle.manifest.textures) {
      bundle.textures.set(page.id, { width: page.width, height: page.height } as unknown as HTMLCanvasElement);
    }
    const data = createGameDataProvider();
    const map = makeBoxRoomMap(14, 12);

    const armedEnemies: ReadonlyArray<{
      defId: 'bandit' | 'sniper' | 'gator' | 'snow_bandit';
      bodySprite: string;
      gunSprite: string;
    }> = [
      { defId: 'bandit', bodySprite: 'sprBanditIdle', gunSprite: 'sprBanditGun' },
      { defId: 'sniper', bodySprite: 'sprSniperIdle', gunSprite: 'sprSniperGun' },
      { defId: 'gator', bodySprite: 'sprGatorIdle', gunSprite: 'sprGatorShotgun' },
      { defId: 'snow_bandit', bodySprite: 'sprSnowBanditIdle', gunSprite: 'sprSnowBanditGun' },
    ];

    const aimCases: ReadonlyArray<{
      label: string;
      angle: number;
      facing: 1 | -1;
      expectBehind: boolean;
    }> = [
      { label: 'north', angle: -Math.PI / 2, facing: 1, expectBehind: true },
      { label: 'north-west', angle: (-3 * Math.PI) / 4, facing: -1, expectBehind: true },
      { label: 'east', angle: 0, facing: 1, expectBehind: false },
      { label: 'slightly-up-right', angle: -0.08, facing: 1, expectBehind: false },
      { label: 'down-left', angle: (3 * Math.PI) / 4, facing: -1, expectBehind: false },
      { label: 'south', angle: Math.PI / 2, facing: 1, expectBehind: false },
    ];

    for (const { defId, bodySprite, gunSprite } of armedEnemies) {
      for (const { label, angle, facing, expectBehind } of aimCases) {
        const renderer = new GameRenderer(bundle, data);
        const state = createRunState({ mutant: 'fish', seed: 77 });
        state.areaCode = '2-1';
        state.biome = 'sewers';
        state.map = map;
        state.props = [];
        state.player.x = 64;
        state.player.y = 96;
        state.player.prevX = 64;
        state.player.prevY = 96;

        const enemy = createEnemyEntity(state, defId, 112, 96, new SeededRng(77));
        enemy.prevX = enemy.x;
        enemy.prevY = enemy.y;
        enemy.vx = 0;
        enemy.vy = 0;
        enemy.aimAngle = angle;
        enemy.facing = facing;
        state.enemies = [enemy];

        const events = recordSpriteDraws(renderer);
        renderer.renderWorld(createNoopCtx(), state, TEST_RENDER_SETTINGS, 1);

        const body = events.find((e) => e.sprite === bodySprite);
        const gun = events.find((e) => e.sprite === gunSprite);
        expect(body, `${defId} (${label}): body drawn`).toBeDefined();
        expect(gun, `${defId} (${label}): gun drawn`).toBeDefined();
        if (expectBehind) {
          expect(gun!.order, `${defId} (${label}): gun draws behind body`).toBeLessThan(body!.order);
        } else {
          expect(gun!.order, `${defId} (${label}): gun draws in front of body`).toBeGreaterThan(body!.order);
        }
      }
    }
  });
});

describe('East/West Wall Vertical Sprite Slice Prevention & South-Wall 2.5D Y-Sort (Backlog #13)', () => {
  it('predicate classifies south wall caps vs east/west vertical walls and north walls accurately', () => {
    const map = makeBoxRoomMap(12, 10);
    // Floor spans tx in [2..9], ty in [2..7].
    // North wall: ty=1, tx in [2..9] (solid north neighbor ty=0, floor south neighbor ty=2)
    // West vertical wall: tx=1, ty in [2..7] (solid north neighbor, floor east neighbor tx=2)
    // East vertical wall: tx=10, ty in [2..7] (solid north neighbor, floor west neighbor tx=9)
    // South wall cap: ty=8, tx in [2..9] (walkable floor north neighbor ty=7)

    // East vertical wall: NEVER occludes any entity regardless of Y!
    for (let ty = 2; ty <= 7; ty++) {
      expect(isSouthOccludingWallTile(map, 10, ty), `east wall (10,${ty})`).toBe(false);
      expect(shouldWallTileOccludeEntity(map, 10, ty, ty * TILE_SIZE - 8)).toBe(false);
      expect(shouldWallTileOccludeEntity(map, 10, ty, ty * TILE_SIZE + 4)).toBe(false);
    }

    // West vertical wall: NEVER occludes any entity regardless of Y!
    for (let ty = 2; ty <= 7; ty++) {
      expect(isSouthOccludingWallTile(map, 1, ty), `west wall (1,${ty})`).toBe(false);
      expect(shouldWallTileOccludeEntity(map, 1, ty, ty * TILE_SIZE - 8)).toBe(false);
      expect(shouldWallTileOccludeEntity(map, 1, ty, ty * TILE_SIZE + 4)).toBe(false);
    }

    // North wall (with solid wall above at ty=0): NEVER draws over entities standing south of it!
    for (let tx = 2; tx <= 9; tx++) {
      expect(isSouthOccludingWallTile(map, tx, 1), `north wall (${tx},1)`).toBe(false);
      expect(shouldWallTileOccludeEntity(map, tx, 1, 2 * TILE_SIZE + 8)).toBe(false);
    }

    // South wall cap (ty=8, walkable floor north at ty=7): occludes ONLY when wallTopY > entityFootY!
    const southTopY = 8 * TILE_SIZE;
    for (let tx = 2; tx <= 9; tx++) {
      expect(isSouthOccludingWallTile(map, tx, 8), `south wall (${tx},8)`).toBe(true);
      // Player hugging south wall from north: playerY = southTopY - 5.5 -> footY = southTopY - 5.5 + 3.5 < southTopY
      const northEntityFootY = southTopY - 5.5 + SOUTH_WALL_OCCLUSION_FOOT_OFFSET;
      expect(shouldWallTileOccludeEntity(map, tx, 8, northEntityFootY)).toBe(true);
      // Entity at or south of wallTopY: NOT occluded!
      expect(shouldWallTileOccludeEntity(map, tx, 8, southTopY)).toBe(false);
      expect(shouldWallTileOccludeEntity(map, tx, 8, southTopY + 12)).toBe(false);
    }
  });

  it('draws ALL east-wall and west-wall roof tiles BEFORE Crystal when hugging vertical walls in Sewers 2-1', () => {
    const bundle = createFallbackBundle();
    const map = makeBoxRoomMap(14, 12);
    // Walkable room: tx in [2..11], ty in [2..9]. East wall column = tx=12 (x=192), West wall column = tx=1 (x=16).

    // 1. Hugging EAST vertical wall at multiple row boundaries (including ty*16 - 1 and ty*16 + 8)
    for (const testY of [5 * TILE_SIZE - 1, 5 * TILE_SIZE, 5 * TILE_SIZE + 8, 6 * TILE_SIZE + 4]) {
      const renderer = new GameRenderer(bundle);
      const state = createRunState({ mutant: 'crystal', seed: 99 });
      state.areaCode = '2-1';
      state.biome = 'sewers';
      state.map = map;
      state.enemies = [];
      state.props = [];
      state.player.x = 12 * TILE_SIZE - 5.5; // Flush against east wall tx=12!
      state.player.y = testY;
      state.player.prevX = state.player.x;
      state.player.prevY = state.player.y;

      const events = recordSpriteDraws(renderer);
      renderer.renderWorld(createNoopCtx(), state, TEST_RENDER_SETTINGS, 1);

      const playerDraw = events.find((e) => e.sprite === 'sprMutant2Idle');
      expect(playerDraw, `east wall y=${testY}: player drawn`).toBeDefined();

      // Vertical east-wall column tiles beside walkable rows (ty = 2..9) must ALL draw BEFORE player
      const eastWallTops = events.filter(
        (e) =>
          e.sprite === 'sprWall2Top' &&
          Math.round(e.x) === 12 * TILE_SIZE &&
          Math.round(e.y) < 10 * TILE_SIZE - 8,
      );
      expect(eastWallTops.length, `east wall y=${testY}: east wall tiles drawn`).toBeGreaterThan(0);
      for (const wall of eastWallTops) {
        expect(
          wall.order,
          `east wall tile at (${wall.x},${wall.y}) must draw BEFORE player at y=${testY}`,
        ).toBeLessThan(playerDraw!.order);
      }
    }

    // 2. Hugging WEST vertical wall
    const rendererW = new GameRenderer(bundle);
    const stateW = createRunState({ mutant: 'crystal', seed: 99 });
    stateW.areaCode = '2-1';
    stateW.biome = 'sewers';
    stateW.map = map;
    stateW.enemies = [];
    stateW.props = [];
    stateW.player.x = 2 * TILE_SIZE + 5.5; // Flush against west wall tx=1!
    stateW.player.y = 5 * TILE_SIZE + 8;
    stateW.player.prevX = stateW.player.x;
    stateW.player.prevY = stateW.player.y;

    const westEvents = recordSpriteDraws(rendererW);
    rendererW.renderWorld(createNoopCtx(), stateW, TEST_RENDER_SETTINGS, 1);

    const playerW = westEvents.find((e) => e.sprite === 'sprMutant2Idle');
    expect(playerW).toBeDefined();
    const westWallTops = westEvents.filter(
      (e) =>
        e.sprite === 'sprWall2Top' &&
        Math.round(e.x) === 1 * TILE_SIZE &&
        Math.round(e.y) < 10 * TILE_SIZE - 8,
    );
    expect(westWallTops.length).toBeGreaterThan(0);
    for (const wall of westWallTops) {
      expect(wall.order, `west wall tile at (${wall.x},${wall.y}) draws BEFORE player`).toBeLessThan(
        playerW!.order,
      );
    }
  });

  it('preserves true 2.5D south-wall roof occlusion AND north-wall front-face layering in renderWorld', () => {
    const bundle = createFallbackBundle();
    const map = makeBoxRoomMap(14, 12);
    // South wall row = ty=10 (topY = 160 - 8 = 152), North wall row = ty=1 (front face at py = 16).

    // 1. Standing north of the south wall (hugging south wall from above): south wall cap draws AFTER Crystal!
    const rendererS = new GameRenderer(bundle);
    const stateS = createRunState({ mutant: 'crystal', seed: 7 });
    stateS.areaCode = '2-1';
    stateS.biome = 'sewers';
    stateS.map = map;
    stateS.enemies = [];
    stateS.props = [];
    stateS.player.x = 6 * TILE_SIZE + 8;
    stateS.player.y = 10 * TILE_SIZE - 5.5;
    stateS.player.prevX = stateS.player.x;
    stateS.player.prevY = stateS.player.y;

    const southEvents = recordSpriteDraws(rendererS);
    rendererS.renderWorld(createNoopCtx(), stateS, TEST_RENDER_SETTINGS, 1);

    const playerS = southEvents.find((e) => e.sprite === 'sprMutant2Idle');
    const southCapDirectlyBelow = southEvents.find(
      (e) =>
        e.sprite === 'sprWall2Top' &&
        Math.round(e.x) === 6 * TILE_SIZE &&
        Math.round(e.y) === 10 * TILE_SIZE - 8,
    );
    expect(playerS).toBeDefined();
    expect(southCapDirectlyBelow).toBeDefined();
    expect(southCapDirectlyBelow!.order).toBeGreaterThan(playerS!.order);

    // 2. Standing south of the north wall (hugging north wall from below): north wall front face draws BEFORE Crystal!
    const rendererN = new GameRenderer(bundle);
    const stateN = createRunState({ mutant: 'crystal', seed: 7 });
    stateN.areaCode = '2-1';
    stateN.biome = 'sewers';
    stateN.map = map;
    stateN.enemies = [];
    stateN.props = [];
    stateN.player.x = 6 * TILE_SIZE + 8;
    stateN.player.y = 2 * TILE_SIZE + 5.5;
    stateN.player.prevX = stateN.player.x;
    stateN.player.prevY = stateN.player.y;

    const northEvents = recordSpriteDraws(rendererN);
    rendererN.renderWorld(createNoopCtx(), stateN, TEST_RENDER_SETTINGS, 1);

    const playerN = northEvents.find((e) => e.sprite === 'sprMutant2Idle');
    const northFaceAbove = northEvents.find(
      (e) =>
        e.sprite === 'sprWall2Bot' &&
        Math.round(e.x) === 6 * TILE_SIZE &&
        Math.round(e.y) === 1 * TILE_SIZE,
    );
    expect(playerN).toBeDefined();
    expect(northFaceAbove).toBeDefined();
    expect(northFaceAbove!.order).toBeLessThan(playerN!.order);
  });

  it('seals enclosed SW/SE room corners into south-cap occlusion while never clipping adjacent-room vertical T-junctions', () => {
    const map = makeBoxRoomMap(12, 10);
    // Enclosed SW corner (1,8) and SE corner (10,8) have solid neighbors on both west & east
    expect(isSouthOccludingWallTile(map, 1, 8)).toBe(true);
    expect(isSouthOccludingWallTile(map, 10, 8)).toBe(true);

    // Carve an adjacent room to the east of (10,8) -> now (11,8) is floor, so (10,8) is a west vertical wall for that room!
    map.tiles[8 * map.width + 11] = TileType.Floor;
    computeWallAutotile(map);
    expect(isSouthOccludingWallTile(map, 10, 8)).toBe(false);
  });
});
