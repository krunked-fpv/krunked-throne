/**
 * Clean-Room Audio Engine for Nuclear Throne.
 * Engineered for 1-to-1 Vlambeer audio feel:
 * - Vlambeer crunch: pitch randomization (default Â±8%), per-sound polyphony cap (4),
 *   global cap (24), per-sound micro-cooldown (35ms).
 * - Distance attenuation & stereo panning (-1..1) with ~360 px falloff.
 * - Dynamic music & ambience playback with smooth crossfades, pause ducking (0.35x),
 *   100% original procedural synth music/ambience in fallback mode, and live hot-swapping
 *   between Built-In Synth and Local Steam Audio (including Blob Object URLs).
 * - Seamless dual-mode execution: Web Audio API in browser, safe zero-dependency tracker in Node.
 */

import {
  DEFAULT_AMBIENCE_VOLUME,
  DEFAULT_MUSIC_MODE,
  DEFAULT_MUSIC_VOLUME,
  DEFAULT_SFX_VOLUME,
  type AmmoType,
  type AssetManifest,
  type AudioSettings,
  type MusicMode,
  type SimEvent,
} from '@/contracts';
import { playSynthSound } from './synth-fallback';
import { SFX_RATE_JITTER_MAX } from './synth-sfx';
import { SynthMusicSequencer, resolveSynthMusicTheme } from './synth-music';
import {
  MusicRouteContext,
  resolveCandidateKey,
  resolveMusicRoute,
  PAUSE_DUCKING_FACTOR,
} from './music-router';

type ExtendedAudioSimEvent =
  | SimEvent
  | { type: 'enemy_alert'; entityId: number; x: number; y: number; defId: string }
  | { type: 'hit_confirm'; x: number; y: number; damage: number; killed: boolean; crit?: boolean; melee?: boolean }
  | { type: 'corpse_impact'; x: number; y: number; speed: number; targetId?: number; killed?: boolean }
  | { type: 'melee_deflect'; x: number; y: number; angle: number }
  | { type: 'ammo_empty'; x: number; y: number; ammoType: AmmoType };

export type BuiltinMusicSlotId =
  | 'campfire'
  | 'desert'
  | 'sewers'
  | 'scrapyard'
  | 'caves'
  | 'frozen'
  | 'labs'
  | 'palace'
  | 'boss1'
  | 'boss2'
  | 'boss3'
  | 'boss4'
  | 'boss4b'
  | 'boss5'
  | 'boss_dead'
  | 'game_over';

/**
 * Resolves a canonical music track key (e.g. 'mus/1', 'mus/Boss4B', 'musThemeA')
 * to its logical clean-room `public/music/manifest.json` slot.
 */
export function resolveBuiltinMusicSlot(trackKey: string): BuiltinMusicSlotId {
  const norm = trackKey
    .toLowerCase()
    .replace(/^mus[/_-]?/, '')
    .replace(/\.ogg$/, '')
    .trim();
  if (norm.startsWith('boss4b')) return 'boss4b';
  return resolveSynthMusicTheme(trackKey);
}

function manifestHasRealMusic(manifest?: AssetManifest): boolean {
  if (!manifest?.music) return false;
  for (const val of Object.values(manifest.music)) {
    if (typeof val === 'string' && val.trim().length > 0) {
      return true;
    }
  }
  return false;
}

export const DEFAULT_AUDIO_SETTINGS: AudioSettings = {
  masterVolume: 0.8,
  sfxVolume: DEFAULT_SFX_VOLUME,
  musicVolume: DEFAULT_MUSIC_VOLUME,
  ambienceVolume: DEFAULT_AMBIENCE_VOLUME,
  muted: false,
  musicMode: DEFAULT_MUSIC_MODE,
};

/**
 * Bus headroom. SFX sit on top, music is trimmed so a full firefight plus a boss anthem reaches the
 * master compressor a few dB below full scale; the post-fader safety curve catches what is left.
 */
export const SFX_BUS_TRIM = 0.92;
export const MUSIC_BUS_TRIM = 0.95;
export const MASTER_CEILING = 0.98;

/**
 * Transparent below 0.75, rounding smoothly to `MASTER_CEILING`. Input is pre-scaled 0.5x so the
 * curve covers +/-2.0 and the final output can never hit the DAC's hard digital clip.
 */
export function buildMasterSafetyCurve(samples = 2049): Float32Array<ArrayBuffer> {
  const curve = new Float32Array(new ArrayBuffer(samples * 4));
  const knee = 0.75;
  const span = MASTER_CEILING - knee;
  for (let i = 0; i < samples; i++) {
    const u = ((i * 2) / (samples - 1) - 1) * 2;
    const a = Math.abs(u);
    curve[i] = a <= knee ? u : Math.sign(u) * (knee + span * Math.tanh((a - knee) / span));
  }
  return curve;
}

export const MAX_SOUND_VOICES = 4;
export const MAX_GLOBAL_VOICES = 24;
export const DEFAULT_COOLDOWN_MS = 22; // < 1 sim tick (33.3ms) so 1-tick rapid fire never drops every 2nd shot
export const RAD_COOLDOWN_MS = 15; // smooth ascending rad-vacuum pitch streaks
export const DEFAULT_FALLOFF_PX = 360;
export const DEFAULT_PITCH_JITTER = 0.08; // Â±8%
export const RAD_STREAK_WINDOW_MS = 460;
export const RAD_STREAK_MAX = 14;
export const RAD_STREAK_STEP = 0.045;

/**
 * Canonical Steam SOND aliases used when a semantic or clean-room sound key
 * is absent from a loaded Steam manifest, ensuring real Steam WAV/OGG playback
 * instead of silently dropping or falling back to synth.
 */
const STEAM_SOUND_ALIASES: Record<string, readonly string[]> = {
  sndPortal: ['sndPortalOpen', 'sndPortalAppear'],
  sndPortalEnter: ['sndPortalClose', 'sndPortalOpen'],
  sndBossIntro: ['sndBossIntroIn', 'sndBigBanditIntro'],
  sndHealthPickup: ['sndHPPickup', 'sndHPPickupBig'],
  sndPickupHP: ['sndHPPickup', 'sndHPPickupBig'],
  sndPickupRad: ['sndRadPickup'],
  sndPickupAmmo: ['sndAmmoPickup'],
  sndPickupWeapon: ['sndWeaponPickup'],
  sndMeleeDeflect: ['sndMeleeFlip'],
  sndCorpseImpact: ['sndImpWristHit', 'sndHitFlesh'],
  sndEnemyHit: ['sndHitFlesh', 'sndBanditHit'],
  sndEnemyHurt: ['sndHitFlesh', 'sndBanditHit'],
  sndHitConfirm: ['sndHitFlesh'],
  sndLowHpHeartbeat: ['sndGunGodLowHP'],
};

export interface SpatialResult {
  volume: number; // 0..1
  pan: number; // -1..1
}

/**
 * Calculates distance attenuation and stereo panning relative to a listener.
 * Sounds at or beyond falloffDistance return volume 0.
 * Pan ranges from -1 (hard left) to +1 (hard right).
 */
