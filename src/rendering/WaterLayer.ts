import * as THREE from 'three';
import type { FrameContext, IRenderLayer } from '../core/types';
import { SDF_RANGE } from '../core/TerrainGrid';
import type { TerrainGrid } from '../core/TerrainGrid';
import { V2_RENDER_DEFAULTS, type V2RenderConfig } from './V2RenderConfig';

/** A warm light source reflected as a shimmering streak on the water. */
export interface WaterLight {
  x: number;
  y: number;
  radius: number;
  intensity: number;
}

/** A rock, boulder, or piling obstacle deflecting river currents via 2D potential flow. */
export interface WaterRock {
  x: number;
  y: number;
  radius: number;
  height?: number;
}

const MAX_WATER_LIGHTS = 8;
const MAX_WATER_ROCKS = 12;
const MAX_WAKE_NODES = 32;

// Downstream river flow vector in gameplay 2D coordinates (x = east, y = north).
// Act 1 river flows south-southwest from the castle bridge into the harbor bay.
const FLOW_RAW_X = -0.32;
const FLOW_RAW_Y = -0.95;
const FLOW_LEN = Math.hypot(FLOW_RAW_X, FLOW_RAW_Y);
const FLOW_DIR_X = FLOW_RAW_X / FLOW_LEN;
const FLOW_DIR_Y = FLOW_RAW_Y / FLOW_LEN;

