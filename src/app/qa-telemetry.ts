import {
  LOGICAL_HEIGHT,
  PORTAL_PULL_TICKS,
  type AmmoType,
  type KrunkedQaBoss,
  type KrunkedQaButton,
  type KrunkedQaChest,
  type KrunkedQaClearance,
  type KrunkedQaEnemy,
  type KrunkedQaHazard,
  type KrunkedQaObjective,
  type KrunkedQaPickup,
  type KrunkedQaPortal,
  type KrunkedQaPortalPhase,
  type KrunkedQaProjectile,
  type KrunkedQaState,
  type KrunkedQaTelemetry,
  type MusicMode,
  type PlaytestTelemetry,
  type PropKind,
  type RunStats,
  type SimState,
} from '@/contracts';
import { isWorldSolid } from '@/sim/core';
import type { HitRegion } from '@/ui/menus';

const CHEST_PROP_KINDS = new Set<PropKind>([
  'weapon_chest',
  'big_weapon_chest',
  'ammo_chest',
  'rad_canister',
  'idpd_canister',
  'giant_weapon_chest',
  'giant_ammo_chest',
  'pizza_chest',
  'proto_chest',
  'health_chest',
  'rad_maggot_canister',
]);

const HAZARD_PROP_KINDS = new Set<PropKind>([
  'car',
  'barrel',
  'toxic_barrel',
  'gold_barrel',
  'fire_trap',
  'water_mine',
  'snare_trap',
]);

const OBJECTIVE_PROP_KINDS = new Set<PropKind>([
  'throne_generator',
  'proto_statue',
  'venuz_car_exit',
  'captain_desk',
  'vault_statue',
]);

const EMPTY_AMMO: Readonly<Record<AmmoType, number>> = Object.freeze({
  melee: 0,
  bullet: 0,
  shell: 0,
  bolt: 0,
  explosive: 0,
  energy: 0,
});

const EMPTY_STATS: Readonly<RunStats> = Object.freeze({
  kills: 0,
  shotsFired: 0,
  damageDealt: 0,
  damageTaken: 0,
  radsCollected: 0,
  bossesDefeated: Object.freeze([]) as unknown as RunStats['bossesDefeated'],
  areasCleared: 0,
  timeTicks: 0,
});

const ZERO_CLEARANCE: Readonly<KrunkedQaClearance> = Object.freeze({
  n: 0,
  ne: 0,
  e: 0,
  se: 0,
  s: 0,
  sw: 0,
  w: 0,
  nw: 0,
});

const DIAG = Math.SQRT1_2;
const CLEARANCE_STEP_PX = 8;
const CLEARANCE_MAX_PX = 80;

function probeClearanceRay(state: SimState, dx: number, dy: number): number {
  const px = state.player.x;
  const py = state.player.y;
  let clearDist = 0;
  for (let d = CLEARANCE_STEP_PX; d <= CLEARANCE_MAX_PX; d += CLEARANCE_STEP_PX) {
    if (isWorldSolid(state.map, px + dx * d, py + dy * d)) {
      return clearDist;
    }
    clearDist = d;
  }
  return clearDist;
}

function computePlayerClearance(state: SimState | null): Readonly<KrunkedQaClearance> {
  if (!state) return ZERO_CLEARANCE;
  return Object.freeze({
    n: probeClearanceRay(state, 0, -1),
    ne: probeClearanceRay(state, DIAG, -DIAG),
    e: probeClearanceRay(state, 1, 0),
    se: probeClearanceRay(state, DIAG, DIAG),
    s: probeClearanceRay(state, 0, 1),
    sw: probeClearanceRay(state, -DIAG, DIAG),
    w: probeClearanceRay(state, -1, 0),
    nw: probeClearanceRay(state, -DIAG, -DIAG),
  });
}

function resolvePortalPhase(state: SimState | null): KrunkedQaPortalPhase {
  if (!state || !state.portal.active) return 'closed';
  if (state.phase === 'portal_transition' || state.portal.entered) {
    return state.portal.enterTicks < PORTAL_PULL_TICKS && state.portalTransitionTicks > 0
      ? 'pulling'
      : 'warping';
  }
  return 'open';
}

