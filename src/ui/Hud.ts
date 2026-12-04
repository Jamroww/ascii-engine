export interface HudState {
  health: number;
  maxHealth: number;
  stamina: number;
  maxStamina: number;
  /** 0..1 */
  corruption: number;
  /** 0..1 */
  virtue: number;
  /** Blight Dash unlock (label/colour switch). */
  dashUnlocked: boolean;
  dashReady: boolean;
  /** 0..1 */
  dashCooldownFraction: number;
  dashCooldownSeconds: number;
  radiantUnlocked: boolean;
  radiantReady: boolean;
  /** 0..1 */
  radiantCooldownFraction: number;
  radiantCooldownSeconds: number;
  parryReady: boolean;
  /** 0..1 */
  parryCooldownFraction: number;
  parryCooldownSeconds: number;
  /** Flask charges remaining this attempt. */
  flaskCharges: number;
  flaskMax: number;
  /** Boss bar (top-center) — visible only while in aggro range of the boss. */
  bossVisible: boolean;
  bossName: string;
  bossSubtitle: string;
  /** 0..1 */
  bossHpFraction: number;
}

const PORTRAIT_SIZE = 64;
const TOAST_DURATION_MS = 3200;
const FLASH_DURATION_MS = 1600;
/** Discrete segments the vitals meters snap to (chunky stepped pixel bars). */
const BAR_SEGMENTS = 16;

// Pixelated Heart + Boot badges paired with the HP / Stamina meters.
const HEART_ICON = `
  <svg class="hud-stat__icon" viewBox="0 0 10 10" shape-rendering="crispEdges" aria-hidden="true">
    <path d="M5 9 L1 5 L1 3 Q1 1 3 1 Q4 1 5 2 Q6 1 7 1 Q9 1 9 3 L9 5 Z" fill="currentColor"/>
  </svg>
`;

const BOOT_ICON = `
  <svg class="hud-stat__icon" viewBox="0 0 10 10" shape-rendering="crispEdges" aria-hidden="true">
    <path d="M1 9 L1 6 L3 6 L3 3 L7 3 L9 5 L9 7 L7 7 L7 9 Z" fill="currentColor"/>
  </svg>
`;

// Inline crisp pixelated rock-and-root frame drawn behind the sidebar content.
// A craggy dark-slate backing hugs the upper compartments while a winding
// gnarled root (with tiny leaves) runs down the right edge and tapers toward
// the bottom-left, leaving the lower viewport open.
const FRAME_SVG = `
  <svg class="hud-frame" viewBox="0 0 200 740" preserveAspectRatio="none" aria-hidden="true">
    <path class="hud-frame__slate" d="M4 4 H192 V100 H186 V156 H192 V212 H184 V268 H190 V324 H178 V380 H164 V432 H142 V478 H114 V516 H82 V548 H48 V576 H16 V596 H6 V606 H4 Z" />
    <path class="hud-frame__slate-lite" d="M12 26 H168 V56 H160 V74 H168 V88 H12 Z" />
    <path class="hud-frame__slate-lite" d="M16 148 H150 V172 H16 Z" />
    <path class="hud-frame__slate-lite" d="M14 300 H142 V324 H14 Z" />
    <path class="hud-frame__root" d="M192 8 L176 42 L182 82 L168 120 L174 160 L160 200 L166 242 L152 284 L158 324 L140 362 L120 398 L96 430 L70 458 L44 484 L22 508 L10 532 L6 544" />
    <path class="hud-frame__root-hi" d="M190 12 L174 44 L180 84 L166 122 L172 162 L158 202 L164 244 L150 286 L156 326 L138 364 L118 400 L94 432 L68 460 L42 486 L20 510 L8 534" />
    <path class="hud-frame__twig" d="M168 120 L146 112 L128 116" />
    <path class="hud-frame__twig" d="M152 284 L132 292 L114 286" />
    <path class="hud-frame__twig" d="M120 398 L140 408 L158 404" />
    <path class="hud-frame__twig" d="M44 484 L26 490 L14 486" />
    <g class="hud-frame__leaf" fill="#4a6b3a">
      <path d="M146 112 l5 -4 l5 4 l-5 4 z" />
      <path d="M128 116 l4 -3 l4 3 l-4 3 z" />
      <path d="M132 292 l4 -3 l4 3 l-4 3 z" />
      <path d="M114 286 l3 -3 l3 3 l-3 3 z" />
      <path d="M140 408 l4 -3 l4 3 l-4 3 z" />
      <path d="M26 490 l4 -3 l4 3 l-4 3 z" />
      <path d="M70 458 l3 -3 l3 3 l-3 3 z" />
    </g>
  </svg>
`;

