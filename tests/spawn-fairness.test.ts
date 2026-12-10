import { describe, expect, it } from 'vitest';
import { PLAYER_IFRAMES, TILE_SIZE, TileType, type InputFrame } from '@/contracts';
import { stepSimulation, warpToArea } from '@/sim/ai';
import { createEnemyEntity, createRunState } from '@/sim/entities';
import { PLAYER_PROJECTILE_IFRAMES } from '@/sim/combat';
import { SeededRng, getTile, isWalkableTile, setTile, worldToTile } from '@/sim/core';
import { clipCtxToWalkableTiles } from '@/render/floor-buffer';

function idleInput(): InputFrame {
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
  };
}

const SEEDS_1_1 = [
  101, 202, 303, 404, 505, 606, 707, 808, 909, 1010,
  1337, 2048, 4242, 7777, 9001, 12345, 24680, 31415, 54321, 99991,
] as const;

describe('Wave 1A — 1-1 spawn fairness, pacing & decal clipping', () => {
  it('keeps an AFK player undamaged for 120 ticks (4.0s) with 0 enemies within 110px at tick 0 across 20 seeds on 1-1', () => {
    expect(SEEDS_1_1).toHaveLength(20);
    for (const seed of SEEDS_1_1) {
      const state = createRunState({ mutant: 'fish', seed });
      expect(state.areaCode).toBe('1-1');

      // Breathing-room 1-1 opening pocket: sheltered rear cover + full 3-tile-wide exit throat leading to flared vestibule
      const { tx: stx, ty: sty } = worldToTile(state.map.spawnX, state.map.spawnY, state.map.tileSize);
      const dirs: ReadonlyArray<[number, number]> = [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ];
      const hasWideExitThroat = dirs.some(([dx, dy]) => {
        const px = -dy;
        const py = dx;
        for (let s = 1; s <= 4; s++) {
          for (let w = -1; w <= 1; w++) {
            if (!isWalkableTile(getTile(state.map, stx + dx * s + px * w, sty + dy * s + py * w))) {
              return false;
            }
          }
        }
        return true;
      });
      expect(hasWideExitThroat, `seed ${seed} missing 3-tile-wide exit throat`).toBe(true);

      // Tick-0 clearance & 1-1 Scorpion density/proximity cap
      let scorpions = 0;
      for (const e of state.enemies) {
        if (e.friendly) continue;
        const dist = Math.hypot(e.x - state.player.x, e.y - state.player.y);
        expect(dist, `seed ${seed} enemy ${e.defId} spawned too close (${dist.toFixed(1)}px)`).toBeGreaterThanOrEqual(110);
        if (e.defId === 'scorpion') {
          scorpions += 1;
        }
      }
      expect(scorpions, `seed ${seed} spawned >1 scorpion on 1-1`).toBeLessThanOrEqual(1);

      const startHp = state.player.hp;
      for (let t = 0; t < 120; t++) {
        stepSimulation(state, idleInput());
      }
      expect(state.player.hp, `seed ${seed} AFK player lost HP within 4.0s`).toBe(startHp);
      expect(state.stats.damageTaken, `seed ${seed} AFK player took damage within 4.0s`).toBe(0);
    }
  });

  it('drives projectile i-frames from canonical PLAYER_IFRAMES (8-10 ticks)', () => {
    expect(PLAYER_IFRAMES).toBeGreaterThanOrEqual(8);
    expect(PLAYER_IFRAMES).toBeLessThanOrEqual(10);
    expect(PLAYER_PROJECTILE_IFRAMES).toBe(PLAYER_IFRAMES);
  });

  it('caps 1-1 Scorpion opening burst to 4 venom shots (keeping 6 shots on 1-2+)', () => {
    const countFirstBurst = (area: '1-1' | '1-2', seed: number): number => {
      const state = createRunState({ mutant: 'fish', seed });
      if (area !== '1-1') {
        warpToArea(state, area, 0);
      }
      state.player.godMode = true;
      const { tx: stx, ty: sty } = worldToTile(state.player.x, state.player.y, TILE_SIZE);
      for (let dy = -6; dy <= 6; dy++) {
        for (let dx = -6; dx <= 6; dx++) {
          setTile(state.map, stx + dx, sty + dy, TileType.Floor);
        }
      }
      state.enemies = [];
      state.projectiles = [];
      const rng = SeededRng.fromState(state.rngState);
      const scorp = createEnemyEntity(state, 'scorpion', state.player.x + 80, state.player.y, rng);
      scorp.aiState = 'tell';
      scorp.aiTimer = 1;
      state.rngState = rng.getState();

      const seenIds = new Set<number>();
      for (let t = 0; t < 24; t++) {
        stepSimulation(state, idleInput());
        for (const p of state.projectiles) {
          if (p.team === 'enemy' && p.sprite === 'sprScorpionBullet') {
            seenIds.add(p.id);
          }
        }
        if (scorp.aiState === 'idle') break;
      }
      return seenIds.size;
    };

    expect(countFirstBurst('1-1', 7001)).toBe(4);
    expect(countFirstBurst('1-2', 7001)).toBe(6);
  });

  it('uses readable bandit fire-tell (>= 12 ticks) and tightened squad wake radius', () => {
    const state = createRunState({ mutant: 'fish', seed: 7002 });
    state.player.godMode = true;
    const { tx: stx, ty: sty } = worldToTile(state.player.x, state.player.y, TILE_SIZE);
    const dir = stx < state.map.width / 2 ? 1 : -1;
    const minDx = dir === 1 ? -4 : -19;
    const maxDx = dir === 1 ? 19 : 4;
    for (let dy = -6; dy <= 6; dy++) {
      for (let dx = minDx; dx <= maxDx; dx++) {
        setTile(state.map, stx + dx, sty + dy, TileType.Floor);
      }
    }
    state.enemies = [];
    state.projectiles = [];
    const rng = SeededRng.fromState(state.rngState);
    const front = createEnemyEntity(state, 'bandit', state.player.x + dir * 185, state.player.y, rng);
    const near = createEnemyEntity(state, 'bandit', state.player.x + dir * 225, state.player.y, rng);
    const far = createEnemyEntity(state, 'bandit', state.player.x + dir * 260, state.player.y, rng);
    front.attackCooldown = 0;
    state.rngState = rng.getState();

    // front (185 <= 205) alerts on LOS; near (40px from front <= 56) wakes with squad; far (75px from front, between 56 and old 88) stays unalerted
    stepSimulation(state, idleInput());
    expect(front.aiState).toBe('alert');
    expect(near.aiState).toBe('alert');
    expect(far.aiState).not.toBe('alert');

    // Measure initial fire-tell duration
    let tellTimerOnEntry = 0;
    for (let t = 0; t < 50; t++) {
      stepSimulation(state, idleInput());
      if (front.aiState === 'tell') {
        tellTimerOnEntry = front.aiTimer;
        break;
      }
    }
    expect(tellTimerOnEntry).toBeGreaterThanOrEqual(12);
  });

  it('clips decals strictly to walkable tile rects when overlapping walls and skips pure-wall decals', () => {
    const w = 4;
    const h = 4;
    const ts = 16;
    const tiles = new Uint8Array(w * h).fill(TileType.Wall);
    tiles[1 * w + 1] = TileType.Floor;
    tiles[1 * w + 2] = TileType.Floor;

    const rects: Array<[number, number, number, number]> = [];
    let clipCalls = 0;
    const mockCtx = {
      beginPath: () => {
        rects.length = 0;
      },
      rect: (x: number, y: number, rw: number, rh: number) => {
        rects.push([x, y, rw, rh]);
      },
      clip: () => {
        clipCalls += 1;
      },
    } as unknown as CanvasRenderingContext2D;

    // Pure wall area -> rejected cleanly
    expect(clipCtxToWalkableTiles(mockCtx, tiles, w, h, ts, 0, 0, 12, 12)).toBe(false);
    expect(clipCalls).toBe(0);

    // Mixed scorch bounds spanning walls + the two floor tiles -> clipped strictly to those two 16x16 tiles
    expect(clipCtxToWalkableTiles(mockCtx, tiles, w, h, ts, 4, 4, 56, 44)).toBe(true);
    expect(clipCalls).toBe(1);
    expect(rects).toEqual([
      [16, 16, 16, 16],
      [32, 16, 16, 16],
    ]);

    // Strictly inside walkable floor -> fast-paths without calling clip()
    clipCalls = 0;
    expect(clipCtxToWalkableTiles(mockCtx, tiles, w, h, ts, 18, 18, 44, 30)).toBe(true);
    expect(clipCalls).toBe(0);
  });
});