export function calculateSpatial(
  soundX: number,
  soundY: number,
  listenerX: number,
  listenerY: number,
  falloffDistance: number = DEFAULT_FALLOFF_PX
): SpatialResult {
  // If no spatial position is provided (both at 0,0) -> 2D center full volume
  if (soundX === 0 && soundY === 0 && listenerX === 0 && listenerY === 0) {
    return { volume: 1.0, pan: 0 };
  }

  const dx = soundX - listenerX;
  const dy = soundY - listenerY;
  const dist = Math.hypot(dx, dy);

  if (dist >= falloffDistance) {
    const pan = Math.max(-1, Math.min(1, dx / (falloffDistance * 0.75)));
    return { volume: 0, pan };
  }

  // Linear distance attenuation
  const volume = Math.max(0, 1 - dist / falloffDistance);
  const pan = Math.max(-1, Math.min(1, dx / (falloffDistance * 0.75)));

  return { volume, pan };
}

export interface AudioStats {
  activeVoices: number;
  suppressedByCooldown: number;
  suppressedByPolyphony: number;
  currentMusic: string | null;
  currentAmbience: string | null;
  unlocked: boolean;
}

export interface AssetSourceOptions {
  baseUrl?: string;
  resolveAudioUrl?: (relPath: string) => string;
  /**
   * Whether to automatically replay the previous music/ambience keys under the new manifest.
   * Pass `false` when the caller immediately invokes `routeContext()` / `syncMusicRouting()`
   * to prevent fetching a stale pre-swap key (e.g. `'musThemeA'`) twice.
   */
  reestablishTracks?: boolean;
}

export interface AudioEngineOptions {
  baseUrl?: string;
  manifest?: AssetManifest;
  resolveAudioUrl?: (relPath: string) => string;
  settings?: Partial<AudioSettings>;
  context?: AudioContext;
  maxGlobalVoices?: number;
  maxSoundVoices?: number;
  cooldownMs?: number;
  falloffPx?: number;
  timeProvider?: () => number;
}

interface ActiveVoice {
  id: number;
  soundKey: string;
  startTimeMs: number;
  durationMs: number;
  stop: () => void;
}

interface WebAudioNodes {
  ctx: AudioContext;
  limiter: DynamicsCompressorNode | null;
  masterGain: GainNode;
  sfxGain: GainNode;
  musicGain: GainNode;
  ambienceGain: GainNode;
  musicDuckingGain: GainNode;
  ambienceDuckingGain: GainNode;
  musicSidechainGain: GainNode;
}

export class AudioEngine {
  public baseUrl: string;
  public manifest?: AssetManifest;
  public readonly settings: AudioSettings;

  public readonly maxGlobalVoices: number;
  public readonly maxSoundVoices: number;
  public readonly cooldownMs: number;
  public readonly falloffPx: number;

  private resolveAudioUrl?: (relPath: string) => string;
  private timeProvider: () => number;
  private nextVoiceId = 1;
  private assetGeneration = 0;

  // State
  private unlocked = false;
  private paused = false;
  private backgroundSuspended = false;
  private currentMusic: string | null = null;
  private currentAmbience: string | null = null;

  // Stats
  private suppressedByCooldownCount = 0;
  private suppressedByPolyphonyCount = 0;

  // Active voice, cooldown & rad pickup streak tracking
  private activeVoices: ActiveVoice[] = [];
  private lastTriggerTimeMs = new Map<string, number>();
  private radStreakCount = 0;
  private lastRadPickupMs = -Infinity;
  private lastPitchRate = 1.0;
  private duckAmount = 0;
  private duckUntilSec = 0;

  // Buffer cache (keyed by logical track key and deduplicated by resolved URL)
  private bufferCache = new Map<string, AudioBuffer>();
  private bufferByUrlCache = new Map<string, AudioBuffer>();
  private pendingLoads = new Map<string, Promise<AudioBuffer | null>>();
  private pendingUrlLoads = new Map<string, Promise<AudioBuffer | null>>();

  // Web Audio handles
  private webAudio: WebAudioNodes | null = null;
  private synthSequencer: SynthMusicSequencer | null = null;
  private musicSource: AudioBufferSourceNode | null = null;
  private musicSourceGain: GainNode | null = null;
  private ambienceSource: AudioBufferSourceNode | null = null;
  private ambienceSourceGain: GainNode | null = null;

  constructor(options: AudioEngineOptions = {}) {
    this.baseUrl = (options.baseUrl ?? '/nt-assets').replace(/\/+$/, '');
    this.manifest = options.manifest;
    this.resolveAudioUrl = options.resolveAudioUrl;
    const autoMusicMode: MusicMode =
      options.manifest?.sourceMode === 'steam' || manifestHasRealMusic(options.manifest)
        ? 'full'
        : DEFAULT_AUDIO_SETTINGS.musicMode;
    this.settings = {
      ...DEFAULT_AUDIO_SETTINGS,
      musicMode: autoMusicMode,
      ...options.settings,
    };

    this.maxGlobalVoices = options.maxGlobalVoices ?? MAX_GLOBAL_VOICES;
    this.maxSoundVoices = options.maxSoundVoices ?? MAX_SOUND_VOICES;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.falloffPx = options.falloffPx ?? DEFAULT_FALLOFF_PX;

    // Time provider for deterministic tests / simulation timing
    this.timeProvider =
      options.timeProvider ??
      (() => {
        if (this.webAudio) {
          return this.webAudio.ctx.currentTime * 1000;
        }
        return Date.now();
      });

    this.initWebAudio(options.context);
  }

