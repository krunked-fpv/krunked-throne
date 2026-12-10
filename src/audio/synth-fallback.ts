/**
 * Procedural Web Audio sound synthesizer for fallback mode.
 * Activates when manifest.sourceMode === 'fallback' or when sound files cannot be decoded.
 * Weapons, explosions, hits, kills, pickups and reloads come from the bespoke recipe bank in
 * `synth-sfx.ts`; this module owns sound classification, the voice output bus, and the node-graph
 * voices for portals, level-ups, alerts, abilities, footsteps and UI.
 */

import { getSfxTake, resolveSfxRecipeId } from './synth-sfx';
import { hashString } from './dsp';

export type SynthSoundKind =
  | 'bullet'
  | 'shell'
  | 'bolt'
  | 'explosive'
  | 'flame'
  | 'energy'
  | 'melee'
  | 'ability'
  | 'explosion'
  | 'hit'
  | 'hit_confirm'
  | 'death'
  | 'pickup'
  | 'portal'
  | 'level_up'
  | 'empty'
  | 'alert'
  | 'low_hp'
  | 'boss_intro'
  | 'footstep'
  | 'ui_click';

export const SYNTH_SOFT_CLIP_CEILING = 0.88;
/** Playback gain for loudness-normalised recipe-bank buffers. */
const BANK_VOICE_GAIN = 0.9;

export interface SynthVoice {
  stop: () => void;
  kind: SynthSoundKind;
  startTime: number;
  /** Polyphony-slot occupancy in ms (recipe-bank voices only). */
  holdMs?: number;
  /** 0..1 music sidechain amount (big guns & explosions only). */
  duck?: number;
}

export interface SynthOptions {
  volume?: number;
  pitchRate?: number;
  pan?: number;
}

/**
 * Classifies a sound identifier or name into one of the procedural synthesizer kinds.
 */