const WATER_VERTEX_SHADER = /* glsl */ `
  varying vec2 vWorld;
  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vWorld = vec2(world.x, -world.z);
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;

const WATER_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;

  uniform sampler2D uTerrainMap;
  uniform float uWorldSize;
  uniform float uSdfRange;
  uniform float uTime;
  uniform vec2 uPlayerPos;
  uniform float uPlayerInRiver;
  uniform vec4 uRocks[${MAX_WATER_ROCKS}];
  uniform float uRockCount;
  uniform vec4 uWakeNodes[${MAX_WAKE_NODES}];
  uniform vec2 uWakeDirs[${MAX_WAKE_NODES}];
  uniform vec4 uLights[${MAX_WATER_LIGHTS}];
  uniform float uLightCount;
  uniform sampler2D uPlayerReflectionTex;
  uniform vec2 uScreenResolution;
  uniform vec3 uWaterColor;
  uniform float uFlowSpeed;
  uniform float uWakeStrength;
  uniform int uWaterMode; // 1 = true-ascii, 0 = hybrid smooth

  varying vec2 vWorld;

  float wHash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
  }

  float wNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(wHash(i), wHash(i + vec2(1.0, 0.0)), f.x),
      mix(wHash(i + vec2(0.0, 1.0)), wHash(i + vec2(1.0, 1.0)), f.x),
      f.y
    );
  }

  float wFbm(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    for (int i = 0; i < 3; i++) {
      v += a * wNoise(p);
      p *= 2.04;
      a *= 0.5;
    }
    return v;
  }

  // Dual-phase animated flow-map advection along singularity-free potential-flow coordinates.
  float dualPhaseFlowFbm(vec2 streamCoord, float time, float speed, float scale) {
    vec2 streamUV = vec2(streamCoord.x * scale * 1.25, streamCoord.y * scale * 0.46);
    float cycle = time * (0.04 + speed * 0.55);
    float p0 = fract(cycle);
    float p1 = fract(cycle + 0.5);
    float blend = abs(2.0 * p0 - 1.0);

    float n0 = wFbm(streamUV - vec2(0.0, p0 * 2.6));
    float n1 = wFbm(streamUV - vec2(0.0, p1 * 2.6) + vec2(4.3, 2.7));
    return mix(n0, n1, blend);
  }

  // Crisp procedural cratered lunar disc (dark maria + crater rims + limb darkening).
  float evaluateMoonCraterPattern(vec2 md, float radius) {
    float r = length(md) / radius;
    if (r > 1.0) return 0.0;

    float limb = smoothstep(1.0, 0.84, r) * (0.58 + 0.42 * sqrt(max(0.0, 1.0 - r * r * 0.78)));
    float maria = smoothstep(0.38, 0.66, wFbm(md * 1.15 + vec2(1.4, -0.8)));
    float highlands = mix(0.94, 0.30, maria);

    float c1 = length(md - vec2(-0.42,  0.34));
    float c2 = length(md - vec2( 0.50, -0.26));
    float c3 = length(md - vec2(-0.14, -0.52));
    float c4 = length(md - vec2( 0.28,  0.48));
    float craterShade = 1.0;
    craterShade -= smoothstep(0.42, 0.14, c1) * 0.42;
    craterShade += (1.0 - smoothstep(0.0, 0.10, abs(c1 - 0.36))) * 0.24;
    craterShade -= smoothstep(0.32, 0.10, c2) * 0.38;
    craterShade += (1.0 - smoothstep(0.0, 0.08, abs(c2 - 0.27))) * 0.22;
    craterShade -= smoothstep(0.28, 0.08, c3) * 0.34;
    craterShade += (1.0 - smoothstep(0.0, 0.07, abs(c3 - 0.23))) * 0.18;
    craterShade -= smoothstep(0.22, 0.06, c4) * 0.30;

    float microGrain = 0.86 + 0.26 * wNoise(md * 5.2);
    return clamp(limb * highlands * craterShade * microGrain, 0.0, 1.0);
  }

  void evaluateCreekDynamics(
    vec2 xy,
    float time,
    float flowSpeed,
    out vec2 streamCoord,
    out float rockFoam,
    out float dynamicWake,
    out float waveRipple
  ) {
    vec2 baseDir = vec2(${FLOW_DIR_X.toFixed(6)}, ${FLOW_DIR_Y.toFixed(6)});
    vec2 perpDir = vec2(${(-FLOW_DIR_Y).toFixed(6)}, ${FLOW_DIR_X.toFixed(6)});

    // Fixed orthogonal river space (x = cross-stream, y = downstream) — zero seam discontinuities.
    streamCoord = vec2(dot(xy, perpDir), dot(xy, baseDir));
    float calmRate = 0.55 + flowSpeed * 2.4;
    rockFoam = 0.0;

    // 1. Singularity-free 2D potential-flow streamlines & gentle collars around up to 12 nearby rocks.
    for (int i = 0; i < ${MAX_WATER_ROCKS}; i++) {
      if (float(i) >= uRockCount) break;
      vec2 rPos = uRocks[i].xy;
      float rRad = max(0.35, uRocks[i].z);
      vec2 d = xy - rPos;
      float r2 = dot(d, d);
      float dist = sqrt(r2);
      float rad2 = rRad * rRad * 1.45;
      float sPerp = dot(d, perpDir);
      float sDown = dot(d, baseDir);

      // Continuous potential-flow deflection around circular obstacle (smooth across sPerp = 0).
      float falloff = exp(-r2 / max(0.45, rad2 * 3.4));
      streamCoord.x -= sPerp * (rad2 / (r2 + rad2 * 0.55)) * falloff * 0.88;
      streamCoord.y -= (rad2 / (r2 + rad2 * 0.75)) * falloff * 0.28;

      vec2 n = d / max(dist, 0.001);
      float into = dot(baseDir, n);
      float waveTick = 0.68 + 0.32 * sin(dist * 4.2 - time * calmRate);
      float bowCollar = (1.0 - smoothstep(0.0, 0.38, abs(dist - rRad * 1.12)))
                      * (0.45 + 0.55 * smoothstep(-0.3, 0.85, -into));

      float vArm = abs(abs(sPerp) - (rRad * 0.62 + max(0.0, sDown) * 0.24));
      float animPulse = 0.68 + 0.32 * sin(sDown * 3.4 - time * calmRate);
      float vLine = (1.0 - smoothstep(0.0, 0.28, vArm))
                  * smoothstep(0.0, 0.45, sDown)
                  * (1.0 - smoothstep(1.8, 4.0, sDown))
                  * animPulse;
      float eddy = (1.0 - smoothstep(0.0, rRad * 0.95, abs(sPerp)))
                 * smoothstep(0.1, 0.6, sDown)
                 * (1.0 - smoothstep(1.0, 2.5, sDown))
                 * waveTick;

      rockFoam += bowCollar * 0.68 * waveTick + vLine * 0.62 + eddy * 0.28;
    }

    // 2. Live 32-node dynamic wake ring buffer (smoothly advected downstream in CPU update).
    dynamicWake = 0.0;
    waveRipple = 0.0;
    for (int i = 0; i < ${MAX_WAKE_NODES}; i++) {
      vec4 wn = uWakeNodes[i];
      float age = wn.z;
      float inten = wn.w;
      if (age > 2.8 || inten <= 0.001) continue;

      vec2 d = xy - wn.xy;
      float dist = length(d);
      float lifeFade = (1.0 - smoothstep(0.0, 2.8, age)) * smoothstep(0.0, 0.14, age);

      float rOuter = 0.20 + age * (0.72 + inten * 0.28);
      float rInner = max(0.08, rOuter - 0.30);
      float ringOuter = 1.0 - smoothstep(0.0, 0.18 + age * 0.06, abs(dist - rOuter));
      float ringInner = 1.0 - smoothstep(0.0, 0.16 + age * 0.05, abs(dist - rInner));

      vec2 wDir = uWakeDirs[i];
      float along = dot(d, wDir);
      float crossW = abs(dot(d, vec2(-wDir.y, wDir.x)));
      float vortex = (1.0 - smoothstep(0.0, 0.28 + age * 0.24, crossW))
                   * (1.0 - smoothstep(0.0, 0.52 + age * 0.38, abs(along)));

      float contrib = (ringOuter * 0.72 + ringInner * 0.36 + vortex * 0.40) * lifeFade * inten;
      dynamicWake += contrib;
      waveRipple += (ringOuter - ringInner * 0.55) * lifeFade * inten;
    }

    // 3. Calm, non-oscillating potential-flow parting around standing player boots.
    if (uPlayerInRiver > 0.5) {
      vec2 pd = xy - uPlayerPos;
      float pR2 = dot(pd, pd);
      float pDist = sqrt(pR2);
      float pPerp = dot(pd, perpDir);
      float pDown = dot(pd, baseDir);

      float pFalloff = exp(-pR2 / 2.2);
      streamCoord.x -= pPerp * (0.48 / (pR2 + 0.35)) * pFalloff * 0.82;

      float bow = (1.0 - smoothstep(0.0, 0.30, abs(pDist - 0.48)))
                * (0.75 + 0.25 * sin(pDist * 4.5 - time * calmRate * 1.1));
      float vArm = abs(abs(pPerp) - (0.30 + max(0.0, pDown) * 0.24));
      float ribbonAnim = 0.72 + 0.28 * sin(pDown * 3.2 - time * calmRate * 1.15);
      float vRib = (1.0 - smoothstep(0.0, 0.24, vArm))
                 * smoothstep(0.0, 0.35, pDown)
                 * (1.0 - smoothstep(1.6, 3.4, pDown))
                 * ribbonAnim;

      dynamicWake += bow * 0.42 + vRib * 0.52;
      waveRipple += bow * 0.28;
    }
  }

  void main() {
    vec2 uv = (vWorld + uWorldSize * 0.5) / uWorldSize;
    vec4 t = texture2D(uTerrainMap, uv);

    // R = river signed distance field (128 == shoreline, negative == inside water).
    float edgeDist = (t.r * 255.0 - 128.0) / 128.0 * uSdfRange;
    if (edgeDist > 0.04) discard;

    float blight = t.g;

    vec2 streamCoord;
    float rockFoam;
    float dynWake;
    float waveRip;
    evaluateCreekDynamics(vWorld, uTime, uFlowSpeed, streamCoord, rockFoam, dynWake, waveRip);

    float calmRate = 0.55 + uFlowSpeed * 2.4;
    float depthMask = smoothstep(0.0, -2.2, edgeDist);

    // Settings Water channel base tint (sRGB -> physical linear), preserving reflections.
    vec3 lin = pow(max(uWaterColor, vec3(0.0)), vec3(2.2));
    vec3 shallowCol = mix(vec3(0.018, 0.044, 0.072), lin * 0.34, 0.72);
    vec3 deepCol    = mix(vec3(0.008, 0.022, 0.044), lin * 0.14, 0.72);
    vec3 col = mix(shallowCol, deepCol, depthMask);

    // Smooth potential-flow water current sheen.
    float sheen = dualPhaseFlowFbm(streamCoord, uTime, uFlowSpeed, 0.90);
    vec3 sheenTint = mix(vec3(0.032, 0.062, 0.104), lin * 0.52 + vec3(0.012, 0.024, 0.042), 0.55);
    col += sheenTint * smoothstep(0.24, 0.78, sheen) * (0.45 + 0.55 * depthMask);

    // Recessed bank overhang shadow beneath dark grassy lip.
    float bankShadow = smoothstep(-0.85, -0.02, edgeDist);
    col = mix(col, vec3(0.002, 0.005, 0.010), bankShadow * 0.88);

    // Warm bank / lantern reflections (8 nearest lights, capped linear output).
    vec3 lightAccum = vec3(0.0);
    for (int i = 0; i < ${MAX_WATER_LIGHTS}; i++) {
      if (float(i) >= uLightCount) break;
      vec4 L = uLights[i];
      vec2 d = vWorld - L.xy;
      float rx = clamp(L.z, 2.0, 2.8);
      float rz = rx * 0.65;
      float fallX = 1.0 - smoothstep(0.0, rx, abs(d.x));
      float fallZ = 1.0 - smoothstep(0.0, rz, abs(d.y));
      float fall = fallX * fallZ;
      float intensity = min(L.w, 0.85);
      float ripple = 0.65 + 0.35 * sin(vWorld.y * 7.5 - uTime * calmRate * 1.4 + float(i) * 1.7);
      lightAccum += vec3(0.22, 0.10, 0.02) * fall * intensity * ripple;
    }
    col += min(lightAccum, vec3(0.26, 0.13, 0.03)) * (1.0 - bankShadow * 0.6);

    // Exact-height planar mirrored reflection of player & shoreline silhouettes.
    float worldZ = -vWorld.y;
    float refVis = 0.0;
    vec3 refContrib = vec3(0.0);
    if (uScreenResolution.x > 2.0) {
      vec2 refUv = gl_FragCoord.xy / uScreenResolution;
      refUv.x += sin(worldZ * 9.0 + uTime * calmRate * 1.4) * 0.0018 + waveRip * 0.0065 * uWakeStrength;
      refUv.y += waveRip * 0.0030 * uWakeStrength;
      vec4 ref = texture2D(uPlayerReflectionTex, clamp(refUv, vec2(0.001), vec2(0.999)));
      float scan = 0.84 + 0.16 * sin(worldZ * 11.0 - uTime * calmRate * 1.6);
      refVis = ref.a * smoothstep(0.02, -0.14, edgeDist);
      refContrib = min(ref.rgb * 0.92, vec3(0.75)) * refVis * scan;
    }

    // Crisp cratered lunar disc positioned with subtle orthographic reflection parallax.
    vec2 moonCenter = uPlayerPos * 0.88 + vec2(5.4, -1.8);
    vec2 md = vWorld - moonCenter;
    // Compensate for 3/4 camera pitch foreshortening so the lunar disc reads circular on screen.
    md.y *= 0.72;
    md.x += sin(worldZ * 9.5 - uTime * calmRate * 1.45) * 0.055 + waveRip * 0.09 * uWakeStrength;
    float moonClip = 1.0 - smoothstep(-0.65, -0.16, edgeDist);
    float moonCrater = evaluateMoonCraterPattern(md, 1.85) * moonClip * (1.0 - bankShadow * 0.88);
    float moonScan = 0.82 + 0.18 * sin(worldZ * 14.0 - uTime * calmRate * 1.7);
    float moonLum = moonCrater * moonScan * 0.82;

    float outAlpha = 1.0;

    if (uWaterMode == 1) {
      // True-ASCII River Mode: flowing wave ribbons, shoreline lapping, smooth glints,
      // potential-flow rock wakes, 32-node player wakes & cratered moon disc.
      float ribbon = dualPhaseFlowFbm(streamCoord, uTime, uFlowSpeed, 1.32);
      float flowWave = smoothstep(0.46, 0.84, ribbon) * 0.34;
      float streak = smoothstep(0.66, 0.88, ribbon) * 0.42;

      // Cross-stream ripple cadence for legible Row 2 ASCII wave bands (~, -, =).
      float waveBand = 0.5 + 0.5 * sin(streamCoord.y * 3.1 - uTime * calmRate * 0.95 + ribbon * 4.2);
      float subtleRipple = smoothstep(0.42, 0.92, waveBand) * (1.0 - bankShadow * 0.82) * 0.16;

      // Shoreline lapping foam.
      float shoreBand = smoothstep(-0.50, -0.18, edgeDist) * (1.0 - smoothstep(-0.16, -0.04, edgeDist));
      float shoreAnim = 0.55 + 0.45 * sin(streamCoord.y * 4.2 - uTime * calmRate);
      float shoreFoam = shoreBand * shoreAnim * 0.46;

      // Smoothly enveloped sparse glints drifting downstream (zero single-frame pops).
      vec2 driftPos = vec2(streamCoord.x, streamCoord.y - uTime * (0.18 + uFlowSpeed * 1.1));
      vec2 gCell = floor(driftPos * 1.6);
      float gSeed = wHash(gCell);
      float gTick = uTime * 0.45 + gSeed * 6.2831;
      float gEnv = sin(fract(gTick) * 3.14159265);
      float glint = smoothstep(0.968, 1.0, wHash(gCell + floor(gTick) * 7.0)) * gEnv * 0.56 * (1.0 - bankShadow);

      float foamEnergy = flowWave + streak + subtleRipple + shoreFoam
                       + (rockFoam * 0.65 + dynWake * 1.05) * uWakeStrength + glint;
      vec3 foamLow = mix(vec3(0.24, 0.44, 0.68), lin * 1.65 + vec3(0.10, 0.22, 0.36), 0.38);
      vec3 foamCol = mix(foamLow, vec3(0.90, 0.96, 1.0), clamp(foamEnergy * 0.85, 0.0, 1.0))
                   * clamp(foamEnergy, 0.0, 1.15);

      vec3 moonCol = mix(vec3(0.26, 0.38, 0.56), vec3(0.88, 0.94, 1.0), moonCrater) * moonLum;

      col = col + foamCol + refContrib;
      if (moonLum > 0.06) {
        col = max(col, moonCol + foamCol * 0.35);
      }

      // Alpha channel encodes glyph row in AsciiPostProcess:
      // 0.62 = Row 2 flowing water waves/foam, 1.0 = Row 1 rich 26-glyph moon/reflection.
      outAlpha = (moonLum > 0.08 || refVis > 0.22) ? 1.0 : 0.62;
    } else {
      // Hybrid Smooth + ASCII comparison mode.
      vec3 moonCol = mix(vec3(0.24, 0.36, 0.52), vec3(0.84, 0.90, 0.98), moonCrater) * moonLum;
      float moonHalo = (1.0 - smoothstep(1.3, 2.7, length(md))) * moonClip * (1.0 - bankShadow * 0.88);
      col += vec3(0.035, 0.052, 0.075) * moonHalo;
      col = mix(col, max(col, moonCol), smoothstep(0.04, 0.14, moonLum));
      col += refContrib * 0.84;

      float wakeGlow = (rockFoam * 0.38 + dynWake * 0.62) * uWakeStrength;
      col += vec3(0.048, 0.084, 0.130) * clamp(wakeGlow, 0.0, 1.15);
      outAlpha = 1.0;
    }

    // Cap clean water before Blight mix so the river never clips into featureless white.
    col = min(col, vec3(0.85));

    // Swirling toxic Blight (northern upstream zone, G channel).
    float swirl = 0.5 + 0.5 * sin(vWorld.x * 0.9 - vWorld.y * 0.35 + uTime * 1.1);
    vec3 blightCol = mix(vec3(0.025, 0.22, 0.045), vec3(0.18, 0.025, 0.34), swirl) * (0.75 + 0.5 * swirl);
    col = mix(col, blightCol, blight * 0.65);

    // Subtle depth darkening in the deep southern harbor bay.
    float deepBay = 1.0 - smoothstep(-8.0, -6.0, edgeDist);
    float southern = 1.0 - smoothstep(-20.0, -6.0, vWorld.y);
    col *= 1.0 - deepBay * southern * 0.34;

    gl_FragColor = vec4(col, outAlpha);
  }
`;

