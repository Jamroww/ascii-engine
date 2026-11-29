import * as THREE from 'three';
import type { FrameContext, IRenderLayer } from '../core/types';
import { SDF_RANGE, type TerrainGrid } from '../core/TerrainGrid';
import { V2_RENDER_DEFAULTS, type V2RenderConfig } from './V2RenderConfig';

/** A shadow footprint (tree / building) that darkens the grass beneath it. */
export interface GrassDarkSpot {
  x: number;
  y: number;
  radius: number;
  strength: number;
  /** Kept for API compatibility; culling is handled by building exclusions. */
  cull?: boolean;
}

/** A building footprint whose grass blades + wildflowers are fully hidden. */
export interface GrassExclusion {
  x: number;
  y: number;
  radius: number;
}

/** Theme values baked into a freshly-built GrassLayer for the active level. */
export interface GrassOptions {
  foliageBase?: THREE.Color;
  foliageTip?: THREE.Color;
  overallLightColor?: THREE.Color;
  ambientTintColor?: THREE.Color;
  flowerColor?: THREE.Color;
  flowerAccentColor?: THREE.Color;
  heightScale?: number;
  swayAmp?: number;
  clearingCenter?: { x: number; y: number };
  clearingRadius?: number;
  /** Level 2 swaps wildflowers to warm cream pollen heads / crimson poppies. */
  warmWildflowers?: boolean;
  config?: Readonly<V2RenderConfig>;
}

const MAX_DARK_SPOTS = 24;
const MAX_EXCLUSIONS = 32;
const GRASS_RING = 36;
// 126 x 126 jittered uniform grid = 15,876 quads (~14,817 active at default packing 2.8),
// each carrying 4-6 evenly spaced straight blades for a dense wall-to-wall carpet.
const GRASS_GRID_SIDE = 126;
const MAX_GRASS_BLADES = GRASS_GRID_SIDE * GRASS_GRID_SIDE;

interface BladeStroke {
  char: string;
  dx: number;
  dy: number;
  fontPx: number;
  rot: number;
}