export function classifySound(soundName: string): SynthSoundKind {
  const name = soundName.toLowerCase();

  // 0. Crisp Hit-Confirm Tick (checked before ui_click so 'sndHitConfirm' doesn't match 'confirm')
  if (name.includes('hitconfirm') || name.includes('hit_confirm') || name.includes('crithit')) {
    return 'hit_confirm';
  }

  // 0b. Dry-Fire / Empty Magazine Click (checked before portal/ultra/explo so sndPortalStrikeEmpty, sndUltraEmpty, sndCorpseExploDead classify cleanly)
  if (name.includes('empty') || name.includes('dryfire') || name.includes('corpseexplodead')) {
    return 'empty';
  }

  // 0c. Critical Low-HP Heartbeat / Warning
  if (name.includes('lowhp') || name.includes('lowh') || name.includes('heartbeat')) {
    return 'low_hp';
  }

  // 1. UI Clicks, Hover, Mutant Confirm/Select, Menu, Weapon Swap & Reload Clicks
  if (
    name.includes('click') ||
    name.includes('hover') ||
    name.includes('select') ||
    name.includes('confirm') ||
    name.includes('cnfm') ||
    name.includes('slct') ||
    name.includes('button') ||
    name.includes('cursor') ||
    name.includes('pause') ||
    name.includes('menu') ||
    name.includes('swap') ||
    name.includes('reload') ||
    name.startsWith('ui')
  ) {
    return 'ui_click';
  }

  // 1b. Lucky Shot & Quick Proc Pickups (snappy chime rather than full 5-note level-up fanfare)
  if (name.includes('luckyshot') || name.includes('bloodlustproc')) {
    return 'pickup';
  }

  // 2. Level Up / Mutations / Ultras / Boss Win Fanfare
  // NOTE: Do NOT match generic 'ultra' here so Ultra weapons (sndUltraCrossbow, sndUltraLaser, etc.) play true weapon SFX!
  if (
    name.includes('levelup') ||
    name.includes('level_up') ||
    name.includes('levelultra') ||
    /(?:ultra[abc])(?:\.ogg)?$/.test(name) ||
    name.includes('mutappear') ||
    name.includes('mutstrongspirit') ||
    name.includes('strongspiritgain') ||
    name.includes('crownappear') ||
    name.includes('bosswin') ||
    name.includes('chickenregenhead') ||
    name.includes('charunlock') ||
    name.includes('skill') ||
    name.includes('mutation') ||
    (name.startsWith('sndmut') && !name.startsWith('sndmutant'))
  ) {
    return 'level_up';
  }

  // 2b. Boss Roars, Intros, Stomps & Dramatic Stings
  if (
    name.includes('bossintro') ||
    name.includes('banditintro') ||
    name.includes('dogintro') ||
    name.includes('dogtaunt') ||
    name.includes('bigdogspin') ||
    name.includes('bigbanditshootlaugh') ||
    name.includes('bigbanditstartshoot') ||
    name.includes('bigbanditstopshoot') ||
    name.includes('lilhunterappear') ||
    name.includes('nothingstart') ||
    name.includes('nothing2appear') ||
    name.includes('nothingrise') ||
    name.includes('nothingfootstep') ||
    name.includes('bossroar')
  ) {
    return 'boss_intro';
  }

  // 2b-foot. Subtle surface / mutant footsteps (checked after nothingfootstep, before metal/crystal/hit)
  if (name.startsWith('sndfoot') || name.includes('footstep')) {
    return 'footstep';
  }

  // 2c. Enemy Alert / Telegraph Warning Cues
  if (
    name.includes('alert') ||
    name.includes('warning') ||
    name.includes('spot') ||
    name.includes('snipertarget') ||
    name.includes('preshoot') ||
    name.includes('beamwarn') ||
    name.includes('lowa')
  ) {
    return 'alert';
  }

  // 3. Exploding enemy deaths (Explo Freak / Explo Guardian / Frog explode) -> explosion
  if (
    name.includes('explofreakdead') ||
    name.includes('explofreakkillself') ||
    name.includes('exploguardiandead') ||
    name.includes('frogexplode')
  ) {
    return 'explosion';
  }

  // 4. Deaths (checked BEFORE pickup so sndRadMaggotDie plays a death crunch, not a rad chime!)
  if (
    name.includes('dead') ||
    name.includes('die') ||
    name.includes('death') ||
    name.includes('kill')
  ) {
    return 'death';
  }

  // 5. Hits & Hurts (checked BEFORE explosion so sndExploFreakHurt / sndExploGuardianHurt play hit impacts!)
  if (
    name.includes('hurt') ||
    name.includes('hit') ||
    name.includes('damage') ||
    name.includes('impact') ||
    name.includes('armor')
  ) {
    return 'hit';
  }

  // 6. Explosions & Blasts
  if (
    name.includes('explo') ||
    name.includes('blast') ||
    name.includes('boom') ||
    name.includes('barrel') ||
    name.includes('detonate') ||
    name.includes('generatorbreak') ||
    name.includes('nothinggenerators')
  ) {
    return 'explosion';
  }

  // 7. Portal, Vortex & Proto Statue Charge
  if (
    name.includes('portal') ||
    name.includes('rift') ||
    name.includes('vortex') ||
    name.includes('warp') ||
    name.includes('statuecharge')
  ) {
    return 'portal';
  }

  // 8. Pickups / Rads / Chests
  if (
    name.includes('rad') ||
    name.includes('pickup') ||
    name.includes('chest') ||
    name.includes('ammo') ||
    name.includes('hp') ||
    name.includes('canister') ||
    name.includes('gem') ||
    name.includes('statuexp')
  ) {
    return 'pickup';
  }

  // 9. Specific Gunfire & Combat Classes
  // Melee, Deflect, Crystal Ricochet & Crystal Juggernaut Slam
  if (
    name.includes('wrench') ||
    name.includes('sword') ||
    name.includes('hammer') ||
    name.includes('shovel') ||
    name.includes('screwdriver') ||
    name.includes('katana') ||
    name.includes('slash') ||
    name.includes('melee') ||
    name.includes('swing') ||
    name.includes('deflect') ||
    name.includes('reflect') ||
    name.includes('ricochet') ||
    name.includes('crystaljuggernaut') ||
    name.includes('guitar') ||
    name.includes('assassinattack')
  ) {
    return 'melee';
  }

  // Shell / Shotgun / Flak (checked before flame so sndFireShotgun / sndDoubleFireShotgun keep shotgun boom!)
  if (
    name.includes('shotgun') ||
    name.includes('flak') ||
    name.includes('shell') ||
    name.includes('slug') ||
    name.includes('eraser')
  ) {
    return 'shell';
  }

  // Flame / Incinerator / Dragon / Fireballer / Salamander
  if (
    name.includes('flame') ||
    name.includes('flamer') ||
    name.includes('dragon') ||
    name.includes('incinerator') ||
    name.includes('flare') ||
    name.includes('fireballer') ||
    name.includes('salamander')
  ) {
    return 'flame';
  }

  // Energy / Laser / Plasma / Lightning / Shields / Telekinesis / Guardian / Throne Orbs
  if (
    name.includes('laser') ||
    name.includes('plasma') ||
    name.includes('lightning') ||
    name.includes('energy') ||
    name.includes('ion') ||
    name.includes('beam') ||
    name.includes('spark') ||
    name.includes('crystalshield') ||
    name.includes('crystaltb') ||
    name.includes('shieldershield') ||
    name.includes('eyesloop') ||
    name.includes('horrorloop') ||
    name.includes('wavegun') ||
    name.includes('nothing2ball') ||
    name.includes('nothingfire') ||
    name.includes('nothingsmallball') ||
    name.includes('guardianappear') ||
    name.includes('guardiandisappear') ||
    name.includes('guardianfire') ||
    name.includes('necromancerrevive') ||
    name.includes('scorpionfire')
  ) {
    return 'energy';
  }

  // Explosive weaponry (Rocket / Grenade / Missile / Launcher / Devastator / Blood Cannon)
  if (
    name.includes('rocket') ||
    name.includes('grenade') ||
    name.includes('nader') ||
    name.includes('nuke') ||
    name.includes('missile') ||
    name.includes('bazooka') ||
    name.includes('launcher') ||
    name.includes('devastator') ||
    name.includes('bloodcannon') ||
    name.includes('thrownade')
  ) {
    return 'explosive';
  }

  // Bolt / Crossbow / Splinter / Disc
  if (
    name.includes('bolt') ||
    name.includes('crossbow') ||
    name.includes('splinter') ||
    name.includes('disc') ||
    name.includes('arrow')
  ) {
    return 'bolt';
  }

  // Mutant Abilities, Movement Whooshes, Traps & Special Actions
  if (
    name.includes('roll') ||
    name.includes('fishtb') ||
    name.includes('warrant') ||
    name.includes('throw') ||
    name.includes('chickenreturn') ||
    name.includes('chickenlosehead') ||
    name.includes('chickenheadless') ||
    name.includes('rogueaim') ||
    name.includes('strongspiritlost') ||
    name.includes('plantfire') ||
    name.includes('plantsnare') ||
    name.includes('spawnally') ||
    name.includes('spawnsuperally') ||
    name.includes('saplingspawn') ||
    name.includes('roboteat') ||
    name.includes('steroids') ||
    name.includes('jump') ||
    name.includes('lift') ||
    name.includes('land') ||
    name.includes('lilhunterfly') ||
    name.includes('lilhunterlaunch') ||
    name.includes('lilhuntersummon') ||
    name.includes('vanopen') ||
    name.includes('slurp') ||
    name.includes('vomit') ||
    name.includes('partyhorn') ||
    name.includes('getup') ||
    name.includes('slidestart') ||
    name.includes('inspectorstart')
  ) {
    return 'ability';
  }

  // Bullet / Pistol / Machinegun / Revolver (default gunfire fallback)
  if (
    name.includes('bullet') ||
    name.includes('pistol') ||
    name.includes('revolver') ||
    name.includes('revoler') ||
    name.includes('rifle') ||
    name.includes('machinegun') ||
    name.includes('minigun') ||
    name.includes('smg') ||
    name.includes('pop') ||
    name.includes('fire') ||
    name.includes('shoot') ||
    name.includes('gun')
  ) {
    return 'bullet';
  }

  // Catch-all default
  return 'bullet';
}

