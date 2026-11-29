import type { TreeKind } from '../rendering/ForestLayer';

export interface Level1GenConfig {
  seed: number;
  hillMaxHeight: number;
  hillWavelength: number;
  maxSlopeDeg: number;
  riverMeanderAmp: number;
  riverBaseWidth: number;
  riverWidthVar: number;
  riverDepth: number;
  pathWidth: number;
  pathFrayStrength: number;
  groveDensity: number;
  minTreeSpacing: number;
}

export const DEFAULT_LEVEL1_GEN_CONFIG: Level1GenConfig = {
  seed: 1337,
  hillMaxHeight: 2.8,
  hillWavelength: 30.0,
  maxSlopeDeg: 20,
  riverMeanderAmp: 14.0,
  riverBaseWidth: 5.5,
  riverWidthVar: 2.6,
  riverDepth: 1.6,
  pathWidth: 2.4,
  pathFrayStrength: 0.85,
  groveDensity: 0.72,
  minTreeSpacing: 3.4,
};

export type RuinPadKind = 'keep' | 'wreck' | 'pillars';

/**
 * Reserved flattened terrain pad for Pass 2 ruins.
 * Coordinates `(x, z)` live in TerrainGrid 2D horizontal space
 * (`x` = East-West world X, `z` = North-South gameplay Y, i.e. `-worldZ` in Three.js).
 */
export interface RuinPad {
  x: number;
  z: number;
  radius: number;
  kind: RuinPadKind;
}

/** Deterministic tree placement emitted by the Level 1 ecological generator. */
export interface TreePlacement {
  kind: TreeKind;
  worldX: number;
  worldY: number;
  scale?: number;
}

export interface ExtraExclusionZone {
  x: number;
  y: number;
  radius: number;
}

/** Natural stone / boulder / rock outcrop placement in TerrainGrid 2D horizontal space. */
export interface StonePlacement {
  x: number;
  z: number;
  radius: number;
  height: number;
  rotY: number;
}

/** Trailside weathered column / waystone / fallen pillar placement. */
export interface RoadPillarPlacement {
  x: number;
  z: number;
  rotY: number;
  brokenHeight: number;
  fallen: boolean;
}

export interface GeneratedLevel1World {
  config: Level1GenConfig;
  resolution: number;
  worldSize: number;
  /** Row-major Float32 elevation field aligned with TerrainGrid texels. */
  heightMap: Float32Array;
  /** RGBA terrain bytes: R=river SDF, G=blight, B=frayed path mask, A=neutral grass override (128). */
  terrainData: Uint8Array;
  spawn: { x: number; y: number };
  fordPoint: { x: number; y: number };
  ruinPads: RuinPad[];
  trees: TreePlacement[];
  bankStones: StonePlacement[];
  riverBoulders: StonePlacement[];
  hillOutcrops: StonePlacement[];
  roadPillars: RoadPillarPlacement[];
}

const SDF_RANGE = 8.0;
const GRASS_OVERRIDE_NEUTRAL = 128;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge0 === edge1) return x < edge0 ? 0 : 1;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Deterministic Mulberry32 PRNG returning floats in [0, 1). */
function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Seeded 2D value noise + FBM backed by a permutation table from Mulberry32. */
interface Noise2D {
  sample(x: number, y: number): number;
  fbm2(x: number, y: number): number;
  fbm3(x: number, y: number): number;
}

function createNoise2D(seed: number): Noise2D {
  const rand = createMulberry32(seed);
  const perm = new Uint8Array(512);
  const vals = new Float32Array(256);
  const base = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    base[i] = i;
    vals[i] = rand();
  }
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = base[i];
    base[i] = base[j];
    base[j] = tmp;
  }
  for (let i = 0; i < 512; i++) {
    perm[i] = base[i & 255];
  }

  const hash = (ix: number, iy: number): number => {
    const h = perm[(perm[ix & 255] + (iy & 255)) & 255];
    return vals[h];
  };

  const sample = (x: number, y: number): number => {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const fx = x - ix;
    const fy = y - iy;
    // Quintic smoothstep for C2-continuous hill normals.
    const ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
    const uy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);

    const a = hash(ix, iy);
    const b = hash(ix + 1, iy);
    const c = hash(ix, iy + 1);
    const d = hash(ix + 1, iy + 1);
    return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
  };

  const fbm2 = (x: number, y: number): number => {
    const o1 = sample(x, y);
    const o2 = sample(x * 2.03 + 17.3, y * 2.03 - 9.7);
    return o1 * 0.68 + o2 * 0.32;
  };

  const fbm3 = (x: number, y: number): number => {
    const o1 = sample(x, y);
    const o2 = sample(x * 2.03 + 17.3, y * 2.03 - 9.7);
    const o3 = sample(x * 4.07 - 11.1, y * 4.07 + 23.5);
    return o1 * 0.56 + o2 * 0.30 + o3 * 0.14;
  };

  return { sample, fbm2, fbm3 };
}

interface RiverSample {
  x: number;
  y: number;
  tx: number;
  ty: number;
  halfWidth: number;
  /** Signed curvature: positive = bending toward +X, negative = bending toward -X. */
  curvature: number;
}

/**
 * Sample the meandering river centerline from south (-half) to north (+half),
 * staying east of the NW village & spawn while carving organic S-bends with
 * varying channel width (narrow rocky chutes + wider calm bends).
 */
