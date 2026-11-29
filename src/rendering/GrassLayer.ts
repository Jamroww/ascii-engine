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

    // Undulating 2D wind wave flips typographic grass characters between \, |, / (and short ' , shoots).
    float windRate = max(0.15, uWindSpeed) * (0.85 + 0.35 * uSwayAmp);
    float wave = sin(wrapped.x * 0.42 - wrapped.y * 0.28 - uTime * 2.2 * windRate)
               + 0.42 * sin(wrapped.x * 0.92 + wrapped.y * 0.65 - uTime * 3.0 * windRate + aPhase);
    float tilt = clamp(wave * 0.56 * mix(1.0, uSwayAmp, 0.35), -1.0, 1.0);

    if (aVariety > 0.87) {
      vGlyphIdx = tilt < 0.0 ? 3.0 : 4.0; // crisp micro shoots ' and ,
    } else {
      vGlyphIdx = tilt < -0.22 ? 0.0 : (tilt > 0.22 ? 2.0 : 1.0); // \, |, /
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

    // Tightly woven screen-aligned typographic blade scaling (+ Level 2 tall wheat height/sway).
    float packWidth = mix(0.94, 1.14, clamp((uGrassPacking - 0.5) / 2.0, 0.0, 1.0));
    float fineScale = (aScale * packWidth) / max(0.5, uGrassFineness);
    float wheatWidthBoost = mix(1.0, 1.16, clamp(uHeightScale - 1.0, 0.0, 1.0));
    float scaleX = fineScale * wheatWidthBoost * visibleScale;
    float scaleY = fineScale * uHeightScale * visibleScale;
    float lateralSway = wave * 0.075 * max(0.0, uSwayAmp - 0.6) * uv.y * visibleScale;

    vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 camUp    = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    vec3 anchor = vec3(wrapped.x + push2D.x, 0.0, -(wrapped.y + push2D.y));
    vec3 worldPos = anchor + camRight * (position.x * scaleX + lateralSway) + camUp * (position.y * scaleY);

    // Root-to-tip grass palette tinted by overall scene light & ambient shadow fill.
    vec3 lightMul = mix(vec3(1.0), uOverallLightColor, 0.58);
    vec3 ambShadow = mix(uBaseColor, uAmbientTintColor * 0.45, 0.28);
    vec3 rootCol = ambShadow * (0.72 + 0.28 * liftedShadow);
    vec3 tipCol  = uTipColor * lightMul * (0.45 + 0.72 * liftedShadow);

    float waveSheen = smoothstep(0.15, 0.92, tilt * 0.5 + 0.5) * 0.22 * liftedShadow;
    float glyphVar = 0.84 + 0.32 * aVariety;
    vec3 ink = mix(rootCol, tipCol, clamp(uv.y * 0.85 + 0.15, 0.0, 1.0)) * glyphVar;
    ink += uOverallLightColor * (waveSheen * 0.20 + pAura * uPlayerAuraIntensity * 0.16);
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
    float sway = sin(wrapped.x * 0.52 + uTime * 2.1 * windRate) * 0.06 * uSwayAmp;
    float tw = 0.80 + 0.28 * sin(wrapped.x * 3.7 - wrapped.y * 2.9 + uTime * 2.3);
    vec3 baseCol = mix(uFlowerColor, uFlowerAccentColor, aIsAccent);
    vCol = baseCol * aBright * tw;

    float sc = (1.15 / max(0.6, uGrassFineness)) * visibleScale;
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
    if (a < 0.42) discard;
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

  constructor(terrain: TerrainGrid, options: GrassOptions = {}, count = 87400, areaSize = GRASS_RING) {
    const cfg = options.config ?? V2_RENDER_DEFAULTS;
    const atlas = buildTypographicFoliageAtlas();
    this.foliageAtlas = atlas.texture;

    // 1. Typographic Grass Blades (\ | / ' ,)
    const baseQuad = new THREE.PlaneGeometry(0.23, 0.38);
    baseQuad.translate(0, 0.18, 0);
    this.grassGeo = new THREE.InstancedBufferGeometry();
    this.grassGeo.index = baseQuad.index;
    this.grassGeo.attributes.position = baseQuad.attributes.position;
    this.grassGeo.attributes.uv = baseQuad.attributes.uv;

    const offsets = new Float32Array(count * 3);
    const scales = new Float32Array(count);
    const phases = new Float32Array(count);
    const varieties = new Float32Array(count);

    let seed = 2026;
    const rand = (): number => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    for (let i = 0; i < count; i++) {
      const gx = (rand() - 0.5) * areaSize;
      const gy = (rand() - 0.5) * areaSize;
      offsets[i * 3 + 0] = gx;
      offsets[i * 3 + 1] = 0.0;
      offsets[i * 3 + 2] = -gy;
      scales[i] = 0.74 + rand() * 0.54;
      phases[i] = rand() * Math.PI * 2;
      varieties[i] = rand();
    }

    this.grassGeo.setAttribute('aOffset', new THREE.InstancedBufferAttribute(offsets, 3));
    this.grassGeo.setAttribute('aScale', new THREE.InstancedBufferAttribute(scales, 1));
    this.grassGeo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(phases, 1));
    this.grassGeo.setAttribute('aVariety', new THREE.InstancedBufferAttribute(varieties, 1));
    this.maxPlaced = count;
    this.grassGeo.instanceCount = Math.max(
      500,
      Math.floor(count * Math.min(1.0, cfg.grassPacking / 2.5)),
    );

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

    // 2. Crisp Monospace Wildflowers & Dewdrops (o, *, ·)
    const flowerCount = Math.floor(count * 0.025);
    const fQuad = new THREE.PlaneGeometry(0.19, 0.22);
    fQuad.translate(0, 0.22, 0);
    this.flowerGeo = new THREE.InstancedBufferGeometry();
    this.flowerGeo.index = fQuad.index;
    this.flowerGeo.attributes.position = fQuad.attributes.position;
    this.flowerGeo.attributes.uv = fQuad.attributes.uv;

    const fOffsets = new Float32Array(flowerCount * 3);
    const fGlyph = new Float32Array(flowerCount);
    const fAccent = new Float32Array(flowerCount);
    const fBright = new Float32Array(flowerCount);

    const warm = options.warmWildflowers === true;
    const accentChance = warm ? 0.55 : 0.15;

    for (let i = 0; i < flowerCount; i++) {
      const fx = (rand() - 0.5) * areaSize;
      const fy = (rand() - 0.5) * areaSize;
      fOffsets[i * 3 + 0] = fx;
      fOffsets[i * 3 + 1] = 0.03;
      fOffsets[i * 3 + 2] = -fy;

      const rt = rand();
      fGlyph[i] = rt < 0.36 ? 5.0 : rt < 0.72 ? 6.0 : 7.0; // o, *, ·
      fAccent[i] = rand() < accentChance ? 1.0 : 0.0;
      fBright[i] = 0.84 + rand() * 0.42;
    }

    this.flowerGeo.setAttribute('aOffset', new THREE.InstancedBufferAttribute(fOffsets, 3));
    this.flowerGeo.setAttribute('aGlyph', new THREE.InstancedBufferAttribute(fGlyph, 1));
    this.flowerGeo.setAttribute('aIsAccent', new THREE.InstancedBufferAttribute(fAccent, 1));
    this.flowerGeo.setAttribute('aBright', new THREE.InstancedBufferAttribute(fBright, 1));
    this.flowerGeo.instanceCount = flowerCount;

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

  public setConfig(config: Readonly<V2RenderConfig>): void {
    this.material.uniforms.uWindSpeed.value = config.windSpeed;
    this.material.uniforms.uGrassFineness.value = config.grassFineness;
    this.material.uniforms.uGrassPacking.value = config.grassPacking;
    this.material.uniforms.uPlayerAuraRadius.value = config.playerAuraRadius;
    this.material.uniforms.uPlayerAuraIntensity.value = config.playerAuraIntensity;
    this.material.uniforms.uLocalShadowLift.value = config.localShadowLift;

    this.flowerMaterial.uniforms.uWindSpeed.value = config.windSpeed;
    this.flowerMaterial.uniforms.uGrassFineness.value = config.grassFineness;

    this.grassGeo.instanceCount = Math.max(
      500,
      Math.floor(this.maxPlaced * Math.min(1.0, config.grassPacking / 2.5)),
    );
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