export class Hud {
  public readonly element: HTMLDivElement;

  private readonly portraitCtx: CanvasRenderingContext2D;
  private readonly portraitImage: ImageData;

  private readonly healthFill: HTMLDivElement;
  private readonly staminaFill: HTMLDivElement;
  private readonly corruptionFill: HTMLDivElement;
  private readonly virtueFill: HTMLDivElement;

  private readonly healthValue: HTMLSpanElement;
  private readonly staminaValue: HTMLSpanElement;
  private readonly corruptionValue: HTMLSpanElement;
  private readonly virtueValue: HTMLSpanElement;

  private readonly toastEl: HTMLDivElement;
  private readonly interactEl: HTMLDivElement;

  private readonly dashBadge: HTMLDivElement;
  private readonly dashSweep: HTMLDivElement;
  private readonly dashName: HTMLSpanElement;
  private readonly dashState: HTMLSpanElement;

  private readonly burstBadge: HTMLDivElement;
  private readonly burstSweep: HTMLDivElement;
  private readonly burstState: HTMLSpanElement;

  private readonly parryBadge: HTMLDivElement;
  private readonly parrySweep: HTMLDivElement;
  private readonly parryState: HTMLSpanElement;

  private readonly flaskBadge: HTMLDivElement;
  private readonly flaskState: HTMLSpanElement;

  private readonly bossBar: HTMLDivElement;
  private readonly bossName: HTMLSpanElement;
  private readonly bossSub: HTMLSpanElement;
  private readonly bossFill: HTMLDivElement;

  private readonly inventoryButton: HTMLButtonElement;

  private toastTimer: number | null = null;
  private flashTimer: number | null = null;
  private inventoryHandler: (() => void) | null = null;

  // Dirty-check caches to eliminate 60 Hz DOM layout/style thrashing when values haven't changed.
  private lastHealthStep = -1;
  private lastStaminaStep = -1;
  private lastCorruptionStep = -1;
  private lastVirtueStep = -1;
  private lastBossStep = -1;
  private lastHealthPct = -1;
  private lastStaminaVal = -1;
  private lastCorruptionVal = -1;
  private lastVirtueVal = -1;
  private lastHealthLow = false;
  private lastStaminaLow = false;
  private lastDashUnlocked: boolean | null = null;
  private lastBurstUnlocked: boolean | null = null;
  private lastDashSweep = -1;
  private lastDashState = '';
  private lastBurstSweep = -1;
  private lastBurstState = '';
  private lastParrySweep = -1;
  private lastParryState = '';
  private lastFlaskText = '';
  private lastFlaskEmpty: boolean | null = null;
  private lastBossVisible: boolean | null = null;
  private lastBossName = '';
  private lastBossSub = '';
  private lastInteractText: string | null = null;