function buildRiverCenterline(
  config: Level1GenConfig,
  worldSize: number,
  noise: Noise2D,
): RiverSample[] {
  const count = 256;
  const half = worldSize * 0.5;
  const rawX = new Float32Array(count);
  const rawY = new Float32Array(count);
  const halfWidths = new Float32Array(count);

  const phaseA = noise.sample(3.7, 1.9) * Math.PI * 2;
  const phaseB = noise.sample(11.2, 8.4) * Math.PI * 2;

  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    const y = -half + t * worldSize;
    // General SW-to-NE diagonal corridor from south-east (x ~ 16) to north-east (x ~ 22)
    // so the western meadow, spawn clearing, and NW survivor hills remain dry land.
    const baseTrend = 16.5 + (t - 0.5) * 14.0;
    const waveA = Math.sin(t * Math.PI * 2.15 + phaseA * 0.35) * 0.55;
    const waveB = (noise.fbm2(t * 2.6 + 4.1, phaseB) - 0.5) * 1.15;
    const meander = (waveA + waveB) * config.riverMeanderAmp * 0.62;
    // Gently keep the river from crossing into the western village/spawn corridor.
    rawX[i] = clamp(baseTrend + meander, 5.5, half - 10.0);
    rawY[i] = y;

    // Organically varying channel width: narrow chutes and wider calm bends.
    const wNoise = noise.fbm2(t * 5.2 + 19.4, 3.3) * 2.0 - 1.0;
    const fullWidth = clamp(
      config.riverBaseWidth + wNoise * config.riverWidthVar,
      2.6,
      config.riverBaseWidth + config.riverWidthVar,
    );
    halfWidths[i] = fullWidth * 0.5;
  }

  // Light smoothing pass on centerline X so curvature derivatives stay clean.
  const smoothX = new Float32Array(count);
  for (let pass = 0; pass < 3; pass++) {
    for (let i = 0; i < count; i++) {
      const xm = rawX[Math.max(0, i - 1)];
      const xc = rawX[i];
      const xp = rawX[Math.min(count - 1, i + 1)];
      smoothX[i] = xm * 0.25 + xc * 0.5 + xp * 0.25;
    }
    rawX.set(smoothX);
  }

  const samples: RiverSample[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const iPrev = Math.max(0, i - 1);
    const iNext = Math.min(count - 1, i + 1);
    const dx = rawX[iNext] - rawX[iPrev];
    const dy = rawY[iNext] - rawY[iPrev];
    const len = Math.hypot(dx, dy) || 1;
    const tx = dx / len;
    const ty = dy / len;

    // Second derivative d²x/dy² drives asymmetric bank profiles (steeper eroded outer bends).
    const stepY = Math.max(0.01, (rawY[iNext] - rawY[iPrev]) * 0.5);
    const d2x = (rawX[iNext] - 2 * rawX[i] + rawX[iPrev]) / (stepY * stepY);

    samples[i] = {
      x: rawX[i],
      y: rawY[i],
      tx,
      ty,
      halfWidth: halfWidths[i],
      curvature: clamp(d2x * 18.0, -1.0, 1.0),
    };
  }
  return samples;
}

/** Query signed perpendicular distance & local parameters from the river centerline. */
function queryRiver(
  x: number,
  y: number,
  river: readonly RiverSample[],
  worldSize: number,
): {
  signedDist: number;
  absDist: number;
  halfWidth: number;
  curvature: number;
  centerX: number;
  centerY: number;
} {
  const half = worldSize * 0.5;
  const approxIdx = clamp(Math.round(((y + half) / worldSize) * (river.length - 1)), 0, river.length - 1);
  const lo = Math.max(0, approxIdx - 18);
  const hi = Math.min(river.length - 1, approxIdx + 18);

  let bestDistSq = Infinity;
  let bestIdx = approxIdx;
  for (let i = lo; i <= hi; i++) {
    const s = river[i];
    const dx = x - s.x;
    const dy = y - s.y;
    const d2 = dx * dx + dy * dy;
    if (d2 < bestDistSq) {
      bestDistSq = d2;
      bestIdx = i;
    }
  }

  // Refine continuously along the two adjacent segments for smooth sub-sample shoreline precision.
  let refinedDistSq = bestDistSq;
  let refinedX = river[bestIdx].x;
  let refinedY = river[bestIdx].y;
  let refinedHalfW = river[bestIdx].halfWidth;
  let refinedCurv = river[bestIdx].curvature;
  let refinedTx = river[bestIdx].tx;
  let refinedTy = river[bestIdx].ty;

  const trySegment = (i0: number, i1: number): void => {
    if (i0 < 0 || i1 >= river.length) return;
    const a = river[i0];
    const b = river[i1];
    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const lenSq = abx * abx + aby * aby;
    const t = lenSq > 1e-8 ? clamp(((x - a.x) * abx + (y - a.y) * aby) / lenSq, 0, 1) : 0;
    const px = a.x + abx * t;
    const py = a.y + aby * t;
    const d2 = (x - px) * (x - px) + (y - py) * (y - py);
    if (d2 < refinedDistSq) {
      refinedDistSq = d2;
      refinedX = px;
      refinedY = py;
      refinedHalfW = a.halfWidth + (b.halfWidth - a.halfWidth) * t;
      refinedCurv = a.curvature + (b.curvature - a.curvature) * t;
      const tLen = Math.hypot(abx, aby) || 1;
      refinedTx = abx / tLen;
      refinedTy = aby / tLen;
    }
  };

  trySegment(bestIdx - 1, bestIdx);
  trySegment(bestIdx, bestIdx + 1);

  const dx = x - refinedX;
  const dy = y - refinedY;
  // Normal pointing east-ish: (ty, -tx) since tangent points north (+y).
  const signedProj = dx * refinedTy - dy * refinedTx;
  const absDist = Math.sqrt(refinedDistSq);

  return {
    signedDist: signedProj >= 0 ? absDist : -absDist,
    absDist,
    halfWidth: refinedHalfW,
    curvature: refinedCurv,
    centerX: refinedX,
    centerY: refinedY,
  };
}

function pointSegmentDist(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const abx = bx - ax;
  const aby = by - ay;
  const apx = px - ax;
  const apy = py - ay;
  const lenSq = abx * abx + aby * aby;
  const t = lenSq > 0 ? clamp((apx * abx + apy * aby) / lenSq, 0, 1) : 0;
  return Math.hypot(px - (ax + abx * t), py - (ay + aby * t));
}

function polylineDist(px: number, py: number, pts: ReadonlyArray<readonly [number, number]>): number {
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const d = pointSegmentDist(px, py, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
    if (d < best) best = d;
  }
  return best;
}

