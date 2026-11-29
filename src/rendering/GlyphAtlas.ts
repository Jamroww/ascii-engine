import * as THREE from 'three';
import type { GlyphAtlasConfig } from '../core/types';

/**
 * Engine V2.2 5-row specialized monospace ASCII ramps:
 * - Row 0: World structures / rocks / bark (coarse 1x)
 * - Row 1: 2x Character / Moon / High-detail reflections (26-glyph ramp)
 * - Row 2: Directional water flow & wakes (cols 0..7 = _ , - ~ / \ ( ), cols 8..25 = foam fallback)
 * - Row 3: Fine micro-ASCII ground stipple (1.5x)
 * - Row 4: Ultra-fine micro-ASCII drifting fog (2x)
 */
export const ASCII_ROWS: readonly string[] = [
  ' .:-=+*o0Q8%#MW@',
  " .',:-=+*rcunxzoO0Q8%#MW@$",
  '_,-~/\\() \u00b7.:;-~=+*o08Q#@~-',
  " .,:;'~-+o8Q",
  " .:'-~+*",
];

/** Default 26-glyph ramp (Row 1), kept exported for compatibility. */
export const DEFAULT_CHARSET = ASCII_ROWS[1];

const ATLAS_COLS = 26;
const ATLAS_TILE_W = 28;
const ATLAS_TILE_H = 40;

export class GlyphAtlas {
  public readonly texture: THREE.CanvasTexture;
  public readonly cols: number;
  public readonly rows: number;
  public readonly charset: string;
  /** Number of columns per density row (26). */
  public readonly count: number;
  private readonly charToIndex: Map<string, number> = new Map();

  constructor(config?: Partial<GlyphAtlasConfig>) {
    this.charset = config?.charset ?? DEFAULT_CHARSET;
    this.cols = config?.cols ?? ATLAS_COLS;
    this.rows = config?.rows ?? ASCII_ROWS.length;
    const tileW = config?.cellSize ?? ATLAS_TILE_W;
    const tileH = config?.cellSize ? Math.round(config.cellSize * (ATLAS_TILE_H / ATLAS_TILE_W)) : ATLAS_TILE_H;
    const fontFamily = config?.fontFamily ?? '"JetBrains Mono", "Fira Code", Consolas, monospace';

    const canvas = document.createElement('canvas');
    canvas.width = this.cols * tileW;
    canvas.height = this.rows * tileH;

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Failed to acquire 2D context for GlyphAtlas');
    }

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const baseFontPx = Math.round(tileH * (31 / 40));
    const microFontPx = Math.round(tileH * (34 / 40));

    for (let r = 0; r < this.rows; r++) {
      const ramp = ASCII_ROWS[r] ?? this.charset;
      // Ground (row 3) and micro-fog (row 4) use slightly heavier strokes so 2-3px micro cells stay legible.
      ctx.font = r >= 3 ? `700 ${microFontPx}px ${fontFamily}` : `700 ${baseFontPx}px ${fontFamily}`;

      for (let c = 0; c < this.cols; c++) {
        const idx = Math.floor((c / Math.max(1, this.cols - 1)) * (ramp.length - 1) + 0.0001);
        const ch = ramp[Math.min(ramp.length - 1, idx)];
        const linearSlot = r * this.cols + c;

        // Prefer Row 1 (26-glyph ramp) for getIndex() lookups used by WeatherLayer & BuildingLayer,
        // and fall back to any other row that contains the requested character.
        if (r === 1 || !this.charToIndex.has(ch)) {
          this.charToIndex.set(ch, linearSlot);
        }

        if (ch === ' ') continue;
        ctx.fillText(ch, c * tileW + tileW * 0.5, r * tileH + tileH * 0.53);
      }
    }

    this.count = this.cols;

    this.texture = new THREE.CanvasTexture(canvas);
    // Linear filtering without mipmaps gives smooth filmic glyph scaling with zero cross-tile bleeding.
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.magFilter = THREE.LinearFilter;
    this.texture.generateMipmaps = false;
    this.texture.wrapS = THREE.ClampToEdgeWrapping;
    this.texture.wrapT = THREE.ClampToEdgeWrapping;
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.needsUpdate = true;
  }

  public getIndex(char: string): number {
    return this.charToIndex.get(char) ?? 0;
  }

  public dispose(): void {
    this.texture.dispose();
  }
}