  constructor(container: HTMLElement) {
    this.element = document.createElement('div');
    this.element.className = 'hud';
    this.element.innerHTML = `
      <div class="hud-toast"></div>
      <div class="hud-interact" hidden></div>
      <div class="hud-bossbar" hidden>
        <div class="hud-bossbar__title"><span class="hud-bossbar__name"></span><span class="hud-bossbar__sub"></span></div>
        <div class="hud-bossbar__meter"><div class="hud-bossbar__fill"></div></div>
      </div>
      <div class="hud-panel">
        ${FRAME_SVG}
        <div class="hud-panel__inner">
          <div class="hud-panel__title">WILTED<br />FLOWER</div>

          <div class="hud-well hud-well--portrait">
            <div class="hud-well__heading">TRAVELER</div>
            <div class="hud-portrait-frame">
              <span class="hud-rivet hud-rivet--tl"></span>
              <span class="hud-rivet hud-rivet--tr"></span>
              <span class="hud-rivet hud-rivet--bl"></span>
              <span class="hud-rivet hud-rivet--br"></span>
              <canvas class="hud-portrait" width="${PORTRAIT_SIZE}" height="${PORTRAIT_SIZE}"></canvas>
            </div>
          </div>

          <div class="hud-well hud-well--vitals">
            <div class="hud-well__heading">VITALS</div>
            <div class="hud-stat hud-stat--health">
              <div class="hud-stat__row">
                <span class="hud-stat__badge hud-stat__badge--heart">${HEART_ICON}</span>
                <span class="hud-stat__label">HP</span>
                <span class="hud-stat__value hud-stat__value--health">100%</span>
              </div>
              <div class="hud-meter"><div class="hud-meter__fill hud-meter__fill--health"></div></div>
            </div>
            <div class="hud-stat hud-stat--stamina">
              <div class="hud-stat__row">
                <span class="hud-stat__badge hud-stat__badge--boot">${BOOT_ICON}</span>
                <span class="hud-stat__label">ST</span>
                <span class="hud-stat__value hud-stat__value--stamina">200</span>
              </div>
              <div class="hud-meter"><div class="hud-meter__fill hud-meter__fill--stamina"></div></div>
            </div>
            <div class="hud-stat hud-stat--corruption">
              <div class="hud-stat__row">
                <span class="hud-stat__label">CR</span>
                <span class="hud-stat__value hud-stat__value--corruption">0</span>
              </div>
              <div class="hud-meter"><div class="hud-meter__fill hud-meter__fill--corruption"></div></div>
            </div>
            <div class="hud-stat hud-stat--virtue">
              <div class="hud-stat__row">
                <span class="hud-stat__label">VR</span>
                <span class="hud-stat__value hud-stat__value--virtue">0</span>
              </div>
              <div class="hud-meter"><div class="hud-meter__fill hud-meter__fill--virtue"></div></div>
            </div>
          </div>

          <div class="hud-well hud-well--abilities">
            <div class="hud-well__heading">ABILITIES</div>
            <div class="hud-ability hud-ability--dash">
              <div class="hud-ability__sweep"></div>
              <div class="hud-ability__row">
                <span class="hud-ability__key">[SPC]</span>
                <span class="hud-ability__name hud-ability__name--dash">Dash</span>
              </div>
              <div class="hud-ability__state hud-ability__state--dash">RDY</div>
            </div>
            <div class="hud-ability hud-ability--burst">
              <div class="hud-ability__sweep"></div>
              <div class="hud-ability__row">
                <span class="hud-ability__key">[Q]</span>
                <span class="hud-ability__name">Radiant Burst</span>
              </div>
              <div class="hud-ability__state hud-ability__state--burst">RDY</div>
            </div>
            <div class="hud-ability hud-ability--parry">
              <div class="hud-ability__sweep"></div>
              <div class="hud-ability__row">
                <span class="hud-ability__key">[RMB]</span>
                <span class="hud-ability__name">Parry</span>
              </div>
              <div class="hud-ability__state hud-ability__state--parry">RDY</div>
            </div>
            <div class="hud-ability hud-ability--flask">
              <div class="hud-ability__row">
                <span class="hud-ability__key">[R]</span>
                <span class="hud-ability__name">Flask</span>
              </div>
              <div class="hud-ability__state hud-ability__state--flask">3/3</div>
            </div>
            <button class="hud-ability hud-inventory-button" type="button">
              <div class="hud-ability__row">
                <span class="hud-ability__key">[I]</span>
                <span class="hud-ability__name">Gear / Quests</span>
              </div>
              <div class="hud-ability__state hud-ability__state--inventory">OPEN</div>
            </button>
          </div>
        </div>
      </div>
    `;
    container.appendChild(this.element);

    const canvas = this.element.querySelector('.hud-portrait') as HTMLCanvasElement;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Failed to acquire 2D context for HUD portrait');
    }
    this.portraitCtx = ctx;
    this.portraitImage = ctx.createImageData(PORTRAIT_SIZE, PORTRAIT_SIZE);

