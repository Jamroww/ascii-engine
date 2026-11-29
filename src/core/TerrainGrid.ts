import * as THREE from 'three';
import {
  DEFAULT_LEVEL1_GEN_CONFIG,
  generateLevel1World,
  type GeneratedLevel1World,
} from '../world/ProceduralWorldGen';

/**
 * Single source of truth for the world's terrain fields (river, blight,
 * footpath / village clearing). The same `Uint8Array` is exposed as a
 * `THREE.DataTexture` so the CPU (collision, wading, placement) and the GPU
 * (WaterLayer shader) read identical data instead of each duplicating the
 * hardcoded math.
 *
 * Channel layout (each texel is 4 bytes, RGBA):
 *   R — river signed distance field, remapped so 128 == shoreline.
 *   G — blight intensity: 0 == clean, 255 == full blight.
 *   B — footpath / village clearing mask: 0 == wild, 255 == cleared path,
 *       with 128 used for the softer village/trail clearing (no trees, but
 *       still grass/moss). See the PATH_* constants below.
 *   A — live Grass Override Paint Mask. 128 == neutral (follow the normal
 *       terrain/path/water/clearing rules). > 180 forces grass ON (paint lush
 *       grass/wheat anywhere on dry land); < 75 forces grass OFF (carve clean
 *       grass-free courtyards/plazas/trails).
 */

/** Grass override thresholds for the A channel (see GrassLayer shader). */
export const GRASS_OVERRIDE_NEUTRAL = 128;
export const GRASS_FORCE_ON_THRESHOLD = 180;
export const GRASS_FORCE_OFF_THRESHOLD = 75;

export type TerrainBrushMode =
  | 'grass_add'
  | 'grass_erase'
  | 'path'
  | 'water'
  | 'land'
  | 'blight_add'
  | 'blight_clear';

export const SDF_RANGE = 8.0;

export type TerrainChannel = 0 | 1 | 2 | 3;

// B-channel values. The footpath is the packed-earth band the player walks on;
// the village clearing + northern trail are cleared of trees but keep their
// grass/moss ground cover.
export const PATH_WILD = 0;
export const PATH_CLEARED = 128;
export const PATH_DIRT = 255;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

// --- Legacy formulas -------------------------------------------------------
// Read once from the pre-TerrainGrid code (world.ts / WaterLayer / ForestLayer)
// by bakeFromLegacy() so the Riverside Village keeps its exact shape.

const RIVER = {
  baseX: 6.5,
  curveAmpA: 3.2,
  curveFreqA: 0.14,
  curveAmpB: 1.5,
  curveFreqB: 0.07,
  halfWidthBase: 3.8,
  halfWidthAmp: 0.6,
  halfWidthFreq: 0.22,
} as const;

function riverCenterX(y: number): number {
  return (
    RIVER.baseX +
    Math.sin(y * RIVER.curveFreqA) * RIVER.curveAmpA +
    Math.cos(y * RIVER.curveFreqB) * RIVER.curveAmpB
  );
}

function riverHalfWidth(y: number): number {
  return RIVER.halfWidthBase + Math.sin(y * RIVER.halfWidthFreq) * RIVER.halfWidthAmp;
}

/** riverSDF(x, y) <= 0 means the point is inside the river channel. */
function riverSDF(x: number, y: number): number {
  return Math.abs(x - riverCenterX(y)) - riverHalfWidth(y);
}

/** Legacy footpath + village clearing mask (B channel, 0..255 byte). */
function pathMaskByte(x: number, y: number): number {
  // Winding dirt footpath leading from spawn toward the river (GroundLayer).
  const pathY = Math.sin(x * 0.55) * 1.3;
  const onPath = Math.abs(y - pathY) < 0.95 && x > -6 && x < 9;

  // Central village clearing + cottage yard (ForestLayer).
  const inVillage = Math.hypot(x + 3, y - 1) < 15.0;

  // Winding northern trail toward the upstream Blight (ForestLayer).
  const inTrail = x > -2.5 && x < 4.5 && y > 6 && y < 38;

  if (onPath) return PATH_DIRT;
  if (inVillage || inTrail) return PATH_CLEARED;
  return PATH_WILD;
}

