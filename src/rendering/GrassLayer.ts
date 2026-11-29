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

const MAX_DARK_SPOTS = 16;
const MAX_EXCLUSIONS = 16;
const GRASS_RING = 56;

// Razor-sharp 8-cell monospace typographic grass / leaf / flower atlas:
// 0:'\', 1:'|', 2:'/', 3:'\'', 4:',', 5:'o', 6:'*', 7:'·'
function buildTypographicFoliageAtlas(): { texture: THREE.CanvasTexture; count: number } {
  const chars = ['\\', '|', '/', "'", ',', 'o', '*', '\u00b7'];
  const tileW = 48;
  const tileH = 64;
  const canvas = document.createElement('canvas');
  canvas.width = chars.length * tileW;
  canvas.height = tileH;
  const ctx = canvas.getContext('2d');

  if (!ctx) {
    throw new Error('Failed to acquire 2D context for typographic foliage atlas');
  }

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  for (let i = 0; i < chars.length; i++) {
    if (i < 3) {
      ctx.font = '600 50px "JetBrains Mono", "Fira Code", Consolas, monospace';
    } else if (i < 5) {
      ctx.font = '600 44px "JetBrains Mono", "Fira Code", Consolas, monospace';
    } else {
      ctx.font = '700 38px "JetBrains Mono", "Fira Code", Consolas, monospace';
    }
    ctx.fillText(chars[i], i * tileW + tileW * 0.5, tileH * 0.52);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;

  return { texture, count: chars.length };
}

const GRASS_VERTEX_SHADER = /* glsl */ `
  attribute vec3 aOffset;
  attribute float aScale;
  attribute float aPhase;
  attribute float aVariety;
  attribute float aLean;
  attribute vec2 aSizeVar;

  uniform float uTime;
  uniform vec2 uPlayerPos;
  uniform float uRing;
  uniform highp sampler2D uTerrainMap;
  uniform float uWorldSize;
  uniform float uSdfRange;
  uniform vec4 uCull[16];
  uniform float uCullCount;
  uniform vec4 uDarkSpots[16];
  uniform float uDarkCount;
  uniform float uHeightScale;
  uniform float uSwayAmp;
  uniform vec2 uClearingCenter;
  uniform float uClearingRadius;
  uniform float uWindSpeed;
  uniform float uGrassFineness;
  uniform float uGrassPacking;
  uniform vec3 uBaseColor;
  uniform vec3 uTipColor;
  uniform vec3 uOverallLightColor;
  uniform vec3 uAmbientTintColor;
  uniform float uPlayerAuraRadius;
  uniform float uPlayerAuraIntensity;
  uniform float uLocalShadowLift;

  varying vec2 vUv;
  varying float vGlyphIdx;
  varying vec3 vColor;

  void main() {
    vUv = uv;

    // Wrap/tile the blade into a 56x56 ring centered on the player so it stays
    // anchored in world space without sliding, and budget never scales with map size.
    vec2 basePos2D = vec2(aOffset.x, -aOffset.z);
    vec2 rel = mod(basePos2D - uPlayerPos + uRing * 0.5, uRing) - uRing * 0.5;
    vec2 wrapped = uPlayerPos + rel;

    // Hide blades inside water, on the dirt footpath, inside buildings, or in Level 2's clearing.
    vec2 terrainUv = (wrapped + uWorldSize * 0.5) / uWorldSize;
    vec4 t = texture2D(uTerrainMap, terrainUv);
    float edgeDist = (t.r * 255.0 - 128.0) / 128.0 * uSdfRange;
    float underwater = edgeDist < 0.35 ? 1.0 : 0.0;
    float hide = underwater;

    // F2 Grass Override Paint Mask (A channel): 128 == neutral, > 180 (0.72) == force
    // grass ON (even across paths/clearings, never underwater), < 75 (0.30) == force OFF.
    if (underwater < 0.5) {
      float grassOff = t.a < 0.30 ? 1.0 : 0.0;
      float grassOn = t.a > 0.72 ? 1.0 : 0.0;
      if (grassOff > 0.5) {
        hide = 1.0;
      } else if (grassOn < 0.5 && t.b > 0.55) {
        hide = 1.0;
      }
    }

    for (int i = 0; i < 16; i++) {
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
    float rimFade = 1.0 - smoothstep(24.0, 28.0, distP);
    float visibleScale = rimFade * (1.0 - hide);

    if (visibleScale < 0.002) {
      vGlyphIdx = 1.0;
      vColor = vec3(0.0);
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    // Gentle undulating wind wave layered on top of each blade's individual resting lean (+/-35 deg).
    float windRate = max(0.15, uWindSpeed) * (0.85 + 0.35 * uSwayAmp);
    float wave = sin(wrapped.x * 0.42 - wrapped.y * 0.28 - uTime * 2.1 * windRate)
               + 0.42 * sin(wrapped.x * 0.92 + wrapped.y * 0.65 - uTime * 2.8 * windRate + aPhase);
    float windAngle = wave * 0.14 * mix(0.70, uSwayAmp, 0.50);
    float totalAngle = aLean + windAngle;

    // Assign stable per-blade typographic glyph based on resting lean + variety (zero wind-popping)
    // and adjust quad rotation so slanted glyphs (\ and /) never double-lean past natural angles.
    float rotAngle = totalAngle;
    if (aVariety > 0.85) {
      vGlyphIdx = aLean < 0.0 ? 3.0 : 4.0; // crisp micro shoots ' and ,
      rotAngle = totalAngle * 0.48;
    } else if (aVariety < 0.34 && aLean < -0.22) {
      vGlyphIdx = 0.0; // \
      rotAngle = totalAngle * 0.42;
    } else if (aVariety < 0.34 && aLean > 0.22) {
      vGlyphIdx = 2.0; // /
      rotAngle = totalAngle * 0.42;
    } else {
      vGlyphIdx = 1.0; // | rotated smoothly across the full +/-35 deg range
    }

    // Darken under tree / building shadow footprints, then gently lift via player local aura.
    float shadowFactor = 1.0;
    for (int i = 0; i < 16; i++) {
      if (float(i) >= uDarkCount) break;
      vec4 s = uDarkSpots[i];
      float d = distance(wrapped, s.xy);
      shadowFactor *= 1.0 - s.w * (1.0 - smoothstep(0.0, s.z, d));
    }

    float pAura = 1.0 - smoothstep(0.45, max(1.3, uPlayerAuraRadius), distP);
    pAura *= pAura;
    float liftedShadow = mix(shadowFactor, 1.0, pAura * uLocalShadowLift * 0.82);

    // Subtle parting cleanly around player boots.
    float pushMask = 1.0 - smoothstep(0.15, 1.5, distP);
    vec2 pushDir = distP > 0.001 ? normalize(toBlade) : vec2(1.0, 0.0);
    vec2 push2D = pushDir * pushMask * 0.36 * uv.y;

    // Organic height/width variation + camera-aligned root-pivoted lean rotation.
    float packWidth = mix(0.92, 1.12, clamp((uGrassPacking - 0.5) / 3.0, 0.0, 1.0));
    float fineScale = (aScale * packWidth) / max(0.5, uGrassFineness);
    float wheatWidthBoost = mix(1.0, 1.16, clamp(uHeightScale - 1.0, 0.0, 1.0));
    float scaleX = fineScale * aSizeVar.x * wheatWidthBoost * visibleScale;
    float scaleY = fineScale * aSizeVar.y * uHeightScale * visibleScale;

    float ca = cos(rotAngle);
    float sa = sin(rotAngle);
    float lx = position.x * scaleX;
    float ly = position.y * scaleY;
    float rx = lx * ca + ly * sa;
    float ry = -lx * sa + ly * ca;

    vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 camUp    = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    vec3 anchor = vec3(wrapped.x + push2D.x, 0.0, -(wrapped.y + push2D.y));
    vec3 worldPos = anchor + camRight * rx + camUp * ry;

    // Root-to-tip grass palette tinted by overall scene light & ambient shadow fill.
    vec3 lightMul = mix(vec3(1.0), uOverallLightColor, 0.55);
    vec3 ambShadow = mix(uBaseColor, uAmbientTintColor * 0.35, 0.22);
    vec3 rootCol = ambShadow * (0.68 + 0.32 * liftedShadow);
    vec3 tipCol  = uTipColor * lightMul * (0.48 + 0.74 * liftedShadow);

    float tiltSheen = clamp(totalAngle * 0.75 + 0.5, 0.0, 1.0);
    float waveSheen = smoothstep(0.18, 0.92, tiltSheen) * 0.18 * liftedShadow;
    float glyphVar = 0.80 + 0.36 * aVariety;
    vec3 ink = mix(rootCol, tipCol, clamp(uv.y * 0.85 + 0.15, 0.0, 1.0)) * glyphVar;
    ink += uOverallLightColor * (waveSheen * 0.18 + pAura * uPlayerAuraIntensity * 0.14);
    vColor = ink;

    gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
  }
`;

const GRASS_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;
  uniform sampler2D uGlyphTex;
  uniform float uGlyphCount;
  varying vec2 vUv;
  varying float vGlyphIdx;
  varying vec3 vColor;

  void main() {
    vec2 atlasUv = vec2((vGlyphIdx + vUv.x) / uGlyphCount, vUv.y);
    float a = texture2D(uGlyphTex, atlasUv).a;
    if (a < 0.44) discard;
    gl_FragColor = vec4(vColor, 1.0);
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
  uniform float uWorldSize;
  uniform float uSdfRange;
  uniform vec4 uCull[16];
  uniform float uCullCount;
  uniform vec2 uClearingCenter;
  uniform float uClearingRadius;
  uniform vec3 uFlowerColor;
  uniform vec3 uFlowerAccentColor;

  varying vec2 vUv;
  varying float vGlyph;
  varying vec3 vCol;

  void main() {
    vUv = uv;
    vGlyph = aGlyph;

    vec2 basePos2D = vec2(aOffset.x, -aOffset.z);
    vec2 rel = mod(basePos2D - uPlayerPos + uRing * 0.5, uRing) - uRing * 0.5;
    vec2 wrapped = uPlayerPos + rel;

    float rimFade = 1.0 - smoothstep(24.0, 28.0, length(rel));

    vec2 terrainUv = (wrapped + uWorldSize * 0.5) / uWorldSize;
    vec4 t = texture2D(uTerrainMap, terrainUv);
    float edgeDist = (t.r * 255.0 - 128.0) / 128.0 * uSdfRange;
    float underwater = edgeDist < 0.35 ? 1.0 : 0.0;
    float hide = underwater;

    if (underwater < 0.5) {
      float grassOff = t.a < 0.30 ? 1.0 : 0.0;
      float grassOn = t.a > 0.72 ? 1.0 : 0.0;
      if (grassOff > 0.5) {
        hide = 1.0;
      } else if (grassOn < 0.5 && t.b > 0.55) {
        hide = 1.0;
      }
    }

    for (int i = 0; i < 16; i++) {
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
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    float windRate = max(0.15, uWindSpeed) * (0.85 + 0.35 * uSwayAmp);
    float sway = sin(wrapped.x * 0.52 + uTime * 2.1 * windRate) * 0.04 * uSwayAmp;
    float tw = 0.86 + 0.20 * sin(wrapped.x * 3.7 - wrapped.y * 2.9 + uTime * 2.1);
    vec3 baseCol = mix(uFlowerColor, uFlowerAccentColor, aIsAccent);
    vCol = baseCol * aBright * tw;

    float sc = (1.0 / max(0.6, uGrassFineness)) * visibleScale;
    vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 camUp    = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    vec3 anchor = vec3(wrapped.x, 0.03 * uHeightScale, -wrapped.y);
    vec3 wp = anchor + camRight * (position.x * sc + sway) + camUp * (position.y * sc * mix(1.0, uHeightScale, 0.55));
    gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  }
`;

const FLOWER_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;
  uniform sampler2D uGlyphTex;
  uniform float uGlyphCount;
  varying vec2 vUv;
  varying float vGlyph;
  varying vec3 vCol;

  void main() {
    vec2 atlasUv = vec2((vGlyph + vUv.x) / uGlyphCount, vUv.y);
    float a = texture2D(uGlyphTex, atlasUv).a;
    if (a < 0.46) discard;
    gl_FragColor = vec4(vCol, 1.0);
  }
`;

/**
 * Engine V2.2 typographic foliage layer (\ | / ' , blades and o * · wildflowers)
 * using camera-facing instanced quads wrapped seamlessly in a 56x56 ring around
 * the player. Fully compatible with TerrainGrid water/path/F2-brush overrides,
 * building footprint exclusions, shadow dark spots, and Level 2's wheat clearing.
 */
export class GrassLayer implements IRenderLayer {
  public readonly object3D = new THREE.Group();
  private readonly foliageAtlas: THREE.CanvasTexture;
  private readonly mesh: THREE.Mesh;
  private readonly flowers: THREE.Mesh;
  private readonly grassGeo: THREE.InstancedBufferGeometry;
  private readonly flowerGeo: THREE.InstancedBufferGeometry;
  private readonly material: THREE.ShaderMaterial;
  private readonly flowerMaterial: THREE.ShaderMaterial;
  private readonly maxPlaced: number;

  constructor(terrain: TerrainGrid, options: GrassOptions = {}, count = 180000, areaSize = GRASS_RING) {
    const cfg = options.config ?? V2_RENDER_DEFAULTS;
    const atlas = buildTypographicFoliageAtlas();
    this.foliageAtlas = atlas.texture;

    // Ensure a generous instanced blade pool so grassPacking scales real visible density
    // without hitting an early cap, even if a caller passes a legacy count.
    const totalBlades = Math.max(count, 180000);

    // 1. Typographic Grass Blades (\ | / ' ,) clustered into organic multi-angle tufts
    const baseQuad = new THREE.PlaneGeometry(0.22, 0.37);
    baseQuad.translate(0, 0.18, 0);
    this.grassGeo = new THREE.InstancedBufferGeometry();
    this.grassGeo.index = baseQuad.index;
    this.grassGeo.attributes.position = baseQuad.attributes.position;
    this.grassGeo.attributes.uv = baseQuad.attributes.uv;

    const offsets = new Float32Array(totalBlades * 3);
    const scales = new Float32Array(totalBlades);
    const phases = new Float32Array(totalBlades);
    const varieties = new Float32Array(totalBlades);
    const leans = new Float32Array(totalBlades);
    const sizeVars = new Float32Array(totalBlades * 2);

    let seed = 2026;
    const rand = (): number => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    // Seamless periodic 2D value noise over [0, areaSize) so clumped tufts wrap cleanly across the 56x56 ring.
    const periodicHash = (ix: number, iy: number, period: number, salt: number): number => {
      const wx = ((ix % period) + period) % period;
      const wy = ((iy % period) + period) % period;
      const h = Math.sin(wx * 127.1 + wy * 311.7 + salt * 74.7) * 43758.5453123;
      return h - Math.floor(h);
    };
    const periodicNoise = (x: number, y: number, period: number, salt: number): number => {
      const u = ((x / areaSize) + 0.5) * period;
      const v = ((y / areaSize) + 0.5) * period;
      const ix = Math.floor(u);
      const iy = Math.floor(v);
      const fx = u - ix;
      const fy = v - iy;
      const sx = fx * fx * (3 - 2 * fx);
      const sy = fy * fy * (3 - 2 * fy);
      const n00 = periodicHash(ix, iy, period, salt);
      const n10 = periodicHash(ix + 1, iy, period, salt);
      const n01 = periodicHash(ix, iy + 1, period, salt);
      const n11 = periodicHash(ix + 1, iy + 1, period, salt);
      const nx0 = n00 + (n10 - n00) * sx;
      const nx1 = n01 + (n11 - n01) * sx;
      return nx0 + (nx1 - nx0) * sy;
    };
    const smoothstep = (e0: number, e1: number, x: number): number => {
      const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
      return t * t * (3 - 2 * t);
    };
    const sampleClumpDensity = (x: number, y: number): number => {
      const n1 = periodicNoise(x, y, 14, 1); // ~4.0 unit meadow mounds & dark pockets
      const n2 = periodicNoise(x, y, 28, 2); // ~2.0 unit medium tufts
      const n3 = periodicNoise(x, y, 42, 3); // ~1.3 unit tight tuft cores
      const fbm = n1 * 0.50 + n2 * 0.35 + n3 * 0.15;
      return 0.04 + 0.96 * smoothstep(0.34, 0.70, fbm);
    };
    const wrapCoord = (c: number): number => {
      const half = areaSize * 0.5;
      return ((((c + half) % areaSize) + areaSize) % areaSize) - half;
    };

    const maxLeanRad = (35 * Math.PI) / 180;
    let idx = 0;
    while (idx < totalBlades) {
      // Pick a clump-biased anchor via rejection sampling so dense tufts leave small near-black pockets.
      let cx = (rand() - 0.5) * areaSize;
      let cy = (rand() - 0.5) * areaSize;
      let clump = sampleClumpDensity(cx, cy);
      for (let attempt = 0; attempt < 6; attempt++) {
        if (rand() < clump) break;
        cx = (rand() - 0.5) * areaSize;
        cy = (rand() - 0.5) * areaSize;
        clump = sampleClumpDensity(cx, cy);
      }

      // ~55% of placements spawn tight 3-6 blade fanning micro-tufts; rest scatter organically inside clumps.
      const tuftCount = rand() < 0.55 ? 3 + Math.floor(rand() * 4) : 1;
      for (let k = 0; k < tuftCount && idx < totalBlades; k++) {
        const spread = tuftCount > 1 ? 0.16 : 0.0;
        const ox = tuftCount > 1 ? (rand() - 0.5) * 2.0 * spread : 0.0;
        const oy = tuftCount > 1 ? (rand() - 0.5) * 2.0 * spread : 0.0;
        const gx = wrapCoord(cx + ox);
        const gy = wrapCoord(cy + oy);

        offsets[idx * 3 + 0] = gx;
        offsets[idx * 3 + 1] = 0.0;
        offsets[idx * 3 + 2] = -gy;

        // Taller in dense tuft centers, shorter at tuft edges.
        const tuftHeightBoost = 0.80 + 0.34 * clump;
        scales[idx] = (0.72 + rand() * 0.52) * tuftHeightBoost;
        phases[idx] = rand() * Math.PI * 2;
        varieties[idx] = rand();

        // Randomized resting lean within +/-35 deg; micro-tuft blades fan outward from their shared center.
        const fanBias = tuftCount > 1 ? (ox / Math.max(0.04, spread)) * 0.45 : 0.0;
        const rawLean = (rand() * 2.0 - 1.0) * 0.85 + fanBias;
        leans[idx] = Math.max(-maxLeanRad, Math.min(maxLeanRad, rawLean * maxLeanRad));

        // Independent width and height variation to break any parallel-stick uniformity.
        sizeVars[idx * 2 + 0] = 0.78 + rand() * 0.44;
        sizeVars[idx * 2 + 1] = 0.72 + rand() * 0.58;
        idx++;
      }
    }

    this.grassGeo.setAttribute('aOffset', new THREE.InstancedBufferAttribute(offsets, 3));
    this.grassGeo.setAttribute('aScale', new THREE.InstancedBufferAttribute(scales, 1));
    this.grassGeo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(phases, 1));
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
        uWorldSize: { value: terrain.worldSize },
        uSdfRange: { value: SDF_RANGE },
        uCull: { value: cullUniforms },
        uCullCount: { value: 0 },
        uDarkSpots: { value: darkSpotUniforms },
        uDarkCount: { value: 0 },
        uBaseColor: { value: options.foliageBase?.clone() ?? new THREE.Color(cfg.grassBaseColor) },
        uTipColor: { value: options.foliageTip?.clone() ?? new THREE.Color(cfg.grassTipColor) },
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
      },
      transparent: false,
      depthTest: true,
      depthWrite: false,
    });

    this.mesh = new THREE.Mesh(this.grassGeo, this.material);
    this.mesh.frustumCulled = false;
    this.object3D.add(this.mesh);

    // 2. Tiny Pinpoint Wildflowers & Dewdrops (o, *, ·) — shrunk ~55% to crisp silver-white pinpoints
    const flowerCount = 2200;
    const fQuad = new THREE.PlaneGeometry(0.086, 0.10);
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
    // Keep Level 2 warm poppies intact; Level 1 uses only very rare (3%) subtle accent specks.
    const accentChance = warm ? 0.55 : 0.03;

    // Stratified jittered grid biased into grass tufts prevents overlapping blurry double-dots.
    const gridSide = Math.ceil(Math.sqrt(flowerCount));
    const cellStep = areaSize / gridSide;
    let fPlaced = 0;
    for (let gyi = 0; gyi < gridSide && fPlaced < flowerCount; gyi++) {
      for (let gxi = 0; gxi < gridSide && fPlaced < flowerCount; gxi++) {
        let fx = -areaSize * 0.5 + (gxi + 0.18 + rand() * 0.64) * cellStep;
        let fy = -areaSize * 0.5 + (gyi + 0.18 + rand() * 0.64) * cellStep;
        if (sampleClumpDensity(fx, fy) < 0.28) {
          // Nudge once toward a nearby grass tuft so pinpoints sit in foliage rather than dark pockets.
          fx = wrapCoord(fx + (rand() - 0.5) * cellStep * 1.2);
          fy = wrapCoord(fy + (rand() - 0.5) * cellStep * 1.2);
        }

        fOffsets[fPlaced * 3 + 0] = fx;
        fOffsets[fPlaced * 3 + 1] = 0.03;
        fOffsets[fPlaced * 3 + 2] = -fy;

        const rt = rand();
        if (warm) {
          fGlyph[fPlaced] = rt < 0.36 ? 5.0 : rt < 0.72 ? 6.0 : 7.0;
        } else {
          // Level 1: mostly crisp pinpoint · and tiny o dewdrops, with sparse tiny * specks.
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
      },
      transparent: false,
      depthTest: true,
      depthWrite: false,
    });

    this.flowers = new THREE.Mesh(this.flowerGeo, this.flowerMaterial);
    this.flowers.frustumCulled = false;
    this.object3D.add(this.flowers);
  }

  /** Shadow footprints that darken the grass (trees, buildings, props). */
  public setDarkSpots(spots: GrassDarkSpot[]): void {
    const value = this.material.uniforms.uDarkSpots.value as Float32Array;
    const count = Math.min(spots.length, MAX_DARK_SPOTS);
    for (let i = 0; i < count; i++) {
      const s = spots[i];
      value[i * 4 + 0] = s.x;
      value[i * 4 + 1] = s.y;
      value[i * 4 + 2] = s.radius;
      value[i * 4 + 3] = s.strength;
    }
    this.material.uniforms.uDarkCount.value = count;
  }

  /** Building footprints whose grass blades + wildflowers are hidden entirely. */
  public setBuildingExclusions(exclusions: GrassExclusion[]): void {
    this.writeExclusions(this.material, exclusions);
    this.writeExclusions(this.flowerMaterial, exclusions);
  }

  /** Live-update the blade base/tip colours (Palette Studio). */
  public setFoliageColors(base: THREE.Color, tip: THREE.Color): void {
    (this.material.uniforms.uBaseColor.value as THREE.Color).copy(base);
    (this.material.uniforms.uTipColor.value as THREE.Color).copy(tip);
  }

  /** Live-update directional & ambient light tints from the active theme/palette. */
  public setLightingColors(overall: THREE.Color, ambient: THREE.Color): void {
    (this.material.uniforms.uOverallLightColor.value as THREE.Color).copy(overall);
    (this.material.uniforms.uAmbientTintColor.value as THREE.Color).copy(ambient);
  }

  private computeInstanceCount(packing: number): number {
    const t = THREE.MathUtils.clamp(packing / 3.5, 0.08, 1.0);
    return Math.max(1000, Math.floor(this.maxPlaced * t));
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
    (this.material.uniforms.uPlayerPos.value as THREE.Vector2).set(ctx.playerPos.x, ctx.playerPos.y);
    this.material.uniforms.uTime.value = ctx.elapsed;
    (this.flowerMaterial.uniforms.uPlayerPos.value as THREE.Vector2).set(ctx.playerPos.x, ctx.playerPos.y);
    this.flowerMaterial.uniforms.uTime.value = ctx.elapsed;
  }

  public dispose(): void {
    this.grassGeo.dispose();
    this.material.dispose();
    this.flowerGeo.dispose();
    this.flowerMaterial.dispose();
    this.foliageAtlas.dispose();
  }
}