// Cached 1-second white noise buffer & soft-clip limiter curve per AudioContext
const noiseBufferCache = new WeakMap<AudioContext, AudioBuffer>();
const softLimitCurveCache = new WeakMap<AudioContext, Float32Array<ArrayBuffer>>();

function getNoiseBuffer(ctx: AudioContext): AudioBuffer {
  let buffer = noiseBufferCache.get(ctx);
  if (!buffer) {
    const sampleRate = ctx.sampleRate || 44100;
    buffer = ctx.createBuffer(1, sampleRate, sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < sampleRate; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    noiseBufferCache.set(ctx, buffer);
  }
  return buffer;
}

/**
 * Unity-gain soft-clipper curve for a 0.5x pre-scaled voice bus (`x in [-1, 1]` represents `2*x in [-2, 2]`).
 * Transparent for low/moderate signals, warm analog knee near peak, strictly bounded below `0.88`
 * so stacked synth layers NEVER digitally clip above `0.92`.
 */
export function buildSoftLimitCurve(samples = 513): Float32Array<ArrayBuffer> {
  const n = samples % 2 === 1 ? samples : samples + 1;
  const curve = new Float32Array(new ArrayBuffer(n * 4));
  const ceiling = SYNTH_SOFT_CLIP_CEILING;
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    curve[i] = ceiling * Math.tanh((2 * x) / ceiling);
  }
  return curve;
}

function getSoftLimitCurve(ctx: AudioContext): Float32Array<ArrayBuffer> {
  let curve = softLimitCurveCache.get(ctx);
  if (!curve) {
    curve = buildSoftLimitCurve(513);
    softLimitCurveCache.set(ctx, curve);
  }
  return curve;
}

/**
 * Plays a procedurally synthesized retro sound effect using Web Audio API nodes.
 * Safe in Node / headless environments (returns a no-op voice).
 */