export class WaterLayer implements IRenderLayer {
  public readonly object3D: THREE.Mesh;
  private readonly material: THREE.ShaderMaterial;
  private readonly terrain: TerrainGrid;

  private prevX = 0;
  private prevY = 0;
  private hasPrevPos = false;

  private allLights: WaterLight[] = [];
  private allRocks: WaterRock[] = [];
  private readonly rockUniforms: THREE.Vector4[];
  private readonly wakeNodes: THREE.Vector4[];
  private readonly wakeDirs: THREE.Vector2[];
  private wakeCursor = 0;
  private wakeSpawnAccum = 0;
  private standShedAccum = 0;

  private waterFlowSpeed: number;

  constructor(
    terrain: TerrainGrid,
    areaSize?: number,
    config: Readonly<V2RenderConfig> = V2_RENDER_DEFAULTS,
  ) {
    this.terrain = terrain;
    this.waterFlowSpeed = config.waterFlowSpeed;

    const lightUniforms = new Float32Array(MAX_WATER_LIGHTS * 4);
    this.rockUniforms = Array.from({ length: MAX_WATER_ROCKS }, () => new THREE.Vector4(0, 0, 0.8, 0.8));
    this.wakeNodes = Array.from({ length: MAX_WAKE_NODES }, () => new THREE.Vector4(0, 0, 99.0, 0));
    this.wakeDirs = Array.from(
      { length: MAX_WAKE_NODES },
      () => new THREE.Vector2(FLOW_DIR_X, FLOW_DIR_Y),
    );

    this.material = new THREE.ShaderMaterial({
      vertexShader: WATER_VERTEX_SHADER,
      fragmentShader: WATER_FRAGMENT_SHADER,
      uniforms: {
        uTerrainMap: { value: terrain.texture },
        uWorldSize: { value: terrain.worldSize },
        uSdfRange: { value: SDF_RANGE },
        uTime: { value: 0 },
        uPlayerPos: { value: new THREE.Vector2(0, 0) },
        uPlayerInRiver: { value: 0 },
        uRocks: { value: this.rockUniforms },
        uRockCount: { value: 0 },
        uWakeNodes: { value: this.wakeNodes },
        uWakeDirs: { value: this.wakeDirs },
        uLights: { value: lightUniforms },
        uLightCount: { value: 0 },
        uPlayerReflectionTex: { value: null },
        uScreenResolution: { value: new THREE.Vector2(1, 1) },
        uWaterColor: { value: WaterLayer.hexToSrgb('#3b5c7a') },
        uFlowSpeed: { value: config.waterFlowSpeed },
        uWakeStrength: { value: config.wakeStrength },
        uWaterMode: { value: config.waterMode === 'true-ascii' ? 1 : 0 },
      },
      depthWrite: true,
    });

    const geometry = new THREE.PlaneGeometry(areaSize ?? terrain.worldSize, areaSize ?? terrain.worldSize);
    this.object3D = new THREE.Mesh(geometry, this.material);
    this.object3D.rotation.x = -Math.PI / 2;
    this.object3D.position.y = -0.05;
    this.object3D.receiveShadow = true;
  }

