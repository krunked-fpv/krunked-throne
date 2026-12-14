import type { PerfSnapshot } from '@/contracts';

const RING_CAPACITY = 60;
const DISPLAY_REFRESH_MS = 250; // 4 Hz display update — calm, readable, zero thrash
const RESIZE_WINDOW_MS = 2000;

export interface PerfFrameSample {
  nowMs: number;
  rafMs: number;
  workMs: number;
  simMs: number;
  flrMs: number;
  entMs: number;
  lgtMs: number;
  hudMs: number;
}

export interface PerfFrameMeta {
  fps: number;
  simHz: number;
  backingW: number;
  backingH: number;
  renderScale: number;
  dpr: number;
  atlasW: number;
  atlasH: number;
  floorW: number;
  floorH: number;
}

/**
 * Opt-in URL query detector for the on-canvas `?perf=1` telemetry strip.
 * Strictly returns `false` by default so normal gameplay has zero visual clutter.
 */
export function isPerfOverlayQueryEnabled(search: string | undefined | null): boolean {
  if (!search) return false;
  const trimmed = search.startsWith('?') ? search.slice(1) : search;
  if (!trimmed) return false;
  try {
    const params = new URLSearchParams(trimmed);
    const val = params.get('perf');
    return val === '1' || val === 'true';
  } catch {
    return /(?:^|&)perf=(?:1|true)(?:&|$)/.test(trimmed);
  }
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * Zero-GC ring-buffer frame profiler and opt-in canvas telemetry strip (`?perf=1` or F9 drawer).
 * Immediately separates Canvas2D/JS stalls (`workMs` high) from rAF throttling (`rafMs` high, `workMs` low).
 */
export class PerfMonitor {
  private enabled: boolean;
  private count = 0;
  private writeIdx = 0;
  private lastRefreshMs = -Infinity;

  private readonly rafBuf = new Float64Array(RING_CAPACITY);
  private readonly workBuf = new Float64Array(RING_CAPACITY);
  private readonly simBuf = new Float64Array(RING_CAPACITY);
  private readonly flrBuf = new Float64Array(RING_CAPACITY);
  private readonly entBuf = new Float64Array(RING_CAPACITY);
  private readonly lgtBuf = new Float64Array(RING_CAPACITY);
  private readonly hudBuf = new Float64Array(RING_CAPACITY);
  private readonly sortScratch = new Float64Array(RING_CAPACITY);

  private totalResizes = 0;
  private readonly resizeTimes: number[] = [];

  private snapshot: PerfSnapshot = {
    enabled: false,
    fps: 0,
    simHz: 0,
    rafAvgMs: 0,
    rafP95Ms: 0,
    workAvgMs: 0,
    workP95Ms: 0,
    simAvgMs: 0,
    flrAvgMs: 0,
    entAvgMs: 0,
    lgtAvgMs: 0,
    hudAvgMs: 0,
    backingW: 0,
    backingH: 0,
    renderScale: 1,
    dpr: 1,
    resizes: 0,
    resizesPerSec: 0,
    atlasW: 0,
    atlasH: 0,
    floorW: 0,
    floorH: 0,
  };

  private line1 = '';
  private line2 = '';
  private line3 = '';

  constructor(initialEnabled = false) {
    this.enabled = Boolean(initialEnabled);
    this.snapshot.enabled = this.enabled;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.enabled === next) return;
    this.enabled = next;
    this.snapshot.enabled = next;
    this.lastRefreshMs = -Infinity;
  }

  recordResize(nowMs: number): void {
    this.totalResizes += 1;
    this.resizeTimes.push(nowMs);
    if (this.resizeTimes.length > 64) {
      this.resizeTimes.splice(0, this.resizeTimes.length - 64);
    }
  }

  getTotalResizes(): number {
    return this.totalResizes;
  }

  recordFrame(sample: PerfFrameSample, meta: PerfFrameMeta): void {
    const idx = this.writeIdx;
    this.rafBuf[idx] = sample.rafMs;
    this.workBuf[idx] = sample.workMs;
    this.simBuf[idx] = sample.simMs;
    this.flrBuf[idx] = sample.flrMs;
    this.entBuf[idx] = sample.entMs;
    this.lgtBuf[idx] = sample.lgtMs;
    this.hudBuf[idx] = sample.hudMs;
    this.writeIdx = (idx + 1) % RING_CAPACITY;
    if (this.count < RING_CAPACITY) {
      this.count += 1;
    }

    if (sample.nowMs - this.lastRefreshMs >= DISPLAY_REFRESH_MS) {
      this.lastRefreshMs = sample.nowMs;
      this.computeSnapshot(sample.nowMs, meta);
    }
  }

  getSnapshot(nowMs: number, meta: PerfFrameMeta): PerfSnapshot {
    this.computeSnapshot(nowMs, meta);
    return { ...this.snapshot };
  }

  private avgOf(buf: Float64Array, n: number): number {
    if (n <= 0) return 0;
    let sum = 0;
    for (let i = 0; i < n; i++) sum += buf[i]!;
    return sum / n;
  }

  private p95Of(buf: Float64Array, n: number): number {
    if (n <= 0) return 0;
    for (let i = 0; i < n; i++) {
      this.sortScratch[i] = buf[i]!;
    }
    const slice = this.sortScratch.subarray(0, n);
    slice.sort();
    const pos = Math.min(n - 1, Math.floor(n * 0.95));
    return slice[pos]!;
  }

  private computeSnapshot(nowMs: number, meta: PerfFrameMeta): void {
    const n = this.count;
    const cutoff = nowMs - RESIZE_WINDOW_MS;
    while (this.resizeTimes.length > 0 && this.resizeTimes[0]! < cutoff) {
      this.resizeTimes.shift();
    }
    const resizesPerSec = this.resizeTimes.length / (RESIZE_WINDOW_MS / 1000);

    const rafAvgMs = round2(this.avgOf(this.rafBuf, n));
    const rafP95Ms = round2(this.p95Of(this.rafBuf, n));
    const workAvgMs = round2(this.avgOf(this.workBuf, n));
    const workP95Ms = round2(this.p95Of(this.workBuf, n));
    const simAvgMs = round2(this.avgOf(this.simBuf, n));
    const flrAvgMs = round2(this.avgOf(this.flrBuf, n));
    const entAvgMs = round2(this.avgOf(this.entBuf, n));
    const lgtAvgMs = round2(this.avgOf(this.lgtBuf, n));
    const hudAvgMs = round2(this.avgOf(this.hudBuf, n));

    this.snapshot = {
      enabled: this.enabled,
      fps: Math.round(meta.fps),
      simHz: Math.round(meta.simHz),
      rafAvgMs,
      rafP95Ms,
      workAvgMs,
      workP95Ms,
      simAvgMs,
      flrAvgMs,
      entAvgMs,
      lgtAvgMs,
      hudAvgMs,
      backingW: meta.backingW,
      backingH: meta.backingH,
      renderScale: meta.renderScale,
      dpr: round2(meta.dpr),
      resizes: this.totalResizes,
      resizesPerSec: round2(resizesPerSec),
      atlasW: meta.atlasW,
      atlasH: meta.atlasH,
      floorW: meta.floorW,
      floorH: meta.floorH,
    };

    const s = this.snapshot;
    this.line1 = `FPS ${s.fps} · ${s.simHz}Hz · raf ${round1(s.rafAvgMs)}ms · wrk ${round1(s.workAvgMs)}/${round1(s.workP95Ms)}ms`;
    this.line2 = `sim ${round1(s.simAvgMs)} flr ${round1(s.flrAvgMs)} ent ${round1(s.entAvgMs)} lgt ${round1(s.lgtAvgMs)} hud ${round1(s.hudAvgMs)}`;
    this.line3 = `${s.backingW}x${s.backingH} (${s.renderScale}x dpr${round1(s.dpr)}) rsz:${s.resizes} atl:${s.atlasW}x${s.atlasH}`;
  }

  /**
   * Draws a compact 3-line monospace perf strip directly onto the backing canvas.
   * Hidden completely when disabled (zero draw calls, zero DOM overhead).
   */
  renderOverlay(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    backingW: number,
    backingH: number,
  ): void {
    if (!this.enabled || !this.line1) return;
    if (typeof ctx.fillText !== 'function') return;

    const scale = Math.max(1, backingH / 240);
    const fontPx = Math.max(8, Math.min(13, Math.round(7.5 * scale)));
    const lineH = fontPx + Math.max(2, Math.round(2 * scale));
    const padX = Math.max(4, Math.round(4 * scale));
    const padY = Math.max(3, Math.round(3 * scale));

    ctx.save();
    if (typeof ctx.setTransform === 'function') {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.font = `bold ${fontPx}px ui-monospace, SFMono-Regular, Consolas, monospace`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';

    const measure = (txt: string): number => {
      if (typeof ctx.measureText === 'function') {
        return Math.ceil(ctx.measureText(txt).width);
      }
      return Math.ceil(txt.length * fontPx * 0.62);
    };
    const maxLineW = Math.max(measure(this.line1), measure(this.line2), measure(this.line3));
    const boxW = Math.min(backingW - 4, maxLineW + padX * 2);
    const boxH = lineH * 3 + padY * 2;
    const bx = Math.max(2, Math.round((backingW - boxW) * 0.5));
    const by = Math.max(2, backingH - boxH - Math.max(2, Math.round(2 * scale)));

    ctx.fillStyle = 'rgba(8, 6, 14, 0.84)';
    ctx.fillRect(bx, by, boxW, boxH);
    ctx.fillStyle = this.snapshot.fps >= 55 ? '#52e864' : this.snapshot.fps >= 28 ? '#ffe047' : '#ff4d57';
    ctx.fillRect(bx, by, boxW, Math.max(1, Math.round(scale * 0.6)));
    ctx.fillRect(bx, by + boxH - 1, boxW, 1);

    const tx = bx + padX;
    let ty = by + padY;
    ctx.fillStyle = '#f2f0fa';
    ctx.fillText(this.line1, tx, ty);
    ty += lineH;
    ctx.fillStyle = '#8ef0a8';
    ctx.fillText(this.line2, tx, ty);
    ty += lineH;
    ctx.fillStyle = '#a8c6ff';
    ctx.fillText(this.line3, tx, ty);
    ctx.restore();
  }
}
