import type { AreaCode, DebugBridge } from '@/contracts';

export interface PlaytestOverlayOptions {
  onVisibilityChange?: (visible: boolean) => void;
}

export interface WarpEntry {
  label: string;
  area: AreaCode;
  loop?: number;
}

interface WeaponChoice {
  id: string;
  label: string;
}

export const ZONE_AND_BOSS_WARPS: readonly WarpEntry[] = [
  { label: '1-1 Desert', area: '1-1', loop: 0 },
  { label: '1-3 Big Bandit', area: '1-3', loop: 0 },
  { label: '2-1 Sewers', area: '2-1', loop: 0 },
  { label: '3-1 Scrapyard', area: '3-1', loop: 0 },
  { label: '3-3 Big Dog', area: '3-3', loop: 0 },
  { label: '4-1 Caves', area: '4-1', loop: 0 },
  { label: '5-1 Frozen City', area: '5-1', loop: 0 },
  { label: "5-3 Lil' Hunter", area: '5-3', loop: 0 },
  { label: '6-1 Labs', area: '6-1', loop: 0 },
  { label: '7-1 Palace', area: '7-1', loop: 0 },
  { label: '7-3 Throne', area: '7-3', loop: 0 },
  { label: 'Loop 1', area: '1-1', loop: 1 },
];

export const SECRET_WARPS: readonly WarpEntry[] = [
  { label: 'Oasis', area: '1-?' },
  { label: 'Pizza Sewers', area: '2-?' },
  { label: "Y.V.'s Mansion", area: '3-?' },
  { label: 'Crib', area: '$$$' },
  { label: 'Jungle', area: '5-?' },
  { label: 'HQ', area: 'hq-1', loop: 1 },
];

const QUICK_WEAPONS: readonly WeaponChoice[] = [
  { id: 'revolver', label: 'Revolver' },
  { id: 'auto_shotgun', label: 'Auto Shotgun' },
  { id: 'assault_rifle', label: 'Assault Rifle' },
  { id: 'crossbow', label: 'Crossbow' },
  { id: 'wrench', label: 'Wrench' },
  { id: 'laser_rifle', label: 'Laser Rifle' },
  { id: 'grenade_launcher', label: 'Grenade Launcher' },
  { id: 'plasma_rifle', label: 'Plasma Rifle' },
  { id: 'super_plasma_cannon', label: 'Super Plasma Cannon' },
];

const SWALLOWED_EVENTS = [
  'pointerdown',
  'pointerup',
  'pointermove',
  'mousedown',
  'mouseup',
  'mousemove',
  'click',
  'dblclick',
  'contextmenu',
  'wheel',
  'touchstart',
  'touchmove',
  'touchend',
] as const;

/**
 * Standard collapsible Krunked `F9` Playtest Drawer.
 * - Available anytime on `F9` (no `?debug=1` flag required).
 * - Unmounted completely when closed (zero DOM clutter and zero background timer overhead).
 * - Pauses simulation via `onVisibilityChange`, stops input propagation so clicks never fire
 *   weapons underneath, and closes cleanly on `F9` or `Esc`.
 * - Reuses `window.__NT_DEBUG__` (`DebugBridge`) exclusively without duplicating sim logic.
 */
export class DevPlaytestOverlay {
  private readonly bridge: DebugBridge;
  private readonly onVisibilityChange?: (visible: boolean) => void;
  private root: HTMLDivElement | null = null;
  private statusEl: HTMLPreElement | null = null;
  private godBtn: HTMLButtonElement | null = null;
  private infAmmoBtn: HTMLButtonElement | null = null;
  private perfBtn: HTMLButtonElement | null = null;
  private weaponSelect: HTMLSelectElement | null = null;
  private selectedWeaponId = QUICK_WEAPONS[0]!.id;
  private visible = false;
  private mounted = false;
  private timerId: number | null = null;

  private boundKeyDown = (e: KeyboardEvent): void => {
    if (e.code === 'F9') {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      this.setVisible(!this.visible);
      return;
    }
    if (this.visible && e.code === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      this.setVisible(false);
    }
  };