  public setLights(lights: WaterLight[]): void {
    this.allLights = lights;
  }

  public setRocks(rocks: WaterRock[]): void {
    this.allRocks = rocks;
  }

  public setConfig(config: Readonly<V2RenderConfig>): void {
    this.waterFlowSpeed = config.waterFlowSpeed;
    this.material.uniforms.uFlowSpeed.value = config.waterFlowSpeed;
    this.material.uniforms.uWakeStrength.value = config.wakeStrength;
    this.material.uniforms.uWaterMode.value = config.waterMode === 'true-ascii' ? 1 : 0;
  }

  /** Parse a `#rrggbb` hex into raw sRGB 0..1 components (no linearisation). */
  private static hexToSrgb(hex: string): THREE.Vector3 {
    let h = hex.replace('#', '');
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    const num = parseInt(h, 16);
    return new THREE.Vector3(
      ((num >> 16) & 255) / 255,
      ((num >> 8) & 255) / 255,
      (num & 255) / 255,
    );
  }

  /** Palette Water channel: tint the river / bay base without touching reflections. */
  public setWaterColor(hex: string): void {
    (this.material.uniforms.uWaterColor.value as THREE.Vector3).copy(WaterLayer.hexToSrgb(hex));
  }

  public setPlayerReflection(
    texture: THREE.Texture | null,
    width: number,
    height: number,
  ): void {
    this.material.uniforms.uPlayerReflectionTex.value = texture;
    (this.material.uniforms.uScreenResolution.value as THREE.Vector2).set(width, height);
  }