  private initWebAudio(explicitCtx?: AudioContext): void {
    if (explicitCtx) {
      this.setupNodes(explicitCtx);
      return;
    }

    if (typeof window !== 'undefined') {
      const AudioCtxClass =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtxClass) {
        try {
          const ctx = new AudioCtxClass();
          this.setupNodes(ctx);
        } catch {
          // Node or restricted environment without full Web Audio
        }
      }
    }
  }

  private setupNodes(ctx: AudioContext): void {
    try {
      this.synthSequencer?.dispose();
      this.synthSequencer = null;

      const masterGain = ctx.createGain();

      // Clean soft limiter / dynamics compressor on master bus so intense firefights
      // sound huge & cohesive without harsh digital clipping!
      let limiter: DynamicsCompressorNode | null = null;
      let mixTarget: AudioNode = masterGain;
      if (typeof ctx.createDynamicsCompressor === 'function') {
        limiter = ctx.createDynamicsCompressor();
        limiter.threshold.setValueAtTime(-10, ctx.currentTime);
        limiter.knee.setValueAtTime(10, ctx.currentTime);
        limiter.ratio.setValueAtTime(4.5, ctx.currentTime);
        limiter.attack.setValueAtTime(0.004, ctx.currentTime);
        limiter.release.setValueAtTime(0.14, ctx.currentTime);
        limiter.connect(masterGain);
        mixTarget = limiter;
      }

      const sfxGain = ctx.createGain();
      sfxGain.connect(mixTarget);

      const musicGain = ctx.createGain();
      musicGain.connect(mixTarget);

      const musicDuckingGain = ctx.createGain();

      const ambienceGain = ctx.createGain();
      ambienceGain.connect(mixTarget);

      const ambienceDuckingGain = ctx.createGain();
      ambienceDuckingGain.connect(ambienceGain);

      // Music dips for a beat under explosions and cannons so big hits feel big.
      const musicSidechainGain = ctx.createGain();
      musicDuckingGain.connect(musicSidechainGain);
      musicSidechainGain.connect(musicGain);

      // Post-fader safety curve: the very last stage before the DAC.
      if (typeof ctx.createWaveShaper === 'function') {
        const safetyIn = ctx.createGain();
        safetyIn.gain.setValueAtTime(0.5, ctx.currentTime);
        const safety = ctx.createWaveShaper();
        safety.curve = buildMasterSafetyCurve();
        masterGain.connect(safetyIn);
        safetyIn.connect(safety);
        safety.connect(ctx.destination);
      } else {
        masterGain.connect(ctx.destination);
      }

      this.webAudio = {
        ctx,
        limiter,
        masterGain,
        sfxGain,
        musicGain,
        ambienceGain,
        musicDuckingGain,
        ambienceDuckingGain,
        musicSidechainGain,
      };

      this.synthSequencer = new SynthMusicSequencer(ctx, musicDuckingGain, ambienceDuckingGain);

      this.applySettings(this.settings);
      this.unlocked = ctx.state === 'running';
    } catch {
      this.webAudio = null;
      this.synthSequencer = null;
    }
  }

  private resolveMusicTrackPath(trackKey: string): string | null {
    const music = this.manifest?.music;
    if (!music) return null;
    const direct = music[trackKey];
    if (typeof direct === 'string' && direct.trim().length > 0) {
      return direct.trim();
    }
    const candidate = resolveCandidateKey([trackKey], music);
    if (candidate && typeof music[candidate] === 'string' && music[candidate]!.trim().length > 0) {
      return music[candidate]!.trim();
    }
    const slot = resolveBuiltinMusicSlot(trackKey);
    const slotPath = music[slot];
    if (typeof slotPath === 'string' && slotPath.trim().length > 0) {
      return slotPath.trim();
    }
    return null;
  }

  private resolveAmbienceTrackPath(trackKey: string): string | null {
    const ambience = this.manifest?.ambience;
    if (!ambience) return null;
    const direct = ambience[trackKey];
    if (typeof direct === 'string' && direct.trim().length > 0) {
      return direct.trim();
    }
    const candidate = resolveCandidateKey([trackKey], ambience);
    if (candidate && typeof ambience[candidate] === 'string' && ambience[candidate]!.trim().length > 0) {
      return ambience[candidate]!.trim();
    }
    return null;
  }

  private hasFileBackedTrack(kind: 'music' | 'ambience', trackKey: string): boolean {
    return kind === 'music'
      ? Boolean(this.resolveMusicTrackPath(trackKey))
      : Boolean(this.resolveAmbienceTrackPath(trackKey));
  }

  private isWebAudioRunning(): boolean {
    return Boolean(this.webAudio && (this.unlocked || this.webAudio.ctx.state === 'running'));
  }

  /**
   * Hot-swaps the active asset manifest and URL resolver at runtime (e.g. toggling
   * between Built-In Synth Fallback and Local Steam Assets / Blob Object URLs).
   */
  public setAssetSource(manifest: AssetManifest, opts?: AssetSourceOptions): void {
    const prevMusic = this.currentMusic;
    const prevAmbience = this.currentAmbience;

    this.assetGeneration++;
    this.manifest = manifest;
    if (opts?.baseUrl !== undefined) {
      this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    }
    this.resolveAudioUrl = opts?.resolveAudioUrl;

    // Clear decoded buffer caches from previous asset source
    this.bufferCache.clear();
    this.bufferByUrlCache.clear();
    this.pendingLoads.clear();
    this.pendingUrlLoads.clear();

    // Stop active buffer playback and synth sequencer cleanly
    this.stopBufferMusic(0.15);
    this.stopBufferAmbience(0.15);
    this.synthSequencer?.stopMusic(0.15);
    this.synthSequencer?.stopAmbience(0.15);

    this.currentMusic = null;
    this.currentAmbience = null;

    // Optionally re-establish current music & ambience under the new source mode
    if (opts?.reestablishTracks !== false) {
      if (prevMusic) {
        const nextMusic = resolveCandidateKey([prevMusic], manifest.music) ?? prevMusic;
        this.playMusic(nextMusic, 0.35);
      }
      if (prevAmbience) {
        const nextAmb = resolveCandidateKey([prevAmbience], manifest.ambience) ?? prevAmbience;
        this.playAmbience(nextAmb, 0.45);
      }
    }
  }

  /**
   * Resumes Web Audio context on user interaction.
   * Immediately starts routed fallback synth music & ambience if queued before first gesture.
   */
  public async unlock(): Promise<boolean> {
    if (!this.webAudio) {
      this.unlocked = true;
      return true;
    }

    if (this.webAudio.ctx.state === 'suspended') {
      try {
        await this.webAudio.ctx.resume();
      } catch {
        // ignore
      }
    }

    this.unlocked = this.webAudio.ctx.state === 'running';

    if (this.unlocked) {
      if (this.currentMusic) {
        if (this.hasFileBackedTrack('music', this.currentMusic)) {
          if (this.isMusicEnabled() && !this.musicSource) {
            this.ensureTrackStarted(this.currentMusic, 'music', 0.35);
          }
        } else if (this.synthSequencer && !this.synthSequencer.isPlayingMusic()) {
          this.startSynthMusic(this.currentMusic, 0.35);
        }
      }
      if (this.currentAmbience) {
        if (this.hasFileBackedTrack('ambience', this.currentAmbience)) {
          if (this.isAmbienceEnabled() && !this.ambienceSource) {
            this.ensureTrackStarted(this.currentAmbience, 'ambience', 0.5);
          }
        } else if (this.synthSequencer && !this.synthSequencer.isPlayingAmbience()) {
          this.startSynthAmbience(this.currentAmbience, 0.5);
        }
      }
    }

    return this.unlocked;
  }

  /**
   * Returns current audio engine telemetry stats.
   */
  public getStats(): AudioStats {
    this.pruneFinishedVoices();
    return {
      activeVoices: this.activeVoices.length,
      suppressedByCooldown: this.suppressedByCooldownCount,
      suppressedByPolyphony: this.suppressedByPolyphonyCount,
      currentMusic: this.currentMusic,
      currentAmbience: this.currentAmbience,
      unlocked: this.unlocked,
    };
  }

  /**
   * Updates audio settings (volumes, muted status).
   */
  public applySettings(settings: Partial<AudioSettings>): void {
    const prevMode = this.settings.musicMode;
    Object.assign(this.settings, settings);
    if (this.settings.musicMode !== prevMode) this.syncPlaybackToMusicMode();

    if (!this.webAudio) return;
    const { ctx, masterGain, sfxGain, musicGain, ambienceGain } = this.webAudio;
    const now = ctx.currentTime;

    const masterVol = this.settings.muted ? 0 : this.settings.masterVolume;
    const smoothParam = (param: AudioParam, target: number): void => {
      if (typeof param.setTargetAtTime === 'function') {
        param.cancelScheduledValues(now);
        param.setTargetAtTime(target, now, 0.015);
      } else {
        param.setValueAtTime(target, now);
      }
    };
    smoothParam(masterGain.gain, masterVol);
    smoothParam(sfxGain.gain, this.settings.sfxVolume * SFX_BUS_TRIM);
    smoothParam(
      musicGain.gain,
      this.isMusicEnabled() ? this.settings.musicVolume * MUSIC_BUS_TRIM : 0,
    );
    smoothParam(ambienceGain.gain, this.isAmbienceEnabled() ? this.settings.ambienceVolume : 0);
  }

  private isMusicEnabled(): boolean {
    return this.settings.musicMode === 'full';
  }

  private isAmbienceEnabled(): boolean {
    return this.settings.musicMode !== 'off';
  }

  /**
   * MUSIC MODE gates the bus gains and active playback across Steam `.ogg`, clean-room
   * `public/music/kt-*.ogg`, and the procedural sequencer so muted tracks cost zero CPU.
   */
  private syncPlaybackToMusicMode(): void {
    const seq = this.synthSequencer;
    if (!this.isMusicEnabled()) {
      this.stopBufferMusic(0.3);
      seq?.stopMusic(0.3);
    }
    if (!this.isAmbienceEnabled()) {
      this.stopBufferAmbience(0.3);
      seq?.stopAmbience(0.3);
    }
    if (!this.isWebAudioRunning()) return;
    if (this.isMusicEnabled() && this.currentMusic) {
      if (this.hasFileBackedTrack('music', this.currentMusic)) {
        if (!this.musicSource) this.ensureTrackStarted(this.currentMusic, 'music', 0.5);
      } else if (seq && !seq.isPlayingMusic()) {
        this.startSynthMusic(this.currentMusic, 0.5);
      }
    }
    if (this.isAmbienceEnabled() && this.currentAmbience) {
      if (this.hasFileBackedTrack('ambience', this.currentAmbience)) {
        if (!this.ambienceSource) this.ensureTrackStarted(this.currentAmbience, 'ambience', 0.5);
      } else if (seq && !seq.isPlayingAmbience()) {
        this.startSynthAmbience(this.currentAmbience, 0.5);
      }
    }
  }

  private startSynthMusic(trackKey: string, fadeSec: number): void {
    if (this.isMusicEnabled()) this.synthSequencer?.playMusic(trackKey, fadeSec);
  }

  private startSynthAmbience(trackKey: string, fadeSec: number): void {
    if (this.isAmbienceEnabled()) this.synthSequencer?.playAmbience(trackKey, fadeSec);
  }

  private duckMusic(amount: number): void {
    if (!this.webAudio || amount <= 0.02) return;
    const param = this.webAudio.musicSidechainGain.gain;
    if (typeof param.setTargetAtTime !== 'function') return;
    const now = this.webAudio.ctx.currentTime;
    if (now < this.duckUntilSec && amount < this.duckAmount) return;
    this.duckAmount = amount;
    this.duckUntilSec = now + 0.12 + amount * 0.4;
    param.cancelScheduledValues(now);
    param.setTargetAtTime(1 - amount, now, 0.012);
    param.setTargetAtTime(1, now + 0.08 + amount * 0.14, 0.12 + amount * 0.28);
  }

  /**
   * Sets paused state with click-free dynamic ducking (0.35x music & ambience volume).
   */
  public setPaused(paused: boolean): void {
    this.paused = paused;
    const ducking = paused ? PAUSE_DUCKING_FACTOR : 1.0;

    if (this.webAudio) {
      const now = this.webAudio.ctx.currentTime;
      const musicParam = this.webAudio.musicDuckingGain.gain;
      musicParam.cancelScheduledValues(now);
      musicParam.setValueAtTime(Math.max(0.0001, musicParam.value), now);
      musicParam.linearRampToValueAtTime(ducking, now + 0.08);

      const ambParam = this.webAudio.ambienceDuckingGain.gain;
      ambParam.cancelScheduledValues(now);
      ambParam.setValueAtTime(Math.max(0.0001, ambParam.value), now);
      ambParam.linearRampToValueAtTime(ducking, now + 0.08);
    }
  }

  public isPaused(): boolean {
    return this.paused;
  }

  /**
   * Cleanly suspends or resumes audio when browser tab visibility changes
   * so music never leaks in hidden tabs or bursts notes upon refocus.
   */
  public setBackgroundSuspended(suspended: boolean): void {
    if (this.backgroundSuspended === suspended) return;
    this.backgroundSuspended = suspended;
    this.synthSequencer?.setSuspended(suspended);

    if (!this.webAudio) return;
    const ctx = this.webAudio.ctx;
    try {
      if (suspended) {
        if (ctx.state === 'running' && typeof ctx.suspend === 'function') {
          void ctx.suspend().catch(() => {});
        }
      } else if (this.unlocked) {
        if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
          void ctx.resume().catch(() => {});
        }
      }
    } catch {
      // ignore restricted AudioContext errors
    }
  }

  public isBackgroundSuspended(): boolean {
    return this.backgroundSuspended;
  }

  /**
   * Resolves a clean-room or semantic sound key to a matching Steam manifest key if available,
   * including `manifest.sounds`, `manifest.music`, `manifest.ambience`, and `manifest.looseSounds`
   * (such as `snd/FishUltraA` or bare `FishUltraA`).
   */
  public resolveManifestSoundKey(key: string): string {
    if (!this.manifest || this.manifest.sourceMode !== 'steam') return key;
    if (
      this.manifest.sounds?.[key]?.path ||
      this.manifest.music?.[key] ||
      this.manifest.ambience?.[key] ||
      this.manifest.looseSounds?.[key]
    ) {
      return key;
    }

    // Support looseSounds lookup by bare filename (e.g. 'FishUltraA' -> 'snd/FishUltraA') or case-insensitive match
    const loose = this.manifest.looseSounds;
    if (loose) {
      const prefixed = key.startsWith('snd/') ? key : `snd/${key}`;
      if (loose[prefixed]) {
        return prefixed;
      }
      const normKey = key.toLowerCase().replace(/^snd\//, '').replace(/\.ogg$/, '');
      for (const looseKey of Object.keys(loose)) {
        if (!loose[looseKey]) continue;
        const normLoose = looseKey.toLowerCase().replace(/^snd\//, '').replace(/\.ogg$/, '');
        if (normLoose === normKey) {
          return looseKey;
        }
      }
    }

    const aliases = STEAM_SOUND_ALIASES[key];
    if (aliases) {
      for (let i = 0; i < aliases.length; i++) {
        const alt = aliases[i]!;
        if (this.manifest.sounds?.[alt]?.path || this.manifest.looseSounds?.[alt]) {
          return alt;
        }
      }
    }
    return key;
  }

  /**
   * Returns true if the loaded Steam manifest contains a playable audio asset (in `sounds` or `looseSounds`)
   * for the given sound key (or one of its canonical aliases).
   */
  public hasManifestSound(key: string): boolean {
    if (!this.manifest || this.manifest.sourceMode !== 'steam') return false;
    const resolved = this.resolveManifestSoundKey(key);
    return Boolean(
      this.manifest.sounds?.[resolved]?.path ||
      this.manifest.looseSounds?.[resolved]
    );
  }

  /**
   * Removes voices whose duration has expired.
   */
  private pruneFinishedVoices(): void {
    const nowMs = this.timeProvider();
    this.activeVoices = this.activeVoices.filter(
      (voice) => nowMs < voice.startTimeMs + voice.durationMs
    );
  }

  /**
   * Loads an AudioBuffer from the manifest, custom URL resolver, or base URL.
   */
  public async loadSound(key: string): Promise<AudioBuffer | null> {
    const resolvedKey = this.resolveManifestSoundKey(key);
    if (this.bufferCache.has(key)) {
      return this.bufferCache.get(key)!;
    }
    if (resolvedKey !== key && this.bufferCache.has(resolvedKey)) {
      const aliased = this.bufferCache.get(resolvedKey)!;
      this.bufferCache.set(key, aliased);
      return aliased;
    }

    if (this.pendingLoads.has(resolvedKey)) {
      return this.pendingLoads.get(resolvedKey)!;
    }

    if (!this.webAudio || typeof fetch === 'undefined') {
      return null;
    }

    const isFallbackManifest = this.manifest?.sourceMode === 'fallback';
    const relativePath = isFallbackManifest
      ? (this.resolveMusicTrackPath(key) ?? this.resolveAmbienceTrackPath(key))
      : (this.manifest?.sounds?.[resolvedKey]?.path ??
          this.manifest?.music?.[resolvedKey] ??
          this.manifest?.ambience?.[resolvedKey] ??
          this.manifest?.looseSounds?.[resolvedKey] ??
          this.resolveMusicTrackPath(key) ??
          this.resolveAmbienceTrackPath(key));

    if (this.manifest && !relativePath) {
      return null;
    }

    const cleanPath = (relativePath ?? `audio/${resolvedKey}.ogg`).replace(/^\.\//, '').replace(/^\/+/, '');
    const url = this.resolveAudioUrl
      ? this.resolveAudioUrl(cleanPath)
      : isFallbackManifest
        ? `./${cleanPath}`
        : `${this.baseUrl}/${cleanPath}`;

    if (!url) {
      return null;
    }

    const cachedByUrl = this.bufferByUrlCache.get(url);
    if (cachedByUrl) {
      this.bufferCache.set(resolvedKey, cachedByUrl);
      if (resolvedKey !== key) {
        this.bufferCache.set(key, cachedByUrl);
      }
      return cachedByUrl;
    }

    const pendingByUrl = this.pendingUrlLoads.get(url);
    if (pendingByUrl) {
      const shared = pendingByUrl.then((buf) => {
        if (buf) {
          this.bufferCache.set(resolvedKey, buf);
          if (resolvedKey !== key) this.bufferCache.set(key, buf);
        }
        return buf;
      });
      this.pendingLoads.set(resolvedKey, shared);
      return shared;
    }

    const generation = this.assetGeneration;

    const loadPromise = (async () => {
      try {
        const res = await fetch(url);
        if (!res.ok) return null;
        const arrayBuffer = await res.arrayBuffer();
        if (!this.webAudio || generation !== this.assetGeneration) return null;
        const audioBuffer = await this.webAudio.ctx.decodeAudioData(arrayBuffer);
        if (generation !== this.assetGeneration) return null;
        this.bufferByUrlCache.set(url, audioBuffer);
        this.bufferCache.set(resolvedKey, audioBuffer);
        if (resolvedKey !== key) {
          this.bufferCache.set(key, audioBuffer);
        }
        return audioBuffer;
      } catch {
        return null;
      } finally {
        if (generation === this.assetGeneration) {
          this.pendingLoads.delete(resolvedKey);
          this.pendingUrlLoads.delete(url);
        }
      }
    })();

    this.pendingLoads.set(resolvedKey, loadPromise);
    this.pendingUrlLoads.set(url, loadPromise);
    return loadPromise;
  }

  /**
   * Preloads an array of sound keys in parallel.
   */
  public async preloadSounds(keys: string[]): Promise<void> {
    await Promise.all(keys.map((k) => this.loadSound(k)));
  }

  public getRadStreakCount(): number {
    return this.radStreakCount;
  }

  public getLastPitchRate(): number {
    return this.lastPitchRate;
  }

  /**
   * Starts a decoded AudioBuffer voice through sfxGain with optional stereo panning.
   */
  private playBufferVoice(
    buffer: AudioBuffer,
    voiceId: number,
    effectiveVolume: number,
    pitchMultiplier: number,
    pan: number,
  ): { stop: () => void; durationMs: number } | null {
    if (!this.webAudio) return null;
    const { ctx, sfxGain } = this.webAudio;
    let durationMs = 250;
    if (Number.isFinite(buffer.duration) && buffer.duration > 0) {
      durationMs = Math.max(
        60,
        Math.min(2000, (buffer.duration * 1000) / Math.max(0.25, pitchMultiplier)),
      );
    }
    try {
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = pitchMultiplier;

      const voiceGain = ctx.createGain();
      voiceGain.gain.setValueAtTime(effectiveVolume, ctx.currentTime);

      source.connect(voiceGain);
      if (Math.abs(pan) > 0.001 && typeof ctx.createStereoPanner === 'function') {
        const panner = ctx.createStereoPanner();
        panner.pan.setValueAtTime(pan, ctx.currentTime);
        voiceGain.connect(panner);
        panner.connect(sfxGain);
      } else {
        voiceGain.connect(sfxGain);
      }

      source.start();
      const stop = () => {
        try {
          source.stop();
          source.disconnect();
          voiceGain.disconnect();
        } catch {
          // ignore
        }
      };
      source.onended = () => {
        try {
          source.disconnect();
          voiceGain.disconnect();
        } catch {
          // ignore
        }
        this.activeVoices = this.activeVoices.filter((v) => v.id !== voiceId);
      };
      return { stop, durationMs };
    } catch {
      return null;
    }
  }

  /**
   * Plays a sound effect with spatial panning, pitch jitter, ascending rad pickup pitch streak,
   * polyphony cap, micro-cooldown gate, and fallback procedural synth.
   */
  public playSfx(
    soundKey: string,
    soundX: number = 0,
    soundY: number = 0,
    options: {
      listenerX?: number;
      listenerY?: number;
      pitchJitter?: number;
      pitchBase?: number;
      volume?: number;
      falloffPx?: number;
      /** Procedural voice to use instead of `soundKey` when no real audio file exists for it. */
      synthKey?: string;
    } = {}
  ): boolean {
    const nowMs = this.timeProvider();
    this.pruneFinishedVoices();

    // 1. Per-sound micro-cooldown check (22ms default < 1 sim tick; 15ms for rad streaks)
    const lowerKey = soundKey.toLowerCase();
    const isRadPickup = lowerKey === 'sndradpickup' || lowerKey === 'sndpickuprad';
    const effectiveCooldown = isRadPickup ? Math.min(this.cooldownMs, RAD_COOLDOWN_MS) : this.cooldownMs;
    const lastTime = this.lastTriggerTimeMs.get(soundKey);
    if (lastTime !== undefined && nowMs - lastTime < effectiveCooldown) {
      this.suppressedByCooldownCount++;
      return false;
    }

    // 2. Spatial attenuation & panning
    const listenerX = options.listenerX ?? 0;
    const listenerY = options.listenerY ?? 0;
    const maxFalloff = options.falloffPx ?? this.falloffPx;
    const spatial = calculateSpatial(soundX, soundY, listenerX, listenerY, maxFalloff);

    if (spatial.volume <= 0.0001) {
      // Sound is beyond listener falloff distance, drop silently
      return false;
    }

    // 3. Polyphony cap checks
    const currentSoundVoices = this.activeVoices.filter((v) => v.soundKey === soundKey);
    if (currentSoundVoices.length >= this.maxSoundVoices) {
      this.suppressedByPolyphonyCount++;
      return false;
    }

    if (this.activeVoices.length >= this.maxGlobalVoices) {
      this.suppressedByPolyphonyCount++;
      return false;
    }

    // Mark successful trigger for cooldown
    this.lastTriggerTimeMs.set(soundKey, nowMs);

    // 4. Calculate effective volume (respecting Steam SOND gain when present), rad streak climb & pitch jitter
    const resolvedKey = this.resolveManifestSoundKey(soundKey);
    const soundDefVol = this.manifest?.sounds?.[resolvedKey]?.volume;
    const manifestGain =
      typeof soundDefVol === 'number' && Number.isFinite(soundDefVol) && soundDefVol > 0
        ? Math.min(2.0, soundDefVol)
        : 1.0;
    const eventVolume = options.volume ?? 1.0;
    const effectiveVolume = spatial.volume * eventVolume * manifestGain;

    let streakBoost = 1.0;
    if (isRadPickup) {
      if (nowMs - this.lastRadPickupMs <= RAD_STREAK_WINDOW_MS) {
        this.radStreakCount = Math.min(RAD_STREAK_MAX, this.radStreakCount + 1);
      } else {
        this.radStreakCount = 0;
      }
      this.lastRadPickupMs = nowMs;
      streakBoost = 1.0 + this.radStreakCount * RAD_STREAK_STEP;
    }

    const jitterAmount = options.pitchJitter ?? DEFAULT_PITCH_JITTER;
    const pitchBase = (options.pitchBase ?? 1.0) * streakBoost;
    const jitterRoll = (Math.random() - 0.5) * 2;
    const pitchMultiplier = pitchBase * (1.0 + jitterRoll * jitterAmount);
    this.lastPitchRate = pitchMultiplier;
    // Built-in recipes already vary per take, so they get a tighter rate jitter than raw samples.
    const synthPitch = pitchBase * (1.0 + jitterRoll * Math.min(jitterAmount, SFX_RATE_JITTER_MAX));
    const playSynth = (): void => {
      if (!this.webAudio) return;
      const synth = playSynthSound(this.webAudio.ctx, options.synthKey ?? soundKey, this.webAudio.sfxGain, {
        volume: effectiveVolume,
        pitchRate: synthPitch,
        pan: spatial.pan,
      });
      voiceRecord.stop = synth.stop;
      // Short cues release their polyphony slot early, so 1-tick weapons fire every single shot.
      if (synth.holdMs !== undefined) voiceRecord.durationMs = synth.holdMs;
      if (synth.duck) this.duckMusic(synth.duck * Math.min(1, effectiveVolume));
    };

    // 5. Sound playback (Web Audio Buffer vs Steam Lazy-Decode vs Synth Fallback vs Headless)
    const voiceId = this.nextVoiceId++;
    const voiceRecord: ActiveVoice = {
      id: voiceId,
      soundKey,
      startTimeMs: nowMs,
      durationMs: isRadPickup ? 160 : 250,
      stop: () => {},
    };

    if (this.webAudio) {
      const cachedBuffer = this.bufferCache.get(soundKey) ?? this.bufferCache.get(resolvedKey);

      if (cachedBuffer) {
        const played = this.playBufferVoice(
          cachedBuffer,
          voiceId,
          effectiveVolume,
          pitchMultiplier,
          spatial.pan,
        );
        if (played) {
          voiceRecord.stop = played.stop;
          voiceRecord.durationMs = played.durationMs;
        } else {
          playSynth();
        }
      } else if (
        this.manifest?.sourceMode === 'steam' &&
        Boolean(
          this.manifest.sounds?.[resolvedKey]?.path ||
          this.manifest.looseSounds?.[resolvedKey]
        )
      ) {
        // Cold-cache Steam audio (including looseSounds `snd/*.ogg`): decode & play real Steam asset
        // instead of emitting a jarring synth oscillator beep on first trigger!
        const generation = this.assetGeneration;
        let cancelled = false;
        voiceRecord.stop = () => {
          cancelled = true;
        };
        void this.loadSound(soundKey).then((buf) => {
          if (cancelled || !this.webAudio || generation !== this.assetGeneration) return;
          if (buf) {
            const played = this.playBufferVoice(
              buf,
              voiceId,
              effectiveVolume,
              pitchMultiplier,
              spatial.pan,
            );
            if (played) {
              voiceRecord.stop = played.stop;
              voiceRecord.durationMs = played.durationMs;
              return;
            }
          }
          // Only fall back to synth if fetching/decoding the Steam WAV/OGG genuinely failed
          playSynth();
        });
      } else {
        // Fallback procedural synthesis
        playSynth();
      }
    }

    // Record voice
    this.activeVoices.push(voiceRecord);

    return true;
  }

  private stopBufferMusic(fadeDuration: number): void {
    const oldSource = this.musicSource;
    const oldGain = this.musicSourceGain;
    this.musicSource = null;
    this.musicSourceGain = null;

    if (!oldSource || !this.webAudio) return;
    const now = this.webAudio.ctx.currentTime;
    const fade = Math.max(0, fadeDuration);

    oldSource.onended = () => {
      try {
        oldSource.disconnect();
        oldGain?.disconnect();
      } catch {
        // ignore
      }
    };

    try {
      if (oldGain && fade > 0.01) {
        oldGain.gain.cancelScheduledValues(now);
        oldGain.gain.setValueAtTime(Math.max(0.0001, oldGain.gain.value), now);
        oldGain.gain.linearRampToValueAtTime(0.0001, now + fade);
      }
      oldSource.stop(now + fade);
    } catch {
      try {
        oldSource.disconnect();
        oldGain?.disconnect();
      } catch {
        // ignore
      }
    }
  }

  private stopBufferAmbience(fadeDuration: number): void {
    const oldSource = this.ambienceSource;
    const oldGain = this.ambienceSourceGain;
    this.ambienceSource = null;
    this.ambienceSourceGain = null;

    if (!oldSource || !this.webAudio) return;
    const now = this.webAudio.ctx.currentTime;
    const fade = Math.max(0, fadeDuration);

    oldSource.onended = () => {
      try {
        oldSource.disconnect();
        oldGain?.disconnect();
      } catch {
        // ignore
      }
    };

    try {
      if (oldGain && fade > 0.01) {
        oldGain.gain.cancelScheduledValues(now);
        oldGain.gain.setValueAtTime(Math.max(0.0001, oldGain.gain.value), now);
        oldGain.gain.linearRampToValueAtTime(0.0001, now + fade);
      }
      oldSource.stop(now + fade);
    } catch {
      try {
        oldSource.disconnect();
        oldGain?.disconnect();
      } catch {
        // ignore
      }
    }
  }

  private startBufferTrack(
    buffer: AudioBuffer,
    kind: 'music' | 'ambience',
    crossfadeSec: number
  ): void {
    if (!this.webAudio) return;
    const { ctx, musicDuckingGain, ambienceDuckingGain } = this.webAudio;
    const now = ctx.currentTime;
    const dest = kind === 'music' ? musicDuckingGain : ambienceDuckingGain;

    try {
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.loop = true;

      const trackGain = ctx.createGain();
      trackGain.gain.setValueAtTime(0.001, now);
      trackGain.gain.linearRampToValueAtTime(1.0, now + Math.max(0.02, crossfadeSec));

      source.connect(trackGain);
      trackGain.connect(dest);

      source.start(now);
      if (kind === 'music') {
        this.musicSource = source;
        this.musicSourceGain = trackGain;
      } else {
        this.ambienceSource = source;
        this.ambienceSourceGain = trackGain;
      }
    } catch {
      // ignore
    }
  }

  private ensureTrackStarted(
    trackKey: string,
    kind: 'music' | 'ambience',
    crossfadeSec: number
  ): void {
    if (!this.webAudio) return;
    if (kind === 'music' ? !this.isMusicEnabled() : !this.isAmbienceEnabled()) return;
    const hasActiveSource = kind === 'music' ? Boolean(this.musicSource) : Boolean(this.ambienceSource);
    if (hasActiveSource) return;

    const buffer = this.bufferCache.get(trackKey);
    if (buffer) {
      if (kind === 'music') {
        this.synthSequencer?.stopMusic(Math.min(0.25, crossfadeSec));
      } else {
        this.synthSequencer?.stopAmbience(Math.min(0.3, crossfadeSec));
      }
      this.startBufferTrack(buffer, kind, crossfadeSec);
      return;
    }

    if (this.hasFileBackedTrack(kind, trackKey)) {
      const generation = this.assetGeneration;
      void this.loadSound(trackKey).then((buf) => {
        if (!this.webAudio || generation !== this.assetGeneration) return;
        const stillCurrent =
          kind === 'music' ? this.currentMusic === trackKey : this.currentAmbience === trackKey;
        const stillUnstarted = kind === 'music' ? !this.musicSource : !this.ambienceSource;
        const stillEnabled = kind === 'music' ? this.isMusicEnabled() : this.isAmbienceEnabled();
        if (!stillCurrent || !stillEnabled) return;
        if (buf) {
          if (stillUnstarted) {
            if (kind === 'music') {
              this.synthSequencer?.stopMusic(0.15);
            } else {
              this.synthSequencer?.stopAmbience(0.15);
            }
            this.startBufferTrack(buf, kind, crossfadeSec);
          }
        } else if (this.isWebAudioRunning() && this.synthSequencer && stillUnstarted) {
          if (kind === 'music') {
            this.startSynthMusic(trackKey, crossfadeSec);
          } else {
            this.startSynthAmbience(trackKey, crossfadeSec);
          }
        }
      });
    }
  }

  /**
   * Plays background music with smooth crossfade.
   * Uses real decoded `.ogg` buffers whenever a Steam pack or clean-room `public/music/` slot is present,
   * and falls back gracefully per slot to the procedural synth sequencer or pure ambience.
   */
  public playMusic(trackKey: string, crossfadeSec: number = 0.8): void {
    const hasFile = this.hasFileBackedTrack('music', trackKey);

    if (this.currentMusic === trackKey) {
      if (hasFile) {
        if (this.isWebAudioRunning() && this.isMusicEnabled() && !this.musicSource) {
          this.ensureTrackStarted(trackKey, 'music', crossfadeSec);
        }
      } else if (this.isWebAudioRunning() && this.synthSequencer && !this.synthSequencer.isPlayingMusic()) {
        this.startSynthMusic(trackKey, crossfadeSec);
      }
      return;
    }

    this.currentMusic = trackKey;

    if (!this.webAudio) return;

    // Crossfade out old buffer music
    this.stopBufferMusic(crossfadeSec);

    const buffer = this.bufferCache.get(trackKey);

    // No real audio file for this slot: fall back cleanly per slot to synth theme (when FULL OST) or ambience
    if (!hasFile && !buffer) {
      if (this.isWebAudioRunning() && this.synthSequencer) {
        this.startSynthMusic(trackKey, crossfadeSec);
      }
      return;
    }

    // Real file-backed music (Steam or clean-room public/music/kt-*.ogg): stop synth and start/load buffer
    this.synthSequencer?.stopMusic(Math.min(0.25, crossfadeSec));
    if (!this.isMusicEnabled()) {
      return;
    }
    if (!this.isWebAudioRunning()) {
      // Queue async decode now; unlock() will start playback once AudioContext runs
      if (!buffer && hasFile) {
        void this.loadSound(trackKey);
      }
      return;
    }
    this.ensureTrackStarted(trackKey, 'music', crossfadeSec);
  }

  /**
   * Plays environmental ambience with smooth crossfade.
   * Uses procedural SynthMusicSequencer ambience in Built-In mode, or decoded Steam OGG buffers.
   */
  public playAmbience(trackKey: string, crossfadeSec: number = 1.0): void {
    const hasFile = this.hasFileBackedTrack('ambience', trackKey);

    if (this.currentAmbience === trackKey) {
      if (hasFile) {
        if (this.isWebAudioRunning() && this.isAmbienceEnabled() && !this.ambienceSource) {
          this.ensureTrackStarted(trackKey, 'ambience', crossfadeSec);
        }
      } else if (this.isWebAudioRunning() && this.synthSequencer && !this.synthSequencer.isPlayingAmbience()) {
        this.startSynthAmbience(trackKey, crossfadeSec);
      }
      return;
    }

    this.currentAmbience = trackKey;

    if (!this.webAudio) return;

    this.stopBufferAmbience(crossfadeSec);

    const buffer = this.bufferCache.get(trackKey);

    if (!hasFile && !buffer) {
      if (this.isWebAudioRunning() && this.synthSequencer) {
        this.startSynthAmbience(trackKey, crossfadeSec);
      }
      return;
    }

    this.synthSequencer?.stopAmbience(Math.min(0.3, crossfadeSec));
    if (!this.isAmbienceEnabled()) {
      return;
    }
    if (!this.isWebAudioRunning()) {
      if (!buffer && hasFile) {
        void this.loadSound(trackKey);
      }
      return;
    }
    this.ensureTrackStarted(trackKey, 'ambience', crossfadeSec);
  }

  /**
   * Stops music with optional fade-out.
   */
  public stopMusic(fadeDuration: number = 0.5): void {
    this.currentMusic = null;
    this.stopBufferMusic(fadeDuration);
    this.synthSequencer?.stopMusic(fadeDuration);
  }

  /**
   * Stops ambience with optional fade-out.
   */
  public stopAmbience(fadeDuration: number = 0.5): void {
    this.currentAmbience = null;
    this.stopBufferAmbience(fadeDuration);
    this.synthSequencer?.stopAmbience(fadeDuration);
  }

  /**
   * Stops all active playback and disposes internal synth timers cleanly.
   */
  public dispose(): void {
    this.stopMusic(0);
    this.stopAmbience(0);
    for (const voice of this.activeVoices) {
      try {
        voice.stop();
      } catch {
        // ignore
      }
    }
    this.activeVoices = [];
    this.synthSequencer?.dispose();
    this.synthSequencer = null;
  }

  /**
   * Routes music and ambience based on current gameplay context.
   */
  public routeContext(ctx: MusicRouteContext): void {
    const route = resolveMusicRoute(ctx, this.manifest);
    if (route.musicTrack) {
      this.playMusic(route.musicTrack);
    } else {
      this.stopMusic();
    }

    if (route.ambienceTrack) {
      this.playAmbience(route.ambienceTrack);
    } else {
      this.stopAmbience();
    }

    if (ctx.paused !== undefined) {
      this.setPaused(ctx.paused);
    }
  }

  /**
   * Consumes an array of SimEvents emitted by the simulation fixed-step tick.
   * Deduplicates semantic fallback cues when the same tick batch already carries
   * an explicit companion `sfx` event so portal/boss/level-up/deflect/empty/death cues never double-fire.
   * Pass `{ handleMusic: false }` when the host (`GameApp.syncMusicRouting()`) owns music routing
   * as the single source of truth so area loads / sleeping bosses / Loop B-tracks never double-fetch.
   */
  public consumeEvents(
    events: readonly SimEvent[],
    listenerX: number = 0,
    listenerY: number = 0,
    options?: {
      handleMusic?: boolean;
      /**
       * Maps a weapon-fire sound to a weapon-specific procedural voice. Several weapons share one
       * `fireSound` id in the data tables, so only the host knows which gun actually fired.
       */
      resolveSynthKey?: (sound: string, x: number, y: number) => string | undefined;
    }
  ): void {
    const handleMusic = options?.handleMusic ?? true;
    let hasPortalSfx = false;
    let hasBossIntroSfx = false;
    let hasLevelUpSfx = false;
    let hasDeflectSfx = false;
    let hasCorpseSfx = false;
    let hasEmptySfx = false;
    let hasPlayerDeathSfx = false;
    let hasAreaChange = false;
    let hasExplicitMusic = false;

    for (let i = 0; i < events.length; i++) {
      const ev = events[i] as ExtendedAudioSimEvent;
      if (ev.type === 'sfx') {
        const low = ev.sound.toLowerCase();
        if (low.includes('portalopen') || low.includes('horrorportal') || low.includes('oasisportal')) {
          hasPortalSfx = true;
        } else if (
          low.includes('bossintro') ||
          low.includes('banditintro') ||
          low.includes('dogintro') ||
          low.includes('lilhunterappear') ||
          low.includes('nothingstart') ||
          low.includes('nothing2appear')
        ) {
          hasBossIntroSfx = true;
        } else if (low === 'sndlevelup' || low === 'sndlevelultra') {
          hasLevelUpSfx = true;
        } else if (low === 'sndmeleeflip' || low === 'sndcrystalricochet' || low === 'sndshielderdeflect') {
          hasDeflectSfx = true;
        } else if (low === 'sndimpwristhit') {
          hasCorpseSfx = true;
        } else if (low === 'sndempty' || low === 'sndultraempty' || low === 'sndhorrorempty') {
          hasEmptySfx = true;
        } else if (
          (low.startsWith('sndmutant') && (low.endsWith('dead') || low.endsWith('die'))) ||
          low === 'sndplayerdeath' ||
          low === 'sndplayerdead'
        ) {
          hasPlayerDeathSfx = true;
        }
      } else if (ev.type === 'area_change') {
        hasAreaChange = true;
      } else if (ev.type === 'music') {
        hasExplicitMusic = true;
      }
    }

    for (let i = 0; i < events.length; i++) {
      const event = events[i] as ExtendedAudioSimEvent;
      switch (event.type) {
        case 'sfx': {
          this.playSfx(event.sound, event.x, event.y, {
            listenerX,
            listenerY,
            pitchJitter: event.pitchJitter,
            volume: event.volume,
            synthKey: options?.resolveSynthKey?.(event.sound, event.x, event.y),
          });
          break;
        }

        case 'music': {
          // When `area_change` is in the same batch, defer to `area_change` routing so Loop B-sides
          // and sleeping bosses (3-3 / 7-3) never double-fetch an un-routed area track.
          if (handleMusic && !hasAreaChange) {
            if (event.track) {
              const resolvedMusic = resolveCandidateKey([event.track], this.manifest?.music) ?? event.track;
              this.playMusic(resolvedMusic);
            }
            if (event.ambience) {
              const resolvedAmb = resolveCandidateKey([event.ambience], this.manifest?.ambience) ?? event.ambience;
              this.playAmbience(resolvedAmb);
            }
          }
          break;
        }

        case 'portal_open': {
          if (!hasPortalSfx) {
            this.playSfx('sndPortalOpen', event.x, event.y, {
              listenerX,
              listenerY,
              volume: 1.0,
            });
          }
          break;
        }

        case 'area_change': {
          this.radStreakCount = 0;
          if (handleMusic) {
            this.routeContext({
              areaCode: event.areaCode,
              biome: event.biome,
              loop: event.loop,
            });
          }
          break;
        }

        case 'boss_intro': {
          if (handleMusic && (!hasExplicitMusic || hasAreaChange)) {
            const bossRoute = resolveMusicRoute({ bossId: event.bossId }, this.manifest);
            if (bossRoute.musicTrack) {
              this.playMusic(bossRoute.musicTrack);
            }
          }
          if (!hasBossIntroSfx) {
            this.playSfx('sndBossIntroIn', listenerX, listenerY, {
              listenerX,
              listenerY,
              volume: 1.0,
            });
          }
          break;
        }

        case 'level_up': {
          if (!hasLevelUpSfx) {
            this.playSfx(event.isUltra ? 'sndLevelUltra' : 'sndLevelUp', listenerX, listenerY, {
              listenerX,
              listenerY,
              volume: 1.0,
            });
          }
          break;
        }

        case 'enemy_alert': {
          // Authentic NT enemies do not emit a global alert beep (Sniper already emits sndSniperTarget directly);
          // never play sndSniperTarget or a synth beep in Steam mode unless sndEnemyAlert exists in manifest.
          if (!this.manifest || this.manifest.sourceMode !== 'steam' || this.hasManifestSound('sndEnemyAlert')) {
            this.playSfx('sndEnemyAlert', event.x, event.y, {
              listenerX,
              listenerY,
              pitchJitter: 0.1,
              volume: 0.72,
            });
          }
          break;
        }

        case 'hit_confirm': {
          this.playSfx('sndHitConfirm', event.x, event.y, {
            listenerX,
            listenerY,
            pitchJitter: 0.05,
            pitchBase: event.killed ? 1.18 : event.crit ? 1.28 : 1.0,
            volume: event.killed || event.crit ? 0.85 : 0.62,
            synthKey: event.killed ? 'hit_confirm_kill' : 'hit_confirm',
          });
          break;
        }

        case 'corpse_impact': {
          if (!hasCorpseSfx) {
            this.playSfx('sndCorpseImpact', event.x, event.y, {
              listenerX,
              listenerY,
              pitchJitter: 0.1,
              volume: Math.min(1, 0.55 + event.speed * 0.05),
            });
          }
          break;
        }

        case 'melee_deflect': {
          if (!hasDeflectSfx) {
            this.playSfx('sndMeleeDeflect', event.x, event.y, {
              listenerX,
              listenerY,
              pitchJitter: 0.08,
              volume: 0.9,
            });
          }
          break;
        }

        case 'ammo_empty': {
          if (!hasEmptySfx) {
            this.playSfx('sndEmpty', event.x, event.y, {
              listenerX,
              listenerY,
              pitchJitter: 0.04,
              volume: 0.88,
            });
          }
          break;
        }

        case 'player_died': {
          if (!hasPlayerDeathSfx) {
            this.playSfx('sndPlayerDeath', listenerX, listenerY, {
              listenerX,
              listenerY,
              volume: 1.0,
            });
          }
          if (handleMusic) {
            this.routeContext({ screen: 'game_over' });
          }
          break;
        }

        default:
          break;
      }
    }
  }
}