// Legacy Act 1 topology was moved into `src/world/ProceduralWorldGen.ts` (Pass 1).

export class TerrainGrid {
  public readonly resolution: number;
  public readonly worldSize: number;
  public readonly data: Uint8Array;
  public readonly texture: THREE.DataTexture;

  /** Continuous world elevation in units (0.0 everywhere on Level 2). */
  public readonly heightMap: Float32Array;
  /** Normalized RGBA elevation texture (`R` = normalized height, LinearFilter). */
  public readonly heightTex: THREE.DataTexture;
  private readonly heightTexData: Uint8Array;
  public heightMin = 0;
  public heightMax = 1;
  public hasElevation = false;

  constructor(resolution = 512, worldSize = 128) {
    this.resolution = resolution;
    this.worldSize = worldSize;
    this.data = new Uint8Array(resolution * resolution * 4);
    this.heightMap = new Float32Array(resolution * resolution);
    this.heightTexData = new Uint8Array(resolution * resolution * 4);

    this.texture = new THREE.DataTexture(
      this.data,
      resolution,
      resolution,
      THREE.RGBAFormat,
      THREE.UnsignedByteType
    );
    // Raw bytes, no sRGB decode; row 0 sits at v=0 so it lines up with world y = -worldSize/2.
    this.texture.magFilter = THREE.LinearFilter;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.wrapS = THREE.ClampToEdgeWrapping;
    this.texture.wrapT = THREE.ClampToEdgeWrapping;
    this.texture.colorSpace = THREE.NoColorSpace;
    this.texture.needsUpdate = true;

    // Flat default: heightMin = 0, heightMax = 1, R = 0 => exact 0.0 in shaders.
    for (let i = 0; i < resolution * resolution; i++) {
      const idx = i * 4;
      this.heightTexData[idx + 0] = 0;
      this.heightTexData[idx + 1] = 128;
      this.heightTexData[idx + 2] = 128;
      this.heightTexData[idx + 3] = 255;
    }

    this.heightTex = new THREE.DataTexture(
      this.heightTexData,
      resolution,
      resolution,
      THREE.RGBAFormat,
      THREE.UnsignedByteType,
    );
    this.heightTex.magFilter = THREE.LinearFilter;
    this.heightTex.minFilter = THREE.LinearFilter;
    this.heightTex.wrapS = THREE.ClampToEdgeWrapping;
    this.heightTex.wrapT = THREE.ClampToEdgeWrapping;
    this.heightTex.colorSpace = THREE.NoColorSpace;
    this.heightTex.needsUpdate = true;
  }

  /** Replace `heightMap` and rebuild the normalized `LinearFilter` `heightTex`. */
  public setHeightMap(heights: Float32Array): void {
    const count = this.resolution * this.resolution;
    if (heights.length !== count) {
      throw new Error(`TerrainGrid.setHeightMap length mismatch: expected ${count}, got ${heights.length}`);
    }
    this.heightMap.set(heights);
    this.rebuildHeightTexture();
  }

  private rebuildHeightTexture(): void {
    const { resolution, heightMap, heightTexData } = this;
    const count = resolution * resolution;

    let minH = Infinity;
    let maxH = -Infinity;
    for (let i = 0; i < count; i++) {
      const h = heightMap[i];
      if (h < minH) minH = h;
      if (h > maxH) maxH = h;
    }

    if (!Number.isFinite(minH) || !Number.isFinite(maxH) || (Math.abs(minH) < 1e-5 && Math.abs(maxH) < 1e-5)) {
      this.hasElevation = false;
      this.heightMin = 0;
      this.heightMax = 1;
      for (let i = 0; i < count; i++) {
        const idx = i * 4;
        heightTexData[idx + 0] = 0;
        heightTexData[idx + 1] = 128;
        heightTexData[idx + 2] = 128;
        heightTexData[idx + 3] = 255;
      }
      this.heightTex.needsUpdate = true;
      return;
    }

    this.hasElevation = true;
    // Align 0.0 (waterline) to an exact byte boundary when the height range spans 0.0
    // so shoreline depth tests in shaders have zero quantization error at y = 0.0.
    let lo = minH;
    let hi = Math.max(maxH, lo + 0.1);
    if (lo < 0 && hi > 0) {
      const rawZero = Math.round((-lo / (hi - lo)) * 255);
      const zeroByte = clamp(rawZero, 1, 254);
      const requiredHi = (-lo * (255 - zeroByte)) / zeroByte;
      if (requiredHi >= hi) {
        hi = requiredHi;
      } else {
        lo = (-hi * zeroByte) / (255 - zeroByte);
      }
    }

    this.heightMin = lo;
    this.heightMax = hi;
    const invSpan = 1 / (hi - lo);

    for (let i = 0; i < count; i++) {
      const norm = clamp((heightMap[i] - lo) * invSpan, 0, 1);
      const idx = i * 4;
      heightTexData[idx + 0] = Math.round(norm * 255);
      heightTexData[idx + 1] = 128;
      heightTexData[idx + 2] = 128;
      heightTexData[idx + 3] = 255;
    }
    this.heightTex.needsUpdate = true;
  }