  /** Spawn an expanding splash wave impulse (e.g. dashing while wading in the river). */
  public triggerSplash(x: number, y: number, dirX: number, dirY: number): void {
    if (this.terrain.getRiverSDF(x, y) > 0.3) return;
    this.spawnWakeNode(x, y, dirX, dirY, 1.85);
    this.spawnWakeNode(x + FLOW_DIR_X * 0.35, y + FLOW_DIR_Y * 0.35, FLOW_DIR_X, FLOW_DIR_Y, 1.5);
    this.spawnWakeNode(x - FLOW_DIR_X * 0.25, y - FLOW_DIR_Y * 0.25, dirX, dirY, 1.3);
  }

  /** Clear all active wake nodes (called on level reload / respawn). */
  public resetWake(): void {
    for (let i = 0; i < MAX_WAKE_NODES; i++) {
      this.wakeNodes[i].set(0, 0, 99.0, 0);
      this.wakeDirs[i].set(FLOW_DIR_X, FLOW_DIR_Y);
    }
    this.wakeCursor = 0;
    this.wakeSpawnAccum = 0;
    this.standShedAccum = 0;
    this.hasPrevPos = false;
  }

  private spawnWakeNode(x: number, y: number, dx: number, dy: number, intensity: number): void {
    const len = Math.hypot(dx, dy);
    const ndx = len > 0.01 ? dx / len : FLOW_DIR_X;
    const ndy = len > 0.01 ? dy / len : FLOW_DIR_Y;
    this.wakeNodes[this.wakeCursor].set(x, y, 0.01, intensity);
    this.wakeDirs[this.wakeCursor].set(ndx, ndy);
    this.wakeCursor = (this.wakeCursor + 1) % MAX_WAKE_NODES;
  }