export interface QaStateSnapshotInput {
  readonly telemetry: PlaytestTelemetry;
  readonly simState: SimState | null;
  readonly lastRunSeed: number;
  readonly musicMode: MusicMode;
  readonly widescreen: boolean;
  readonly camera: {
    readonly x: number;
    readonly y: number;
    readonly viewLeft: number;
    readonly viewTop: number;
    readonly logicalWidth: number;
    readonly logicalHeight: number;
  };
  readonly hitRegions: readonly HitRegion[];
}

/**
 * Builds a strictly read-only, deeply frozen gameplay & UI snapshot for automated QA bots.
 * Contains zero mutation or cheat hooks.
 */
export function buildKrunkedQaState(input: QaStateSnapshotInput): Readonly<KrunkedQaState> {
  const { telemetry: t, simState: st } = input;

  const enemies: Readonly<KrunkedQaEnemy>[] = [];
  if (st) {
    for (const e of st.enemies) {
      if (e.hp <= 0) continue;
      enemies.push(
        Object.freeze({
          id: e.id,
          defId: e.defId,
          bossId: e.bossId ?? null,
          x: e.x,
          y: e.y,
          vx: e.vx,
          vy: e.vy,
          hp: e.hp,
          maxHp: e.maxHp,
          radius: e.radius,
          aiState: e.aiState,
          isBoss: Boolean(e.isBoss),
          friendly: Boolean(e.friendly),
          elevated: Boolean(e.elevated),
          invulnerable: Boolean(e.invulnerable),
        }),
      );
    }
  }

  const projectiles: Readonly<KrunkedQaProjectile>[] = [];
  if (st) {
    for (const pr of st.projectiles) {
      projectiles.push(
        Object.freeze({
          id: pr.id,
          kind: pr.kind,
          team: pr.team,
          x: pr.x,
          y: pr.y,
          vx: pr.vx,
          vy: pr.vy,
          radius: pr.radius,
          damage: pr.damage,
          canHitPlayer: pr.team === 'enemy' || Boolean(pr.canHitPlayer),
        }),
      );
    }
  }

  const pickups: Readonly<KrunkedQaPickup>[] = [];
  if (st) {
    for (const pk of st.pickups) {
      pickups.push(
        Object.freeze({
          id: pk.id,
          kind: pk.kind,
          x: pk.x,
          y: pk.y,
          value: pk.value,
          weaponId: pk.weaponId ?? null,
          ammoType: pk.ammoType ?? null,
          cursed: Boolean(pk.cursed),
          golden: Boolean(pk.golden),
          pickupGraceTicks: pk.pickupGraceTicks ?? 0,
        }),
      );
    }
  }

  const chests: Readonly<KrunkedQaChest>[] = [];
  const hazards: Readonly<KrunkedQaHazard>[] = [];
  const objectives: Readonly<KrunkedQaObjective>[] = [];

  if (st) {
    if (st.portal.active) {
      objectives.push(
        Object.freeze({
          id: `portal:${st.portal.targetArea}`,
          kind: 'portal',
          x: st.portal.x,
          y: st.portal.y,
          radius: st.portal.radius,
          active: true,
        }),
      );
    }

    for (const prop of st.props) {
      if (CHEST_PROP_KINDS.has(prop.kind)) {
        chests.push(
          Object.freeze({
            id: prop.id,
            kind: prop.kind,
            x: prop.x,
            y: prop.y,
            radius: prop.radius,
            opened: prop.opened,
            mimic: Boolean(prop.mimic),
            cursed: Boolean(prop.cursed),
          }),
        );
        if (!prop.opened) {
          objectives.push(
            Object.freeze({
              id: `prop:${prop.id}`,
              kind: prop.kind,
              x: prop.x,
              y: prop.y,
              radius: prop.radius,
              active: true,
            }),
          );
        }
      }
      if (HAZARD_PROP_KINDS.has(prop.kind) && prop.hp > 0) {
        hazards.push(
          Object.freeze({
            id: prop.id,
            kind: prop.kind,
            x: prop.x,
            y: prop.y,
            radius: prop.radius,
            hp: prop.hp,
          }),
        );
      }
      if (OBJECTIVE_PROP_KINDS.has(prop.kind) && !prop.opened && prop.hp > 0) {
        objectives.push(
          Object.freeze({
            id: `prop:${prop.id}`,
            kind: prop.kind,
            x: prop.x,
            y: prop.y,
            radius: prop.radius,
            active: true,
          }),
        );
      }
    }
  }

  let bossSnapshot: Readonly<KrunkedQaBoss> | null = null;
  if (st?.boss) {
    const bossEnt = st.enemies.find((e) => e.id === st.boss?.entityId) ?? null;
    bossSnapshot = Object.freeze({
      id: st.boss.bossId,
      name: st.boss.name,
      hp: bossEnt ? bossEnt.hp : st.boss.hp,
      maxHp: st.boss.maxHp,
      aiState: bossEnt?.aiState ?? null,
      introTicks: st.boss.introTicks,
      defeated: st.boss.defeated,
      x: bossEnt ? bossEnt.x : null,
      y: bossEnt ? bossEnt.y : null,
    });
  }

  const portal: Readonly<KrunkedQaPortal> = Object.freeze({
    active: st?.portal.active ?? false,
    x: st?.portal.x ?? 0,
    y: st?.portal.y ?? 0,
    phase: resolvePortalPhase(st),
    targetArea: st?.portal.targetArea ?? t.areaCode,
    entered: st?.portal.entered ?? false,
    enterTicks: st?.portal.enterTicks ?? 0,
    transitionTicks: st?.portalTransitionTicks ?? 0,
  });

  const interactiveButtons: Readonly<KrunkedQaButton>[] =
    t.screen === 'playing'
      ? []
      : input.hitRegions.map((r) =>
          Object.freeze({
            id: r.id,
            x: r.x,
            y: r.y,
            w: r.w,
            h: r.h,
            centerX: r.x + r.w * 0.5,
            centerY: r.y + r.h * 0.5,
            ...(r.trackX !== undefined ? { trackX: r.trackX } : {}),
            ...(r.trackW !== undefined ? { trackW: r.trackW } : {}),
          }),
        );

  const aimAngle = st?.player.aimAngle ?? 0;
  const player = Object.freeze({
    x: st?.player.x ?? t.playerX,
    y: st?.player.y ?? t.playerY,
    vx: st?.player.vx ?? 0,
    vy: st?.player.vy ?? 0,
    hp: st?.player.hp ?? t.hp,
    maxHp: st?.player.maxHp ?? t.maxHp,
    aim: aimAngle,
    aimAngle,
    level: st?.player.level ?? t.level,
    rads: st?.player.rads ?? t.rads,
    radsToNextLevel: st?.player.radsToNextLevel ?? 60,
    mutant: st?.player.mutant ?? t.mutant,
    skin: st?.player.skin ?? 'a',
    alive: st?.player.alive ?? false,
    activeSlot: st?.player.activeSlot ?? t.activeSlot,
    weapons: Object.freeze([
      st?.player.weapons[0]?.weaponId ?? t.weapons[0],
      st?.player.weapons[1]?.weaponId ?? t.weapons[1],
    ] as const),
    ammo: st ? Object.freeze({ ...st.player.ammo }) : EMPTY_AMMO,
    ammoMax: st ? Object.freeze({ ...st.player.ammoMax }) : EMPTY_AMMO,
    activeReady: st ? st.player.activeCooldown <= 0 && st.player.alive : false,
    activeCooldown: st?.player.activeCooldown ?? 0,
    mutations: Object.freeze(st ? [...st.player.mutations] : []),
    ultra: st?.player.ultra ?? null,
    clearance: computePlayerClearance(st),
  });

  const stats: Readonly<RunStats> = st
    ? Object.freeze({
        kills: st.stats.kills,
        shotsFired: st.stats.shotsFired,
        damageDealt: st.stats.damageDealt,
        damageTaken: st.stats.damageTaken,
        radsCollected: st.stats.radsCollected,
        bossesDefeated: Object.freeze([
          ...st.stats.bossesDefeated,
        ]) as unknown as RunStats['bossesDefeated'],
        areasCleared: st.stats.areasCleared,
        timeTicks: st.stats.timeTicks,
      })
    : EMPTY_STATS;

  return Object.freeze({
    mode: t.assetMode,
    assetMode: t.assetMode,
    screen: t.screen,
    phase: t.phase,
    area: t.areaCode,
    biome: t.biome,
    loop: t.loop,
    seed: t.seed ?? input.lastRunSeed,
    tick: t.tick,
    godMode: Boolean(t.godMode),
    renderFps: t.fps,
    targetFps: t.targetFps,
    simHz: t.simHz,
    inputMode: t.inputMode ?? 'kbm',
    musicMode: input.musicMode,
    widescreen: input.widescreen,
    playtestDrawerOpen: Boolean(t.playtestDrawerOpen),
    touchOverlayVisible: Boolean(t.touchOverlayVisible),
    consoleErrors: Object.freeze([...t.consoleErrors]),
    stats,
    camera: Object.freeze({
      x: input.camera.x,
      y: input.camera.y,
      viewLeft: input.camera.viewLeft,
      viewTop: input.camera.viewTop,
      logicalWidth: input.camera.logicalWidth || t.canvasWidth,
      logicalHeight: input.camera.logicalHeight || LOGICAL_HEIGHT,
    }),
    player,
    enemies: Object.freeze(enemies),
    projectiles: Object.freeze(projectiles),
    hazards: Object.freeze(hazards),
    pickups: Object.freeze(pickups),
    chests: Object.freeze(chests),
    objectives: Object.freeze(objectives),
    portal,
    boss: bossSnapshot,
    pendingMutations: Object.freeze(st ? [...st.pendingMutations] : []),
    pendingUltras: Object.freeze(st ? [...st.pendingUltras] : []),
    interactiveButtons: Object.freeze(interactiveButtons),
  });
}