  /**
   * Fast bilinear terrain elevation lookup at horizontal coordinates `(x, z)`
   * (where `x` = world X and `z` = gameplay North-South Y = `-worldZ`, matching
   * `getRiverSDF` and `getPathMask`). Returns `0` immediately on flat terrains.
   */
  public getHeightAt(x: number, z: number): number {
    if (!this.hasElevation) return 0;
    const { resolution, worldSize, heightMap } = this;
    const half = worldSize * 0.5;

    let gx = ((x + half) / worldSize) * resolution - 0.5;
    let gy = ((z + half) / worldSize) * resolution - 0.5;
    gx = clamp(gx, 0, resolution - 1);
    gy = clamp(gy, 0, resolution - 1);

    const x0 = Math.floor(gx);
    const y0 = Math.floor(gy);
    const tx = gx - x0;
    const ty = gy - y0;
    const x1 = Math.min(x0 + 1, resolution - 1);
    const y1 = Math.min(y0 + 1, resolution - 1);

    const r0 = y0 * resolution;
    const r1 = y1 * resolution;
    const top = heightMap[r0 + x0] + (heightMap[r0 + x1] - heightMap[r0 + x0]) * tx;
    const bot = heightMap[r1 + x0] + (heightMap[r1 + x1] - heightMap[r1 + x0]) * tx;
    return top + (bot - top) * ty;
  }

  /**
   * Central-difference terrain slope magnitude `|grad(h)|` (`tan(slopeAngle)`)
   * at horizontal coordinates `(x, z)`. Returns `0` on flat terrains.
   */
  public getSlopeAt(x: number, z: number): number {
    if (!this.hasElevation) return 0;
    const eps = this.worldSize / this.resolution;
    const dhdx = (this.getHeightAt(x + eps, z) - this.getHeightAt(x - eps, z)) / (2 * eps);
    const dhdz = (this.getHeightAt(x, z + eps) - this.getHeightAt(x, z - eps)) / (2 * eps);
    return Math.hypot(dhdx, dhdz);
  }

  private index(x: number, y: number, channel: TerrainChannel): number {
    return (y * this.resolution + x) * 4 + channel;
  }

  private static encodeSdf(sdf: number): number {
    return clamp(Math.round(128 + (sdf / SDF_RANGE) * 128), 0, 255);
  }

  /**
   * Bilinear-sample one channel at a world-space point, returning the raw byte
   * (0..255). Texel centres sit at (i + 0.5) / resolution * worldSize - half.
   */
  private sampleByte(x: number, y: number, channel: TerrainChannel): number {
    const { resolution, worldSize, data } = this;
    const half = worldSize / 2;

    let gx = ((x + half) / worldSize) * resolution - 0.5;
    let gy = ((y + half) / worldSize) * resolution - 0.5;
    gx = clamp(gx, 0, resolution - 1);
    gy = clamp(gy, 0, resolution - 1);

    const x0 = Math.floor(gx);
    const y0 = Math.floor(gy);
    const tx = gx - x0;
    const ty = gy - y0;
    const x1 = Math.min(x0 + 1, resolution - 1);
    const y1 = Math.min(y0 + 1, resolution - 1);

    const at = (ix: number, iy: number): number => data[(iy * resolution + ix) * 4 + channel];
    const top = at(x0, y0) + (at(x1, y0) - at(x0, y0)) * tx;
    const bottom = at(x0, y1) + (at(x1, y1) - at(x0, y1)) * tx;
    return top + (bottom - top) * ty;
  }