  public update(ctx: FrameContext): void {
    const px = ctx.playerPos.x;
    const py = ctx.playerPos.y;
    const dt = ctx.dt > 0 ? Math.min(ctx.dt, 0.05) : 1 / 60;

    let vx = 0;
    let vy = 0;
    if (this.hasPrevPos) {
      const dx = px - this.prevX;
      const dy = py - this.prevY;
      // Ignore instantaneous teleports (e.g., level load / respawn).
      if (Math.hypot(dx, dy) < 4.0) {
        vx = dx / dt;
        vy = dy / dt;
      }
    }
    this.prevX = px;
    this.prevY = py;
    this.hasPrevPos = true;

    const inRiver = this.terrain.isInRiver(px, py);
    const moveSpeed = Math.hypot(vx, vy);

    this.material.uniforms.uTime.value = ctx.elapsed;
    (this.material.uniforms.uPlayerPos.value as THREE.Vector2).set(px, py);
    this.material.uniforms.uPlayerInRiver.value = inRiver ? 1.0 : 0.0;

    // Upload the 12 closest rock / boulder obstacles for smooth 2D potential-flow deflection.
    const sortedRocks = [...this.allRocks]
      .sort((a, b) => {
        const da = (a.x - px) * (a.x - px) + (a.y - py) * (a.y - py);
        const db = (b.x - px) * (b.x - px) + (b.y - py) * (b.y - py);
        return da - db;
      })
      .slice(0, MAX_WATER_ROCKS);

    for (let i = 0; i < sortedRocks.length; i++) {
      const rk = sortedRocks[i];
      this.rockUniforms[i].set(rk.x, rk.y, rk.radius, rk.height ?? rk.radius * 0.9);
    }
    this.material.uniforms.uRockCount.value = sortedRocks.length;

    // Advect 32-node dynamic wake ring buffer downstream and curl gently around active rocks.
    const advectSpeed = (0.35 + this.waterFlowSpeed * 2.1) * dt;
    for (let i = 0; i < MAX_WAKE_NODES; i++) {
      const wn = this.wakeNodes[i];
      if (wn.z > 2.8 || wn.w <= 0.001) continue;

      wn.z += dt;
      let fx = FLOW_DIR_X;
      let fy = FLOW_DIR_Y;

      for (let r = 0; r < sortedRocks.length; r++) {
        const rk = sortedRocks[r];
        const dx = wn.x - rk.x;
        const dy = wn.y - rk.y;
        const dist = Math.hypot(dx, dy);
        if (dist < rk.radius * 2.6 && dist > 0.001) {
          const nx = dx / dist;
          const ny = dy / dist;
          const into = fx * nx + fy * ny;
          const prox = 1.0 - Math.min(1, dist / (rk.radius * 2.6));
          let tx = fx - nx * into;
          let ty = fy - ny * into;
          const tl = Math.hypot(tx, ty) || 1;
          tx /= tl;
          ty /= tl;
          fx = fx * (1 - prox * 0.85) + tx * (prox * 0.85);
          fy = fy * (1 - prox * 0.85) + ty * (prox * 0.85);
        }
      }

      const fl = Math.hypot(fx, fy) || 1;
      wn.x += (fx / fl) * advectSpeed;
      wn.y += (fy / fl) * advectSpeed;
    }

    // Spawn trailing wading wakes when moving OR calm standing vortices when still.
    if (inRiver) {
      if (moveSpeed > 0.35) {
        this.wakeSpawnAccum += dt;
        const isFast = moveSpeed > 8.5;
        const interval = isFast ? 0.045 : 0.085;
        if (this.wakeSpawnAccum >= interval) {
          this.wakeSpawnAccum = 0;
          const inten = isFast ? 1.55 : Math.min(1.25, 0.55 + moveSpeed * 0.14);
          this.spawnWakeNode(
            px + (Math.random() - 0.5) * 0.16,
            py + (Math.random() - 0.5) * 0.16,
            vx,
            vy,
            inten,
          );
        }
      } else {
        this.standShedAccum += dt;
        const standInterval = Math.max(0.55, 1.05 - this.waterFlowSpeed * 0.45);
        if (this.standShedAccum >= standInterval) {
          this.standShedAccum = 0;
          this.spawnWakeNode(
            px + FLOW_DIR_X * 0.24 + (Math.random() - 0.5) * 0.14,
            py + FLOW_DIR_Y * 0.24 + (Math.random() - 0.5) * 0.14,
            FLOW_DIR_X,
            FLOW_DIR_Y,
            0.36,
          );
        }
      }
    }

    // Sort and cap to the 8 closest warm bank / lantern lights.
    const sortedLights = [...this.allLights]
      .sort((a, b) => {
        const da = (a.x - px) * (a.x - px) + (a.y - py) * (a.y - py);
        const db = (b.x - px) * (b.x - px) + (b.y - py) * (b.y - py);
        return da - db;
      })
      .slice(0, MAX_WATER_LIGHTS);

    const lightVal = this.material.uniforms.uLights.value as Float32Array;
    for (let i = 0; i < sortedLights.length; i++) {
      const l = sortedLights[i];
      lightVal[i * 4 + 0] = l.x;
      lightVal[i * 4 + 1] = l.y;
      lightVal[i * 4 + 2] = l.radius;
      lightVal[i * 4 + 3] = l.intensity;
    }
    this.material.uniforms.uLightCount.value = sortedLights.length;
  }

  public dispose(): void {
    this.object3D.geometry.dispose();
    this.material.dispose();
  }
}