/**
 * Creates the frozen, strictly read-only `window.__KRUNKED_QA__` surface.
 * Exposes `getState()` plus legacy top-level read-only getters, with zero mutation/cheat methods.
 */
export function createReadOnlyQaBridge(
  readInput: () => QaStateSnapshotInput,
): Readonly<KrunkedQaTelemetry> {
  const getState = (): Readonly<KrunkedQaState> => buildKrunkedQaState(readInput());
  const bridge = {} as KrunkedQaTelemetry;
  Object.defineProperties(bridge, {
    getState: {
      value: getState,
      enumerable: true,
      writable: false,
      configurable: false,
    },
    screen: {
      get: () => readInput().telemetry.screen,
      enumerable: true,
      configurable: false,
    },
    area: {
      get: () => readInput().telemetry.areaCode,
      enumerable: true,
      configurable: false,
    },
    seed: {
      get: () => {
        const inp = readInput();
        return inp.telemetry.seed ?? inp.lastRunSeed;
      },
      enumerable: true,
      configurable: false,
    },
    hp: {
      get: () => readInput().telemetry.hp,
      enumerable: true,
      configurable: false,
    },
    maxHp: {
      get: () => readInput().telemetry.maxHp,
      enumerable: true,
      configurable: false,
    },
    x: {
      get: () => readInput().telemetry.playerX,
      enumerable: true,
      configurable: false,
    },
    y: {
      get: () => readInput().telemetry.playerY,
      enumerable: true,
      configurable: false,
    },
    enemiesAlive: {
      get: () => readInput().telemetry.enemiesAlive,
      enumerable: true,
      configurable: false,
    },
    renderFps: {
      get: () => readInput().telemetry.fps,
      enumerable: true,
      configurable: false,
    },
    targetFps: {
      get: () => readInput().telemetry.targetFps,
      enumerable: true,
      configurable: false,
    },
    inputMode: {
      get: () => readInput().telemetry.inputMode ?? 'kbm',
      enumerable: true,
      configurable: false,
    },
    consoleErrors: {
      get: () => Object.freeze([...readInput().telemetry.consoleErrors]),
      enumerable: true,
      configurable: false,
    },
  });
  return Object.freeze(bridge);
}