export function playSynthSound(
  ctx: AudioContext | null,
  soundNameOrKind: string,
  destination?: AudioNode | null,
  options: SynthOptions = {}
): SynthVoice {
  const kind = classifySound(soundNameOrKind);
  const rawLower = soundNameOrKind.toLowerCase();
  const now = ctx ? ctx.currentTime : Date.now() / 1000;
  const volume = Math.max(0, Math.min(2, options.volume ?? 1.0));
  const pitchRate = Math.max(0.2, Math.min(5, options.pitchRate ?? 1.0));
  const pan = Math.max(-1, Math.min(1, options.pan ?? 0));

  // In headless Node or when AudioContext is absent/closed
  if (!ctx || ctx.state === 'closed') {
    return {
      stop: () => {},
      kind,
      startTime: now,
    };
  }

  try {
    const targetDest = destination || ctx.destination;
    const activeNodes: Array<{ stop?: (when?: number) => void; disconnect: () => void }> = [];

    // Voice output bus: panner + warm unity-gain soft-clipper so multi-layer transients stay punchy and < 0.92 peak
    let postMixDest: AudioNode = targetDest;
    if (Math.abs(pan) > 0.001 && typeof ctx.createStereoPanner === 'function') {
      const panner = ctx.createStereoPanner();
      panner.pan.setValueAtTime(pan, now);
      panner.connect(targetDest);
      activeNodes.push(panner);
      postMixDest = panner;
    }

    let voiceOut: AudioNode = postMixDest;
    if (typeof ctx.createWaveShaper === 'function') {
      const preScale = ctx.createGain();
      preScale.gain.setValueAtTime(0.5, now);
      const softLimiter = ctx.createWaveShaper();
      softLimiter.curve = getSoftLimitCurve(ctx);
      softLimiter.oversample = '2x';
      preScale.connect(softLimiter);
      softLimiter.connect(postMixDest);
      activeNodes.push(preScale, softLimiter);
      voiceOut = preScale;
    }

    const gainNode = ctx.createGain();
    gainNode.connect(voiceOut);
    activeNodes.push(gainNode);

    const safeStop = () => {
      try {
        for (const node of activeNodes) {
          if (node.stop) {
            try {
              node.stop();
            } catch {
              // ignore
            }
          }
          try {
            node.disconnect();
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
    };

    const recipeId = resolveSfxRecipeId(soundNameOrKind, kind);
    const take = recipeId ? getSfxTake(ctx, recipeId) : null;
    if (recipeId && take) {
      const src = ctx.createBufferSource();
      src.buffer = take.buffer;
      // Creatures sharing a generic hit/kill/shot recipe each keep a stable voice of their own.
      const voicePitch = /^(hit_flesh|kill_crunch|enemy_)/.test(recipeId)
        ? 0.86 + (hashString(rawLower) % 100) * 0.0028
        : 1;
      src.playbackRate?.setValueAtTime(pitchRate * voicePitch, now);
      gainNode.gain.setValueAtTime(BANK_VOICE_GAIN * volume, now);
      src.connect(gainNode);
      activeNodes.push(src);
      src.onended = () => {
        for (const node of activeNodes) {
          try {
            node.disconnect();
          } catch {
            // already released
          }
        }
      };
      src.start(now);
      return { stop: safeStop, kind, startTime: now, holdMs: take.holdMs, duck: take.duck };
    }

    switch (kind) {
      case 'alert': {
        // Sharp two-tone hostile spot chirp / exclamation cue
        const osc = ctx.createOscillator();
        osc.type = 'square';
        osc.frequency.setValueAtTime(520 * pitchRate, now);
        osc.frequency.setValueAtTime(860 * pitchRate, now + 0.038);
        osc.frequency.exponentialRampToValueAtTime(720 * pitchRate, now + 0.095);

        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.setValueAtTime(2400, now);

        gainNode.gain.setValueAtTime(0.26 * volume, now);
        gainNode.gain.exponentialRampToValueAtTime(0.001, now + 0.105);

        osc.connect(lp);
        lp.connect(gainNode);
        activeNodes.push(osc, lp);
        osc.start(now);
        osc.stop(now + 0.115);
        break;
      }

      case 'portal': {
        const isLoop = rawLower.includes('loop');
        if (isLoop) {
          // Subtle resonant dimensional vortex hum for sndPortalLoop / sndPortalStrikeLoop
          const hum = ctx.createOscillator();
          hum.type = 'sine';
          hum.frequency.setValueAtTime(165 * pitchRate, now);
          hum.frequency.exponentialRampToValueAtTime(215 * pitchRate, now + 0.18);
          hum.frequency.exponentialRampToValueAtTime(155 * pitchRate, now + 0.36);

          gainNode.gain.setValueAtTime(0.001, now);
          gainNode.gain.linearRampToValueAtTime(0.18 * volume, now + 0.04);
          gainNode.gain.exponentialRampToValueAtTime(0.001, now + 0.38);
          hum.connect(gainNode);

          const swirl = ctx.createBufferSource();
          swirl.buffer = getNoiseBuffer(ctx);
          const bp = ctx.createBiquadFilter();
          bp.type = 'bandpass';
          bp.frequency.setValueAtTime(680 * pitchRate, now);
          bp.frequency.exponentialRampToValueAtTime(1250 * pitchRate, now + 0.22);
          bp.Q.setValueAtTime(3.6, now);
          const sg = ctx.createGain();
          sg.gain.setValueAtTime(0.12 * volume, now);
          sg.gain.exponentialRampToValueAtTime(0.001, now + 0.36);
          swirl.connect(bp);
          bp.connect(sg);
          sg.connect(voiceOut);

          activeNodes.push(hum, swirl, bp, sg);
          hum.start(now);
          swirl.start(now, Math.random() * 0.4);
          hum.stop(now + 0.4);
          swirl.stop(now + 0.38);
          break;
        }

        // Dimensional vortex swirl + shimmering ascending harmonic arpeggio
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(180 * pitchRate, now);
        osc.frequency.exponentialRampToValueAtTime(360 * pitchRate, now + 0.28);
        osc.frequency.exponentialRampToValueAtTime(220 * pitchRate, now + 0.65);

        const lfo = ctx.createOscillator();
        lfo.type = 'sine';
        lfo.frequency.setValueAtTime(9.5, now);
        const lfoGain = ctx.createGain();
        lfoGain.gain.setValueAtTime(38, now);
        lfo.connect(lfoGain);
        lfoGain.connect(osc.frequency);

        gainNode.gain.setValueAtTime(0.32 * volume, now);
        gainNode.gain.exponentialRampToValueAtTime(0.001, now + 0.7);
        osc.connect(gainNode);

        // Swirling air vortex noise
        const swirl = ctx.createBufferSource();
        swirl.buffer = getNoiseBuffer(ctx);
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.setValueAtTime(350 * pitchRate, now);
        bp.frequency.exponentialRampToValueAtTime(2400 * pitchRate, now + 0.35);
        bp.frequency.exponentialRampToValueAtTime(600 * pitchRate, now + 0.68);
        bp.Q.setValueAtTime(3.2, now);
        const sGain = ctx.createGain();
        sGain.gain.setValueAtTime(0.18 * volume, now);
        sGain.gain.exponentialRampToValueAtTime(0.001, now + 0.68);
        swirl.connect(bp);
        bp.connect(sGain);
        sGain.connect(voiceOut);

        // Shimmering portal arpeggio chimes
        const portalChimes = [440, 554.37, 659.25, 880];
        for (let i = 0; i < portalChimes.length; i++) {
          const t = now + i * 0.085;
          const chime = ctx.createOscillator();
          chime.type = 'triangle';
          chime.frequency.setValueAtTime(portalChimes[i]! * pitchRate, t);
          const cg = ctx.createGain();
          cg.gain.setValueAtTime(0.16 * volume, t);
          cg.gain.exponentialRampToValueAtTime(0.001, t + 0.28);
          chime.connect(cg);
          cg.connect(voiceOut);
          activeNodes.push(chime, cg);
          chime.start(t);
          chime.stop(t + 0.3);
        }

        activeNodes.push(osc, lfo, lfoGain, swirl, bp, sGain);
        osc.start(now);
        lfo.start(now);
        swirl.start(now, Math.random() * 0.3);
        osc.stop(now + 0.72);
        lfo.stop(now + 0.72);
        swirl.stop(now + 0.72);
        break;
      }

      case 'level_up': {
        // Celebratory triumphant 5-note retro fanfare arpeggio with octave shimmer
        const notes = [523.25, 659.25, 783.99, 987.77, 1046.5];
        const stepTime = 0.068;

        for (let i = 0; i < notes.length; i++) {
          const isFinal = i === notes.length - 1;
          const noteTime = now + i * stepTime;
          const dur = isFinal ? 0.34 : stepTime * 1.7;

          const osc = ctx.createOscillator();
          osc.type = 'square';
          osc.frequency.setValueAtTime(notes[i]! * pitchRate, noteTime);

          const shimmer = ctx.createOscillator();
          shimmer.type = 'triangle';
          shimmer.frequency.setValueAtTime(notes[i]! * 2 * pitchRate, noteTime);

          const lp = ctx.createBiquadFilter();
          lp.type = 'lowpass';
          lp.frequency.setValueAtTime(3400, noteTime);

          const noteGain = ctx.createGain();
          noteGain.gain.setValueAtTime((isFinal ? 0.24 : 0.19) * volume, noteTime);
          noteGain.gain.exponentialRampToValueAtTime(0.001, noteTime + dur);

          const shimGain = ctx.createGain();
          shimGain.gain.setValueAtTime(0.28, noteTime);

          osc.connect(lp);
          shimmer.connect(shimGain);
          shimGain.connect(lp);
          lp.connect(noteGain);
          noteGain.connect(voiceOut);

          activeNodes.push(osc, shimmer, shimGain, lp, noteGain);
          osc.start(noteTime);
          shimmer.start(noteTime);
          osc.stop(noteTime + dur + 0.02);
          shimmer.stop(noteTime + dur + 0.02);
        }
        break;
      }

      case 'ability': {
        const isEat = rawLower.includes('roboteat') || rawLower.includes('slurp');
        const isSpawn = rawLower.includes('spawn') || rawLower.includes('snare') || rawLower.includes('plant');
        const isRogueAim = rawLower.includes('rogueaim');
        const isHeadless = rawLower.includes('chickenheadless');
        const isThrowOrRoll =
          rawLower.includes('roll') ||
          rawLower.includes('throw') ||
          rawLower.includes('jump') ||
          rawLower.includes('lift') ||
          rawLower.includes('fly') ||
          rawLower.includes('launch');

        if (isRogueAim) {
          // Crisp IDPD Portal Strike targeting reticle lock-on sweep
          const osc = ctx.createOscillator();
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(640 * pitchRate, now);
          osc.frequency.exponentialRampToValueAtTime(1120 * pitchRate, now + 0.11);
          gainNode.gain.setValueAtTime(0.22 * volume, now);
          gainNode.gain.exponentialRampToValueAtTime(0.001, now + 0.13);
          osc.connect(gainNode);
          activeNodes.push(osc);
          osc.start(now);
          osc.stop(now + 0.14);
        } else if (isHeadless) {
          // Brief urgent headless-Chicken flutter/pulse
          const osc = ctx.createOscillator();
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(340 * pitchRate, now);
          osc.frequency.exponentialRampToValueAtTime(190 * pitchRate, now + 0.08);
          gainNode.gain.setValueAtTime(0.2 * volume, now);
          gainNode.gain.exponentialRampToValueAtTime(0.001, now + 0.095);
          osc.connect(gainNode);
          activeNodes.push(osc);
          osc.start(now);
          osc.stop(now + 0.11);
        } else if (isEat) {
          // Crunchy metallic chomp-chomp for Robot Eat Gun
          const crunch = ctx.createBufferSource();
          crunch.buffer = getNoiseBuffer(ctx);
          const bp = ctx.createBiquadFilter();
          bp.type = 'bandpass';
          bp.frequency.setValueAtTime(1400 * pitchRate, now);
          bp.frequency.exponentialRampToValueAtTime(420 * pitchRate, now + 0.12);
          bp.Q.setValueAtTime(2.0, now);
          gainNode.gain.setValueAtTime(0.42 * volume, now);
          gainNode.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
          crunch.connect(bp);
          bp.connect(gainNode);

          const chomp = ctx.createOscillator();
          chomp.type = 'sawtooth';
          chomp.frequency.setValueAtTime(260 * pitchRate, now);
          chomp.frequency.exponentialRampToValueAtTime(120 * pitchRate, now + 0.11);
          const cg = ctx.createGain();
          cg.gain.setValueAtTime(0.28 * volume, now);
          cg.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
          chomp.connect(cg);
          cg.connect(voiceOut);

          activeNodes.push(crunch, bp, chomp, cg);
          crunch.start(now, Math.random() * 0.4);
          chomp.start(now);
          crunch.stop(now + 0.15);
          chomp.stop(now + 0.13);
        } else if (isSpawn) {
          // Organic bloom / ally rally pop
          const osc = ctx.createOscillator();
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(280 * pitchRate, now);
          osc.frequency.exponentialRampToValueAtTime(640 * pitchRate, now + 0.08);
          osc.frequency.exponentialRampToValueAtTime(480 * pitchRate, now + 0.15);
          gainNode.gain.setValueAtTime(0.36 * volume, now);
          gainNode.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
          osc.connect(gainNode);
          activeNodes.push(osc);
          osc.start(now);
          osc.stop(now + 0.17);
        } else if (isThrowOrRoll) {
          // Crisp kinetic air swoosh + subtle cloth/feather thump
          const whoosh = ctx.createBufferSource();
          whoosh.buffer = getNoiseBuffer(ctx);
          const bp = ctx.createBiquadFilter();
          bp.type = 'bandpass';
          bp.frequency.setValueAtTime(700 * pitchRate, now);
          bp.frequency.exponentialRampToValueAtTime(2200 * pitchRate, now + 0.065);
          bp.frequency.exponentialRampToValueAtTime(480 * pitchRate, now + 0.16);
          bp.Q.setValueAtTime(1.6, now);
          gainNode.gain.setValueAtTime(0.38 * volume, now);
          gainNode.gain.exponentialRampToValueAtTime(0.001, now + 0.17);
          whoosh.connect(bp);
          bp.connect(gainNode);

          const thump = ctx.createOscillator();
          thump.type = 'sine';
          thump.frequency.setValueAtTime(160 * pitchRate, now);
          thump.frequency.exponentialRampToValueAtTime(64, now + 0.09);
          const tg = ctx.createGain();
          tg.gain.setValueAtTime(0.28 * volume, now);
          tg.gain.exponentialRampToValueAtTime(0.001, now + 0.1);
          thump.connect(tg);
          tg.connect(voiceOut);

          activeNodes.push(whoosh, bp, thump, tg);
          whoosh.start(now, Math.random() * 0.4);
          thump.start(now);
          whoosh.stop(now + 0.18);
          thump.stop(now + 0.11);
        } else {
          // Compact mechanical/organic ability trigger
          const osc = ctx.createOscillator();
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(420 * pitchRate, now);
          osc.frequency.exponentialRampToValueAtTime(190 * pitchRate, now + 0.11);
          gainNode.gain.setValueAtTime(0.34 * volume, now);
          gainNode.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
          osc.connect(gainNode);
          activeNodes.push(osc);
          osc.start(now);
          osc.stop(now + 0.13);
        }
        break;
      }

      case 'low_hp': {
        // Deep subtle dual-pulse heartbeat warning ("lub-dub") that never drowns out gunfire
        const makeBeat = (offset: number, f0: number, amp: number): void => {
          const osc = ctx.createOscillator();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(f0 * pitchRate, now + offset);
          osc.frequency.exponentialRampToValueAtTime(34, now + offset + 0.11);
          const g = ctx.createGain();
          g.gain.setValueAtTime(0.001, now + offset);
          g.gain.linearRampToValueAtTime(amp * volume, now + offset + 0.015);
          g.gain.exponentialRampToValueAtTime(0.001, now + offset + 0.13);
          osc.connect(g);
          g.connect(voiceOut);
          activeNodes.push(osc, g);
          osc.start(now + offset);
          osc.stop(now + offset + 0.14);
        };
        makeBeat(0, 88, 0.36);
        makeBeat(0.14, 72, 0.28);
        break;
      }

      case 'footstep': {
        // Subtle tactile surface footstep tap (never drowns out combat)
        const isMetal = rawLower.includes('metal') || rawLower.includes('robot') || rawLower.includes('crystal');
        const isWater = rawLower.includes('water') || rawLower.includes('slime');
        const n = ctx.createBufferSource();
        n.buffer = getNoiseBuffer(ctx);
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.setValueAtTime((isMetal ? 1850 : isWater ? 1200 : 780) * pitchRate, now);
        bp.Q.setValueAtTime(isMetal ? 3.0 : 1.4, now);
        gainNode.gain.setValueAtTime((isMetal ? 0.14 : 0.12) * volume, now);
        gainNode.gain.exponentialRampToValueAtTime(0.001, now + (isWater ? 0.045 : 0.028));
        n.connect(bp);
        bp.connect(gainNode);
        activeNodes.push(n, bp);
        n.start(now, Math.random() * 0.5);
        n.stop(now + 0.05);
        break;
      }

      case 'ui_click':
      default: {
        const isHover = rawLower.includes('hover');
        const isSwap = rawLower.includes('swap');
        const isReload = rawLower.includes('reload');
        const isBack = rawLower.includes('back');
        const isMutantConfirm = rawLower.includes('cnfm') || rawLower.includes('slct');

        if (isHover) {
          // Feather-light crisp UI cursor pip (distinct from click & never sounds like gunfire)
          const osc = ctx.createOscillator();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(1320 * pitchRate, now);
          osc.frequency.exponentialRampToValueAtTime(980 * pitchRate, now + 0.02);
          gainNode.gain.setValueAtTime(0.14 * volume, now);
          gainNode.gain.exponentialRampToValueAtTime(0.001, now + 0.026);
          osc.connect(gainNode);
          activeNodes.push(osc);
          osc.start(now);
          osc.stop(now + 0.032);
        } else if (isReload) {
          // Crisp two-stage weapon reload-complete metallic snap (breech/rack ready cue)
          const n = ctx.createBufferSource();
          n.buffer = getNoiseBuffer(ctx);
          const bp = ctx.createBiquadFilter();
          bp.type = 'bandpass';
          bp.frequency.setValueAtTime(2800 * pitchRate, now);
          bp.Q.setValueAtTime(3.6, now);
          gainNode.gain.setValueAtTime(0.2 * volume, now);
          gainNode.gain.exponentialRampToValueAtTime(0.001, now + 0.028);
          n.connect(bp);
          bp.connect(gainNode);

          const ready = ctx.createOscillator();
          ready.type = 'triangle';
          ready.frequency.setValueAtTime(780 * pitchRate, now + 0.022);
          ready.frequency.exponentialRampToValueAtTime(1240 * pitchRate, now + 0.052);
          const rg = ctx.createGain();
          rg.gain.setValueAtTime(0.18 * volume, now + 0.022);
          rg.gain.exponentialRampToValueAtTime(0.001, now + 0.058);
          ready.connect(rg);
          rg.connect(voiceOut);

          activeNodes.push(n, bp, ready, rg);
          n.start(now, Math.random() * 0.4);
          ready.start(now + 0.022);
          n.stop(now + 0.035);
          ready.stop(now + 0.064);
        } else if (isSwap) {
          // Tactile metallic weapon rack / slide click on weapon swap
          const n = ctx.createBufferSource();
          n.buffer = getNoiseBuffer(ctx);
          const bp = ctx.createBiquadFilter();
          bp.type = 'bandpass';
          bp.frequency.setValueAtTime(2200 * pitchRate, now);
          bp.frequency.exponentialRampToValueAtTime(3400 * pitchRate, now + 0.04);
          bp.Q.setValueAtTime(3.2, now);
          gainNode.gain.setValueAtTime(0.24 * volume, now);
          gainNode.gain.exponentialRampToValueAtTime(0.001, now + 0.055);
          n.connect(bp);
          bp.connect(gainNode);

          const latch = ctx.createOscillator();
          latch.type = 'triangle';
          latch.frequency.setValueAtTime(640 * pitchRate, now + 0.018);
          latch.frequency.exponentialRampToValueAtTime(920 * pitchRate, now + 0.048);
          const lg = ctx.createGain();
          lg.gain.setValueAtTime(0.18 * volume, now + 0.018);
          lg.gain.exponentialRampToValueAtTime(0.001, now + 0.055);
          latch.connect(lg);
          lg.connect(voiceOut);

          activeNodes.push(n, bp, latch, lg);
          n.start(now, Math.random() * 0.4);
          latch.start(now + 0.018);
          n.stop(now + 0.06);
          latch.stop(now + 0.062);
        } else if (isMutantConfirm) {
          // Character confirm / select warm two-note wasteland chirp
          const o1 = ctx.createOscillator();
          const o2 = ctx.createOscillator();
          o1.type = 'triangle';
          o2.type = 'square';
          const isSelect = rawLower.includes('slct');
          const baseF = isSelect ? 440 : 520;
          o1.frequency.setValueAtTime(baseF * pitchRate, now);
          o1.frequency.setValueAtTime(baseF * 1.25 * pitchRate, now + 0.045);
          o2.frequency.setValueAtTime(baseF * 0.5 * pitchRate, now);
          const lp = ctx.createBiquadFilter();
          lp.type = 'lowpass';
          lp.frequency.setValueAtTime(1800, now);
          gainNode.gain.setValueAtTime((isSelect ? 0.18 : 0.24) * volume, now);
          gainNode.gain.exponentialRampToValueAtTime(0.001, now + (isSelect ? 0.09 : 0.14));
          o1.connect(lp);
          o2.connect(lp);
          lp.connect(gainNode);
          activeNodes.push(o1, o2, lp);
          o1.start(now);
          o2.start(now);
          o1.stop(now + 0.15);
          o2.stop(now + 0.15);
        } else if (isBack) {
          // Soft descending cancel / back UI click
          const osc = ctx.createOscillator();
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(680 * pitchRate, now);
          osc.frequency.exponentialRampToValueAtTime(Math.max(160, 300 * pitchRate), now + 0.042);

          gainNode.gain.setValueAtTime(0.24 * volume, now);
          gainNode.gain.exponentialRampToValueAtTime(0.001, now + 0.05);

          osc.connect(gainNode);
          activeNodes.push(osc);
          osc.start(now);
          osc.stop(now + 0.055);
        } else {
          // Crisp tactile arcade UI click
          const osc = ctx.createOscillator();
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(1050 * pitchRate, now);
          osc.frequency.exponentialRampToValueAtTime(Math.max(180, 420 * pitchRate), now + 0.032);

          gainNode.gain.setValueAtTime(0.24 * volume, now);
          gainNode.gain.exponentialRampToValueAtTime(0.001, now + 0.042);

          osc.connect(gainNode);
          activeNodes.push(osc);
          osc.start(now);
          osc.stop(now + 0.05);
        }
        break;
      }
    }

    return {
      stop: safeStop,
      kind,
      startTime: now,
    };
  } catch {
    return {
      stop: () => {},
      kind,
      startTime: now,
    };
  }
}