/** Sample a smooth Catmull-Rom polyline through control waypoints. */
function sampleSmoothPolyline(
  control: ReadonlyArray<readonly [number, number]>,
  stepsPerSeg = 8,
): Array<readonly [number, number]> {
  const out: Array<readonly [number, number]> = [];
  const n = control.length;
  for (let i = 0; i < n - 1; i++) {
    const p0 = control[Math.max(0, i - 1)];
    const p1 = control[i];
    const p2 = control[i + 1];
    const p3 = control[Math.min(n - 1, i + 2)];

    for (let s = 0; s < stepsPerSeg; s++) {
      const t = s / stepsPerSeg;
      const t2 = t * t;
      const t3 = t2 * t;
      const x =
        0.5 *
        (2 * p1[0] +
          (-p0[0] + p2[0]) * t +
          (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
          (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
      const y =
        0.5 *
        (2 * p1[1] +
          (-p0[1] + p2[1]) * t +
          (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
          (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
      out.push([x, y]);
    }
  }
  out.push(control[n - 1]);
  return out;
}

/**
 * 1D squared Euclidean distance transform (Felzenszwalb & Huttenlocher, O(n)).
 * Used in two separable passes to build an exact signed distance field from `height <= 0.0`.
 */
function edt1D(
  f: Float32Array,
  n: number,
  out: Float32Array,
  v: Int32Array,
  z: Float32Array,
): void {
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;

  for (let q = 1; q < n; q++) {
    let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }

  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const d = q - v[k];
    out[q] = d * d + f[v[k]];
  }
}

/** Exact 2D Euclidean distance transform in texel units for a binary mask. */
function computeDistanceField2D(mask: Uint8Array, size: number, targetValue: number): Float32Array {
  const INF = 1e12;
  const grid = new Float32Array(size * size);
  const tmp = new Float32Array(size * size);
  const f = new Float32Array(size);
  const d = new Float32Array(size);
  const v = new Int32Array(size);
  const z = new Float32Array(size + 1);

  for (let i = 0; i < size * size; i++) {
    grid[i] = mask[i] === targetValue ? 0 : INF;
  }

  // Pass 1: columns
  for (let x = 0; x < size; x++) {
    for (let y = 0; y < size; y++) f[y] = grid[y * size + x];
    edt1D(f, size, d, v, z);
    for (let y = 0; y < size; y++) tmp[y * size + x] = d[y];
  }

  // Pass 2: rows
  for (let y = 0; y < size; y++) {
    const rowOff = y * size;
    for (let x = 0; x < size; x++) f[x] = tmp[rowOff + x];
    edt1D(f, size, d, v, z);
    for (let x = 0; x < size; x++) grid[rowOff + x] = Math.sqrt(d[x]);
  }

  return grid;
}

/** Clamp local terrain slopes to `maxSlopeDeg` using fast neighbor relaxation passes. */
function clampLandSlopes(
  heights: Float32Array,
  resolution: number,
  worldSize: number,
  maxSlopeDeg: number,
): void {
  const cellStep = worldSize / resolution;
  const maxStep = Math.tan((clamp(maxSlopeDeg, 4, 60) * Math.PI) / 180) * cellStep;
  const maxDiag = maxStep * Math.SQRT2;
  const next = new Float32Array(heights.length);

  for (let pass = 0; pass < 4; pass++) {
    next.set(heights);
    for (let iy = 1; iy < resolution - 1; iy++) {
      const row = iy * resolution;
      for (let ix = 1; ix < resolution - 1; ix++) {
        const idx = row + ix;
        let h = heights[idx];
        const nL = heights[idx - 1];
        const nR = heights[idx + 1];
        const nD = heights[idx - resolution];
        const nU = heights[idx + resolution];

        const lo = Math.max(nL, nR, nD, nU) - maxStep;
        const hi = Math.min(nL, nR, nD, nU) + maxStep;
        if (h < lo) h = (h + lo) * 0.5;
        else if (h > hi) h = (h + hi) * 0.5;

        const d0 = heights[idx - resolution - 1];
        const d1 = heights[idx - resolution + 1];
        const d2 = heights[idx + resolution - 1];
        const d3 = heights[idx + resolution + 1];
        const dLo = Math.max(d0, d1, d2, d3) - maxDiag;
        const dHi = Math.min(d0, d1, d2, d3) + maxDiag;
        if (h < dLo) h = (h + dLo) * 0.5;
        else if (h > dHi) h = (h + dHi) * 0.5;

        next[idx] = h;
      }
    }
    heights.set(next);
  }
}

/**
 * Deterministic Bridson Poisson-disc sampling across `[-extent, +extent]^2`
 * filtered by ecological exclusion and ridge/grove rules.
 */
function generateEcologicalTrees(
  config: Level1GenConfig,
  resolution: number,
  worldSize: number,
  heightMap: Float32Array,
  terrainData: Uint8Array,
  groveNoise: Noise2D,
  spawn: { x: number; y: number },
  ruinPads: readonly RuinPad[],
  extraExclusions: readonly ExtraExclusionZone[],
): TreePlacement[] {
  const rand = createMulberry32(config.seed ^ 0x9e3779b9);
  const half = worldSize * 0.5;
  const extent = half - 3.5;
  const minDist = Math.max(1.8, config.minTreeSpacing);
  const cellSize = minDist / Math.SQRT2;
  const gridSide = Math.ceil((extent * 2) / cellSize);
  const grid = new Int32Array(gridSide * gridSide);
  grid.fill(-1);

  const sampleHeight = (wx: number, wy: number): number => {
    const gx = clamp(((wx + half) / worldSize) * resolution - 0.5, 0, resolution - 1);
    const gy = clamp(((wy + half) / worldSize) * resolution - 0.5, 0, resolution - 1);
    const x0 = Math.floor(gx);
    const y0 = Math.floor(gy);
    const x1 = Math.min(x0 + 1, resolution - 1);
    const y1 = Math.min(y0 + 1, resolution - 1);
    const tx = gx - x0;
    const ty = gy - y0;
    const top = heightMap[y0 * resolution + x0] * (1 - tx) + heightMap[y0 * resolution + x1] * tx;
    const bot = heightMap[y1 * resolution + x0] * (1 - tx) + heightMap[y1 * resolution + x1] * tx;
    return top * (1 - ty) + bot * ty;
  };

  const sampleChannel = (wx: number, wy: number, ch: number): number => {
    const ix = clamp(Math.floor(((wx + half) / worldSize) * resolution), 0, resolution - 1);
    const iy = clamp(Math.floor(((wy + half) / worldSize) * resolution), 0, resolution - 1);
    return terrainData[(iy * resolution + ix) * 4 + ch] / 255;
  };

  const isExcluded = (wx: number, wy: number): boolean => {
    if (Math.abs(wx) > extent || Math.abs(wy) > extent) return true;
    const h = sampleHeight(wx, wy);
    if (h < 0.35) return true;

    const pathMask = sampleChannel(wx, wy, 2);
    if (pathMask > 0.25) return true;

    if (Math.hypot(wx - spawn.x, wy - spawn.y) < 7.0) return true;

    for (let i = 0; i < ruinPads.length; i++) {
      const pad = ruinPads[i];
      if (Math.hypot(wx - pad.x, wy - pad.z) < pad.radius + 1.4) return true;
    }

    for (let i = 0; i < extraExclusions.length; i++) {
      const ex = extraExclusions[i];
      if (Math.hypot(wx - ex.x, wy - ex.y) < ex.radius) return true;
    }

    return false;
  };

  const ptsX: number[] = [];
  const ptsY: number[] = [];
  const active: number[] = [];

  const gridCoord = (w: number): number => clamp(Math.floor((w + extent) / cellSize), 0, gridSide - 1);

  const fitsPoisson = (wx: number, wy: number): boolean => {
    const cx = gridCoord(wx);
    const cy = gridCoord(wy);
    const minDistSq = minDist * minDist;
    for (let ny = Math.max(0, cy - 2); ny <= Math.min(gridSide - 1, cy + 2); ny++) {
      const row = ny * gridSide;
      for (let nx = Math.max(0, cx - 2); nx <= Math.min(gridSide - 1, cx + 2); nx++) {
        const idx = grid[row + nx];
        if (idx < 0) continue;
        const dx = wx - ptsX[idx];
        const dy = wy - ptsY[idx];
        if (dx * dx + dy * dy < minDistSq) return false;
      }
    }
    return true;
  };

  const pushPoint = (wx: number, wy: number): void => {
    const idx = ptsX.length;
    ptsX.push(wx);
    ptsY.push(wy);
    active.push(idx);
    grid[gridCoord(wy) * gridSide + gridCoord(wx)] = idx;
  };

  // Seed several starting points across the map so disconnected islands (east & west of river) fill evenly.
  const seedStarts: ReadonlyArray<readonly [number, number]> = [
    [-36, -24],
    [-42, 12],
    [-20, 38],
    [34, -20],
    [38, 12],
    [40, 38],
    [-4, -36],
    [6, 44],
  ];
  for (const [sx, sy] of seedStarts) {
    if (!isExcluded(sx, sy) && fitsPoisson(sx, sy)) {
      pushPoint(sx, sy);
    }
  }
  if (active.length === 0) {
    for (let attempt = 0; attempt < 200; attempt++) {
      const sx = (rand() * 2 - 1) * extent;
      const sy = (rand() * 2 - 1) * extent;
      if (!isExcluded(sx, sy) && fitsPoisson(sx, sy)) {
        pushPoint(sx, sy);
        break;
      }
    }
  }

  // Bridson Poisson-disc expansion.
  const kAttempts = 22;
  while (active.length > 0 && ptsX.length < 1800) {
    const pick = Math.floor(rand() * active.length);
    const idx = active[pick];
    const ox = ptsX[idx];
    const oy = ptsY[idx];
    let found = false;

    for (let a = 0; a < kAttempts; a++) {
      const angle = rand() * Math.PI * 2;
      const radius = minDist * (1.0 + rand());
      const cx = ox + Math.cos(angle) * radius;
      const cy = oy + Math.sin(angle) * radius;
      if (Math.abs(cx) > extent || Math.abs(cy) > extent) continue;
      if (!fitsPoisson(cx, cy)) continue;
      pushPoint(cx, cy);
      found = true;
      break;
    }

    if (!found) {
      active[pick] = active[active.length - 1];
      active.pop();
    }
  }

  // Filter Poisson candidates through ecological rules, grove clusters, and ridge bias.
  const placements: TreePlacement[] = [];
  const threshold = clamp(1.0 - config.groveDensity * 0.68, 0.22, 0.88);
  const elevSpan = Math.max(0.5, config.hillMaxHeight - 0.35);

  for (let i = 0; i < ptsX.length; i++) {
    const wx = ptsX[i];
    const wy = ptsY[i];
    if (isExcluded(wx, wy)) continue;

    const h = sampleHeight(wx, wy);
    const elevNorm = clamp((h - 0.35) / elevSpan, 0, 1);
    const rawGrove = groveNoise.fbm2(wx * 0.045 + 6.4, wy * 0.045 - 3.9);
    // Contrast-stretch FBM into full 0..1 range so groves form distinct clusters separated by open meadows.
    const groveField = smoothstep(0.28, 0.72, rawGrove);
    // Natural outer woodland framing near map edges so boundaries feel enclosed.
    const distFromCenter = Math.hypot(wx, wy);
    const perimeterBoost = smoothstep(42, 58, distFromCenter) * 0.38;

    const groveScore = clamp(groveField * 0.64 + elevNorm * 0.36 + perimeterBoost, 0, 1);
    if (groveScore < threshold - 0.06) continue;

    // Soft organic grove edge falloff.
    const edgeProb = smoothstep(threshold - 0.06, threshold + 0.16, groveScore);
    if (rand() > edgeProb) continue;

    // Mature tall spires cluster in grove centers; shorter young pines ring the edges.
    const maturity = smoothstep(threshold, 0.92, groveScore);
    const scale = 0.78 + maturity * 0.72 + (rand() - 0.5) * 0.18;

    const blight = sampleChannel(wx, wy, 1);
    const roll = rand();
    let kind: TreeKind;
    if (blight > 0.48 && roll < 0.36) {
      kind = 'wilted';
    } else if (maturity > 0.68 && roll < 0.28) {
      kind = 'oak';
    } else {
      kind = 'pine';
    }

    placements.push({
      kind,
      worldX: wx,
      worldY: wy,
      scale: clamp(scale, 0.68, 1.65),
    });
  }

  return placements;
}

/**
 * Deterministic, rule-based procedural world generator for Level 1 (`act1_harbor`).
 * Builds rolling low hills (`heightMap`), a meandering carved river with asymmetric
 * banks and a shallow ford, frayed dark dirt paths, reserved flattened ruin pads,
 * and ecological ridge-biased tree placements.
 */
export function generateLevel1World(
  configInput: Partial<Level1GenConfig> = DEFAULT_LEVEL1_GEN_CONFIG,
  resolution = 512,
  worldSize = 128,
  extraExclusions: readonly ExtraExclusionZone[] = [],
): GeneratedLevel1World {
  const config: Level1GenConfig = { ...DEFAULT_LEVEL1_GEN_CONFIG, ...configInput };
  const half = worldSize * 0.5;

  const hillNoise = createNoise2D(config.seed + 101);
  const riverNoise = createNoise2D(config.seed + 307);
  const pathNoise = createNoise2D(config.seed + 613);
  const groveNoise = createNoise2D(config.seed + 919);

  // 1. Meandering river centerline & shallow ford coordinates.
  const river = buildRiverCenterline(config, worldSize, riverNoise);

  // Locate a scenic river crossing near y = 20 for the shallow ford.
  const fordQuery = queryRiver(14, 20, river, worldSize);
  const fordPoint = { x: fordQuery.centerX, y: fordQuery.centerY };

  // Keep player spawn comfortably west of the river on dry rolling meadow.
  const spawn = { x: 2, y: -16 };

  // 2. Reserve 4 scenic flattened RuinPad locations along the trail for Pass 2.
  const ruinPads: RuinPad[] = [
    { x: -12, z: -6, radius: 5.2, kind: 'wreck' },
    { x: -27, z: 11, radius: 6.2, kind: 'pillars' },
    { x: fordPoint.x + 12.5, z: fordPoint.y + 11.5, radius: 4.8, kind: 'pillars' },
    { x: 26, z: 48, radius: 7.2, kind: 'keep' },
  ];

  // Ensure every pad stays safely clear of the river channel.
  for (let i = 0; i < ruinPads.length; i++) {
    const pad = ruinPads[i];
    const rq = queryRiver(pad.x, pad.z, river, worldSize);
    const minClear = rq.halfWidth + pad.radius + 3.0;
    if (rq.absDist < minClear) {
      const pushDir = rq.signedDist >= 0 ? 1 : -1;
      pad.x = clamp(rq.centerX + pushDir * minClear, -half + 10, half - 10);
    }
  }

  // 3. Guiding dark dirt paths: main trail from spawn -> landmarks -> shallow ford -> keep + 2 spurs.
  const mainTrail = sampleSmoothPolyline(
    [
      [spawn.x, spawn.y],
      [-4, -10],
      [ruinPads[0].x, ruinPads[0].z],
      [-20, 2],
      [ruinPads[1].x, ruinPads[1].z],
      [-14, 21],
      [fordPoint.x - 6.5, fordPoint.y - 1.5],
      [fordPoint.x, fordPoint.y],
      [fordPoint.x + 6.5, fordPoint.y + 3.5],
      [ruinPads[2].x, ruinPads[2].z],
      [ruinPads[3].x, ruinPads[3].z],
    ],
    10,
  );

  // Short spur 1: southern riverbank overlook from spawn/alley bend.
  const southBankQ = queryRiver(spawn.x + 4, spawn.y + 5, river, worldSize);
  const spurSouth = sampleSmoothPolyline(
    [
      [-4, -10],
      [2, -9],
      [southBankQ.centerX - southBankQ.halfWidth - 2.2, -8],
    ],
    6,
  );

  // Short spur 2: northern shrine path from survivor clearing.
  const spurShrine = sampleSmoothPolyline(
    [
      [ruinPads[1].x, ruinPads[1].z],
      [-28, 15],
      [-28, 19],
    ],
    6,
  );

  // 4. Generate smooth 2-octave FBM rolling low hills (0.25 .. hillMaxHeight).
  const totalTexels = resolution * resolution;
  const heightMap = new Float32Array(totalTexels);
  const hillFreq = 1.0 / Math.max(8.0, config.hillWavelength);

  for (let iy = 0; iy < resolution; iy++) {
    const wy = ((iy + 0.5) / resolution) * worldSize - half;
    const row = iy * resolution;
    for (let ix = 0; ix < resolution; ix++) {
      const wx = ((ix + 0.5) / resolution) * worldSize - half;
      const n = hillNoise.fbm2(wx * hillFreq + 12.7, wy * hillFreq - 8.3);
      // Gentle S-curve keeps valleys open and crests rounded.
      const shaped = smoothstep(0.12, 0.88, n);
      heightMap[row + ix] = 0.25 + shaped * Math.max(0.25, config.hillMaxHeight - 0.25);
    }
  }

  // Enforce gentle walkable slopes across the hills.
  clampLandSlopes(heightMap, resolution, worldSize, config.maxSlopeDeg);

  // 5. Stamp subtle flattened terrain pads for the 4 reserved RuinPads + spawn clearing.
  const sampleRawHeight = (wx: number, wy: number): number => {
    const ix = clamp(Math.floor(((wx + half) / worldSize) * resolution), 0, resolution - 1);
    const iy = clamp(Math.floor(((wy + half) / worldSize) * resolution), 0, resolution - 1);
    return heightMap[iy * resolution + ix];
  };

  const padTargets = ruinPads.map((pad) => ({
    pad,
    targetH: clamp(sampleRawHeight(pad.x, pad.z), 0.72, Math.max(0.85, config.hillMaxHeight * 0.85)),
  }));
  const spawnTargetH = clamp(sampleRawHeight(spawn.x, spawn.y), 0.68, 1.35);

  // 6. Carve meandering river with asymmetric banks, shallow ford, and frayed path masks.
  const terrainData = new Uint8Array(totalTexels * 4);
  const waterMask = new Uint8Array(totalTexels);
  const pathHalfW = Math.max(0.8, config.pathWidth * 0.5);

  for (let iy = 0; iy < resolution; iy++) {
    const wy = ((iy + 0.5) / resolution) * worldSize - half;
    const row = iy * resolution;
    for (let ix = 0; ix < resolution; ix++) {
      const wx = ((ix + 0.5) / resolution) * worldSize - half;
      const idx = row + ix;
      let h = heightMap[idx];

      // Flatten spawn clearing gently so initial framing is steady.
      const dSpawn = Math.hypot(wx - spawn.x, wy - spawn.y);
      if (dSpawn < 8.0) {
        const wSpawn = 1.0 - smoothstep(3.2, 8.0, dSpawn);
        h = h + (spawnTargetH - h) * wSpawn * 0.75;
      }

      // Stamp flattened RuinPads with soft hillside skirts.
      for (let p = 0; p < padTargets.length; p++) {
        const { pad, targetH } = padTargets[p];
        const dp = Math.hypot(wx - pad.x, wy - pad.z);
        const outerR = pad.radius * 1.75;
        if (dp < outerR) {
          const wPad = 1.0 - smoothstep(pad.radius * 0.85, outerR, dp);
          h = h + (targetH - h) * wPad;
        }
      }

      // Compute frayed dirt path mask (continuous 0..1).
      const dMain = polylineDist(wx, wy, mainTrail);
      const dSpur = Math.min(polylineDist(wx, wy, spurSouth), polylineDist(wx, wy, spurShrine));
      const dPath = Math.min(dMain, dSpur * 1.15);
      const frayNoise = pathNoise.fbm3(wx * 0.24 + 5.1, wy * 0.24 - 7.3) - 0.5;
      const frayDelta = frayNoise * config.pathFrayStrength * 1.45;
      const effDist = dPath + frayDelta;
      const pathMask = 1.0 - smoothstep(pathHalfW * 0.42, pathHalfW * 1.48, effDist);

      // Subtle hillside leveling along the dry path core.
      if (pathMask > 0.05) {
        const pathSoft = pathMask * 0.14;
        h = h * (1.0 - pathSoft) + clamp(h, 0.45, config.hillMaxHeight * 0.82) * pathSoft;
      }

      // River valley carving with asymmetric bank profiles.
      const rq = queryRiver(wx, wy, river, worldSize);
      // Outer bend is where signedSide aligns with outward bend curvature.
      const outerFactor = clamp((rq.signedDist >= 0 ? 1 : -1) * rq.curvature, -1, 1);
      // Outer bends: steeper eroded bank (~0.62x transition width); inner bends: gentle gravel shelf (~1.48x).
      const bankSpread = (2.6 + rq.halfWidth * 0.55) * (1.0 - outerFactor * 0.38);
      const valleyOuter = rq.halfWidth + bankSpread * 2.2;

      if (rq.absDist < valleyOuter) {
        // Slightly shift the deepest thalweg toward the outer eroded bend.
        const thalwegShift = outerFactor * rq.halfWidth * 0.22;
        const channelOffset = Math.abs(rq.signedDist - thalwegShift);
        const channelNorm = channelOffset / Math.max(0.8, rq.halfWidth);

        // Shallow ford raises the riverbed gently to ~-0.18 along the trail crossing.
        const fordDist = Math.hypot(wx - fordPoint.x, wy - fordPoint.y);
        const fordBlend = 1.0 - smoothstep(2.4, 6.2, fordDist);

        if (rq.absDist < rq.halfWidth) {
          const profilePower = outerFactor > 0 ? 1.55 : 2.15;
          const baseDepth = Math.max(0.0, 1.0 - Math.pow(clamp(channelNorm, 0, 1), profilePower));
          const carvedDepth = -config.riverDepth * baseDepth;
          // At the ford, lift the riverbed smoothly to a shallow ~-0.18 wadeable crossing.
          const fordBed = -0.18 * (0.55 + 0.45 * baseDepth);
          h = carvedDepth * (1.0 - fordBlend) + fordBed * fordBlend;
        } else {
          // Smooth asymmetric bank rising from y = 0.0 up to the surrounding hill height.
          const bankDist = rq.absDist - rq.halfWidth;
          // At the ford, gently ease the bank entry slope so the dirt trail descends cleanly into the water.
          const effectiveBankSpread = bankSpread * (1.0 + fordBlend * 0.55);
          const bankT = smoothstep(0.0, effectiveBankSpread * 1.9, bankDist);
          const bankCurve = outerFactor > 0 ? Math.pow(bankT, 0.78) : Math.pow(bankT, 1.25);
          h = h * bankCurve;
        }
      }

      heightMap[idx] = h;
      waterMask[idx] = h <= 0.0 ? 1 : 0;

      // Blight (G channel): northern upstream approach & keep region.
      const upstream = smoothstep(16, 36, wy);
      const nearRiver = 1.0 - smoothstep(2.0, 9.0, Math.max(0, rq.absDist - rq.halfWidth));
      const blightVal =
        upstream * (0.7 + 0.3 * nearRiver) * (0.9 + 0.1 * Math.sin(wx * 0.4 - wy * 0.3));

      const bIdx = idx * 4;
      terrainData[bIdx + 0] = 255; // Filled in next pass by exact 2D EDT of `height <= 0.0`.
      terrainData[bIdx + 1] = Math.round(clamp(blightVal, 0, 1) * 255);
      terrainData[bIdx + 2] = Math.round(clamp(pathMask, 0, 1) * 255);
      terrainData[bIdx + 3] = GRASS_OVERRIDE_NEUTRAL;
    }
  }

  // 7. Write exact signed distance field into TerrainGrid R channel wherever `height <= 0.0`.
  const distToWater = computeDistanceField2D(waterMask, resolution, 1);
  const distToLand = computeDistanceField2D(waterMask, resolution, 0);
  const worldPerTexel = worldSize / resolution;

  for (let i = 0; i < totalTexels; i++) {
    const sdf =
      waterMask[i] === 1
        ? -distToLand[i] * worldPerTexel
        : distToWater[i] * worldPerTexel;
    terrainData[i * 4 + 0] = clamp(Math.round(128 + (sdf / SDF_RANGE) * 128), 0, 255);
  }

  // 8. Pass 2 deterministic natural stones, river boulders, hillside outcrops, and trailside pillars.
  const sampleHeightAt = (wx: number, wy: number): number => {
    const gx = clamp(((wx + half) / worldSize) * resolution - 0.5, 0, resolution - 1);
    const gy = clamp(((wy + half) / worldSize) * resolution - 0.5, 0, resolution - 1);
    const x0 = Math.floor(gx);
    const y0 = Math.floor(gy);
    const x1 = Math.min(x0 + 1, resolution - 1);
    const y1 = Math.min(y0 + 1, resolution - 1);
    const tx = gx - x0;
    const ty = gy - y0;
    const top = heightMap[y0 * resolution + x0] * (1 - tx) + heightMap[y0 * resolution + x1] * tx;
    const bot = heightMap[y1 * resolution + x0] * (1 - tx) + heightMap[y1 * resolution + x1] * tx;
    return top * (1 - ty) + bot * ty;
  };

  const samplePathAt = (wx: number, wy: number): number => {
    const ix = clamp(Math.floor(((wx + half) / worldSize) * resolution), 0, resolution - 1);
    const iy = clamp(Math.floor(((wy + half) / worldSize) * resolution), 0, resolution - 1);
    return terrainData[(iy * resolution + ix) * 4 + 2] / 255;
  };

  const sampleSlopeGrad = (wx: number, wy: number): { dx: number; dy: number; mag: number } => {
    const eps = Math.max(0.5, worldSize / resolution);
    const dx = (sampleHeightAt(wx + eps, wy) - sampleHeightAt(wx - eps, wy)) / (2 * eps);
    const dy = (sampleHeightAt(wx, wy + eps) - sampleHeightAt(wx, wy - eps)) / (2 * eps);
    return { dx, dy, mag: Math.hypot(dx, dy) };
  };

  const hitsExtra = (wx: number, wy: number, pad = 0): boolean => {
    for (let i = 0; i < extraExclusions.length; i++) {
      const ex = extraExclusions[i];
      if (Math.hypot(wx - ex.x, wy - ex.y) < ex.radius + pad) return true;
    }
    return false;
  };

  const hitsRuinPad = (wx: number, wy: number, margin = 1.2): boolean => {
    for (let i = 0; i < ruinPads.length; i++) {
      const p = ruinPads[i];
      if (Math.hypot(wx - p.x, wy - p.z) < p.radius + margin) return true;
    }
    return false;
  };

  const stoneRand = createMulberry32(config.seed ^ 0x517cc1b7);
  const extent = half - 4.0;

  // 8A. River boulders: smooth rounded stones inside the channel (height < -0.25, outside ford),
  // clustered slightly tighter in narrower rocky chutes, with clean >= rA + rB + 1.4 spacing.
  const riverBoulders: StonePlacement[] = [];
  const chuteWidthThresh = config.riverBaseWidth * 0.48;
  for (let i = 4; i < river.length - 4; i += 2) {
    const s = river[i];
    if (Math.abs(s.y) > extent) continue;
    const isChute = s.halfWidth < chuteWidthThresh;
    const attempts = isChute ? 3 : 2;
    const acceptProb = isChute ? 0.56 : 0.30;

    for (let a = 0; a < attempts; a++) {
      if (stoneRand() > acceptProb) continue;
      // Normal pointing east-ish: (ty, -tx).
      const nx = s.ty;
      const ny = -s.tx;
      const lateralMax = Math.max(0.4, s.halfWidth - 0.85);
      const lat = (stoneRand() * 2 - 1) * lateralMax;
      const along = (stoneRand() - 0.5) * 1.4;
      const bx = s.x + nx * lat + s.tx * along;
      const bz = s.y + ny * lat + s.ty * along;
      if (Math.abs(bx) > extent || Math.abs(bz) > extent) continue;

      // Never obstruct the shallow ford crossing.
      if (Math.hypot(bx - fordPoint.x, bz - fordPoint.y) < 5.4) continue;
      const h = sampleHeightAt(bx, bz);
      if (h >= -0.25) continue;
      if (hitsExtra(bx, bz, 0.8)) continue;

      const sizeRoll = stoneRand();
      const radius =
        sizeRoll < 0.35
          ? 0.55 + stoneRand() * 0.28
          : sizeRoll < 0.78
            ? 0.84 + stoneRand() * 0.30
            : 1.15 + stoneRand() * 0.32;
      const height = radius * (0.72 + stoneRand() * 0.38);

      let overlaps = false;
      for (let j = 0; j < riverBoulders.length; j++) {
        const other = riverBoulders[j];
        if (Math.hypot(bx - other.x, bz - other.z) < radius + other.radius + 1.4) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) continue;

      riverBoulders.push({
        x: bx,
        z: bz,
        radius,
        height,
        rotY: stoneRand() * Math.PI * 2,
      });
    }
  }

  // 8B. Dynamic bank stones: clusters of small/medium half-submerged shoreline stones
  // (height -0.18..+0.28), heavier on eroded outer bends and flanking the shallow ford.
  const bankStones: StonePlacement[] = [];
  const tryPushBankStone = (
    sx: number,
    sz: number,
    radius: number,
    height: number,
    allowFordEdge = false,
  ): boolean => {
    if (Math.abs(sx) > extent || Math.abs(sz) > extent) return false;
    const h = sampleHeightAt(sx, sz);
    if (h < -0.18 || h > 0.28) return false;
    const pm = samplePathAt(sx, sz);
    const nearFord = Math.hypot(sx - fordPoint.x, sz - fordPoint.y) < 5.6;
    // Never block the walkable dirt center of the ford crossing.
    if (nearFord && pm > (allowFordEdge ? 0.48 : 0.28)) return false;
    if (!nearFord && pm > 0.55) return false;
    if (hitsExtra(sx, sz, 0.4)) return false;

    for (let j = 0; j < bankStones.length; j++) {
      const o = bankStones[j];
      if (Math.hypot(sx - o.x, sz - o.z) < (radius + o.radius) * 0.78) return false;
    }
    for (let j = 0; j < riverBoulders.length; j++) {
      const b = riverBoulders[j];
      if (Math.hypot(sx - b.x, sz - b.z) < radius + b.radius + 0.45) return false;
    }

    bankStones.push({
      x: sx,
      z: sz,
      radius,
      height,
      rotY: stoneRand() * Math.PI * 2,
    });
    return true;
  };

  for (let i = 4; i < river.length - 4; i += 3) {
    const s = river[i];
    if (Math.abs(s.y) > extent) continue;
    const nx = s.ty;
    const ny = -s.tx;

    for (const side of [-1, 1] as const) {
      const outerFactor = clamp(side * s.curvature, -1, 1);
      const nearFord = Math.hypot(s.x - fordPoint.x, s.y - fordPoint.y) < 7.5;
      const clusterProb = nearFord ? 0.68 : outerFactor > 0.12 ? 0.52 : 0.24;
      if (stoneRand() > clusterProb) continue;

      // Anchor near shoreline (~halfWidth from centerline) and scatter a small cluster.
      const baseOff = side * (s.halfWidth + (stoneRand() - 0.35) * 1.15);
      const anchorX = s.x + nx * baseOff;
      const anchorZ = s.y + ny * baseOff;
      const clusterSize = nearFord ? 3 : outerFactor > 0.15 ? 2 + Math.floor(stoneRand() * 3) : 1 + Math.floor(stoneRand() * 2);

      for (let c = 0; c < clusterSize; c++) {
        const ang = stoneRand() * Math.PI * 2;
        const spread = c === 0 ? 0 : 0.38 + stoneRand() * 1.25;
        const cx = anchorX + Math.cos(ang) * spread;
        const cz = anchorZ + Math.sin(ang) * spread;
        const r =
          c === 0 && outerFactor > 0.12
            ? 0.44 + stoneRand() * 0.34
            : 0.22 + stoneRand() * 0.32;
        const h = r * (0.58 + stoneRand() * 0.42);
        tryPushBankStone(cx, cz, r, h, nearFord);
      }
    }
  }

  // Add low flat flanking stepping / cairn stones along the ford edges (never blocking the center).
  const fordRiver = queryRiver(fordPoint.x, fordPoint.y, river, worldSize);
  for (const bankSide of [-1, 1] as const) {
    for (const trailSide of [-1, 1] as const) {
      const fx = fordPoint.x + bankSide * (fordRiver.halfWidth * 0.72) + trailSide * 1.75;
      const fz = fordPoint.y + trailSide * 2.15 + (stoneRand() - 0.5) * 0.6;
      tryPushBankStone(fx, fz, 0.36 + stoneRand() * 0.20, 0.18 + stoneRand() * 0.12, true);
    }
  }

  // 8C. Hillside rock outcrops: dark angled mossy ledges where slope > 11 deg and height > 0.65.
  const hillOutcrops: StonePlacement[] = [];
  const slopeThreshold = Math.tan((11 * Math.PI) / 180); // ~0.1944
  const outcropRand = createMulberry32(config.seed ^ 0x243f6a88);
  const scanStep = 2.4;

  for (let wy = -extent + 2; wy <= extent - 2; wy += scanStep) {
    for (let wx = -extent + 2; wx <= extent - 2; wx += scanStep) {
      const cx = wx + (outcropRand() - 0.5) * scanStep * 0.85;
      const cz = wy + (outcropRand() - 0.5) * scanStep * 0.85;
      if (Math.abs(cx) > extent || Math.abs(cz) > extent) continue;

      const h = sampleHeightAt(cx, cz);
      if (h <= 0.65) continue;

      const grad = sampleSlopeGrad(cx, cz);
      if (grad.mag <= slopeThreshold) continue;

      if (samplePathAt(cx, cz) > 0.14) continue;
      if (hitsRuinPad(cx, cz, 2.2)) continue;
      if (Math.hypot(cx - spawn.x, cz - spawn.y) < 7.5) continue;
      if (hitsExtra(cx, cz, 1.4)) continue;

      // Prefer steeper ridges with organic sparsity.
      const steepBoost = smoothstep(slopeThreshold, slopeThreshold * 1.65, grad.mag);
      if (outcropRand() > 0.34 + steepBoost * 0.44) continue;

      const radius = 0.78 + outcropRand() * 0.84;
      const height = 0.52 + outcropRand() * 0.72;

      let overlaps = false;
      for (let j = 0; j < hillOutcrops.length; j++) {
        const o = hillOutcrops[j];
        if (Math.hypot(cx - o.x, cz - o.z) < radius + o.radius + 2.8) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) continue;

      hillOutcrops.push({
        x: cx,
        z: cz,
        radius,
        height,
        rotY: Math.atan2(grad.dx, grad.dy) + (outcropRand() - 0.5) * 0.55,
      });
    }
  }

  // 8D. Trailside broken pillars & waystones along path shoulders (pathMask 0.15..0.45) + ford markers.
  const roadPillars: RoadPillarPlacement[] = [];
  const pillarRand = createMulberry32(config.seed ^ 0x85ebca6b);

  const tryPushRoadPillar = (
    px: number,
    pz: number,
    minSpacing: number,
    forceStanding = false,
  ): boolean => {
    if (Math.abs(px) > extent || Math.abs(pz) > extent) return false;
    const h = sampleHeightAt(px, pz);
    if (h < 0.35) return false;
    const pm = samplePathAt(px, pz);
    if (pm < 0.15 || pm > 0.45) return false;
    if (hitsRuinPad(px, pz, 1.8)) return false;
    if (Math.hypot(px - spawn.x, pz - spawn.y) < 5.8) return false;
    if (hitsExtra(px, pz, 1.2)) return false;

    for (let j = 0; j < roadPillars.length; j++) {
      if (Math.hypot(px - roadPillars[j].x, pz - roadPillars[j].z) < minSpacing) return false;
    }
    for (let j = 0; j < hillOutcrops.length; j++) {
      if (Math.hypot(px - hillOutcrops[j].x, pz - hillOutcrops[j].z) < hillOutcrops[j].radius + 1.2) {
        return false;
      }
    }

    const fallen = forceStanding ? false : pillarRand() < 0.34;
    roadPillars.push({
      x: px,
      z: pz,
      rotY: pillarRand() * Math.PI * 2,
      brokenHeight: fallen ? 1.55 + pillarRand() * 0.95 : 1.15 + pillarRand() * 1.65,
      fallen,
    });
    return true;
  };

  // Place two flanking standing waystone pillars near the west & east approaches to the river ford.
  for (const side of [-1, 1] as const) {
    const approachX = fordPoint.x + side * (fordRiver.halfWidth + 3.4);
    const approachZ = fordPoint.y + (side > 0 ? 1.8 : -1.0);
    for (let attempt = 0; attempt < 16; attempt++) {
      const a = pillarRand() * Math.PI * 2;
      const dist = 0.8 + pillarRand() * 2.4;
      if (tryPushRoadPillar(approachX + Math.cos(a) * dist, approachZ + Math.sin(a) * dist, 5.5, true)) {
        break;
      }
    }
  }

  // Walk mainTrail + spurs and scatter occasional broken pillars on alternating trail shoulders.
  const allTrailPolylines = [mainTrail, spurSouth, spurShrine];
  for (let tIdx = 0; tIdx < allTrailPolylines.length; tIdx++) {
    const poly = allTrailPolylines[tIdx];
    for (let i = 2; i < poly.length - 2; i += 2) {
      const [ax, ay] = poly[i - 1];
      const [bx, by] = poly[i];
      const dx = bx - ax;
      const dy = by - ay;
      const len = Math.hypot(dx, dy);
      if (len < 0.01) continue;
      // Perpendicular shoulder normal.
      const sx = -dy / len;
      const sy = dx / len;
      const side = (i + tIdx) % 4 === 0 ? 1 : -1;

      for (let off = 0; off < 4; off++) {
        const shoulderDist = pathHalfW * (0.88 + off * 0.20);
        const cx = bx + sx * side * shoulderDist + (pillarRand() - 0.5) * 0.6;
        const cz = by + sy * side * shoulderDist + (pillarRand() - 0.5) * 0.6;
        if (tryPushRoadPillar(cx, cz, 7.2)) break;
      }
    }
  }

  // 9. Ecological Poisson-disc tree placement (also respecting outcrops & road pillars).
  const treeExclusions: ExtraExclusionZone[] = [...extraExclusions];
  for (let i = 0; i < hillOutcrops.length; i++) {
    treeExclusions.push({ x: hillOutcrops[i].x, y: hillOutcrops[i].z, radius: hillOutcrops[i].radius + 1.1 });
  }
  for (let i = 0; i < roadPillars.length; i++) {
    treeExclusions.push({ x: roadPillars[i].x, y: roadPillars[i].z, radius: 1.5 });
  }

  const trees = generateEcologicalTrees(
    config,
    resolution,
    worldSize,
    heightMap,
    terrainData,
    groveNoise,
    spawn,
    ruinPads,
    treeExclusions,
  );

  return {
    config,
    resolution,
    worldSize,
    heightMap,
    terrainData,
    spawn,
    fordPoint,
    ruinPads,
    trees,
    bankStones,
    riverBoulders,
    hillOutcrops,
    roadPillars,
  };
}
