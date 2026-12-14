import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TARGET_FPS,
  LOGICAL_HEIGHT,
  LOGICAL_WIDTH_16_9,
  LOGICAL_WIDTH_4_3,
  TILE_SIZE,
  TileType,
  type InputFrame,
  type PropEntity,
  type PropKind,
  type SimState,
} from '@/contracts';
import { createFallbackBundle } from '@/assets';
import { computeTouchStickHomes, computeTouchTriggerRects } from '@/input';
import { GameRenderer, clampWorldOverlayY } from '@/render';
import { stepSimulation, warpToArea } from '@/sim/ai';
import { spawnEnemyProjectile } from '@/sim/combat';
import {
  allocEntityId,
  hashSimState,
  isCircleOverlappingSolid,
  setTile,
  worldToTile,
} from '@/sim/core';
import { createRunState } from '@/sim/entities';
import { givePlayerWeapon } from '@/sim/progression';
import { computeHudTimerPosition } from '@/ui';

function makeInput(overrides: Partial<InputFrame> = {}): InputFrame {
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
    ...overrides,
  };
}

function clearChamber(state: SimState, radiusTiles = 5): void {
  const { tx: cx, ty: cy } = worldToTile(state.player.x, state.player.y, TILE_SIZE);
  for (let dy = -radiusTiles; dy <= radiusTiles; dy++) {
    for (let dx = -radiusTiles; dx <= radiusTiles; dx++) {
      const tx = cx + dx;
      const ty = cy + dy;
      if (tx >= 2 && ty >= 2 && tx < state.map.width - 2 && ty < state.map.height - 2) {
        setTile(state.map, tx, ty, TileType.Floor);
      }
    }
  }
}

function addRoundProp(
  state: SimState,
  kind: PropKind,
  x: number,
  y: number,
  radius: number = 8,
): PropEntity {
  const prop: PropEntity = {
    id: allocEntityId(state),
    kind,
    x,
    y,
    radius,
    hp: 10,
    maxHp: 10,
    solid: true,
    opened: false,
    hurtFlashTicks: 0,
    sprite: 'sprBarrel',
  };
  state.props.push(prop);
  return prop;
}