// Dense 8-cell monospace typographic grass carpet & wildflower atlas:
// Cells 0..4: 4-6 evenly spaced straight (\, |, /) blades across the full quad width (never pinched).
// Cells 5..7: crisp pinpoint wildflowers / dewdrops ('o', '*', '·').
function buildTypographicFoliageAtlas(): { texture: THREE.CanvasTexture; count: number } {
  const strips: readonly (readonly BladeStroke[])[] = [
    // Cell 0: 5 evenly spaced strokes (| / | \ |)
    [
      { char: '|', dx: -46, dy: 2, fontPx: 46, rot: -0.02 },
      { char: '/', dx: -23, dy: -2, fontPx: 48, rot: 0.02 },
      { char: '|', dx: 0, dy: 1, fontPx: 50, rot: 0.0 },
      { char: '\\', dx: 23, dy: -1, fontPx: 48, rot: -0.02 },
      { char: '|', dx: 46, dy: 2, fontPx: 46, rot: 0.02 },
    ],
    // Cell 1: 5 evenly spaced strokes (\ | / | \)
    [
      { char: '\\', dx: -45, dy: 1, fontPx: 46, rot: -0.02 },
      { char: '|', dx: -22, dy: -2, fontPx: 50, rot: 0.01 },
      { char: '/', dx: 1, dy: 2, fontPx: 46, rot: 0.02 },
      { char: '|', dx: 24, dy: -1, fontPx: 49, rot: -0.01 },
      { char: '\\', dx: 46, dy: 1, fontPx: 47, rot: -0.02 },
    ],
    // Cell 2: 6 densely packed evenly spaced strokes (| \ | / | /)
    [
      { char: '|', dx: -49, dy: 2, fontPx: 44, rot: 0.0 },
      { char: '\\', dx: -29, dy: -1, fontPx: 46, rot: -0.02 },
      { char: '|', dx: -10, dy: 1, fontPx: 48, rot: 0.01 },
      { char: '/', dx: 10, dy: -2, fontPx: 47, rot: 0.02 },
      { char: '|', dx: 29, dy: 1, fontPx: 46, rot: -0.01 },
      { char: '/', dx: 49, dy: 2, fontPx: 44, rot: 0.02 },
    ],
    // Cell 3: 5 evenly spaced strokes (/ | \ | /)
    [
      { char: '/', dx: -46, dy: 1, fontPx: 47, rot: 0.02 },
      { char: '|', dx: -23, dy: -1, fontPx: 49, rot: -0.01 },
      { char: '\\', dx: 0, dy: 2, fontPx: 46, rot: -0.02 },
      { char: '|', dx: 23, dy: -2, fontPx: 50, rot: 0.01 },
      { char: '/', dx: 46, dy: 1, fontPx: 46, rot: 0.02 },
    ],
    // Cell 4: 4 crisp fuller evenly spaced strokes (\ | / |)
    [
      { char: '\\', dx: -42, dy: 1, fontPx: 50, rot: -0.02 },
      { char: '|', dx: -14, dy: -2, fontPx: 52, rot: 0.0 },
      { char: '/', dx: 14, dy: 2, fontPx: 50, rot: 0.02 },
      { char: '|', dx: 42, dy: -1, fontPx: 50, rot: 0.01 },
    ],
  ];
  const flowerChars = ['o', '*', '\u00b7'];
  const totalCells = strips.length + flowerChars.length;
  const tileW = 128;
  const tileH = 64;
  const canvas = document.createElement('canvas');
  canvas.width = totalCells * tileW;
  canvas.height = tileH;
  const ctx = canvas.getContext('2d');

  if (!ctx) {
    throw new Error('Failed to acquire 2D context for typographic foliage atlas');
  }

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  for (let i = 0; i < strips.length; i++) {
    const cx = i * tileW + tileW * 0.5;
    const cy = tileH * 0.53;
    const strokes = strips[i];
    for (let s = 0; s < strokes.length; s++) {
      const st = strokes[s];
      ctx.save();
      ctx.translate(cx + st.dx, cy + st.dy);
      if (st.rot !== 0) ctx.rotate(st.rot);
      ctx.font = `600 ${st.fontPx}px "JetBrains Mono", "Fira Code", Consolas, monospace`;
      ctx.fillText(st.char, 0, 0);
      ctx.restore();
    }
  }

  ctx.font = '700 38px "JetBrains Mono", "Fira Code", Consolas, monospace';
  for (let f = 0; f < flowerChars.length; f++) {
    const cellIdx = strips.length + f;
    ctx.fillText(flowerChars[f], cellIdx * tileW + tileW * 0.5, tileH * 0.52);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;

  return { texture, count: totalCells };
}

/** 1x1 white fallback shadow texture used before the directional shadow map is allocated on frame 1. */
function createFallbackShadowTexture(): THREE.DataTexture {
  const data = new Uint8Array([255, 255, 255, 255]);
  const tex = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.needsUpdate = true;
  return tex;
}

const VORONOI_WIND_GLSL = /* glsl */ `
  float gHash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
  }

  vec2 gHash2(vec2 p) {
    p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
    return fract(sin(p) * 43758.5453123);
  }

  float gNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(gHash(i), gHash(i + vec2(1.0, 0.0)), f.x),
      mix(gHash(i + vec2(0.0, 1.0)), gHash(i + vec2(1.0, 1.0)), f.x),
      f.y
    );
  }

  float gFbm(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    for (int i = 0; i < 3; i++) {
      v += a * gNoise(p);
      p = p * 2.02 + vec2(13.7, 7.3);
      a *= 0.5;
    }
    return v;
  }

  // Domain-warped 3x3 2D Voronoi cellular wind zones:
  // Partitions the meadow into organic interlocking puzzle-piece blobs where every blade
  // inside the same cellId shares the exact same wind phase & tilt, with a subtle seam blend.
  float evalVoronoiBlobWind(vec2 worldXZ, float time, float windSpeed) {
    vec2 p = worldXZ * 0.22;
    vec2 fbmOffset = vec2(
      gFbm(p * 0.85 + vec2(3.1, 7.4)) - 0.5,
      gFbm(p * 0.85 + vec2(17.9, -5.2)) - 0.5
    ) * 2.0;
    vec2 warpedP = p + fbmOffset * 0.65;

    vec2 cellBase = floor(warpedP);
    vec2 cellFrac = fract(warpedP);
    float f1 = 8.0;
    float f2 = 8.0;
    vec2 bestCell = cellBase;
    vec2 secondCell = cellBase;

    for (int j = -1; j <= 1; j++) {
      for (int i = -1; i <= 1; i++) {
        vec2 neighbor = vec2(float(i), float(j));
        vec2 cellId = cellBase + neighbor;
        vec2 jitter = 0.12 + 0.76 * gHash2(cellId);
        vec2 diff = neighbor + jitter - cellFrac;
        float d = length(diff);
        if (d < f1) {
          f2 = f1;
          secondCell = bestCell;
          f1 = d;
          bestCell = cellId;
        } else if (d < f2) {
          f2 = d;
          secondCell = cellId;
        }
      }
    }

    float cellHash = gHash(bestCell);
    float neighborHash = gHash(secondCell);
    float globalWindPhase = dot(worldXZ, vec2(0.11, 0.07));
    float blobPhase1 = globalWindPhase + cellHash * 1.15;
    float blobPhase2 = globalWindPhase + neighborHash * 1.15;
    float wSpd = max(0.15, windSpeed);
    float blobTilt1 = sin(time * wSpd * 2.0 + blobPhase1);
    float blobTilt2 = sin(time * wSpd * 2.0 + blobPhase2);

    // Subtle C0 seam blend right at the Voronoi boundary so adjacent blobs never snap.
    float seamMix = 0.5 * (1.0 - smoothstep(0.0, 0.14, f2 - f1));
    return mix(blobTilt1, blobTilt2, seamMix);
  }
`;

const GRASS_VERTEX_SHADER = /* glsl */ `
  attribute vec3 aOffset;
  attribute float aScale;
  attribute float aVariety;
  attribute float aLean;
  attribute vec2 aSizeVar;

  uniform float uTime;
  uniform vec2 uPlayerPos;
  uniform float uRing;
  uniform highp sampler2D uTerrainMap;
  uniform highp sampler2D uHeightMap;
  uniform float uHeightMin;
  uniform float uHeightMax;
  uniform float uHasElevation;
  uniform float uWorldSize;
  uniform float uSdfRange;
  uniform vec4 uCull[${MAX_EXCLUSIONS}];
  uniform float uCullCount;
  uniform vec4 uDarkSpots[${MAX_DARK_SPOTS}];
  uniform float uDarkCount;
  uniform float uHeightScale;
  uniform float uSwayAmp;
  uniform vec2 uClearingCenter;
  uniform float uClearingRadius;
  uniform float uWindSpeed;
  uniform float uGrassFineness;
  uniform float uGrassPacking;
  uniform float uPlayerAuraRadius;

  varying vec2 vUv;
  varying float vGlyphIdx;
  varying float vGlyphVar;
  varying float vSpotShadow;
  varying float vPlayerAura;
  varying float vGustSheen;
  varying vec3 vWorldPos;

  ${VORONOI_WIND_GLSL}

  void main() {
    vUv = uv;

    // Wrap/tile the quad into a 36x36 ring centered on the player so it stays
    // anchored in world space without sliding, and budget never scales with map size.
    vec2 basePos2D = vec2(aOffset.x, -aOffset.z);
    vec2 rel = mod(basePos2D - uPlayerPos + uRing * 0.5, uRing) - uRing * 0.5;
    vec2 wrapped = uPlayerPos + rel;

    // Sample terrain + elevation before frustum cull so elevated hilltops never clip prematurely.
    vec2 terrainUv = (wrapped + uWorldSize * 0.5) / uWorldSize;
    float groundH = uHasElevation > 0.5
      ? mix(uHeightMin, uHeightMax, texture2D(uHeightMap, terrainUv).r)
      : 0.0;

    // Fast clip-space frustum cull before terrain/dark-spot/wind work so off-screen quads cost near zero.
    vec4 anchorClip = projectionMatrix * viewMatrix * vec4(wrapped.x, groundH, -wrapped.y, 1.0);
    if (abs(anchorClip.x) > anchorClip.w * 1.12 || abs(anchorClip.y) > anchorClip.w * 1.16) {
      vGlyphIdx = 0.0;
      vGlyphVar = 1.0;
      vSpotShadow = 1.0;
      vPlayerAura = 0.0;
      vGustSheen = 0.0;
      vWorldPos = vec3(0.0);
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    // Hide quads inside water, below wet riverbank level, on dirt footpaths, inside buildings, or in Level 2's clearing.
    vec4 t = texture2D(uTerrainMap, terrainUv);
    float edgeDist = (t.r * 255.0 - 128.0) / 128.0 * uSdfRange;
    float underwater = (edgeDist < 0.35 || (uHasElevation > 0.5 && groundH < 0.14)) ? 1.0 : 0.0;
    float hide = underwater;
    float pathHeightMul = 1.0;

    // F2 Grass Override Paint Mask (A channel): 128 == neutral, > 180 (0.72) == force
    // grass ON (even across paths/clearings, never underwater), < 75 (0.30) == force OFF.
    if (underwater < 0.5) {
      float grassOff = t.a < 0.30 ? 1.0 : 0.0;
      float grassOn = t.a > 0.72 ? 1.0 : 0.0;
      if (grassOff > 0.5) {
        hide = 1.0;
      } else if (grassOn < 0.5) {
        if (uHasElevation > 0.5) {
          // Level 1 frayed dirt path shoulders: thin density smoothly and shorten edge blades.
          if (t.b > 0.74) {
            hide = 1.0;
          } else if (t.b > 0.14) {
            float thinProb = smoothstep(0.14, 0.72, t.b);
            if (aVariety < thinProb * 0.92) hide = 1.0;
            pathHeightMul = 1.0 - 0.52 * thinProb;
          }
        } else if (t.b > 0.55) {
          hide = 1.0;
        }
      }
    }

    for (int i = 0; i < ${MAX_EXCLUSIONS}; i++) {
      if (float(i) >= uCullCount) break;
      vec4 c = uCull[i];
      if (distance(wrapped, c.xy) < c.z) hide = 1.0;
    }

    if (uClearingRadius > 0.01 && t.a <= 0.72) {
      float clear = 1.0 - smoothstep(uClearingRadius, uClearingRadius + 2.0, distance(wrapped, uClearingCenter));
      hide = max(hide, clear);
    }

    vec2 toBlade = wrapped - uPlayerPos;
    float distP = length(toBlade);
    float rimDist = max(abs(rel.x), abs(rel.y));
    float rimFade = 1.0 - smoothstep(uRing * 0.46, uRing * 0.50, rimDist);
    float visibleScale = rimFade * (1.0 - hide);

    if (visibleScale < 0.002) {
      vGlyphIdx = 0.0;
      vGlyphVar = 1.0;
      vSpotShadow = 1.0;
      vPlayerAura = 0.0;
      vGustSheen = 0.0;
      vWorldPos = vec3(0.0);
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    // Domain-warped 2D Voronoi cellular wind blobs: blades inside the same organic cell
    // lean and ripple in unison, with subtle transitions at cell seams.
    vec2 worldXZ = vec2(wrapped.x, -wrapped.y);
    float blobTilt = evalVoronoiBlobWind(worldXZ, uTime, uWindSpeed);
    float windAngle = blobTilt * 0.25 * mix(0.85, uSwayAmp, 0.45);
    float rotAngle = aLean + windAngle;

    // Distribute evenly across the 5 densely-packed straight-stroke carpet cells (0..4).
    vGlyphIdx = min(4.0, floor(aVariety * 5.0));

    // Tree / building dark-spot shadow footprints (combined with live directional shadow map in fragment shader).
    float spotShadow = 1.0;
    for (int i = 0; i < ${MAX_DARK_SPOTS}; i++) {
      if (float(i) >= uDarkCount) break;
      vec4 s = uDarkSpots[i];
      float d = distance(wrapped, s.xy);
      spotShadow *= 1.0 - s.w * (1.0 - smoothstep(0.0, s.z, d));
    }

    float pAura = 1.0 - smoothstep(0.45, max(1.3, uPlayerAuraRadius), distP);
    pAura *= pAura;

    // Subtle parting cleanly around player boots.
    float pushMask = 1.0 - smoothstep(0.15, 1.5, distP);
    vec2 pushDir = distP > 0.001 ? normalize(toBlade) : vec2(1.0, 0.0);
    vec2 push2D = pushDir * pushMask * 0.36 * uv.y;

    // Camera-aligned root-pivoted lean rotation + cohesive blob tip shear.
    float packWidth = mix(0.95, 1.12, clamp((uGrassPacking - 0.5) / 3.0, 0.0, 1.0));
    float fineScale = (aScale * packWidth) / max(0.5, uGrassFineness);
    float wheatWidthBoost = mix(1.0, 1.14, clamp(uHeightScale - 1.0, 0.0, 1.0));
    float scaleX = fineScale * aSizeVar.x * wheatWidthBoost * visibleScale;
    float scaleY = fineScale * aSizeVar.y * uHeightScale * pathHeightMul * visibleScale;

    float ca = cos(rotAngle);
    float sa = sin(rotAngle);
    float lx = position.x * scaleX;
    float ly = position.y * scaleY;
    float tipSway = blobTilt * 0.075 * (uv.y * uv.y) * scaleY;
    float rx = lx * ca + ly * sa + tipSway;
    float ry = -lx * sa + ly * ca;

    vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 camUp    = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    vec3 anchor = vec3(wrapped.x + push2D.x, groundH, -(wrapped.y + push2D.y));
    vec3 worldPos = anchor + camRight * rx + camUp * ry;

    vGlyphVar = 0.86 + 0.28 * aVariety;
    vSpotShadow = spotShadow;
    vPlayerAura = pAura;
    vGustSheen = smoothstep(-0.15, 0.95, blobTilt) * 0.18;
    vWorldPos = worldPos;

    gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
  }
`;

const GRASS_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;
  #include <packing>

  uniform sampler2D uGlyphTex;
  uniform float uGlyphCount;
  uniform vec3 uGrassBaseColor;
  uniform vec3 uGrassTipColor;
  uniform vec3 uOverallLightColor;
  uniform vec3 uAmbientTintColor;
  uniform float uPlayerAuraIntensity;
  uniform float uLocalShadowLift;

  uniform sampler2D uDirShadowMap;
  uniform mat4 uDirShadowMatrix;
  uniform vec2 uDirShadowMapSize;
  uniform float uShadowBias;
  uniform float uHasDirShadow;

  varying vec2 vUv;
  varying float vGlyphIdx;
  varying float vGlyphVar;
  varying float vSpotShadow;
  varying float vPlayerAura;
  varying float vGustSheen;
  varying vec3 vWorldPos;

  // 4-tap PCF lookup against the primary directional light's shadow map.
  float sampleDirectionalShadow(vec3 worldPos) {
    if (uHasDirShadow < 0.5) return 1.0;
    vec4 sc = uDirShadowMatrix * vec4(worldPos, 1.0);
    if (sc.w <= 0.0) return 1.0;
    vec3 proj = sc.xyz / sc.w;
    if (
      proj.x <= 0.0 || proj.x >= 1.0 ||
      proj.y <= 0.0 || proj.y >= 1.0 ||
      proj.z <= 0.0 || proj.z >= 1.0
    ) {
      return 1.0;
    }
    float z = proj.z + uShadowBias;
    vec2 texel = 1.0 / max(uDirShadowMapSize, vec2(1.0));
    vec2 o = texel * 1.15;
    float s0 = step(z, unpackRGBAToDepth(texture2D(uDirShadowMap, proj.xy + vec2(-o.x, -o.y))));
    float s1 = step(z, unpackRGBAToDepth(texture2D(uDirShadowMap, proj.xy + vec2( o.x, -o.y))));
    float s2 = step(z, unpackRGBAToDepth(texture2D(uDirShadowMap, proj.xy + vec2(-o.x,  o.y))));
    float s3 = step(z, unpackRGBAToDepth(texture2D(uDirShadowMap, proj.xy + vec2( o.x,  o.y))));
    return (s0 + s1 + s2 + s3) * 0.25;
  }

  void main() {
    vec2 atlasUv = vec2((vGlyphIdx + vUv.x) / uGlyphCount, vUv.y);
    float a = texture2D(uGlyphTex, atlasUv).a;
    if (a < 0.44) discard;

    // Combine real directional shadow map (trees, canopies, buildings, pillars) with soft dark spots,
    // keeping localShadowLift active near the player while big shadows stay clearly readable.
    float dirShadow = sampleDirectionalShadow(vWorldPos);
    float combinedShadow = min(vSpotShadow, dirShadow);
    float liftedShadow = mix(combinedShadow, 1.0, vPlayerAura * uLocalShadowLift * 0.82);
    float shadowMult = mix(0.24, 1.0, liftedShadow);

    // Inverted vertical gradient (brighter base -> darker tip on Level 1; golden wheat on Level 2).
    float vBladeY = clamp(vUv.y, 0.0, 1.0);
    vec3 lightMul = mix(vec3(1.0), uOverallLightColor, 0.42);
    vec3 baseCol = uGrassBaseColor * lightMul;
    vec3 tipCol  = mix(uGrassTipColor * lightMul, uAmbientTintColor * 0.22, 0.08);
    vec3 bladeCol = mix(baseCol, tipCol, vBladeY) * vGlyphVar;

    vec3 ink = bladeCol * shadowMult;
    ink += uOverallLightColor * (vGustSheen * 0.16 * liftedShadow + vPlayerAura * uPlayerAuraIntensity * 0.12);
    gl_FragColor = vec4(ink, 1.0);
  }
`;

const FLOWER_VERTEX_SHADER = /* glsl */ `
  attribute vec3 aOffset;
  attribute float aGlyph;
  attribute float aIsAccent;
  attribute float aBright;

  uniform float uTime;
  uniform float uWindSpeed;
  uniform float uGrassFineness;
  uniform float uHeightScale;
  uniform float uSwayAmp;
  uniform vec2 uPlayerPos;
  uniform float uRing;
  uniform highp sampler2D uTerrainMap;
  uniform highp sampler2D uHeightMap;
  uniform float uHeightMin;
  uniform float uHeightMax;
  uniform float uHasElevation;
  uniform float uWorldSize;
  uniform float uSdfRange;
  uniform vec4 uCull[${MAX_EXCLUSIONS}];
  uniform float uCullCount;
  uniform vec2 uClearingCenter;
  uniform float uClearingRadius;
  uniform vec3 uFlowerColor;
  uniform vec3 uFlowerAccentColor;
  uniform float uPlayerAuraRadius;

  varying vec2 vUv;
  varying float vGlyph;
  varying vec3 vCol;
  varying vec3 vWorldPos;
  varying float vPlayerAura;

  ${VORONOI_WIND_GLSL}

  void main() {
    vUv = uv;
    vGlyph = aGlyph;

    vec2 basePos2D = vec2(aOffset.x, -aOffset.z);
    vec2 rel = mod(basePos2D - uPlayerPos + uRing * 0.5, uRing) - uRing * 0.5;
    vec2 wrapped = uPlayerPos + rel;

    vec2 terrainUv = (wrapped + uWorldSize * 0.5) / uWorldSize;
    float groundH = uHasElevation > 0.5
      ? mix(uHeightMin, uHeightMax, texture2D(uHeightMap, terrainUv).r)
      : 0.0;

    vec4 fClip = projectionMatrix * viewMatrix * vec4(wrapped.x, groundH + 0.03, -wrapped.y, 1.0);
    if (abs(fClip.x) > fClip.w * 1.10 || abs(fClip.y) > fClip.w * 1.14) {
      vCol = vec3(0.0);
      vWorldPos = vec3(0.0);
      vPlayerAura = 0.0;
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    float rimDist = max(abs(rel.x), abs(rel.y));
    float rimFade = 1.0 - smoothstep(uRing * 0.46, uRing * 0.50, rimDist);

    vec4 t = texture2D(uTerrainMap, terrainUv);
    float edgeDist = (t.r * 255.0 - 128.0) / 128.0 * uSdfRange;
    float underwater = (edgeDist < 0.35 || (uHasElevation > 0.5 && groundH < 0.14)) ? 1.0 : 0.0;
    float hide = underwater;

    if (underwater < 0.5) {
      float grassOff = t.a < 0.30 ? 1.0 : 0.0;
      float grassOn = t.a > 0.72 ? 1.0 : 0.0;
      if (grassOff > 0.5) {
        hide = 1.0;
      } else if (grassOn < 0.5 && t.b > (uHasElevation > 0.5 ? 0.34 : 0.55)) {
        hide = 1.0;
      }
    }

    for (int i = 0; i < ${MAX_EXCLUSIONS}; i++) {
      if (float(i) >= uCullCount) break;
      vec4 c = uCull[i];
      if (distance(wrapped, c.xy) < c.z) hide = 1.0;
    }

    if (uClearingRadius > 0.01 && t.a <= 0.72) {
      float clear = 1.0 - smoothstep(uClearingRadius, uClearingRadius + 2.0, distance(wrapped, uClearingCenter));
      hide = max(hide, clear);
    }

    float visibleScale = rimFade * (1.0 - hide);
    if (visibleScale < 0.002) {
      vCol = vec3(0.0);
      vWorldPos = vec3(0.0);
      vPlayerAura = 0.0;
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    vec2 worldXZ = vec2(wrapped.x, -wrapped.y);
    float blobTilt = evalVoronoiBlobWind(worldXZ, uTime, uWindSpeed);
    float sway = blobTilt * 0.070 * mix(0.85, uSwayAmp, 0.45);
    float tw = 0.86 + 0.20 * sin(wrapped.x * 3.7 - wrapped.y * 2.9 + uTime * 2.1);
    vec3 baseCol = mix(uFlowerColor, uFlowerAccentColor, aIsAccent);
    vCol = baseCol * aBright * tw;

    float distP = length(wrapped - uPlayerPos);
    float pAura = 1.0 - smoothstep(0.45, max(1.3, uPlayerAuraRadius), distP);
    vPlayerAura = pAura * pAura;

    float sc = (1.0 / max(0.6, uGrassFineness)) * visibleScale;
    vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 camUp    = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    vec3 anchor = vec3(wrapped.x, groundH + 0.03 * uHeightScale, -wrapped.y);
    vec3 wp = anchor + camRight * (position.x * sc + sway) + camUp * (position.y * sc * mix(1.0, uHeightScale, 0.55));
    vWorldPos = wp;
    gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  }
`;

const FLOWER_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;
  #include <packing>

  uniform sampler2D uGlyphTex;
  uniform float uGlyphCount;
  uniform float uLocalShadowLift;
  uniform sampler2D uDirShadowMap;
  uniform mat4 uDirShadowMatrix;
  uniform vec2 uDirShadowMapSize;
  uniform float uShadowBias;
  uniform float uHasDirShadow;

  varying vec2 vUv;
  varying float vGlyph;
  varying vec3 vCol;
  varying vec3 vWorldPos;
  varying float vPlayerAura;

  float sampleDirectionalShadow(vec3 worldPos) {
    if (uHasDirShadow < 0.5) return 1.0;
    vec4 sc = uDirShadowMatrix * vec4(worldPos, 1.0);
    if (sc.w <= 0.0) return 1.0;
    vec3 proj = sc.xyz / sc.w;
    if (
      proj.x <= 0.0 || proj.x >= 1.0 ||
      proj.y <= 0.0 || proj.y >= 1.0 ||
      proj.z <= 0.0 || proj.z >= 1.0
    ) {
      return 1.0;
    }
    float z = proj.z + uShadowBias;
    vec2 texel = 1.0 / max(uDirShadowMapSize, vec2(1.0));
    vec2 o = texel * 1.15;
    float s0 = step(z, unpackRGBAToDepth(texture2D(uDirShadowMap, proj.xy + vec2(-o.x, -o.y))));
    float s1 = step(z, unpackRGBAToDepth(texture2D(uDirShadowMap, proj.xy + vec2( o.x, -o.y))));
    float s2 = step(z, unpackRGBAToDepth(texture2D(uDirShadowMap, proj.xy + vec2(-o.x,  o.y))));
    float s3 = step(z, unpackRGBAToDepth(texture2D(uDirShadowMap, proj.xy + vec2( o.x,  o.y))));
    return (s0 + s1 + s2 + s3) * 0.25;
  }

  void main() {
    vec2 atlasUv = vec2((vGlyph + vUv.x) / uGlyphCount, vUv.y);
    float a = texture2D(uGlyphTex, atlasUv).a;
    if (a < 0.46) discard;

    float dirShadow = sampleDirectionalShadow(vWorldPos);
    float liftedShadow = mix(dirShadow, 1.0, vPlayerAura * uLocalShadowLift * 0.82);
    float shadowMult = mix(0.24, 1.0, liftedShadow);
    gl_FragColor = vec4(vCol * shadowMult, 1.0);
  }
`;

/**
 * Engine V2.2 dense typographic grass carpet (4-6 straight \ | / blades per quad on a
 * jittered uniform grid, domain-warped Voronoi cellular wind blobs, inverted base-to-tip
 * gradient, and real directional shadow-map 4-tap PCF reception) plus o * · wildflowers.
 */
export class GrassLayer implements IRenderLayer {
  public readonly object3D = new THREE.Group();
  private readonly foliageAtlas: THREE.CanvasTexture;
  private readonly fallbackShadowTex: THREE.DataTexture;
  private readonly mesh: THREE.Mesh;
  private readonly flowers: THREE.Mesh;
  private readonly grassGeo: THREE.InstancedBufferGeometry;
  private readonly flowerGeo: THREE.InstancedBufferGeometry;
  private readonly material: THREE.ShaderMaterial;
  private readonly flowerMaterial: THREE.ShaderMaterial;
  private readonly maxPlaced: number;

  // Full-map exclusion / dark-spot lists with zero-allocation top-K spatial selection around the player.
  private allDarkSpots: GrassDarkSpot[] = [];
  private allExclusions: GrassExclusion[] = [];
  private readonly nearestDarkSpots: GrassDarkSpot[] = [];
  private readonly nearestDarkDistSq = new Float64Array(MAX_DARK_SPOTS);
  private readonly nearestExclusions: GrassExclusion[] = [];
  private readonly nearestExclDistSq = new Float64Array(MAX_EXCLUSIONS);
  private lastSpatialX = Number.POSITIVE_INFINITY;
  private lastSpatialY = Number.POSITIVE_INFINITY;
  private spatialDirty = true;

  constructor(terrain: TerrainGrid, options: GrassOptions = {}, count = MAX_GRASS_BLADES, areaSize = GRASS_RING) {
    const cfg = options.config ?? V2_RENDER_DEFAULTS;
    const atlas = buildTypographicFoliageAtlas();
    this.foliageAtlas = atlas.texture;
    this.fallbackShadowTex = createFallbackShadowTexture();

    // Keep performant 126x126 uniform grid budget (~14,817 active quads at packing 2.8, up to 15,876).
    const totalBlades = Math.min(MAX_GRASS_BLADES, Math.max(count, MAX_GRASS_BLADES));

    // 1. Wall-to-wall densely packed typographic grass strip quads (4-6 evenly spaced straight blades each)
    const baseQuad = new THREE.PlaneGeometry(0.68, 0.40);
    baseQuad.translate(0, 0.19, 0);
    this.grassGeo = new THREE.InstancedBufferGeometry();
    this.grassGeo.index = baseQuad.index;
    this.grassGeo.attributes.position = baseQuad.attributes.position;
    this.grassGeo.attributes.uv = baseQuad.attributes.uv;

    const offsets = new Float32Array(totalBlades * 3);
    const scales = new Float32Array(totalBlades);
    const varieties = new Float32Array(totalBlades);
    const leans = new Float32Array(totalBlades);
    const sizeVars = new Float32Array(totalBlades * 2);

    let seed = 2026;
    const rand = (): number => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    // Build jittered uniform grid indices and Fisher-Yates shuffle them so any instanceCount
    // slice (e.g. grassPacking < 3.0) covers the entire ring evenly with zero bald stripes.
    const gridSide = Math.ceil(Math.sqrt(totalBlades));
    const cellStep = areaSize / gridSide;
    const order = new Uint32Array(totalBlades);
    for (let i = 0; i < totalBlades; i++) order[i] = i;
    for (let i = totalBlades - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      const tmp = order[i];
      order[i] = order[j];
      order[j] = tmp;
    }

    const maxLeanRad = (10 * Math.PI) / 180;
    for (let idx = 0; idx < totalBlades; idx++) {
      const cell = order[idx];
      const gxi = cell % gridSide;
      const gyi = Math.floor(cell / gridSide);
      const gx = -areaSize * 0.5 + (gxi + 0.15 + rand() * 0.70) * cellStep;
      const gy = -areaSize * 0.5 + (gyi + 0.15 + rand() * 0.70) * cellStep;

      offsets[idx * 3 + 0] = gx;
      offsets[idx * 3 + 1] = 0.0;
      offsets[idx * 3 + 2] = -gy;

      scales[idx] = 0.86 + rand() * 0.34;
      varieties[idx] = rand();
      leans[idx] = (rand() * 2.0 - 1.0) * maxLeanRad;
      sizeVars[idx * 2 + 0] = 0.92 + rand() * 0.28;
      sizeVars[idx * 2 + 1] = 0.82 + rand() * 0.42;
    }

    this.grassGeo.setAttribute('aOffset', new THREE.InstancedBufferAttribute(offsets, 3));
    this.grassGeo.setAttribute('aScale', new THREE.InstancedBufferAttribute(scales, 1));
    this.grassGeo.setAttribute('aVariety', new THREE.InstancedBufferAttribute(varieties, 1));
    this.grassGeo.setAttribute('aLean', new THREE.InstancedBufferAttribute(leans, 1));
    this.grassGeo.setAttribute('aSizeVar', new THREE.InstancedBufferAttribute(sizeVars, 2));
    this.maxPlaced = totalBlades;
    this.grassGeo.instanceCount = this.computeInstanceCount(cfg.grassPacking);

    const darkSpotUniforms = new Float32Array(MAX_DARK_SPOTS * 4);
    const cullUniforms = new Float32Array(MAX_EXCLUSIONS * 4);

    this.material = new THREE.ShaderMaterial({
      vertexShader: GRASS_VERTEX_SHADER,
      fragmentShader: GRASS_FRAGMENT_SHADER,
      uniforms: {
        uGlyphTex: { value: this.foliageAtlas },
        uGlyphCount: { value: atlas.count },
        uTime: { value: 0 },
        uPlayerPos: { value: new THREE.Vector2(0, 0) },
        uRing: { value: areaSize },
        uTerrainMap: { value: terrain.texture },
        uHeightMap: { value: terrain.heightTex },
        uHeightMin: { value: terrain.heightMin },
        uHeightMax: { value: terrain.heightMax },
        uHasElevation: { value: terrain.hasElevation ? 1.0 : 0.0 },
        uWorldSize: { value: terrain.worldSize },
        uSdfRange: { value: SDF_RANGE },
        uCull: { value: cullUniforms },
        uCullCount: { value: 0 },
        uDarkSpots: { value: darkSpotUniforms },
        uDarkCount: { value: 0 },
        uGrassBaseColor: { value: options.foliageBase?.clone() ?? new THREE.Color(cfg.grassBaseColor) },
        uGrassTipColor: { value: options.foliageTip?.clone() ?? new THREE.Color(cfg.grassTipColor) },
        uOverallLightColor: {
          value: options.overallLightColor?.clone() ?? new THREE.Color(cfg.overallLightColor),
        },
        uAmbientTintColor: {
          value: options.ambientTintColor?.clone() ?? new THREE.Color(cfg.ambientTintColor),
        },
        uHeightScale: { value: options.heightScale ?? 1.0 },
        uSwayAmp: { value: options.swayAmp ?? 1.0 },
        uClearingCenter: {
          value: new THREE.Vector2(options.clearingCenter?.x ?? 0, options.clearingCenter?.y ?? 0),
        },
        uClearingRadius: { value: options.clearingRadius ?? 0 },
        uWindSpeed: { value: cfg.windSpeed },
        uGrassFineness: { value: cfg.grassFineness },
        uGrassPacking: { value: cfg.grassPacking },
        uPlayerAuraRadius: { value: cfg.playerAuraRadius },
        uPlayerAuraIntensity: { value: cfg.playerAuraIntensity },
        uLocalShadowLift: { value: cfg.localShadowLift },
        uDirShadowMap: { value: this.fallbackShadowTex },
        uDirShadowMatrix: { value: new THREE.Matrix4() },
        uDirShadowMapSize: { value: new THREE.Vector2(2048, 2048) },
        uShadowBias: { value: -0.00045 },
        uHasDirShadow: { value: 0.0 },
      },
      transparent: false,
      depthTest: true,
      depthWrite: false,
    });

    this.mesh = new THREE.Mesh(this.grassGeo, this.material);
    this.mesh.frustumCulled = false;
    this.object3D.add(this.mesh);

    // 2. Tiny Pinpoint Wildflowers & Dewdrops (o, *, ·) — aspect-matched to 128x64 atlas tile
    const flowerCount = 1100;
    const fQuad = new THREE.PlaneGeometry(0.23, 0.10);
    fQuad.translate(0, 0.16, 0);
    this.flowerGeo = new THREE.InstancedBufferGeometry();
    this.flowerGeo.index = fQuad.index;
    this.flowerGeo.attributes.position = fQuad.attributes.position;
    this.flowerGeo.attributes.uv = fQuad.attributes.uv;

    const fOffsets = new Float32Array(flowerCount * 3);
    const fGlyph = new Float32Array(flowerCount);
    const fAccent = new Float32Array(flowerCount);
    const fBright = new Float32Array(flowerCount);

    const warm = options.warmWildflowers === true;
    const accentChance = warm ? 0.55 : 0.03;

    const fGridSide = Math.ceil(Math.sqrt(flowerCount));
    const fCellStep = areaSize / fGridSide;
    let fPlaced = 0;
    for (let gyi = 0; gyi < fGridSide && fPlaced < flowerCount; gyi++) {
      for (let gxi = 0; gxi < fGridSide && fPlaced < flowerCount; gxi++) {
        const fx = -areaSize * 0.5 + (gxi + 0.18 + rand() * 0.64) * fCellStep;
        const fy = -areaSize * 0.5 + (gyi + 0.18 + rand() * 0.64) * fCellStep;

        fOffsets[fPlaced * 3 + 0] = fx;
        fOffsets[fPlaced * 3 + 1] = 0.03;
        fOffsets[fPlaced * 3 + 2] = -fy;

        const rt = rand();
        if (warm) {
          fGlyph[fPlaced] = rt < 0.36 ? 5.0 : rt < 0.72 ? 6.0 : 7.0;
        } else {
          fGlyph[fPlaced] = rt < 0.52 ? 7.0 : rt < 0.84 ? 5.0 : 6.0;
        }
        fAccent[fPlaced] = rand() < accentChance ? 1.0 : 0.0;
        fBright[fPlaced] = 0.86 + rand() * 0.34;
        fPlaced++;
      }
    }

    this.flowerGeo.setAttribute('aOffset', new THREE.InstancedBufferAttribute(fOffsets, 3));
    this.flowerGeo.setAttribute('aGlyph', new THREE.InstancedBufferAttribute(fGlyph, 1));
    this.flowerGeo.setAttribute('aIsAccent', new THREE.InstancedBufferAttribute(fAccent, 1));
    this.flowerGeo.setAttribute('aBright', new THREE.InstancedBufferAttribute(fBright, 1));
    this.flowerGeo.instanceCount = fPlaced;

    const defaultFlowerPrimary = warm
      ? new THREE.Color('#f2d27c')
      : new THREE.Color(cfg.flowerColor);
    const defaultFlowerAccent = warm
      ? new THREE.Color('#c02e2a')
      : new THREE.Color(cfg.flowerAccentColor);

    const flowerCullUniforms = new Float32Array(MAX_EXCLUSIONS * 4);
    this.flowerMaterial = new THREE.ShaderMaterial({
      vertexShader: FLOWER_VERTEX_SHADER,
      fragmentShader: FLOWER_FRAGMENT_SHADER,
      uniforms: {
        uGlyphTex: { value: this.foliageAtlas },
        uGlyphCount: { value: atlas.count },
        uTime: { value: 0 },
        uWindSpeed: { value: cfg.windSpeed },
        uGrassFineness: { value: cfg.grassFineness },
        uHeightScale: { value: options.heightScale ?? 1.0 },
        uSwayAmp: { value: options.swayAmp ?? 1.0 },
        uPlayerPos: { value: new THREE.Vector2(0, 0) },
        uRing: { value: areaSize },
        uTerrainMap: { value: terrain.texture },
        uHeightMap: { value: terrain.heightTex },
        uHeightMin: { value: terrain.heightMin },
        uHeightMax: { value: terrain.heightMax },
        uHasElevation: { value: terrain.hasElevation ? 1.0 : 0.0 },
        uWorldSize: { value: terrain.worldSize },
        uSdfRange: { value: SDF_RANGE },
        uCull: { value: flowerCullUniforms },
        uCullCount: { value: 0 },
        uClearingCenter: {
          value: new THREE.Vector2(options.clearingCenter?.x ?? 0, options.clearingCenter?.y ?? 0),
        },
        uClearingRadius: { value: options.clearingRadius ?? 0 },
        uFlowerColor: { value: options.flowerColor?.clone() ?? defaultFlowerPrimary },
        uFlowerAccentColor: { value: options.flowerAccentColor?.clone() ?? defaultFlowerAccent },
        uPlayerAuraRadius: { value: cfg.playerAuraRadius },
        uLocalShadowLift: { value: cfg.localShadowLift },
        uDirShadowMap: { value: this.fallbackShadowTex },
        uDirShadowMatrix: { value: new THREE.Matrix4() },
        uDirShadowMapSize: { value: new THREE.Vector2(2048, 2048) },
        uShadowBias: { value: -0.00045 },
        uHasDirShadow: { value: 0.0 },
      },
      transparent: false,
      depthTest: true,
      depthWrite: false,
    });

    this.flowers = new THREE.Mesh(this.flowerGeo, this.flowerMaterial);
    this.flowers.frustumCulled = false;
    this.object3D.add(this.flowers);
  }

  /** Bind the primary directional light's shadow map, projection matrix, map size, and bias. */
  public setDirectionalShadow(
    shadowMap: THREE.Texture | null,
    shadowMatrix: THREE.Matrix4,
    mapSize: THREE.Vector2,
    bias: number,
  ): void {
    const tex = shadowMap ?? this.fallbackShadowTex;
    const hasShadow = shadowMap ? 1.0 : 0.0;

    const gu = this.material.uniforms;
    gu.uDirShadowMap.value = tex;
    gu.uDirShadowMatrix.value = shadowMatrix;
    (gu.uDirShadowMapSize.value as THREE.Vector2).copy(mapSize);
    gu.uShadowBias.value = bias;
    gu.uHasDirShadow.value = hasShadow;

    const fu = this.flowerMaterial.uniforms;
    fu.uDirShadowMap.value = tex;
    fu.uDirShadowMatrix.value = shadowMatrix;
    (fu.uDirShadowMapSize.value as THREE.Vector2).copy(mapSize);
    fu.uShadowBias.value = bias;
    fu.uHasDirShadow.value = hasShadow;
  }

  /** Shadow footprints that darken the grass (trees, ruin walls, props). */
  public setDarkSpots(spots: GrassDarkSpot[]): void {
    this.allDarkSpots = spots;
    this.spatialDirty = true;
    this.refreshNearestSpatial(
      (this.material.uniforms.uPlayerPos.value as THREE.Vector2).x,
      (this.material.uniforms.uPlayerPos.value as THREE.Vector2).y,
    );
  }

  /** Solid structural footprints whose grass blades + wildflowers are hidden (open courtyards stay grassy). */
  public setBuildingExclusions(exclusions: GrassExclusion[]): void {
    this.allExclusions = exclusions;
    this.spatialDirty = true;
    this.refreshNearestSpatial(
      (this.material.uniforms.uPlayerPos.value as THREE.Vector2).x,
      (this.material.uniforms.uPlayerPos.value as THREE.Vector2).y,
    );
  }

  /** Zero-allocation top-K selection of nearest exclusions & dark spots around the player's 36x36 grass ring. */
  private refreshNearestSpatial(px: number, py: number): void {
    const spots = this.nearestDarkSpots;
    const spotDists = this.nearestDarkDistSq;
    spots.length = 0;
    for (let i = 0; i < this.allDarkSpots.length; i++) {
      const s = this.allDarkSpots[i];
      const dx = s.x - px;
      const dy = s.y - py;
      const dSq = dx * dx + dy * dy;
      const count = spots.length;
      if (count < MAX_DARK_SPOTS) {
        let pos = count;
        while (pos > 0 && dSq < spotDists[pos - 1]) {
          spots[pos] = spots[pos - 1];
          spotDists[pos] = spotDists[pos - 1];
          pos--;
        }
        spots[pos] = s;
        spotDists[pos] = dSq;
      } else if (dSq < spotDists[MAX_DARK_SPOTS - 1]) {
        let pos = MAX_DARK_SPOTS - 1;
        while (pos > 0 && dSq < spotDists[pos - 1]) {
          spots[pos] = spots[pos - 1];
          spotDists[pos] = spotDists[pos - 1];
          pos--;
        }
        spots[pos] = s;
        spotDists[pos] = dSq;
      }
    }

    const darkVal = this.material.uniforms.uDarkSpots.value as Float32Array;
    for (let i = 0; i < spots.length; i++) {
      const s = spots[i];
      darkVal[i * 4 + 0] = s.x;
      darkVal[i * 4 + 1] = s.y;
      darkVal[i * 4 + 2] = s.radius;
      darkVal[i * 4 + 3] = s.strength;
    }
    this.material.uniforms.uDarkCount.value = spots.length;

    const excls = this.nearestExclusions;
    const exclDists = this.nearestExclDistSq;
    excls.length = 0;
    for (let i = 0; i < this.allExclusions.length; i++) {
      const e = this.allExclusions[i];
      const dx = e.x - px;
      const dy = e.y - py;
      const dSq = dx * dx + dy * dy;
      const count = excls.length;
      if (count < MAX_EXCLUSIONS) {
        let pos = count;
        while (pos > 0 && dSq < exclDists[pos - 1]) {
          excls[pos] = excls[pos - 1];
          exclDists[pos] = exclDists[pos - 1];
          pos--;
        }
        excls[pos] = e;
        exclDists[pos] = dSq;
      } else if (dSq < exclDists[MAX_EXCLUSIONS - 1]) {
        let pos = MAX_EXCLUSIONS - 1;
        while (pos > 0 && dSq < exclDists[pos - 1]) {
          excls[pos] = excls[pos - 1];
          exclDists[pos] = exclDists[pos - 1];
          pos--;
        }
        excls[pos] = e;
        exclDists[pos] = dSq;
      }
    }

    this.writeExclusions(this.material, excls);
    this.writeExclusions(this.flowerMaterial, excls);
    this.lastSpatialX = px;
    this.lastSpatialY = py;
    this.spatialDirty = false;
  }

  /** Live-update the blade base/tip colours (Palette Studio). */
  public setFoliageColors(base: THREE.Color, tip: THREE.Color): void {
    (this.material.uniforms.uGrassBaseColor.value as THREE.Color).copy(base);
    (this.material.uniforms.uGrassTipColor.value as THREE.Color).copy(tip);
  }

  /** Live-update directional & ambient light tints from the active theme/palette. */
  public setLightingColors(overall: THREE.Color, ambient: THREE.Color): void {
    (this.material.uniforms.uOverallLightColor.value as THREE.Color).copy(overall);
    (this.material.uniforms.uAmbientTintColor.value as THREE.Color).copy(ambient);
  }

  private computeInstanceCount(packing: number): number {
    const t = THREE.MathUtils.clamp(packing / 3.0, 0.15, 1.0);
    return Math.min(this.maxPlaced, Math.max(1000, Math.floor(this.maxPlaced * t)));
  }

  public setConfig(config: Readonly<V2RenderConfig>): void {
    this.material.uniforms.uWindSpeed.value = config.windSpeed;
    this.material.uniforms.uGrassFineness.value = config.grassFineness;
    this.material.uniforms.uGrassPacking.value = config.grassPacking;
    this.material.uniforms.uPlayerAuraRadius.value = config.playerAuraRadius;
    this.material.uniforms.uPlayerAuraIntensity.value = config.playerAuraIntensity;
    this.material.uniforms.uLocalShadowLift.value = config.localShadowLift;

    this.flowerMaterial.uniforms.uWindSpeed.value = config.windSpeed;
    this.flowerMaterial.uniforms.uGrassFineness.value = config.grassFineness;
    this.flowerMaterial.uniforms.uPlayerAuraRadius.value = config.playerAuraRadius;
    this.flowerMaterial.uniforms.uLocalShadowLift.value = config.localShadowLift;

    this.grassGeo.instanceCount = this.computeInstanceCount(config.grassPacking);
  }

  private writeExclusions(material: THREE.ShaderMaterial, exclusions: GrassExclusion[]): void {
    const value = material.uniforms.uCull.value as Float32Array;
    const count = Math.min(exclusions.length, MAX_EXCLUSIONS);
    for (let i = 0; i < count; i++) {
      const e = exclusions[i];
      value[i * 4 + 0] = e.x;
      value[i * 4 + 1] = e.y;
      value[i * 4 + 2] = e.radius;
      value[i * 4 + 3] = 0;
    }
    material.uniforms.uCullCount.value = count;
  }

  public update(ctx: FrameContext): void {
    const px = ctx.playerPos.x;
    const py = ctx.playerPos.y;
    (this.material.uniforms.uPlayerPos.value as THREE.Vector2).set(px, py);
    this.material.uniforms.uTime.value = ctx.elapsed;
    (this.flowerMaterial.uniforms.uPlayerPos.value as THREE.Vector2).set(px, py);
    this.flowerMaterial.uniforms.uTime.value = ctx.elapsed;

    const dx = px - this.lastSpatialX;
    const dy = py - this.lastSpatialY;
    if (this.spatialDirty || dx * dx + dy * dy > 1.0) {
      this.refreshNearestSpatial(px, py);
    }
  }

  public dispose(): void {
    this.grassGeo.dispose();
    this.material.dispose();
    this.flowerGeo.dispose();
    this.flowerMaterial.dispose();
    this.foliageAtlas.dispose();
    this.fallbackShadowTex.dispose();
  }
}