  constructor(bridge: DebugBridge, options: PlaytestOverlayOptions = {}) {
    this.bridge = bridge;
    this.onVisibilityChange = options.onVisibilityChange;
  }

  mount(): void {
    if (this.mounted || typeof document === 'undefined' || typeof window === 'undefined') return;
    this.mounted = true;
    // Capture phase guarantees F9 / Esc close the drawer cleanly before game InputManager latches them
    window.addEventListener('keydown', this.boundKeyDown, true);
  }

  isVisible(): boolean {
    return this.visible;
  }

  setVisible(show: boolean): void {
    const next = Boolean(show);
    if (this.visible === next) return;
    this.visible = next;

    if (next) {
      this.attachDom();
      this.refresh();
      if (typeof window !== 'undefined' && this.timerId === null) {
        this.timerId = window.setInterval(() => {
          if (this.visible) this.refresh();
        }, 200);
      }
    } else {
      this.detachDom();
    }

    this.onVisibilityChange?.(next);
  }

  private ensureRunStarted(): void {
    const screen = this.bridge.getScreen();
    if (screen === 'title' || screen === 'campfire') {
      this.bridge.startRun();
    }
  }

  private attachDom(): void {
    if (this.root || typeof document === 'undefined' || !document.body) return;

    const root = document.createElement('div');
    root.id = 'nt-dev-overlay';
    root.dataset.playtestDrawer = 'open';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', 'Krunked Throne Playtest Drawer');
    root.style.cssText = [
      'position:fixed',
      'top:8px',
      'right:8px',
      'z-index:9999',
      'width:344px',
      'max-height:calc(100vh - 16px)',
      'overflow-y:auto',
      'background:rgba(12,10,16,0.94)',
      'border:2px solid #d4a63a',
      'box-shadow:0 8px 24px rgba(0,0,0,0.65)',
      'color:#f4f1e6',
      'font:11px/1.35 ui-monospace,SFMono-Regular,Consolas,monospace',
      'padding:10px',
      'box-sizing:border-box',
      'user-select:none',
      'cursor:default',
    ].join(';');

    // Prevent clicks, wheel scrolls, drags, and touch taps inside the drawer from firing underneath
    for (const evName of SWALLOWED_EVENTS) {
      root.addEventListener(evName, (e) => {
        e.stopPropagation();
      });
    }
    root.addEventListener('keydown', (e) => {
      if (e.code !== 'F9' && e.code !== 'Escape') {
        e.stopPropagation();
      }
    });

    // Header
    const header = document.createElement('div');
    header.style.cssText =
      'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;padding-bottom:6px;border-bottom:1px solid #353045;';
    const title = document.createElement('span');
    title.textContent = 'PLAYTEST DRAWER (F9)';
    title.style.cssText = 'font-weight:700;letter-spacing:0.4px;color:#ffd15c;font-size:11px;';
    const closeBtn = this.makeBtn('ESC ×', () => this.setVisible(false));
    closeBtn.setAttribute('aria-label', 'Close Playtest Drawer');
    header.append(title, closeBtn);
    root.appendChild(header);

    // Live Telemetry Readout
    const status = document.createElement('pre');
    status.id = 'nt-dev-telemetry';
    status.style.cssText =
      'margin:0 0 8px 0;white-space:pre-wrap;word-break:break-word;background:#171420;padding:7px;border:1px solid #353045;font-size:10px;line-height:1.45;color:#e6e1d3;';
    root.appendChild(status);
    this.statusEl = status;

    const addSectionTitle = (text: string): void => {
      const label = document.createElement('div');
      label.textContent = text;
      label.style.cssText =
        'color:#b5abcc;margin:8px 0 4px 0;font-size:10px;font-weight:700;letter-spacing:0.5px;';
      root.appendChild(label);
    };

    const addWarpGrid = (heading: string, entries: readonly WarpEntry[], cols: number): void => {
      addSectionTitle(heading);
      const grid = document.createElement('div');
      grid.style.cssText = `display:grid;grid-template-columns:repeat(${cols},minmax(0,1fr));gap:4px;`;
      for (const entry of entries) {
        const btn = this.makeBtn(entry.label, () => {
          this.bridge.warpArea(entry.area, entry.loop);
          this.refresh();
        });
        btn.style.textAlign = 'left';
        grid.appendChild(btn);
      }
      root.appendChild(grid);
    };

    // Zones & Bosses
    addWarpGrid('ZONES & BOSSES', ZONE_AND_BOSS_WARPS, 2);

    // Secret Areas
    addWarpGrid('SECRET AREAS', SECRET_WARPS, 3);

    // Quick Toggles & Actions
    addSectionTitle('QUICK TOGGLES & ACTIONS');
    const toggleRow = document.createElement('div');
    toggleRow.style.cssText = 'display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px;margin-bottom:4px;';
    this.godBtn = this.makeBtn('God Mode: OFF', () => {
      const cur = Boolean(this.bridge.getTelemetry().godMode);
      this.bridge.setGodMode(!cur);
      this.refresh();
    });
    this.infAmmoBtn = this.makeBtn('Infinite Ammo: OFF', () => {
      const cur = Boolean(this.bridge.getTelemetry().infiniteAmmo);
      this.bridge.setInfiniteAmmo?.(!cur);
      this.refresh();
    });
    toggleRow.append(this.godBtn, this.infAmmoBtn);
    this.perfBtn = this.makeBtn('Perf Strip: OFF', () => {
      const cur = Boolean(this.bridge.isPerfOverlayEnabled?.());
      this.bridge.setPerfOverlayEnabled?.(!cur);
      this.refresh();
    });
    this.perfBtn.style.gridColumn = 'span 2';
    toggleRow.append(this.perfBtn);
    root.appendChild(toggleRow);

    const actionCol = document.createElement('div');
    actionCol.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;';
    const clearBtn = this.makeBtn('Clear Room / Open Portal', () => {
      this.ensureRunStarted();
      this.bridge.clearEnemies();
      this.refresh();
    });
    clearBtn.style.flex = '1 1 62%';
    const healBtn = this.makeBtn('Heal Full', () => {
      this.ensureRunStarted();
      this.bridge.healFull?.();
      this.refresh();
    });
    healBtn.style.flex = '1 1 32%';
    const lvlBtn = this.makeBtn('Force Level Up (Mutation Pick)', () => {
      this.ensureRunStarted();
      this.bridge.forceLevelUp?.();
      const nextScreen = this.bridge.getScreen();
      if (nextScreen === 'mutation_select' || nextScreen === 'ultra_select') {
        this.setVisible(false);
        return;
      }
      this.refresh();
    });
    lvlBtn.style.flex = '1 1 100%';
    actionCol.append(clearBtn, healBtn, lvlBtn);
    root.appendChild(actionCol);

    // Equip Weapon selector
    addSectionTitle('EQUIP WEAPON');
    const wepRow = document.createElement('div');
    wepRow.style.cssText = 'display:flex;gap:4px;align-items:stretch;';
    const select = document.createElement('select');
    select.id = 'nt-dev-weapon-select';
    select.setAttribute('aria-label', 'Equip Weapon');
    select.style.cssText =
      'flex:1;min-width:0;background:#1c1828;color:#f4f1e6;border:1px solid #595070;padding:3px 5px;font:10px ui-monospace,SFMono-Regular,Consolas,monospace;cursor:pointer;';
    for (const w of QUICK_WEAPONS) {
      const opt = document.createElement('option');
      opt.value = w.id;
      opt.textContent = w.label;
      if (w.id === this.selectedWeaponId) opt.selected = true;
      select.appendChild(opt);
    }
    const equipSelected = (): void => {
      this.selectedWeaponId = select.value;
      this.ensureRunStarted();
      const activeSlot = this.bridge.getTelemetry().activeSlot;
      this.bridge.giveWeapon(this.selectedWeaponId, activeSlot);
      this.refresh();
    };
    select.addEventListener('change', (e) => {
      e.stopPropagation();
      equipSelected();
    });
    const equipBtn = this.makeBtn('Equip', equipSelected);
    equipBtn.style.padding = '3px 10px';
    wepRow.append(select, equipBtn);
    root.appendChild(wepRow);
    this.weaponSelect = select;

    const note = document.createElement('div');
    note.textContent = 'Sim paused while open · Press F9 or Esc to resume';
    note.style.cssText = 'margin-top:8px;color:#8a80a3;font-size:9px;text-align:center;';
    root.appendChild(note);

    document.body.appendChild(root);
    this.root = root;
  }