describe('Playtest Suite V3 Wave 1 Regressions', () => {
  it('P1 [seeds 1784/1126/1350]: glides smoothly around round solid props (barrels, pipes, fire traps) without square-corner snagging while keeping bullet cover solid', () => {
    const cases: Array<{
      seed: number;
      kind: PropKind;
      radius: number;
      propOffsetX: number;
      propOffsetY: number;
      moveX: number;
      moveY: number;
    }> = [
      // Seed 1784 grazing corner geometry: player offset ~10px west of barrel moving north
      { seed: 1784, kind: 'barrel', radius: 8, propOffsetX: 10.5, propOffsetY: -10.2, moveX: 0.04, moveY: -1 },
      // Seed 1126 off-center cardinal push into fire_trap / barrel
      { seed: 1126, kind: 'fire_trap', radius: 9, propOffsetX: 0, propOffsetY: 12.7, moveX: 0, moveY: 1 },
      // Seed 1350 dead-center head-on push into toxic_barrel
      { seed: 1350, kind: 'toxic_barrel', radius: 8, propOffsetX: 0, propOffsetY: 12, moveX: 0, moveY: 1 },
      // Seed 1308 sewer_pipe off-center push
      { seed: 1308, kind: 'sewer_pipe', radius: 9, propOffsetX: -2, propOffsetY: 13, moveX: 0, moveY: 1 },
    ];

    for (const tc of cases) {
      const runOnce = () => {
        const state = createRunState({ mutant: 'fish', seed: tc.seed });
        state.enemies = [];
        state.props = [];
        state.projectiles = [];
        clearChamber(state, 5);
        const startX = state.player.x;
        const startY = state.player.y;
        const prop = addRoundProp(
          state,
          tc.kind,
          startX + tc.propOffsetX,
          startY + tc.propOffsetY,
          tc.radius,
        );

        let minDistToProp = Infinity;
        for (let t = 0; t < 28; t++) {
          stepSimulation(
            state,
            makeInput({
              moveX: tc.moveX,
              moveY: tc.moveY,
              aimWorldX: startX + tc.moveX * 40,
              aimWorldY: startY + tc.moveY * 40,
            }),
          );
          expect(isCircleOverlappingSolid(state.map, state.player.x, state.player.y, state.player.radius)).toBe(false);
          const d = Math.hypot(state.player.x - prop.x, state.player.y - prop.y);
          if (d < minDistToProp) minDistToProp = d;
        }

        const forwardProgress =
          (state.player.x - startX) * tc.moveX + (state.player.y - startY) * tc.moveY;
        return { forwardProgress, minDistToProp, hash: hashSimState(state) };
      };

      const a = runOnce();
      const b = runOnce();
      // Deterministic simulation preserved
      expect(a.hash).toBe(b.hash);
      // Player smoothly glided well past the prop (> 36px forward progress, never snagged)
      expect(a.forwardProgress).toBeGreaterThan(36);
      // Player never tunneled through the prop's solid circular core
      const expectedMinRadius = Math.max(4, tc.radius * 0.72) + 5 - 0.25;
      expect(a.minDistToProp).toBeGreaterThanOrEqual(expectedMinRadius);
    }

    // Verify barrels still act as solid bullet cover against enemy projectiles
    const coverState = createRunState({ mutant: 'fish', seed: 1784 });
    coverState.enemies = [];
    coverState.props = [];
    coverState.projectiles = [];
    clearChamber(coverState, 5);
    const barrel = addRoundProp(coverState, 'barrel', coverState.player.x + 24, coverState.player.y, 8);
    spawnEnemyProjectile(coverState, {
      x: coverState.player.x + 52,
      y: coverState.player.y,
      angle: Math.PI,
      speed: 6,
      damage: 3,
    });
    const hp0 = coverState.player.hp;
    for (let t = 0; t < 15; t++) {
      stepSimulation(coverState, makeInput({ aimWorldX: coverState.player.x + 40, aimWorldY: coverState.player.y }));
    }
    expect(coverState.player.hp).toBe(hp0);
    expect(barrel.hp).toBeLessThan(10);
  });

  it('P1 [seed 1966]: chooses open tangent side when a barrel sits adjacent to a solid wall without clipping into wall', () => {
    const state = createRunState({ mutant: 'fish', seed: 1966 });
    state.enemies = [];
    state.props = [];
    state.projectiles = [];
    clearChamber(state, 5);

    // Place a solid wall row directly south of the player, and a barrel slightly south-east so
    // the south tangent is blocked by the wall while the north side is wide open.
    const pt = worldToTile(state.player.x, state.player.y, TILE_SIZE);
    for (let dx = -3; dx <= 3; dx++) {
      setTile(state.map, pt.tx + dx, pt.ty + 1, TileType.Wall);
    }
    const startX = state.player.x;
    const startY = state.player.y;
    addRoundProp(state, 'barrel', startX + 12, startY + 2, 8);

    for (let t = 0; t < 24; t++) {
      stepSimulation(state, makeInput({ moveX: 1, moveY: 0, aimWorldX: startX + 60, aimWorldY: startY }));
      expect(isCircleOverlappingSolid(state.map, state.player.x, state.player.y, state.player.radius)).toBe(false);
    }
    // Player should have cleared the barrel cleanly to the east via the open north side
    expect(state.player.x - startX).toBeGreaterThan(28);
  });

  it('Audit Seal [round-prop wall clamp]: player moving along a flat wall never penetrates or passes through a wall-adjacent solid barrel, pinched pair, or Fish roll', () => {
    const propR = Math.max(4, 8 * 0.72); // 5.76
    const expectedMinDist = 5 + propR; // 10.76

    // 1. Static geometry & multi-tick flat-wall squeeze across impassable offsets (including oy = +7/+8 where
    //    the old post-clamp moveCircleWithSlide left the player at ~8.93px inside the 10.76px collision radius).
    for (const offsetFromWallPlayerY of [3, 5, 7, 8]) {
      const runWallSqueeze = () => {
        const state = createRunState({ mutant: 'fish', seed: 1966 + offsetFromWallPlayerY });
        state.enemies = [];
        state.props = [];
        state.projectiles = [];
        clearChamber(state, 5);

        const pt = worldToTile(state.player.x, state.player.y, TILE_SIZE);
        for (let dx = -4; dx <= 4; dx++) {
          setTile(state.map, pt.tx + dx, pt.ty + 1, TileType.Wall);
        }
        const wallTopY = (pt.ty + 1) * TILE_SIZE;
        const wallFlushY = wallTopY - state.player.radius; // 5px north of solid south wall
        const barrelX = state.player.x + 12;
        const barrelY = wallFlushY - offsetFromWallPlayerY;
        const barrel = addRoundProp(state, 'barrel', barrelX, barrelY, 8);

        // Place player flush against the south wall just outside the barrel's solid radius
        state.player.x = barrelX - Math.sqrt(expectedMinDist * expectedMinDist - offsetFromWallPlayerY * offsetFromWallPlayerY) - 0.8;
        state.player.y = wallFlushY;
        state.player.vx = 4;
        state.player.vy = 0;

        let minDistObserved = Infinity;
        for (let t = 0; t < 30; t++) {
          stepSimulation(
            state,
            makeInput({
              moveX: 1,
              moveY: 0,
              aimWorldX: barrelX + 60,
              aimWorldY: wallFlushY,
            }),
          );
          expect(isCircleOverlappingSolid(state.map, state.player.x, state.player.y, state.player.radius)).toBe(false);
          const d = Math.hypot(state.player.x - barrel.x, state.player.y - barrel.y);
          if (d < minDistObserved) minDistObserved = d;
          expect(d).toBeGreaterThanOrEqual(expectedMinDist - 1e-3);
          // Impassable south gap (< 10px between barrel and south wall): player must NEVER pass through/under the barrel!
          if (state.player.y > barrel.y) {
            expect(state.player.x).toBeLessThan(barrel.x);
          }
        }

        return { minDistObserved, x: state.player.x, y: state.player.y, hash: hashSimState(state) };
      };

      const a = runWallSqueeze();
      const b = runWallSqueeze();
      expect(a.hash).toBe(b.hash);
      expect(a.minDistObserved).toBeGreaterThanOrEqual(expectedMinDist - 1e-3);
    }

    // 2. High-speed Fish roll along a flat wall into a wall-adjacent barrel never tunnels or penetrates
    {
      const state = createRunState({ mutant: 'fish', seed: 2026 });
      state.enemies = [];
      state.props = [];
      state.projectiles = [];
      clearChamber(state, 5);
      const pt = worldToTile(state.player.x, state.player.y, TILE_SIZE);
      for (let dx = -4; dx <= 4; dx++) {
        setTile(state.map, pt.tx + dx, pt.ty + 1, TileType.Wall);
      }
      const wallFlushY = (pt.ty + 1) * TILE_SIZE - state.player.radius;
      const barrel = addRoundProp(state, 'barrel', state.player.x + 12, wallFlushY - 7, 8);
      state.player.x = barrel.x - 10;
      state.player.y = wallFlushY;

      for (let t = 0; t < 20; t++) {
        stepSimulation(
          state,
          makeInput({
            moveX: 1,
            moveY: 0,
            activePressed: t === 0,
            activeHeld: t === 0,
            aimWorldX: barrel.x + 60,
            aimWorldY: wallFlushY,
          }),
        );
        expect(isCircleOverlappingSolid(state.map, state.player.x, state.player.y, state.player.radius)).toBe(false);
        const d = Math.hypot(state.player.x - barrel.x, state.player.y - barrel.y);
        expect(d).toBeGreaterThanOrEqual(expectedMinDist - 1e-3);
        expect(state.player.x).toBeLessThan(barrel.x);
      }
    }

    // 3. Two adjacent round barrels with an impassable gap (< 10px) block movement cleanly without overlap bypass
    {
      const state = createRunState({ mutant: 'fish', seed: 2027 });
      state.enemies = [];
      state.props = [];
      state.projectiles = [];
      clearChamber(state, 5);
      const startX = state.player.x;
      const startY = state.player.y;
      // Centers 18px apart with propR=5.76 -> surface gap = 6.48px < 10px player diameter
      const topBarrel = addRoundProp(state, 'barrel', startX + 16, startY - 9, 8);
      const botBarrel = addRoundProp(state, 'barrel', startX + 16, startY + 9, 8);

      for (let t = 0; t < 30; t++) {
        stepSimulation(state, makeInput({ moveX: 1, moveY: 0, aimWorldX: startX + 60, aimWorldY: startY }));
        expect(isCircleOverlappingSolid(state.map, state.player.x, state.player.y, state.player.radius)).toBe(false);
        expect(Math.hypot(state.player.x - topBarrel.x, state.player.y - topBarrel.y)).toBeGreaterThanOrEqual(
          expectedMinDist - 1e-3,
        );
        expect(Math.hypot(state.player.x - botBarrel.x, state.player.y - botBarrel.y)).toBeGreaterThanOrEqual(
          expectedMinDist - 1e-3,
        );
        expect(state.player.x).toBeLessThan(topBarrel.x);
      }
    }

    // 4. 1-tile-wide corridor completely blocked by a centered barrel: player stops cleanly without clipping walls or passing through
    {
      const state = createRunState({ mutant: 'fish', seed: 2028 });
      state.enemies = [];
      state.props = [];
      state.projectiles = [];
      clearChamber(state, 5);
      const pt = worldToTile(state.player.x, state.player.y, TILE_SIZE);
      for (let dx = -4; dx <= 4; dx++) {
        setTile(state.map, pt.tx + dx, pt.ty - 1, TileType.Wall);
        setTile(state.map, pt.tx + dx, pt.ty + 1, TileType.Wall);
      }
      const barrel = addRoundProp(state, 'barrel', state.player.x + 14, state.player.y, 8);
      for (let t = 0; t < 30; t++) {
        stepSimulation(state, makeInput({ moveX: 1, moveY: 0, aimWorldX: barrel.x + 60, aimWorldY: barrel.y }));
        expect(isCircleOverlappingSolid(state.map, state.player.x, state.player.y, state.player.radius)).toBe(false);
        expect(Math.hypot(state.player.x - barrel.x, state.player.y - barrel.y)).toBeGreaterThanOrEqual(
          expectedMinDist - 1e-3,
        );
        expect(state.player.x).toBeLessThan(barrel.x);
      }
    }

    // 5. Head-on barrel flush beside a south wall with open floor to the north still smoothly clears via open north side
    {
      const state = createRunState({ mutant: 'fish', seed: 2029 });
      state.enemies = [];
      state.props = [];
      state.projectiles = [];
      clearChamber(state, 5);
      const pt = worldToTile(state.player.x, state.player.y, TILE_SIZE);
      for (let dx = -4; dx <= 4; dx++) {
        setTile(state.map, pt.tx + dx, pt.ty + 1, TileType.Wall);
      }
      const wallFlushY = (pt.ty + 1) * TILE_SIZE - state.player.radius;
      const startX = state.player.x;
      state.player.y = wallFlushY;
      const barrel = addRoundProp(state, 'barrel', startX + 13, wallFlushY, 8);
      for (let t = 0; t < 28; t++) {
        stepSimulation(state, makeInput({ moveX: 1, moveY: 0, aimWorldX: startX + 60, aimWorldY: wallFlushY }));
        expect(isCircleOverlappingSolid(state.map, state.player.x, state.player.y, state.player.radius)).toBe(false);
        expect(Math.hypot(state.player.x - barrel.x, state.player.y - barrel.y)).toBeGreaterThanOrEqual(
          expectedMinDist - 1e-3,
        );
      }
      expect(state.player.x - startX).toBeGreaterThan(28);
    }
  });

  it('P1 [seed 1077 class]: clears mid-burst weapon state across portal/area transitions so Grenade Rifle never auto-fires in arrival spawn alcove', () => {
    const state = createRunState({ mutant: 'rogue', seed: 1077 });
    givePlayerWeapon(state, 'grenade_rifle', 0);
    state.player.activeSlot = 0;
    state.player.ammo.explosive = 20;

    // Trigger burst fire on current area (sets burstRemaining > 0, burstTimer > 0, kickOffset > 0)
    stepSimulation(
      state,
      makeInput({
        aimWorldX: state.player.x + 60,
        aimWorldY: state.player.y,
        fireHeld: true,
        firePressed: true,
      }),
    );
    const activeSlotBefore = state.player.weapons[0]!;
    expect(activeSlotBefore.burstRemaining).toBeGreaterThan(0);

    // Transition immediately into 3-1 mid-burst
    warpToArea(state, '3-1', 0);
    const activeSlotAfter = state.player.weapons[0]!;
    expect(activeSlotAfter.burstRemaining).toBe(0);
    expect(activeSlotAfter.burstTimer).toBe(0);
    expect(activeSlotAfter.kickOffset).toBe(0);

    // Step 15 completely idle ticks on arrival: ZERO unsolicited grenades fired & ZERO self-damage!
    const hp0 = state.player.hp;
    const ammo0 = state.player.ammo.explosive;
    for (let t = 0; t < 15; t++) {
      stepSimulation(state, makeInput());
    }
    expect(state.projectiles.filter((p) => p.team === 'player')).toHaveLength(0);
    expect(state.player.ammo.explosive).toBe(ammo0);
    expect(state.player.hp).toBe(hp0);
  });

  it('Layer 3 Visual [mobile-touch]: shifts HUD run timer left of the bottom-right USE button in touch mode with zero overlap on 4:3 and 16:9', () => {
    const timerW = 46; // "00:00.00" right-aligned fntM1 width + 1px outline cushion
    const timerH = 8;

    for (const width of [LOGICAL_WIDTH_4_3, LOGICAL_WIDTH_16_9]) {
      // KBM / Gamepad stay unchanged at far right corner
      expect(computeHudTimerPosition(width, LOGICAL_HEIGHT, 'kbm')).toEqual({
        x: width - 4,
        y: LOGICAL_HEIGHT - 10,
      });
      expect(computeHudTimerPosition(width, LOGICAL_HEIGHT, 'gamepad')).toEqual({
        x: width - 4,
        y: LOGICAL_HEIGHT - 10,
      });

      // Touch mode shifts timer cleanly left of USE button with zero overlap against all 4 triggers & sticks
      const touchPos = computeHudTimerPosition(width, LOGICAL_HEIGHT, 'touch');
      const timerBox = {
        x0: touchPos.x - timerW,
        y0: touchPos.y,
        x1: touchPos.x,
        y1: touchPos.y + timerH,
      };
      expect(timerBox.x0).toBeGreaterThanOrEqual(4);

      const triggers = computeTouchTriggerRects(width, LOGICAL_HEIGHT);
      for (const trig of triggers) {
        const overlapsX = timerBox.x0 < trig.x + trig.w && timerBox.x1 > trig.x;
        const overlapsY = timerBox.y0 < trig.y + trig.h && timerBox.y1 > trig.y;
        expect(overlapsX && overlapsY).toBe(false);
      }

      const homes = computeTouchStickHomes(width, LOGICAL_HEIGHT);
      for (const stick of [homes.move, homes.aim]) {
        // Timer lies strictly below resting thumbstick circles
        expect(timerBox.y0).toBeGreaterThan(stick.y + stick.radius);
      }
    }
  });

  it('Layer 3 Visual [pause-screen & viewport clamp]: clamps world overlays inside top/bottom bounds and suppresses [E] prompts behind Pause overlays', () => {
    // 1. Vertical viewport clamping keeps labels inside [viewTop + topInset, viewTop + viewH - bottomInset]
    expect(clampWorldOverlayY(10, 100, 240, 48, 14)).toBe(148);
    expect(clampWorldOverlayY(380, 100, 240, 48, 14)).toBe(326);
    expect(clampWorldOverlayY(220, 100, 240, 48, 14)).toBe(220);

    // 2. renderWorld(..., suppressWorldOverlays=true) suppresses [E] weapon pickup pills behind Pause/GameOver
    const bundle = createFallbackBundle();
    const renderer = new GameRenderer(bundle);
    const state = createRunState({ mutant: 'steroids', seed: 4242 });
    state.pickups.push({
      id: allocEntityId(state),
      kind: 'weapon',
      x: state.player.x + 8,
      y: state.player.y + 4,
      vx: 0,
      vy: 0,
      value: 0,
      weaponId: 'machinegun',
      lifeTicks: 600,
      animFrame: 0,
    });

    const settings = {
      widescreen: true,
      targetFps: DEFAULT_TARGET_FPS,
      classic30Fps: false,
      screenShakeScale: 0,
      crosshairStyle: 0,
      showFps: false,
      pixelSnap: true,
    };

    const makeSpyCtx = () => {
      const fills: string[] = [];
      const noop = () => {};
      const ctx = {
        canvas: { width: LOGICAL_WIDTH_16_9, height: LOGICAL_HEIGHT },
        imageSmoothingEnabled: false,
        fillStyle: '#000',
        strokeStyle: '#000',
        globalAlpha: 1,
        globalCompositeOperation: 'source-over',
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
        fillRect() {
          fills.push(String(ctx.fillStyle));
        },
        strokeRect: noop,
        clearRect: noop,
        clip: noop,
        setLineDash: noop,
        drawImage: noop,
        fillText: noop,
        measureText: (t: string) => ({ width: t.length * 6 }),
        createLinearGradient: () => ({ addColorStop: noop }),
        createRadialGradient: () => ({ addColorStop: noop }),
      };
      return { ctx: ctx as unknown as CanvasRenderingContext2D, fills };
    };

    // Playing frame draws the weapon prompt pill backdrop rgba(10, 8, 16, 0.88)
    const playSpy = makeSpyCtx();
    renderer.renderWorld(playSpy.ctx, state, settings, 1, undefined, 'kbm', 'generic', false);
    expect(playSpy.fills).toContain('rgba(10, 8, 16, 0.88)');

    // Pause/overlay background frame suppresses transient world prompts completely
    const pauseSpy = makeSpyCtx();
    renderer.renderWorld(pauseSpy.ctx, state, settings, 1, undefined, 'kbm', 'generic', true);
    expect(pauseSpy.fills).not.toContain('rgba(10, 8, 16, 0.88)');
  });
});