  /** Bilinear-sample a channel, normalized to 0..1. */
  public sampleChannel(x: number, y: number, channel: TerrainChannel): number {
    return this.sampleByte(x, y, channel) / 255;
  }

  /** River signed distance in world units (negative == inside the river). */
  public getRiverSDF(x: number, y: number): number {
    return ((this.sampleByte(x, y, 0) - 128) / 128) * SDF_RANGE;
  }

  public isInRiver(x: number, y: number): boolean {
    return this.getRiverSDF(x, y) < 0;
  }

  /** Blight intensity, 0..1. */
  public getBlight(x: number, y: number): number {
    return this.sampleByte(x, y, 1) / 255;
  }

  /** Footpath / village clearing mask, 0..1. */
  public getPathMask(x: number, y: number): number {
    return this.sampleByte(x, y, 2) / 255;
  }

  /** Paint a soft circle into one channel (used by the upcoming dev editor). */
  public paintCircle(
    x: number,
    y: number,
    radius: number,
    channel: TerrainChannel,
    value: number,
    softness = 0
  ): void {
    const { resolution, worldSize, data } = this;
    const half = worldSize / 2;
    const byte = clamp(Math.round(value * 255), 0, 255);

    const worldToGrid = (w: number): number => ((w + half) / worldSize) * resolution;
    const minX = Math.max(0, Math.floor(worldToGrid(x - radius - softness)));
    const maxX = Math.min(resolution - 1, Math.ceil(worldToGrid(x + radius + softness)));
    const minY = Math.max(0, Math.floor(worldToGrid(y - radius - softness)));
    const maxY = Math.min(resolution - 1, Math.ceil(worldToGrid(y + radius + softness)));

    for (let iy = minY; iy <= maxY; iy++) {
      const wy = ((iy + 0.5) / resolution) * worldSize - half;
      for (let ix = minX; ix <= maxX; ix++) {
        const wx = ((ix + 0.5) / resolution) * worldSize - half;
        const d = Math.hypot(wx - x, wy - y);
        const edge =
          softness > 0
            ? smoothstep(radius + softness, radius - softness, d)
            : d <= radius
              ? 1
              : 0;
        if (edge <= 0) continue;

        const idx = this.index(ix, iy, channel);
        data[idx] =
          edge >= 1
            ? byte
            : clamp(Math.round(data[idx] + (byte - data[idx]) * edge), 0, 255);
      }
    }

    this.texture.needsUpdate = true;
  }

  /**
   * Paint a terrain/grass brush stroke with a soft falloff. Maps the editor's
   * brush modes onto the backing RGBA `Uint8Array` and flags the texture dirty
   * so `GrassLayer` / `WaterLayer` / `GroundLayer` pick the change up.
   */
  public paintTerrainBrush(
    wx: number,
    wy: number,
    radius: number,
    mode: TerrainBrushMode,
  ): void {
    const softness = radius * 0.3;
    switch (mode) {
      case 'grass_add':
        // Force grass ON: push A well above the force-on threshold.
        this.paintCircle(wx, wy, radius, 3, 1, softness);
        break;
      case 'grass_erase':
        // Force grass OFF: drop A well below the force-off threshold.
        this.paintCircle(wx, wy, radius, 3, 0, softness);
        break;
      case 'path':
        this.paintCircle(wx, wy, radius, 2, 1, softness);
        break;
      case 'water':
        // R below 128 == inside the river channel.
        this.paintCircle(wx, wy, radius, 0, 40 / 255, softness);
        if (this.hasElevation) {
          this.sculptHeightCircle(wx, wy, radius, -0.75, softness, 'lower');
        }
        break;
      case 'land':
        // R at 255 == dry land (far outside the river SDF).
        this.paintCircle(wx, wy, radius, 0, 1, softness);
        if (this.hasElevation) {
          this.sculptHeightCircle(wx, wy, radius, 0.45, softness, 'raise');
        }
        break;
      case 'blight_add':
        this.paintCircle(wx, wy, radius, 1, 1, softness);
        break;
      case 'blight_clear':
        this.paintCircle(wx, wy, radius, 1, 0, softness);
        break;
      default:
        break;
    }
  }