    this.healthFill = this.element.querySelector('.hud-meter__fill--health') as HTMLDivElement;
    this.staminaFill = this.element.querySelector('.hud-meter__fill--stamina') as HTMLDivElement;
    this.corruptionFill = this.element.querySelector('.hud-meter__fill--corruption') as HTMLDivElement;
    this.virtueFill = this.element.querySelector('.hud-meter__fill--virtue') as HTMLDivElement;

    this.healthValue = this.element.querySelector('.hud-stat__value--health') as HTMLSpanElement;
    this.staminaValue = this.element.querySelector('.hud-stat__value--stamina') as HTMLSpanElement;
    this.corruptionValue = this.element.querySelector('.hud-stat__value--corruption') as HTMLSpanElement;
    this.virtueValue = this.element.querySelector('.hud-stat__value--virtue') as HTMLSpanElement;

    this.toastEl = this.element.querySelector('.hud-toast') as HTMLDivElement;
    this.interactEl = this.element.querySelector('.hud-interact') as HTMLDivElement;

    this.dashBadge = this.element.querySelector('.hud-ability--dash') as HTMLDivElement;
    this.dashSweep = this.dashBadge.querySelector('.hud-ability__sweep') as HTMLDivElement;
    this.dashName = this.dashBadge.querySelector('.hud-ability__name--dash') as HTMLSpanElement;
    this.dashState = this.dashBadge.querySelector('.hud-ability__state--dash') as HTMLSpanElement;

    this.burstBadge = this.element.querySelector('.hud-ability--burst') as HTMLDivElement;
    this.burstSweep = this.burstBadge.querySelector('.hud-ability__sweep') as HTMLDivElement;
    this.burstState = this.burstBadge.querySelector('.hud-ability__state--burst') as HTMLSpanElement;

    this.parryBadge = this.element.querySelector('.hud-ability--parry') as HTMLDivElement;
    this.parrySweep = this.parryBadge.querySelector('.hud-ability__sweep') as HTMLDivElement;
    this.parryState = this.parryBadge.querySelector('.hud-ability__state--parry') as HTMLSpanElement;

    this.flaskBadge = this.element.querySelector('.hud-ability--flask') as HTMLDivElement;
    this.flaskState = this.flaskBadge.querySelector('.hud-ability__state--flask') as HTMLSpanElement;

    this.bossBar = this.element.querySelector('.hud-bossbar') as HTMLDivElement;
    this.bossName = this.element.querySelector('.hud-bossbar__name') as HTMLSpanElement;
    this.bossSub = this.element.querySelector('.hud-bossbar__sub') as HTMLSpanElement;
    this.bossFill = this.element.querySelector('.hud-bossbar__fill') as HTMLDivElement;

