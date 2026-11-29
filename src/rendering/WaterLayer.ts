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
  uniform sampler2D uHeightMap;
  uniform float uHeightMin;
  uniform float uHeightMax;
  uniform float uHasElevation;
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

  // Analytic mipmap attenuation for procedural water octaves & fine wave/foam bands:
  // fades any frequency smoothly toward its mean as wavelength approaches <= 2 screen pixels.
  float wOctaveAtten(float freq, float fwMax) {
    return 1.0 - smoothstep(0.5, 1.5, freq * fwMax);
  }

  float wFbm(vec2 p, float baseFreq, float fwMax) {
    float v = 0.0;
    float a = 0.5;
    float f = baseFreq;
    for (int i = 0; i < 3; i++) {
      float att = wOctaveAtten(f, fwMax);
      v += a * (att > 0.001 ? mix(0.5, wNoise(p), att) : 0.5);
      p *= 2.04;
      f *= 2.04;
      a *= 0.5;
    }
    return v;
  }

  // Crisp procedural cratered lunar disc (dark maria + crater rims + limb darkening).
  float evaluateMoonCraterPattern(vec2 md, float radius, float fwMax) {
    float r = length(md) / radius;
    if (r > 1.0) return 0.0;

    float limb = smoothstep(1.0, 0.84, r) * (0.58 + 0.42 * sqrt(max(0.0, 1.0 - r * r * 0.78)));
    float maria = smoothstep(0.38, 0.66, wFbm(md * 1.15 + vec2(1.4, -0.8), 1.15, fwMax));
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

    float grainAtt = wOctaveAtten(5.2, fwMax);
    float microGrain = 0.86 + 0.26 * (grainAtt > 0.001 ? mix(0.5, wNoise(md * 5.2), grainAtt) : 0.5);
    return clamp(limb * highlands * craterShade * microGrain, 0.0, 1.0);
  }

  // Doubled-angle tangent tensor in screen-foreshortened coordinates so 180-deg symmetric
  // directional flow/wake tangents reinforce cleanly without cancelling opposite signs.
  vec2 flowDirTensor(vec2 t) {
    vec2 st = vec2(t.x, t.y * 0.68);
    float l = length(st);
    if (l < 0.0001) return vec2(0.0);
    st /= l;
    return vec2(st.x * st.x - st.y * st.y, 2.0 * st.x * st.y);
  }

  void evaluateCreekDynamics(
    vec2 xy,
    float time,
    float flowSpeed,
    out vec2 streamCoord,
    out float rockFoam,
    out float dynamicWake,
    out float waveRipple,
    out vec2 flowTensor,
    out float curveSide,
    out float eddyWeight
  ) {
    vec2 baseDir = vec2(${FLOW_DIR_X.toFixed(6)}, ${FLOW_DIR_Y.toFixed(6)});
    vec2 perpDir = vec2(${(-FLOW_DIR_Y).toFixed(6)}, ${FLOW_DIR_X.toFixed(6)});

    // Fixed orthogonal river space (x = cross-stream, y = downstream) — zero seam discontinuities.
    streamCoord = vec2(dot(xy, perpDir), dot(xy, baseDir));
    float calmRate = 0.42 + flowSpeed * 1.8;
    rockFoam = 0.0;
    flowTensor = vec2(0.0);
    curveSide = 0.0;
    eddyWeight = 0.0;

    // 1. Singularity-free 2D potential-flow streamlines & curving collars around up to 12 nearby rocks.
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
      float bowCollar = (1.0 - smoothstep(0.0, 0.42, abs(dist - rRad * 1.12)))
                      * (0.45 + 0.55 * smoothstep(-0.3, 0.85, -into));

      float vArm = abs(abs(sPerp) - (rRad * 0.62 + max(0.0, sDown) * 0.24));
      float animPulse = 0.68 + 0.32 * sin(sDown * 3.4 - time * calmRate);
      float vLine = (1.0 - smoothstep(0.0, 0.30, vArm))
                  * smoothstep(0.0, 0.45, sDown)
                  * (1.0 - smoothstep(1.8, 4.0, sDown))
                  * animPulse;
      float eddy = (1.0 - smoothstep(0.0, rRad * 0.98, abs(sPerp)))
                 * smoothstep(0.08, 0.6, sDown)
                 * (1.0 - smoothstep(1.0, 2.5, sDown))
                 * waveTick;

      float bowW = bowCollar * 0.72 * waveTick;
      float vW = vLine * 0.66;
      float edW = eddy * 0.34;
      rockFoam += bowW + vW + edW;

      if (bowW + vW + edW > 0.01) {
        // Potential-flow tangential deflection + curving collar tangent around the rock.
        vec2 ringTan = vec2(-n.y, n.x);
        float sideSign = sPerp >= 0.0 ? 1.0 : -1.0;
        vec2 armTan = baseDir + perpDir * (sideSign * 0.72);
        vec2 potTan = baseDir - n * (into * clamp(rad2 / max(r2, rad2 * 0.5), 0.0, 1.0));
        flowTensor += flowDirTensor(ringTan) * (bowW * 1.15 + edW * 0.85);
        flowTensor += flowDirTensor(armTan) * (vW * 1.10);
        flowTensor += flowDirTensor(potTan) * (falloff * 0.25);

        float lr = d.x < 0.0 ? -1.0 : 1.0;
        curveSide += lr * (bowW * 1.2 + edW * 0.95);
        eddyWeight += bowW * 0.95 + edW * 0.85;
      }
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
      float ringOuter = 1.0 - smoothstep(0.0, 0.20 + age * 0.06, abs(dist - rOuter));
      float ringInner = 1.0 - smoothstep(0.0, 0.18 + age * 0.05, abs(dist - rInner));

      vec2 wDir = uWakeDirs[i];
      float along = dot(d, wDir);
      float crossW = abs(dot(d, vec2(-wDir.y, wDir.x)));
      float vortex = (1.0 - smoothstep(0.0, 0.30 + age * 0.24, crossW))
                   * (1.0 - smoothstep(0.0, 0.52 + age * 0.38, abs(along)));

      float ringW = (ringOuter * 0.78 + ringInner * 0.40) * lifeFade * inten;
      float vortW = (vortex * 0.42) * lifeFade * inten;
      dynamicWake += ringW + vortW;
      waveRipple += (ringOuter - ringInner * 0.55) * lifeFade * inten;

      if (ringW + vortW > 0.01) {
        vec2 n = d / max(dist, 0.001);
        vec2 ringTan = vec2(-n.y, n.x);
        flowTensor += flowDirTensor(ringTan) * (ringW * 1.25);
        flowTensor += flowDirTensor(wDir) * (vortW * 0.85);
        curveSide += (d.x < 0.0 ? -1.0 : 1.0) * ringW;
        eddyWeight += ringW * 0.70;
      }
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

      float bow = (1.0 - smoothstep(0.0, 0.34, abs(pDist - 0.48)))
                * (0.75 + 0.25 * sin(pDist * 4.5 - time * calmRate * 1.1));
      float vArm = abs(abs(pPerp) - (0.30 + max(0.0, pDown) * 0.24));
      float ribbonAnim = 0.72 + 0.28 * sin(pDown * 3.2 - time * calmRate * 1.15);
      float vRib = (1.0 - smoothstep(0.0, 0.26, vArm))
                 * smoothstep(0.0, 0.35, pDown)
                 * (1.0 - smoothstep(1.6, 3.4, pDown))
                 * ribbonAnim;

      float bowW = bow * 0.48;
      float ribW = vRib * 0.58;
      dynamicWake += bowW + ribW;
      waveRipple += bow * 0.28;

      if (bowW + ribW > 0.01) {
        vec2 pn = pd / max(pDist, 0.001);
        vec2 pRingTan = vec2(-pn.y, pn.x);
        float pSide = pPerp >= 0.0 ? 1.0 : -1.0;
        vec2 pArmTan = baseDir + perpDir * (pSide * 0.72);
        flowTensor += flowDirTensor(pRingTan) * (bowW * 1.25);
        flowTensor += flowDirTensor(pArmTan) * (ribW * 1.10);
        curveSide += (pd.x < 0.0 ? -1.0 : 1.0) * (bowW * 1.15);
        eddyWeight += bowW * 0.90;
      }
    }
  }

  void main() {
    // Compute world-plane screen-space derivatives BEFORE discard so shoreline
    // 2x2 fragment quads always have valid analytic mipmap derivatives.
    vec2 wFw = fwidth(vWorld);
    float wFwMax = max(wFw.x, wFw.y) * 2.5;

    vec2 uv = (vWorld + uWorldSize * 0.5) / uWorldSize;
    vec4 t = texture2D(uTerrainMap, uv);

    // R = river signed distance field (128 == shoreline, negative == inside water).
    float edgeDist = (t.r * 255.0 - 128.0) / 128.0 * uSdfRange;
    float bedHeight = uHasElevation > 0.5
      ? mix(uHeightMin, uHeightMax, texture2D(uHeightMap, uv).r)
      : min(0.0, edgeDist * 0.45);
    float waterDepth = max(0.0, -bedHeight);
    vec2 shoreGrad = uHasElevation > 0.5
      ? vec2(dFdx(bedHeight), dFdy(bedHeight))
      : vec2(dFdx(edgeDist), dFdy(edgeDist));
    if (uHasElevation > 0.5) {
      if (bedHeight > 0.02 && edgeDist > 0.04) discard;
    } else {
      if (edgeDist > 0.04) discard;
    }

    float blight = t.g;

    vec2 streamCoord;
    float rockFoam;
    float dynWake;
    float waveRip;
    vec2 flowTensor;
    float curveSide;
    float eddyWeight;
    evaluateCreekDynamics(
      vWorld,
      uTime,
      uFlowSpeed,
      streamCoord,
      rockFoam,
      dynWake,
      waveRip,
      flowTensor,
      curveSide,
      eddyWeight
    );

    float depthMask = uHasElevation > 0.5
      ? smoothstep(0.0, 1.35, waterDepth)
      : smoothstep(0.0, -2.2, edgeDist);
    float shallowBand = uHasElevation > 0.5
      ? (1.0 - smoothstep(0.0, 0.35, waterDepth))
      : (smoothstep(-0.46, -0.14, edgeDist) * (1.0 - smoothstep(-0.12, -0.02, edgeDist)));

    // Near-black midnight ink water base (#03060a in sRGB) so bright curving wakes pop sharply.
    vec3 lin = pow(max(uWaterColor, vec3(0.0)), vec3(2.2));
    vec3 litCol  = mix(vec3(0.0012, 0.0026, 0.0056), lin * 0.09, 0.45);
    vec3 deepCol = mix(vec3(0.0005, 0.0012, 0.0028), lin * 0.04, 0.45);
    vec3 col = mix(litCol, deepCol, depthMask);

    // Calm, sparse world-space ink shading (keeps open calm pockets mostly dark).
    float staticPool = wFbm(vWorld * 0.22 + vec2(2.7, -1.9), 0.22, wFwMax);
    vec2 slowInkUv = streamCoord * 0.30 - vec2(0.0, uTime * 0.015 * max(0.2, uFlowSpeed));
    float slowInk = wFbm(slowInkUv, 0.30, wFwMax);
    float calmTone = mix(staticPool, slowInk, 0.38);

    vec3 inkTint = mix(vec3(0.0032, 0.0070, 0.0135), lin * 0.12 + vec3(0.0015, 0.0030, 0.0065), 0.40);
    col += inkTint * smoothstep(0.54, 0.86, calmTone) * (0.32 + 0.68 * depthMask);

    // Recessed bank overhang shadow beneath dark grassy lip.
    float bankShadow = uHasElevation > 0.5
      ? (1.0 - smoothstep(0.02, 0.36, waterDepth)) * 0.72
      : smoothstep(-0.85, -0.02, edgeDist);
    col = mix(col, vec3(0.0006, 0.0014, 0.0030), bankShadow * 0.88);

    // Warm bank / lantern reflections (calm unless disturbed by dynamic wakes).
    float lightRipAtt = wOctaveAtten(2.4 / 3.14159265, wFwMax);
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
      float calmRipple = 0.88 + 0.12 * sin(vWorld.y * 2.4 + float(i) * 1.7 + waveRip * 3.2) * lightRipAtt;
      lightAccum += vec3(0.22, 0.10, 0.02) * fall * intensity * calmRipple;
    }
    col += min(lightAccum, vec3(0.26, 0.13, 0.03)) * (1.0 - bankShadow * 0.6);

    // Quarter-res dynamic-character reflection tinted subtly into the dark water base.
    float refVis = 0.0;
    vec3 refContrib = vec3(0.0);
    if (uScreenResolution.x > 2.0) {
      vec2 refUv = gl_FragCoord.xy / uScreenResolution;
      refUv.x += waveRip * 0.0075 * max(0.35, uWakeStrength * 1.8);
      refUv.y += waveRip * 0.0035 * max(0.35, uWakeStrength * 1.8);
      vec4 ref = texture2D(uPlayerReflectionTex, clamp(refUv, vec2(0.001), vec2(0.999)));
      refVis = ref.a * smoothstep(0.02, -0.14, edgeDist);
      vec3 tintedRef = mix(ref.rgb, ref.rgb * vec3(0.70, 0.84, 1.0), 0.35);
      refContrib = min(tintedRef * 0.56, vec3(0.46)) * refVis;
    }

    // Crisp cratered lunar disc positioned with subtle orthographic reflection parallax (still unless waked).
    vec2 moonCenter = uPlayerPos * 0.88 + vec2(5.4, -1.8);
    vec2 md = vWorld - moonCenter;
    // Compensate for 3/4 camera pitch foreshortening so the lunar disc reads circular on screen.
    md.y *= 0.72;
    md.x += waveRip * 0.11 * max(0.35, uWakeStrength * 1.8);
    float moonClip = 1.0 - smoothstep(-0.65, -0.16, edgeDist);
    float moonCrater = evaluateMoonCraterPattern(md, 1.85, wFwMax) * moonClip * (1.0 - bankShadow * 0.88);
    // Slightly tightened peak luminance keeps crater glyphs crisp without blowing out white bloom.
    float moonLum = moonCrater * 0.64;

    float outAlpha = 1.0;

    if (uWaterMode == 1) {
      // Coarse Directional ASCII River: mostly near-black calm pockets with sparse subtle glints
      // and bright curving directional ASCII wakes (~, -, /, \, (, ), ,, _) around rocks & characters.
      float sparseCalm = smoothstep(0.60, 0.88, calmTone) * (1.0 - bankShadow * 0.85) * 0.075;
      float shoreBand = uHasElevation > 0.5
        ? shallowBand * (0.45 + 0.55 * sin(streamCoord.y * 2.2 - uTime * (0.55 + uFlowSpeed * 1.4)))
        : shallowBand;
      float shoreEdge = max(0.0, shoreBand) * (0.65 + 0.35 * staticPool) * (uHasElevation > 0.5 ? 0.44 : 0.36);

      float dynamicDisturbance = (rockFoam * 1.02 + dynWake * 1.48) * max(0.50, uWakeStrength * 2.1);
      float brightFoamEnergy = shoreEdge + dynamicDisturbance;

      // Add shoreline tangent contribution so bank foam aligns naturally with shoreline curves.
      if (shoreEdge > 0.04) {
        vec2 shoreTan = vec2(-shoreGrad.y, shoreGrad.x);
        float sLen = length(shoreTan);
        if (sLen > 0.00001) {
          shoreTan /= sLen;
          flowTensor += vec2(shoreTan.x * shoreTan.x - shoreTan.y * shoreTan.y, 2.0 * shoreTan.x * shoreTan.y) * (shoreEdge * 0.9);
        }
      }

      vec3 inkMid = mix(vec3(0.055, 0.105, 0.175), lin * 0.42 + vec3(0.022, 0.048, 0.088), 0.42);
      vec3 wakeLow = vec3(0.28, 0.50, 0.76);
      vec3 wakeBright = vec3(0.92, 0.97, 1.0);
      vec3 foamCol = inkMid * sparseCalm
                   + mix(wakeLow, wakeBright, clamp(brightFoamEnergy * 0.85, 0.0, 1.0))
                     * clamp(brightFoamEnergy, 0.0, 1.18);

      vec3 moonCol = mix(vec3(0.22, 0.34, 0.50), vec3(0.76, 0.84, 0.94), moonCrater) * moonLum;

      col = col + foamCol + refContrib;
      if (moonLum > 0.05) {
        col = max(col, moonCol + foamCol * 0.25);
      }

      // Encode discrete directional Row 2 glyph code in alpha (snapped per texel in AsciiPostProcess):
      // 0.20 = _, 0.29 = ,, 0.38 = -, 0.47 = ~, 0.56 = /, 0.65 = \, 0.74 = (, 0.83 = ), 0.98 = Row 1 moon/refl.
      if (moonLum > 0.07 || refVis > 0.24) {
        outAlpha = 0.98;
      } else {
        float tensorMag = length(flowTensor);
        if (brightFoamEnergy > 0.12 && tensorMag > 0.02) {
          float angle = 0.5 * atan(flowTensor.y, flowTensor.x);
          if (abs(angle) > 1.18 || (eddyWeight > 0.30 && abs(angle) > 0.92)) {
            outAlpha = curveSide < 0.0 ? 0.74 : 0.83; // ( or ) curving eddy
          } else if (angle > 0.36) {
            outAlpha = 0.56; // / diagonal current or V-wake
          } else if (angle < -0.36) {
            outAlpha = 0.65; // \ diagonal current or V-wake
          } else {
            outAlpha = brightFoamEnergy > 0.34 ? 0.47 : 0.38; // ~ or - horizontal wake
          }
        } else {
          // Calm pocket: pick sparse horizontal/calm current glyph (_, ,, -, ~).
          float calmSel = fract(calmTone * 2.1 + sin(streamCoord.y * 0.55 - uTime * 0.25) * 0.18);
          if (calmSel > 0.72) {
            outAlpha = 0.47; // ~
          } else if (calmSel > 0.46) {
            outAlpha = 0.38; // -
          } else if (calmSel > 0.22) {
            outAlpha = 0.29; // ,
          } else {
            outAlpha = 0.20; // _
          }
        }
      }
    } else {
      // Hybrid Smooth + ASCII comparison mode.
      vec3 moonCol = mix(vec3(0.20, 0.32, 0.48), vec3(0.74, 0.82, 0.92), moonCrater) * moonLum;
      float moonHalo = (1.0 - smoothstep(1.3, 2.7, length(md))) * moonClip * (1.0 - bankShadow * 0.88);
      col += vec3(0.025, 0.040, 0.060) * moonHalo;
      col = mix(col, max(col, moonCol), smoothstep(0.04, 0.14, moonLum));
      col += refContrib * 0.84;

      float wakeGlow = (rockFoam * 0.55 + dynWake * 0.90) * max(0.45, uWakeStrength * 2.0);
      col += vec3(0.060, 0.105, 0.160) * clamp(wakeGlow, 0.0, 1.15);
      outAlpha = 1.0;
    }

    // Cap clean water before Blight mix so the river never clips into featureless white.
    col = min(col, vec3(0.85));

    // Ultra-slow toxic Blight (northern upstream zone, G channel).
    float swirl = 0.5 + 0.5 * sin(vWorld.x * 0.7 - vWorld.y * 0.28 + uTime * 0.12);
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
  private readonly nearestRocks: WaterRock[] = [];
  private readonly nearestRockDistSq = new Float64Array(MAX_WATER_ROCKS);
  private readonly nearestLights: WaterLight[] = [];
  private readonly nearestLightDistSq = new Float64Array(MAX_WATER_LIGHTS);
  private lastSortX = Number.POSITIVE_INFINITY;
  private lastSortY = Number.POSITIVE_INFINITY;
  private rocksDirty = true;
  private lightsDirty = true;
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
        uHeightMap: { value: terrain.heightTex },
        uHeightMin: { value: terrain.heightMin },
        uHeightMax: { value: terrain.heightMax },
        uHasElevation: { value: terrain.hasElevation ? 1.0 : 0.0 },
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
        uWaterColor: { value: WaterLayer.hexToSrgb('#122233') },
        uFlowSpeed: { value: config.waterFlowSpeed },
        uWakeStrength: { value: config.wakeStrength },
        uWaterMode: { value: config.waterMode === 'true-ascii' ? 1 : 0 },
      },
      depthWrite: true,
    });

    const geometry = new THREE.PlaneGeometry(areaSize ?? terrain.worldSize, areaSize ?? terrain.worldSize);
    this.object3D = new THREE.Mesh(geometry, this.material);
    this.object3D.rotation.x = -Math.PI / 2;
    this.object3D.position.y = terrain.hasElevation ? 0.0 : -0.05;
    this.object3D.receiveShadow = true;
  }

  public setLights(lights: WaterLight[]): void {
    this.allLights = lights;
    this.lightsDirty = true;
  }

  public setRocks(rocks: WaterRock[]): void {
    this.allRocks = rocks;
    this.rocksDirty = true;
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

  /** Zero-allocation top-K selection of nearest river rocks into `this.nearestRocks`. */
  private refreshNearestRocks(px: number, py: number): void {
    const rocks = this.nearestRocks;
    const dists = this.nearestRockDistSq;
    rocks.length = 0;

    for (let i = 0; i < this.allRocks.length; i++) {
      const rk = this.allRocks[i];
      const dx = rk.x - px;
      const dy = rk.y - py;
      const dSq = dx * dx + dy * dy;
      const count = rocks.length;
      if (count < MAX_WATER_ROCKS) {
        let pos = count;
        while (pos > 0 && dSq < dists[pos - 1]) {
          rocks[pos] = rocks[pos - 1];
          dists[pos] = dists[pos - 1];
          pos--;
        }
        rocks[pos] = rk;
        dists[pos] = dSq;
      } else if (dSq < dists[MAX_WATER_ROCKS - 1]) {
        let pos = MAX_WATER_ROCKS - 1;
        while (pos > 0 && dSq < dists[pos - 1]) {
          rocks[pos] = rocks[pos - 1];
          dists[pos] = dists[pos - 1];
          pos--;
        }
        rocks[pos] = rk;
        dists[pos] = dSq;
      }
    }

    for (let i = 0; i < rocks.length; i++) {
      const rk = rocks[i];
      this.rockUniforms[i].set(rk.x, rk.y, rk.radius, rk.height ?? rk.radius * 0.9);
    }
    this.material.uniforms.uRockCount.value = rocks.length;
    this.rocksDirty = false;
  }

  /** Zero-allocation top-K selection of nearest water-reflected lights into `this.nearestLights`. */
  private refreshNearestLights(px: number, py: number): void {
    const lights = this.nearestLights;
    const dists = this.nearestLightDistSq;
    lights.length = 0;

    for (let i = 0; i < this.allLights.length; i++) {
      const l = this.allLights[i];
      const dx = l.x - px;
      const dy = l.y - py;
      const dSq = dx * dx + dy * dy;
      const count = lights.length;
      if (count < MAX_WATER_LIGHTS) {
        let pos = count;
        while (pos > 0 && dSq < dists[pos - 1]) {
          lights[pos] = lights[pos - 1];
          dists[pos] = dists[pos - 1];
          pos--;
        }
        lights[pos] = l;
        dists[pos] = dSq;
      } else if (dSq < dists[MAX_WATER_LIGHTS - 1]) {
        let pos = MAX_WATER_LIGHTS - 1;
        while (pos > 0 && dSq < dists[pos - 1]) {
          lights[pos] = lights[pos - 1];
          dists[pos] = dists[pos - 1];
          pos--;
        }
        lights[pos] = l;
        dists[pos] = dSq;
      }
    }

    const lightVal = this.material.uniforms.uLights.value as Float32Array;
    for (let i = 0; i < lights.length; i++) {
      const l = lights[i];
      lightVal[i * 4 + 0] = l.x;
      lightVal[i * 4 + 1] = l.y;
      lightVal[i * 4 + 2] = l.radius;
      lightVal[i * 4 + 3] = l.intensity;
    }
    this.material.uniforms.uLightCount.value = lights.length;
    this.lightsDirty = false;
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

    // Only refresh nearest-rock / nearest-light uniform arrays when player moves > 0.5 units
    // or scene obstacles/lights changed (zero per-frame array/sort allocations).
    const moveFromSortDx = px - this.lastSortX;
    const moveFromSortDy = py - this.lastSortY;
    const movedEnough = moveFromSortDx * moveFromSortDx + moveFromSortDy * moveFromSortDy > 0.25;
    if (this.rocksDirty || movedEnough) {
      this.refreshNearestRocks(px, py);
    }
    if (this.lightsDirty || movedEnough) {
      this.refreshNearestLights(px, py);
    }
    if (movedEnough) {
      this.lastSortX = px;
      this.lastSortY = py;
    }

    // Advect 32-node dynamic wake ring buffer downstream and curl gently around active rocks.
    const advectSpeed = (0.35 + this.waterFlowSpeed * 2.1) * dt;
    const activeRocks = this.nearestRocks;
    for (let i = 0; i < MAX_WAKE_NODES; i++) {
      const wn = this.wakeNodes[i];
      if (wn.z > 2.8 || wn.w <= 0.001) continue;

      wn.z += dt;
      let fx = FLOW_DIR_X;
      let fy = FLOW_DIR_Y;

      for (let r = 0; r < activeRocks.length; r++) {
        const rk = activeRocks[r];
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
  }

  public dispose(): void {
    this.object3D.geometry.dispose();
    this.material.dispose();
  }
}