  /** Serialize the full RGBA terrain (including the grass override mask). */
  public exportOverrides(): string {
    return this.toBase64();
  }

  /** Replace the live terrain bytes from a serialized override blob. */
  public importOverrides(base64: string): void {
    const other = TerrainGrid.fromBase64(base64, this.resolution, this.worldSize);
    this.data.set(other.data);
    this.texture.needsUpdate = true;
  }

  /**
   * Bake the Act 2 golden sunset wheatfield: an 80x80 dry rolling plain with no
   * river, a circular beaten-earth dueling clearing around (0,0), and a dirt
   * approach path coming north from the south spawn.
   */
  public static bakeAct2Wheatfield(resolution = 256, worldSize = 80): TerrainGrid {
    const grid = new TerrainGrid(resolution, worldSize);
    const half = worldSize / 2;
    const CLEARING_RADIUS = 10.5;

    for (let iy = 0; iy < resolution; iy++) {
      const wy = ((iy + 0.5) / resolution) * worldSize - half;
      for (let ix = 0; ix < resolution; ix++) {
        const wx = ((ix + 0.5) / resolution) * worldSize - half;

        // R — dry land everywhere (no river / water on the wheatfield).
        grid.data[grid.index(ix, iy, 0)] = 255;

        // G — clean earth (no blight).
        grid.data[grid.index(ix, iy, 1)] = 0;

        // B — circular dueling clearing + the southern dirt approach path.
        const clearingDist = Math.hypot(wx, wy);
        const clearing = 1 - smoothstep(CLEARING_RADIUS - 1.5, CLEARING_RADIUS + 1.5, clearingDist);
        const onPathY = wy > -25 && wy < -8;
        const path = onPathY ? 1 - smoothstep(1.1, 2.4, Math.abs(wx)) : 0;
        const mask = Math.max(clearing, path);
        grid.data[grid.index(ix, iy, 2)] = Math.round(clamp(mask, 0, 1) * 255);

        // A — neutral grass override (follow normal terrain rules).
        grid.data[grid.index(ix, iy, 3)] = GRASS_OVERRIDE_NEUTRAL;
      }
    }

    grid.texture.needsUpdate = true;
    return grid;
  }