    this.inventoryButton = this.element.querySelector('.hud-inventory-button') as HTMLButtonElement;
    this.inventoryButton.addEventListener('click', () => this.inventoryHandler?.());
  }

  /** Wire the sidebar [I] button to the engine's inventory toggle. */
  public setInventoryHandler(handler: () => void): void {
    this.inventoryHandler = handler;
  }

  /** Briefly flash the [I] button when a quest updates. */
  public flashInventoryButton(): void {
    this.inventoryButton.classList.add('is-flashing');
    if (this.flashTimer !== null) window.clearTimeout(this.flashTimer);
    this.flashTimer = window.setTimeout(() => {
      this.inventoryButton.classList.remove('is-flashing');
      this.flashTimer = null;
    }, FLASH_DURATION_MS);
  }

  /** Show/hide the full HUD (hidden on the Start Screen and Death Screen). */
  public setVisible(visible: boolean): void {
    this.element.hidden = !visible;
  }

  public update(state: HudState): void {
    const healthFrac = state.maxHealth > 0 ? state.health / state.maxHealth : 0;
    const staminaFrac = state.maxStamina > 0 ? state.stamina / state.maxStamina : 0;

    const hStep = this.quantizeBarStep(healthFrac);
    if (hStep !== this.lastHealthStep) {
      this.lastHealthStep = hStep;
      this.healthFill.style.width = `${(hStep / BAR_SEGMENTS) * 100}%`;
    }
    const sStep = this.quantizeBarStep(staminaFrac);
    if (sStep !== this.lastStaminaStep) {
      this.lastStaminaStep = sStep;
      this.staminaFill.style.width = `${(sStep / BAR_SEGMENTS) * 100}%`;
    }
    const cStep = this.quantizeBarStep(state.corruption);
    if (cStep !== this.lastCorruptionStep) {
      this.lastCorruptionStep = cStep;
      this.corruptionFill.style.width = `${(cStep / BAR_SEGMENTS) * 100}%`;
    }
    const vStep = this.quantizeBarStep(state.virtue);
    if (vStep !== this.lastVirtueStep) {
      this.lastVirtueStep = vStep;
      this.virtueFill.style.width = `${(vStep / BAR_SEGMENTS) * 100}%`;
    }

    const hPct = Math.round(healthFrac * 100);
    if (hPct !== this.lastHealthPct) {
      this.lastHealthPct = hPct;
      this.healthValue.textContent = `${hPct}%`;
    }
    const sVal = Math.round(state.stamina);
    if (sVal !== this.lastStaminaVal) {
      this.lastStaminaVal = sVal;
      this.staminaValue.textContent = `${sVal}`;
    }
    const cVal = Math.round(state.corruption * 100);
    if (cVal !== this.lastCorruptionVal) {
      this.lastCorruptionVal = cVal;
      this.corruptionValue.textContent = `${cVal}`;
    }
    const vVal = Math.round(state.virtue * 100);
    if (vVal !== this.lastVirtueVal) {
      this.lastVirtueVal = vVal;
      this.virtueValue.textContent = `${vVal}`;
    }

    const hLow = healthFrac < 0.3;
    if (hLow !== this.lastHealthLow) {
      this.lastHealthLow = hLow;
      this.healthFill.classList.toggle('is-low', hLow);
    }
    const sLow = staminaFrac < 0.2;
    if (sLow !== this.lastStaminaLow) {
      this.lastStaminaLow = sLow;
      this.staminaFill.classList.toggle('is-low', sLow);
    }

    // Dash plate: name switches to Blight Dash once unlocked.
    if (state.dashUnlocked !== this.lastDashUnlocked) {
      this.lastDashUnlocked = state.dashUnlocked;
      this.dashName.textContent = state.dashUnlocked ? 'Blight Dash' : 'Dash';
      this.dashBadge.classList.toggle('is-unlocked', state.dashUnlocked);
    }
    const dashSweepPct = Math.round(Math.max(0, Math.min(1, state.dashCooldownFraction)) * 100);
    const dashLabel = state.dashReady ? 'RDY' : `${state.dashCooldownSeconds.toFixed(1)}s`;
    if (dashSweepPct !== this.lastDashSweep) {
      this.lastDashSweep = dashSweepPct;
      this.dashSweep.style.width = `${dashSweepPct}%`;
    }
    if (dashLabel !== this.lastDashState) {
      this.lastDashState = dashLabel;
      this.dashState.textContent = dashLabel;
      this.dashBadge.classList.toggle('is-on-cooldown', !state.dashReady);
      this.dashState.classList.toggle('is-ready', state.dashReady);
    }

    // Radiant Burst plate: dimmed until virtue unlocks it.
    if (state.radiantUnlocked !== this.lastBurstUnlocked) {
      this.lastBurstUnlocked = state.radiantUnlocked;
      this.burstBadge.classList.toggle('is-unlocked', state.radiantUnlocked);
    }
    if (state.radiantUnlocked) {
      const burstSweepPct = Math.round(Math.max(0, Math.min(1, state.radiantCooldownFraction)) * 100);
      const burstLabel = state.radiantReady ? 'RDY' : `${state.radiantCooldownSeconds.toFixed(1)}s`;
      if (burstSweepPct !== this.lastBurstSweep) {
        this.lastBurstSweep = burstSweepPct;
        this.burstSweep.style.width = `${burstSweepPct}%`;
      }
      if (burstLabel !== this.lastBurstState) {
        this.lastBurstState = burstLabel;
        this.burstState.textContent = burstLabel;
        this.burstBadge.classList.toggle('is-on-cooldown', !state.radiantReady);
        this.burstState.classList.toggle('is-ready', state.radiantReady);
      }
    } else if (this.lastBurstState !== 'LOCKED') {
      this.lastBurstSweep = 0;
      this.lastBurstState = 'LOCKED';
      this.burstSweep.style.width = '0%';
      this.burstBadge.classList.remove('is-on-cooldown');
      this.burstState.textContent = 'LOCKED';
      this.burstState.classList.remove('is-ready');
    }

    // Parry plate: always unlocked, gated only by its cooldown.
    const parrySweepPct = Math.round(Math.max(0, Math.min(1, state.parryCooldownFraction)) * 100);
    const parryLabel = state.parryReady ? 'RDY' : `${state.parryCooldownSeconds.toFixed(1)}s`;
    if (parrySweepPct !== this.lastParrySweep) {
      this.lastParrySweep = parrySweepPct;
      this.parrySweep.style.width = `${parrySweepPct}%`;
    }
    if (parryLabel !== this.lastParryState) {
      this.lastParryState = parryLabel;
      this.parryState.textContent = parryLabel;
      this.parryBadge.classList.toggle('is-on-cooldown', !state.parryReady);
      this.parryState.classList.toggle('is-ready', state.parryReady);
    }

    // Flask plate: shows remaining charges, dimmed when empty.
    const flaskEmpty = state.flaskCharges <= 0;
    const flaskText = `${state.flaskCharges}/${state.flaskMax}`;
    if (flaskText !== this.lastFlaskText) {
      this.lastFlaskText = flaskText;
      this.flaskState.textContent = flaskText;
    }
    if (flaskEmpty !== this.lastFlaskEmpty) {
      this.lastFlaskEmpty = flaskEmpty;
      this.flaskBadge.classList.toggle('is-empty', flaskEmpty);
    }

    // Boss bar (top-center, Doom-styled monochrome).
    if (state.bossVisible !== this.lastBossVisible) {
      this.lastBossVisible = state.bossVisible;
      this.bossBar.hidden = !state.bossVisible;
    }
    if (state.bossVisible) {
      if (state.bossName !== this.lastBossName) {
        this.lastBossName = state.bossName;
        this.bossName.textContent = state.bossName;
      }
      if (state.bossSubtitle !== this.lastBossSub) {
        this.lastBossSub = state.bossSubtitle;
        this.bossSub.textContent = state.bossSubtitle;
      }
      const bStep = this.quantizeBarStep(state.bossHpFraction);
      if (bStep !== this.lastBossStep) {
        this.lastBossStep = bStep;
        this.bossFill.style.width = `${(bStep / BAR_SEGMENTS) * 100}%`;
      }
    }
  }

  /** Show a transient banner near the top of the screen. */
  public showToast(text: string): void {
    this.toastEl.textContent = text;
    this.toastEl.classList.add('is-visible');
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.remove('is-visible');
      this.toastTimer = null;
    }, TOAST_DURATION_MS);
  }

  /** Bottom-center contextual prompt; pass null to hide it. */
  public setInteractPrompt(text: string | null): void {
    if (text === this.lastInteractText) return;
    this.lastInteractText = text;
    if (text) {
      this.interactEl.textContent = text;
      this.interactEl.hidden = false;
    } else {
      this.interactEl.hidden = true;
    }
  }

  public drawPortrait(pixels: Uint8Array): void {
    // gl.readPixels is bottom-up; flip rows in-place with zero subarray allocations.
    const rowBytes = PORTRAIT_SIZE * 4;
    const data = this.portraitImage.data;
    for (let y = 0; y < PORTRAIT_SIZE; y++) {
      const srcBase = (PORTRAIT_SIZE - 1 - y) * rowBytes;
      const dstBase = y * rowBytes;
      for (let i = 0; i < rowBytes; i++) {
        data[dstBase + i] = pixels[srcBase + i];
      }
    }
    this.portraitCtx.putImageData(this.portraitImage, 0, 0);
  }

  public dispose(): void {
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    if (this.flashTimer !== null) window.clearTimeout(this.flashTimer);
    this.element.remove();
  }

  private quantizeBarStep(fraction: number): number {
    const clamped = Math.max(0, Math.min(1, fraction));
    return Math.round(clamped * BAR_SEGMENTS);
  }
}
