import { describe, expect, it } from 'vitest';
import { InputManager } from '@/input';
import type { GamepadLike } from '@/input/gamepad';
import { CameraController } from '@/render/camera';
import { stepSimulation } from '@/sim/ai';
import { applyDamageToEnemy } from '@/sim/combat';
import { SeededRng } from '@/sim/core';
import { createEnemyEntity, createRunState, getAreaRuntime } from '@/sim/entities';
import { TileType, type InputFrame } from '@/contracts';

function makeIdleInput(aimX: number, aimY: number): InputFrame {
  return {
    moveX: 0,
    moveY: 0,
    aimWorldX: aimX,
    aimWorldY: aimY,
    fireHeld: false,
    firePressed: false,
    activeHeld: false,
    activePressed: false,
    swapPressed: false,
    pickupPressed: false,
    pausePressed: false,
  };
}

function makePad(axes: number[], pressed: Record<number, boolean> = {}): GamepadLike {
  return {
    index: 0,
    id: 'Generic USB Joystick (Vendor: 1234 Product: 5678)',
    connected: true,
    mapping: 'standard',
    axes,
    buttons: Array.from({ length: 12 }, (_, i) => ({
      pressed: Boolean(pressed[i]),
      value: pressed[i] ? 1 : 0,
    })),
  };
}

describe('Step 1 regressions — F9 overlay pointer recovery & split-maggot corpse grace', () => {
  it('keeps KBM pointer tracking live after syncPointerAfterOverlayClose even with steady gamepad axis drift', () => {
    let pads: GamepadLike[] = [makePad([0.28, 0, 0, 0])];
    const input = new InputManager(undefined, { getGamepads: () => pads });
    const cam = new CameraController();
    cam.setViewport(320, 240);
    cam.snapTo(160, 120);

    // Simulate switching back from overlay close while a joystick holds a steady resting offset
    input.syncPointerAfterOverlayClose(true);
    expect(input.getInputMode()).toBe('kbm');

    input.simulateMouseMoveLogical(64, 60);
    const frame1 = input.consumeSimInput(cam, 160, 120);
    expect(input.getInputMode()).toBe('kbm');
    expect(frame1.aimWorldX).toBeCloseTo(64, 3);
    expect(frame1.aimWorldY).toBeCloseTo(60, 3);
    expect(frame1.moveX).toBe(0);

    // Subsequent mouse movement continues tracking without snapping to gamepad aim offset
    input.simulateMouseMoveLogical(256, 184);
    const aim2 = input.updatePresentationAim(cam, 160, 120);
    expect(input.getInputMode()).toBe('kbm');
    expect(aim2.x).toBeCloseTo(256, 3);
    expect(aim2.y).toBeCloseTo(184, 3);

    // An explicit fresh gamepad button press still cleanly switches back to gamepad mode
    pads = [makePad([0.28, 0, 0, 0], { 0: true })];
    input.consumeSimInput(cam, 160, 120);
    expect(input.getInputMode()).toBe('gamepad');
  });

  it('protects freshly split big_maggot children from their parent flying corpse for 5 ticks', () => {
    const state = createRunState({ mutant: 'fish', seed: 4413 });
    state.player.godMode = true;
    const cx = Math.floor(state.player.x / state.map.tileSize);
    const cy = Math.floor(state.player.y / state.map.tileSize);
    for (let dy = -6; dy <= 6; dy++) {
      for (let dx = -6; dx <= 6; dx++) {
        const tx = cx + dx;
        const ty = cy + dy;
        if (tx > 1 && ty > 1 && tx < state.map.width - 2 && ty < state.map.height - 2) {
          state.map.tiles[ty * state.map.width + tx] = TileType.Floor;
        }
      }
    }
    getAreaRuntime(state).trackedSpecials.clear();
    state.enemies = [];
    state.corpses = [];
    const rng = SeededRng.fromState(state.rngState);
    const bigMag = createEnemyEntity(state, 'big_maggot', state.player.x + 64, state.player.y, rng);
    // Kill with strong knockback so the parent's corpse flies straight through split children
    applyDamageToEnemy(state, bigMag, 999, 10, 0, rng);
    state.rngState = rng.getState();

    let peakMaggots = 0;
    for (let t = 0; t < 5; t++) {
      stepSimulation(state, makeIdleInput(state.player.x + 40, state.player.y));
      peakMaggots = Math.max(peakMaggots, state.enemies.filter((e) => e.defId === 'maggot' && e.hp > 0).length);
    }
    expect(peakMaggots).toBe(6);
  });
});