  public toBase64(): string {
    const bytes = this.data;
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  public static fromBase64(base64: string, resolution = 128, worldSize = 60): TerrainGrid {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

    const grid = new TerrainGrid(resolution, worldSize);
    grid.data.set(bytes);
    grid.texture.needsUpdate = true;
    return grid;
  }

  /**
   * Bake the legacy river / blight / footpath formulas into a fresh grid so the
   * Riverside Village renders exactly as before the refactor.
   */
  public static bakeFromLegacy(resolution = 128, worldSize = 60): TerrainGrid {
    const grid = new TerrainGrid(resolution, worldSize);
    const half = worldSize / 2;

    for (let iy = 0; iy < resolution; iy++) {
      const wy = ((iy + 0.5) / resolution) * worldSize - half;
      for (let ix = 0; ix < resolution; ix++) {
        const wx = ((ix + 0.5) / resolution) * worldSize - half;

        grid.data[grid.index(ix, iy, 0)] = TerrainGrid.encodeSdf(riverSDF(wx, wy));
        grid.data[grid.index(ix, iy, 1)] = Math.round(
          smoothstep(6.5, 16.0, wy + Math.sin(wx * 0.5) * 1.6) * 255
        );
        grid.data[grid.index(ix, iy, 2)] = pathMaskByte(wx, wy);
        grid.data[grid.index(ix, iy, 3)] = GRASS_OVERRIDE_NEUTRAL;
      }
    }

    grid.texture.needsUpdate = true;
    return grid;
  }

  /** Smoothly sculpt elevation inside a circle when F2 water/land brushes paint an elevated terrain. */
  private sculptHeightCircle(
    x: number,
    y: number,
    radius: number,
    targetH: number,
    softness: number,
    mode: 'lower' | 'raise',
  ): void {
    const { resolution, worldSize, heightMap, heightTexData, heightMin, heightMax } = this;
    const half = worldSize * 0.5;
    const worldToGrid = (w: number): number => ((w + half) / worldSize) * resolution;
    const minX = Math.max(0, Math.floor(worldToGrid(x - radius - softness)));
    const maxX = Math.min(resolution - 1, Math.ceil(worldToGrid(x + radius + softness)));
    const minY = Math.max(0, Math.floor(worldToGrid(y - radius - softness)));
    const maxY = Math.min(resolution - 1, Math.ceil(worldToGrid(y + radius + softness)));
    const invSpan = 1 / Math.max(0.001, heightMax - heightMin);

    for (let iy = minY; iy <= maxY; iy++) {
      const wy = ((iy + 0.5) / resolution) * worldSize - half;
      const row = iy * resolution;
      for (let ix = minX; ix <= maxX; ix++) {
        const wx = ((ix + 0.5) / resolution) * worldSize - half;
        const d = Math.hypot(wx - x, wy - y);
        const edge =
          softness > 0
            ? smoothstep(radius + softness, radius - softness, d)
            : d <= radius
              ? 1
              : 0;
        if (edge <= 0) continue;

        const idx = row + ix;
        const cur = heightMap[idx];
        const nextH = cur + (targetH - cur) * edge;
        const sculpted = mode === 'lower' ? Math.min(cur, nextH) : Math.max(cur, nextH);
        heightMap[idx] = clamp(sculpted, heightMin, heightMax);
        heightTexData[idx * 4 + 0] = Math.round(clamp((heightMap[idx] - heightMin) * invSpan, 0, 1) * 255);
      }
    }
    this.heightTex.needsUpdate = true;
  }

  /** Serialize `heightMap` as a 16-bit quantized base64 string (undefined on flat terrains). */
  public heightMapToBase64(): { base64: string; heightMin: number; heightMax: number } | undefined {
    if (!this.hasElevation) return undefined;
    const count = this.heightMap.length;
    const bytes = new Uint8Array(count * 2);
    const lo = this.heightMin;
    const hi = this.heightMax;
    const invSpan = 1 / Math.max(0.0001, hi - lo);
    for (let i = 0; i < count; i++) {
      const q = clamp(Math.round((this.heightMap[i] - lo) * invSpan * 65535), 0, 65535);
      bytes[i * 2 + 0] = q & 0xff;
      bytes[i * 2 + 1] = (q >>> 8) & 0xff;
    }
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return { base64: btoa(binary), heightMin: lo, heightMax: hi };
  }

  /** Restore `heightMap` from a 16-bit quantized base64 payload. */
  public setHeightMapFromBase64(base64: string, heightMin: number, heightMax: number): void {
    const binary = atob(base64);
    const count = this.resolution * this.resolution;
    if (binary.length !== count * 2) return;
    const heights = new Float32Array(count);
    const span = heightMax - heightMin;
    for (let i = 0; i < count; i++) {
      const lo = binary.charCodeAt(i * 2 + 0);
      const hi = binary.charCodeAt(i * 2 + 1);
      heights[i] = heightMin + ((lo | (hi << 8)) / 65535) * span;
    }
    this.setHeightMap(heights);
  }

  /** Build a TerrainGrid directly from a procedural Level 1 generation output. */
  public static fromGeneratedLevel1(world: GeneratedLevel1World): TerrainGrid {
    const grid = new TerrainGrid(world.resolution, world.worldSize);
    grid.data.set(world.terrainData);
    grid.texture.needsUpdate = true;
    grid.setHeightMap(world.heightMap);
    return grid;
  }

  /**
   * Bake the Act 1 natural rolling hills, meandering river with asymmetric banks,
   * shallow ford, and frayed dark dirt trails using the seeded procedural generator.
   */
  public static bakeAct1Harbor(resolution = 512, worldSize = 128): TerrainGrid {
    const world = generateLevel1World(DEFAULT_LEVEL1_GEN_CONFIG, resolution, worldSize);
    return TerrainGrid.fromGeneratedLevel1(world);
  }
}