  private detachDom(): void {
    if (typeof window !== 'undefined' && this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    if (this.root && typeof document !== 'undefined') {
      const active = document.activeElement as HTMLElement | null;
      if (active && this.root.contains(active) && typeof active.blur === 'function') {
        active.blur();
      }
    }
    this.root?.remove();
    this.root = null;
    this.statusEl = null;
    this.godBtn = null;
    this.infAmmoBtn = null;
    this.perfBtn = null;
    this.weaponSelect = null;
  }

  private styleToggleButton(btn: HTMLButtonElement | null, label: string, active: boolean): void {
    if (!btn) return;
    btn.textContent = `${label}: ${active ? 'ON' : 'OFF'}`;
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    btn.style.background = active ? '#21472c' : '#262235';
    btn.style.borderColor = active ? '#52e864' : '#595070';
    btn.style.color = active ? '#baffc4' : '#f4f1e6';
  }

  refresh(): void {
    if (!this.statusEl) return;
    const t = this.bridge.getTelemetry();
    const assets = this.bridge.getLoadedAssets();
    const assetLabel = assets.mode === 'steam' ? 'Custom Pack' : 'Built-In';
    const seedLabel = t.seed !== undefined ? String(t.seed) : '—';
    const bossLine = t.bossId ? `${t.bossId} (${Math.ceil(t.bossHp)}/${t.bossMaxHp})` : 'none';
    const portalLine = t.portalActive ? 'OPEN' : 'closed';

    this.statusEl.textContent = [
      `Area:   ${t.areaCode} (${t.biome}) · Loop ${t.loop}`,
      `Rate:   ${t.fps} FPS / ${t.simHz} Hz sim (${t.targetFps === 0 ? 'uncapped' : `cap ${t.targetFps}`})`,
      `Assets: ${assetLabel} (${assets.sprites} spr, ${assets.sounds} snd)`,
      `Seed:   ${seedLabel}`,
      `State:  ${t.screen} · HP ${Math.ceil(t.hp)}/${t.maxHp} · LV ${t.level} (${t.rads} rads)`,
      `Room:   ${t.enemiesAlive} enemies · portal ${portalLine}`,
      `Boss:   ${bossLine}`,
      `Weapon: ${t.weapons[0]}${t.weapons[1] ? ` | ${t.weapons[1]}` : ''} (slot ${t.activeSlot + 1})`,
    ].join('\n');

    this.styleToggleButton(this.godBtn, 'God Mode', Boolean(t.godMode));
    this.styleToggleButton(this.infAmmoBtn, 'Infinite Ammo', Boolean(t.infiniteAmmo));
    this.styleToggleButton(this.perfBtn, 'Perf Strip', Boolean(this.bridge.isPerfOverlayEnabled?.()));

    if (this.weaponSelect) {
      const held = t.weapons[t.activeSlot];
      if (held && QUICK_WEAPONS.some((w) => w.id === held) && document.activeElement !== this.weaponSelect) {
        this.weaponSelect.value = held;
        this.selectedWeaponId = held;
      }
    }
  }

  destroy(): void {
    if (this.mounted && typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.boundKeyDown, true);
      this.mounted = false;
    }
    const wasVisible = this.visible;
    this.visible = false;
    this.detachDom();
    if (wasVisible) {
      this.onVisibilityChange?.(false);
    }
  }

  private makeBtn(label: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.style.cssText = [
      'background:#262235',
      'color:#f4f1e6',
      'border:1px solid #595070',
      'border-radius:2px',
      'padding:4px 6px',
      'font:10px/1.2 ui-monospace,SFMono-Regular,Consolas,monospace',
      'cursor:pointer',
      'white-space:nowrap',
      'overflow:hidden',
      'text-overflow:ellipsis',
    ].join(';');
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      onClick();
    });
    return btn;
  }
}
